import { z } from "zod";
import { CLI_COMMAND_HEADER, FRONT_DOOR_COMMAND_NAMES, type FrontDoorCommand } from "./command-names";
import { isHostAbsolutePath, isWindowsAbsolutePath } from "./host-paths";
import { ProtocolRange } from "./runtime-protocol";

/** The metadata key under which a personal worker or browser reports its typed
 * identity, at registration and on every poll that carries metadata. Inside
 * metadata rather than beside it: a server that predates the identity keeps it
 * as free-form metadata instead of refusing the registration, so a client
 * stays able to register (and to learn its update target) whatever the server
 * release. A current server validates it, stores it in its own column and
 * removes it from the free-form metadata. */
export const CLIENT_IDENTITY_METADATA_KEY = "clientIdentity";

/** Fields are only ever added, never changed in meaning: unknown fields are
 * dropped, so an earlier server accepts a later client's identity. */
const label = (max: number) => z.string().min(1).max(max);
const Version = label(200);
const Capabilities = z.array(label(100)).max(200);

export const ClientPackageIdentity = z.object({
  name: z.enum(["@ricsam/r5d-worker", "@ricsam/r5d-browser"]),
  /** The exact running package version. */
  version: Version,
  /** The `X.Y.Z` release the version was cut from; null for a version that is not one. */
  baseVersion: z.string().regex(/^\d+\.\d+\.\d+$/).nullable(),
  /** The full source revision of a revision-stamped version (`…g<sha>`); null otherwise. */
  sourceRevision: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
});
export type ClientPackageIdentity = z.infer<typeof ClientPackageIdentity>;

/** A client's automatic update policy as it runs. `source` says how it was
 * chosen: `explicit` by `--auto-update`/`--no-auto-update` on this start,
 * `saved` inherited from a choice an earlier start saved, `default` inherited
 * because no choice was ever made. */
export const ClientUpdatePolicy = z.object({
  enabled: z.boolean(),
  state: z.enum(["disabled", "current", "downloading", "waiting", "failed"]),
  /** The release the updater selected and is downloading, waiting to switch to or failed to install. */
  selectedVersion: Version.nullable(),
  source: z.enum(["explicit", "saved", "default"]),
  /** The build an operator-led cutover asked the client to stage without
   * activating it: downloading, verified (with when it last passed
   * verification, client clock) or failed. Absent from clients that predate
   * cutovers; an earlier server drops it. */
  staged: z.object({
    cutoverId: label(100),
    version: Version,
    state: z.enum(["downloading", "verified", "failed"]),
    verifiedAt: z.string().max(64).nullable(),
  }).nullable().optional(),
});
export type ClientUpdatePolicy = z.infer<typeof ClientUpdatePolicy>;

/** How the client process was started: `npx` when npx ran it from its
 * cache, with the registry npx installed it from (null for npm's default
 * registry); `package` for an installed copy (a global npm or Bun install, a
 * checkout). `installer` is who installed the command the client's PATH
 * runs: Bun's global install or npm's, absent when unknown and from clients
 * that predate it. `command` is the front door that started it:
 * `otti-worker` or `otti-browser`, absent when it
 * was started by its own command (`r5d-worker`, `r5d-browser`: an install
 * from before the front doors) and from clients that predate them. Settings'
 * manual update and Update CLIs install the same way. Not strict: an older
 * server drops fields it doesn't know. */
export const ClientLaunch = z.object({
  method: z.enum(["npx", "package"]),
  registry: z.string().min(1).max(500).nullable(),
  installer: z.enum(["bun", "npm"]).optional(),
  command: z.enum(FRONT_DOOR_COMMAND_NAMES as [FrontDoorCommand, ...FrontDoorCommand[]]).optional().catch(undefined),
});
export type ClientLaunch = z.infer<typeof ClientLaunch>;

/** The personal keeper process a worker adopted or started. It runs the code of
 * the worker release that started it, which may be older than the worker. */
