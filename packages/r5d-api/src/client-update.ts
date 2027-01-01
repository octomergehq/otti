import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { ClientUpdatePolicy } from "./client-identity";
import { CLIENT_BUN_OPTIONS, CLIENT_UPDATE_CHILD_VARIABLE, clientCommandName, clientPackageRegistry, findExecutable, launchVariableValues, readLaunchVariable, searchPathOf } from "./client-launch";
import { createPrivateJson, makePrivateDirectories, NotPrivateError, othersMayChange, privateAccessProblem, syncDirectory } from "./private-access";
import { loadWindowsNative, windowsBootId, windowsClicksSelectNothing, windowsNativeLoaded, windowsProcess, windowsProcessIds } from "./windows-native";

export { clientPackageRegistry };

export const ClientRelease = z
  .object({
    installationId: z.string().min(1).max(200),
    revision: z.string().regex(/^[a-f0-9]{40}$/),
    version: z.string().regex(/^\d+\.\d+\.\d+-rev\.g[a-f0-9]{40}$/),
    packages: z.record(z.string(), z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/)),
  })
  .strict()
  .refine((value) => value.version.endsWith(`.g${value.revision}`));
export type ClientRelease = z.infer<typeof ClientRelease>;

/** The capability a client reports when it understands `clientCutover` in its
 * poll response: it can stage a release without activating it. */
export const CLIENT_CUTOVER_CAPABILITY = "clientCutover";
/** The capability a client reports when it installs its updates from the npm
 * registry its server names in a poll response (`clientRegistry`),
 * instead of from registry.npmjs.org only. */
export const CLIENT_REGISTRY_CAPABILITY = "clientRegistry";
/** Where a client updates from when its server names no registry: a server
 * from before servers named a registry, whose releases are on npmjs.com. */
export const NPMJS_REGISTRY = "https://registry.npmjs.org";
/** The capability a worker reports when its checkouts follow the slug layout:
 * `projects/<slug>/<branch>`, the `remoteUrl` origin in its workbench
 * descriptors and the server's `move-directory` workspace operation. */
export const PROJECT_SLUGS_CAPABILITY = "projectSlugs";
/** The capability a worker reports when its workbenches and manifests follow
 * a project's rename (`projects/<old-slug>/<branch>` → `projects/<new-slug>/<branch>`)
 * without rejecting the relocated slug/cwd binding. */
export const PROJECT_RENAMES_CAPABILITY = "projectRenames";
/** The capability a worker reports when it checks out projects without a
 * remote and projects with an SSH remote (`core.sshCommand`,
 * `protocol.ssh.allow`). The server refuses a project without a remote to
 * older workers with an update step. */
export const GIT_REMOTES_CAPABILITY = "gitRemotes";
/** The capability a worker reports when it holds branches by any name the
 * server accepts (any name GitHub takes but for r5d's few exceptions): its
 * storage wire and workbench descriptors use the shared rule of
 * `branch-names.ts`, not the ASCII rule before it. The client
 * contract requires it. */
export const GIT_BRANCH_NAMES_CAPABILITY = "gitBranchNames";
/** An operator-led cutover, as the relay names it in a poll response.
 * While `activate` is false the client downloads and verifies `release` into
 * its private release directory without selecting it; it activates only when a
 * later answer says `activate: true`, which only the new server generation
 * gives. `terminateShells` lets the restart end the keeper's shells (an
 * operator-approved keeper replacement) instead of handing them over. Unknown
 * fields are ignored, so a later server can add some. */
export const ClientCutover = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/),
  release: ClientRelease,
  activate: z.boolean(),
  terminateShells: z.boolean().optional(),
});
export type ClientCutover = z.infer<typeof ClientCutover>;
/** What a client reports about the build a cutover asked it to stage. */
export type StagedCutover = {
  cutoverId: string;
  version: string;
  state: "downloading" | "verified" | "failed";
  /** When the staged installation last passed verification (client clock, ISO). */
  verifiedAt: string | null;
};
/** A verified staged build is checked again at most this often, and always
 * right before it is activated. */
export const STAGED_REVALIDATE_MS = 60_000;
/** A cutover download that failed is retried after this long. */
export const STAGED_RETRY_MS = 2 * 60_000;
/** Production promotion changes the channel/stamp, not the source release.
 * Only our full revision-stamped formats are equivalent across channels; keep
 * the base package version in the identity and compare other versions exactly.
 * This is update eligibility, never a substitute for tarball verification. */
export function sameClientReleaseVersion(running: string, target: string): boolean {
  if (running === target) return true;
  const identity = /^(\d+\.\d+\.\d+)-(?:rev|prod\.\d+)\.g([a-f0-9]{40})$/;
  const current = identity.exec(running), next = identity.exec(target);
  return !!current && !!next && current[1] === next[1] && current[2] === next[2];
}
/** A release built from other sources is still current when its client
 * content digest (stamped into published packages) equals the target's:
 * nothing a client runs would change. Unknown digests never match. */
export function sameClientRelease(
  running: { version: string; contentDigest?: string | null },
  target: { version: string; contentDigest?: string | null },
): boolean {
  return sameClientReleaseVersion(running.version, target.version) ||
    (!!running.contentDigest && /^[a-f0-9]{64}$/.test(running.contentDigest) && running.contentDigest === target.contentDigest);
}

export type UpdatingClient = "r5d-worker" | "r5d-browser";
export type ClientUpdateStatus = {
  enabled: boolean;
  state: "disabled" | "current" | "downloading" | "waiting" | "failed";
  version?: string;
  /** The build a cutover asked this client to stage, if any. */
  staged?: StagedCutover;
};
const RESTART = 75;
/** The exit code with which a client the updating launcher started asks it
 * for a restart into the release it selected. */
export const CLIENT_RESTART_EXIT_CODE = RESTART;
/** How a process that a console's Ctrl+C or closing ended by itself exits on
 * Windows (STATUS_CONTROL_C_EXIT, 0xC000013A), in the low 8 bits Bun reports. */
const CONSOLE_STOP_CODE = 0x3a;
/** The update store the launcher's child runs from (`runUpdatingClient`), by
 * both of its names (client-launch.ts): a launcher may start a release from
 * before Octomerge's names, and one installed before sets only the earlier. */
const CHILD = CLIENT_UPDATE_CHILD_VARIABLE;
const runFile = promisify(execFile);
const packageNames = (kind: UpdatingClient) => ["@ricsam/r5d-api", ...(kind === "r5d-worker" ? ["@ricsam/r5dctl"] : []), `@ricsam/${kind}`];
const releaseKey = (release: ClientRelease) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        release.installationId,
        release.version,
        packageNames("r5d-worker")
          .concat("@ricsam/r5d-browser")
          .map((name) => release.packages[name]),
      ]),
    )
    .digest("hex");

/** Why a client state path is not private, for the person starting the
 * client, or null when it is (private-access.ts). */
