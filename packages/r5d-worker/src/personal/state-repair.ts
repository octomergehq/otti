import path from "node:path";
import { constants, promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { privateAccessProblem } from "@ricsam/r5d-api/private-access";
import { installationDirectoryNames } from "../runtime/workspace/files";
import { gitPath, insideDirectory, replaceFile, syncDirectory, WINDOWS } from "../runtime/workspace/host-files";
import { installationDirectory, realPathOrNull } from "./state-paths";

/**
 * The repair a start makes after its state was moved (`r5d-worker move`, or
 * by hand), before the keeper, the runtime and the workspace authority open
 * the state.
 * The worker records its state directory's absolute path in four kinds of
 * records, and checks three of them at start:
 *
 * - `workbenches.json`: each row's `cwd` ("Invalid retained workbench");
 * - the authority's durable manifests in `workspace.sqlite`: each `cwd`
 *   (`wrong_binding`);
 * - each checkout's `.git` file, `gitdir: <the repository's worktrees/<name>>`
 *   (`unsafe_git`);
 * - each worktree registration's `worktrees/<name>/gitdir`, the checkout's
 *   `.git` (Git's own, which `git worktree prune` acts on).
 *
 * A record that names this worker's state at another place (another root,
 * the installation's directory under its other name) is rewritten to name
 * the state where it is now, only when all three hold:
 *
 * 1. the recorded directory (the record's `workspace/<installation>` or
 *    `workspace-authority/<installation>`) no longer exists, or resolves to
 *    the current one (through the links a move leaves);
 * 2. the path beneath it stays the same;
 * 3. the target exists: for a Git record, the file or directory it names
 *    once rewritten. A `cwd` names a checkout's directory, which may be
 *    missing for good (an archived branch's, one never installed) and is
 *    then as missing at its recorded path: by condition 1 the two paths are
 *    one place, or the recorded one is gone, so the rewrite names the same
 *    thing as before, present or not.
 *
 * Anything else stays as it was, and the start refuses it as before. The
 * repair is idempotent and changes nothing on state that was never moved.
 * Files are replaced atomically with their owner and mode, the database in
 * one transaction. The keeper's `keeper.json`, the `bin/` wrappers, the
 * sockets and `core.gitProxy` are written again by every start, and run
 * history keeps the paths it recorded (the links keep them resolving).
 */

export type StateRecordKind = "workbenches.json" | "manifests" | "checkouts" | "registrations";
/** A record the repair left as it was, and why. `cause` says what kind of
 * record it is: `elsewhere`, it names no directory of this worker's state (a
 * worktree an agent added outside it, `git worktree add /tmp/x`); `gone`, it
 * names this state's earlier place, but what it would name now is not there
 * (a registration of a checkout that was deleted); `other`, anything else (the
 * earlier place still exists elsewhere, a write failed). `installation` when it
 * names the directory of another installation of the same state (a server
 * reset's earlier one), which that installation's own repair reaches. */
export type LeftRecord = { kind: StateRecordKind; file: string; recorded: string; reason: string; cause: "elsewhere" | "gone" | "other"; installation?: string };
export type StateRepair = {
  /** Records rewritten to name the state where it is now. */
  rewritten: Record<StateRecordKind, number>;
  /** Records that named it already. */
  current: Record<StateRecordKind, number>;
  left: LeftRecord[];
  /** Steps that stopped (a directory it may not read, a damaged database). */
  failed: { step: string; reason: string }[];
  /** The checkouts' `.git` files the records lead to, where they are now. */
  pointers: string[];
  /** Kinds a strict inspection did not read: the database, when reading it
   * would make its `-shm` file. */
  unread: StateRecordKind[];
};

type Kind = "workspace" | "workspace-authority";
type Mapped = { state: "current" } | { state: "rewrite"; path: string } | { state: "left"; reason: string; cause: LeftRecord["cause"]; installation?: string };

const NAMES: Record<StateRecordKind, [string, string]> = {
  "workbenches.json": ["workbench row of workbenches.json", "workbench rows of workbenches.json"],
  manifests: ["durable workbench manifest of workspace.sqlite", "durable workbench manifests of workspace.sqlite"],
  checkouts: ["checkout .git file", "checkout .git files"],
  registrations: ["Git worktree registration", "Git worktree registrations"],
};
export const describeRecords = (kind: StateRecordKind, count: number) => `${count} ${NAMES[kind][count === 1 ? 0 : 1]}`;
/** What a record the repair left does; the first two kinds stop the start. */
const CONSEQUENCES: Record<StateRecordKind, (one: boolean) => string> = {
  "workbenches.json": () => "which the start refuses as before (Invalid retained workbench)",
  manifests: () => "which the start refuses as before (wrong_binding)",
  checkouts: (one) => `whose Git ${one ? "directory" : "directories"} the worker refuses as before (unsafe_git)`,
  registrations: (one) => `which Git keeps as ${one ? "it is" : "they are"}`,
};
const STOPS_THE_START = new Set<StateRecordKind>(["workbenches.json", "manifests"]);
const KINDS = Object.keys(NAMES) as StateRecordKind[];
const zero = (): Record<StateRecordKind, number> => ({ "workbenches.json": 0, manifests: 0, checkouts: 0, registrations: 0 });

/** Where this worker's state is now, and how to map a recorded path to it. */
class StatePaths {
  readonly key: string;
  readonly names: string[];
  readonly workspace: string;
  readonly authority: string;
  constructor(
    readonly stateDirectory: string,
    readonly installationId: string,
  ) {
    this.key = path.basename(stateDirectory);
    this.names = installationDirectoryNames(installationId);
    const name = installationDirectory(stateDirectory, installationId);
    this.workspace = path.join(stateDirectory, "workspace", name);
    this.authority = path.join(stateDirectory, "workspace-authority", name);
  }
  current(kind: Kind) {
    return kind === "workspace" ? this.workspace : this.authority;
  }
  /** Where `recorded`, a path in this worker's `kind` directory as some
   * place of the state spelled it, is now. */
  map(recorded: string, kind: Kind): Mapped {
    const current = this.current(kind);
    // Git writes its paths with `/` on Windows.
    if (WINDOWS) recorded = path.normalize(recorded);
    if (insideDirectory(recorded, current)) return { state: "current" };
    if (!path.isAbsolute(recorded) || path.normalize(recorded) !== recorded) return { state: "left", reason: "it is not a normalized absolute path", cause: "other" };
    const marker = `${path.sep}personal${path.sep}${this.key}${path.sep}${kind}${path.sep}`;
    const at = recorded.indexOf(marker);
    if (at < 0) return { state: "left", reason: `it names no ${kind} directory of this worker's state`, cause: "elsewhere" };
    const after = recorded.slice(at + marker.length), slash = after.indexOf(path.sep);
    const name = slash < 0 ? after : after.slice(0, slash);
    if (!this.names.includes(name)) return { state: "left", reason: `it names the directory of another installation (${name})`, cause: "other", installation: name };
    const directory = recorded.slice(0, at + marker.length + name.length), rest = recorded.slice(directory.length);
    let real: string | null;
    try {
      real = realPathOrNull(directory);
    } catch (error) {
      return { state: "left", reason: `${directory} cannot be resolved (${failure(error)})`, cause: "other" };
    }
    if (real !== null && real !== current) return { state: "left", reason: `${directory} still exists, at ${real}, which is not where this worker's state is (${current})`, cause: "other" };
    return { state: "rewrite", path: current + rest };
  }
}

/** Why a step failed, in a few words: an error's code, else its message. */
const failure = (error: unknown) =>
  (typeof (error as NodeJS.ErrnoException | null)?.code === "string" ? (error as NodeJS.ErrnoException).code! : error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);

const lstatOrNull = (target: string) =>
  fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });

