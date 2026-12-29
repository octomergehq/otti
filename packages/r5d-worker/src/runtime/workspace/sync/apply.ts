import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { objectHasher } from "../workspace-objects";
import { isFree, placeFolders, type FolderFile } from "./folders";
import { EMPTY_TREE_ID, objectId, type FileMode } from "./format";
import { STREAM_BYTES, type LocalObjectStore } from "./objects";
import { STILL_TO_WRITE, type StatRow } from "./state";
import { isDirectoryMode, joinPath, parentOf, sameEntry, type FileEntry } from "./tree";

const RACY_NS = 2_000_000_000n;
const wallNs = () => BigInt(Date.now()) * 1_000_000n;
const byPath = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export type ApplyInput = {
  store: LocalObjectStore;
  workspaceRoot: string;
  /** What the disk holds (as the stat cache knows it) and what it should hold. */
  ours: string;
  result: string;
  /** The stat cache, with this cycle's own updates. */
  stat: (path: string) => StatRow | null;
  /** Directories that must exist even when empty: the checkout roots the result holds. */
  directories: readonly string[];
  /** Directories never removed when they become empty (checkout roots, the root). */
  keep: (directory: string) => boolean;
  /** Paths this worker does not synchronize (its own scope: ignore rules,
   * `info/exclude`, an index not read yet, masked directories): never
   * written, never deleted. A directory that answers true is passed over
   * whole. `absent`: the disk holds nothing there (its directory is missing). */
  excluded?: (path: string, isDirectory: boolean, absent: boolean) => Promise<boolean>;
  /** Paths changed although `excluded` says this worker does not
   * synchronize them (a gitfile another worker's snapshot gave it, which is
   * deleted); a directory above one is entered for it alone. */
  force?: ReadonlySet<string>;
  /** Called once, right before the first change to the disk (files and folders
   * made aside included), with the paths left alone as `excluded` and the
   * folders the disk does not hold. Not at all when there is nothing to
   * change. */
  begin?: (excluded: readonly string[], folders: readonly string[]) => Promise<void>;
  /** A private directory on the workspace's file system for temporary
   * files, and for folders made whole, renamed into place from there.
   * Elsewhere (another file system) a temporary file goes beside its target,
   * named `APPLY_TEMPORARY`, and every file is written on its own. */
  staging?: string;
  /** Takes folders made whole and the stat rows of their files before any of
   * them is moved into place, and makes both durable: whatever a power failure
   * leaves of them is then known to be the worker's own. `stats` leaves those
   * rows out. Without it (or `staging`), every file is written on its own. */
  record?: (folders: Iterable<{ path: string; rows: StatRow[] }>) => Promise<void>;
  /** A first copy: `record` takes a row for each other new file too
   * (`STILL_TO_WRITE`, as folder `""`), before it is written; `stats` replaces
   * it. */
  firstCopy?: boolean;
  /** Called right before a folder made whole is moved into its place, and
   * right after (`placed`): the watcher reports it, and none of its files.
   * `rules`: those of them that decide what is synchronized (`.gitignore`,
   * `.gitattributes`). */
  onFolder?: (folder: { path: string; files: number; rules: string[] }, placed: boolean) => void;
  /** Whether the worker is stopping: folders under way are then given up,
   * and the files left of a first copy. */
  halted?: () => boolean;
  log?: (line: string) => void;
  /** Called before each change to the disk (a file or link placed or
   * removed, a directory made or removed), with its path: the watcher's
   * events for it are the engine's own. */
  onWrite?: (path: string) => void;
  /** Called after each change, with what the path holds now: the stat row
   * of what was placed, `absent`, or `directory`. */
  onWritten?: (path: string, holds: StatRow | "absent" | "directory") => void;
  now?: () => bigint;
};
/** Why a path was left as it is: the disk no longer holds ours there
 * (`changed`: it is dirty, and the next cycle merges it), an ancestor is not
 * a real directory or the name is taken (`blocked`), or this worker does not
 * synchronize it (`excluded`, a whole directory when it is one). */