export const KeeperIdentity = z.object({
  /** Package version of the worker release that started the keeper. */
  version: Version,
  /** The executor wire protocol range the keeper answers with. */
  protocol: ProtocolRange,
  /** Format of its executor store (`receipts.sqlite`); null for a keeper that predates reporting it. */
  storeFormat: z.number().int().positive().nullable(),
  /** Started by an earlier worker process and adopted by this one. */
  adopted: z.boolean(),
  startedAt: z.string().max(64),
  /** What its executor advertises in its hello, such as `host-lifetime-v1`:
   * whether commands still end after an hour and on a lost server.
   * Absent from workers that predate reporting it. */
  capabilities: z.array(z.string().max(100)).max(64).optional(),
  /** Keepers of earlier generations beside it, newest first: a worker that
   * adopted a keeper without what its release requires of one (such as
   * `host-output-batched-v1`) while that keeper still ran processes, or whose
   * keeper could no longer save what it runs, started this one beside it for
   * every new command, and keeps the earlier one for the processes it runs
   * and then for their finished output. Each with its
   * release, its start, its live processes (null when unknown) and whether it
   * renews its authority. Absent while there is none, and from workers that
   * predate it. */
  predecessors: z
    .array(z.object({ version: Version, startedAt: z.string().max(64), liveRuns: z.number().int().min(0).max(100_000).nullable(), renewing: z.boolean() }))
    .max(64)
    .optional(),
});
export type KeeperIdentity = z.infer<typeof KeeperIdentity>;
/** A keeper whose commands last as long as they run: no runtime limit
 * of its own, and a lost server ends none of them. */
export const KEEPER_LIFETIME_CAPABILITY = "host-lifetime-v1";
/** A keeper that a command's output never holds up: it writes output in
 * batches without waiting for the disk, makes it durable in the background,
 * and slows down a command whose output it cannot keep up with instead of
 * falling behind. A keeper without it waits for the disk on every write of
 * every command, so one command that prints without pause can keep it from
 * answering its worker, and the worker from taking any work. */
export const KEEPER_OUTPUT_CAPABILITY = "host-output-batched-v1";

const Host = {
  platform: label(64),
  arch: label(64),
  hostname: z.string().max(255),
};

/** The shells a worker runs terminals and agent commands in: the
 * POSIX-family shells whose `-c` and `-i` both rely on, and, on a native
 * Windows remote, PowerShell 7 (`pwsh`), Windows
 * PowerShell 5.1 (`powershell`) and `cmd`, which its keeper runs a command
 * in by their own rules (`shell-command.ts`). A login shell of any other kind
 * (fish, nushell, tcsh) is never used. A request and a recorded argv name a
 * shell by its path with `-c`, whichever shell it is. */
export const SHELL_NAMES = ["bash", "zsh", "sh", "pwsh", "powershell", "cmd"] as const;
export const ShellName = z.enum(SHELL_NAMES);
export type ShellName = z.infer<typeof ShellName>;
/** The shells that serve for one another: a shell the worker lacks
 * falls back to another of its family, in this order, and never to another
 * family's, which would run something other than what was written. */
export const SHELL_FAMILIES: ReadonlyArray<{ name: string; shells: readonly ShellName[] }> = Object.freeze([
  { name: "POSIX shell", shells: ["bash", "zsh", "sh"] },
  { name: "PowerShell", shells: ["pwsh", "powershell"] },
  { name: "cmd", shells: ["cmd"] },
]);
export function shellFamily(name: ShellName) {
  return SHELL_FAMILIES.find((family) => family.shells.includes(name))!;
}
/** The shells only a native Windows remote has. */
export const WINDOWS_SHELL_NAMES: readonly ShellName[] = Object.freeze(["pwsh", "powershell", "cmd"]);
/** The longest line cmd reads (8191 characters): a command for cmd with a
 * longer line is refused, never cut. */
export const CMD_LINE_MAX = 8191;
/** Why a command cannot run in `shell` as it is written, or null. cmd runs
 * a command as a batch file (`shell-command.ts`), and reads at most
 * CMD_LINE_MAX characters of a line. */
export function shellCommandProblem(shell: ShellName | null, command: string): string | null {
  if (shell !== "cmd") return null;
  const lines = command.split(/\r\n|\r|\n/);
  const index = lines.findIndex((line) => line.length > CMD_LINE_MAX);
  if (index < 0) return null;
  return `Line ${index + 1} of the command has ${lines[index]!.length} characters, and cmd reads at most ${CMD_LINE_MAX} of a line: split it, or put the work in a file the command runs.`;
}
/** An executable on a worker's host, a shell's or the worker's Bun's:
 * absolute, `/…` or, on a native Windows remote, a Windows path such as Git
 * Bash's `C:\Program Files\Git\bin\bash.exe`. */
