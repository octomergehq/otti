import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { objectHasher } from "../workspace-objects";
import { objectId, type FileMode } from "./format";
import { STREAM_BYTES, type LocalObjectStore } from "./objects";
import type { StatRow } from "./state";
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
   * written, never deleted. A directory that answers true is passed over whole. */
  excluded?: (path: string, isDirectory: boolean) => Promise<boolean>;
  /** Paths changed although `excluded` says this worker does not
   * synchronize them (a gitfile another worker's snapshot gave it, which is
   * deleted); a directory above one is entered for it alone. */
  force?: ReadonlySet<string>;
  /** A private directory on the workspace's file system for temporary
   * files, renamed into place from there. Elsewhere (another file system)
   * a temporary file goes beside its target, named `APPLY_TEMPORARY`. */
  staging?: string;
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
 */
export async function applyResult(input: ApplyInput): Promise<ApplyResult> {
  const now = input.now ?? wallNs;
  const deletions: Array<{ path: string; from: FileEntry }> = [];
  const writes: Array<{ path: string; from: FileEntry | null; to: FileEntry }> = [];
  const skipped: ApplySkip[] = [];
  const excluded = input.excluded ?? (async () => false);
  const force = input.force ?? new Set<string>();
  const forcedBeneath = (directory: string) => {
    for (const file of force) if (file.startsWith(`${directory}/`)) return true;
    return false;
  };
  // The changes, a directory this worker does not synchronize passed over
  // whole (or entered only for the forced paths beneath it).
  const walk = async (left: string | null, right: string | null, directory: string, forcedOnly = false): Promise<void> => {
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
      if (!force.has(file) && (forcedOnly || (await excluded(file, !!(lTree || rTree))))) {
        if ((lTree || rTree) && forcedBeneath(file)) await walk(lTree, rTree, file, true);
        else skipped.push({ path: file, reason: "excluded" });
        continue;
      }
      if (rLeaf) writes.push({ path: file, from: lLeaf, to: rLeaf });
      else if (lLeaf) deletions.push({ path: file, from: lLeaf });
      if (lTree || rTree) await walk(lTree, rTree, file, forcedOnly);
    }
  };
  await walk(input.ours, input.result, "");
  const stats = new Map<string, StatRow | null>();
  const touched: ApplyResult["touched"] = [];
  const absolute = (file: string) => path.join(input.workspaceRoot, file);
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
  for (const { path: file, from, to } of writes.sort((left, right) => byPath(left.path, right.path))) {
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
  for (const root of input.directories) if (!(await excluded(root, true))) await directory(root, true);
  return { stats, skipped, written, removed, touched };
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
