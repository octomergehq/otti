/**
 * Files that are gone from this computer, until it is clear whether somebody
 * deleted them.
 *
 * What somebody deletes in the workspace is deleted on every worker. What goes
 * with a folder above it isn't: whoever deletes or moves this worker's folder,
 * its workspace, or one of the folders at the workspace's top (`TOP_FOLDERS`)
 * means this computer. But the files go first, one after the other and in an
 * order that the disk decides, and to another drive it takes minutes. And a
 * deletion that was published can't be taken back by a worker whose own state
 * goes next.
 *
 * So a file that is gone is only missing at first: the disk tree keeps it,
 * nothing of it is published, and nothing is written in its place. What somebody
 * makes or edits meanwhile doesn't wait.
 *
 * - It was deleted once nothing else went for a few seconds (`QUIET_MS`), and the
 *   folders are still the ones they were: the workspace's own, those at its top,
 *   and for a file beside branches its project's. While folders shrink, somebody
 *   still deletes or moves something, and it waits longer (`MAX_MS`).
 * - Where one of these folders is gone, or another one is in its place (the next
 *   command makes `memory` again), or it was only emptied, but more goes (`emptied`),
 *   nothing was deleted. Once that is over, the file leaves the base and the disk
 *   tree, so that the snapshot's version is written again, as in a checkout that
 *   somebody deleted (`leaving.ts`). What was published as deleted in the hour before
 *   (`LATELY_MS`) goes back to the others at once.
 * - One that lies elsewhere in the workspace now was moved there. It is gone from
 *   its old place at once.
 * - In a checkout, files wait only where the folder itself seems to go: a whole
 *   folder at the checkout's top is gone, or two entries there. Where it could have
 *   begun to (`SOON_MS`), they wait for a second. What Git itself took away doesn't
 *   wait, nor does a file whose folder is still there.
 */