function notPrivate(filename: string, stat: fs.Stats, kind: "directory" | "file"): string | null {
  if (stat.isSymbolicLink()) return "it is a symbolic link";
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) return `it is not a ${kind === "directory" ? "directory" : "regular file"}`;
  const access = privateAccessProblem(filename, stat, kind);
  if (access) return access;
  return kind === "file" && stat.nlink !== 1 ? `it has ${stat.nlink} hard links` : null;
}
function privateDirectory(directory: string) {
  makePrivateDirectories(directory);
  assertPrivateDirectory(directory);
}
function assertPrivateDirectory(directory: string) {
  const stat = fs.lstatSync(directory);
  const problem = notPrivate(directory, stat, "directory");
  if (problem) throw new NotPrivateError(`${directory} has to be this account's alone, and it isn't: ${problem}`);
}
function readJson(filename: string): unknown {
  const stat = fs.lstatSync(filename);
  const problem = notPrivate(filename, stat, "file") ?? (stat.size > 64_000 ? "it is too large" : null);
  if (problem) throw new Error(`Invalid private update file ${filename}: ${problem}`);
  return JSON.parse(fs.readFileSync(filename, "utf8"));
}
function optionalJson(filename: string): unknown {
  try {
    return readJson(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function writeJson(filename: string, value: unknown) {
  const temporary = `${filename}.${randomUUID()}.next`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filename);
  } catch (error) {
    // Nothing is left behind on a full disk, start after start.
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  syncDirectory(path.dirname(filename));
}
function verifyInstalled(directory: string, kind: UpdatingClient, release: ClientRelease) {
  for (const name of packageNames(kind)) {
    const root = path.join(directory, "node_modules", ...name.split("/"));
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (manifest.name !== name || manifest.version !== release.version || manifest.r5dSourceRevision !== release.revision)
      throw new Error("Installed package identity mismatch");
  }
  const entrypoint = path.join(directory, "node_modules", "@ricsam", kind, "dist/mjs/main.mjs"),
    stat = fs.lstatSync(entrypoint);
  if (!stat.isFile() || stat.isSymbolicLink() || othersMayChange(entrypoint, stat))
    throw new Error("Invalid installed update entrypoint");
}

/** A release directory's name in `cli-updates`: its key (`releaseKey`). */
const RELEASE_DIRECTORY = /^[a-f0-9]{64}$/;
/** What an install left that did not finish: `installClientRelease`'s temporary directory. */
const INTERRUPTED_INSTALL = /^\.install-/;
/** A directory a prune deletes, renamed to this in one step before its files go. */
const DISCARDED = /^\.delete-/;
/** A release directory named in a process's command line, in any state root,
 * with Windows' separator too. */
const RELEASE_IN_COMMAND = /cli-updates[\\/]([a-f0-9]{64})(?![a-f0-9])/g;
/** Why the store keeps a release when it prunes, for the client's log. */
export type RetentionReason = "current" | "previous" | "in use" | "updating";

const isDirectory = (filename: string) => {
  try {
    return fs.lstatSync(filename).isDirectory();
  } catch {
    return false;
  }
};
/** A version as the log names it: a revision's first eight digits. */
const shortVersion = (version: string) => version.replace(/(-(?:rev|prod\.\d+)\.g[a-f0-9]{8})[a-f0-9]{32}$/, "$1");
/** The version of the release installed in `directory`, as its `release.json` names it, else the start of its key. */
function installedVersion(directory: string): string {
  try {
    return shortVersion(ClientRelease.parse(readJson(path.join(directory, "release.json"))).version);
  } catch {
    return `${path.basename(directory).slice(0, 12)}…`;
  }
}
/** `first, second and third`, at most `limit` of them and how many more. */
function listed(items: readonly string[], limit = 6): string {
  const shown = items.length > limit ? [...items.slice(0, limit - 1), `${items.length - limit + 1} more`] : [...items];
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
}

/**
 * The releases that running processes use: the keys of the release
 * directories (`cli-updates/<key>/…`, of any state root on this machine) that
 * a process's command line names. Everything that runs from a release names
 * its directory there: the launcher's child (a worker's life vest, a browser),
 * the worker, its keeper and the keeper's terminal helpers (`pty-host.mjs`),
 * and the r5dctl and Git proxy of agents' commands, which the `<root>/bin`
 * wrappers exec by their paths. That holds whichever release started them, so
 * a keeper adopted from an older release, which has none of this code, is
 * found all the same. Linux reads every process's `/proc/<pid>/cmdline`, macOS
 * asks `ps`, Windows each process's command line (windows-native.ts). Throws
 * where processes can't be listed, and when the list does
 * not show this process (or the release it runs from): a `/proc` of another
 * PID namespace would hide the processes that use a release.
 */
export async function releasesInUse(): Promise<Set<string>> {
  const commands = new Map<number, string>();
  if (process.platform === "linux") {
    if (fs.readlinkSync("/proc/self") !== String(process.pid)) throw new Error("/proc does not show this process's PID namespace");
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        commands.set(Number(name), fs.readFileSync(`/proc/${name}/cmdline`, "utf8"));
      } catch {
        // Exited while listed, or another user's that this one may not read.
      }
    }
  } else if (process.platform === "darwin") {
    const { stdout } = await runFile("/bin/ps", ["-A", "-ww", "-o", "pid=,command="], { env: MACOS_TOOL_ENV, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+) (.*)$/.exec(line);
      if (match) commands.set(Number(match[1]), match[2]!);
    }
  } else if (process.platform === "win32" && (await loadWindowsNative())) {
    for (const pid of windowsProcessIds()) {
      try {
        const listed = windowsProcess(pid, { commandLine: true });
        if (listed?.running && listed.commandLine !== undefined) commands.set(pid, listed.commandLine);
      } catch {
        // Another user's, a protected one, or exited while listed.
      }
    }
  } else throw new Error(`no process list on ${process.platform}`);
  if (!commands.has(process.pid)) throw new Error("the process list does not show this process");
  const keys = new Set<string>();
  for (const command of commands.values()) for (const match of command.matchAll(RELEASE_IN_COMMAND)) keys.add(match[1]!);
  for (const match of process.argv.join(" ").matchAll(RELEASE_IN_COMMAND))
    if (!keys.has(match[1]!)) throw new Error("the process list does not show the release this process runs from");
  return keys;
}

/** What a client's launcher starts from the update store of the state
 * directory `stateDirectory` (`cli-updates/`), read without changing it, for
 * `r5d-worker move`, which refuses to move state that a release from before
 * moves would be started on:
 * - `release`: the release `current.json` selects, installed in `directory`
 *   (`installed` false when that directory is missing);
 * - `launcher`: no selection, so the launcher starts its own release, whose
 *   version `bootstrap.json` recorded at its last start (null: none), unless
 *   updates are off (`enabled`, `settings.json`'s saved choice; null: none
 *   saved), when a start runs whatever starts it. */
export type SelectedClientRelease =
  | { selected: "release"; release: ClientRelease; directory: string; installed: boolean }
  | { selected: "launcher"; version: string | null; enabled: boolean | null };
export function selectedClientRelease(stateDirectory: string): SelectedClientRelease {
  const directory = path.join(stateDirectory, "cli-updates");
  const current = optionalJson(path.join(directory, "current.json"));
  if (current !== undefined) {
    const release = ClientRelease.parse(current), installed = path.join(directory, releaseKey(release));
    return { selected: "release", release, directory: installed, installed: isDirectory(installed) };
  }
  const bootstrap = optionalJson(path.join(directory, "bootstrap.json")), settings = optionalJson(path.join(directory, "settings.json"));
  return {
    selected: "launcher",
    version: bootstrap === undefined ? null : z.object({ version: z.string() }).strict().parse(bootstrap).version,
    enabled: settings === undefined ? null : z.object({ enabled: z.boolean() }).strict().parse(settings).enabled,
  };
}

