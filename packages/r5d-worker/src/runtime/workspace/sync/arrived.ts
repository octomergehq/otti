import fs from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { WorkspaceError } from "../contracts";
import { keptForNow } from "../host-files";
import { hashFile } from "./apply";
import { diskRules, portableLinkTarget, type DiskRules } from "./disk-rules";
import { objectId, type FileMode } from "./format";
import { passing, vanished } from "./looks";
import { STREAM_BYTES, type LocalObjectStore } from "./objects";
import { asRecorded, STILL_TO_WRITE, type ApplyingRow, type StatRow } from "./state";
import { diffTrees, editTree, entryAt, parentOf, type FileEntry } from "./tree";

/**
 * What an apply step had written when it was cut short: the worker was ended
 * in it, the system stopped, or it failed halfway. The save that records what
 * the cycle brought never came. Taken for changes made here, the files that
 * had arrived would conflict with what others made of them since, come back
 * where somebody deleted them, and go where somebody brought them back.
 *
 * So the state notes what the step is about to do before its first change
 * (`ApplyingRow`), and the next cycle compares that with the disk. The engine
 * records what is there (`WorkspaceSync.resumeApply`).
 */

/** An entry recorded within this long of its file's change is hashed again the next time. */
const RACY_NS = 2_000_000_000n;
/** Paths looked at together. */
const LOOKS = 16;

/** What the disk holds, path by path, as the trees name it: only beneath real
 * directories, never through a link, and only as the disk spells it (a
 * case-insensitive one finds `C/x` where it holds `c/x`, which is another
 * path). Each directory is read once. Where the disk has no executable bit or
 * no links (`disk-rules.ts`), a file stands for either. */
export class DiskEntries {
  /** The names in a directory, true where the disk tells spellings apart
   * itself; null: no real directory is there. */
  private readonly directories = new Map<string, Promise<ReadonlySet<string> | true | null>>();
  private readonly rules: DiskRules;
  constructor(private readonly input: { workspaceRoot: string; caseInsensitive?: boolean; rules?: DiskRules; stat: (path: string) => StatRow | null }) {
    this.rules = input.rules ?? diskRules();
  }

  /** Whether the disk holds exactly `entry` at `file`: its kind, executable
   * bit and content; for null, that no file or link is there (a folder may
   * be). Answers the stat row that says so from now on; `known`: the stat cache
   * has it already, and the file was not read. */
  async holds(file: string, entry: FileEntry | null): Promise<{ row: StatRow | null; known: boolean } | null> {
    const stat = await this.at(file), mode = stat && modeOf(stat);
    if (!stat || !mode || !entry) return mode || entry ? null : { row: null, known: false };
    if (!this.standsFor(mode, entry.mode)) return null;
    const verified = BigInt(Date.now()) * 1_000_000n - (stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) >= RACY_NS;
    const cached = this.input.stat(file);
    if (cached?.verified && cached.mode === entry.mode && asRecorded(stat, cached)) return cached.id === entry.id ? { row: cached, known: true } : null;
    const large = stat.isFile() && stat.size >= BigInt(STREAM_BYTES);
    const id = large ? await hashFile(this.absolute(file), Number(stat.size)) : objectId("blob", await this.read(file, stat));
    return id === entry.id ? { row: rowOf(file, stat, entry, verified), known: false } : null;
  }

  /** What is left of `entry` at `file` after the system stopped before the
   * disk had it: a part of its content, with zeros where nothing was written
   * yet. As a stat row; null where something else is there. What changed after
   * the system started again (`startedAt`, in nanoseconds) is somebody's. */
  async remains(file: string, entry: FileEntry, startedAt: bigint, store: LocalObjectStore): Promise<StatRow | null> {
    const stat = await this.at(file), cached = this.input.stat(file);
    const mode = stat && modeOf(stat);
    if (!stat || !mode || !this.standsFor(mode, entry.mode) || stat.ctimeNs >= startedAt || (cached && asRecorded(stat, cached))) return null;
    if (stat.size > BigInt(await store.size(entry.id))) return null;
    const held = await this.read(file, stat);
    return isPartOf(held, await store.blob(entry.id)) ? rowOf(file, stat, { mode: entry.mode, id: objectId("blob", held) }, true) : null;
  }