import fs from "node:fs/promises";
import { lstatSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { vanished } from "./looks";
import type { LocalObjectStore } from "./objects";
import type { StatRow } from "./state";
import { isDirectoryMode, joinPath, parentOf, within, type FileEntry } from "./tree";

/** The folders at the workspace's top that every worker has. To delete one here is
 * not to delete all that is in it everywhere. */
export const TOP_FOLDERS: ReadonlySet<string> = new Set(["memory", "plans", "project-instructions", "projects", "skills"]);

/** How long nothing else has to go before a file counts as deleted. */
const QUIET_MS = 5_000;
/** The same for files of a checkout of which nobody could say more than that somebody
 * may have begun to delete it: a file at its top, a whole folder further down, or
 * this many files at once. A deletion that goes on shows in that time. */
const SOON_MS = 1_000, MANY = 20;
/** The same for the workspace's own `.gitignore`, or for two files at its top. Who moves
 * the whole folder to another drive moves these first, and a large file can be next.
 * And what the rules keep out on the other workers would go to everyone. */
const TOP_MS = 60_000;
/** The same before what went with a folder is written again. Some move a folder and
 * then make a link there, or put another copy there. */
export const GONE_MS = 3_000;
/** The longest wait where only a little goes meanwhile, such as the files of a build: of
 * a file in a folder at the top, which has nothing else in it, and of any other one.
 * While this many entries fewer are there each time (`QUIET_MS`), somebody still deletes
 * or moves the folder, and it waits until that is over: it can take an hour. */
const MAX_MS = { inFolder: 30_000, other: 120_000 }, MUCH = 10;
/** How long a published deletion is remembered, and how many of them. One large file
 * on its way to another drive looks as if nothing went any more. */
const LATELY_MS = 60 * 60_000, LATELY_MOST = 10_000;
/** Some file systems don't say which folder is which. One that is another one so
 * often, and lacks nothing, is always the same. */
const UNRELIABLE = 3;
/** How long a new or changed file is remembered, for the old name of a renamed one that
 * is found gone only later, and how many of them. */
const ARRIVED_MS = 2 * 60_000, ARRIVED_MOST = 10_000;
/** Where that many files of a folder at the top are gone, and at most so many are left,
 * all of them in use on Windows, somebody deletes the folder: it stays for them. */
const HELD = { gone: 10, left: 3 };
/** How many folders one look lists at most, those near the top first. */
const MOST_FOLDERS = 10_000;
const AT_ONCE = 32;

export type MissingVerdict = {
  /** Somebody deleted these, or moved them elsewhere in the workspace (`moved`). */
  deleted: ReadonlySet<string>;
  moved: ReadonlySet<string>;
  /** These went with a folder, and that is over: they are written again. */
  back: ReadonlySet<string>;
  /** The folders at the top (`""`: the workspace's own), and those of projects, that
   * went. */
  went: readonly string[];
};
type Change = { path: string; before: FileEntry | null; after: FileEntry | null };
/** Files that wait together: those in a folder at the top, those of a checkout, or
 * all others (`""`). When one of them went last, or a folder shrank, and how many
 * entries the folders had then. And whether `MUCH` went between two looks (`seen`). */
type Group = { changedAt: number; counts: ReadonlyMap<string, number>; seen: { at: number; entries: number }; isGoing: boolean };
type Saved = { folders: Array<[string, string]>; gone: string[]; projects: string[]; published: Array<[string, FileEntry["mode"], string, number]> };

const NOTHING: MissingVerdict = { deleted: new Set(), moved: new Set(), back: new Set(), went: [] };

export class MissingFiles {
  /** Since when each is missing. */
  private files: ReadonlyMap<string, number> = new Map();
  private readonly groups = new Map<string, Group>();
  /** What this cycle decided. It is over with the save that has it (`saved`). */
  private decided: MissingVerdict = NOTHING;
  /** Those of a checkout that it let go at once, but for what was only moved: nobody has to
   * ask about that again (`doubted`). */
  private atOnce: ReadonlySet<string> = new Set();
  /** Which folder is at each place at the top (`identityOf`). */
  private readonly folders = new Map<string, string>();
  private readonly unreliable = new Map<string, number>();
  /** The ones that this cycle's files come to: those it made, and of those that went
   * the ones that were there again (`made`). */
  private readonly placed = new Map<string, string>();
  /** Those of them that went, until all is back that was in them. */
  private readonly gone = new Set<string>();
  /** The projects whose folder went, until all is back that was beside their
   * checkouts: those can come back first, and make the folder again. */
  private readonly projects = new Set<string>();
  private readonly published = new Map<string, { entry: FileEntry; at: number }>();
  /** The files that were new or changed lately, by what a file keeps when it is moved,
   * oldest first. */
  private readonly arrived = new Map<string, { row: StatRow; at: number }>();
  private nextAt = Infinity;
  private isUnsaved = false;

  constructor(private readonly options: {
    workspaceRoot: string;
    objects: LocalObjectStore;
    checkoutOf: (file: string) => string | null;
    checkoutRoots: () => readonly string[];
    /** Whether somebody moves or deletes a checkout's folder (`leaving.ts`). */
    isLeaving: (checkout: string) => boolean;
    /** Whether Git itself took a file away: its index listed it until lately, and
     * doesn't once it was read again (`readIndex`). */
    isGits: (file: string) => Promise<boolean>;
    readIndex: (checkout: string) => void;
    /** Whether this worker doesn't synchronize a file, so its absence says nothing. */
    isLeftOut: (file: string) => Promise<boolean>;
    /** What an earlier process saved (`saved`). */
    saved: string | null;
    now?: () => number;
  }) {
    if (options.saved === null) return;
    const { folders, gone, projects, published } = JSON.parse(options.saved) as Saved;
    for (const [folder, identity] of folders) this.folders.set(folder, identity);
    for (const folder of gone) this.gone.add(folder);
    for (const project of projects) this.projects.add(project);
    for (const [file, mode, id, at] of published) this.published.set(file, { entry: { mode, id }, at });
  }

  /** Those that are missing. Every cycle looks at them again. */
  paths(): Iterable<string> {
    return this.files.keys();
  }
  get size(): number {
    return this.files.size;
  }
  /** The folders that went, for what this cycle decided. */
  get went(): readonly string[] {
    return this.decided.went;
  }
  /** Whether nobody can say yet what became of a file. */
  waits(file: string): boolean {
    return this.files.has(file) && !this.decided.deleted.has(file) && !this.decided.back.has(file);
  }
  /** How long until something can be decided, or null. */
  wait(): number | null {
    return this.files.size && this.nextAt !== Infinity ? Math.max(0, this.nextAt - this.now()) : null;
  }
  /** What was published as deleted before a folder went. */
  *returning(): Generator<[string, FileEntry]> {
    const { went } = this.decided, isAll = went.includes("") || went.filter((folder) => TOP_FOLDERS.has(folder)).length > 1;
    if (went.length) for (const [file, { entry }] of this.published) if (isAll || went.some((folder) => within(file, folder))) yield [file, entry];
  }
  /** The apply made a folder: right then nobody else can have put one there. */
  made(folder: string) {
    if (!TOP_FOLDERS.has(folder)) return;
    try {
      this.placed.set(folder, nameOf(lstatSync(this.absolute(folder), { bigint: true })));
    } catch {
      // Then its files say later whether it is that one (`learn`).
    }
  }
  /** The others have these again: they are missing here with the rest. */
  returned(files: readonly string[]) {
    const now = this.now();
    this.files = new Map([...this.files, ...files.map((file) => [file, now] as const)]);
  }
  /** The contents that may come back, which the local store has to keep. */
  *contents(): Generator<string> {
    for (const { entry } of this.published.values()) yield entry.id;
  }

  /** Decides about the files that a cycle found gone (`gone`, with what the state
   * has of them; those that wait are among them), which the disk tree `ours` had.
   * `arrived`: the new and changed files it found. `isFinal`: somebody looked at what
   * the disk holds and says that it is right, so only what went with a folder waits. */
  async judge(gone: ReadonlyMap<string, StatRow | null>, ours: string, arrived: readonly StatRow[], isFinal = false): Promise<MissingVerdict> {
    const now = this.now(), known = this.files, { went, lacks, empty } = await this.look(ours, gone.keys());
    this.remember(arrived, now);
    this.files = new Map([...gone.keys(), ...lacks].map((file) => [file, known.get(file) ?? now]));
    this.nextAt = Infinity;
    this.atOnce = new Set();
    this.placed.clear();
    const deleted = new Set<string>(), back = new Set<string>(), used = new Set<string>();
    const over = async (key: string, files: readonly string[], ms: number, most: number) => {
      used.add(key);
      return this.over(key, files, known, now, ms, most);
    };
    const outside: string[] = [], checkouts = new Map<string, string[]>();
    for (const file of this.files.keys()) {
      const checkout = this.options.checkoutOf(file);
      if (checkout) into(checkouts, checkout, file);
      else outside.push(file);
    }
    const beside = new Map<string, string[]>();
    let moved: ReadonlySet<string> = new Set();
    if (went.length && outside.length) {
      // All of them, or the rest would count as deleted from the new folder.
      if ((await over("", outside, GONE_MS, MAX_MS.other)).length) {
        for (const file of outside) back.add(file);
        for (const folder of went) {
          const identity = await this.identityOf(folder);
          if (identity) this.placed.set(folder, identity);
        }
      }
    } else if (outside.length) {
      const others: string[] = [], withProject: string[] = [], inFolder = new Map<string, string[]>();
      moved = await this.moved(outside, gone);
      for (const file of outside) {
        const [top, name, ...rest] = file.split("/") as [string, ...string[]];
        if (moved.has(file)) deleted.add(file);
        else if (top === "projects" && rest.length) into(beside, `${top}/${name}`, file);
        else if (top !== "projects" && name !== undefined && TOP_FOLDERS.has(top)) into(inFolder, top, file);
        else others.push(file);
      }
      for (const [project, files] of beside) {
        const branches = this.options.checkoutRoots().filter((root) => within(root, project)), isGone = async () => branches.some((root) => this.options.isLeaving(root)) || (await identityOf(this.absolute(project))) === null;
        if (branches.length && !this.projects.has(project) && (await isGone())) {
          this.projects.add(project);
          this.isUnsaved = true;
        }
        for (const file of files) (this.projects.has(project) ? withProject : others).push(file);
      }
      if (withProject.length && (await over("", withProject, GONE_MS, MAX_MS.other)).length) for (const file of withProject) back.add(file);
      if (isFinal) for (const file of [...others, ...[...inFolder.values()].flat()]) deleted.add(file);
      else {
        // Nothing more can go in an empty one. So what goes elsewhere counts.
        for (const [folder, files] of inFolder) for (const file of await over(empty.has(folder) ? "" : folder, files, QUIET_MS, MAX_MS.inFolder)) deleted.add(file);
        const atTop = others.filter((file) => !file.includes("/")), ms = atTop.length > 1 || atTop.includes(".gitignore") ? TOP_MS : QUIET_MS;
        if (others.length) for (const file of await over("", others, ms, MAX_MS.other)) deleted.add(file);
      }
    }
    const atOnce = new Set<string>();
    for (const [checkout, files] of checkouts) {
      const { going, ms } = isFinal ? { going: [], ms: 0 } : await this.goingWith(checkout, files), elsewhere = going.length ? await this.moved(going, gone) : new Set<string>();
      const waiting = new Set(going.filter((file) => !elsewhere.has(file)));
      for (const file of files) if (!waiting.has(file)) {
        deleted.add(file);
        // One that lies elsewhere now was moved there, whatever goes next.
        if (!isFinal && !elsewhere.has(file)) atOnce.add(file);
      }
      if (waiting.size) for (const file of await over(checkout, [...waiting], ms, MAX_MS.other)) deleted.add(file);
    }
    this.atOnce = atOnce;
    for (const key of this.groups.keys()) if (!used.has(key)) this.groups.delete(key);
    for (const project of this.projects) if (!beside.has(project)) {
      this.projects.delete(project);
      this.isUnsaved = true;
    }
    return (this.decided = { deleted, moved, back, went: went.length ? went : [...this.projects] });
  }

  /** What a confirmation would take as deleted now. It decides nothing. */
  async foreseen(gone: ReadonlyMap<string, StatRow | null>, ours: string): Promise<MissingVerdict> {
    const went = gone.size ? (await this.look(ours, gone.keys())).went : [];
    return { ...NOTHING, deleted: new Set([...gone.keys()].filter((file) => !went.length || this.options.checkoutOf(file))), went };
  }
  /** Those of a cycle's deletions that may go with a folder after all: asked once
   * more right before they are published. They wait from now on. */
  async doubted(deleted: readonly string[], ours: string): Promise<string[]> {
    if (!deleted.length) return [];
    const outside: string[] = [], checkouts = new Map<string, string[]>(), doubted = new Set<string>();
    for (const file of deleted) {
      const checkout = this.options.checkoutOf(file);
      if (checkout) into(checkouts, checkout, file);
      else outside.push(file);
    }
    if (outside.length && (await this.look(ours, deleted)).went.length) for (const file of outside) doubted.add(file);
    for (const [checkout, files] of checkouts) {
      const isGone = (await identityOf(this.absolute(checkout))) === null;
      for (const file of isGone ? files : (await this.goingWith(checkout, files.filter((file) => this.atOnce.has(file)))).going) doubted.add(file);
    }
    if (doubted.size) {
      const now = this.now();
      this.files = new Map([...this.files, ...[...doubted].map((file) => [file, now] as const)]);
      this.decided = { ...this.decided, deleted: new Set([...this.decided.deleted].filter((file) => !doubted.has(file))) };
      this.next(now);
    }
    return [...doubted];
  }

  /** The save of this cycle has what it decided, and that somebody deleted the files
   * in `changes`. `disk`: the disk tree it saves, once this cycle wrote that. Answers
   * what the state keeps of all this, if that is new. */
  async saved(changes: readonly Change[], disk: string | null): Promise<string | null> {
    const { deleted, moved, back, went } = this.decided, at = Date.now(), over = new Set([...deleted, ...back]);
    for (const [file] of [...this.returning()]) {
      this.published.delete(file);
      this.isUnsaved = true;
    }
    if (back.size) {
      for (const folder of went) for (const known of [this.projects, this.gone, this.folders]) known.delete(folder);
      this.isUnsaved = true;
    }
    if (disk) await this.learn(disk);
    for (const { path: file, before, after } of changes) {
      if (after || !before || moved.has(file) || this.options.checkoutOf(file)) continue;
      this.published.delete(file);
      this.published.set(file, { entry: before, at });
      this.isUnsaved = true;
    }
    for (const [file, { at: then }] of this.published) {
      if (at - then <= LATELY_MS && then <= at && this.published.size <= LATELY_MOST) continue;
      this.published.delete(file);
      this.isUnsaved = true;
    }
    if (over.size) this.files = new Map([...this.files].filter(([file]) => !over.has(file)));
    this.decided = NOTHING;
    if (!this.isUnsaved) return null;
    this.isUnsaved = false;
    const saved: Saved = { folders: [...this.folders], gone: [...this.gone], projects: [...this.projects], published: [...this.published].map(([file, { entry: { mode, id }, at: then }]) => [file, mode, id, then]) };
    return JSON.stringify(saved);
  }

  /** That save may have failed. */
  notSaved() {
    this.isUnsaved = true;
  }

  /** Those of `files` that waited long enough: nothing else of the group `key` went
   * for `ms`, and none of its folders shrank meanwhile, or `most` is over and not much
   * goes any more. */
  private async over(key: string, files: readonly string[], known: ReadonlyMap<string, number>, now: number, ms: number, most: number): Promise<readonly string[]> {
    const last = this.groups.get(key), isKnown = !!last && files.every((file) => known.has(file));
    let group = last;
    if (!group || !isKnown || now - group.changedAt >= ms) {
      const counts = await this.count(key);
      if (last && isKnown && !shrank(last.counts, counts)) return files;
      group = { changedAt: now, counts, ...pace(last, counts, now) };
    }
    this.groups.set(key, group);
    this.next(group.changedAt + ms);
    return files.filter((file) => {
      const end = this.files.get(file)! + most;
      if (now >= end) return !group.isGoing;
      this.next(end);
      return false;
    });
  }
  private count(key: string) {
    return key ? countFolders(this.absolute(key)) : countWorkspace(this.options.workspaceRoot);
  }
  private next(at: number) {
    this.nextAt = Math.min(this.nextAt, at);
  }

  // ---- The folders at the top -------------------------------------------------

  /** Which of them are gone or others than they were, of those that the disk tree
   * `ours` has something in, and what is missing of that: nobody may have said it
   * of each file. And those without a file (`empty`), of those that `missing` files
   * were in. */
  private async look(ours: string, missing: Iterable<string>): Promise<{ went: string[]; lacks: Set<string>; empty: ReadonlySet<string> }> {
    const had = await this.foldersIn(ours), went: string[] = [], lacks = new Set<string>();
    for (const folder of [...this.folders.keys(), ...this.gone]) if (!had.includes(folder)) {
      this.folders.delete(folder);
      this.gone.delete(folder);
      this.isUnsaved = true;
    }
    for (const folder of had) {
      const identity = await this.identityOf(folder), known = this.folders.get(folder);
      const isAnother = known !== undefined && identity !== null && identity !== UNKNOWN && identity !== known && (this.unreliable.get(folder) ?? 0) < UNRELIABLE;
      if (identity && !isAnother && !this.gone.has(folder)) {
        this.keep(folder, identity);
        continue;
      }
      const inside = await this.missingIn(ours, folder);
      for (const file of inside) lacks.add(file);
      if (identity && !inside.length) {
        if (isAnother) this.unreliable.set(folder, (this.unreliable.get(folder) ?? 0) + 1);
        this.isUnsaved = this.gone.delete(folder) || this.isUnsaved;
        this.keep(folder, identity);
        continue;
      }
      // All others are in the workspace's own.
      for (const one of folder ? [folder] : had) {
        this.isUnsaved ||= !this.gone.has(one);
        this.gone.add(one);
        went.push(one);
      }
      if (!folder) break;
    }
    const { empty, away } = await this.emptied(missing);
    for (const folder of away) {
      this.isUnsaved = true;
      this.gone.add(folder);
      went.push(folder);
    }
    return { went, lacks, empty };
  }
  /** The folders at the top that are there without a file (`empty`), and those that went
   * all the same (`away`). Some tools delete all files first and the folders last
   * (`del /s`, then `rmdir /s`). It looks like somebody who deletes all plans, so it
   * needs more: somebody deletes a checkout, too, or many files in two of these
   * folders. And on Windows, `rmdir /s` leaves a folder with a file that is in use. */
  private async emptied(missing: Iterable<string>): Promise<{ empty: ReadonlySet<string>; away: readonly string[] }> {
    const empty = new Set<string>(), held: string[] = [], files = new Map<string, number>();
    let inCheckouts = 0, all = 0;
    for (const file of missing) {
      const [top, inside] = file.split("/", 2) as [string, string?];
      if (this.options.checkoutOf(file)) inCheckouts++;
      else if (inside !== undefined && top !== "projects" && TOP_FOLDERS.has(top) && !this.gone.has(top)) files.set(top, (files.get(top) ?? 0) + 1);
    }
    for (const [folder, count] of files) {
      const left = await leftIn(this.absolute(folder), HELD.left);
      if (!left?.length) {
        if (!left) continue;
        empty.add(folder);
        all += count;
      } else if (count >= HELD.gone && (await Promise.all(left.map(isInUse))).every(Boolean)) held.push(folder);
    }
    const isMore = empty.size && ((empty.size > 1 && all >= MANY) || inCheckouts >= MANY || held.length || this.options.checkoutRoots().some((root) => this.options.isLeaving(root)));
    return { empty, away: isMore ? [...held, ...empty] : held };
  }
  /** Notes which folder is at each place that nobody knew yet, now that all of `disk`
   * was written: the one that the files came to. Where another one is there, or none,
   * somebody deleted that once more. One that nobody saw being made has to hold all of
   * its files. */
  private async learn(disk: string) {
    for (const folder of await this.foldersIn(disk)) if (!this.folders.has(folder) && !this.gone.has(folder)) {
      const identity = await this.identityOf(folder), placed = this.placed.get(folder);
      if (placed !== undefined && identity !== placed) {
        this.gone.add(folder);
        this.isUnsaved = true;
      } else if (identity && (placed !== undefined || !(await this.missingIn(disk, folder)).length)) this.keep(folder, identity);
    }
  }
  /** The folders at the top that a disk tree has something in, the workspace's own first. */
  private async foldersIn(tree: string): Promise<string[]> {
    const entries = await this.options.objects.tree(tree);
    return entries.length ? ["", ...entries.flatMap(({ name, mode }) => (isDirectoryMode(mode) && TOP_FOLDERS.has(name) ? [name] : []))] : [];
  }
  private keep(folder: string, identity: string) {
    if (identity === UNKNOWN || this.folders.get(folder) === identity) return;
    this.folders.set(folder, identity);
    this.isUnsaved = true;
  }
  /** What `ours` has in `folder` and beside the checkouts, and the disk has not. */
  private async missingIn(ours: string, folder: string): Promise<string[]> {
    const roots = new Set(this.options.checkoutRoots()), { objects } = this.options, files: string[] = [], missing: string[] = [];
    const visit = async (tree: string, at: string): Promise<void> => {
      for (const { name, mode, id } of await objects.tree(tree)) {
        const file = joinPath(at, name);
        if (!at && folder && name !== folder) continue;
        if (!isDirectoryMode(mode)) files.push(file);
        else if (!roots.has(file)) await visit(id, file);
      }
    };
    await visit(ours, "");
    await inTurns(files, async (file) => {
      if (!(await isThere(this.absolute(file))) && !(await this.options.isLeftOut(file))) missing.push(file);
    });
    return missing;
  }

  // ---- Checkouts --------------------------------------------------------------

  /** Those of a checkout's missing files that may go with its folder, and how long
   * nothing else has to go until they don't. */
  private async goingWith(checkout: string, files: readonly string[]): Promise<{ going: readonly string[]; ms: number }> {
    const nothing = { going: [], ms: 0 };
    if (!(await this.mayGo(checkout, files))) return nothing;
    this.options.readIndex(checkout);
    const going: string[] = [];
    for (const file of files) if (!(await this.options.isGits(file))) going.push(file);
    const tops = await this.mayGo(checkout, going);
    return tops ? { going, ms: tops.size > 1 || [...tops.values()].some((isFolder) => isFolder) ? QUIET_MS : SOON_MS } : nothing;
  }
  /** The entries at a checkout's top that are gone with some of `files`, and whether
   * each was a folder. Null: nothing says that somebody deletes the checkout. */
  private async mayGo(checkout: string, files: readonly string[]): Promise<ReadonlyMap<string, boolean> | null> {
    const tops = new Map<string, boolean>(), folders = new Set<string>();
    for (const file of files) {
      const top = joinPath(checkout, file.slice(checkout.length + 1).split("/", 1)[0]!);
      tops.set(top, file !== top);
      folders.add(parentOf(file));
    }
    for (const top of [...tops.keys()]) if (await isThere(this.absolute(top))) tops.delete(top);
    if (tops.size || files.length >= MANY) return tops;
    for (const folder of folders) if (!(await isThere(this.absolute(folder)))) return tops;
    return null;
  }

  /** Those of `files` that lie elsewhere in the workspace now: a move keeps a file's
   * inode and its time. `gone`: what the state has of them. */
  private async moved(files: readonly string[], gone: ReadonlyMap<string, StatRow | null>): Promise<Set<string>> {
    const moved = new Set<string>();
    if (this.arrived.size) for (const file of files) {
      const was = gone.get(file), row = was && this.arrived.get(movedBy(was))?.row;
      if (row && row.path !== file && (await inodeOf(this.absolute(row.path))) === row.ino) moved.add(file);
    }
    return moved;
  }
  private remember(arrived: readonly StatRow[], now: number) {
    for (const row of arrived) {
      this.arrived.delete(movedBy(row));
      this.arrived.set(movedBy(row), { row, at: now });
    }
    for (const [key, { at }] of this.arrived) {
      if (now - at <= ARRIVED_MS && this.arrived.size <= Math.max(ARRIVED_MOST, arrived.length)) break;
      this.arrived.delete(key);
    }
  }

  private identityOf(folder: string): Promise<string | null> {
    // The workspace's own may be a link to another disk.
    return identityOf(this.absolute(folder), !folder);
  }
  private absolute(file: string) {
    return path.join(this.options.workspaceRoot, file);
  }
  private now() {
    return (this.options.now ?? (() => performance.now()))();
  }
}

/** How many entries were there at the last look, and whether much went since the one
 * before (`Group`). */
const pace = (last: Group | undefined, counts: ReadonlyMap<string, number>, now: number): Pick<Group, "seen" | "isGoing"> => {
  if (last && now - last.seen.at < QUIET_MS) return { seen: last.seen, isGoing: last.isGoing };
  let entries = 0;
  for (const count of counts.values()) entries += count;
  return { seen: { at: now, entries }, isGoing: !!last && last.seen.entries - entries >= MUCH };
};
const into = (lists: Map<string, string[]>, key: string, file: string) => {
  const list = lists.get(key);
  if (list) list.push(file);
  else lists.set(key, [file]);
};
const inTurns = async <T>(items: readonly T[], look: (item: T) => Promise<void>) => {
  for (let at = 0; at < items.length; at += AT_ONCE) await Promise.all(items.slice(at, at + AT_ONCE).map(look));
};
const movedBy = (row: StatRow) => `${row.ino}:${row.size}:${row.mtime}`;
const isThere = (file: string) => fs.lstat(file).then(() => true, (error: unknown) => !vanished(error));
/** What is in a folder and those below it beside folders, if that isn't more than `most`.
 * Null: it is more, or can't be looked at. */
const leftIn = async (folder: string, most: number): Promise<string[] | null> => {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch((error: unknown) => (vanished(error) ? [] : null));
  if (!entries) return null;
  const left = entries.flatMap((entry) => (entry.isDirectory() ? [] : [path.join(folder, entry.name)]));
  for (const entry of entries) if (left.length <= most && entry.isDirectory()) {
    const inside = await leftIn(path.join(folder, entry.name), most - left.length);
    if (!inside) return null;
    left.push(...inside);
  }
  return left.length <= most ? left : null;
};
/** Whether Windows wouldn't delete a file now, since a program has it open: it doesn't
 * rename it to its own name, either. */
const isInUse = (file: string) => process.platform === "win32" && fs.rename(file, file).then(() => false, (error: NodeJS.ErrnoException) => error.code === "EBUSY");
const inodeOf = (file: string) => fs.lstat(file, { bigint: true }).then((stat) => String(stat.ino), () => null);

const nameOf = (stat: BigIntStats) => `${stat.ino}:${stat.birthtimeNs}`;
/** What can't be looked at: something is there. */
export const UNKNOWN = "unknown";
/** Which folder is at a place. A new one can get the number of one that was deleted
 * right before, but never its time of birth. Null: there is none, or a link, unless
 * that is followed. */
export async function identityOf(place: string, isFollowed = false): Promise<string | null> {
  try {
    const stat = await (isFollowed ? fs.stat : fs.lstat)(place, { bigint: true });
    return stat.isDirectory() ? nameOf(stat) : null;
  } catch (error) {
    return vanished(error) ? null : UNKNOWN;
  }
}

/** How many entries `top` has, and the folders in it, level by level. Hidden ones come
 * first in each: package managers keep the packages there. `levels`: how many of them
 * count for a folder in `top`, itself included. */
export async function countFolders(top: string, levels: (name: string) => number = () => Infinity): Promise<Map<string, number>> {
  type Level = Array<{ folder: string; below: number }>;
  const counts = new Map<string, number>();
  for (let level: Level = [{ folder: top, below: Infinity }]; level.length && counts.size < MOST_FOLDERS; ) {
    const hidden: Level = [], others: Level = [];
    await inTurns(level.slice(0, MOST_FOLDERS - counts.size), async ({ folder, below }) => {
      const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => null);
      if (!entries) return;
      counts.set(folder, entries.length);
      if (below) for (const entry of entries) if (entry.isDirectory()) (entry.name.startsWith(".") ? hidden : others).push({ folder: path.join(folder, entry.name), below: (folder === top ? levels(entry.name) : below) - 1 });
    });
    level = [...hidden, ...others];
  }
  return counts;
}
/** The same for the workspace's own folder: all of its projects, and of the folders
 * that aren't synchronized what is in them, too. What goes in the others is known. */
export const countWorkspace = (root: string) => countFolders(root, (name) => (name === "projects" ? Infinity : TOP_FOLDERS.has(name) ? 1 : 2));
/** Whether a folder has fewer entries than before. One that is gone shows in the one
 * above it. */
export const shrank = (before: ReadonlyMap<string, number>, now: ReadonlyMap<string, number>) => {
  for (const [folder, count] of before) if ((now.get(folder) ?? count) < count) return true;
  return false;
};