export class ClientUpdateStore {
  readonly directory: string;
  readonly enabled: boolean;
  /** How `enabled` was chosen: by a flag on this start, inherited from the
   * choice an earlier start saved, or the default because none was made. */
  readonly source: ClientUpdatePolicy["source"];
  /** The temporary directories (`.install-*`, by name) of this process's
   * installs in progress, which a prune leaves alone. */
  readonly installing = new Set<string>();
  /** `settings.json` holds a choice only: it is written by `--auto-update` or
   * `--no-auto-update` and never by a start without either, so a saved
   * `enabled: false` is always a deliberate opt-out. State from a release
   * whose default was off has no file, and follows the current default. */
  constructor(
    readonly root: string,
    readonly kind: UpdatingClient,
    enabled?: boolean,
    defaultEnabled = true,
  ) {
    privateDirectory(root);
    this.directory = path.join(root, "cli-updates");
    privateDirectory(this.directory);
    const filename = path.join(this.directory, "settings.json");
    const previous = optionalJson(filename);
    this.enabled = enabled ?? (previous === undefined ? defaultEnabled : z.object({ enabled: z.boolean() }).strict().parse(previous).enabled);
    this.source = enabled !== undefined ? "explicit" : previous === undefined ? "default" : "saved";
    // A choice that is saved already is not written again: a start on a full
    // disk would fail for it.
    if (enabled !== undefined && (previous as { enabled?: unknown } | undefined)?.enabled !== enabled) writeJson(filename, { enabled });
  }
  releaseDirectory(release: ClientRelease) {
    return path.join(this.directory, releaseKey(release));
  }
  entrypoint(release: ClientRelease) {
    return path.join(this.releaseDirectory(release), "node_modules", "@ricsam", this.kind, "dist/mjs/main.mjs");
  }
  current(): ClientRelease | undefined {
    const release = this.selection("current.json");
    if (release) this.verify(release);
    return release;
  }
  /** The release a selection file names (`current.json`, or `previous.json`
   * for the one selected before it), without verifying its
   * installation; undefined without the file. */
  private selection(name: "current.json" | "previous.json"): ClientRelease | undefined {
    const value = optionalJson(path.join(this.directory, name));
    return value === undefined ? undefined : ClientRelease.parse(value);
  }
  selectBootstrap(version: string) {
    const file = path.join(this.directory, "bootstrap.json");
    const previous = optionalJson(file), recorded = previous === undefined ? undefined : z.object({ version: z.string() }).strict().parse(previous).version;
    if (recorded === version) return;
    if (recorded !== undefined) {
      // An explicit package-manager upgrade chooses a new starting version: do
      // not hide that upgrade behind a pointer. The release it replaces is the
      // previous one now, which a prune keeps.
      const current = path.join(this.directory, "current.json");
      if (fs.existsSync(current)) fs.renameSync(current, path.join(this.directory, "previous.json"));
    }
    writeJson(file, { version });
  }
  verify(release: ClientRelease) {
    const directory = this.releaseDirectory(release);
    // Never created here: an empty directory under a release's key would make
    // every later install of that release reuse it, and fail.
    assertPrivateDirectory(directory);
    const saved = ClientRelease.parse(readJson(path.join(directory, "release.json")));
    if (releaseKey(saved) !== releaseKey(release)) throw new Error("Installed update identity changed");
    verifyInstalled(directory, this.kind, release);
  }
  /** Selects `release` for the next start. The release it replaces is
   * recorded as the previous one (`previous.json`), which a prune keeps,
   * so that a switch back to it needs no download. */
  activate(release: ClientRelease) {
    this.verify(release);
    let replaced: ClientRelease | undefined;
    try {
      replaced = this.selection("current.json");
    } catch {
      // An unreadable selection names no release to keep.
    }
    if (replaced && releaseKey(replaced) !== releaseKey(release)) writeJson(path.join(this.directory, "previous.json"), replaced);
    writeJson(path.join(this.directory, "current.json"), release);
  }
  /**
   * The releases a prune keeps by this store's own records: the one
   * `current.json` selects and the one selected before it, `previous.json`.
   * A store whose last activation was made by a release that predates
   * `previous.json` has no record of the previous one: the most recently
   * installed other release stands for it (a release directory's time is when
   * it was renamed into place). Throws when `current.json` can't be read.
   */
  retained(): Map<string, RetentionReason> {
    const keep = new Map<string, RetentionReason>();
    const current = this.selection("current.json");
    if (current) keep.set(releaseKey(current), "current");
    let previous: ClientRelease | undefined;
    try {
      previous = this.selection("previous.json");
    } catch {
      // Unreadable: as if there were none.
    }
    if (previous) {
      if (!keep.has(releaseKey(previous))) keep.set(releaseKey(previous), "previous");
      return keep;
    }
    let newest: { key: string; at: number } | undefined;
    for (const name of fs.readdirSync(this.directory)) {
      if (!RELEASE_DIRECTORY.test(name) || keep.has(name)) continue;
      const stat = fs.lstatSync(path.join(this.directory, name));
      if (stat.isDirectory() && (!newest || stat.mtimeMs > newest.at)) newest = { key: name, at: stat.mtimeMs };
    }
    if (newest) keep.set(newest.key, "previous");
    return keep;
  }
  /**
   * What a prune deletes, moved out of the way in one synchronous step,
   * for `discard`: every release directory but those `keep` names (none while
   * `keep` is null), and what interrupted installs left (`.install-*`, but for
   * this process's installs in progress, `installing`). Each is renamed to
   * `.delete-<uuid>` first, so that no install or start ever finds a release
   * half deleted under its key (`installClientRelease` reuses a release
   * directory it finds). The trash also holds what an earlier deletion did not
   * finish. Symbolic links and files are left alone.
   */
  retire(keep: ReadonlyMap<string, RetentionReason> | null) {
    const retired: string[] = [], kept: { version: string; reason: RetentionReason }[] = [], trash: string[] = [];
    let failure: string | null = null, interrupted = 0;
    const discard = (entry: string) => {
      const moved = path.join(this.directory, `.delete-${randomUUID()}`);
      try {
        fs.renameSync(entry, moved);
      } catch (error) {
        failure ??= updateFailure(error);
        return false;
      }
      trash.push(moved);
      return true;
    };
    for (const name of fs.readdirSync(this.directory).sort()) {
      const entry = path.join(this.directory, name);
      if (!isDirectory(entry)) continue;
      if (DISCARDED.test(name)) trash.push(entry);
      else if (INTERRUPTED_INSTALL.test(name)) {
        if (!this.installing.has(name) && discard(entry)) interrupted += 1;
      } else if (RELEASE_DIRECTORY.test(name) && keep) {
        const reason = keep.get(name), version = installedVersion(entry);
        if (reason) kept.push({ version, reason });
        else if (discard(entry)) retired.push(version);
      }
    }
    const byVersion = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
    const reasons: RetentionReason[] = ["current", "previous", "in use", "updating"];
    return {
      retired: retired.sort(byVersion),
      kept: kept.sort((a, b) => reasons.indexOf(a.reason) - reasons.indexOf(b.reason) || byVersion(a.version, b.version)).map(({ version, reason }) => `${version} (${reason})`),
      installs: interrupted,
      trash,
      failure,
    };
  }
  /** Deletes what `retire` moved out of the way, one directory at a time,
   * until `signal` aborts: an exit leaves the rest to the next prune. */
  async discard(trash: readonly string[], signal: AbortSignal): Promise<{ deleted: number; failure: string | null }> {
    let deleted = 0, failure: string | null = null;
    for (const entry of trash) {
      if (signal.aborted) break;
      try {
        await fs.promises.rm(entry, { recursive: true, force: true, maxRetries: 2 });
        deleted += 1;
      } catch (error) {
        failure ??= updateFailure(error);
      }
    }
    return { deleted, failure };
  }
}

/** Why an update download failed, for the client's own log: one bounded line. */
function updateFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
}

/** A package's document on `registry` (`version` absent) or one version's,
 * in npm's form: a scoped name's slash is escaped and its `@` kept. */
export function registryPackageUrl(registry: string, name: string, version?: string): string {
  const path = `${name.replace("/", "%2f")}${version === undefined ? "" : `/${encodeURIComponent(version)}`}`;
  return new URL(path, registry.endsWith("/") ? registry : `${registry}/`).href;
}

/** `registry` is where the client downloads the release: the npm registry its
 * server names, or npmjs.com's for a server that names none. */
export type UpdateInstaller = (store: ClientUpdateStore, release: ClientRelease, signal: AbortSignal, registry: ClientRegistry) => Promise<void>;
/**
 * A client's floor under the releases it updates to. The updater takes any
 * target the environment names, an earlier release too: a switch-back to an
 * earlier generation can name one that doesn't know the paths its state and
 * configuration have since (the new default root and config, installation
 * directories without the `r5d-` prefix, the links a move leaves). Such a release would not find
 * them: a worker's would start afresh at the earlier names, and its new
 * identity take the label from this one; it would refuse a moved state and
 * stay down; it would find no sign-in. So while `newNames` names one, the
 * updater never stages or activates a target that lacks `marker`, and stays
 * on its release; a target that has it, or any target once nothing uses a
 * new name, updates as usual.
 */
export type StatePathsFloor = {
  /** A file that only releases knowing the new names have, relative to the
   * release's directory in the update store (`cli-updates/<key>`). */
  marker: string;
  /** What of this client's state or configuration has a name only those
   * releases know, in a few words for the log; null while nothing has.
   * `installationId` is the one the poll answer names. */
  newNames(installationId: string): string | null;
};
/** Where a client installs an update from. `named` is false for npmjs.com's
 * fallback, where npm's own registry configuration still resolves the
 * releases' dependencies, as before servers named a registry. */
export type ClientRegistry = { url: string; named: boolean };
const NPMJS: ClientRegistry = { url: NPMJS_REGISTRY, named: false };
/** The registry a poll response names (`clientRegistry`), or npmjs.com's. */
export function clientRegistryOf(value: unknown): ClientRegistry {
  const url = clientPackageRegistry(value);
  return url ? { url, named: true } : NPMJS;
}
type InstallRunner = (argv: string[], cwd: string, signal: AbortSignal) => Promise<string>;
/** Why a PTY helper's preflight failed: its own `pty_native_helper_*: <reason>`
 * line, else how its run ended. One bounded line. */
function preflightFailure(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const line = typeof stderr === "string" ? stderr.split("\n").find((text) => text.startsWith("pty_native_helper_")) : undefined;
  return updateFailure(line ?? error);
}
/**
 * The worker's terminals in a new release. node-pty 1.2.0-beta.18 ships
 * prebuilt binaries for macOS, for Linux with glibc 2.28 or newer, and for
 * Windows, on x64 and arm64 (1.1.0, of earlier releases, for macOS only). The install above
 * runs no package script, so the release's own PTY helper checks that they load
 * (`--preflight`, as the keeper runs it). Where they do not, node-pty's install
 * script runs as `npm rebuild` runs it: a source build where node-pty has no
 * binary for the machine, given Python, make and a C++ compiler (npm 12 runs no
 * script it is not allowed to, and builds nothing). An update never takes
 * terminals from a worker that has them: when the new release's terminals
 * still do not load and the running worker's (`currentPtyHost`) do, the update
 * fails and the current version stays. A machine without terminals before
 * updates without them.
 */