const ExecutablePath = z.string().min(2).max(4096).refine((value) => isHostAbsolutePath(value) && !value.includes("\0"), "Absolute path required");

/** Which supported shell an executable is, from its file name:
 * `/opt/homebrew/bin/bash` is bash, `/usr/bin/fish` none. A Windows path
 * names its program without regard to case and with its `.exe`:
 * `C:\Program Files\Git\bin\bash.exe` is bash, `C:\WINDOWS\system32\cmd.exe`
 * cmd. The Windows shells are a Windows path's alone: `/usr/bin/pwsh` is
 * none, as no worker runs PowerShell outside Windows. */
export function shellName(file: string): ShellName | null {
  if (isWindowsAbsolutePath(file)) {
    const base = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1).toLowerCase();
    if (!base.endsWith(".exe")) return null;
    const name = base.slice(0, -4);
    return (SHELL_NAMES as readonly string[]).includes(name) ? (name as ShellName) : null;
  }
  const base = file.slice(file.lastIndexOf("/") + 1);
  return (SHELL_NAMES as readonly string[]).includes(base) && !WINDOWS_SHELL_NAMES.includes(base as ShellName) ? (base as ShellName) : null;
}

export const WorkerShell = z.object({
  /** The shell terminals and agent commands use unless a request names another. */
  name: ShellName,
  path: ExecutablePath,
  /** What chose it: `r5d-worker start --shell`, the user's login shell
   * (`$SHELL`, else the passwd entry), or nothing (no login shell known; on
   * Windows, Git Bash unless `--shell` names another). */
  source: z.enum(["option", "login", "default"]),
  /** Set when this is not the shell it was given: that one is not bash, zsh
   * or sh, or not installed (the fallback is bash, then sh; on Windows the
   * other PowerShell), or a login shell that is plain sh (bash replaces it
   * where installed). */
  fallback: z.object({ requested: z.string().min(1).max(4096), reason: z.enum(["unsupported", "missing", "sh"]) }).nullable(),
  /** Every supported shell found on the machine; a request may name one.
   * pwsh, powershell and cmd only on a native Windows remote, and only from
   * a release that runs them: an earlier one reports none of them. */
  available: z.object({
    bash: ExecutablePath.optional(),
    zsh: ExecutablePath.optional(),
    sh: ExecutablePath.optional(),
    pwsh: ExecutablePath.optional(),
    powershell: ExecutablePath.optional(),
    cmd: ExecutablePath.optional(),
  }),
}).refine((shell) => shellName(shell.path) === shell.name, "The shell's name must match its path");
export type WorkerShell = z.infer<typeof WorkerShell>;

/** What a worker that predates reporting its shells ran agent commands in. */
export const LEGACY_AGENT_SHELL = "/bin/sh";

/** A tool's version as it printed it, such as `2.43.0` or `1.3.2-canary.1+a1b2c3`. */
const ToolVersion = z.string().regex(/^\d+(?:\.\d+)+(?:[-+][0-9A-Za-z][0-9A-Za-z.+-]*)?$/).max(64);
/** What `docker version` answered as the worker's user: `usable` when
 * a Docker Engine answered, `unusable` when a `docker` command is there but no
 * engine it can use answered, `missing` when there is no `docker` command. */
export const DOCKER_STATES = ["usable", "unusable", "missing"] as const;
/** Why Docker is unusable: `permission`, the user may not use the Docker
 * socket; `not_running`, no daemon answers at it; `not_responding`, docker
 * didn't answer in time; `error`, any other failure. */