  /** Removes the folders above `gone` that are empty now, up to one that
   * `keep` names. The apply step does it once all it deletes is deleted. */
  async removeEmptied(gone: Iterable<string>, keep: (directory: string) => boolean): Promise<void> {
    const emptied = new Set<string>();
    for (const file of gone) for (let directory = parentOf(file); directory && !keep(directory) && !emptied.has(directory); directory = parentOf(directory)) emptied.add(directory);
    for (const directory of [...emptied].sort((left, right) => right.length - left.length))
      if (await this.directory(directory).catch(cannotSay)) await fs.rmdir(this.absolute(directory)).catch(() => undefined);
  }

  /** Whether what the disk has as `mode` can be an entry with the mode `entry`. */
  private standsFor(mode: FileMode, entry: FileMode): boolean {
    if (mode === entry) return true;
    if (mode === "120000") return false;
    return entry === "120000" ? !this.rules.symbolicLinks : !this.rules.executableBit;
  }
  private absolute(file: string) {
    return path.join(this.input.workspaceRoot, file);
  }
  private async read(file: string, stat: BigIntStats): Promise<Buffer> {
    if (!stat.isSymbolicLink()) return fs.readFile(this.absolute(file));
    const target = await fs.readlink(this.absolute(file), { encoding: "buffer" });
    return portableLinkTarget(target) ?? target;
  }
  private async at(file: string): Promise<BigIntStats | null> {
    const names = await this.directory(parentOf(file));
    if (!names || (names !== true && !names.has(file.slice(file.lastIndexOf("/") + 1)))) return null;
    return nothing(fs.lstat(this.absolute(file), { bigint: true }));
  }
  private directory(directory: string) {
    let known = this.directories.get(directory);
    if (!known) this.directories.set(directory, (known = this.open(directory)));
    return known;
  }
  private async open(directory: string): Promise<ReadonlySet<string> | true | null> {
    if (directory && !(await this.at(directory))?.isDirectory()) return null;
    if (!this.input.caseInsensitive) return true;
    const names = await nothing(fs.readdir(this.absolute(directory)));
    // macOS keeps a name as it was given and finds it in either form of its accents.
    return names && new Set(process.platform === "darwin" ? names.flatMap((name) => [name, name.normalize("NFC")]) : names);
  }
}

/** What a look found, null where nothing is there. */
const nothing = <T>(look: Promise<T>): Promise<T | null> =>
  look.catch((error: unknown) => {
    if (vanished(error)) return null;
    throw error;
  });
const modeOf = (stat: BigIntStats): FileMode | null => (stat.isSymbolicLink() ? "120000" : !stat.isFile() ? null : stat.mode & 0o100n ? "100755" : "100644");
const rowOf = (file: string, stat: BigIntStats, { mode, id }: FileEntry, verified: boolean): StatRow => ({
  path: file, size: Number(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs), ino: String(stat.ino), mode, id, verified,
});
/** Whether `held` is a part of `whole`, with zeros where the rest is missing. */
export const isPartOf = (held: Uint8Array, whole: Uint8Array) => held.length <= whole.length && held.every((byte, at) => byte === 0 || byte === whole[at]);
/** For a path the system can't look at: nobody can say what it holds. What
 * only fails for a moment, or fails elsewhere, ends the look. */
const cannotSay = (error: unknown) => {
  if (keptForNow(error)) return null;
  if (passing(error) || typeof (error as NodeJS.ErrnoException | null)?.errno !== "number") throw error;
  return null;
};

/** A path an apply step was to change. `from`: what the disk tree had there;
 * `ours`: what it was to get; `base`: what the snapshot has there, which is
 * something else where both sides had changed a file. `alike`: both had changed
 * it alike, so the step had nothing to do, and only the base lacks it. */
type Change = { from: FileEntry | null; ours: FileEntry | null; base: FileEntry | null; alike?: true };
export type Arrived = {
  /** The paths that hold what they were to get. */
  there: Map<string, Change & { row: StatRow | null; known: boolean }>;
  /** Paths where the step's own leftover (`row`) is to be written over. A file
   * that a stop of the system damaged gets its content again. A conflicted one
   * gets this worker's version back: the next cycle makes the conflict again,
   * not one with markers within markers. */
  again: Map<string, Change & { row: StatRow; entry: FileEntry; conflicted: boolean }>;
  /** The other paths: they did not get theirs, or hold something else since. */
  missing: Map<string, Change>;
};