/** A private regular file of this user, as the worker reads its records;
 * anything else is left to the reader, which refuses it as before. */
async function privateFile(file: string) {
  const stat = await lstatOrNull(file);
  if (!stat?.isFile()) return null;
  return (WINDOWS ? privateAccessProblem(file, stat, "file") === null : stat.uid === process.getuid?.() && !(stat.mode & 0o077)) ? stat : null;
}

/** Replaces `file` with `text` atomically, through a temporary file named
 * `temporary` beside it, keeping the file's owner and mode. */
async function rewriteFile(file: string, text: string, temporary: string) {
  const before = await fs.lstat(file);
  if (!before.isFile()) throw new Error(`${file} is not a regular file`);
  const next = path.join(path.dirname(file), temporary);
  const handle = await fs.open(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, before.mode & 0o777);
  try {
    await handle.writeFile(text);
    // On Windows the directory's access list is the new file's too.
    if (!WINDOWS) {
      await handle.chmod(before.mode & 0o7777);
      const written = await handle.stat();
      if (written.uid !== before.uid || written.gid !== before.gid) await handle.chown(before.uid, before.gid);
    }
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(next, { force: true });
    throw error;
  }
  await handle.close();
  await replaceFile(next, file);
  await syncDirectory(path.dirname(file));
}
/** A temporary file in a checkout bears the name the workspace sync engine
 * never synchronizes (`APPLY_TEMPORARY`), so one a crash left is never
 * published; elsewhere any private name does. */