export const DOCKER_UNUSABLE_REASONS = ["permission", "not_running", "not_responding", "error"] as const;
export const WorkerTools = z.object({
  /** The version of the `git`, `node` and `bun` that agents' commands run;
   * null when they find none, or it did not print its version in time. */
  git: ToolVersion.nullable(),
  node: ToolVersion.nullable(),
  bun: ToolVersion.nullable(),
  docker: z.object({
    state: z.enum(DOCKER_STATES),
    /** The Docker Engine's (server's) version; null unless usable. */
    version: ToolVersion.nullable(),
    /** Null unless unusable. */
    reason: z.enum(DOCKER_UNUSABLE_REASONS).nullable(),
    /** docker's own first error line, null unless unusable. */
    detail: z.string().min(1).max(200).nullable(),
  }),
  /** Where agents' commands look for programs: where the person's own terminal
   * does. `shell` is the shell the worker asked for its search path when it
   * started. `read` is false when that shell gave none, which leaves what it
   * said at an earlier start, else the worker's own search path and the
   * folders of the usual installers. Absent on Windows, where they look where
   * every program there does, and from workers that predate it, which look in
   * `/usr/local/bin`, `/usr/bin` and `/bin` only. */
  searchPath: z.object({ shell: ExecutablePath, read: z.boolean() }).optional(),
  /** When the worker checked, by its clock. */
  checkedAt: z.string().max(64),
});
export type WorkerTools = z.infer<typeof WorkerTools>;

/** The Bun a worker process runs on: its version (`process.versions.bun`)
 * and its executable (`process.execPath`), the Bun that ran its command or
 * the one its launcher found (`findBun`), with which its life vest and its
 * updater start it again. It need not be the Bun agents' commands find
 * (`WorkerTools.bun`): their PATH is the one of the person's own shell. */
export const WorkerRuntime = z.object({
  bun: ToolVersion,
  path: ExecutablePath,
});
export type WorkerRuntime = z.infer<typeof WorkerRuntime>;

/** What a worker's life vest did to revive it:
 * `stopped`, it found the worker or its keeper stopped by a signal and resumed
 * them, `processes` processes in all (with other processes of the user that
 * the same stop froze); `exited`, the worker exited by itself (`exitCode`, or
 * the `signal` that ended it) and the life vest started it again; `hung`, its
 * heartbeat stopped, so the life vest stopped it (`killed` when it had to
 * SIGKILL it) and started it again. Consecutive revivals alike are one entry
 * (`count`), dated at the latest. */
export const LifeVestRevival = z.object({
  at: z.string().max(64),
  reason: z.enum(["stopped", "exited", "hung"]),
  count: z.number().int().min(1).max(1_000_000_000),
  processes: z.number().int().min(0).max(1_000_000).nullable(),
  exitCode: z.number().int().min(-1_000_000).max(1_000_000).nullable(),
  signal: z.string().min(1).max(32).nullable(),
  killed: z.boolean().nullable(),
});
export type LifeVestRevival = z.infer<typeof LifeVestRevival>;
/** The most revivals a life vest keeps and reports, the latest last. */
export const LIFE_VEST_REVIVALS_KEPT = 10;
/** The life vest a worker runs under: its release, when it started (its
 * clock), whether it can resume itself when every process of its user is
 * stopped at once (a kernel timer, Linux only), and its latest revivals. */
export const LifeVestIdentity = z.object({
  version: Version,
  startedAt: z.string().max(64),
  selfResume: z.boolean(),
  revivals: z.array(LifeVestRevival).max(LIFE_VEST_REVIVALS_KEPT),
});
export type LifeVestIdentity = z.infer<typeof LifeVestIdentity>;

/** An absolute path on the client's host (a Windows path on a native Windows remote). */
const HostPath = z.string().min(1).max(4096).refine((value) => isHostAbsolutePath(value) && !value.includes("\0"), "Absolute path required");
/** What a path of the names report is: `root`, a worker's root (as given,
 * and where it is); `installation`, a worker's directory of its
 * installation; `signIn`, the file its sign-in came from; `browserBase`, a
 * browser's state directory. A later client may name another kind, which an
 * earlier server keeps as it is. */
export const CLIENT_NAMES_PATH_KINDS = ["root", "installation", "signIn", "browserBase"] as const;
export type ClientNamesPathKind = (typeof CLIENT_NAMES_PATH_KINDS)[number];
/**
 * Which of r5d's earlier names a worker or browser still uses, so that its
 * owner and operators can see what is left to move (`client-names.ts`):
 * - `stateDirectory`: where its state is, at its real path;
 * - `earlier`: the paths it uses that carry the earlier names (a component
 *   `r5d`, `.r5d` or `r5d-…`), each with what it is (`CLIENT_NAMES_PATH_KINDS`);
 * - `launcher`: the release of the launcher that started it, from its launch
 *   record (null: a launcher from before records named it, or none), and the
 *   names its launch variables came under: `otti`, `earlier` (only the
 *   earlier ones: a launcher installed from a release before the names) or
 *   `none` (no launcher's variables).
 * Clean: no path, and no launcher that passes only the earlier names.
 */