async function installWorkerTerminals(directory: string, run: InstallRunner, signal: AbortSignal, currentPtyHost: string | undefined) {
  const preflight = async (helper: string): Promise<string | null> => {
    try {
      return (await run(["node", helper, "--preflight"], directory, signal)).trim() === "pty-preflight-ok" ? null : "the PTY helper answered unexpectedly";
    } catch (error) {
      signal.throwIfAborted();
      return preflightFailure(error);
    }
  };
  const helper = path.join(directory, "node_modules/@ricsam/r5d-worker/dist/mjs/runtime/pty-host.mjs");
  if ((await preflight(helper)) === null) return;
  try {
    await run(["npm", "rebuild", "node-pty", "--no-audit", "--no-fund"], directory, signal);
  } catch {
    signal.throwIfAborted();
    // Without the build tools: the preflight below says what does not load.
  }
  const failure = await preflight(helper);
  if (failure === null) return;
  if (currentPtyHost && (await preflight(currentPtyHost)) === null)
    throw new Error(`The new release's terminals do not work on this machine (${failure}), and the running worker's do`);
}
/** Whether npm has to take other packages than the release's own from a registry
 * to install one of them. A release carries the third-party packages it needs
 * in its own tarballs (`bundleDependencies`, and code built into its files), so
 * the digests below cover all of it. One from before that names them by
 * version ranges: npm takes the newest that fit, as a switch back to it does. */
function needsOtherPackages(manifest: { dependencies?: object; optionalDependencies?: object; bundleDependencies?: unknown; bundledDependencies?: unknown }): boolean {
  const carried: unknown = manifest.bundleDependencies ?? manifest.bundledDependencies;
  return Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })
    .some((name) => !name.startsWith("@ricsam/") && !(Array.isArray(carried) && carried.includes(name)));
}
/** Fetch every first-party tarball from the registry and verify the
 * environment's digest before npm can execute any code. Never overwrite
 * global or running packages. A worker passes its own PTY helper
 * (`currentPtyHost`), so that the update keeps its terminals. */
export async function installClientRelease(
  store: ClientUpdateStore,
  release: ClientRelease,
  signal: AbortSignal,
  registry: ClientRegistry = NPMJS,
  io: { fetch?: typeof fetch; run?: InstallRunner; currentPtyHost?: string } = {},
) {
  const destination = store.releaseDirectory(release);
  if (fs.existsSync(destination)) {
    store.verify(release);
    return;
  }
  const free = freeBytes(store.directory);
  if (free !== null && free < UPDATE_ROOM_BYTES)
    throw new Error(`the disk of ${store.directory} has ${Math.floor(free / 1024 ** 2)} MB free, and an update takes about ${UPDATE_ROOM_BYTES / 1024 ** 2} MB`);
  const temporary = fs.mkdtempSync(path.join(store.directory, ".install-"));
  fs.chmodSync(temporary, 0o700);
  // A prune leaves it alone while this install runs.
  store.installing.add(path.basename(temporary));
  const request = io.fetch ?? fetch;
  const run: InstallRunner =
    io.run ??
    (async (argv, cwd, abort) => {
      const command = process.platform === "win32" && argv[0] === "npm" ? [...windowsNpm(), ...argv.slice(1)] : argv;
      const result = await runFile(command[0]!, command.slice(1), {
        cwd,
        signal: abort,
        timeout: 300_000,
        maxBuffer: 1024 * 1024,
        env: process.env,
        // Windows: a client without a console of its own (a remote started at
        // sign-in) would show npm's and the terminal helper's consoles.
        windowsHide: true,
      });
      return result.stdout;
    });
  try {
    const archives: string[] = [];
    let others = false;
    for (const name of packageNames(store.kind)) {
      const expected = release.packages[name];
      if (!expected) throw new Error("Release lacks a required package digest");
      const response = await request(registryPackageUrl(registry.url, name, release.version), {
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (!response.ok) throw new Error(`Package metadata unavailable (${response.status})`);
      const manifest = (await response.json()) as any;
      if (
        manifest.name !== name ||
        manifest.version !== release.version ||
        manifest.r5dSourceRevision !== release.revision ||
        manifest.dist?.integrity !== expected
      )
        throw new Error("Published package identity mismatch");
      // npm refuses a package that names the systems it runs on and not this
      // one (EBADPLATFORM), such as a release from before Windows support on
      // Windows: say so before downloading it.
      if (!runsOnThisSystem(manifest.os))
        throw new Error(`${name} ${release.version} does not run on ${SYSTEM_NAMES[process.platform] ?? process.platform}: it names ${(manifest.os as string[]).join(", ")}`);
      // Tarballs come from the registry that answered, never from elsewhere.
      const url = new URL(manifest.dist.tarball);
      if (url.origin !== new URL(registry.url).origin || url.username || url.password)
        throw new Error("Unexpected package download origin");
      const tarball = await request(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
      if (!tarball.ok || Number(tarball.headers.get("content-length")) > 128 * 1024 * 1024)
        throw new Error("Package download failed or is too large");
      const pieces: Uint8Array[] = [];
      let size = 0;
      const reader = tarball.body!.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 128 * 1024 * 1024) throw new Error("Package download too large");
          pieces.push(value);
        }
      } finally {
        await reader.cancel();
      }
      const bytes = Buffer.concat(pieces);
      if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== expected) throw new Error("Package checksum mismatch");
      const archive = path.join(temporary, `${name.split("/").at(-1)}.tgz`);
      fs.writeFileSync(archive, bytes, { mode: 0o600, flag: "wx" });
      archives.push(archive);
      others ||= needsOtherPackages(manifest);
    }
    writeJson(path.join(temporary, "package.json"), { private: true });
    // The verified tarballs are all it takes: offline, npm can install nothing
    // else. An earlier release's dependencies come from the same registry when
    // the server names one: it serves them too (npm.octomerge.dev passes them
    // through from npmjs.com).
    await run(
      ["npm", "install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--package-lock=false", ...(!others ? ["--offline"] : registry.named ? ["--registry", registry.url] : []), ...archives],
      temporary,
      signal,
    );
    verifyInstalled(temporary, store.kind, release);
    if (store.kind === "r5d-worker") await installWorkerTerminals(temporary, run, signal, io.currentPtyHost);
    const cli = path.join(temporary, "node_modules/@ricsam", store.kind, "dist/mjs/main.mjs");
    if ((await run([process.execPath, cli, "--version"], temporary, signal)).trim() !== `${store.kind} ${release.version}`)
      throw new Error("New client failed its version check");
    if (
      store.kind === "r5d-worker" &&
      (
        await run(
          [process.execPath, path.join(temporary, "node_modules/@ricsam/r5d-worker/dist/mjs/internal-r5dctl.cjs"), "--version"],
          temporary,
          signal,
        )
      ).trim() !== `r5dctl ${release.version}`
    )
      throw new Error("New worker's bundled r5dctl failed its version check");
    for (const archive of archives) fs.unlinkSync(archive);
    writeJson(path.join(temporary, "release.json"), release);
    signal.throwIfAborted();
    await renameDirectory(temporary, destination);
    store.verify(release);
  } finally {
    // Windows: another program may still hold one of its files for a moment.
    fs.rmSync(temporary, { recursive: true, force: true, ...(process.platform === "win32" ? { maxRetries: 5, retryDelay: 200 } : {}) });
    store.installing.delete(path.basename(temporary));
  }
}

/** What an install takes while it runs, with some room for whatever else writes
 * there: about 30 MB, or for a release from before its packages carried their
 * dependencies 120 MB and npm's cache of them. With less it would fill the disk
 * for a moment, every time it is tried, and fail. */
