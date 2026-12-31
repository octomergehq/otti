import fs from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import path from "node:path";
import { MOVED_FOLDER_REMEDY } from "@ricsam/r5d-api/runtime-protocol";
import { WORKSPACE_LIMITS, workspacePathViolation, type FileMode, type TreeMode } from "./format";
import { blockedByScanner, deletedSoon, keptForNow } from "../host-files";
import { DirectoryEntriesError, STREAM_BYTES, type LocalObjectStore } from "./objects";
import { directoryEntriesProblem, fileRuleProblem, type RuleProblem } from "./checks";
import { POINTER_BYTES } from "./oversized";
import { foldName } from "./case-collisions";
import { isLinkText, portableLinkTarget } from "./disk-rules";
import { passing, unreadableRule, vanished } from "./looks";
import type { StatRow } from "./state";
import { TOP_FOLDERS, type MissingVerdict } from "./missing";
import { diffTrees, editTree, entryAt, isDirectoryMode, listFiles, parentOf, sameEntry, within, type FileEntry } from "./tree";

/** What the walk reports of one synchronized entry on disk; `tracked`: its
 * checkout's index tracks it (when known). */
export type DiskEntry = { path: string; kind: "file" | "link" | "dir"; mode: TreeMode; size: number; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; target?: Uint8Array; tracked?: boolean };
export type DiskFile = DiskEntry & { kind: "file" | "link" };
/** A name the walk could not take (not UTF-8, or breaking the path rules),
 * or an entry the worker's account cannot read (`unsafe_file`; `directory`:
 * what the walk could not decide for it; `held`: only for now). */
export type DiskProblem = { problem: true; code: "unsafe_path" | "unsafe_file"; path: string; hex?: string; rule: string; directory?: string; held?: true };
/** The engine's view of the disk: the synchronization scope and the walk. */
export interface DiskSource {
  decide(path: string, isDirectory: boolean): Promise<"included" | "excluded" | "tracked-only">;
  /** Everything synchronized beneath a real, included directory. */
  walk(directory: string): AsyncIterable<DiskEntry | DiskProblem>;
  /** Directories that the walk of one above them passes over: nobody knows
   * what is in them, so nothing there counts as gone. */
  skips?(directory: string): boolean;
  checkoutOf(path: string): string | null;
  /** Whether the checkout's index tracks the file or link. */
  isTracked(path: string): Promise<boolean>;
  /** Whether this worker's own Git wrote the file (a tracked file over the
   * limit it holds a record of): no opinion over the limit, also once the
   * index no longer lists it (a history step deleted it), never a stop. */
  gitProvided?(path: string): boolean;
  /** Whether the file (its blob `id`, and its content when it was read) is
   * a Git LFS pointer its checkout's Git left in the file's place: its index
   * blob, a pointer, where the attributes name the `lfs` filter. */
  keptLfsPointer?(path: string, id: string, content?: Uint8Array): Promise<boolean>;
}

/** Racy timestamps: an entry recorded within this long of its file's last
 * change is hashed again the next time it is looked at. */
const RACY_NS = 2_000_000_000n;
const STAT_CONCURRENCY = 32;