export const ClientNames = z.object({
  stateDirectory: HostPath,
  earlier: z.array(z.object({ kind: z.string().regex(/^[A-Za-z]{1,32}$/), path: HostPath })).max(8),
  launcher: z.object({ version: Version.nullable(), variables: z.enum(["otti", "earlier", "none"]) }),
});
export type ClientNames = z.infer<typeof ClientNames>;
/** Whether a names report shows nothing of the earlier names. */
export const clientNamesClean = (names: ClientNames) => names.earlier.length === 0 && names.launcher.variables !== "earlier";

/** The shell a command runs in on a worker, or why it runs in none. */
export type WorkerShellSelection =
  | { ok: true; path: string; fallback: { requested: ShellName; path: string } | null }
  | { ok: false; requested: ShellName; message: string };

/** The shell a command runs in on a worker: the one the request names, else
 * the worker's own. A named shell the worker lacks falls back within its
 * family (`SHELL_FAMILIES`: zsh to bash to sh, pwsh to powershell and back)
 * and says so: a preference never fails a command. A request whose whole
 * family the worker lacks is refused (`ok: false`), naming the worker's
 * shells: PowerShell run in bash, or bash in cmd, would run something other
 * than what was written. A worker that reports no shells (an earlier
 * release) runs a POSIX shell's command in `legacy`, as before. */
export function selectWorkerShell(
  shell: WorkerShell | null | undefined,
  requested?: ShellName,
  legacy = LEGACY_AGENT_SHELL,
): WorkerShellSelection {
  if (!requested) return { ok: true, path: shell?.path ?? legacy, fallback: null };
  const family = shellFamily(requested);
  if (!shell) {
    if (family.shells.includes("sh")) return { ok: true, path: legacy, fallback: shellName(legacy) !== requested ? { requested, path: legacy } : null };
    return { ok: false, requested, message: shellUnavailableMessage(requested, [legacy]) };
  }
  const path = shell.available[requested];
  if (path) return { ok: true, path, fallback: null };
  // zsh falls back to bash, then sh; bash and sh to each other.
  const order = requested === "zsh" ? ["bash", "sh"] : family.shells.filter((name) => name !== requested && name !== "zsh");
  for (const name of order as ShellName[]) {
    const replacement = shell.available[name];
    if (replacement) return { ok: true, path: replacement, fallback: { requested, path: replacement } };
  }
  const shells = SHELL_NAMES.filter((name) => shell.available[name]);
  return { ok: false, requested, message: shellUnavailableMessage(requested, shells.length ? shells : [shell.name]) };
}

/** Why a request for `requested` runs nowhere: the worker has no shell of its
 * family, and these are the shells it has (names, or a legacy path). */
export function shellUnavailableMessage(requested: ShellName, shells: readonly string[]): string {
  const family = shellFamily(requested);
  const listed = (names: readonly string[], last: string) => names.length > 1 ? `${names.slice(0, -1).join(", ")} ${last} ${names.at(-1)}` : names[0] ?? "none";
  const what = family.shells.length > 1 ? `${family.name} (${listed(family.shells, "or")})` : requested;
  return `This worker has no ${what}: its shell${shells.length > 1 ? "s are" : " is"} ${listed(shells, "and")}. Nothing ran.`;
}

/** A worker's description: one line, written by its owner, that tells
 * agents and people choosing a worker what the machine is for. */
export const WORKER_DESCRIPTION_MAX_LENGTH = 200;
/** Line breaks (including U+2028/2029), tabs and other control characters. */
const hasLineBreakOrControl = (value: string) => [...value].some((char) => {
  const code = char.codePointAt(0)!;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
});
export const WorkerDescription = z.string().min(1).max(WORKER_DESCRIPTION_MAX_LENGTH)
  .refine((value) => value === value.trim() && !hasLineBreakOrControl(value), "One line of text without control characters or surrounding spaces");