/** Compares what an apply step was to do with the disk. `startedAt`: when the
 * system started, where it did since; null where it ran on, and so still has
 * every write. */
export async function whatArrived(input: {
  store: LocalObjectStore;
  disk: DiskEntries;
  stat: (path: string) => StatRow | null;
  row: ApplyingRow;
  /** The base now, with what the reconciliation had done. */
  base: string;
  startedAt: bigint | null;
  /** Paths nobody looks at now. */
  excluded: (path: string) => boolean;
  halted: () => boolean;
}): Promise<Arrived> {
  const { store, disk, row, startedAt } = input;
  const changes = new Map<string, Change>();
  await diffTrees(store, row.from, row.to, (file, from, ours) => {
    if (!input.excluded(file)) changes.set(file, { from, ours, base: ours });
  });
  await diffTrees(store, row.to, row.theirs, (file, _ours, theirs) => {
    const change = changes.get(file);
    if (change) change.base = theirs;
  });
  const alike = new Map<string, FileEntry | null>();
  await diffTrees(store, input.base, row.theirs, (file, _base, theirs) => {
    if (!changes.has(file) && !input.excluded(file)) alike.set(file, theirs);
  });
  await diffTrees(store, row.from, row.theirs, (file) => void alike.delete(file));
  for (const [file, entry] of alike) changes.set(file, { from: entry, ours: entry, base: entry, alike: true });
  const conflicts = new Set(row.conflicts), arrived: Arrived = { there: new Map(), again: new Map(), missing: new Map() };
  const look = async (file: string, change: Change) => {
    const { from, ours } = change, held = await disk.holds(file, ours).catch(cannotSay);
    if (change.alike) return void (held && arrived.there.set(file, { ...change, ...held }));
    const left = held ? held.row
      : startedAt === null || !ours || (from && (await disk.holds(file, from).catch(cannotSay))) ? null
      : await disk.remains(file, ours, startedAt, store).catch(cannotSay);
    if (conflicts.has(file)) {
      if (left && from) arrived.again.set(file, { ...change, row: left, entry: from, conflicted: true });
    } else if (held) arrived.there.set(file, { ...change, ...held });
    else if (left && ours) arrived.again.set(file, { ...change, row: left, entry: ours, conflicted: false });
    else arrived.missing.set(file, change);
  };
  const waiting = [...changes].reverse();
  await Promise.all(Array.from({ length: LOOKS }, async () => {
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      if (input.halted()) throw new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true);
      await look(...next);
    }
  }));
  // The files of a folder made whole came together, and the state had their
  // entries before: one that is changed or gone now had arrived, too, unless
  // the disk lost it (`STILL_TO_WRITE`).
  const { there, missing } = arrived, whole = new Set(row.whole), placed = new Set<string>();
  for (const [file, { known }] of there) if (known && nearest(file, whole)) placed.add(nearest(file, whole));
  if (placed.size)
    for (const [file, change] of missing) {
      const entry = change.from ? null : input.stat(file);
      if (!entry || entry.id !== change.ours?.id || entry.ctime === STILL_TO_WRITE || !placed.has(nearest(file, whole))) continue;
      there.set(file, { ...change, row: entry, known: true });
      missing.delete(file);
    }
  return arrived;
}

/** The nearest directory above `file` that is among those, or `""`. */
export function nearest(file: string, among: { has(directory: string): boolean }): string {
  let directory = parentOf(file);
  while (directory && !among.has(directory)) directory = parentOf(directory);
  return directory;
}

/** `root`, the base or the disk tree as the state has it, with what the
 * reconciliation had done to the checkouts before the apply. The base has
 * nothing of those that were new. */
export async function reconciled(store: LocalObjectStore, root: string, { removed, moved, delivered }: Pick<ApplyingRow, "removed" | "moved" | "delivered">, tree: "base" | "ours"): Promise<string> {
  let next = await editTree(store, root, removed.map((directory) => [directory, null]));
  for (const { from, to } of moved) next = await editTree(store, next, [[from, null], [to, await entryAt(store, next, from)]], (directory) => directory === to);
  return tree === "base" ? editTree(store, next, delivered.map(({ directory }) => [directory, null])) : next;
}