export type OursInput = {
  store: LocalObjectStore;
  workspaceRoot: string;
  /** Ours as the stat cache knows it: the disk tree the last cycle saved. */
  previous: string;
  /** What this worker last had in common with the snapshot. Where it leaves
   * a path out, ours holds what this does (`withoutLeftOut`); without it, what
   * `previous` does. */
  base?: string;
  stat: (path: string) => StatRow | null;
  source: DiskSource;
  /** Settled dirty paths, and directories to scan whole (`""`: everything). */
  paths: Iterable<string>;
  scans: Iterable<string>;
  /** Paths left out of this cycle (a checkout whose removal waits for a process). */
  excluded: (path: string) => boolean;
  keepEmpty: (directory: string) => boolean;
  /** The checkouts, all that the server lists, which of them have to have a
   * `.git`, which were `leaving` before (`OursResult`): those stay so until all
   * of their files are back, and which have to move and can't yet (`moving`). */
  checkouts?: { roots: ReadonlySet<string>; listed: ReadonlySet<string>; withGit: ReadonlySet<string>; leaving: ReadonlySet<string>; moving: ReadonlySet<string> };
  now?: () => bigint;
  /** A case-insensitive file system: a named path exists only as its
   * directory spells it (`lstat` of another case would find the file). */
  caseInsensitive?: boolean;
  /** On a disk that keeps no modes (`disk-rules.ts`), what says them. */
  modes?: UnseenModes;
  /** Says which of the files that are gone somebody deleted (`missing.ts`), given
   * what the stat cache has of them, and the new and changed files that this build
   * found (`arrived`). Of the others, ours keeps what it has. Without it, all that is
   * gone was deleted. */
  judge?: (gone: ReadonlyMap<string, StatRow | null>, arrived: readonly StatRow[]) => Promise<MissingVerdict>;
};
export type UnseenModes = {
  /** The mode of the file `entry`, given the one this worker has for its path
   * (`known`: the stat cache's, else the previous disk tree's; null: none). */
  of(entry: DiskFile, known: FileMode | null): Promise<FileMode>;
  /** Whether its checkout's index has `file` as a link to what `id` holds. */
  isIndexLink(file: string, id: string): boolean;
};
export type OursChange = { path: string; before: FileEntry | null; after: FileEntry | null };
export type OursResult = {
  root: string;
  changes: OursChange[];
  /** The stat cache's new rows (null: remove the row). */
  stats: Map<string, StatRow | null>;
  /** What the changed files are, for the large-content measure. */
  files: Map<string, { kind: "file" | "link"; size: number }>;
  problems: RuleProblem[];
  /** Paths that changed while they were read: still dirty. */
  unsettled: string[];
  /** Windows: files and directories another program keeps to itself or a virus
   * scanner blocks, which could not be read: ours has what it had there, and
   * they are read again later. `blocked`: the ones a scanner blocks. */
  held: string[];
  blocked: string[];
  /** Checkouts whose folder is gone or going, and how many of its files are:
   * somebody moves or deletes it here. That is no deletion of those files,
   * since only the server says which branches there are: ours keeps them. */
  leaving: ReadonlyMap<string, number>;
  /** Files that went with a folder above them and are to be written again
   * (`judge`). Ours still has them. */
  back: ReadonlySet<string>;
  /** Tracked files over the file limit (`WORKSPACE_LIMITS.fileBytes`): no
   * opinion, never synchronized (each worker has them from Git). */
  oversized: string[];
  /** Git LFS pointers in tracked files' places (`keptLfsPointer`): no
   * opinion, never published as the files' content. */
  lfsPointers: string[];
};

/** The problem with a link or a file in the place of a folder of checkouts, or of one
 * that every workspace has at its top. */
export const placeTaken = (path: string, isLink: boolean): RuleProblem => ({ code: "unsafe_file", path, rule: `is a ${isLink ? "link" : "file"}, where ${TOP_FOLDERS.has(path) && path !== "projects" ? "one of the workspace's own folders" : "a folder with project files"} belongs. ${MOVED_FOLDER_REMEDY}` });

const sameStat = (row: StatRow, entry: DiskEntry) =>
  row.size === entry.size && row.mtime === String(entry.mtimeNs) && row.ctime === String(entry.ctimeNs) && row.ino === String(entry.ino) && row.mode === entry.mode;