/** A description as a person typed it: surrounding spaces are dropped and an
 * empty one clears it (null). Line breaks, tabs and other control characters,
 * and more than WORKER_DESCRIPTION_MAX_LENGTH characters, are refused. */
export function parseWorkerDescription(input: string): { ok: true; description: string | null } | { ok: false; error: string } {
  const value = input.trim();
  if (!value) return { ok: true, description: null };
  if (hasLineBreakOrControl(value)) return { ok: false, error: "A worker description is one line of text: no line breaks, tabs or control characters" };
  if (value.length > WORKER_DESCRIPTION_MAX_LENGTH) return { ok: false, error: `A worker description has at most ${WORKER_DESCRIPTION_MAX_LENGTH} characters` };
  return { ok: true, description: value };
}

export const WorkerClientIdentity = z.object({
  kind: z.literal("worker"),
  package: ClientPackageIdentity.refine((value) => value.name === "@ricsam/r5d-worker", "A worker reports the worker package"),
  /** Null until the worker has opened its keeper: registration comes first. */
  keeper: KeeperIdentity.nullable(),
  /** The runtime hello the worker's executor adapter speaks. The server names
   * it in the adapter hello of the worker's lease. */
  adapter: z.object({ protocol: ProtocolRange, capabilities: z.array(label(100)).min(1).max(100) }),
  /** Null for a worker started without an updater (embedded or tests). */
  updatePolicy: ClientUpdatePolicy.nullable(),
  /** Its default shell and the shells it has. Absent from workers that
   * predate it: their agent commands run in /bin/sh. */
  shell: WorkerShell.optional(),
  /** The `--description` this worker process was started with, null
   * when none. The server's stored description takes it when it differs from
   * the previous start's, so an edit in Settings outlives restarts with the
   * same option. Absent from workers that predate it. */
  description: WorkerDescription.nullable().optional(),
  /** False for a remote (`r5d-worker start --remote`): a machine that
   * runs commands and file tools but holds no workspace. Absent from workers
   * that predate it, which all hold one. */
  workspace: z.boolean().optional(),
  /** How it was started. Absent from workers that predate it. */
  launch: ClientLaunch.optional(),
  /** The tools agents' commands find on it. Absent from workers that
   * predate it, and until a starting worker's first check finishes: unknown,
   * not missing. A report that fails its schema is dropped alone, so it never
   * costs the rest of the identity. */
  tools: WorkerTools.optional().catch(undefined),
  /** The Bun it runs on. Absent from workers that predate it. A report that
   * fails its schema is dropped alone, like `tools`. */
  runtime: WorkerRuntime.optional().catch(undefined),
  /** The life vest it runs under: every `r5d-worker start` runs its
   * worker under one. Absent from workers that predate it, and until the
   * worker has read what its life vest wrote. A report that fails its schema
   * is dropped alone, like `tools`. */
  lifeVest: LifeVestIdentity.optional().catch(undefined),
  /** Which of the earlier names it still uses (`ClientNames`). Absent from
   * workers that predate it. A report that fails its schema is dropped
   * alone, like `tools`. */
  names: ClientNames.optional().catch(undefined),
  ...Host,
  /** Names of the capability flags it sets. */
  capabilities: Capabilities,
});
export type WorkerClientIdentity = z.infer<typeof WorkerClientIdentity>;

/** The capability a remote reports: it answers relay requests of kind
 * `remote` and nothing that needs a workspace. */
export const REMOTE_EXECUTION_CAPABILITY = "remoteExecution";
/** Commands of the terminal API without a PTY: an `open` with
 * `pty: false`, as `r5dctl shell -c` sends outside a terminal, runs the
 * command with its stdout and stderr apart and its stdin a pipe. A worker
 * without it ignores the field and opens a PTY; a remote without it would
 * refuse the field, so the server refuses such an open for it. */
export const TERMINAL_PIPES_CAPABILITY = "terminalPipes";
/** Input with NUL: Ctrl-Space or Ctrl-@ typed into a terminal, or a
 * NUL byte in a command's piped input. A worker or remote with it delivers
 * such input, or, under an adopted keeper that predates it, refuses it
 * definitely (`nul_input_unsupported`) and leaves its checkout unaffected. A
 * worker without it refused it as an unknown outcome and blocked the checkout
 * for an operator, so the server refuses such input to it before sending it. */
