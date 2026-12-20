import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { Database } from "bun:sqlite";
import { selectedClientRelease, type StatePathsFloor } from "@ricsam/r5d-api/client-update";
import { newClientConfigPath } from "@ricsam/r5d-api/client-connection";
import { installationDirectoryName } from "../runtime/workspace/files";
import { describeLockHolder, inspectWorkspaceLock } from "../runtime/workspace/lock";
import { workerNamed } from "../log-prefix";
import { canonicalPath, DEFAULT_WORKER_ROOT, EARLIER_DEFAULT_WORKER_ROOT, INSTALLATION_PARENTS, installationDirectory, isRealDirectory, isWorkerRoot, MOVE_JOURNAL, moveEntryBeside, occupied, realPathOrNull, within } from "./state-paths";
import { describeRecords, describeStateRepair, inspectMovedState, repairMovedState, type LeftRecord, type StateRecordKind, type StateRepair } from "./state-repair";
import { isKeeperCommand } from "./keeper-generations";
import { followableMergeRoot, MERGE_LINK_MARKER } from "./merge-links";
import {
  asidePath, BROWSER_MARKER, browserMoveLocks, browserStateBusy, formatStateRefusal, hasEarlierNames, installedLaunchers, launcherInstallAdvice, launcherReleaseKnown, leftoverLauncherNote, lockHolder, machineBrowserStates, machineProcesses, MachineRefusal, MoveLocks, moveBrowsers,
  moveSignIn, outdatedLaunchers, planBrowsers, planSignIn, processesIn, runningClients, serviceFiles, signInReleaseRefusal, tilde, userName,
  type BrowserPlan, type InstalledLauncher, type MachineProcess, type SignInPlan, type StateRefusal,
} from "./machine-move";

/**
 * `r5d-worker move --to <dir>`: moves what a machine keeps under the clients'
 * earlier names to their current ones, with the machine's clients stopped:
 *
 * - **The worker root:** a stopped worker's root, with every state directory
 *   in it (`personal/<key>`) and the files beside them, goes to `<dir>`, and
 *   each installation's directories take the name new state uses
 *   (`r5d-prod-…` → `prod-…`). A link stays at each old name: old absolute
 *   paths (agents' notes, run history) still resolve, and a service that
 *   names the old path keeps working until it is changed. `<dir>` may also be
 *   another worker root (a merge, as when a machine's other worker already
 *   uses the current default root): the root's entries and each of its state
 *   directories move into it, refused where one of the same name is there,
 *   and a link stays at each old name. The move then repairs the state's path
 *   records as a start does (`state-repair.ts`), checks them, and prints what
 *   a service that names the old path must change.
 * - **The sign-in and the browser's state** (`machine-move.ts`), which go
 *   the way the root goes: forward, and back when the root goes back to its
 *   earlier name. Without a root to move, `--to` an earlier name moves them
 *   back, any other `--to` forward.
 *
 * Before anything changes it refuses while a client of the machine runs
 * (whenever the sign-in moves; a moved state's own worker or browser in any
 * case) and while a launcher installed on the machine is from a release that
 * doesn't know these paths: such a launcher would look for the state and the
 * sign-in at the earlier paths, find no sign-in, or make fresh state there
 * with a new identity, which takes the label from the moved worker.
 *
 * Nothing may be missing at an old path for longer than one rename, for the
 * same reason. So each link is made under a name of its own beside its place
 * before the rename that empties the place, and renamed into it right after
 * (`moveEntryBeside`); a move into a prepared directory sets the emptied old
 * root aside the same way. A run that stops part way says what is where, and
 * whether the old path holds nothing (then: don't start the worker; run the
 * move again).
 *
 * `--to` the old path, where the move left its link, moves it back: the
 * installations' directories get their earlier names again and the links go.
 * A move that stopped part way leaves its journal (`MOVE_JOURNAL`) in the
 * root, which a start refuses, as it refuses a root whose move's own entries
 * are beside it; running the move again finishes it. While it runs, a move
 * holds each state's launcher and life-vest locks (a browser's launcher and
 * run locks), so that no launcher, life vest or browser of any release
 * starts on it meanwhile, and no second move of the same root runs.
 */

/** The file of a worker package that knows moves: this module's built file.
 * Every installed client that knows moves looks for exactly this path in the
 * releases it updates to (the floor, `workerStatePathsFloor`), so it may
 * never move or change its name: the release build refuses a worker package
 * without it. */
export const MOVE_MARKER = path.join("node_modules", "@ricsam", "r5d-worker", "dist", "mjs", "personal", "state-move.mjs");
/** Exit codes: done, nothing left to move, or a dry run that found nothing
 * in the way; refused, nothing changed; a usage error; stopped part way, or
 * moved with records the worker refuses. */
export const MOVE_EXIT = { done: 0, refused: 1, usage: 2, unfinished: 3 } as const;

export const MOVE_USAGE =
  "Usage: r5d-worker move --to <dir> [--root <dir>] [--dry-run]\n\n" +
  "Moves what this machine keeps under the clients' earlier names to their current ones: the worker root, the sign-in and the browser's state. Stop every client of the machine first: its workers and remotes, its browsers and the Chrome they opened (a browser's Ctrl+C leaves its Chrome open: quit that Chrome too, or start the browser with --close-browser-on-exit, which closes it), otti, and Otti Desktop.\n" +
  "- The worker root, the state of stopped workers with everything beside it, goes to <dir>, and a link stays at the old path. The root is --root, else OTTI_WORKER_ROOT, else the default root that holds this machine's worker state; where both default roots hold some, --to the current one (~/.local/share/otti) moves the other into it. " +
  "<dir> must not exist, or be an empty directory of yours, or a worker root of yours to merge into (each entry and state directory moves into it, refused where one of the same name is there, with a link at each old name, which a start with --root <the old root> follows), on the same file system and mount: where you may not create it, such as /var/lib/otti, have it made empty and yours first (sudo install -d -o <you> -m 700 /var/lib/otti). The root may not be a mount point, nor, moving its entries, one of them. " +
  "Each installation's directories take the name new state uses, with a link at each old name, and the worker's records of its paths are repaired and checked.\n" +
  "- The sign-in, ~/.config/r5d/r5dctl/config.json with a pending sign-in beside it, goes to ~/.config/otti, and nothing stays at the old path: the clients read the new one. Both there and different is refused.\n" +
  "- The browser's state, ~/.r5d/personal-browser with each server's state in it, goes to ~/.local/share/otti-browser, and a link at the old path leads there. A state in both places is refused.\n" +
  "Keep the services from starting until the move is done and they name the new paths (systemctl disable --now <unit>, enable it afterwards): if a move stops part way, nothing may be at an old path, where a launcher installed earlier would make fresh state with a new identity.\n" +
  "It refuses, changing nothing, and names everything in the way at once: a client of the machine that runs; a worker, life vest, keeper, browser or another move of a state that runs, and the Chrome a browser opened (with its PID); a launcher installed on the machine from a release that doesn't know these paths (it says what to install); a state whose automatic updates selected a release that doesn't know moves, which a launcher would start on the moved state and which refuses it; for a merge, a worker launcher installed on the machine or a merged state's selected release that doesn't follow the links a merge leaves (started with --root <the old root>, it would stop at them); and, when the sign-in moves, a browser's state whose launcher would start a release from before ~/.config/otti, which would find no sign-in. A leftover state, of a server that is gone or a client you no longer use, is named with the mv that sets it aside.\n" +
  "--dry-run shows what it would do. A move that stops part way says what to do: run it again to finish it; until then a start of this release refuses the root. --to <the old path>, where a move or a merge left its links, moves everything back and removes the links; --to another path with an earlier name is refused, since nothing came from there. Run again once everything moved forward, it says there is nothing left to move (exit 0); a merge's move back run again is refused, changing nothing, with nothing to move back (exit 1) when the root it went back to has an earlier name; to a root with the current names it would be a new merge of the other root into it, so read the dry run.\n" +
  "It prints the lines of this machine's systemd units, their drop-ins (*.conf) and LaunchAgents that name an old path, each with what it becomes: a systemd unit's --root, --config and WorkingDirectory=, a LaunchAgent's ProgramArguments and WorkingDirectory.\n" +
  "Exit codes: 0 moved, or nothing left to move (or a dry run that found nothing in the way), 1 refused with nothing changed, 2 a usage error, 3 stopped part way, or moved with records the worker refuses (it names them).";

class Refusal extends Error {}

type Direction = "forward" | "back";
/** How the root moves: renamed, its entries into an empty directory, or its
 * entries and state directories into another worker root (`merge`). */
type Method = "rename" | "entries" | "merge";
type Journal = { version: 1; from: string; to: string; direction: Direction; method: Method; startedAt: string };
/** A state directory the move moves, where it is now. */
type StatePlan = { key: string; directory: string; resourceId: string | null; installations: { name: string; id: string }[] };
/** `entries`: a merge's entries of the root beside `personal/`. */
type Plan = { journal: Journal; resumed: boolean; at: string; states: StatePlan[]; entries: string[]; notes: string[]; refusals: string[] };