const wallNs = () => BigInt(Date.now()) * 1_000_000n;
const byPath = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** The directories of the list that no other one of it contains, in path
 * order. Linear in the list (each path's ancestors are looked up), as the
 * subtrees a watcher leaves unwatched can be many. */
function outermost(directories: Iterable<string>): string[] {
  const sorted = [...new Set(directories)].sort(byPath);
  if (sorted[0] === "") return [""];
  const kept = new Set<string>();
  for (const directory of sorted) {
    let contained = false;
    for (let ancestor = parentOf(directory); ancestor && !contained; ancestor = parentOf(ancestor)) contained = kept.has(ancestor);
    if (!contained) kept.add(directory);
  }
  return [...kept];
}

/** On Windows also what a file answers that is being deleted (`deletedSoon`). */
const REFUSALS = new Set(["EACCES", "EPERM"]);
/** Ends the look at a path that is reported already (`look`). */
class Unseen extends Error {}

/**
 * The disk tree `root` without what this worker took in before and leaves out
 * now: there it holds what the base does. A stop keeps changes that are not
 * published, for hours maybe, and meanwhile a private file is left out on
 * purpose. This worker has no opinion on it any more, so nothing of it is
 * published, also not that it changed or was deleted: what the snapshot has
 * there stays, and the file stays on the disk. Once the path is synchronized
 * again, the scan that follows takes it in like a new one.
 */
async function withoutLeftOut(input: OursInput, root: string): Promise<{ root: string; left: string[] }> {
  const { store, base, keepEmpty } = input;
  const left: Array<[string, FileEntry | null]> = [];
  const deleted: Array<[string, FileEntry | null]> = [];
  if (base !== undefined)
    await diffTrees(store, base, root, async (file, before, after) => {
      if (!input.excluded(file) && (await input.source.decide(file, false)) === "excluded") (after ? left : deleted).push([file, before]);
    });
  let ours = await editTree(store, root, left, keepEmpty);
  // A file deleted before it was left out is back in ours, unless something
  // that is synchronized took its place: a directory, or a file where its
  // directory was.
  const isFree = async (file: string) => {
    for (let at = file; at; at = parentOf(at)) {
      const there = await entryAt(store, ours, at);
      if (there) return at !== file && isDirectoryMode(there.mode);
    }
    return true;
  };
  const back: typeof deleted = [];
  for (const change of deleted) if (await isFree(change[0])) back.push(change);
  ours = await editTree(store, ours, back, keepEmpty);
  return { root: ours, left: [...left, ...back].map(([file]) => file) };
}

/**
 * Builds ours: the previous disk tree with the settled dirty paths read from
 * disk again. A file whose stat data equals its verified cache entry keeps
 * its blob; any other file or link is hashed into the local store. A
 * directory scanned whole loses every entry the walk no longer yields
 * (deleted, or now excluded). What can't be looked at is not gone: ours keeps
 * what it has there. Nothing on disk is changed.
 */
export async function buildOurs(input: OursInput): Promise<OursResult> {
  const { store, source, previous } = input;
  const now = input.now ?? wallNs;
  const changes = new Map<string, FileEntry | null>();
  const stats = new Map<string, StatRow | null>();
  const files = new Map<string, { kind: "file" | "link"; size: number }>();
  const problems: RuleProblem[] = [];
  const unsettled = new Set<string>();
  const held = new Set<string>(), blocked = new Set<string>();
  const oversized = new Set<string>();
  const lfsPointers = new Set<string>();
  const real = new Map<string, Promise<boolean>>();
  const isDeleted = deletedSoon();
  /** Directories scanned whole in this build: paths beneath them are done. */
  const scanned: string[] = [];
  const checkout = (file: string) => {
    const root = source.checkoutOf(file);
    return root ? { checkout: root } : {};
  };
  /** Paths the worker can't look at, or into. */
  const unseen = new Set<string>();
  const isUnseen = (file: string) => {
    if (!unseen.size) return false;
    let at = file;
    while (at && !unseen.has(at)) at = parentOf(at);
    return unseen.has(at);
  };
  /** What a look at `file` found: null when nothing is there. One that can't
   * be looked at is a problem, as for the walk, and one that is kept from
   * everybody for now (Windows) is looked at again later. Where only the
   * process lacked something for a moment (`passing`), the cycle ends, and the
   * next one looks again. */
  const look = async <T>(file: string, found: Promise<T>): Promise<T | null> => {
    try {
      return await found;
    } catch (error) {
      if (vanished(error)) return null;
      if (passing(error)) throw error;
      const code = (error as NodeJS.ErrnoException).code ?? "unknown", kept = keptForNow(error);
      if (REFUSALS.has(code) && (await isDeleted(path.join(input.workspaceRoot, file)))) return null;
      unseen.add(file);
      if (kept) held.add(file);
      else problems.push({ code: "unsafe_file", path: file, rule: unreadableRule("read", code), ...checkout(file) });
      throw new Unseen();
    }
  };
  const unlessUnseen = <T>(looking: Promise<T>): Promise<T | null> => looking.catch((error: unknown) => {
    if (error instanceof Unseen) return null;
    throw error;
  });

  const { checkouts } = input;
  /** Whether `folder` is or holds checkouts, or is one of the workspace's own at
   * its top, and `stat`, a link or a file, is in its place now: whoever moves such
   * a folder to another drive leaves a link there. A problem, since the folder
   * can't come back while that is there; what was in it is not deleted. */
  const displaced = async (folder: string, stat: Pick<Stats, "isSymbolicLink">): Promise<boolean> => {
    const roots = [...(checkouts?.roots ?? [])].filter((root) => within(root, folder)), isTop = TOP_FOLDERS.has(folder);
    if (!roots.length && !isTop) return false;
    const before = await entryAt(store, previous, folder);
    if (!before || !isDirectoryMode(before.mode)) return false;
    unseen.add(folder);
    // One that has to move elsewhere, or to go, waits for that by itself, and
    // says so: also one whose turn after the start hasn't come yet.
    if (isTop || roots.some((root) => checkouts!.listed.has(root) && !checkouts!.moving.has(root))) problems.push({ ...placeTaken(folder, stat.isSymbolicLink()), ...checkout(folder) });
    return true;
  };
  const isThere = async (name: string) => (await spelled(name)) && !!(await look(name, fs.lstat(path.join(input.workspaceRoot, name))));
  const leaving = new Map<string, number>(), leaves = new Map<string, Promise<boolean | null>>();
  /** Whether `file`, which is gone, went with its whole checkout
   * (`OursResult.leaving`): nothing is at the checkout's place, or its `.git`
   * is missing. Windows takes a folder to another drive file by file, `.git`
   * among the first. Not one that something else replaced (a link of this
   * computer, a socket). */
  const wentWithCheckout = async (file: string): Promise<boolean> => {
    const root = source.checkoutOf(file);
    if (!root || !checkouts?.roots.has(root)) return false;
    let answer = leaves.get(root);
    if (!answer) {
      answer = unlessUnseen((async () => {
        // A file that somebody made in the folder's place is no part of it.
        const before = await entryAt(store, previous, root);
        if (!before || !isDirectoryMode(before.mode)) return false;
        return checkouts.leaving.has(root) || !(await isThere(root)) || (checkouts.withGit.has(root) && !(await isThere(`${root}/.git`)));
      })());
      leaves.set(root, answer);
    }
    // Null: it can't be looked at, so nobody knows.
    const isLeaving = await answer;
    if (!isLeaving) return isLeaving === null;
    if (await unlessUnseen(isThere(file))) return false;
    leaving.set(root, (leaving.get(root) ?? 0) + 1);
    return true;
  };

  const isRealDirectory = async (directory: string) => {
    const stat = await look(directory, fs.lstat(path.join(input.workspaceRoot, directory))), isReal = !!stat?.isDirectory();
    if (stat && !isReal && (await displaced(directory, stat))) throw new Unseen();
    return isReal;
  };
  /** Whether `directory` and each of its ancestors is a real directory. */
  const realDirectory = async (directory: string) => {
    let current = "";
    for (const part of directory ? directory.split("/") : []) {
      current = current ? `${current}/${part}` : part;
      // One look for all that ask at the same time (`isNothing`): `deletedSoon` waits for a few looks only.
      let known = real.get(current);
      if (!known) real.set(current, (known = isRealDirectory(current)));
      if (!(await known)) return false;
    }
    return true;
  };
  /** Whether the disk spells each name of `file` as `file` does (on a
   * case-insensitive file system, else always): another spelling of an
   * existing name, also of one of its directories, is no such path (`lstat`
   * would find the other spelling's entry). Listings read once per build. */
  const listings = new Map<string, Promise<Set<string> | null>>();
  const listing = (directory: string) => {
    let names = listings.get(directory);
    if (!names) listings.set(directory, (names = look(directory, fs.readdir(path.join(input.workspaceRoot, directory))).then((found) => found && new Set(found))));
    return names;
  };
  const spelled = async (file: string) => {
    if (!input.caseInsensitive || !file) return true;
    let directory = "";
    for (const name of file.split("/")) {
      if (!(await listing(directory))?.has(name)) return false;
      directory = directory ? `${directory}/${name}` : name;
    }
    return true;
  };
  /** The path the disk holds under another spelling of `file` (each name as
   * its directory spells it), or null: a case-only rename here, or an event
   * that names the path as it was written rather than as the disk spells it. */
  const diskSpelling = async (file: string): Promise<string | null> => {
    let directory = "";
    for (const name of file.split("/")) {
      const names = await listing(directory);
      if (!names) return null;
      const folded = foldName(name);
      const found = names.has(name) ? name : [...names].find((other) => foldName(other) === folded);
      if (!found) return null;
      directory = directory ? `${directory}/${found}` : found;
    }
    return directory === file ? null : directory;
  };
  /** The paths ours holds under other spellings of `file`'s names (on a
   * case-insensitive file system), of the file or of one of its
   * directories: a case-only rename here that an event named only by its
   * new spelling (macOS names a renamed path as the disk spells it now).
   * The disk holds one spelling only, so they are read again: gone, or the
   * disk's spelling. Trees read once per build. */
  type Spellings = Map<string, Array<{ name: string; tree: string | null }>>;
  const byFold = new Map<string, Promise<Spellings>>();
  const spellingsOf = (tree: string): Promise<Spellings> => {
    let known = byFold.get(tree);
    if (!known) {
      known = store.tree(tree).then((entries) => {
        const map: Spellings = new Map();
        for (const entry of entries) map.set(foldName(entry.name), [...(map.get(foldName(entry.name)) ?? []), { name: entry.name, tree: isDirectoryMode(entry.mode) ? entry.id : null }]);
        return map;
      });
      byFold.set(tree, known);
    }
    return known;
  };
  const otherSpellings = async (file: string): Promise<string[]> => {
    if (!input.caseInsensitive || !file) return [];
    const found: string[] = [];
    let tree: string | null = previous;
    let directory = "";
    for (const name of file.split("/")) {
      if (!tree) break;
      const names: Spellings = await spellingsOf(tree);
      let next: string | null = null;
      for (const entry of names.get(foldName(name)) ?? []) {
        if (entry.name === name) next = entry.tree;
        else found.push(directory ? `${directory}/${entry.name}` : entry.name);
      }
      tree = next;
      directory = directory ? `${directory}/${name}` : name;
    }
    return found;
  };
  /** Reads those other spellings of `file` again (`otherSpellings`). */
  const respell = async (file: string) => {
    for (const other of await otherSpellings(file)) {
      if (scanned.some((directory) => within(other, directory))) continue;
      const entry = await single(other, false, false);
      if (entry) await consider(entry);
    }
  };
  /** Paths this worker does not synchronize (its ignore rules, its
   * `info/exclude`, an index not read yet, its case folding): no opinion. A
   * scope that differs between workers never deletes anything, so ours keeps
   * what it held there, and a path that comes into scope later is merged
   * then. */
  const outOfScope = async (file: string, isDirectory: boolean) => (await source.decide(file, isDirectory)) === "excluded";
  /** Whether that is so whatever is there. Then nobody looks: it may be a
   * folder the account may not enter, or a mount that does not answer. */
  const leftOut = async (file: string) => (await outOfScope(file, false)) && (await outOfScope(file, true));
  /** What is gone from the disk, until all is read: then somebody says whether it
   * was deleted (`judge`). And the files that are new or changed. */
  const gone = new Set<string>(), arrived: StatRow[] = [];
  const vanish = (file: string) => {
    gone.add(file);
    changes.delete(file);
    stats.delete(file);
  };
  /** Whether something else is in the place of a file that is gone, or of a folder
   * above it: then somebody meant just that. */
  const taken = new Map<string, Promise<boolean>>();
  const isReplaced = async (file: string) => !!(await look(file, fs.lstat(path.join(input.workspaceRoot, file)))) || isTaken(parentOf(file));
  const isTaken = (directory: string): Promise<boolean> => {
    let answer = taken.get(directory);
    if (!answer) taken.set(directory, (answer = !directory ? Promise.resolve(false) : look(directory, fs.lstat(path.join(input.workspaceRoot, directory))).then((stat) => (stat ? !stat.isDirectory() : isTaken(parentOf(directory))))));
    return answer;
  };
  /** Removes `file` from ours, and every file beneath it if it was a
   * directory, where this worker synchronizes it. */
  const remove = async (file: string) => {
    const before = await entryAt(store, previous, file);
    if (before && isDirectoryMode(before.mode)) {
      if (await outOfScope(file, true)) return;
      for await (const inner of listFiles(store, before.id, file))
        if (!input.excluded(inner.path) && !(await outOfScope(inner.path, false)) && !(await wentWithCheckout(inner.path))) vanish(inner.path);
      return;
    }
    if (before && ((await outOfScope(file, false)) || (await wentWithCheckout(file)))) return;
    if (before) vanish(file);
    else stats.set(file, null);
  };
  /** `entry` with the mode of its file, where the disk keeps none. */
  const withMode = async (entry: DiskFile): Promise<DiskFile> => {
    if (!input.modes || entry.kind !== "file") return entry;
    let known = input.stat(entry.path)?.mode ?? null;
    if (!known) {
      const before = await entryAt(store, previous, entry.path);
      if (before && !isDirectoryMode(before.mode)) known = before.mode as FileMode;
    }
    return { ...entry, mode: await input.modes.of(entry, known) };
  };
  /** Whether `file` lies in a checkout under another spelling of its folder
   * (`Main` for `main`), as somebody renamed it a moment ago: the folder gets
   * its name back (`respell` in `engine.ts`), and until then nothing is read.
   * Not where the server has a checkout of that name, too. */
  const isMisspelled = (file: string) => {
    const root = input.caseInsensitive ? source.checkoutOf(file) : null;
    if (!root || within(file, root)) return false;
    for (let at = file; at; at = parentOf(at)) if (checkouts?.listed.has(at)) return false;
    return true;
  };
  const consider = async (found: DiskEntry) => {
    if (found.kind === "dir" || isMisspelled(found.path)) return;
    gone.delete(found.path);
    const before = await entryAt(store, previous, found.path);
    if (before && isDirectoryMode(before.mode) && (await displaced(found.path, { isSymbolicLink: () => found.kind === "link" }))) return;
    const entry = await withMode({ ...found, kind: found.kind });
    // A tracked file over the file limit is never synchronized: no opinion
    // (ours keeps what it held, the snapshot its last version), and no stop.
    // So is one this worker's Git wrote that the index no longer lists.
    if (entry.kind === "file" && entry.size > WORKSPACE_LIMITS.fileBytes && ((entry.tracked ?? (await source.isTracked(entry.path))) || source.gitProvided?.(entry.path))) {
      oversized.add(entry.path);
      return;
    }
    const cached = input.stat(entry.path);
    let id: string;
    let mode = entry.mode as FileMode;
    let row: StatRow | null = null;
    let content: Uint8Array | undefined;
    if (cached && cached.verified && sameStat(cached, entry)) id = cached.id;
    else {
      const read = await readEntry(input.workspaceRoot, entry, store, isDeleted);
      if (read === "changed") return void unsettled.add(entry.path);
      if (read === "held" || read === "blocked") {
        if (read === "blocked") blocked.add(entry.path);
        return void held.add(entry.path);
      }
      if (read === "gone" || read === "local") return remove(entry.path);
      if ("unreadable" in read) return void problems.push({ code: "unsafe_file", path: entry.path, rule: unreadableRule("read", read.unreadable), ...checkout(entry.path) });
      const problem = fileRuleProblem({ path: entry.path, kind: entry.kind, size: read.size, target: entry.kind === "link" ? read.data : undefined }, source.checkoutOf(entry.path));
      if (problem) return void problems.push(problem);
      // A file that stood for a link and holds something else now is a file.
      if (mode === "120000" && entry.kind === "file" && !(read.data && isLinkText(read.data))) mode = "100644";
      id = read.id ?? (await store.putBlob(read.data!));
      // And one that holds what its link did before is that link again.
      if (mode === "100644" && entry.kind === "file" && input.modes?.isIndexLink(entry.path, id)) mode = "120000";
      content = read.data;
      const changed = entry.mtimeNs > entry.ctimeNs ? entry.mtimeNs : entry.ctimeNs;
      row = {
        path: entry.path, size: entry.size, mtime: String(entry.mtimeNs), ctime: String(entry.ctimeNs), ino: String(entry.ino),
        mode, id, verified: now() - changed >= RACY_NS,
      };
    }
    // A Git LFS pointer that this worker's Git checked out in a tracked
    // file's place (no git-lfs here): no opinion, like a tracked file over
    // the limit. The snapshot keeps the real content, never the pointer.
    if (entry.kind === "file" && entry.size >= POINTER_BYTES.min && entry.size <= POINTER_BYTES.max && source.keptLfsPointer && (await source.keptLfsPointer(entry.path, id, content))) {
      lfsPointers.add(entry.path);
      return;
    }
    if (row) stats.set(entry.path, row);
    const after: FileEntry = { mode, id };
    // A directory replaced by a file: the directory's files leave the cache.
    if (before && isDirectoryMode(before.mode)) for await (const inner of listFiles(store, before.id, entry.path)) stats.set(inner.path, null);
    if (!sameEntry(before, after)) {
      changes.set(entry.path, after);
      files.set(entry.path, { kind: entry.kind, size: entry.size });
      if (row) arrived.push(row);
    }
  };
  /** Whether nothing is at `file`, and ours has nothing there: then `single` has
   * nothing to do. A program that writes each file under another name first
   * (`sed -i`) leaves thousands of such paths, so they are looked at together. */
  const isNothing = async (file: string): Promise<boolean> => {
    if (input.excluded(file) || isUnseen(file) || isMisspelled(file) || workspacePathViolation(file)) return false;
    if ((await entryAt(store, previous, file)) || (await otherSpellings(file)).length || (await leftOut(file))) return false;
    return !(await realDirectory(parentOf(file))) || fs.lstat(path.join(input.workspaceRoot, file)).then(() => false, vanished);
  };
  /** One file, link or directory named on its own (a dirty path): a file or
   * link to consider, or done here (a directory scanned, a path removed). */
  const single = async (file: string, followed = false, siblings = true): Promise<DiskEntry | null> => {
    if (input.excluded(file) || isUnseen(file) || isMisspelled(file)) return null;
    // A name the path rules refuse is the walk's to report, with its bytes:
    // its directory is scanned.
    if (workspacePathViolation(file)) {
      let parent = file;
      do parent = parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) : "";
      while (parent && workspacePathViolation(parent));
      if (!scanned.some((directory) => within(parent, directory))) {
        await scan(parent);
        scanned.push(parent);
      }
      return null;
    }
    if (siblings) await respell(file);
    if (await leftOut(file)) return null;
    const asSpelled = await spelled(file);
    const stat = (await realDirectory(file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "")) && asSpelled
      ? await look(file, fs.lstat(path.join(input.workspaceRoot, file), { bigint: true }))
      : null;
    const kind = !stat ? null : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : null;
    // Gone, or no longer a type that synchronizes: a deletion where this
    // worker synchronizes the path (`remove` decides). Spelled otherwise on
    // disk (a case-insensitive file system): the disk's spelling is read.
    if (!kind) {
      await remove(file);
      const actual = !asSpelled && !followed ? await diskSpelling(file) : null;
      return actual ? single(actual, true, false) : null;
    }
    // Out of this worker's scope: no opinion, ours keeps what it held.
    if (await outOfScope(file, kind === "dir")) return null;
    if (kind === "dir") {
      await scan(file, false, false);
      return null;
    }
    return {
      path: file, kind, size: Number(stat!.size), mtimeNs: stat!.mtimeNs, ctimeNs: stat!.ctimeNs, ino: stat!.ino,
      mode: kind === "link" ? "120000" : (Number(stat!.mode) & 0o100) !== 0 ? "100755" : "100644",
    };
  };
  /** A directory whole: every synchronized entry beneath it, then what is
   * gone (never what this worker only does not synchronize). */
  const scan = async (directory: string, followed = false, siblings = true): Promise<void> => {
    if (isUnseen(directory)) return;
    if (siblings && directory) await respell(directory);
    if (directory && (await leftOut(directory))) return;
    // A directory the disk spells otherwise (case-insensitive): what ours
    // holds under this spelling is gone, the disk's spelling is scanned.
    if (directory && !(await spelled(directory))) {
      await remove(directory);
      const actual = followed ? null : await diskSpelling(directory);
      if (actual && !input.excluded(actual)) await scan(actual, true, false);
      return;
    }
    if (directory) {
      if (await realDirectory(directory)) {
        if (await outOfScope(directory, true)) return;
      } else {
        // A file or link where the directory was is a single entry.
        const stat = await look(directory, fs.lstat(path.join(input.workspaceRoot, directory)));
        if (stat && !stat.isDirectory() && (await realDirectory(directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : ""))) {
          if (await displaced(directory, stat)) return;
          // Where ours has that entry already, it stays.
          const before = await entryAt(store, previous, directory);
          if (before && isDirectoryMode(before.mode)) await remove(directory);
          const entry = await single(directory);
          if (entry) await consider(entry);
          return;
        }
        return remove(directory);
      }
    }
    const seen = new Set<string>();
    let batch: DiskEntry[] = [];
    const flush = async () => {
      await Promise.all(batch.map(consider));
      batch = [];
    };
    for await (const item of source.walk(directory)) {
      if ("problem" in item) {
        if (item.code === "unsafe_file") unseen.add(item.directory ?? item.path);
        if (item.held) held.add(item.path);
        else problems.push({ code: item.code, path: item.path, ...(item.hex ? { hex: item.hex } : {}), rule: item.rule, ...checkout(item.path) });
        continue;
      }
      if (item.kind === "dir" || input.excluded(item.path)) continue;
      seen.add(item.path);
      batch.push(item);
      if (batch.length >= STAT_CONCURRENCY) await flush();
    }
    await flush();
    const subtree = await entryAt(store, previous, directory);
    if (!subtree) return;
    if (!isDirectoryMode(subtree.mode)) {
      // Ours held a file where a directory is now.
      changes.set(directory, null);
      stats.set(directory, null);
      return;
    }
    // What the walk did not yield is gone, unless it could not look there, or
    // this worker does not synchronize it (then ours keeps it: no opinion), or
    // it is a tracked file over the file limit (no opinion either).
    for await (const file of listFiles(store, subtree.id, directory, source.skips))
      if (!seen.has(file.path) && !isUnseen(file.path) && !oversized.has(file.path) && !input.excluded(file.path) && !unsettled.has(file.path) && !(await outOfScope(file.path, false)) && !(await wentWithCheckout(file.path))) vanish(file.path);
  };

  const scans = outermost(input.scans);
  for (const directory of scans) await unlessUnseen(scan(directory));
  // In path order, so a directory comes before the paths beneath it, which
  // its scan already took.
  scanned.push(...scans);
  const paths = [...new Set(input.paths)].filter((file) => file && !scans.some((directory) => within(file, directory))).sort(byPath), named: string[] = [];
  for (let from = 0; from < paths.length; from += STAT_CONCURRENCY) {
    const some = paths.slice(from, from + STAT_CONCURRENCY), nothing = await Promise.all(some.map((file) => unlessUnseen(isNothing(file))));
    for (const [index, file] of some.entries()) if (nothing[index]) stats.set(file, null); else named.push(file);
  }
  let batch: DiskEntry[] = [];
  for (const file of named) {
    if (scanned.some((directory) => within(file, directory))) continue;
    const entry = await unlessUnseen(single(file));
    if (!entry) {
      if (await fs.lstat(path.join(input.workspaceRoot, file)).then((stat) => stat.isDirectory(), () => false)) scanned.push(file);
      continue;
    }
    batch.push(entry);
    if (batch.length >= STAT_CONCURRENCY) {
      await Promise.all(batch.map(consider));
      batch = [];
    }
  }
  await Promise.all(batch.map(consider));

  let deleted: Iterable<string> = gone, back: ReadonlySet<string> = new Set();
  if (input.judge) {
    const missing = new Map<string, StatRow | null>(), replaced: string[] = [];
    for (const file of gone) if (await unlessUnseen(isReplaced(file))) replaced.push(file);
    else missing.set(file, input.stat(file));
    const verdict = await input.judge(missing, arrived);
    deleted = [...replaced, ...verdict.deleted];
    back = verdict.back;
  }
  for (const file of deleted) {
    changes.set(file, null);
    stats.set(file, null);
  }
  let ordered = [...changes].sort(([left], [right]) => byPath(left, right));
  // A directory past the directory limit can never be committed, and no
  // tree of it can be read back (`TreeDecoder`): its changes stay out (ours
  // keeps what it held there, and the stat cache too, so its files are read
  // again once it is back under the limit), and it is a problem that stops
  // the worker, named as storage names it.
  let root: string;
  for (;;) {
    try {
      root = await editTree(store, previous, ordered, input.keepEmpty);
      break;
    } catch (error) {
      if (!(error instanceof DirectoryEntriesError)) throw error;
      const directory = error.directory;
      problems.push(directoryEntriesProblem(directory, error.entries, error.limit, source.checkoutOf(directory)));
      ordered = ordered.filter(([file]) => !within(file, directory));
      for (const file of [...stats.keys()]) if (within(file, directory)) stats.delete(file);
      for (const file of [...files.keys()]) if (within(file, directory)) files.delete(file);
    }
  }
  // Last, because the scans have read the ignore rules and the indexes again.
  const ours = await withoutLeftOut(input, root);
  for (const file of ours.left) stats.set(file, null);
  const before = new Map<string, FileEntry | null>();
  for (const [file] of ordered) {
    const entry = await entryAt(store, previous, file);
    before.set(file, entry && !isDirectoryMode(entry.mode) ? (entry as FileEntry) : null);
  }
  // A path looked at twice (named, then inside a directory scanned for a
  // refused name) is one problem.
  const seenProblems = new Set<string>();
  const unique = problems.filter((problem) => {
    // What is in a folder that somebody moves away is nobody's problem here.
    if ([...leaving.keys()].some((root) => within(problem.path, root))) return false;
    const key = `${problem.code}\0${problem.hex ?? problem.path}`;
    if (seenProblems.has(key)) return false;
    seenProblems.add(key);
    return true;
  });
  return {
    root: ours.root,
    changes: ordered.map(([file, after]) => ({ path: file, before: before.get(file) ?? null, after })).filter((change) => !sameEntry(change.before, change.after)),
    stats, files, problems: unique, unsettled: [...unsettled].sort(byPath), held: [...held].sort(byPath), blocked: [...blocked].sort(byPath), leaving, back, oversized: [...oversized].sort(byPath), lfsPointers: [...lfsPointers].sort(byPath),
  };
}