const workspaceTemporary = () => `.r5d-sync-${randomBytes(8).toString("hex")}`;
const stateTemporary = (file: string) => `.${path.basename(file)}.${randomBytes(6).toString("hex")}.repair`;

const POINTER = /^gitdir: (.+?)\s*$/;

/** The database for reading only: read-only where SQLite opens a WAL
 * database so (it needs the `-shm` file to exist), else read-write, which
 * changes nothing as long as nothing is written. */
function openForReading(file: string): Database {
  try {
    const db = new Database(file, { readonly: true });
    try {
      db.query("SELECT count(*) FROM sqlite_master").get();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  } catch {
    return new Database(file, { readwrite: true, create: false });
  }
}

async function directories(parent: string): Promise<string[]> {
  const entries = await fs.readdir(parent, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/** Every record of an installation's state, each mapped, and rewritten when
 * `write` is set. */
class StateRecords {
  readonly paths: StatePaths;
  readonly rewritten = zero();
  readonly current = zero();
  readonly left: LeftRecord[] = [];
  /** The checkouts' `.git` files the records name, where they are now. */
  private readonly pointerFiles = new Set<string>();
  readonly pointers: string[] = [];
  readonly unread: StateRecordKind[] = [];
  constructor(
    stateDirectory: string,
    installationId: string,
    private readonly write: boolean,
    /** Reads only what it can read without making a file: a WAL database
     * without its `-shm` (closed cleanly) is left unread. */
    private readonly strict = false,
  ) {
    this.paths = new StatePaths(stateDirectory, installationId);
  }
  private leave(kind: StateRecordKind, file: string, recorded: string, mapped: { reason: string; cause: LeftRecord["cause"]; installation?: string }) {
    this.left.push({ kind, file, recorded, reason: mapped.reason, cause: mapped.cause, ...(mapped.installation ? { installation: mapped.installation } : {}) });
  }
  /** Counts a mapped record, and notes the checkout `.git` of a cwd that now names the state. */
  private seen(kind: StateRecordKind, file: string, recorded: string, mapped: Mapped, cwd = false) {
    if (mapped.state === "left") this.leave(kind, file, recorded, mapped);
    else if (mapped.state === "current") this.current[kind]++;
    const now = mapped.state === "rewrite" ? mapped.path : mapped.state === "current" ? recorded : null;
    if (cwd && now !== null && now !== this.paths.workspace) this.pointerFiles.add(path.join(now, ".git"));
  }

  async workbenchesJson() {
    const file = path.join(this.paths.stateDirectory, "workbenches.json");
    if (!(await privateFile(file))) return;
    let rows: unknown;
    try {
      rows = JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      return; // The runtime refuses it as before.
    }
    if (!Array.isArray(rows)) return;
    const changed: string[] = [];
    for (const row of rows) {
      const cwd = row && typeof row === "object" ? (row as { cwd?: unknown }).cwd : undefined;
      if (typeof cwd !== "string") continue;
      const mapped = this.paths.map(cwd, "workspace");
      this.seen("workbenches.json", file, cwd, mapped, true);
      if (mapped.state === "rewrite") {
        (row as { cwd: string }).cwd = mapped.path;
        changed.push(cwd);
      }
    }
    if (!changed.length) return;
    if (this.write)
      try {
        await rewriteFile(file, canonicalJson(rows), stateTemporary(file));
      } catch (error) {
        for (const cwd of changed) this.leave("workbenches.json", file, cwd, { reason: `the file could not be rewritten (${failure(error)})`, cause: "other" });
        return;
      }
    this.rewritten["workbenches.json"] += changed.length;
  }

  async manifests() {
    const file = path.join(this.paths.authority, "state", "workspace.sqlite");
    if (!(await privateFile(file))) return;
    if (this.strict && !(await lstatOrNull(`${file}-shm`))) {
      this.unread.push("manifests");
      return;
    }
    const db = this.write ? new Database(file, { readwrite: true, create: false }) : openForReading(file);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workbenches'").get()) return;
      const rows = db.query("SELECT id, manifest FROM workbenches WHERE manifest IS NOT NULL").all() as { id: string; manifest: string }[];
      const updates: { id: string; cwd: string; before: string; after: string }[] = [];
      for (const row of rows) {
        let manifest: { cwd?: unknown } | null;
        try {
          manifest = JSON.parse(row.manifest) as { cwd?: unknown } | null;
        } catch {
          continue; // The authority refuses it as before.
        }
        if (!manifest || typeof manifest !== "object" || typeof manifest.cwd !== "string") continue;
        const mapped = this.paths.map(manifest.cwd, "workspace");
        this.seen("manifests", `${file} (workbench ${row.id})`, manifest.cwd, mapped, true);
        if (mapped.state === "rewrite") updates.push({ id: row.id, cwd: manifest.cwd, before: row.manifest, after: canonicalJson({ ...manifest, cwd: mapped.path }) });
      }
      if (!updates.length) return;
      if (this.write) {
        const update = db.query("UPDATE workbenches SET manifest = ? WHERE id = ? AND manifest = ?");
        try {
          db.transaction(() => {
            for (const entry of updates)
              if (update.run(entry.after, entry.id, entry.before).changes !== 1) throw new Error(`workbench ${entry.id} changed while its manifest was repaired`);
          }).immediate();
        } catch (error) {
          for (const entry of updates) this.leave("manifests", `${file} (workbench ${entry.id})`, entry.cwd, { reason: `the database could not be written (${failure(error)})`, cause: "other" });
          return;
        }
      }
      this.rewritten.manifests += updates.length;
    } finally {
      db.close();
    }
  }

  async registrations() {
    const repositories = path.join(this.paths.authority, "repositories");
    for (const repository of await directories(repositories)) {
      const worktrees = path.join(repositories, repository, "worktrees");
      for (const name of await directories(worktrees)) {
        const file = path.join(worktrees, name, "gitdir");
        if (!(await lstatOrNull(file))?.isFile()) continue;
        const recorded = (await fs.readFile(file, "utf8")).trim();
        if (!path.isAbsolute(recorded)) continue; // Git's relative form names no state path.
        const mapped = this.paths.map(recorded, "workspace");
        if (mapped.state === "rewrite" && !(await lstatOrNull(mapped.path))) {
          this.leave("registrations", file, recorded, { reason: `its checkout's .git is not at ${mapped.path}`, cause: "gone" });
          continue;
        }
        this.seen("registrations", file, recorded, mapped);
        if (mapped.state === "left") continue;
        const pointer = mapped.state === "rewrite" ? mapped.path : recorded;
        if (mapped.state === "rewrite") {
          if (this.write)
            try {
              await rewriteFile(file, `${gitPath(mapped.path)}\n`, stateTemporary(file));
            } catch (error) {
              this.leave("registrations", file, recorded, { reason: `it could not be rewritten (${failure(error)})`, cause: "other" });
              continue;
            }
          this.rewritten.registrations++;
        }
        this.pointerFiles.add(pointer);
      }
    }
  }

  async checkouts() {
    for (const file of [...this.pointerFiles].sort()) {
      if (!(await lstatOrNull(file))?.isFile()) continue;
      const pointer = POINTER.exec(await fs.readFile(file, "utf8"));
      if (!pointer || !path.isAbsolute(pointer[1]!)) continue;
      this.pointers.push(file);
      const mapped = this.paths.map(pointer[1]!, "workspace-authority");
      if (mapped.state === "rewrite" && !(await lstatOrNull(mapped.path))?.isDirectory()) {
        this.leave("checkouts", file, pointer[1]!, { reason: `its worktree registration is not at ${mapped.path}`, cause: "gone" });
        continue;
      }
      this.seen("checkouts", file, pointer[1]!, mapped);
      if (mapped.state !== "rewrite") continue;
      if (this.write)
        try {
          await rewriteFile(file, `gitdir: ${gitPath(mapped.path)}\n`, workspaceTemporary());
        } catch (error) {
          this.leave("checkouts", file, pointer[1]!, { reason: `it could not be rewritten (${failure(error)})`, cause: "other" });
          continue;
        }
      this.rewritten.checkouts++;
    }
  }
}

/** Every step in turn. A step that fails (a directory it may not read, a
 * damaged database) leaves what it did not reach as it was, for the start to
 * refuse as before, and is said in `failed`: the repair never stops a start
 * itself, but for a state that holds an installation under two names
 * (`installationDirectory`). */
async function collect(stateDirectory: string, installationId: string, write: boolean, strict = false): Promise<{ records: StateRecords; repair: StateRepair }> {
  const records = new StateRecords(stateDirectory, installationId, write, strict), failed: StateRepair["failed"] = [];
  const steps: [StateRecordKind, () => Promise<void>][] = [
    ["workbenches.json", () => records.workbenchesJson()],
    ["manifests", () => records.manifests()],
    ["registrations", () => records.registrations()],
    ["checkouts", () => records.checkouts()],
  ];
  for (const [kind, step] of steps)
    try {
      await step();
    } catch (error) {
      failed.push({ step: NAMES[kind][1], reason: failure(error) });
    }
  return { records, repair: { rewritten: records.rewritten, current: records.current, left: records.left, failed, pointers: records.pointers, unread: records.unread } };
}

/** Repairs the records of `installationId` in the state directory
 * `stateDirectory` (`<root>/personal/<key>` at its real path) after a move.
 * It logs one line for each kind it repaired, and one for each kind of record
 * it left: always for the kinds that stop the start, the Git records only at
 * the start that repaired something (a registration of a checkout that is
 * gone stays as it was, and needs no line at every start). */
export async function repairMovedState(input: { stateDirectory: string; installationId: string; log?: (line: string) => void }): Promise<StateRepair> {
  const { records, repair } = await collect(input.stateDirectory, input.installationId, true);
  const moved = KINDS.some((kind) => repair.rewritten[kind] > 0);
  if (input.log)
    for (const line of describeStateRepair({ ...repair, left: repair.left.filter((entry) => moved || STOPS_THE_START.has(entry.kind)) }, records.paths.stateDirectory)) input.log(line);
  return repair;
}

/** What `repairMovedState` would do, changing nothing: for a move's plan
 * and its verification. `strict` reads nothing that reading would add a file
 * to (a move's plan, which changes nothing). */
export async function inspectMovedState(input: { stateDirectory: string; installationId: string; strict?: boolean }): Promise<StateRepair> {
  return (await collect(input.stateDirectory, input.installationId, false, input.strict)).repair;
}

/** One line per kind of record that was repaired, one per kind of record
 * left as it was, and one per step that stopped. */
export function describeStateRepair(repair: StateRepair, stateDirectory: string): string[] {
  const lines: string[] = [];
  for (const kind of KINDS) if (repair.rewritten[kind]) lines.push(`state moved: ${describeRecords(kind, repair.rewritten[kind])} repaired to name ${stateDirectory}`);
  for (const kind of KINDS) {
    const left = repair.left.filter((entry) => entry.kind === kind);
    if (!left.length) continue;
    const shown = left.slice(0, 3).map((entry) => `${entry.recorded} in ${entry.file}: ${entry.reason}`).join("; ");
    lines.push(`state moved: ${describeRecords(kind, left.length)} left as ${left.length === 1 ? "it was" : "they were"}, ${CONSEQUENCES[kind](left.length === 1)}: ${shown}${left.length > 3 ? `; and ${left.length - 3} more` : ""}`);
  }
  for (const { step, reason } of repair.failed) lines.push(`state moved: the repair of the ${step} stopped (${reason}); what it did not reach is as it was`);
  return lines;
}
