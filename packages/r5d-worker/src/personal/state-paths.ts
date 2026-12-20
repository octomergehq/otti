import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { ClientConnectionError } from "@ricsam/r5d-api/client-connection";
import { canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { installationDirectoryName } from "../runtime/workspace/files";

/**
 * Where a worker keeps its state:
 *
 * - the root: `--root`, else OTTI_WORKER_ROOT, else a default root. New state
 *   goes to `~/.local/share/otti`; state that is in `~/.local/share/r5d`, the
 *   default of earlier releases, stays there until the person who runs the
 *   worker moves it (`r5d-worker move`, `state-move.ts`). A root is used at
 *   its real path, so the link a move leaves at the old path leads a start to
 *   the state.
 * - the state directory `<root>/personal/<key>`, the key hashing the server
 *   and the label (`personalWorkerKey`), never the path.
 * - an installation's directories in it, `workspace/`, `workspace-authority/`,
 *   `remote/` and `remote-state/`, each named after the installation ID
 *   without its `r5d-` prefix (`prod-1a2b3c4d` for `r5d-prod-1a2b3c4d`), or
 *   with it where the state already has it (`installationDirectory`).
 *
 * No start lands on fresh state while the worker's old state exists: the
 * place that holds a worker's state wins, and state in two places is refused.
 * A state a merge moved into another root (`r5d-worker move --to <another
 * worker root>`) leaves a link at its old name, which a start with the old
 * root follows to the other root (`mergedStateRoot`).
 */

/** A start refused for a setting or a state only the person starting it can
 * change: the retired root variable, a worker's state in two places, a move
 * that was interrupted. Like a refused credential it ends `start` with
 * CLIENT_CREDENTIAL_EXIT_CODE (EX_CONFIG), so a service manager doesn't start
 * it again and again (`RestartPreventExitStatus=78`). */
export class WorkerSettingError extends ClientConnectionError {
  override name = "WorkerSettingError";
}

/** The default root of new state. */
export const DEFAULT_WORKER_ROOT = () => path.join(os.homedir(), ".local", "share", "otti");
/** The default root of earlier releases, which keeps the state it holds
 * until that state is moved. */
export const EARLIER_DEFAULT_WORKER_ROOT = () => path.join(os.homedir(), ".local", "share", "r5d");

/** The name of a worker's state directory in `<root>/personal/`: the server
 * and the label hashed, so a moved state keeps its identity. */
export function personalWorkerKey(baseUrl: string, label: string): string {
  return createHash("sha256").update(canonicalJson([baseUrl, label])).digest("hex").slice(0, 32);
}

/** Whether anything is at `target`, a link included: only a missing entry, or
 * a missing directory above it, is a definite no. */
export function occupied(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** `target`'s real path, or null when nothing is there (a link that leads
 * nowhere included). */
export function realPathOrNull(target: string): string | null {
  try {
    return realpathSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return null;
    throw error;
  }
}

/** Whether `target` is a directory itself, not a link to one. */
export function isRealDirectory(target: string): boolean {
  try {
    return lstatSync(target).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** The path with every existing component resolved, so that a symlinked
 * spelling cannot hide containment, and a root reached through a link (the
 * one a move leaves at the old path) is used where it is. */
export function canonicalPath(target: string): string {
  const missing: string[] = [];
  for (let existing = target; ; ) {
    try {
      return path.join(realpathSync(existing), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    const parent = path.dirname(existing);
    if (parent === existing) return target;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
}

/** Whether `child` is `parent` or beneath it (both absolute and canonical). */
export const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** A worker root holds one `personal/<key>/` state directory per worker. */
export function isWorkerRoot(directory: string): boolean {
  const personal = path.join(directory, "personal");
  let entries: string[];
  try {
    entries = readdirSync(personal);
  } catch {
    return false;
  }
  return entries.some((entry) => /^[0-9a-f]{32}$/.test(entry) && existsSync(path.join(personal, entry, "identity.json")));
}

/** An error's code (`EACCES`), else its message, for a refusal's text. */
const errorCode = (error: unknown) => String((error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.message : error));
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(errorCode(error));

/** What a default root holds of the state directory `personal/<key>`:
 * - `state`: it is there (`directory` when it is a directory itself, not a
 *   link such as one a move left); `root` is the root's real path;
 * - `none`: nothing of it (the root, or its `personal/<key>`, is missing);
 * - `dangling`: the root is a link whose target is missing;
 * - `unreadable`: this user may not look (`EACCES` on `at`, a link loop). */
type DefaultRoot =
  | { kind: "state"; root: string; directory: boolean }
  | { kind: "none" }
  | { kind: "dangling"; target: string }
  | { kind: "unreadable"; at: string; code: string };
function inspectDefaultRoot(root: string, key: string): DefaultRoot {
  let link: string | null = null;
  try {
    if (lstatSync(root).isSymbolicLink()) link = readlinkSync(root);
  } catch (error) {
    return missing(error) ? { kind: "none" } : { kind: "unreadable", at: root, code: errorCode(error) };
  }
  let real: string;
  try {
    real = realpathSync(root);
  } catch (error) {
    return link !== null && missing(error) ? { kind: "dangling", target: link } : { kind: "unreadable", at: root, code: errorCode(error) };
  }
  const state = path.join(real, "personal", key);
  try {
    return { kind: "state", root: real, directory: lstatSync(state).isDirectory() };
  } catch (error) {
    return missing(error) ? { kind: "none" } : { kind: "unreadable", at: state, code: errorCode(error) };
  }
}

/**
 * The default root of the worker whose state directory is `personal/<key>`,
 * at its real path: the default root that holds that state wins (the earlier
 * default for a worker an earlier release set up, which keeps its state
 * there), the new default when neither does. Both holding it is the same
 * state when it is the same directory (the earlier root a link to the new
 * one, as a move to the new default leaves it); two different directories
 * are refused, since either may hold the worker's unpublished work and only
 * the person who runs the worker knows which to keep.
 *
 * A default root this start can't look into (another user's, a `sudo` run's),
 * or one that is a link leading nowhere (the link a move left, whose target
 * went), may hold the state: then only the other root's own state directory
 * is used, and without one the start is refused (exit 78) rather than made
 * afresh with a new identity, which would take the label from this worker. A
 * link leading nowhere at the earlier default is always refused: it is most
 * likely the link a move left, and the state wherever that went. So is a
 * default root whose move is under way (`assertNoUnfinishedMove`), which may
 * leave nothing at its path for a moment: the other default root must not be
 * taken for it.
 */
export function defaultWorkerRoot(key: string): string {
  const freshRoot = DEFAULT_WORKER_ROOT(), earlierRoot = EARLIER_DEFAULT_WORKER_ROOT();
  const present = (entry: string) => {
    try {
      lstatSync(entry);
      return true;
    } catch {
      return false; // Missing, or not ours to look at: the roots' own inspection says which.
    }
  };
  for (const root of [earlierRoot, freshRoot])
    if (MOVE_ENTRIES_OF_A_MISSING_ROOT.some((what) => present(moveEntryBeside(root, what)))) assertNoUnfinishedMove(root);
  const fresh = inspectDefaultRoot(freshRoot, key), earlier = inspectDefaultRoot(earlierRoot, key);
  const state = (root: string) => path.join(root, "personal", key);
  const fix = `start with --root ${earlierRoot} or --root ${freshRoot} to name the one that holds it`;
  if (earlier.kind === "dangling")
    throw new WorkerSettingError(
      `${earlierRoot} is a link to ${earlier.target}, which is missing. It is most likely the link a move left at the worker's earlier root, and this worker's state is wherever that went, so neither default root is used: put the state back at ${earlier.target}, or ${fix}. Remove the link only once you know the state is not there.`,
    );
  if (fresh.kind === "dangling") {
    if (earlier.kind === "state" && earlier.directory) return earlier.root;
    throw new WorkerSettingError(
      `${freshRoot} is a link to ${fresh.target}, which is missing, so this start can't tell whether this worker's state is there, and ${earlierRoot} holds none of it: put back what the link leads to, remove the link if nothing should be there, or ${fix}.`,
    );
  }
  if (fresh.kind === "unreadable") {
    if (earlier.kind === "state" && earlier.directory) return earlier.root;
    throw new WorkerSettingError(
      `This user can't look into ${fresh.at} (${fresh.code}), so this start can't tell whether this worker's state is in ${freshRoot}, and ${earlier.kind === "unreadable" ? `nor into ${earlier.at} (${earlier.code})` : `${earlierRoot} holds none of it`}. Make ${freshRoot} yours and searchable (chown, chmod 700), remove it if it holds nothing, or ${fix}.`,
    );
  }
  if (earlier.kind === "unreadable") {
    if (fresh.kind === "state" && fresh.directory) return fresh.root;
    throw new WorkerSettingError(
      `This user can't look into ${earlier.at} (${earlier.code}), so this start can't tell whether this worker's state is in ${earlierRoot}, and ${freshRoot} holds none of it. Make ${earlierRoot} yours and searchable (chown, chmod 700), or ${fix}.`,
    );
  }
  try {
    if (fresh.kind === "state" && earlier.kind === "state") {
      const freshState = realPathOrNull(state(fresh.root)), earlierState = realPathOrNull(state(earlier.root));
      if (freshState === null || freshState !== earlierState)
        throw new WorkerSettingError(
          `This worker has state in two places on this machine, ${state(earlierRoot)}${earlierState && earlierState !== state(earlierRoot) ? ` (${earlierState})` : ""} and ${state(freshRoot)}${freshState && freshState !== state(freshRoot) ? ` (${freshState})` : ""}. Either may hold its checkouts with unpublished work, so neither is chosen: start with --root ${earlierRoot} or --root ${freshRoot} to use one, and move the other out of the way.`,
        );
      // One state reached from both: the real root whose personal/<key> is the
      // directory itself, the new default's first.
      if (isRealDirectory(state(fresh.root))) return fresh.root;
      if (isRealDirectory(state(earlier.root))) return earlier.root;
      return fresh.root;
    }
    if (earlier.kind === "state") return earlier.root;
    if (fresh.kind === "state") return fresh.root;
    return canonicalPath(freshRoot);
  } catch (error) {
    if (error instanceof WorkerSettingError) throw error;
    throw new WorkerSettingError(`The default worker roots ${earlierRoot} and ${freshRoot} can't be resolved (${errorCode(error)}), so this start can't tell where this worker's state is: ${fix}.`);
  }
}

/** The journal a move keeps in the root while it runs (`state-move.ts`):
 * where it moves the root from and to. A start refuses a root that holds one. */
export const MOVE_JOURNAL = ".otti-move.json";

/** The entries a move keeps beside a root while it runs (`state-move.ts`),
 * by what each is, so that a run that finishes the move finds them again:
 * - `link`: the link to the new root, made before the old root leaves its
 *   place, which takes that place right after;
 * - `old`: the old root emptied of its entries, set aside before its link
 *   takes its place (a move into a prepared directory);
 * - `new`: the directory a move back fills with the root's entries, which
 *   then takes the old path's place (when the new root's parent is root's);
 * - `unlinked`: the link a move left at the old path, set aside while a move
 *   back puts the root there again. */
export type MoveEntry = "link" | "old" | "new" | "unlinked";
export const moveEntryBeside = (root: string, what: MoveEntry) => path.join(path.dirname(root), `.${path.basename(root)}.otti-move-${what}`);
/** The entries beside a root that say its move is under way, while nothing
 * may be at the root's path for a moment (`old` comes only with `link`). */
const MOVE_ENTRIES_OF_A_MISSING_ROOT = ["link", "unlinked", "new"] as const satisfies readonly MoveEntry[];

/** Refuses a start on a root whose move did not finish: part of its state
 * may still be at the other place, and a start there would make fresh state
 * beside it. The root holds the move's journal, or (while nothing is at its
 * path, or the old root is set aside) the move's own entries are beside it. */
export function assertNoUnfinishedMove(root: string): void {
  const journals = [path.join(root, MOVE_JOURNAL), path.join(moveEntryBeside(root, "new"), MOVE_JOURNAL)];
  const pending = MOVE_ENTRIES_OF_A_MISSING_ROOT.map((what) => moveEntryBeside(root, what)).filter(occupied);
  const journal = journals.find(occupied);
  if (!journal && !pending.length) return;
  let move: { from?: unknown; to?: unknown } = {};
  try {
    if (journal) move = JSON.parse(readFileSync(journal, "utf8")) as typeof move;
  } catch {
    // Unreadable: the refusal names the file.
  }
  // Without a journal: a forward move's link leads to where the root went,
  // a move back's set-aside link to where the root comes from.
  const target = (what: MoveEntry) => {
    try {
      return readlinkSync(moveEntryBeside(root, what));
    } catch {
      return null;
    }
  };
  const to = typeof move.to === "string" ? move.to : target("link") ?? (pending.length ? root : null);
  const from = typeof move.from === "string" ? move.from : target("link") ? root : target("unlinked");
  throw new WorkerSettingError(
    `The worker root ${root} is being moved${from && to ? ` from ${from} to ${to}` : ""}, and the move did not finish (${[journal, ...pending].filter(Boolean).join(", ")}). Don't start the worker until it is finished: run r5d-worker move${from ? ` --root ${from}` : ""}${to ? ` --to ${to}` : ""} again to finish it, then start the worker.`,
  );
}

/** The directories of a worker's state that hold one installation's files:
 * a worker's workspace (its OTTI_ROOT) and authority, a remote's root and its
 * state. Each holds one directory per installation. */
export const INSTALLATION_PARENTS = ["workspace", "workspace-authority", "remote", "remote-state"] as const;

/**
 * The name of `installationId`'s directories in the state directory
 * `stateDirectory`, one name for all of `INSTALLATION_PARENTS`: the ID itself
 * where the state already has a directory of that name (state an earlier
 * release made, until it is moved), else the ID without its `r5d-` prefix
 * (`installationDirectoryName`). A link at the ID's name is the one a move
 * left: the directory it leads to is used by its own name. Refused when the
 * state holds directories under both names: either may hold the worker's
 * work.
 */
export function installationDirectory(stateDirectory: string, installationId: string): string {
  const mapped = installationDirectoryName(installationId);
  if (mapped === installationId) return installationId;
  const earlier = INSTALLATION_PARENTS.filter((parent) => isRealDirectory(path.join(stateDirectory, parent, installationId)));
  if (!earlier.length) return mapped;
  const current = INSTALLATION_PARENTS.filter((parent) => isRealDirectory(path.join(stateDirectory, parent, mapped)));
  if (current.length)
    throw new WorkerSettingError(
      `This worker's state ${stateDirectory} holds the installation ${installationId} under two names: ${[...earlier.map((parent) => `${parent}/${installationId}`), ...current.map((parent) => `${parent}/${mapped}`)].join(", ")}. A worker's state uses one name for them (new state and moves use ${mapped}), and either may hold the worker's work, so neither is chosen: keep the directories that hold it, move the others out of ${stateDirectory}, and start again. A release from before moves creates the ${installationId} directories afresh where the links a move left there are gone.`,
    );
  return installationId;
}