export const NUL_INPUT_CAPABILITY = "nulInput";
/** Capability flags only a worker with a workspace can report. A declared
 * minimum client contract never requires them of a remote. */
export const WORKSPACE_CAPABILITIES: readonly string[] = Object.freeze([
  "durableWorkspace", "outerWorkspace", "outerCheckpoints", "fileWalk", "fileSearch", "agentFileReads", "gitReceipts",
  "publishReceipts", "artifactSource", "artifactSync",
]);
/** Whether a reported identity is a remote's: a worker that says it holds no workspace. */
export function isRemoteIdentity(identity: { kind: string; workspace?: boolean } | null | undefined): boolean {
  return identity?.kind === "worker" && identity.workspace === false;
}

export const BrowserClientIdentity = z.object({
  kind: z.literal("browser"),
  package: ClientPackageIdentity.refine((value) => value.name === "@ricsam/r5d-browser", "A browser reports the browser package"),
  /** Null until Chrome has been launched or adopted: registration comes first. */
  chromiumVersion: Version.nullable(),
  updatePolicy: ClientUpdatePolicy.nullable(),
  /** How it was started. Absent from browsers that predate it. */
  launch: ClientLaunch.optional(),
  /** Which of the earlier names it still uses, with its state directory
   * (`ClientNames`). Absent from browsers that predate it; dropped alone when
   * it fails its schema. */
  names: ClientNames.optional().catch(undefined),
  ...Host,
  capabilities: Capabilities,
});
export type BrowserClientIdentity = z.infer<typeof BrowserClientIdentity>;

export const ClientIdentity = z.discriminatedUnion("kind", [WorkerClientIdentity, BrowserClientIdentity]);
export type ClientIdentity = z.infer<typeof ClientIdentity>;

/** The release parts of a package version: `0.0.194`, `0.0.194-rev.g<sha>` and
 * `0.0.194-prod.<stamp>.g<sha>` all have base `0.0.194`; only the stamped ones
 * name a source revision. */
export function packageReleaseParts(version: string): Pick<ClientPackageIdentity, "baseVersion" | "sourceRevision"> {
  const base = /^(\d+\.\d+\.\d+)(?:-|$)/.exec(version)?.[1] ?? null;
  const revision = base ? (/-(?:.+\.)?g([a-f0-9]{40})$/.exec(version)?.[1] ?? null) : null;
  return { baseVersion: base, sourceRevision: revision };
}

export function clientPackageIdentity(name: ClientPackageIdentity["name"], version: string): ClientPackageIdentity {
  return { name, version, ...packageReleaseParts(version) };
}

/** Capability names from flag records (names set to `true`) and name lists, sorted and unique. */
export function clientCapabilityNames(...sources: Array<Readonly<Record<string, unknown>> | readonly string[]>): string[] {
  const names = new Set<string>();
  for (const source of sources) {
    if (Array.isArray(source)) for (const name of source) names.add(name);
    else for (const [name, value] of Object.entries(source)) if (value === true) names.add(name);
  }
  return [...names].sort();
}

/** r5dctl names its own release on every API request, and the command
 * it was started by (`otti` or `r5dctl`, `CLI_COMMAND_HEADER`). Informational:
 * no server refuses a request for them. */
export const R5DCTL_VERSION_HEADER = "x-r5dctl-version";
export const R5DCTL_SOURCE_REVISION_HEADER = "x-r5dctl-source-revision";
/** What `r5d-worker auth --enroll` says of the user account it runs as: whether somebody is signed in there, in one of its
 * usual configuration files (`saved` or `none`). A team's worker may be nobody's own. */
export const MACHINE_SIGN_IN_HEADER = "x-r5d-machine-sign-in";
export type MachineSignIn = "none" | "saved";
export function r5dctlIdentityHeaders(version: string, command?: string): Record<string, string> {
  const { sourceRevision } = packageReleaseParts(version);
  return { [R5DCTL_VERSION_HEADER]: version, ...(sourceRevision ? { [R5DCTL_SOURCE_REVISION_HEADER]: sourceRevision } : {}), ...(command ? { [CLI_COMMAND_HEADER]: command } : {}) };
}
