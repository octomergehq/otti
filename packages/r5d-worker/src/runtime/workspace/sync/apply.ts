import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { objectHasher } from "../workspace-objects";
import { blockedByScanner, deleteFile, heldByProgram, replaceFile } from "../host-files";
import { diskRules, type DiskRules } from "./disk-rules";
import { isFree, placeFolders, type FolderFile } from "./folders";
import { vanished } from "./looks";
import { EMPTY_TREE_ID, objectId, type FileMode } from "./format";
import { STREAM_BYTES, type LocalObjectStore } from "./objects";
import { askScanner, isRefusal, type VirusScanner } from "./scanner";
import { STILL_TO_WRITE, type StatRow } from "./state";
import { entryAt, isDirectoryMode, joinPath, parentOf, sameEntry, type FileEntry } from "./tree";

const RACY_NS = 2_000_000_000n;
const wallNs = () => BigInt(Date.now()) * 1_000_000n;
const byPath = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
/** Windows: how often one apply step waits, in all, for programs that have
 * files open which it replaces or deletes, and for how long. A path held after
 * that is left. */
const HELD_WAITS = 40;
const HELD_WAIT_MS = 50;
/** Windows: how many new files are made ahead of their turn. A virus scanner
 * answers for one a few milliseconds after it was written, and for sixteen as
 * soon (Microsoft Defender: 1,080 files a second instead of 190). */
const AHEAD = 16;

export type ApplyInput = {
  store: LocalObjectStore;
  workspaceRoot: string;
  /** What the disk holds (as the stat cache knows it) and what it should hold. */
  ours: string;
  result: string;
  /** The stat cache, with this cycle's own updates. */
  stat: (path: string) => StatRow | null;
  /** The checkout roots the result holds. An empty one is made too. */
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
  /** What the disk can hold (default: this platform's). */
  rules?: DiskRules;
  /** Windows: what a virus scanner refused so far. That is not written again
   * before its time, and what it refuses now is added. */
  scanner?: VirusScanner | null;
  /** The files that were held (`ApplySkip`) the last time: looked at once,
   * never waited for, so one that stays open slows nothing down. */
  held?: ReadonlySet<string>;
};
/** Why a path was left as it is: the disk no longer holds ours there
 * (`changed`: it is dirty, and the next cycle merges it), an ancestor is not
 * a real directory or the name is taken (`blocked`), this worker does not
 * synchronize it (`excluded`, a whole directory when it is one), or, on
 * Windows, another program has the file open (`held`: tried again later) or a
 * virus scanner refuses what should be there (`refused`, `to`; `gone`: nothing
 * is there, else an earlier version is). */
export type ApplySkip = { path: string; reason: "changed" | "blocked" | "excluded" | "held" } | { path: string; reason: "refused"; to: FileEntry; gone: boolean };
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
  /** Files that were gone again right after they got their place: somebody
   * moved or deleted them, or their folder, or a virus scanner took them. They
   * count as written, without a stat row, and the next look at them says what
   * became of them. */
  gone: string[];
};

/**
 * The cycle's apply step: writes the result where it differs from ours. Each
 * path is written only while the disk still holds ours there (its stat data
 * equals the stat cache's; a racily recorded entry is hashed again), only
 * through real directories (never through a symbolic link), and never where
 * this worker does not synchronize. A write is a temporary file renamed over
 * the path, so a hard-linked file is replaced without changing its other
 * links; a link is made the same way (on Windows a file that holds its
 * target, `disk-rules.ts`). Removed paths are deleted and directories left
 * empty are removed, except those `keep` names.
 *
 * Folders the disk does not hold at all are made whole in the staging
 * directory and renamed into place (`folders.ts`).
 */