const expandHome = (value: string) => (value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value);
const short = (key: string) => `${key.slice(0, 8)}…`;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
/** A shell word for a path in a command the move prints. */
const quoted = (value: string) => (/^[A-Za-z0-9_./~:@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);
const isLink = (target: string) => {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
};
const linkTarget = (target: string) => {
  try {
    return readlinkSync(target);
  } catch {
    return null;
  }
};
/** A path for a person, with its link's target when it is one. */
const shown = (target: string) => (isLink(target) ? `${target} (a link to ${linkTarget(target)})` : target);
const writable = (directory: string) => {
  try {
    accessSync(directory, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const quietly = (task: () => void) => {
  try {
    task();
  } catch {
    // Best effort: what it leaves is named where it matters.
  }
};

function syncDirectory(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Files of the move's own that a run which died left behind: a journal
 * written but not yet renamed into place, a probe's scratch file. They are
 * the move's by name; a run removes them where it finds them, and a prepared
 * directory that holds only them counts as empty. */
const OWN_LEFTOVER = /^(?:\.otti-move\.json\.[0-9a-f]{12}\.next|\.otti-move-probe-[0-9a-f]{12})$/;
function removeLeftovers(directory: string) {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names)
    if (OWN_LEFTOVER.test(name))
      quietly(() => {
        if (lstatSync(path.join(directory, name)).isFile()) unlinkSync(path.join(directory, name));
      });
}

function writeJournal(directory: string, journal: Journal) {
  const file = path.join(directory, MOVE_JOURNAL), next = `${file}.${randomBytes(6).toString("hex")}.next`;
  const fd = openSync(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(journal, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(next, file);
  syncDirectory(directory);
}
function readJournal(directory: string): Journal | null {
  const file = path.join(directory, MOVE_JOURNAL);
  if (!isRealDirectory(directory) || !occupied(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<Journal>;
    if (value.version === 1 && typeof value.from === "string" && typeof value.to === "string" && (value.direction === "forward" || value.direction === "back") && (value.method === "rename" || value.method === "entries" || value.method === "merge"))
      return value as Journal;
  } catch {
    // Unreadable: refused below.
  }
  throw new Refusal(`${file} is not a move's journal this release can read. Take it out of the way only if no move of this root is under way.`);
}
function removeJournal(directory: string) {
  try {
    unlinkSync(path.join(directory, MOVE_JOURNAL));
    syncDirectory(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
}

/** The state directories (`personal/<key>`, directories themselves) of a root. */
function stateKeys(root: string): string[] {
  const personal = path.join(root, "personal");
  try {
    return readdirSync(personal)
      .filter((name) => /^[0-9a-f]{32}$/.test(name) && isRealDirectory(path.join(personal, name)))
      .sort();
  } catch {
    return [];
  }
}

function directories(parent: string): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** The root to move, as `start` finds it: `--root`, else OTTI_WORKER_ROOT,
 * else the default root that holds worker state; where both default roots
 * hold some, the one `to` doesn't name, which a merge moves into the other.
 * At its real path; null when no default root holds worker state. */
function currentRoot(flag: string | undefined, environment: Record<string, string | undefined>, to: string): string | null {
  const explicit = flag ?? (environment.OTTI_WORKER_ROOT || undefined);
  if (explicit === undefined && environment.R5D_WORKER_ROOT)
    throw new Refusal(`R5D_WORKER_ROOT is set (${environment.R5D_WORKER_ROOT}), and the worker no longer reads it: name the root with --root, or rename it OTTI_WORKER_ROOT.`);
  if (explicit !== undefined) {
    const given = path.resolve(expandHome(explicit)), real = realPathOrNull(given);
    if (real === null || !isRealDirectory(real)) throw new Refusal(`There is no worker root at ${given}.`);
    return real;
  }
  const fresh = DEFAULT_WORKER_ROOT(), earlier = EARLIER_DEFAULT_WORKER_ROOT();
  const realFresh = realPathOrNull(fresh), realEarlier = realPathOrNull(earlier);
  if (realFresh && realFresh === realEarlier) return realFresh;
  const inFresh = !!realFresh && stateKeys(realFresh).length > 0, inEarlier = !!realEarlier && stateKeys(realEarlier).length > 0;
  if (inFresh && inEarlier) {
    if (to === realFresh) return realEarlier!;
    if (to === realEarlier) return realFresh!;
    throw new Refusal(`Both default roots hold worker state, ${shown(earlier)} and ${shown(fresh)}: name the one to move with --root, or move one into the other with --to.`);
  }
  if (inEarlier) return realEarlier!;
  if (inFresh) return realFresh!;
  return null;
}

/** The locks a move takes in each state directory, those of the launcher and
 * the life vest: while it runs, no launcher or life vest of any release
 * starts the worker, and a second move of the root finds them taken. They
 * name this process, so one a move that stopped left is stale once it exits. */
const MOVE_LOCKS = [path.join("cli-updates", "launcher.json"), path.join("life-vest", "lock.json")];

/** The PID of a move that holds the locks of a state in `root`
 * (`MOVE_LOCKS`), or null. */
function moveRunning(root: string): number | null {
  for (const key of stateKeys(root))
    for (const relative of MOVE_LOCKS) {
      const holder = lockHolder(path.join(root, "personal", key, relative));
      if (holder?.move) return holder.pid;
    }
  return null;
}

/** The mount points at `root` or beneath it (Linux's mount table; none
 * elsewhere). A rename takes what is mounted beneath a directory along, but
 * can't rename a mount point itself (EBUSY). */
function mountPointsIn(root: string): string[] {
  if (process.platform !== "linux") return [];
  let table: string;
  try {
    table = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return [];
  }
  const unescape = (value: string) => value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  return [...new Set(table.split("\n").map((line) => line.split(" ")[4]).filter((point): point is string => !!point).map(unescape))].filter((point) => within(point, root)).sort();
}

/** Whether a keeper answers on its socket; `unknown` when connecting fails
 * otherwise, and the store's lock decides. */
function socketAnswers(socket: string): Promise<"yes" | "no" | "unknown"> {
  if (!occupied(socket)) return Promise.resolve("no");
  return new Promise((resolve) => {
    const connection = net.createConnection({ path: socket });
    const done = (answer: "yes" | "no" | "unknown") => {
      clearTimeout(timer);
      connection.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => done("unknown"), 2000);
    connection.once("connect", () => done("yes"));
    connection.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "no" : "unknown"));
  });
}
/** Whether a keeper holds its store's exclusive lock (`authority.lock.sqlite`,
 * which keeps a second keeper out): a reader is refused as busy meanwhile. */
function storeLocked(file: string): boolean | null {
  if (!occupied(file)) return false;
  let db: Database;
  try {
    db = new Database(file, { readonly: true });
  } catch {
    return null;
  }
  try {
    db.exec("PRAGMA busy_timeout = 0;");
    db.query("SELECT count(*) FROM sqlite_master").get();
    return false;
  } catch (error) {
    return /locked|busy/i.test(String(error)) ? true : null;
  } finally {
    db.close();
  }
}

/** What of the worker of state directory `state` still runs, as its own
 * exclusivity checks find it: its launcher, life vest, workspace and remote
 * locks, its keeper's process, socket and store, and a move of its root.
 * `processes`: this user's (`machineProcesses`). */
async function running(state: string, processes: MachineProcess[]): Promise<string[]> {
  const found: string[] = [];
  for (const [relative, what] of [[MOVE_LOCKS[0]!, "launcher"], [MOVE_LOCKS[1]!, "life vest"]] as const) {
    const holder = lockHolder(path.join(state, relative));
    if (holder) found.push(holder.move ? `a move of its root runs (PID ${holder.pid}, ${relative})` : `its ${what} runs (PID ${holder.pid}, ${relative})`);
  }
  for (const name of directories(path.join(state, "workspace-authority"))) {
    const inspection = await inspectWorkspaceLock(path.join(state, "workspace-authority", name));
    if (inspection.state === "held") found.push(`its worker runs: ${describeLockHolder(inspection.lock)} holds workspace-authority/${name}/.sync-lock`);
    else if (inspection.state === "unverified")
      found.push(
        `workspace-authority/${name}/.sync-lock ${inspection.reason}, so nothing tells whether its worker still runs: start the worker once (with --archive-workspace-lock where nobody answers its question) and stop it, which leaves no lock`,
      );
  }
  for (const name of directories(path.join(state, "remote-state"))) {
    const remote = lockHolder(path.join(state, "remote-state", name, "process.lock"));
    if (remote) found.push(`its remote runs (PID ${remote.pid}, remote-state/${name}/process.lock)`);
  }
  // A keeper runs with its configuration's path in its command line, which
  // is how the life vest knows it too: each generation's (keeper-generations.ts).
  for (const entry of processes) if (isKeeperCommand(entry.command, state)) found.push(`its keeper runs (PID ${entry.pid})`);
  for (const generation of directories(state).filter((name) => /^executor(?:-[1-9][0-9]{0,5})?$/.test(name)).sort()) {
    const answers = await socketAnswers(path.join(state, generation, "executor.sock"));
    const locked = storeLocked(path.join(state, generation, "authority.lock.sqlite"));
    if (answers === "yes") found.push(`its keeper answers on ${generation}/executor.sock`);
    else if (locked) found.push(`its keeper holds ${generation}/authority.lock.sqlite`);
    else if (answers === "unknown" && locked === null) found.push(`nothing tells whether its keeper runs (${generation}/executor.sock and ${generation}/authority.lock.sqlite cannot be checked)`);
  }
  return found;
}

/** The installations a state directory holds, by their directory's name and
 * ID: the authority's binding names it, a remote's directory only its name. */
function installations(state: string): { name: string; id: string }[] {
  const found = new Map<string, string>();
  for (const parent of INSTALLATION_PARENTS)
    for (const name of directories(path.join(state, parent))) {
      if (found.has(name)) continue;
      let id = name;
      try {
        const binding = JSON.parse(readFileSync(path.join(state, "workspace-authority", name, "installation.json"), "utf8")) as { installationId?: unknown };
        if (typeof binding.installationId === "string") id = binding.installationId;
      } catch {
        // A remote's, or an authority never opened: its name is its ID.
      }
      found.set(name, id);
    }
  return [...found].map(([name, id]) => ({ name, id }));
}

/** What tells a state directory from the others, for a person choosing what
 * to do with it: its worker's resource ID (`identity.json`), its
 * installations and when it last started (its life vest's record). Its label
 * is recorded nowhere in the state: the key hashes it with the server. */
function stateDetails(state: string): string {
  const parts: string[] = [];
  try {
    const identity = JSON.parse(readFileSync(path.join(state, "identity.json"), "utf8")) as { resourceId?: unknown };
    if (typeof identity.resourceId === "string") parts.push(`worker ${identity.resourceId}`);
  } catch {
    parts.push("no identity.json");
  }
  const ids = installations(state).map((installation) => installation.id);
  if (ids.length) parts.push(`installation ${ids.join(", ")}`);
  try {
    const vest = JSON.parse(readFileSync(path.join(state, "life-vest", "state.json"), "utf8")) as { startedAt?: unknown; version?: unknown };
    if (typeof vest.startedAt === "string") parts.push(`last started ${vest.startedAt}${typeof vest.version === "string" ? ` with ${vest.version}` : ""}`);
  } catch {
    // Never started under a life vest.
  }
  return parts.join(", ");
}

/** Why the release a state's updates selected may not be started on a moved
 * state, or null. An earlier release refuses a link in its paths and starts
 * nothing. A note in `notes` where nothing can tell. A state that blocks the
 * move is described (`stateDetails`), with both ways on: let it update, or,
 * when it is a leftover (of a server that is gone, or a worker no longer
 * used), set it aside, out of the root. `state` is the state directory of
 * `key` in `root`, where it is now. A launcher's own release (no update
 * selected) passes when it is known to know moves (`launcherReleaseKnown`:
 * by its version, as this release, or as that of a launcher installed here
 * that knows them, `known`). */
function releaseRefusal(state: string, key: string, root: string, version: string, known: string[], notes: string[], merging = false): StateRefusal | null {
  const what = `personal/${key} (${stateDetails(state)})`;
  const aside = `If it is a leftover, of a server that is gone or a worker you no longer use, set it aside, out of the root: mv ${quoted(state)} ${quoted(asidePath(root, key))}`;
  const update = `If that worker is still in use, start it with automatic updates on until it runs this release (${version}) or a later one, stop it, then move.`;
  let selected: ReturnType<typeof selectedClientRelease>;
  try {
    selected = selectedClientRelease(state);
  } catch (error) {
    return { what, why: `its update store cannot be read (${errorText(error)})`, ways: [aside] };
  }
  if (selected.selected === "release") {
    if (!selected.installed)
      return { what, why: `its update store selects ${selected.release.version}, which is not installed there (${selected.directory})`, ways: ["If that worker is still in use, start it once, so that it installs that release again or replaces it, and stop it.", aside] };
    if (!existsSync(path.join(selected.directory, MOVE_MARKER)))
      return { what, why: `its automatic updates selected ${selected.release.version}, a release that doesn't know moves, which its launcher would start on the moved state, and which refuses it`, ways: [update, aside] };
    // A merged state is reached through the link the merge leaves, which an earlier release stops at.
    if (merging && !existsSync(path.join(selected.directory, MERGE_LINK_MARKER)))
      return { what, why: `its automatic updates selected ${selected.release.version}, a release that doesn't follow the links a merge leaves, which its launcher would start on the merged state, and which stops at the link when it is started with --root ${root}`, ways: [update, aside] };
    return null;
  }
  if (selected.enabled === false) {
    notes.push(`personal/${short(key)} has automatic updates off and no release selected: start it with this release (${version}) or a later one after the move; an earlier release refuses the moved state`);
    return null;
  }
  if (launcherReleaseKnown(selected.version, version, known)) return null;
  return {
    what,
    why: `no update is selected yet, so its launcher starts its own release${selected.version ? ` (${selected.version})` : ""}, and this release cannot tell whether that one knows moves`,
    ways: [`${update} Or move it with the release its launcher runs, if that one knows moves.`, aside],
  };
}

/** Whether a file renames from the directory `source` into `target` and
 * back: a move only renames, and the same `st_dev` doesn't promise that it
 * can (a bind mount of the same file system refuses a rename across it with
 * EXDEV). It leaves nothing behind, but the scratch file it renames changes
 * both directories' modification times, so a dry run asks `sameMount`
 * instead. */
function probeRename(source: string, target: string) {
  const name = `.otti-move-probe-${randomBytes(6).toString("hex")}`;
  const here = path.join(source, name), there = path.join(target, name);
  try {
    closeSync(openSync(here, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    renameSync(here, there);
    renameSync(there, here);
  } catch (error) {
    throw new Refusal(
      errorCode(error) === "EXDEV"
        ? exdevRefusal(source, target)
        : `A rename from ${source} into ${target} fails (${errorCode(error) ?? errorText(error)}), and a move only renames.`,
    );
  } finally {
    quietly(() => unlinkSync(here));
    quietly(() => unlinkSync(there));
  }
}
const exdevRefusal = (source: string, target: string) =>
  `${target} is on another file system or mount than ${source}: a rename between them fails (EXDEV), and a move only renames, so that every file keeps its identity. Choose a directory on the same mount, or move it by other means.`;

/**
 * The dry run's `probeRename`, which writes nothing: the two directories are
 * on one file system (`st_dev`) and, on Linux, on one mount, the one that
 * holds each in `/proc/self/mountinfo` (a bind mount of the same file system
 * is another mount, across which a rename fails with EXDEV). Where the mount
 * table can't be read, the file system alone is compared; the move itself
 * still renames its scratch file first.
 */
function sameMount(source: string, target: string) {
  if (statSync(source).dev !== statSync(target).dev) throw new Refusal(exdevRefusal(source, target));
  if (process.platform !== "linux") return;
  let table: string;
  try {
    table = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return;
  }
  // Each line: mount ID, parent ID, major:minor, root, mount point (octal escapes such as \040), ...
  const mounts = table
    .split("\n")
    .map((line) => line.split(" "))
    .filter((fields) => fields.length > 4)
    .map((fields) => ({ id: fields[0]!, point: fields[4]!.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))) }));
  /** The mount that holds `directory`: the one at the longest mount point above it, the last of those listed there (the top one). */
  const holder = (directory: string) => {
    const real = realPathOrNull(directory) ?? directory;
    let found: { id: string; point: string } | null = null;
    for (const mount of mounts)
      if (mount.point === "/" || within(real, mount.point))
        if (!found || mount.point.length >= found.point.length) found = mount;
    return found?.id ?? null;
  };
  const here = holder(source), there = holder(target);
  if (here !== null && there !== null && here !== there) throw new Refusal(exdevRefusal(source, target));
}

/**
 * Gives the installations' directories of `state` the names of the move's
 * direction. Forward, `r5d-X` becomes `X`, and the link `r5d-X` → `X`, made
 * first under its own name (`.r5d-X.otti-move`), takes the old name right
 * after; back, `X` becomes `r5d-X` again where that link is. A run that stops
 * between two renames is finished by the next.
 */
function renameInstallations(state: string, direction: Direction): string[] {
  const done: string[] = [];
  for (const parent of INSTALLATION_PARENTS) {
    const directory = path.join(state, parent);
    let entries: string[];
    try {
      entries = readdirSync(directory);
    } catch {
      continue;
    }
    const earlierNames = new Set<string>();
    for (const name of entries) {
      const marker = /^\.(r5d-.+)\.otti-move$/.exec(name);
      if (marker) earlierNames.add(marker[1]!);
      else if (name.startsWith("r5d-")) earlierNames.add(name);
    }
    for (const earlier of [...earlierNames].sort()) {
      const mapped = installationDirectoryName(earlier);
      if (mapped === earlier) continue;
      const earlierPath = path.join(directory, earlier), mappedPath = path.join(directory, mapped), markerPath = path.join(directory, `.${earlier}.otti-move`);
      const linksToMapped = (target: string) => isLink(target) && linkTarget(target) === mapped;
      let changed = false;
      if (direction === "forward") {
        if (isRealDirectory(earlierPath)) {
          if (occupied(mappedPath)) throw new Error(`${directory} holds both ${earlier} and ${mapped}`);
          if (occupied(markerPath) && !linksToMapped(markerPath)) throw new Error(`${markerPath} is in the way of the link the move leaves at ${earlierPath}`);
          if (!occupied(markerPath)) symlinkSync(mapped, markerPath);
          renameSync(earlierPath, mappedPath);
          renameSync(markerPath, earlierPath);
          changed = true;
        } else if (linksToMapped(markerPath) && isRealDirectory(mappedPath)) {
          // A run that stopped between the two renames.
          if (!occupied(earlierPath)) renameSync(markerPath, earlierPath);
          else unlinkSync(markerPath);
          changed = true;
        }
      } else {
        if (linksToMapped(earlierPath) && isRealDirectory(mappedPath) && !occupied(markerPath)) {
          renameSync(earlierPath, markerPath);
          renameSync(mappedPath, earlierPath);
          changed = true;
        } else if (linksToMapped(markerPath) && isRealDirectory(mappedPath) && !occupied(earlierPath)) {
          renameSync(mappedPath, earlierPath);
          changed = true;
        }
        if (linksToMapped(markerPath) && isRealDirectory(earlierPath)) {
          unlinkSync(markerPath);
          changed = true;
        }
      }
      if (!changed) continue;
      syncDirectory(directory);
      done.push(direction === "forward" ? `${parent}/${earlier} → ${mapped}` : `${parent}/${mapped} → ${earlier}`);
    }
  }
  return done;
}

/** The lines of this machine's service files (`serviceFiles`, also those
 * of other users: a service may name this user's paths) that name one of the
 * moves' old paths as a path, each with what it becomes. A path in the home
 * directory counts as written out, or as `~/…`, `$HOME/…` or systemd's
 * `%h/…`. Reads only. */
function serviceLines(moves: { from: string; to: string }[]): string[] {
  const home = os.homedir();
  const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const spellings = moves.flatMap(({ from, to }) => {
    const forms: { from: string; to: string }[] = [{ from, to }];
    if (within(from, home) && from !== home)
      for (const prefix of ["~", "$HOME", "%h", "${HOME}"]) forms.push({ from: prefix + from.slice(home.length), to: within(to, home) && to !== home ? prefix + to.slice(home.length) : to });
    return forms.map((form) => ({ ...form, named: new RegExp(`${escaped(form.from)}(?=$|[/\\s"'<:;=])`, "g") }));
  });
  const lines: string[] = [];
  for (const { file } of serviceFiles()) {
    let text: string;
    try {
      if (statSync(file).size > 1024 * 1024) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, index) => {
      const matching = spellings.filter((spelling) => line.search(spelling.named) >= 0);
      if (!matching.length) return;
      let becomes = line.trim();
      for (const spelling of matching) becomes = becomes.replace(spelling.named, spelling.to);
      lines.push(`${file}:${index + 1}: ${line.trim()}\n      becomes: ${becomes}`);
    });
  }
  return lines;
}

/**
 * The check after the repair. What the worker refuses are problems: records
 * of workbenches.json and the durable manifests left naming another place
 * (the start refuses them), and Git records naming this state's earlier
 * place that could not be rewritten (a checkout whose `.git` still names the
 * old place is one the worker no longer touches, where it would have
 * installed it again; one the old place still exists for is a copy). What
 * Git keeps and nothing uses are notes: a registration of a checkout that is
 * gone, which `git worktree prune` removes, and a worktree an agent added
 * outside the state; so is a checkout whose Git directory Git doesn't find
 * though every record names the state where it is now, which the move did not
 * cause. Records of another installation the state holds are its own repair's.
 */
function verify(checked: { state: string; repair: StateRepair; others: Set<string> }[]) {
  const problems: string[] = [], notes: string[] = [];
  let found = 0, checkouts = 0;
  const git = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  const resolves = (recorded: string) => {
    try {
      const real = realPathOrNull(recorded);
      return real === null ? "does not resolve" : `resolves to ${real}`;
    } catch {
      return "can't be resolved";
    }
  };
  for (const { state, repair, others } of checked) {
    const left = new Set<string>();
    for (const entry of repair.left) {
      if (entry.installation && others.has(entry.installation)) continue;
      if (entry.kind === "checkouts") left.add(entry.file);
      const note = verifyNote(entry);
      if (note) notes.push(note);
      else
        problems.push(
          entry.kind === "checkouts" && entry.cause === "gone"
            ? `${entry.file} names ${entry.recorded}, and its registration is not where the state is now either (${entry.reason}): Git can't use that checkout, and the worker refuses its Git directory (unsafe_git) where it would have installed it again. Remove that .git, and the worker installs the checkout again, keeping its files`
            : `${entry.recorded} (${entry.file}) ${resolves(entry.recorded)}: ${entry.reason}`,
        );
    }
    for (const step of repair.failed) problems.push(`${state}: the check of the ${step.step} stopped (${step.reason})`);
    checkouts += repair.pointers.length;
    if (!git) continue;
    for (const pointer of repair.pointers) {
      if (left.has(pointer)) continue;
      const checkout = path.dirname(pointer);
      const result = spawnSync("git", ["-C", checkout, "rev-parse", "--absolute-git-dir"], {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
      let expected: string | undefined, same = false;
      try {
        expected = /^gitdir: (.+?)\s*$/.exec(readFileSync(pointer, "utf8"))?.[1];
        same = result.status === 0 && !!expected && realPathOrNull(result.stdout.trim()) === realPathOrNull(expected);
      } catch {
        // Unreadable or unresolvable: not the same.
      }
      if (same) found++;
      else
        notes.push(
          `Git does not find the Git directory of ${checkout}${result.stderr ? ` (${result.stderr.trim().split("\n")[0]!.slice(0, 200)})` : ""}, though its .git and its registration name the state where it is now: the move did not cause it, and Git fails there as before`,
        );
    }
  }
  return { problems, notes, found, git, checkouts };
}
/** A record the check only notes, with what it really does; null for a problem. */
function verifyNote(entry: LeftRecord): string | null {
  if (entry.kind === "registrations" && entry.cause === "gone")
    return `Git keeps the worktree registration ${path.dirname(entry.file)} of a checkout that is gone (${entry.recorded}): nothing uses it, and git worktree prune in its repository removes it`;
  if (entry.kind === "registrations" && entry.cause === "elsewhere")
    return `Git keeps the worktree registration ${path.dirname(entry.file)} of ${entry.recorded}, outside the worker's state (one an agent added with git worktree add): the move leaves it as it is, and Git goes on using it`;
  if (entry.kind === "checkouts" && entry.cause === "elsewhere")
    return `${entry.file} names ${entry.recorded}, outside this worker's repositories: the worker refuses that checkout's Git directory (unsafe_git), as it did before the move`;
  return null;
}

const KINDS: StateRecordKind[] = ["workbenches.json", "manifests", "checkouts", "registrations"];
const counted = (values: Record<StateRecordKind, number>) =>
  KINDS.filter((kind) => values[kind])
    .map((kind) => describeRecords(kind, values[kind]))
    .join(", ") || "none";

/** Parses `move`'s arguments, or says what is wrong with them. */
function parse(args: string[]): { to: string; root?: string; dryRun: boolean } | { help: true } | string {
  let to: string | undefined, root: string | undefined, dryRun = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    const match = /^--(to|root)(?:=(.*))?$/.exec(arg);
    if (!match) return `Unknown move option ${arg}`;
    const value = match[2] ?? args[++index];
    if (!value || value.startsWith("--")) return `Missing value for --${match[1]}`;
    if ((match[1] === "to" ? to : root) !== undefined) return `Duplicate --${match[1]}`;
    if (match[1] === "to") to = value;
    else root = value;
  }
  if (!to) return "move needs --to <dir>";
  return { to, ...(root !== undefined ? { root } : {}), dryRun };
}

/** Refuses the move's own entries a fresh move finds (left by a run whose
 * clean-up did not finish), or a resumed one finds in another form. */
function checkOwnEntries(journal: Pick<Journal, "from" | "to" | "direction">, resumed: boolean) {
  const { from, to } = journal;
  const expected: [string, string, boolean][] = journal.direction === "forward"
    ? [[moveEntryBeside(from, "link"), `a link to ${to}`, isLink(moveEntryBeside(from, "link")) && linkTarget(moveEntryBeside(from, "link")) === to],
       [moveEntryBeside(from, "old"), "a directory", isRealDirectory(moveEntryBeside(from, "old"))]]
    : [[moveEntryBeside(to, "new"), "a directory", isRealDirectory(moveEntryBeside(to, "new"))],
       [moveEntryBeside(to, "unlinked"), `a link to ${from}`, isLink(moveEntryBeside(to, "unlinked")) && linkTarget(moveEntryBeside(to, "unlinked")) === from]];
  for (const [entry, form, fits] of expected) {
    if (!occupied(entry)) continue;
    if (!resumed) throw new Refusal(`${shown(entry)} is in the way: a move keeps its own entries there while it runs, and no move of this root is under way. Look at it, and remove it if nothing of the worker's is in it, then run the move again.`);
    if (!fits) throw new Refusal(`${shown(entry)} is not ${form}, as the move that is under way left it: look at it, and put it out of the way if nothing of the worker's is in it, then run the move again.`);
  }
}

/** The names a merge (`method: "merge"`) keeps beside an entry, in the
 * directory the entry leaves: `link`, the link to its new place, made before
 * it leaves and renamed into its place right after; `unlinked`, the link a
 * merge left, set aside while a move back puts the entry there again. */
const mergeMarker = (directory: string, name: string, what: "link" | "unlinked") => path.join(directory, `.${name}.otti-merge-${what}`);
const MERGE_MARKER = /^\.(.+)\.otti-merge-(link|unlinked)$/;

/**
 * What a merge moves: the entries of the old root beside `personal/` and the
 * state directories of its `personal/`, by name, with where each state is
 * now. Forward, everything of the old root (`from`) goes into `to`, an entry
 * whose name `to` holds already in the way (`blocked`); back, what the links
 * at the old root's names (`to`) lead to in `from` goes back. What a run that
 * stopped part way left beside a name counts too, so that running the move
 * again finishes it.
 */
function mergePlan(journal: Pick<Journal, "from" | "to" | "direction">): { entries: string[]; keys: { key: string; directory: string }[]; blocked: string[] } {
  const [old, current] = journal.direction === "forward" ? [journal.from, journal.to] : [journal.to, journal.from];
  const blocked: string[] = [];
  const names = (directory: string, keys: boolean): string[] => {
    let list: string[];
    try {
      list = readdirSync(directory);
    } catch {
      return [];
    }
    const found = new Set<string>();
    for (const name of list) {
      const marker = MERGE_MARKER.exec(name);
      const base = marker ? marker[1]! : name;
      if (OWN_LEFTOVER.test(name) || base === MOVE_JOURNAL || base === ".DS_Store" || (!keys && base === "personal") || (keys && !/^[0-9a-f]{32}$/.test(base))) continue;
      found.add(base);
    }
    return [...found].sort();
  };
  const pick = (oldDirectory: string, currentDirectory: string, name: string): "move" | "finish" | null => {
    const place = path.join(oldDirectory, name), there = path.join(currentDirectory, name);
    const linked = (entry: string) => isLink(entry) && linkTarget(entry) === there;
    if (journal.direction === "forward") {
      if (linked(place)) return linked(mergeMarker(oldDirectory, name, "link")) ? "finish" : null;
      if (occupied(place)) {
        if (occupied(there))
          blocked.push(
            /^[0-9a-f]{32}$/.test(name)
              ? `${place} and ${shown(there)} are the same worker's state in two places: either may hold its unpublished work, so the move puts neither over the other. Keep the one that holds it, and move the other out of its root`
              : `${place} and ${shown(there)} both exist, and the move puts neither over the other: take one of them out of the way`,
          );
        const marker = mergeMarker(oldDirectory, name, "link");
        if (occupied(marker) && !linked(marker)) blocked.push(`${shown(marker)} is in the way of the link the move leaves at ${place}`);
        return "move";
      }
      return linked(mergeMarker(oldDirectory, name, "link")) && occupied(there) ? "finish" : null;
    }
    if (linked(place)) {
      if (!occupied(there)) blocked.push(`${place} is a link to ${there}, which is missing`);
      if (occupied(mergeMarker(oldDirectory, name, "unlinked"))) blocked.push(`${shown(mergeMarker(oldDirectory, name, "unlinked"))} is in the way of the move back of ${place}`);
      return "move";
    }
    return linked(mergeMarker(oldDirectory, name, "unlinked")) && (occupied(there) || occupied(place)) ? "finish" : null;
  };
  const entries = names(old, false).filter((name) => pick(old, current, name));
  const oldPersonal = path.join(old, "personal"), currentPersonal = path.join(current, "personal");
  const keys = names(oldPersonal, true)
    .filter((key) => pick(oldPersonal, currentPersonal, key))
    .map((key) => ({ key, directory: isRealDirectory(path.join(oldPersonal, key)) ? path.join(oldPersonal, key) : path.join(currentPersonal, key) }));
  return { entries, keys, blocked };
}

/** The keys of the states a merge moved, as their old names' links name
 * them: forward, those the old root's `personal/` links to in `to`; back, the
 * state directories of the old root itself. */
function mergedKeys(journal: Pick<Journal, "from" | "to" | "direction">): string[] {
  if (journal.direction === "back") return stateKeys(journal.to);
  const oldPersonal = path.join(journal.from, "personal"), currentPersonal = path.join(journal.to, "personal");
  try {
    return readdirSync(oldPersonal)
      .filter((key) => /^[0-9a-f]{32}$/.test(key) && isLink(path.join(oldPersonal, key)) && linkTarget(path.join(oldPersonal, key)) === path.join(currentPersonal, key) && isRealDirectory(path.join(currentPersonal, key)))
      .sort();
  } catch {
    return [];
  }
}

/** The worker root's plan, after every check: a Refusal says why nothing may
 * change. `none`, with why, when there is no root to move: no worker state is
 * in the default roots, or the root is at `to` already. */
async function plan(options: { to: string; root?: string; environment: Record<string, string | undefined>; version: string; known: string[]; processes: MachineProcess[] }): Promise<Plan | { none: string; to: string }> {
  const given = path.resolve(expandHome(options.to));
  if (path.dirname(given) === given) throw new Refusal("--to names the file system's root.");
  const to = path.join(canonicalPath(path.dirname(given)), path.basename(given));
  const notes: string[] = [];
  // A move that stopped part way: its journal is where the root is now, or in
  // the directory a move back fills.
  let journal = readJournal(to) ?? readJournal(moveEntryBeside(to, "new"));
  let from: string;
  if (journal && journal.to === to) {
    from = journal.from;
    if (options.root !== undefined) {
      const named = canonicalPath(path.resolve(expandHome(options.root)));
      if (named !== from && named !== to) throw new Refusal(`${to} holds the journal of a move from ${from}, not from ${named}: finish that move first.`);
    }
  } else {
    journal = null;
    const found = currentRoot(options.root, options.environment, to);
    if (found === null) return { none: `no worker state is in the default roots (${EARLIER_DEFAULT_WORKER_ROOT()}, ${DEFAULT_WORKER_ROOT()})`, to };
    from = found;
    const pending = readJournal(from);
    if (pending && pending.to !== to) {
      const pid = moveRunning(from) ?? (isRealDirectory(pending.to) ? moveRunning(pending.to) : null);
      throw new Refusal(
        pid
          ? `A move of ${from} to ${pending.to} runs (PID ${pid}): let it finish first.`
          : `A move of ${from} to ${pending.to} did not finish: finish it first, with r5d-worker move --root ${quoted(from)} --to ${quoted(pending.to)}.`,
      );
    }
    journal = pending;
  }
  const resumed = journal !== null;
  if (!journal) {
    if (from === to) return { none: `the worker root is at ${to} already`, to };
    if (within(to, from)) throw new Refusal(`${to} is inside the root ${from}.`);
    if (within(from, to)) throw new Refusal(`The root ${from} is inside ${to}.`);
    const managed = options.environment.OTTI_ROOT;
    if (managed && within(to, canonicalPath(path.resolve(managed)))) throw new Refusal(`${to} is inside this agent shell's managed workspace (OTTI_ROOT ${managed}).`);
    for (let directory = path.dirname(to); ; directory = path.dirname(directory)) {
      if (directory !== from && isWorkerRoot(directory)) throw new Refusal(`${to} is inside the root of another worker (${directory} holds worker state under personal/).`);
      if (path.dirname(directory) === directory) break;
    }
    if (!stateKeys(from).length) {
      // Run again after a merge: the links it left lead to its states, in `to` now.
      if (isRealDirectory(to) && mergedKeys({ from, to, direction: "forward" }).length) return { none: `the worker states of ${from} are in ${to} already, where the links a merge left there lead`, to };
      throw new Refusal(`${from} holds no worker state (no personal/<key> directory).`);
    }
    let stat: Stats | null = null;
    try {
      stat = lstatSync(to);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    let direction: Direction, method: Method;
    const back = stat?.isDirectory() ? mergePlan({ from, to, direction: "back" }) : null;
    if (stat?.isSymbolicLink()) {
      if (realPathOrNull(to) !== from) throw new Refusal(`${shown(to)} is a link that does not lead to the root ${from}: name a directory that does not exist, or an empty one.`);
      direction = "back";
      method = writable(path.dirname(from)) ? "rename" : "entries";
      if (!writable(path.dirname(to))) throw new Refusal(`You may not change ${path.dirname(to)}, where the root goes back to.`);
    } else if (back && (back.keys.length || back.entries.length)) {
      // The root a merge left its links in: what they lead to goes back.
      direction = "back";
      method = "merge";
      if (!writable(to) || !writable(from) || (isRealDirectory(path.join(to, "personal")) && !writable(path.join(to, "personal"))) || !writable(path.join(from, "personal")))
        throw new Refusal(`You may not change ${to} or ${from}, between which the merged states move back.`);
    } else {
      direction = "forward";
      // A move goes to the current names, or back where one left its links: a
      // forward move or merge into a path with an earlier name would put the
      // state there while the sign-in and the browser's state go forward.
      if (hasEarlierNames(to)) throw new Refusal(nothingToMoveBack(from, to));
      if (!stat) {
        if (!isRealDirectory(path.dirname(to))) throw new Refusal(`${path.dirname(to)} is not a directory: create it first.`);
        if (!writable(path.dirname(to))) throw new Refusal(`You may not create ${to}: have it made, empty and yours, first (sudo install -d -o ${userName() ?? "<you>"} -m 700 ${to}).`);
        method = "rename";
      } else {
        if (!stat.isDirectory()) throw new Refusal(`${to} exists and is not a directory.`);
        if (stat.uid !== process.getuid?.()) throw new Refusal(`${to} is not yours (its owner is uid ${stat.uid}): make it yours, or name another directory.`);
        const entries = readdirSync(to).filter((name) => !OWN_LEFTOVER.test(name));
        if (entries.length && !isRealDirectory(path.join(to, "personal")))
          throw new Refusal(`${to} is not empty (${entries.slice(0, 5).join(", ")}${entries.length > 5 ? ", …" : ""}), and it is no worker root to merge into (it has no personal/).`);
        method = entries.length ? "merge" : "entries";
        if (!writable(to) || (method === "merge" && !writable(path.join(to, "personal")))) throw new Refusal(`You may not write in ${to}.`);
      }
      // The links at the old names are made in the root (a merge), else beside it.
      if (method === "merge" ? !writable(from) || (isRealDirectory(path.join(from, "personal")) && !writable(path.join(from, "personal"))) : !writable(path.dirname(from)))
        throw new Refusal(`You may not change ${method === "merge" ? from : path.dirname(from)}, where the move leaves its links at the old names.`);
    }
    if (statSync(from).dev !== statSync(stat && !stat.isSymbolicLink() ? to : path.dirname(to)).dev)
      throw new Refusal(
        `${to} is on another file system than ${from}. A move renames the state, which keeps every file and its identity (the workspace's synchronization records each file's), so it moves only within one file system.`,
      );
    // A rename can't move a mount point itself: the root, or (moving its
    // entries one by one) one of them, or one a merge moves. What is mounted
    // deeper goes along.
    const mounts = mountPointsIn(from);
    let blocking: string[];
    if (method === "merge") {
      const merge = mergePlan({ from, to, direction });
      const moving = new Set([...merge.entries.map((name) => path.join(from, name)), ...merge.keys.map((state) => state.directory)]);
      blocking = mounts.filter((point) => moving.has(point));
    } else blocking = mounts.filter((point) => point === from || (method === "entries" && path.dirname(point) === from));
    if (blocking.length)
      throw new Refusal(
        `${blocking.join(", ")} ${blocking.length === 1 ? "is a mount point" : "are mount points"}, which a rename can't move, and a move only renames: unmount ${blocking.length === 1 ? "it" : "them"} (and mount ${blocking.length === 1 ? "it" : "them"} at the new place afterwards), or move the root by other means.`,
      );
    for (const point of mounts.filter((point) => !blocking.includes(point)))
      notes.push(`${point} is a mount point beneath the root: it moves with its directory, and whatever mounts it at boot (/etc/fstab, a mount unit) still names the old path, which the link there leads to the new place`);
    journal = { version: 1, from, to, direction, method, startedAt: new Date().toISOString() };
  }
  if (journal.method !== "merge") checkOwnEntries(journal, resumed);
  const states: StatePlan[] = [], busy: string[] = [], blocked: string[] = [], old: StateRefusal[] = [];
  let at: string, entries: string[] = [], located: { key: string; directory: string }[];
  if (journal.method === "merge") {
    // The states and entries a merge moves, where each is now. The states
    // that stay in either root must not run either: the move's journal in
    // the root refuses their starts while it runs.
    const merge = mergePlan(journal);
    entries = merge.entries;
    located = merge.keys;
    blocked.push(...merge.blocked);
    at = journal.from;
    const moving = new Set(located.map((state) => state.key));
    for (const root of [journal.from, journal.to])
      for (const key of stateKeys(root).filter((key) => !moving.has(key)))
        for (const reason of await running(path.join(root, "personal", key), options.processes)) busy.push(`${root}/personal/${short(key)}, which stays: ${reason}`);
  } else {
    // Where the states are now: at `from` until the root leaves it, in the
    // directory a move back fills, then at `to`.
    const candidates = journal.direction === "forward" ? [from, to] : [from, moveEntryBeside(to, "new"), to];
    at = candidates.find((root) => isRealDirectory(root) && stateKeys(root).length) ?? candidates.find((root) => isRealDirectory(root)) ?? to;
    located = stateKeys(at).map((key) => ({ key, directory: path.join(at, "personal", key) }));
  }
  for (const { key, directory: state } of located) {
    let resourceId: string | null = null;
    try {
      const identity = JSON.parse(readFileSync(path.join(state, "identity.json"), "utf8")) as { resourceId?: unknown };
      resourceId = typeof identity.resourceId === "string" ? identity.resourceId : null;
    } catch {
      // No identity yet.
    }
    for (const reason of await running(state, options.processes)) busy.push(`personal/${short(key)}: ${reason}`);
    if (journal.direction === "forward") {
      const refusal = releaseRefusal(state, key, journal.from, options.version, options.known, notes, journal.method === "merge");
      if (refusal) old.push(refusal);
      // What the rename of its installations' directories would meet: the
      // same test as the step itself.
      for (const parent of INSTALLATION_PARENTS)
        for (const name of directories(path.join(state, parent))) {
          const mapped = installationDirectoryName(name), marker = path.join(state, parent, `.${name}.otti-move`);
          if (mapped === name) continue;
          if (occupied(path.join(state, parent, mapped)))
            blocked.push(`personal/${short(key)}: ${parent}/ holds both ${name} and ${shown(path.join(state, parent, mapped))}, which the worker refuses too: move the one that does not hold its work out of the state`);
          if (occupied(marker) && !(isLink(marker) && linkTarget(marker) === mapped)) blocked.push(`personal/${short(key)}: ${shown(marker)} is in the way of the link the move leaves at ${parent}/${name}`);
        }
    }
    states.push({ key, directory: state, resourceId, installations: installations(state) });
  }
  // Everything in the way, all at once: who runs, what is in the way, and
  // each state whose release would refuse it once it moved.
  const refusals: string[] = [];
  if (busy.length) {
    const moving = busy.some((reason) => reason.includes("a move of its root runs"));
    refusals.push(`The worker or what it started still runs:\n  ${busy.join("\n  ")}\nStop the worker (its service, or Ctrl+C where it runs)${moving ? ", or let the other move finish" : ""}, then run the move again.`);
  }
  if (blocked.length) refusals.push(`The state holds what is in the move's way:\n  ${blocked.join("\n  ")}\nTake it out of the way, then run the move again.`);
  if (old.length)
    refusals.push(
      `${old.length === 1 ? "A state's release" : `${old.length} states' releases`} would refuse the moved state: an earlier release refuses a state moved under it, and starts nothing.\n  ${old.map(formatStateRefusal).join("\n  ")}`,
    );
  const users = processesIn(at, options.processes);
  if (users.length)
    notes.push(`${plural(users.length, "process", "processes")} of yours name${users.length === 1 ? "s" : ""} the root in ${users.length === 1 ? "its" : "their"} command line or work${users.length === 1 ? "s" : ""} in it; ${users.length === 1 ? "it keeps" : "they keep"} working through the link at the old path:\n    ${users.slice(0, 8).join("\n    ")}${users.length > 8 ? `\n    … and ${users.length - 8} more` : ""}`);
  return { journal, resumed, at, states, entries, notes, refusals };
}

/** The refusal of a move to `to`, a path with an earlier name, that is no
 * move back: no move or merge left its links there. It says what goes to
 * the current names instead: the worker state `to` holds itself, else that
 * of `from`. */
function nothingToMoveBack(from: string, to: string): string {
  const current = path.join(canonicalPath(path.dirname(DEFAULT_WORKER_ROOT())), path.basename(DEFAULT_WORKER_ROOT()));
  const defaults = [EARLIER_DEFAULT_WORKER_ROOT(), DEFAULT_WORKER_ROOT()].map((root) => realPathOrNull(root) ?? path.join(canonicalPath(path.dirname(root)), path.basename(root)));
  const moveTo = (root: string) => `r5d-worker move${defaults.includes(root) ? "" : ` --root ${quoted(root)}`} --to ${quoted(current)}`;
  const way =
    isRealDirectory(to) && stateKeys(to).length
      ? `to move the worker state of ${to} to the current names, run ${moveTo(to)}`
      : from === current
        ? `the worker state of ${from} has the current names already`
        : `to move the worker state of ${from} to the current names, run ${moveTo(from)}`;
  return `Nothing to move back to ${to}: it has an earlier name, and no move or merge left its links there (the link a move leaves at a root's old path, or those a merge leaves at its states' old names), so ${from} holds nothing that came from there. A move goes to the current names, or back to where it left its links: ${way}.`;
}

/** One run of a move: what it wrote and took, for its clean-up when it stops
 * before the state itself moved (then nothing is changed), and the notes it
 * gathers. `started` is true once the state's own entries moved, which a run
 * that finishes a move finds already. */
class Run {
  started: boolean;
  readonly notes: string[] = [];
  /** The locks this run takes: each state's, and each moving browser state's. */
  readonly locks: MoveLocks;
  private readonly journals: string[] = [];
  private readonly created: string[] = [];
  constructor(
    readonly journal: Journal,
    resumed: boolean,
  ) {
    this.started = resumed;
    this.locks = new MoveLocks({ from: journal.from, to: journal.to });
  }
  /** The journal in `directory`, wherever it is missing. */
  journalIn(directory: string) {
    if (readJournal(directory)) return;
    writeJournal(directory, this.journal);
    this.journals.push(directory);
  }
  /** A link to `target` at `place`, where nothing is yet (or that link). */
  linkAt(place: string, target: string) {
    if (occupied(place)) {
      if (isLink(place) && linkTarget(place) === target) return;
      throw new Error(`${shown(place)} is in the way of the link the move makes there`);
    }
    symlinkSync(target, place);
    this.created.push(place);
    syncDirectory(path.dirname(place));
  }
  /** A directory the move fills, made by this run. */
  made(directory: string) {
    this.created.push(directory);
  }
  /** Each state's launcher and life-vest locks (`MOVE_LOCKS`), where the
   * state is now; given up wherever it went. */
  lock(states: { key: string; directory: string }[]) {
    const { from, to } = this.journal;
    const roots = [to, from, moveEntryBeside(to, "new"), moveEntryBeside(from, "old")];
    for (const { key, directory } of states)
      this.locks.take(
        `personal/${short(key)}`,
        MOVE_LOCKS.map((relative) => ({ file: path.join(directory, relative) })),
        (file) => roots.map((root) => path.join(root, "personal", key, path.relative(directory, file))),
      );
  }
  /** Gives up the locks this run took, wherever the state went. */
  unlock() {
    this.locks.release();
  }
  /** Undoes what this run did before the state moved: nothing of the
   * move's is left, and the journals of another run are never touched. */
  undo() {
    this.unlock();
    for (const entry of this.created.splice(0).reverse())
      quietly(() => {
        if (isLink(entry)) unlinkSync(entry);
        else if (isRealDirectory(entry)) {
          removeJournal(entry);
          rmdirSync(entry);
        }
      });
    for (const directory of this.journals.splice(0).reverse()) quietly(() => removeJournal(directory));
  }
}

/** Moves the entries of `from` into `into`, but the journal and the state's
 * own directory (`personal/`), which its caller moves last. */
function moveEntries(from: string, into: string, run: Run) {
  removeLeftovers(from);
  removeLeftovers(into);
  const names = readdirSync(from).filter((name) => name !== MOVE_JOURNAL && name !== "personal").sort();
  for (const name of names) {
    if (occupied(path.join(into, name))) throw new Error(`${path.join(from, name)} and ${path.join(into, name)} both exist, and the move puts neither over the other: take one of them out of the way`);
    renameSync(path.join(from, name), path.join(into, name));
    run.started = true;
  }
  if (names.length) {
    syncDirectory(into);
    syncDirectory(from);
  }
}

function checkLink(place: string, target: string) {
  if (!(isLink(place) && linkTarget(place) === target)) throw new Error(`${shown(place)} is not the link to ${target} the move leaves there`);
}

/** Forward, renaming the root (the new path's parent is the user's). The
 * link at the old path is made first, beside it, and takes its place right
 * after the root leaves it. */
function forwardRename(run: Run) {
  const { from, to } = run.journal, link = moveEntryBeside(from, "link");
  if (isRealDirectory(from)) {
    run.journalIn(from);
    run.linkAt(link, to);
    renameSync(from, to);
    run.started = true;
    try {
      renameSync(link, from);
    } catch (error) {
      // Nothing is at the old path: the root goes back there, if it can.
      quietly(() => {
        renameSync(to, from);
        run.started = false;
      });
      throw error;
    }
  } else if (!occupied(from)) {
    // A run that stopped between the two renames.
    if (!occupied(link)) run.linkAt(link, to);
    renameSync(link, from);
  }
  checkLink(from, to);
  syncDirectory(path.dirname(from));
  if (path.dirname(to) !== path.dirname(from)) syncDirectory(path.dirname(to));
}

/** Forward, into a prepared directory (its parent is not the user's): the
 * root's entries move into it one by one, the state's own directory last;
 * then the emptied old root goes aside and its link, made beforehand, takes
 * its place, at once. What something wrote into the old root meanwhile stays
 * in the directory set aside. */
function forwardEntries(run: Run) {
  const { from, to } = run.journal, link = moveEntryBeside(from, "link"), old = moveEntryBeside(from, "old");
  const personal = path.join(from, "personal"), moved = path.join(to, "personal");
  if (isRealDirectory(from)) {
    run.journalIn(to);
    run.journalIn(from);
    run.linkAt(link, to);
    moveEntries(from, to, run);
    if (occupied(personal)) {
      renameSync(personal, moved);
      run.started = true;
    }
    try {
      renameSync(from, old);
    } catch (error) {
      // The state back where the old path finds it, if it can.
      quietly(() => renameSync(moved, personal));
      throw error;
    }
    try {
      renameSync(link, from);
    } catch (error) {
      quietly(() => {
        renameSync(old, from);
        renameSync(moved, personal);
      });
      throw error;
    }
  } else if (!occupied(from)) {
    if (!occupied(link)) run.linkAt(link, to);
    renameSync(link, from);
  }
  checkLink(from, to);
  syncDirectory(path.dirname(from));
  syncDirectory(to);
  if (isRealDirectory(old)) {
    removeJournal(old);
    try {
      rmdirSync(old);
    } catch {
      run.notes.push(`${old} holds what was written into the old root while it moved (${readdirSync(old).slice(0, 5).join(", ")}): look at it, then remove it`);
    }
  }
}

/** Back, renaming the root to the old path: the forward move's link there
 * goes aside first, and comes back if the rename fails. */
function backRename(run: Run) {
  const { from, to } = run.journal, unlinked = moveEntryBeside(to, "unlinked");
  if (isRealDirectory(from)) {
    run.journalIn(from);
    if (isLink(to)) renameSync(to, unlinked);
    try {
      renameSync(from, to);
    } catch (error) {
      if (!occupied(to) && isLink(unlinked)) quietly(() => renameSync(unlinked, to));
      throw error;
    }
    run.started = true;
  }
  if (!isRealDirectory(to)) throw new Error(`${shown(to)} is not the root's directory`);
  if (isLink(unlinked) && linkTarget(unlinked) === from) unlinkSync(unlinked);
  syncDirectory(path.dirname(to));
  if (path.dirname(to) !== path.dirname(from)) syncDirectory(path.dirname(from));
}

/** Back, when the root's parent is not the user's (`/var/lib`): the root's
 * entries move into a directory beside the old path, the state's own last,
 * and that directory takes the old path's place, where the forward move's
 * link stays until then. The emptied root stays, for whoever may remove it. */
function backEntries(run: Run) {
  const { from, to } = run.journal, built = moveEntryBeside(to, "new"), unlinked = moveEntryBeside(to, "unlinked");
  const personal = path.join(from, "personal"), moved = path.join(built, "personal");
  if (!isRealDirectory(to)) {
    run.journalIn(from);
    if (!occupied(built)) {
      mkdirSync(built, { mode: statSync(from).mode & 0o7777 });
      run.made(built);
    }
    run.journalIn(built);
    moveEntries(from, built, run);
    if (isLink(to)) renameSync(to, unlinked);
    try {
      if (occupied(personal)) {
        renameSync(personal, moved);
        run.started = true;
      }
      renameSync(built, to);
    } catch (error) {
      // The state back where the old path's link finds it, if it can.
      quietly(() => {
        if (!occupied(personal)) renameSync(moved, personal);
      });
      quietly(() => {
        if (!occupied(to) && isLink(unlinked)) renameSync(unlinked, to);
      });
      throw error;
    }
  }
  if (isLink(unlinked) && linkTarget(unlinked) === from) unlinkSync(unlinked);
  removeJournal(from);
  syncDirectory(path.dirname(to));
}

/** Forward, into another worker root (`merge`): each entry of the root but
 * `personal/`, then each state directory of `personal/`, moves into `to`, and
 * a link to it, made beside it first, takes its old name right after. The
 * old root stays, with a link at each name, and `to`'s own entries and states
 * stay as they were. */
function forwardMerge(run: Run, moving: Plan) {
  const { from, to } = run.journal;
  run.journalIn(to);
  run.journalIn(from);
  removeLeftovers(from);
  removeLeftovers(to);
  for (const name of moving.entries) mergeEntry(run, from, to, name);
  for (const state of moving.states) mergeEntry(run, path.join(from, "personal"), path.join(to, "personal"), state.key);
  for (const directory of [from, path.join(from, "personal"), to, path.join(to, "personal")]) syncDirectory(directory);
}
function mergeEntry(run: Run, oldDirectory: string, newDirectory: string, name: string) {
  const place = path.join(oldDirectory, name), target = path.join(newDirectory, name), marker = mergeMarker(oldDirectory, name, "link");
  if (isLink(place) && linkTarget(place) === target) {
    // Moved by a run that stopped before it removed its marker.
    if (isLink(marker) && linkTarget(marker) === target) unlinkSync(marker);
    return;
  }
  if (occupied(place)) {
    if (occupied(target)) throw new Error(`${place} and ${shown(target)} both exist, and the move puts neither over the other: take one of them out of the way`);
    run.linkAt(marker, target);
    renameSync(place, target);
    run.started = true;
  } else if (!(isLink(marker) && linkTarget(marker) === target && occupied(target))) throw new Error(`${place} is missing, and no move of it is under way`);
  // The link takes the old name right after, also for a run that stopped between the two renames.
  renameSync(marker, place);
}

/** Back, out of the root a merge filled: each state directory and entry that
 * the links at the old root's names lead to moves back there, its link set
 * aside first and removed once the entry is in its place. */
function backMerge(run: Run, moving: Plan) {
  const { from, to } = run.journal;
  run.journalIn(from);
  run.journalIn(to);
  removeLeftovers(from);
  removeLeftovers(to);
  for (const state of moving.states) unmergeEntry(run, path.join(to, "personal"), path.join(from, "personal"), state.key);
  for (const name of moving.entries) unmergeEntry(run, to, from, name);
  for (const directory of [from, path.join(from, "personal"), to, path.join(to, "personal")]) syncDirectory(directory);
}
function unmergeEntry(run: Run, oldDirectory: string, newDirectory: string, name: string) {
  const place = path.join(oldDirectory, name), entry = path.join(newDirectory, name), aside = mergeMarker(oldDirectory, name, "unlinked");
  const leadsThere = (link: string) => isLink(link) && linkTarget(link) === entry;
  if (leadsThere(place)) {
    if (!occupied(entry)) throw new Error(`${place} is a link to ${entry}, which is missing`);
    if (occupied(aside)) throw new Error(`${shown(aside)} is in the way of the move back of ${place}`);
    renameSync(place, aside);
    try {
      renameSync(entry, place);
    } catch (error) {
      // The link back where it was, if it can.
      quietly(() => renameSync(aside, place));
      throw error;
    }
    run.started = true;
  } else if (leadsThere(aside) && !occupied(place) && occupied(entry)) {
    // A run that stopped between the two renames.
    renameSync(entry, place);
    run.started = true;
  }
  if (leadsThere(aside) && occupied(place) && !isLink(place)) unlinkSync(aside);
}

/** A browser state as the move names it: the start of its key, and its server. */
const browserState = (state: { key: string; origin: string | null }) => `${state.key.slice(0, 8)}…${state.origin ? ` (${state.origin})` : ""}`;
/** An installed launcher as a refusal names it. */
const describeLauncher = (launcher: InstalledLauncher) =>
  `${launcher.source === "PATH" ? launcher.command : `${launcher.source} starts ${launcher.command}`}: ${launcher.client === "worker" ? "@ricsam/r5d-worker" : "@ricsam/r5d-browser"} ${launcher.version ?? "(version unknown)"} in ${launcher.packageDirectory}`;

/** `r5d-worker move`: returns its exit code (`MOVE_EXIT`). */
export async function runWorkerMove(args: string[], context: { version: string; environment?: Record<string, string | undefined>; out?: (line: string) => void }): Promise<number> {
  const out = context.out ?? ((line: string) => console.log(workerNamed(line)));
  const environment = context.environment ?? process.env;
  const options = parse(args);
  if (typeof options === "string") {
    out(`${options}\n\n${MOVE_USAGE}`);
    return MOVE_EXIT.usage;
  }
  if ("help" in options) {
    out(MOVE_USAGE);
    return MOVE_EXIT.done;
  }
  // On Windows the links a move leaves need a privilege or Developer Mode,
  // and the checks for processes that use the state are Linux's and macOS's.
  // A remote there holds no workspace: its state stays where it is.
  if (process.platform === "win32") {
    out("Not moved: moving a worker's state isn't supported on Windows. Nothing was changed.");
    return MOVE_EXIT.refused;
  }
  let moving: Plan | null = null, none: { none: string; to: string } | null = null;
  let signIn: SignInPlan | null = null, browsers: BrowserPlan | null = null, machine: Direction | null = null;
  const notes: string[] = [];
  // Everything in the way, gathered before the move says no: each section
  // names what to do about it.
  const refusals: string[] = [];
  const gather = <T>(task: () => T): T | null => {
    try {
      return task();
    } catch (error) {
      if (!(error instanceof MachineRefusal)) throw error;
      refusals.push(errorText(error));
      return null;
    }
  };
  try {
    const processes = machineProcesses();
    // The launchers installed here: those from before these paths block a
    // forward move (below), and the releases of those that know them are
    // known to know moves and the current sign-in.
    const launchers = installedLaunchers(environment);
    const known = [...new Set(launchers.launchers.flatMap((launcher) => (launcher.current && launcher.version ? [launcher.version] : [])))];
    const worker = await plan({ ...options, environment, version: context.version, known, processes });
    if ("none" in worker) none = worker;
    else {
      moving = worker;
      refusals.push(...worker.refusals);
    }
    // The sign-in and the browser's state go the root's way: back only when
    // the root goes back to a path with an earlier name, never forward with a
    // root that goes back; without a root to move, back when --to names such
    // a path.
    machine = moving ? (moving.journal.direction === "forward" ? "forward" : hasEarlierNames(moving.journal.to) ? "back" : null) : hasEarlierNames(none!.to) ? "back" : "forward";
    if (machine) {
      signIn = gather(() => planSignIn(machine!));
      browsers = gather(() => planBrowsers(machine!));
      notes.push(...(browsers?.notes ?? []));
    }
    if (!moving && !signIn && !browsers && !refusals.length) {
      out(
        `Nothing to move: ${none!.none}, and ${machine === "back" ? "no sign-in or browser state of this machine was moved from an earlier name" : "this machine's sign-in and browser state have no earlier names"}.`,
      );
      for (const note of notes) out(`  Note: ${note}`);
      return MOVE_EXIT.done;
    }
    // The sign-in moves only with every client stopped: each reads it, and may write it.
    if (signIn) {
      const clients = runningClients(processes);
      if (clients.length)
        refusals.push(`Clients of this machine still run, and the sign-in they read moves:\n  ${clients.join("\n  ")}\nStop every client of the machine (its workers, remotes and browsers, otti, Otti Desktop), then run the move again.`);
    }
    // A browser's Ctrl+C leaves its Chrome running, which keeps its profile open.
    const busyBrowsers = (browsers?.states ?? []).map((state) => ({ state, busy: browserStateBusy(state.directory, processes) })).filter((entry) => entry.busy.reasons.length);
    if (busyBrowsers.length) {
      const chromes = [...new Set(busyBrowsers.flatMap((entry) => entry.busy.chromes))];
      refusals.push(
        `A browser whose state moves still runs:\n  ${busyBrowsers.flatMap((entry) => entry.busy.reasons.map((reason) => `the browser ${browserState(entry.state)}: ${reason}`)).join("\n  ")}\n` +
          (chromes.length
            ? `Stop the browser (Ctrl+C where it runs, or its service) and quit the Chrome it opened, which Ctrl+C leaves running with its windows and tabs: from Chrome's menu, or with kill -TERM ${chromes.join(" ")}, which Chrome takes as a quit. The browser opens Chrome again at its next start; one started with --close-browser-on-exit closes its Chrome when it stops. Then run the move again.`
            : "Stop the browser (Ctrl+C where it runs, or its service), then run the move again."),
      );
    }
    // A launcher from before these paths would look for the state and the sign-in at the earlier ones.
    // After the sign-in moves, a state's launcher must start a release that reads it there.
    if (signIn?.direction === "forward") {
      const stranded: StateRefusal[] = [];
      for (const state of machineBrowserStates()) {
        const refusal = signInReleaseRefusal({
          client: "browser",
          state: state.directory,
          what: `the browser ${state.directory}${state.origin ? ` (${state.origin})` : ""}`,
          aside: asidePath(state.base, state.key),
          marker: BROWSER_MARKER,
          version: context.version,
          known,
          notes,
        });
        if (refusal) stranded.push(refusal);
      }
      // A moving worker state's release is checked above (`releaseRefusal`);
      // a worker state that stays where it is (another root's, with --root)
      // is left to its own move.
      if (stranded.length)
        refusals.push(
          `The sign-in moves to ${tilde(signIn.to)}, where ${stranded.length === 1 ? "the release of this browser doesn't" : `the releases of ${stranded.length} browsers don't`} look for it: started after the move, ${stranded.length === 1 ? "it" : "each"} would find no sign-in.\n  ${stranded.map(formatStateRefusal).join("\n  ")}`,
        );
    }
    if (moving?.journal.direction === "forward" || machine === "forward") {
      notes.push(...launchers.notes);
      // A merge leaves links at its states' old names, which a worker's launcher
      // from before this release stops at when it is started with the old root.
      const merging = moving?.journal.method === "merge" && moving.journal.direction === "forward";
      const isCurrent = (launcher: InstalledLauncher) => launcher.current && (!merging || launcher.followsMerges);
      const { blocking, leftovers } = outdatedLaunchers(
        launchers.launchers.filter((launcher) => (launcher.client === "worker" ? !!moving || !!signIn : !!browsers || !!signIn)),
        isCurrent,
      );
      notes.push(...leftovers.map(leftoverLauncherNote));
      if (blocking.length) {
        const why = [
          ...(blocking.some((launcher) => !launcher.current) ? ["one from a release that doesn't know these paths would look for the state and the sign-in at the earlier ones after the move"] : []),
          ...(blocking.some((launcher) => launcher.current) ? [`one from a release that doesn't follow the links a merge leaves would stop at them when it is started with --root ${moving!.journal.from}, exit and be started again`] : []),
        ];
        refusals.push(
          `Launchers installed on this machine are from a release that can't start the moved state: ${why.join("; ")}.\n  ${blocking.map(describeLauncher).join("\n  ")}\n${launcherInstallAdvice(blocking, context.version)}`,
        );
      }
    }
    if (refusals.length) throw new Refusal(refusals.join("\n\n"));
  } catch (error) {
    // Planning only reads: whatever stopped it changed nothing.
    out(`Not moved: ${errorText(error)}\nNothing was changed.`);
    return MOVE_EXIT.refused;
  }
  const { dryRun } = options;
  if (moving) {
    const { journal, resumed } = moving, { from, to, direction, method } = journal;
    const how =
      method === "merge"
        ? direction === "back"
          ? `back to ${to}, where its merge left links: the state directories and entries they lead to move back there, the installations' directories get their earlier names, and the links go`
          : `into ${to}, the root of other workers: the root's entries and state directories move into it, with a link at each old name`
        : direction === "back"
          ? `back to ${to}, where its link is: ${method === "rename" ? "the root is renamed there" : `its entries move into a new directory there and ${from} stays, empty`}, the installations' directories get their earlier names, and the links the move left go`
          : method === "rename"
            ? `to ${to}; the old path becomes a link to it`
            : `into ${to}, an empty directory of yours: the root's entries move into it, and the old path becomes a link to it`;
    out(`${dryRun ? "Dry run, which changes nothing: it would move" : resumed ? "Finishing the move of" : "Moving"} the worker root ${from} ${how}.`);
    for (const state of moving.states) {
      const lines: string[] = [];
      for (const installation of state.installations) {
        if (!isRealDirectory(path.join(state.directory, "workspace-authority", installation.name))) continue;
        const records = await inspectMovedState({ stateDirectory: state.directory, installationId: installation.id, strict: true }).catch(() => null);
        if (!records) continue;
        const own = records.left.filter((entry) => !entry.installation);
        lines.push(
          `    ${installation.name}: ${counted(KINDS.reduce((sum, kind) => ({ ...sum, [kind]: records.current[kind] + records.rewritten[kind] }), {} as Record<StateRecordKind, number>))} to repair${records.unread.includes("manifests") ? ", and its durable workbench manifests, counted when it moves (reading the closed database here would add a file to it)" : ""}${own.length ? `; ${plural(own.length, "record")} already name${own.length === 1 ? "s" : ""} another place, which the move leaves as it is` : ""}`,
        );
      }
      if (direction === "forward")
        for (const installation of state.installations)
          if (installation.name !== installationDirectoryName(installation.name))
            lines.push(`    ${installation.name} becomes ${installationDirectoryName(installation.name)} where it is a directory (workspace/, workspace-authority/, remote/, remote-state/), with a link at the old name`);
      out(`  personal/${state.key}${state.resourceId ? ` (${state.resourceId})` : ""}: not running${lines.length ? `\n${lines.join("\n")}` : ""}`);
    }
    if (moving.entries.length) out(`  Beside its states, ${moving.entries.join(", ")} ${moving.entries.length === 1 ? "moves" : "move"} ${direction === "back" ? "back" : `into ${to}`}.`);
  } else out(`${dryRun ? "Dry run, which changes nothing. " : ""}No worker root moves: ${none!.none}.`);
  if (browsers) {
    const states = browsers.states.length ? `: ${browsers.states.map(browserState).join(", ")}` : "";
    const verb = dryRun ? "would move" : "moves";
    out(
      browsers.method === "finish"
        ? `  The browser's state: ${browsers.direction === "forward" ? `the link at ${tilde(browsers.earlier)} to ${tilde(browsers.current)}, where its states are, is put in place` : `its move back to ${tilde(browsers.earlier)} is finished`}.`
        : browsers.direction === "back"
          ? `  The browser's state ${verb} back from ${tilde(browsers.current)} to ${tilde(browsers.earlier)}, where its link is${states}.`
          : browsers.method === "rename"
            ? `  The browser's state ${verb} from ${tilde(browsers.earlier)} to ${tilde(browsers.current)}, and a link at ${tilde(browsers.earlier)} leads there${states}.`
            : `  The browser's state ${verb} from ${tilde(browsers.earlier)} into ${tilde(browsers.current)}, which holds others already, and ${tilde(browsers.earlier)} becomes a link to it${states}.`,
    );
  }
  if (signIn)
    out(
      `  The sign-in ${dryRun ? "would move" : "moves"} from ${tilde(signIn.from)} to ${tilde(signIn.to)}: ${signIn.files.map((file) => (file.action === "same" ? `${file.name} (the same file is there already, so the one at ${tilde(signIn!.from)} goes)` : file.name)).join(", ")}. No link stays at the old path${signIn.direction === "forward" ? ": the clients read the new one" : ""}.`,
    );
  for (const note of [...(moving?.notes ?? []), ...notes]) out(`  Note: ${note}`);
  const again = moving ? `r5d-worker move --root ${quoted(moving.journal.from)} --to ${quoted(moving.journal.to)}` : `r5d-worker move --to ${quoted(none!.to)}`;
  // The path a launcher installed earlier starts at, and a service may name.
  const old = moving ? (moving.journal.direction === "forward" ? moving.journal.from : moving.journal.to) : null;
  /** What to do about a move that stopped part way, or stays where it stopped. */
  const unfinished = () =>
    !old || moving!.journal.method === "merge"
      ? `Until it is finished, a start of this release refuses the roots it moves between. Run the move again to finish it: ${again}`
      : stateKeys(old).length
        ? `Until it is finished, a start of this release refuses the root. Run the move again to finish it: ${again}`
        : `Nothing of the worker's state is at ${old} now. Don't start the worker, and keep its service from starting: a start there, by a launcher installed earlier or a service that names that path, would make fresh state with a new identity, which takes the label from this worker. Run the move again to finish it: ${again}`;
  // Before anything changes: a rename really works between the two places
  // (the same file system is not enough across a bind mount). A dry run, which
  // changes nothing (not even a directory's modification time), compares their
  // mounts instead.
  if (moving) {
    const { from, to, direction, method } = moving.journal;
    try {
      const [source, target] = method === "rename" ? [path.dirname(from), path.dirname(to)] : method === "merge" || direction === "forward" ? [from, to] : [from, path.dirname(to)];
      if (isRealDirectory(source) && isRealDirectory(target)) (dryRun ? sameMount : probeRename)(source, target);
    } catch (error) {
      out(moving.resumed ? `Not finished: ${errorText(error)}\nNothing was changed: the move stays where it stopped. ${unfinished()}` : `Not moved: ${errorText(error)}\nNothing was changed.`);
      return MOVE_EXIT.refused;
    }
  }
  if (dryRun) {
    out("Run it without --dry-run to move.");
    return MOVE_EXIT.done;
  }
  const run = moving ? new Run(moving.journal, moving.resumed) : null;
  const locks = run?.locks ?? new MoveLocks({ from: browsers?.earlier ?? signIn?.from ?? "", to: browsers?.current ?? signIn?.to ?? "" });
  // No launcher, life vest, browser or other move of a state may start meanwhile.
  try {
    if (run && moving) run.lock(moving.states);
    for (const state of browsers?.states ?? [])
      locks.take(`the browser ${browserState(state)}`, browserMoveLocks(state.directory), (file) => [path.join(state.destination, path.relative(state.directory, file))]);
  } catch (error) {
    if (run) run.undo();
    else locks.release();
    out(moving?.resumed ? `Not finished: ${errorText(error)}\nNothing was changed: the move stays where it stopped. ${unfinished()}` : `Not moved: ${errorText(error)}\nNothing was changed.`);
    return MOVE_EXIT.refused;
  }
  let problems: string[] = [];
  if (run && moving) {
    const { from, to, direction, method } = moving.journal;
    try {
      // 1. The root.
      if (method === "merge") (direction === "forward" ? forwardMerge : backMerge)(run, moving);
      else if (direction === "forward") (method === "rename" ? forwardRename : forwardEntries)(run);
      else (method === "rename" ? backRename : backEntries)(run);
      run.started = true;
      // 2. Each state's installation directories, then its records.
      const total: Record<StateRecordKind, number> = { "workbenches.json": 0, manifests: 0, checkouts: 0, registrations: 0 };
      const checked: { state: string; repair: StateRepair; others: Set<string> }[] = [];
      for (const key of method === "merge" ? mergedKeys(moving.journal) : stateKeys(to)) {
        const state = path.join(to, "personal", key);
        for (const line of renameInstallations(state, direction)) out(`  personal/${short(key)}: ${line}${direction === "forward" ? ", with a link at the old name" : ""}`);
        const present = installations(state);
        for (const installation of present) {
          if (!isRealDirectory(path.join(state, "workspace-authority", installation.name))) continue;
          const repair = await repairMovedState({ stateDirectory: state, installationId: installation.id });
          for (const kind of KINDS) total[kind] += repair.rewritten[kind];
          const after = await inspectMovedState({ stateDirectory: state, installationId: installation.id });
          checked.push({ state, repair: after, others: new Set(present.filter((other) => other.name !== installation.name).map((other) => other.name)) });
          for (const line of describeStateRepair({ ...repair, rewritten: { "workbenches.json": 0, manifests: 0, checkouts: 0, registrations: 0 }, left: [] }, state)) out(`  ${line}`);
        }
      }
      out(`Repaired: ${counted(total)}.`);
      // 3. The check: what the worker refuses is a problem, what Git keeps and nothing uses a note.
      const verified = verify(checked);
      out(
        `Checked: ${
          !verified.checkouts
            ? "the moved states hold no checkout"
            : verified.git
              ? `Git finds the Git directory of ${plural(verified.found, "checkout")}${verified.found < verified.checkouts ? ` of ${verified.checkouts}` : ""}`
              : "Git is not installed here, so no checkout was checked with it"
        }${verified.problems.length ? "" : ", and every record the worker checks names the state where it is now"}.`,
      );
      for (const note of [...verified.notes, ...run.notes]) out(`  Note: ${note}`);
      problems = verified.problems;
      if (problems.length)
        out(
          `These records name another place, and the worker refuses them:\n  ${problems.slice(0, 20).join("\n  ")}${problems.length > 20 ? `\n  … and ${problems.length - 20} more` : ""}\nMove the state back with r5d-worker move --root ${quoted(to)} --to ${quoted(from)} if the worker must start as it did.`,
        );
      for (const root of method === "merge" ? [to, from] : [to]) {
        removeLeftovers(root);
        removeJournal(root);
      }
      out(
        direction === "back"
          ? method === "merge"
            ? `Moved the merged states back to ${to}; the links the merge left are gone.`
            : `Moved the worker root back to ${to}; the links the move left are gone.`
          : method === "merge"
            ? `Merged the worker root ${from} into ${to}. A link at each old name in ${from} leads there, so keep them: old absolute paths keep working, and ${
                followableMergeRoot(to)
                  ? `a start of this release or a later one with --root ${from} follows the link at its state and runs on ${to} (an earlier release refuses that link)`
                  : `a start with --root ${from} refuses the link at its state while others may read ${to}: make it private (chmod 700 ${quoted(to)}), as a worker makes its roots, and a start of this release or a later one follows the link`
              }. A service that names ${from} should name ${to} instead.`
            : `Moved the worker root to ${to}. The link at ${from} leads there: a service that still names the old path and old absolute paths keep working, so keep it.`,
      );
    } catch (error) {
      if (!run.started) {
        run.undo();
        out(`Not moved: ${errorText(error)}${errorCode(error) === "EXDEV" ? " (the two places are on another file system or mount, and a move only renames)" : ""}\nNothing was changed.`);
        return MOVE_EXIT.refused;
      }
      run.unlock();
      out(`The move stopped part way: ${errorText(error)}\n${unfinished()}`);
      return MOVE_EXIT.unfinished;
    }
  }
  // 4. The browser's state and the sign-in.
  let machineStarted = false;
  try {
    if (browsers) {
      for (const line of moveBrowsers(browsers, () => (machineStarted = true))) out(`  ${line}`);
      out(
        browsers.direction === "forward"
          ? `Moved the browser's state to ${tilde(browsers.current)}; the link at ${tilde(browsers.earlier)} leads there, so keep it.`
          : `Moved the browser's state back to ${tilde(browsers.earlier)}; its link is gone.`,
      );
    }
    if (signIn) {
      for (const line of moveSignIn(signIn)) out(`  ${line}`);
      machineStarted = true;
      out(
        signIn.direction === "forward"
          ? `Moved the sign-in to ${tilde(signIn.to)}, where the clients read it. ${tilde(signIn.from)} stays without it, for a move back.`
          : `Moved the sign-in back to ${tilde(signIn.to)}.`,
      );
    }
  } catch (error) {
    locks.release();
    if (!moving && !machineStarted) {
      out(`Not moved: ${errorText(error)}${errorCode(error) === "EXDEV" ? " (the two places are on another file system or mount, and a move only renames)" : ""}\nNothing was changed.`);
      return MOVE_EXIT.refused;
    }
    out(`The move stopped part way: ${errorText(error)}\nRun the move again to finish it: ${again}`);
    return MOVE_EXIT.unfinished;
  }
  locks.release();
  // 5. What a service must change. A merge back leaves the root it filled
  // to the workers that stay there: a service that names it may be theirs.
  const mergedBack = moving?.journal.method === "merge" && moving.journal.direction === "back";
  if (mergedBack)
    out(`A service that names ${moving!.journal.from} for a worker whose state moved back must name ${moving!.journal.to} again; one for a worker that stays there keeps it.`);
  const moves = [
    ...(moving && !mergedBack ? [{ from: moving.journal.from, to: moving.journal.to }] : []),
    ...(signIn ? [{ from: signIn.from, to: signIn.to }] : []),
    ...(browsers ? [browsers.direction === "forward" ? { from: browsers.earlier, to: browsers.current } : { from: browsers.current, to: browsers.earlier }] : []),
  ];
  const lines = serviceLines(moves);
  const named = moves.map((move) => move.from).join(", ");
  // A merge back that took nothing else has no old path of its own: the line above says it.
  if (moves.length)
    out(
      lines.length
        ? `A service names an old path (${named}): change it to the new one before its next start (for systemd, then run systemctl daemon-reload, and enable the unit again if the move's procedure disabled it):\n  ${lines.join("\n  ")}`
        : `No systemd unit or LaunchAgent here names an old path (${named}). A service elsewhere that does must change it: a systemd unit in --root, --config and WorkingDirectory=, a LaunchAgent in its ProgramArguments and WorkingDirectory.`,
    );
  if (moving && moving.journal.direction === "forward" && moving.journal.method !== "merge") {
    const defaults = [EARLIER_DEFAULT_WORKER_ROOT(), DEFAULT_WORKER_ROOT()].map((root) => path.join(canonicalPath(path.dirname(root)), path.basename(root)));
    if (defaults.includes(moving.journal.from) && moving.journal.to !== defaults[1])
      out(`A worker started without --root finds the state through the link at ${moving.journal.from}; start it with --root ${moving.journal.to} so that it no longer needs the link.`);
  }
  return problems.length ? MOVE_EXIT.unfinished : MOVE_EXIT.done;
}

/** What of a worker's state or configuration has a name that only releases
 * knowing moves know (`MOVE_MARKER`), for its update floor; null when
 * nothing has, and an earlier release would find all of it. */
export function workerNewNames(input: { stateDirectory: string; root: string; rootGiven?: string; stateLink?: string; configUsesNewName?: boolean }, installationId: string): string | null {
  const names: string[] = [];
  // An earlier release stops at the link a merge left, and refuses it.
  if (input.stateLink) names.push(`its state is reached through the link a merge left at ${input.stateLink}`);
  const fresh = isLink(DEFAULT_WORKER_ROOT()) ? null : realPathOrNull(DEFAULT_WORKER_ROOT());
  // An earlier release looks in ~/.local/share/r5d, and would start afresh there.
  if (fresh && within(input.stateDirectory, fresh)) names.push(`its state is in ${DEFAULT_WORKER_ROOT()}`);
  const earlier = EARLIER_DEFAULT_WORKER_ROOT();
  if (isLink(earlier) && realPathOrNull(earlier) === input.root) names.push(`${earlier} is a link to its root`);
  // An earlier release uses the root as given, and refuses a link in its path.
  if (input.rootGiven && input.rootGiven !== input.root) names.push(`its root ${input.rootGiven} leads through a link to ${input.root}`);
  // Directories an earlier release would not find, and links it refuses.
  const directory = installationDirectory(input.stateDirectory, installationId);
  if (directory !== installationId) names.push(`its installation's directories are ${directory}, not ${installationId}`);
  const links = INSTALLATION_PARENTS.flatMap((parent) => {
    try {
      return readdirSync(path.join(input.stateDirectory, parent))
        .filter((name) => name.startsWith("r5d-") && isLink(path.join(input.stateDirectory, parent, name)))
        .map((name) => `${parent}/${name}`);
    } catch {
      return [];
    }
  });
  if (links.length) names.push(`a move left links at ${links.join(", ")}`);
  if (input.configUsesNewName) names.push(`its sign-in is in ${newClientConfigPath()}`);
  return names.length ? names.join("; ") : null;
}

/** The worker's floor under its updates (`StatePathsFloor`): while
 * `workerNewNames` names something, the updater stays off releases from
 * before moves, which would not find it; and while its start follows the link
 * a merge left (`stateLink`), off releases that don't follow such links
 * (`MERGE_LINK_MARKER`), which would stop at it, exit and be started again. */
export function workerStatePathsFloor(input: { stateDirectory: string; root: string; rootGiven?: string; stateLink?: string; configUsesNewName?: boolean }): StatePathsFloor {
  return { marker: input.stateLink ? MERGE_LINK_MARKER : MOVE_MARKER, newNames: (installationId) => workerNewNames(input, installationId) };
}