/** A file's or link's content, read so that a concurrent change is noticed:
 * the stat data before and after the read must equal the walk's. A file of
 * `STREAM_BYTES` or more is stored as it is read (its id answered, its
 * content never whole in memory). `local`: a link to a place on this computer,
 * which is not synchronized (`portableLinkTarget`). `held`: another program
 * keeps the file to itself, or a virus scanner blocks it (Windows). */
async function readEntry(root: string, entry: DiskEntry, store: LocalObjectStore, isDeleted: (file: string) => Promise<boolean>): Promise<{ data?: Buffer; id?: string; size: number } | "changed" | "gone" | "local" | "held" | "blocked" | { unreadable: string }> {
  const absolute = path.join(root, entry.path);
  try {
    if (entry.kind === "link") {
      const target = await fs.readlink(absolute, { encoding: "buffer" });
      const after = await fs.lstat(absolute, { bigint: true });
      if (!after.isSymbolicLink() || after.mtimeNs !== entry.mtimeNs || after.ino !== entry.ino) return "changed";
      const data = portableLinkTarget(target);
      return data ? { data, size: data.length } : "local";
    }
    // Too large to carry: the file rule refuses it by its size.
    if (entry.size > WORKSPACE_LIMITS.fileBytes) return { data: Buffer.alloc(0), size: entry.size };
    const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.ino !== entry.ino || before.size !== BigInt(entry.size) || before.mtimeNs !== entry.mtimeNs) return "changed";
      const unchanged = async () => {
        const after = await handle.stat({ bigint: true });
        return after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs;
      };
      if (entry.size >= STREAM_BYTES) {
        const id = await store.putBlobHandle(handle, entry.size, unchanged);
        return id ? { id, size: entry.size } : "changed";
      }
      const data = await handle.readFile();
      if (BigInt(data.length) !== before.size || !(await unchanged())) return "changed";
      return { data, size: data.length };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "gone";
    if (blockedByScanner(error)) return "blocked";
    if (keptForNow(error)) return "held";
    if (REFUSALS.has(code ?? "") && (await isDeleted(absolute))) return "gone";
    if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO") return "changed";
    if (!code || passing(error)) throw error;
    return { unreadable: code };
  }
}