export async function applyResult(input: ApplyInput): Promise<ApplyResult> {
  const now = input.now ?? wallNs;
  const rules = input.rules ?? diskRules();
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
  const realRoot = await fs.realpath(input.workspaceRoot).catch(() => null);
  /** Whether `directory` and its ancestors are real directories; with
   * `create`, missing ones are made (through real directories only). Its real
   * path says it at once: beneath a link it is another one. Where the disk
   * spells a name otherwise, each directory is looked at. */
  const directory = async (directory: string, create: boolean): Promise<boolean> => {
    if (!directory) return true;
    const [real, stat] = await Promise.all([fs.realpath(absolute(directory)).catch(() => null), fs.lstat(absolute(directory)).catch(() => null)]);
    if (stat?.isDirectory() && realRoot !== null && real === path.join(realRoot, directory)) return true;
    return everyDirectory(directory, create);
  };
  const everyDirectory = async (directory: string, create: boolean): Promise<boolean> => {
    let current = "";
    for (const part of directory.split("/")) {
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
    // A disk that keeps no executable bit, or no links, says only that a file is there.
    const mode = stat.isSymbolicLink() ? "120000" : !stat.isFile() ? null : !rules.executableBit ? row.mode : (Number(stat.mode) & 0o100) !== 0 ? "100755" : "100644";
    const same = mode === row.mode && Number(stat.size) === row.size && String(stat.mtimeNs) === row.mtime && String(stat.ctimeNs) === row.ctime && String(stat.ino) === row.ino;
    if (!same || row.verified) return same;
    if (mode === "100644" || mode === "100755") {
      if (stat.size >= BigInt(STREAM_BYTES)) return (await hashFile(absolute(file), Number(stat.size))) === entry.id;
    }
    const data = stat.isSymbolicLink() ? await fs.readlink(absolute(file), { encoding: "buffer" }).catch(() => null) : await fs.readFile(absolute(file)).catch(() => null);
    return !!data && objectId("blob", data) === entry.id;
  };
  /** Waits left for files other programs have open: one count for all of
   * them, since a build can hold a thousand. */
  let waits = HELD_WAITS;
  /** `holds`; "held" where Windows lets nobody look at the file. */
  const look = (file: string, entry: FileEntry | null) => holds(file, entry).catch((error: unknown) => {
    if (!heldByProgram(error)) throw error;
    return "held" as const;
  });
  /** Makes `change` at `file` while the disk still holds `from` there. Where
   * another program has the file open, it looks and tries again for a while:
   * an edit made meanwhile is never replaced. Not for one held the last time,
   * nor for a virus scanner, whose refusal stays. */
  const changeWhile = async (file: string, from: FileEntry | null, change: () => Promise<void>): Promise<"done" | "changed" | "held"> => {
    for (;;) {
      const found = await look(file, from);
      if (found !== true) return found || "changed";
      input.onWrite?.(file);
      try {
        await change();
        return "done";
      } catch (error) {
        if (!heldByProgram(error)) throw error;
        if (blockedByScanner(error) || input.held?.has(file) || waits-- <= 0) return "held";
        await new Promise((resolve) => setTimeout(resolve, HELD_WAIT_MS));
      }
    }
  };
  /** Records what was placed at `file`. False when it is gone again. */
  const record = async (file: string, entry: FileEntry): Promise<boolean> => {
    const stat = await fs.lstat(absolute(file), { bigint: true }).catch((error: unknown) => {
      if (vanished(error)) return null;
      throw error;
    });
    if (!stat) return false;
    const changed = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
    const row: StatRow = {
      path: file, size: Number(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs), ino: String(stat.ino),
      mode: entry.mode, id: entry.id, verified: now() - changed >= RACY_NS,
    };
    stats.set(file, row);
    touched.push({ path: file, stat: row });
    input.onWritten?.(file, row);
    return true;
  };
  /** Writes what `to` names (its content, where the caller `has` it) to the new
   * file `temporary`. A large blob streams from the store into it, never whole
   * in memory. */
  const writeNew = async (to: FileEntry, temporary: string, has?: Buffer) => {
    const data = has ?? (to.mode === "120000" ? await input.store.blob(to.id) : await input.store.smallBlob(to.id));
    if (to.mode === "120000" && rules.symbolicLinks) await fs.symlink(data!.toString("utf8"), temporary);
    // The user's umask applies, as for a file Git checks out.
    else if (!data) await input.store.blobToFile(to.id, temporary, { mode: modeBits(to.mode) });
    else await fs.writeFile(temporary, data, { flag: "wx", mode: modeBits(to.mode) });
  };
  /** Deletes what is left of a new file, now or once a program lets go of it. */
  const drop = (temporary: string) => fs.rm(temporary, { force: true }).catch(() => void deleteFile(temporary).catch(() => undefined));
  /** Windows: the contents met so far, true once the virus scanner let one be. */
  const shown = new Map<string, boolean>();
  /** Shows the new file `temporary` to it: whether it refuses the content.
   * While some program keeps the file to itself, nobody knows. */
  const refuses = async (to: FileEntry, temporary: string, patienceMs?: number) => {
    const answer = await askScanner(temporary, patienceMs);
    if (answer === "free") shown.set(to.id, true);
    return answer === "refused";
  };
  /** The new files made ahead of their turn, by the path they are for (null:
   * none, so it is made at its turn). */
  const ahead = new Map<string, Promise<string | null>>();
  /** Makes the new file for `file` now and shows it to the virus scanner. Each
   * content for its first path alone, since each refusal is a warning on the
   * screen; no large one, nor one whose path was held the last time. Whatever
   * else goes wrong comes again at the file's turn. */
  const makeAhead = ({ path: file, to }: { path: string; to: FileEntry }, scanner: VirusScanner, staging: string) => {
    if (shown.has(to.id) || scanner.refuses(to.id)) return;
    shown.set(to.id, false);
    if (input.held?.has(file) || (to.mode === "120000" && rules.symbolicLinks)) return;
    const make = async () => {
      const temporary = path.join(staging, randomBytes(8).toString("hex"));
      try {
        const data = await input.store.smallBlob(to.id);
        if (!data) return null;
        await writeNew(to, temporary, data);
        if (!(await refuses(to, temporary))) return temporary;
        scanner.refused(to.id);
      } catch (error) {
        if (await isRefusal(error, temporary)) scanner.refused(to.id);
      }
      await drop(temporary);
      return null;
    };
    ahead.set(file, make());
  };
  /** `writes` in their order, on Windows with the new files of the next ones
   * made ahead. */
  const inTurn = async function* () {
    const order = writes.sort((left, right) => byPath(left.path, right.path)), { scanner, staging } = input;
    let made = 0;
    try {
      for (const [turn, write] of order.entries()) {
        if (scanner && staging) for (; made < Math.min(order.length, turn + AHEAD); made++) makeAhead(order[made]!, scanner, staging);
        // The scanner's answer first.
        await ahead.get(write.path);
        yield write;
      }
    } finally {
      // Those of paths that were left as they are, and after a failure the rest.
      for (const temporary of await Promise.all(ahead.values())) if (temporary) await drop(temporary);
    }
  };
  /** Puts what `to` names at `file`, where the disk still holds `from` (the last
   * look comes right before the rename: an edit made since is never
   * replaced): a temporary file in the staging directory, or beside the
   * target when the staging directory is on another file system. "refused":
   * a virus scanner doesn't let that file be. */
  const place = async (file: string, from: FileEntry | null, to: FileEntry) => {
    const target = absolute(file);
    const random = randomBytes(8).toString("hex");
    const beside = path.join(path.dirname(target), `.r5d-sync-${random}`);
    const ready = (await ahead.get(file)) ?? null;
    ahead.delete(file);
    let temporary = ready ?? (input.staging ? path.join(input.staging, random) : beside);
    const rename = async () => {
      const placed = await changeWhile(file, from, () => replaceFile(temporary, target, 0));
      if (placed === "done") temporary = "";
      return placed;
    };
    try {
      if (!ready) await writeNew(to, temporary);
      // One made ahead was waited for already.
      if (input.scanner && !shown.get(to.id) && (await refuses(to, temporary, ready ? 0 : undefined))) return "refused";
      try {
        return await rename();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV" || temporary === beside) throw error;
        await fs.rm(temporary, { force: true });
        temporary = beside;
        await writeNew(to, temporary);
        return await rename();
      }
    } catch (error) {
      if (input.scanner && (await isRefusal(error, temporary))) return "refused";
      // Its folder went away meanwhile, renamed or deleted here.
      if (vanished(error) && !(await fs.lstat(path.dirname(target)).catch(() => null))) return "changed";
      throw error;
    } finally {
      if (temporary) await drop(temporary);
    }
  };

  let removed = 0;
  const emptied = new Set<string>();
  for (const { path: file, from } of deletions.sort((left, right) => byPath(right.path, left.path))) {
    if (!(await directory(parentOf(file), false))) {
      skipped.push({ path: file, reason: "blocked" });
      continue;
    }
    // One that somebody deletes at the same moment is deleted.
    const deleted = await changeWhile(file, from, () => deleteFile(absolute(file), 0).catch((error: unknown) => {
      if (!vanished(error)) throw error;
    }));
    if (deleted !== "done") {
      skipped.push({ path: file, reason: deleted });
      continue;
    }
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
  const gone: string[] = [];
  // Folders the disk does not hold come whole; what keeps one from that
  // leaves its files to be written like any other.
  const { record: recordFolders, firstCopy = false } = input;
  const whole = input.staging && recordFolders && folders.size
    ? await placeFolders({
        store: input.store, workspaceRoot: input.workspaceRoot, staging: input.staging, folders, roots, now, rules, scanner: input.scanner, firstCopy,
        makeDirectory: (needed) => directory(needed, true),
        record: recordFolders, halted: input.halted, log: input.log,
        onFolder: (folder, placed) => {
          input.onFolder?.(folder, placed);
          if (placed) input.onWritten?.(folder.path, "directory");
          else input.onWrite?.(folder.path);
        },
      })
    : { placed: [], files: 0, left: [...folders.values()].flat() };
  written += whole.files;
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
  for await (const { path: file, from, to } of inTurn()) {
    if (firstCopy && input.halted?.()) throw new Error("The worker is stopping");
    const refused = input.scanner?.refuses(to.id) ?? false;
    // Both before anything is written; the file is looked at again right before it is replaced.
    const [real, found] = await Promise.all([directory(parentOf(file), !refused), look(file, from)]);
    if (!real && !refused) {
      skipped.push({ path: file, reason: "blocked" });
      continue;
    }
    let free = found;
    // A directory this result replaces with a file: gone if the removals emptied it.
    if (!free && !from && !refused && (await fs.lstat(absolute(file)).then((stat) => stat.isDirectory(), () => false))) {
      input.onWrite?.(file);
      if (await fs.rmdir(absolute(file)).then(() => true, () => false)) {
        touched.push({ path: file, stat: null, directory: "removed" });
        input.onWritten?.(file, "absent");
        free = await look(file, from);
      }
    }
    if (free === "held") {
      skipped.push({ path: file, reason: "held" });
      continue;
    }
    if (!free) {
      skipped.push({ path: file, reason: from ? "changed" : (await fs.lstat(absolute(file)).then(() => true, () => false)) ? "blocked" : "changed" });
      continue;
    }
    const placed = refused ? "refused" : await place(file, from, to);
    if (placed === "refused") {
      // An earlier version stays.
      input.scanner!.refused(to.id);
      if (!from) stats.set(file, null);
      skipped.push({ path: file, reason: "refused", to, gone: !from });
      continue;
    }
    if (placed !== "done") {
      skipped.push({ path: file, reason: placed });
      continue;
    }
    written++;
    if (await record(file, to)) input.scanner?.accepted(to.id);
    else {
      stats.set(file, null);
      gone.push(file);
    }
  }
  // One that holds files came with them. Where it isn't there all the same,
  // somebody took it away since (`leaving.ts`).
  for (const root of input.directories) {
    const holds = await entryAt(input.store, input.result, root);
    if ((!holds || holds.id === EMPTY_TREE_ID) && !(await excluded(root, true, false))) await directory(root, true);
  }
  return { stats, skipped, written, removed, touched, folders: whole.placed, gone };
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