const UPDATE_ROOM_BYTES = 200 * 1024 ** 2;
/** The room left on the disk of `directory`; null when it can't be told. */
function freeBytes(directory: string): number | null {
  try {
    const stat = fs.statfsSync(directory), free = Number(stat.bavail) * Number(stat.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

/** The names of the systems a client runs on, for messages. */
const SYSTEM_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

/** Whether a package's `os` (npm's list of the systems it runs on, where
 * `!name` excludes one) admits this system; a package without it runs anywhere. */
function runsOnThisSystem(os: unknown): boolean {
  if (!Array.isArray(os)) return true;
  const entries = os.filter((entry): entry is string => typeof entry === "string");
  if (entries.includes(`!${process.platform}`)) return false;
  const named = entries.filter((entry) => !entry.startsWith("!"));
  return !named.length || named.includes(process.platform);
}

/** How Windows runs npm: npm.cmd starts Node with npm's own script beside it
 * (`node_modules\npm\bin\npm-cli.js`), and so does this. Node and Bun start
 * no `.cmd` file without a shell, and cmd.exe would read an argument's `&`,
 * `^` or `%` as its own. An npm that is a program (`npm.exe`, as Volta
 * installs one) runs as it is. */
function windowsNpm(): string[] {
  const npm = findExecutable("npm", searchPathOf(process.env));
  if (!npm) throw new Error("npm was not found on PATH: install Node.js with npm (https://nodejs.org) to get updates");
  if (/\.(exe|com)$/i.test(npm)) return [npm];
  const directory = path.dirname(npm);
  const script = path.join(directory, "node_modules", "npm", "bin", "npm-cli.js");
  const node = fs.existsSync(path.join(directory, "node.exe")) ? path.join(directory, "node.exe") : findExecutable("node", searchPathOf(process.env));
  if (!fs.existsSync(script)) throw new Error(`npm's script was not found beside ${npm} (${script})`);
  if (!node) throw new Error("Node.js was not found on PATH, which npm runs on");
  return [node, script];
}

/** Renames directory `from` to `to`. On Windows a rename fails while another
 * program holds a file in it open, as an antivirus scanner does with files
 * just written: it is tried again for a few seconds then. */
async function renameDirectory(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export class ClientUpdater {
  // Intervals go by a clock that nobody sets (`steady`): a client whose computer's clock was set back by hours asked for
  // no update until the clock had passed the last check again.
  private checkedAt = -Infinity;
  /** The same by this computer's clock (`answerAgeMs`). */
  private checkedOn = -Infinity;
  private retryAt = 0;
  private target?: ClientRelease;
  private staged?: ClientRelease;
  private task?: Promise<void>;
  /** A cutover holding this client: its staged build and whether the
   * environment asked to activate it. While it is held, ordinary target
   * advice is ignored (the barrier). */
  private cutover?: {
    id: string;
    release: ClientRelease;
    state: StagedCutover["state"];
    verifiedAt?: number;
    /** When its build was last checked (`steady`). */
    checkedAt?: number;
    activate: boolean;
    terminateShells: boolean;
  };
  private cutoverTask?: Promise<void>;
  private cutoverRetryAt = 0;
  /** The releases the two installs above work on while they run: a prune keeps them. */
  private taskRelease?: ClientRelease;
  private cutoverTaskRelease?: ClientRelease;
  private pruning?: Promise<void>;
  private readonly abort = new AbortController();
  private base: Omit<ClientUpdateStatus, "staged">;
  /** The targets the floor kept this client off, by key: logged once each. */
  private readonly belowFloorLogged = new Set<string>();
  constructor(
    readonly store: ClientUpdateStore,
    readonly version: string,
    private readonly install: UpdateInstaller = installClientRelease,
    private readonly now = Date.now,
    private readonly log = (message: string) => process.stderr.write(`[${clientCommandName(store.kind)}] ${message}\n`),
    private readonly floor?: StatePathsFloor,
    private readonly steady = () => performance.now(),
  ) {
    this.base = { enabled: store.enabled, state: store.enabled ? "current" : "disabled" };
  }
  /** Why the floor (`StatePathsFloor`) keeps this client off `release`,
   * which is installed, or null when it may go there. Logged once per target
   * and process: a retry of the same target says nothing more. */
  private belowFloor(release: ClientRelease, installationId: string): string | null {
    if (!this.floor || fs.existsSync(path.join(this.store.releaseDirectory(release), this.floor.marker))) return null;
    let names: string | null;
    try {
      names = this.floor.newNames(installationId);
    } catch (error) {
      names = `its paths could not be checked: ${updateFailure(error)}`;
    }
    if (names === null) return null;
    const key = releaseKey(release);
    if (!this.belowFloorLogged.has(key)) {
      this.belowFloorLogged.add(key);
      this.log(`Won't update to ${release.version}: it doesn't know this machine's paths (${names}); staying on ${this.version}.`);
    }
    return names;
  }
  /** Whether `release` is installed in this client's store, whole (its
   * directory is there and verifies): the floor then needs no download to
   * look at it. One that doesn't verify goes the install's way, which says why. */
  private installed(release: ClientRelease): boolean {
    if (!isDirectory(this.store.releaseDirectory(release))) return false;
    try {
      this.store.verify(release);
      return true;
    } catch {
      return false;
    }
  }
  get status(): ClientUpdateStatus {
    const staged = this.stagedCutover;
    return staged ? { ...this.base, staged } : this.base;
  }
  set status(value: ClientUpdateStatus) {
    const { staged: _, ...base } = value;
    this.base = base;
  }
  /** The cutover build this client holds, as it reports it. */
  get stagedCutover(): StagedCutover | undefined {
    const held = this.cutover;
    return held ? { cutoverId: held.id, version: held.release.version, state: held.state, verifiedAt: held.verifiedAt ? new Date(held.verifiedAt).toISOString() : null } : undefined;
  }
  /** How old the server's last advice is, by whichever clock says more: `steady` stands still while a laptop sleeps, and
   * this computer's own may have been set meanwhile. Either way the server is asked at once. */
  private get answerAgeMs(): number {
    return Math.max(this.steady() - this.checkedAt, Math.abs(this.now() - this.checkedOn));
  }
  checkRequested() {
    return this.store.enabled && this.answerAgeMs >= 60_000;
  }
  /** The policy as it runs, for the client's reported identity. */
  get policy(): ClientUpdatePolicy {
    const status = this.status;
    return { enabled: status.enabled, state: status.state, selectedVersion: status.version ?? null, source: this.store.source, ...(status.staged ? { staged: status.staged } : {}) };
  }
  /** `registry` is the `clientRegistry` of the same poll response:
   * where the update is downloaded from. */
  observe(value: unknown, installationId: string, registry?: unknown) {
    if (!this.store.enabled || this.abort.signal.aborted) return;
    this.checkedAt = this.steady();
    this.checkedOn = this.now();
    // A cutover holds this client: its build activates only on the cutover's
    // word, never through ordinary target advice.
    if (this.cutover) return;
    const parsed = ClientRelease.safeParse(value);
    const target = parsed.success && parsed.data.installationId === installationId ? parsed.data : undefined;
    if (!target || sameClientReleaseVersion(this.version, target.version)) {
      this.target = this.staged = undefined;
      this.status = { enabled: true, state: "current" };
      return;
    }
    if (releaseKey(target) !== (this.target && releaseKey(this.target))) {
      this.staged = undefined;
      this.retryAt = 0;
    }
    this.target = target;
    if (this.staged || this.task || this.steady() < this.retryAt) return;
    // A target this client installed already and keeps off (the floor): it
    // stays `failed`, checked again after the retry delay, without a download
    // or a line in the log, which named it once when it was installed.
    if (this.installed(target) && this.belowFloor(target, installationId)) {
      this.retryAt = this.steady() + 5 * 60_000;
      this.status = { enabled: true, state: "failed", version: target.version };
      return;
    }
    const source = clientRegistryOf(registry);
    this.status = { enabled: true, state: "downloading", version: target.version };
    this.log(`Downloading update ${target.version} from ${source.url}; the current client stays connected.`);
    this.taskRelease = target;
    this.task = this.install(this.store, target, this.abort.signal, source)
      .then(() => {
        if (!this.abort.signal.aborted && this.target && releaseKey(this.target) === releaseKey(target)) {
          // An earlier release that would not find this machine's state (the
          // floor): it stays installed, unselected, and is checked again with
          // the next advice after the retry delay.
          if (this.belowFloor(target, installationId)) {
            this.retryAt = this.steady() + 5 * 60_000;
            this.status = { enabled: true, state: "failed", version: target.version };
            return;
          }
          this.staged = target;
          this.status = { enabled: true, state: "waiting", version: target.version };
          this.log(`Update ${target.version} ready; waiting for active work to finish.`);
        }
      })
      .catch((error: unknown) => {
        if (!this.abort.signal.aborted && this.target && releaseKey(this.target) === releaseKey(target)) {
          this.retryAt = this.steady() + 5 * 60_000;
          this.status = { enabled: true, state: "failed", version: target.version };
          this.log(`Update failed (${updateFailure(error)}); keeping the current version. Will retry in five minutes.`);
        }
      })
      .finally(() => {
        this.task = this.taskRelease = undefined;
      });
  }
  /**
   * The cutover the environment names in a poll response, or null for
   * none. A new cutover downloads and verifies its build privately, exactly as
   * an ordinary update does, but never selects it: the client keeps running
   * and reports `staged`. The build is checked again every minute while it
   * waits and right before activation. Only an answer with `activate: true`,
   * which only the new server generation gives, stages it for the restart.
   * No cutover (`null`, or a cutover of the release this client already runs)
   * releases the hold and ordinary updates resume.
   */
  observeCutover(value: unknown, installationId: string, registry?: unknown) {
    if (!this.store.enabled || this.abort.signal.aborted) return;
    const parsed = ClientCutover.safeParse(value);
    const cutover = parsed.success && parsed.data.release.installationId === installationId ? parsed.data : undefined;
    if (!cutover || sameClientReleaseVersion(this.version, cutover.release.version)) {
      if (this.cutover) {
        this.log(`Cutover ${this.cutover.id} ended; keeping ${this.version}.`);
        if (this.staged && releaseKey(this.staged) === releaseKey(this.cutover.release)) this.staged = undefined;
        this.cutover = undefined;
      }
      return;
    }
    const now = this.steady();
    if (!this.cutover || this.cutover.id !== cutover.id || releaseKey(this.cutover.release) !== releaseKey(cutover.release)) {
      this.cutover = { id: cutover.id, release: cutover.release, state: "downloading", activate: false, terminateShells: false };
      this.cutoverRetryAt = 0;
      // The barrier: nothing staged by ordinary advice may activate now.
      this.target = this.staged = undefined;
      this.base = { enabled: true, state: "current" };
      this.log(`Cutover ${cutover.id}: staging ${cutover.release.version} without activating it; the current client stays connected.`);
    }
    const held = this.cutover;
    held.activate = cutover.activate;
    held.terminateShells = cutover.terminateShells === true;
    if (held.state === "verified" && (held.activate || now - (held.checkedAt ?? -Infinity) >= STAGED_REVALIDATE_MS)) {
      try {
        this.store.verify(held.release);
        held.verifiedAt = this.now();
        held.checkedAt = now;
      } catch {
        held.state = "failed";
        held.verifiedAt = undefined;
        this.cutoverRetryAt = now + STAGED_RETRY_MS;
        this.log(`Staged ${held.release.version} failed its verification; it will be installed again.`);
      }
    }
    if (held.state !== "verified" && !this.cutoverTask && !this.task && now >= this.cutoverRetryAt && this.installed(held.release) && this.belowFloor(held.release, installationId)) {
      // Installed already and kept off (the floor): failed again, quietly.
      held.state = "failed";
      this.cutoverRetryAt = now + STAGED_RETRY_MS;
    } else if (held.state !== "verified" && !this.cutoverTask && !this.task && now >= this.cutoverRetryAt) {
      held.state = "downloading";
      const release = held.release, id = held.id;
      this.cutoverTaskRelease = release;
      this.cutoverTask = this.install(this.store, release, this.abort.signal, clientRegistryOf(registry))
        .then(() => {
          if (this.cutover?.id === id && releaseKey(this.cutover.release) === releaseKey(release)) {
            // The floor holds for a cutover's build too: never staged, so never activated.
            if (this.belowFloor(release, installationId)) {
              this.cutover.state = "failed";
              this.cutoverRetryAt = this.steady() + STAGED_RETRY_MS;
              return;
            }
            this.cutover.state = "verified";
            this.cutover.verifiedAt = this.now();
            this.cutover.checkedAt = this.steady();
            this.log(`Cutover ${id}: ${release.version} downloaded and verified; it activates only when the environment asks.`);
          }
        })
        .catch((error: unknown) => {
          if (this.cutover?.id === id && releaseKey(this.cutover.release) === releaseKey(release)) {
            this.cutover.state = "failed";
            this.cutoverRetryAt = this.steady() + STAGED_RETRY_MS;
            this.log(`Cutover ${id}: staging ${release.version} failed (${updateFailure(error)}); keeping the current version. Will retry in two minutes.`);
          }
        })
        .finally(() => {
          this.cutoverTask = this.cutoverTaskRelease = undefined;
        });
    }
    if (held.activate && held.state === "verified") {
      if (!this.staged) this.log(`Cutover ${held.id}: activating ${held.release.version}.`);
      this.target = this.staged = held.release;
      this.checkedAt = now;
      this.checkedOn = this.now();
    } else if (this.staged && releaseKey(this.staged) === releaseKey(held.release)) this.staged = undefined;
  }
  /** An activation the operator approved to end the keeper's shells:
   * the restart stops the keeper instead of handing its processes over. */
  get activationTerminatesShells(): boolean {
    return !!this.cutover?.activate && this.cutover.terminateShells && !!this.staged && releaseKey(this.staged) === releaseKey(this.cutover.release);
  }
  get ready() {
    return !!this.staged && !this.abort.signal.aborted && this.answerAgeMs < 90_000;
  }
  /** The version `activate` would select, while an update is staged. */
  get stagedVersion(): string | undefined {
    return this.staged?.version;
  }
  /** The staged release's installed package directory for this client kind
   * (`.../node_modules/@ricsam/<kind>`), for feature checks against the files
   * the next process will run. */
  get stagedPackageDirectory(): string | undefined {
    return this.staged ? path.join(this.store.releaseDirectory(this.staged), "node_modules", "@ricsam", this.store.kind) : undefined;
  }
  activate() {
    if (!this.staged || this.abort.signal.aborted) throw new Error("No staged update to activate");
    this.store.activate(this.staged);
    this.log(`Restarting into ${this.staged.version}.`);
  }
  /**
   * Deletes the releases this client no longer needs. The worker and
   * the browser call it once their first poll was answered: the worker's
   * keeper is settled by then (started, adopted, or replaced because it was
   * idle), and the updater knows the release the environment wants and any
   * cutover that holds the client. It keeps the current release and the
   * previous one (`retained`), so that a switch back needs no download; every
   * release a running process uses (`releasesInUse`), above all one that a
   * keeper adopted from an older release runs from; and what this updater
   * installs, stages or holds for a cutover. What interrupted installs left
   * goes too. Where the running processes can't be told, every release stays.
   * Nothing awaits between its reading of this updater's state and the
   * renames, so no install, staging or activation of this process comes in
   * between; deleting then runs in the background, and `close` stops it after
   * the directory in progress. A failure is logged and changes nothing else.
   */
  prune(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    if (this.pruning) return this.pruning;
    const pruning: Promise<void> = this.pruneReleases()
      .catch((error: unknown) => {
        this.log(`Could not delete old releases (${updateFailure(error)}); the next start tries again.`);
      })
      .finally(() => {
        if (this.pruning === pruning) this.pruning = undefined;
      });
    this.pruning = pruning;
    return pruning;
  }
  private async pruneReleases() {
    let inUse: Set<string> | undefined, unknown: string | undefined;
    try {
      inUse = await releasesInUse();
    } catch (error) {
      unknown = updateFailure(error);
    }
    if (this.abort.signal.aborted) return;
    let keep: Map<string, RetentionReason> | null = null;
    if (inUse)
      try {
        keep = this.store.retained();
        for (const key of inUse) if (!keep.has(key)) keep.set(key, "in use");
        for (const release of [this.target, this.staged, this.cutover?.release, this.taskRelease, this.cutoverTaskRelease])
          if (release && !keep.has(releaseKey(release))) keep.set(releaseKey(release), "updating");
      } catch (error) {
        keep = null;
        unknown = `its selection is unreadable: ${updateFailure(error)}`;
      }
    const { retired, kept, installs: interrupted, trash, failure: unmoved } = this.store.retire(keep);
    if (unknown) this.log(`Keeping every installed release: which ones running processes use can't be told (${unknown}).`);
    if (unmoved) this.log(`Could not move every release that is no longer needed out of the way (${unmoved}); the next start tries again.`);
    if (!trash.length) return;
    const { deleted, failure } = await this.store.discard(trash, this.abort.signal);
    const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    const earlier = trash.length - retired.length - interrupted, rest = trash.length - deleted;
    const parts = [
      ...(retired.length ? [`${count(retired.length, "release")} no longer needed (${listed(retired)})`] : []),
      ...(interrupted ? [`what ${count(interrupted, "interrupted install")} left`] : []),
      ...(earlier ? [`${count(earlier, "directory", "directories")} an earlier deletion did not finish`] : []),
    ];
    this.log(
      `${rest ? "Deleting" : "Deleted"} ${listed(parts, parts.length)}${kept.length ? `; kept ${listed(kept, kept.length)}` : ""}.` +
        (rest ? ` ${count(rest, "directory", "directories")} still to delete${failure ? ` (${failure})` : ""}: the next start deletes ${rest === 1 ? "it" : "them"}.` : ""),
    );
  }
  async close() {
    this.abort.abort();
    await this.task;
    await this.cutoverTask;
    await this.pruning;
  }
}

/**
 * A process as a lock file names it: its PID and what tells it from a
 * later process with the same PID. On Linux: its start time (clock ticks after
 * boot, field 22 of `/proc/<pid>/stat`), the boot (`boot_id`) and its PID
 * namespace (`/proc/self/ns/pid`). A container restarted with its volume runs
 * the same commands in a new PID namespace, so its new launcher often gets the
 * PID its predecessor recorded, and a PID alone would name it. Docker even
 * reuses the namespace's number (`pid:[…]`) across a restart: the start time
 * is what tells those runs apart. On macOS: its start time as `ps`
 * shows it (`lstart` in UTC, to the second) and the boot
 * (`kern.bootsessionuuid`), as PIDs repeat after a reboot; it has no PID
 * namespaces. On Windows, which hands out PIDs again soon: its creation time
 * (a FILETIME) and the boot counter (windows-native.ts). Where none of these
 * is available a lock names the PID only, as the locks of older releases do.
 */
export type LockProcess = { pid: number; startTime?: string; bootId?: string; pidNamespace?: string };

/** `/proc/<pid>/stat`'s PID, state and start time, or null when it cannot be
 * read (no such process, no procfs). The command, in parentheses, may itself
 * hold ")" and spaces: the fields after it start with the state (field 3). */
function procStat(pid: number | "self"): { pid: number; state: string; startTime: string } | null {
  let text: string;
  try {
    text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const command = text.lastIndexOf(")");
  const fields = text.slice(command + 2).split(" ");
  const id = Number(text.slice(0, text.indexOf(" ")));
  if (command < 0 || !Number.isSafeInteger(id) || !/^\d+$/.test(fields[19] ?? "")) return null;
  return { pid: id, state: fields[0]!, startTime: fields[19]! };
}

/** `ps` and `sysctl` as every process runs them: the C locale, and UTC, so
 * that a start date reads the same after the Mac's time zone changed. */
const MACOS_TOOL_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C", TZ: "UTC" };
/** macOS: `ps`'s state and start date of a process (`lstart` in the C locale,
 * its spaces collapsed as the life vest's process list has them), or null when
 * no process has that PID (`ps` exits with 1 and lists nothing). Throws when
 * `ps` itself fails: that says nothing about the process. */
function psStat(pid: number): { pid: number; state: string; startTime: string } | null {
  let output: string;
  try {
    output = execFileSync("/bin/ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, env: MACOS_TOOL_ENV, stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    const failed = error as { status?: unknown; stdout?: unknown };
    if (failed.status === 1 && !String(failed.stdout ?? "").trim()) return null;
    throw error;
  }
  const fields = output.trim().split(/\s+/);
  if (fields.length < 6) throw new Error(`Unexpected ps output for PID ${pid}`);
  return { pid, state: fields[0]!, startTime: fields.slice(1).join(" ") };
}
/** The process's state and start time where this platform can tell them;
 * null when no process has the PID. Throws when it cannot be told. On
 * Windows a process that exited while something still holds it is `Z`, as
 * a zombie is elsewhere. */
function processStart(pid: number): { pid: number; state: string; startTime: string } | null {
  if (process.platform === "linux") return procStat(pid);
  if (process.platform === "darwin") return psStat(pid);
  if (process.platform === "win32") {
    const found = windowsProcess(pid);
    return found ? { pid, state: found.running ? "R" : "Z", startTime: found.creationTime } : null;
  }
  throw new Error(`No process start times on ${process.platform}`);
}
/** macOS's boot session (`kern.bootsessionuuid`), new at every boot. */
function macosBootSession(): string | null {
  try {
    const value = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 5_000, env: MACOS_TOOL_ENV, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[0-9A-Fa-f-]{16,64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

let ownLockProcess: LockProcess | undefined;
/** This process, as its lock files name it. Without a procfs that shows this
 * process under its own PID (a PID namespace whose /proc is another's), on
 * macOS without `ps` and `sysctl`, or on Windows before `loadWindowsNative`
 * (which runs first in every client that takes such locks, and which this
 * then does not remember), it is the PID alone. */
export function currentLockProcess(): LockProcess {
  if (ownLockProcess) return ownLockProcess;
  const identity: LockProcess = { pid: process.pid };
  if (process.platform === "linux") {
    const stat = procStat("self");
    if (stat?.pid === process.pid) {
      try {
        const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
        const pidNamespace = fs.readlinkSync("/proc/self/ns/pid");
        if (bootId && pidNamespace) Object.assign(identity, { startTime: stat.startTime, bootId, pidNamespace });
      } catch {
        // No boot or namespace identity here: the PID alone.
      }
    }
  } else if (process.platform === "darwin") {
    try {
      const stat = psStat(process.pid), bootId = macosBootSession();
      if (stat && bootId) Object.assign(identity, { startTime: stat.startTime, bootId });
    } catch {
      // `ps` failed: the PID alone.
    }
  } else if (process.platform === "win32") {
    if (!windowsNativeLoaded()) return identity;
    try {
      const own = windowsProcess(process.pid), bootId = windowsBootId();
      if (own && bootId) Object.assign(identity, { startTime: own.creationTime, bootId });
    } catch {
      // The API failed: the PID alone.
    }
  }
  return (ownLockProcess = identity);
}

/**
 * What can be told of the process a lock names. Never this
 * process: a lock with this process's PID was left by an earlier one, such as
 * the previous run of a restarted container (`gone`, `exited`). When both the
 * lock and this machine have the identity, it is `running` only while the same
 * boot (and, on Linux, PID namespace) still has that PID with that start time,
 * and it is not a zombie; otherwise it is `gone`, with why: the lock was taken
 * in another boot (this machine restarted since, or the disk holding it moved
 * to another machine), in another PID namespace (an earlier run of a
 * container), or the process exited. A lock in the PID-only form, or a machine
 * without the identity, is `unverified`, with whether any process has its PID.
 */
export type LockProcessCheck =
  | { state: "running" }
  | { state: "gone"; reason: "another_boot" | "another_namespace" | "exited" }
  | { state: "unverified"; pidInUse: boolean };
export function checkLockProcess(owner: LockProcess): LockProcessCheck {
  if (owner.pid === process.pid) return { state: "gone", reason: "exited" };
  const own = currentLockProcess();
  if (own.startTime && own.bootId && typeof owner.startTime === "string" && typeof owner.bootId === "string" && (process.platform !== "linux" || typeof owner.pidNamespace === "string")) {
    if (owner.bootId !== own.bootId) return { state: "gone", reason: "another_boot" };
    if (owner.pidNamespace !== own.pidNamespace) return { state: "gone", reason: "another_namespace" };
    let stat: ReturnType<typeof processStart>;
    try {
      stat = processStart(owner.pid);
    } catch {
      // This machine could not say: as for a PID-only lock.
      return { state: "unverified", pidInUse: true };
    }
    if (!stat || stat.pid !== owner.pid || stat.startTime !== owner.startTime) return { state: "gone", reason: "exited" };
    // Exited and waiting to be reaped. On Linux a main thread that exited
    // while other threads still run shows as a zombie too: the process has no
    // task left then.
    if (stat.state.startsWith("Z")) {
      if (process.platform !== "linux") return { state: "gone", reason: "exited" };
      try {
        if (fs.readdirSync(`/proc/${owner.pid}/task`).length <= 1) return { state: "gone", reason: "exited" };
      } catch {
        return { state: "gone", reason: "exited" };
      }
    }
    return { state: "running" };
  }
  try {
    process.kill(owner.pid, 0);
    return { state: "unverified", pidInUse: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return { state: "unverified", pidInUse: false };
    // Another user's process has that PID.
    if (code === "EPERM") return { state: "unverified", pidInUse: true };
    throw error;
  }
}

/**
 * Whether the process a lock names still runs, for the locks a stale
 * holder may simply be replaced in (the launcher's, the life vest's, a
 * remote's): `checkLockProcess`, where a PID-only lock runs while any process
 * has its PID, as every lock did when locks named the PID alone.
 */
export function lockProcessRunning(owner: LockProcess): boolean {
  const check = checkLockProcess(owner);
  return check.state === "running" || (check.state === "unverified" && check.pidInUse);
}

/** A start refused because another process of the same client already runs
 * with this state (its launcher lock names it). The message is written for the
 * person starting it: clients print it as is, without a stack trace. */
export class ClientAlreadyRunningError extends Error {
  override name = "ClientAlreadyRunningError";
}

/** Whether this process has heard a stop (`onStopSignals`). */
let stopHeard = false;
let outputWatched = false;
/** How long output that nobody reads any more waits for a stop: less than a
 * life vest waits before it starts a worker again, so that one whose own
 * output nobody reads starts none. */
const UNREAD_OUTPUT_MS = 1_000;

/** Whoever reads a client's output may be gone by its stop: a hangup leaves no
 * terminal to write to, and Ctrl+C also ends the program that the output is
 * piped into (`| tee log`), at once. So from a stop on, stdout and stderr
 * write errors are dropped instead of ending the process mid-shutdown, which
 * would keep a worker's workspace lock, and leave the Chrome open that a
 * browser's start had just opened. A busy Windows computer ends the reader a
 * few tenths of a second before the client hears the same Ctrl+C: a write that
 * fails before a stop waits for one, and ends the process only without. */
function watchOutput(): void {
  if (outputWatched) return;
  outputWatched = true;
  let failed = false;
  const onError = (error: Error) => {
    if (stopHeard || failed) return;
    failed = true;
    setTimeout(() => {
      if (!stopHeard) throw error;
    }, UNREAD_OUTPUT_MS).unref();
  };
  process.stdout.on("error", onError);
  process.stderr.on("error", onError);
}

/** Ctrl+C, a stop request and the hangup of a closed Terminal window stop a
 * client the same way, also when nobody reads its output any more
 * (`watchOutput`). Returns the deregistration. */
export function onStopSignals(stop: (signal: NodeJS.Signals) => void): () => void {
  const events: NodeJS.EventEmitter = process;
  watchOutput();
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
    const handler = () => {
      stopHeard = true;
      stop(signal);
    };
    events.on(signal, handler);
    return [signal, handler] as const;
  });
  return () => {
    for (const [signal, handler] of handlers) events.off(signal, handler);
  };
}

/** A client's arguments for a start that is not the person's own (an update's
 * restart, or a life vest's once a worker of it had started): what the person
 * asked of their own start isn't asked again. `--initial-sync reset` merges
 * instead, and
 * `--keep-awake` and `--no-keep-awake` go: they set the computer's setting
 * once, which someone may have changed since. */
export function restartArguments(args: readonly string[]): string[] {
  return args
    .map((arg, index, all) => (arg === "--initial-sync=reset" ? "--initial-sync=merge" : all[index - 1] === "--initial-sync" && arg === "reset" ? "merge" : arg))
    .filter((arg) => arg !== "--keep-awake" && arg !== "--no-keep-awake");
}

/** Whether `named` (a launcher's CHILD) is the store directory `directory`,
 * at any spelling of its path. */
function sameDirectory(named: string | undefined, directory: string): boolean {
  if (!named) return false;
  if (named === directory) return true;
  try {
    return fs.realpathSync(named) === fs.realpathSync(directory);
  } catch {
    return false;
  }
}

/** The initial CLI remains a small launcher, including under systemd. It reloads
 * the private selected version after orderly exit 75 and on subsequent starts.
 * It never restarts after Ctrl+C, crashes or an unverified installation: the
 * worker's life vest, which the launcher starts, restarts a worker that
 * crashed. */
export async function runUpdatingClient(input: {
  root: string;
  kind: UpdatingClient;
  version: string;
  enabled?: boolean;
  /** How updates install; `installClientRelease` by default. */
  install?: UpdateInstaller;
  /** The floor under the releases this client updates to (`StatePathsFloor`). */
  statePathsFloor?: StatePathsFloor;
  /** `launched` is true in the process the launcher started: a "restart"
   * there exits 75, and the launcher starts the release it selected. The
   * launcher starts its first client right away and another only after such
   * an exit, which the browser client uses to tell an update's restart from
   * the user's start (`startedByUpdateRestart`, by the launcher's age). */
  start(updates: ClientUpdater, context: { launched: boolean }): Promise<"restart" | void>;
  /** Ends, in the launcher, what a client's stop ends, for a stop that no
   * client heard: the one it had started was leaving for an update, or still
   * loading. Answers whether all of it ended. */
  endMissedStop?(): Promise<boolean>;
}) {
  // On Windows the private checks and the locks below ask Windows itself (windows-native.ts).
  await loadWindowsNative();
  // A click into the client's window would hold all of it up (windowsClicksSelectNothing). Each process of the client asks:
  // the launcher may be of an earlier release. Whoever switched it off gives it back, to the shell that started the client.
  const selectAgain = windowsNativeLoaded() ? windowsClicksSelectNothing() : null;
  if (selectAgain) process.once("exit", selectAgain);
  // Automatic updates are on unless a start chose otherwise. A client
  // run from source (`bun run r5d-worker`, version "development") keeps them
  // off: the environment's release would replace the code under development.
  const store = new ClientUpdateStore(input.root, input.kind, input.enabled, input.version !== "development");
  // The launcher names its store in CHILD by the path it computed. A
  // launcher installed by an earlier release computes the old root, which
  // after a move (`r5d-worker move`) is a link to where the state is now, and
  // this release computes the real path: the same directory, so compared by
  // real path, never by spelling. Such a launcher names it by CHILD's earlier
  // name only.
  const isChild = sameDirectory(readLaunchVariable(process.env, CHILD), store.directory);
  // Check selection only after the launcher lock and bootstrap override. A
  // manual package upgrade must be able to replace a damaged old selection.
  if (!isChild && !store.enabled && !fs.existsSync(path.join(store.directory, "current.json"))) {
    const updates = new ClientUpdater(store, input.version, input.install, undefined, undefined, input.statePathsFloor);
    try {
      await input.start(updates, { launched: false });
    } finally {
      await updates.close();
    }
    return;
  }
  if (isChild) {
    const updates = new ClientUpdater(store, input.version, input.install, undefined, undefined, input.statePathsFloor);
    try {
      if ((await input.start(updates, { launched: true })) === "restart") process.exitCode = RESTART;
    } finally {
      await updates.close();
    }
    return;
  }
  // The launcher lock names this launcher's process: its PID and, on
  // Linux, its start time, boot and PID namespace. A lock whose process no
  // longer runs is replaced (lockProcessRunning), and so is one that names
  // none: launchers before `createPrivateJson` left it empty on a full disk.
  const lock = path.join(store.directory, "launcher.json");
  let owner: Partial<LockProcess> | null | undefined;
  try {
    owner = optionalJson(lock) as Partial<LockProcess> | null | undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    fs.unlinkSync(lock);
  }
  if (owner !== undefined) {
    if (!owner || typeof owner !== "object" || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0) throw new Error(`Invalid update launcher lock ${lock}`);
    if (lockProcessRunning(owner as LockProcess))
      throw new ClientAlreadyRunningError(`Another ${clientCommandName(input.kind)} (PID ${owner.pid}) is already running with the state in ${input.root}. Stop it first, or start with a separate --root.`);
    fs.unlinkSync(lock);
  }
  const ours = currentLockProcess();
  createPrivateJson(lock, ours);
  let stopped = false;
  let child: ReturnType<typeof spawn> | undefined;
  const stop = (signal: NodeJS.Signals) => {
    stopped = true;
    // On Windows the console gives Ctrl+C and its window's closing to the
    // child as well, and a signal sent to it would end it at once
    // (TerminateProcess), before it stopped cleanly.
    if (process.platform !== "win32") child?.kill(signal);
  };
  // The child gets the same signal: a hangup stops it as cleanly as Ctrl+C.
  const stopSignals = onStopSignals(stop);
  try {
    store.selectBootstrap(input.version);
    let restarted = false;
    while (!stopped) {
      const selected = store.current();
      const entrypoint = selected ? store.entrypoint(selected) : path.resolve(process.argv[1]!);
      // What the person asked of their own start applies once, never to an
      // unattended update restart of the same running client.
      const own = process.argv.slice(2);
      const args = restarted ? restartArguments(own) : own;
      child = spawn(process.execPath, [...CLIENT_BUN_OPTIONS, entrypoint, ...args], {
        stdio: "inherit",
        env: { ...process.env, ...launchVariableValues(CHILD, store.directory) },
      });
      const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child!.once("error", reject);
        child!.once("exit", (code, signal) => resolve({ code, signal }));
      });
      child = undefined;
      const leaving = code === RESTART;
      if (stopped || !leaving) {
        // No client heard a stop that came as one left for an update, or
        // before the next one had loaded: the signal itself ended that one.
        const missed = stopped && (leaving || signal !== null || (process.platform === "win32" && code === CONSOLE_STOP_CODE));
        const ended = !missed || (await input.endMissedStop?.()) !== false;
        process.exitCode = stopped && leaving ? (ended ? 0 : 1) : (code ?? (signal === "SIGINT" ? 130 : 143));
        break;
      }
      restarted = true;
    }
  } finally {
    stopSignals();
    // Only this launcher's own lock: another one that found it stale may have replaced it.
    const current = optionalJson(lock) as Partial<LockProcess> | null | undefined;
    if (current?.pid === ours.pid && current.startTime === ours.startTime) fs.unlinkSync(lock);
  }
}