export type ApplySkip = { path: string; reason: "changed" | "blocked" | "excluded" };
export type ApplyResult = {
  /** The stat cache's new rows for what was written (null: removed). */
  stats: Map<string, StatRow | null>;
  skipped: ApplySkip[];
  written: number;
  removed: number;
  /** Paths written or removed, and directories made or removed: for the
   * watcher's echo of the engine's own writes, and for making them durable. */
  touched: Array<{ path: string; stat: StatRow | null; directory?: "made" | "removed" }>;
  /** Folders made whole and moved into place: none of their files is in
   * `touched`. */
  folders: string[];
};

/**
 * The cycle's apply step: writes the result where it differs from ours. Each
 * path is written only while the disk still holds ours there (its stat data
 * equals the stat cache's; a racily recorded entry is hashed again), only
 * through real directories (never through a symbolic link), and never where
 * this worker does not synchronize. A write is a temporary file renamed over
 * the path, so a hard-linked file is replaced without changing its other
 * links; a link is made the same way. Removed paths are deleted and
 * directories left empty are removed, except those `keep` names.
 *
 * Folders the disk does not hold at all are made whole in the staging
 * directory and renamed into place (`folders.ts`).
 */
export async function applyResult(input: ApplyInput): Promise<ApplyResult> {
  const now = input.now ?? wallNs;
  const deletions: Array<{ path: string; from: FileEntry }> = [];
  const writes: Array<{ path: string; from: FileEntry | null; to: FileEntry }> = [];
  const skipped: ApplySkip[] = [];
  /** The folders the disk does not hold, each with what goes into it: a
   * checkout, or a folder that holds none. */
  const folders = new Map<string, FolderFile[]>();
  const roots = new Set(input.directories), holders = new Set<string>();
  for (const root of roots) for (let above = parentOf(root); above && !holders.has(above); above = parentOf(above)) holders.add(above);
  const excluded = input.excluded ?? (async () => false);
  const force = input.force ?? new Set<string>();
  const forcedBeneath = (directory: string) => {
    for (const file of force) if (file.startsWith(`${directory}/`)) return true;
    return false;
  };
  const absolute = (file: string) => path.join(input.workspaceRoot, file);
  // The changes, a directory this worker does not synchronize passed over
  // whole (or entered only for the forced paths beneath it). `absent`: the
  // disk does not hold `directory`; `folder`: the one of `folders` it is in.
  const walk = async (left: string | null, right: string | null, directory: string, forcedOnly = false, absent = false, folder: FolderFile[] | null = null): Promise<void> => {
    if (left === right) return;
    const a = new Map((left ? await input.store.tree(left) : []).map((entry) => [entry.name, entry]));
    const b = new Map((right ? await input.store.tree(right) : []).map((entry) => [entry.name, entry]));
    for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      const l = a.get(name) ?? null, r = b.get(name) ?? null;
      if (sameEntry(l, r)) continue;
      const file = joinPath(directory, name);
      const lTree = l && isDirectoryMode(l.mode) ? l.id : null, rTree = r && isDirectoryMode(r.mode) ? r.id : null;
      const lLeaf = l && !isDirectoryMode(l.mode) ? ({ mode: l.mode, id: l.id } as FileEntry) : null;
      const rLeaf = r && !isDirectoryMode(r.mode) ? ({ mode: r.mode, id: r.id } as FileEntry) : null;
      if (!force.has(file) && (forcedOnly || (await excluded(file, !!(lTree || rTree), absent)))) {
        if ((lTree || rTree) && forcedBeneath(file)) await walk(lTree, rTree, file, true, absent, folder);
        else skipped.push({ path: file, reason: "excluded" });
        continue;
      }
      if (rLeaf && folder && !lLeaf) folder.push({ path: file, to: rLeaf });
      else if (rLeaf) writes.push({ path: file, from: lLeaf, to: rLeaf });
      else if (lLeaf) deletions.push({ path: file, from: lLeaf });
      if (!lTree && !rTree) continue;
      // An empty checkout is an empty tree in ours.
      const gone = absent || ((!l || lTree === EMPTY_TREE_ID) && (await isFree(absolute(file), roots.has(file))));
      let into = folder;
      if (gone && !into && (roots.has(file) || !holders.has(file))) folders.set(file, (into = []));
      await walk(lTree, rTree, file, forcedOnly, gone, into);
    }
  };
  await walk(input.ours, input.result, "");
  if (deletions.length || writes.length || [...folders.values()].some((files) => files.length)) await input.begin?.(skipped.map((skip) => skip.path), [...folders.keys()]);
  const stats = new Map<string, StatRow | null>();
  const touched: ApplyResult["touched"] = [];
  /** Whether `directory` and its ancestors are real directories; with
   * `create`, missing ones are made (through real directories only). */
  const directory = async (directory: string, create: boolean): Promise<boolean> => {
    let current = "";
    for (const part of directory ? directory.split("/") : []) {
      current = current ? `${current}/${part}` : part;
      const stat = await fs.lstat(absolute(current)).catch(() => null);
      if (stat?.isDirectory()) continue;
      if (stat || !create) return false;
      try {
        input.onWrite?.(current);
        await fs.mkdir(absolute(current));
        touched.push({ path: current, stat: null, directory: "made" });
        input.onWritten?.(current, "directory");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await fs.lstat(absolute(current)).then((existing) => existing.isDirectory(), () => false))) return false;
      }
    }
    return true;
  };
  /** Whether the disk still holds `entry` at `file`, as the stat cache
   * recorded it. An entry recorded within the racy window is hashed again:
   * a same-size rewrite in the same timestamp tick looks unchanged. */
  const holds = async (file: string, entry: FileEntry | null) => {
    const stat = await fs.lstat(absolute(file), { bigint: true }).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? null : Promise.reject(error)));
    if (!entry) return stat === null;
    const row = input.stat(file);
    if (!stat || !row || row.id !== entry.id || row.mode !== entry.mode) return false;
    const mode = stat.isSymbolicLink() ? "120000" : stat.isFile() ? ((Number(stat.mode) & 0o100) !== 0 ? "100755" : "100644") : null;
    const same = mode === row.mode && Number(stat.size) === row.size && String(stat.mtimeNs) === row.mtime && String(stat.ctimeNs) === row.ctime && String(stat.ino) === row.ino;
    if (!same || row.verified) return same;
    if (mode === "100644" || mode === "100755") {
      if (stat.size >= BigInt(STREAM_BYTES)) return (await hashFile(absolute(file), Number(stat.size))) === entry.id;
    }
    const data = mode === "120000" ? await fs.readlink(absolute(file), { encoding: "buffer" }).catch(() => null) : await fs.readFile(absolute(file)).catch(() => null);
    return !!data && objectId("blob", data) === entry.id;
  };
  const record = async (file: string, entry: FileEntry) => {
    const stat = await fs.lstat(absolute(file), { bigint: true });
    const changed = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
    const row: StatRow = {
      path: file, size: Number(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs), ino: String(stat.ino),
      mode: entry.mode, id: entry.id, verified: now() - changed >= RACY_NS,
    };
    stats.set(file, row);
    touched.push({ path: file, stat: row });
    input.onWritten?.(file, row);
  };
  /** A temporary file for `file`: in the staging directory, or beside the
   * target when the staging directory is on another file system. */
  const place = async (file: string, write: (temporary: string) => Promise<void>) => {
    const target = absolute(file);
    const beside = path.join(path.dirname(target), `.r5d-sync-${randomBytes(8).toString("hex")}`);
    let temporary = input.staging ? path.join(input.staging, randomBytes(8).toString("hex")) : beside;
    try {
      await write(temporary);
      try {
        // The last look before the rename: an edit made since is never replaced.
        if (!(await holdsNow())) return false;
        input.onWrite?.(file);
        await fs.rename(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV" || temporary === beside) throw error;
        await fs.rm(temporary, { force: true });
        temporary = beside;
        await write(temporary);
        if (!(await holdsNow())) return false;
        input.onWrite?.(file);
        await fs.rename(temporary, target);
      }
      return true;
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
    function holdsNow() {
      return current ? holds(file, current.from) : Promise.resolve(true);
    }
  };
  let current: { from: FileEntry | null } | null = null;

  let removed = 0;
  const emptied = new Set<string>();
  for (const { path: file, from } of deletions.sort((left, right) => byPath(right.path, left.path))) {
    if (!(await directory(parentOf(file), false))) {
      skipped.push({ path: file, reason: "blocked" });
      continue;
    }
    if (!(await holds(file, from))) {
      skipped.push({ path: file, reason: "changed" });
      continue;
    }
    input.onWrite?.(file);
    await fs.unlink(absolute(file));
    stats.set(file, null);
    touched.push({ path: file, stat: null });
    input.onWritten?.(file, "absent");
    emptied.add(parentOf(file));
    removed++;
  }
  // Directories the removals left empty, deepest first, up to a kept one.
  const candidates = new Set<string>();
  for (let current of emptied) for (; current && !input.keep(current); current = parentOf(current)) candidates.add(current);
  for (const empty of [...candidates].sort((left, right) => right.length - left.length || byPath(left, right))) {
    input.onWrite?.(empty);
    const gone = await fs.rmdir(absolute(empty)).then(() => true, () => false);
    if (gone) touched.push({ path: empty, stat: null, directory: "removed" });
    input.onWritten?.(empty, gone ? "absent" : "directory");
  }

  let written = 0;
  // Folders the disk does not hold come whole; what keeps one from that
  // leaves its files to be written like any other.
  const { record: recordFolders, firstCopy = false } = input;
  const whole = input.staging && recordFolders && folders.size
    ? await placeFolders({
        store: input.store, workspaceRoot: input.workspaceRoot, staging: input.staging, folders, roots, now, firstCopy,
        makeDirectory: (needed) => directory(needed, true),
        record: recordFolders, halted: input.halted, log: input.log,
        onFolder: (folder, placed) => {
          input.onFolder?.(folder, placed);
          if (placed) input.onWritten?.(folder.path, "directory");
          else input.onWrite?.(folder.path);
        },
      })
    : { placed: [], left: [...folders.values()].flat() };
  for (const folder of whole.placed) written += folders.get(folder)!.length;
  for (const { path: file, to } of whole.left) {
    writes.push({ path: file, from: null, to });
    // Recorded with its folder, maybe, which did not get its place.
    stats.set(file, null);
  }
  if (firstCopy && recordFolders) {
    const rows: StatRow[] = [];
    for (const { path: file, from, to } of writes)
      if (!from && (await isFree(absolute(file), false))) {
        rows.push({ path: file, size: 0, mtime: "0", ctime: STILL_TO_WRITE, ino: "0", mode: to.mode, id: to.id, verified: false });
        stats.set(file, null);
      }
    await recordFolders([{ path: "", rows }]);
  }
  for (const { path: file, from, to } of writes.sort((left, right) => byPath(left.path, right.path))) {
    if (firstCopy && input.halted?.()) throw new Error("The worker is stopping");
    if (!(await directory(parentOf(file), true))) {
      skipped.push({ path: file, reason: "blocked" });
      continue;
    }
    // A directory this result replaces with a file: gone if the removals emptied it.
    if (!from) {
      input.onWrite?.(file);
      if (await fs.rmdir(absolute(file)).then(() => true, () => false)) {
        touched.push({ path: file, stat: null, directory: "removed" });
        input.onWritten?.(file, "absent");
      }
    }
    if (!(await holds(file, from))) {
      skipped.push({ path: file, reason: from ? "changed" : (await fs.lstat(absolute(file)).then(() => true, () => false)) ? "blocked" : "changed" });
      continue;
    }
    current = { from };
    // A large blob streams from the store into place, never whole in memory.
    const large = to.mode !== "120000" && (await input.store.size(to.id)) >= STREAM_BYTES;
    const data = large ? null : await input.store.blob(to.id);
    const placed = await place(file, async (temporary) => {
      if (to.mode === "120000") await fs.symlink(data!.toString("utf8"), temporary);
      // The user's umask applies, as for a file Git checks out.
      else if (large) await input.store.blobToFile(to.id, temporary, { mode: modeBits(to.mode) });
      else await fs.writeFile(temporary, data!, { flag: "wx", mode: modeBits(to.mode) });
    });
    current = null;
    if (!placed) {
      skipped.push({ path: file, reason: "changed" });
      continue;
    }
    await record(file, to);
    written++;
  }
  for (const root of input.directories) if (!(await excluded(root, true, false))) await directory(root, true);
  return { stats, skipped, written, removed, touched, folders: whole.placed };
}

const modeBits = (mode: FileMode) => (mode === "100755" ? 0o777 : 0o666);

/** A file's blob id, read as a stream (null: it could not be read). */
export async function hashFile(file: string, size: number): Promise<string | null> {
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) return null;
  try {
    const hasher = objectHasher("blob", size);
    const chunk = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
    for (let position = 0; position < size; ) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
      if (!bytesRead) return null;
      hasher.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hasher.digest();
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
