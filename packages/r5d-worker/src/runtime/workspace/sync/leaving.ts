/**
 * Checkouts whose folder somebody moves or deletes on this computer.
 *
 * Which branches there are is the server's to say, so what goes with such a
 * folder is not deleted for the other workers (`wentWithCheckout` in `ours.ts`).
 * The checkout takes no part in the cycles until that is over:
 *
 * - The folder is gone, and nothing else in the workspace goes any more: this
 *   worker holds that checkout no longer, and gets it from the snapshot again, as
 *   a new worker would.
 * - All of its files are there again, and its `.git`: somebody moved it back.
 *   Where only the `.git` is missing for a minute, the host sets Git up again
 *   (`whole`).
 * - Its `.git` is there again, and for a minute no other file came: the ones
 *   that are missing are written again.
 * - A repository of its own is there (`git init`): somebody began something new
 *   in the folder, and means what is gone to be gone.
 * - Only a part of it is gone, and no more goes for an hour: somebody gave the
 *   move up. The same as gone, and what is left there is merged.
 *
 * A folder that goes to another drive goes file by file, `.git` among the
 * first, and it can take many minutes. So a checkout is leaving once its `.git`
 * is missing. (Without it nobody knows what `info/exclude` keeps here, either.)
 * `rm -rf` may come to `.git` last. What it deleted before that was
 * synchronized: deletions are remembered for a while (`noteChanges`), and come
 * back with the rest. Only for the checkout's own `.gitignore` that would be too
 * late (`mayHaveBegun`).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { CHECKOUT_LEAVING_CODE, partMovedText } from "@ricsam/r5d-api/worker-state";
import { WorkspaceError } from "../contracts";
import { vanished } from "./looks";
import { countWorkspace, GONE_MS, shrank } from "./missing";
import type { LocalObjectStore } from "./objects";
import { entryAt, isDirectoryMode, joinPath, parentOf, type FileEntry } from "./tree";

/** How long no more of its files has to go, or come, until nobody moves it any
 * more: without its `.git`, and with it. The former is long, since a single file
 * can take minutes, and a question on the screen waits for its answer. */
const STILL_MS = { part: 60 * 60_000, back: 60_000, others: 10 * 60_000 };
/** How long a deletion in a checkout is remembered: `rm -rf` can be busy with a
 * large ignored folder for long. Less where something was made or edited there
 * since (`edited`), for then somebody works on. Not at once, since a program that
 * still runs in a folder that goes does the same. */
const LATELY_MS = { quiet: 60 * 60_000, edited: 5 * 60_000 };
/** The time between two looks at one that is leaving, longer the longer nothing
 * changed. Events of the watcher start one sooner. */
const LOOK_MS = { first: 3_000, max: 60_000 };
/** How long nothing has to change in a checkout whose `.gitignore` is gone before
 * that is passed on, and the longest wait for it. */
const BEGUN_MS = { quiet: 10_000, max: 120_000 };

/** What happened in a checkout right before its folder went: the files deleted
 * there, with what they held, and those that only a deleted `.gitignore` had
 * kept out until then. By their paths in the checkout. */
export type Lately = { deleted: ReadonlyMap<string, FileEntry>; uncovered: ReadonlySet<string> };
type Leaving = {
  /** When it was noticed. */
  at: string;
  /** How many of its files and folders were missing at the last look, and since when. */
  missing: number;
  since: number;
  lookedAt: number;
  /** Since when nothing is at its place, and how many entries the workspace's
   * folders had then: it doesn't come back while others still go. */
  goneAt: number | null;
  counts: ReadonlyMap<string, number> | null;
  lately: Lately;
};
export type LeavingLook = {
  /** The checkouts that take no part in this cycle; `fresh`: since this look. */
  leaving: string[];
  fresh: string[];
  /** Nor do these, which may turn out to be leaving. */
  waiting: string[];
  /** Those this worker holds no longer, or lacks files and folders of
   * (`missing`: the folder itself is there). */
  lost: Array<{ directory: string; missing: string[] | null; lately: Lately }>;
  /** Those that are whole again, and those with a repository of their own. */
  back: string[];
  renewed: string[];
  /** Those of which nothing is missing but the `.git`, for a minute. */
  whole: string[];
};
type Change = { path: string; before: FileEntry | null; after: FileEntry | null };

/** The refusal of a publication that is about a checkout that is leaving. */
export const checkoutLeaving = (directory: string) =>
  new WorkspaceError(CHECKOUT_LEAVING_CODE, `Nothing in ${JSON.stringify(directory)} is synchronized now. ${partMovedText("the folder", "this worker")}`, true);

export class LeavingCheckouts {
  private readonly leaving = new Map<string, Leaving>();
  /** By their paths in the checkout. */
  private readonly lately = new Map<string, { deleted: Map<string, { entry: FileEntry; at: number }>; uncovered: Set<string>; editedAt: number }>();
  private readonly begun = new Map<string, { since: number; changedAt: number; left: number }>();
  constructor(private readonly options: {
    workspaceRoot: string;
    objects: LocalObjectStore;
    /** Whether this worker does not synchronize a path, so its absence says nothing. */
    isLeftOut: (path: string, isDirectory: boolean) => Promise<boolean>;
    now?: () => number;
  }) {}

  directories(): string[] {
    return [...this.leaving.keys()].sort();
  }
  has(directory: string): boolean {
    return this.leaving.has(directory);
  }
  /** Whether it takes no part yet, since it may turn out to be leaving. */
  mayBe(directory: string): boolean {
    return this.begun.has(directory);
  }
  /** Whether nothing but the `.git` of one that is leaving is missing, for a minute. */
  isWhole(directory: string): boolean {
    const known = this.leaving.get(directory);
    return !!known && !known.missing && known.goneAt === null && this.now() - known.since >= STILL_MS.back;
  }
  /** Those from which nothing went, and to which nothing came, for `ms`, and
   * since when they take no part. */
  still(ms: number): Array<{ directory: string; since: string }> {
    return [...this.leaving].flatMap(([directory, { at, since, goneAt }]) => (goneAt === null && this.now() - since >= ms ? [{ directory, since: at }] : []));
  }
  /** The server moved the checkout `from` to `to`, and its folder followed. */
  moved(from: string, to: string) {
    const lately = this.lately.get(from);
    this.lately.delete(from);
    if (lately) this.lately.set(to, lately);
  }
  /** Forgets those that `holds` doesn't name any more. */
  keepOnly(holds: { has(directory: string): boolean }) {
    for (const known of [this.leaving, this.begun, this.lately]) for (const directory of known.keys()) if (!holds.has(directory)) known.delete(directory);
  }
  /** What `ours` has in `directory` and `place` has not, by its path in
   * `directory`. Null where nothing of it is there, or the repository of
   * somebody's own. */
  async missingAt(ours: string, directory: string, place: string): Promise<string[] | null> {
    const entry = await entryAt(this.options.objects, ours, directory);
    if (!entry || !isDirectoryMode(entry.mode) || (await this.placeOf(place)) !== "folder" || (await this.gitOf(place)) === "repository") return null;
    const names = new Set((await fs.readdir(this.absolute(place))).map(asSnapshot));
    if (!(await this.options.objects.tree(entry.id)).some(({ name }) => names.has(name))) return null;
    return (await this.missingIn(entry.id, place)).map((file) => `${directory}${file.slice(place.length)}`);
  }
  /** What keeps the checkout at `directory` from joining what lies at `place`:
   * a name that is in both, or `""` where that is no folder, or somebody's own
   * repository. Null: nothing does. */
  async inBoth(directory: string, place: string): Promise<string | null> {
    if ((await this.inTheWay(place)) !== null) return "";
    for (const name of await fs.readdir(this.absolute(directory))) if (await this.isThere(joinPath(place, name))) return name;
    return (await this.gitOf(place)) ? "" : null;
  }
  /** Whether no name is both at `directory` and at `place`, and each file of the
   * checkout (`ours`) is at one of them. */
  async isBetween(ours: string | null, directory: string, place: string): Promise<boolean> {
    if ((await this.inTheWay(directory)) !== null || (await this.inTheWay(place)) !== null) return false;
    for (const name of await fs.readdir(this.absolute(directory))) if (await this.isThere(joinPath(place, name))) return false;
    for (const file of ours === null ? [] : await this.missing(ours, directory)) if (!(await this.isThere(`${place}${file.slice(directory.length)}`))) return false;
    return true;
  }
  /** Whether something of the checkout lies at `place` that is missing in `directory`. */
  async isSpread(ours: string, directory: string, place: string): Promise<boolean> {
    for (const file of await this.missing(ours, directory)) if (await this.isThere(`${place}${file.slice(directory.length)}`)) return true;
    return false;
  }
  /** Whether a `.git` of any kind is there. */
  async hasGit(directory: string): Promise<boolean> {
    return (await this.gitOf(directory)) !== null;
  }
  /** Whether nothing is at a checkout's place, or only an empty folder. */
  async isGone(directory: string): Promise<boolean> {
    return (await this.placeOf(directory)) === "gone";
  }
  /** What lies in the place of a checkout's folder, or of one above it, and is
   * no folder: a link or a file. */
  async inTheWay(directory: string): Promise<string | null> {
    let at = "";
    for (const name of directory.split("/")) {
      at = joinPath(at, name);
      const stat = await fs.lstat(this.absolute(at)).catch((error: unknown) => {
        if (vanished(error)) return null;
        throw error;
      });
      if (!stat?.isDirectory()) return stat && at;
    }
    return null;
  }
  /** A cycle's own read of the disk met one (`OursResult.leaving`). */
  async note(directory: string, ours: string) {
    if (!this.leaving.has(directory)) this.leaving.set(directory, this.first(await this.wentBefore(directory, ours)));
  }
  /** How long until the next look is due, or null. */
  wait(): number | null {
    const now = this.now(), waits = [...this.leaving.values()].map(({ goneAt, since, missing }) => (goneAt !== null ? goneAt + GONE_MS - now : Math.max(LOOK_MS.first, Math.min(LOOK_MS.max, (now - since) / 4, missing || now - since >= STILL_MS.back ? Infinity : since + STILL_MS.back - now))));
    if (this.begun.size) waits.push(LOOK_MS.first);
    return waits.length ? Math.max(0, Math.min(...waits)) : null;
  }

  /** Looks at the checkouts a cycle reads (`directories`), and at those that
   * were leaving. `ours`: what the disk held before; `withGit`: the ones that
   * have to have a `.git`; `asked`: somebody waits for all that is on the disk now.
   * Something that can't be looked at stays as it was. */
  async look(directories: Iterable<string>, ours: string, withGit: ReadonlySet<string>, asked = false): Promise<LeavingLook> {
    const result: LeavingLook = { leaving: [], fresh: [], waiting: [], lost: [], back: [], renewed: [], whole: [] };
    let counted: Promise<ReadonlyMap<string, number>> | null = null;
    const count = () => (counted ??= countWorkspace(this.options.workspaceRoot));
    for (const directory of new Set([...this.leaving.keys(), ...this.begun.keys(), ...directories])) {
      const known = this.leaving.get(directory), place = await this.placeOf(directory), now = this.now();
      if (place === "other") {
        this.leaving.delete(directory);
        this.begun.delete(directory);
        continue;
      }
      if (!known && place === "unknown") continue;
      const git = place === "folder" ? await this.gitOf(directory) : null, hasGit = !!git || !withGit.has(directory);
      if (known && git === "repository") {
        this.leaving.delete(directory);
        result.renewed.push(directory);
        continue;
      }
      if (!known && place === "folder" && hasGit) {
        if (!asked && (await this.mayHaveBegun(directory, ours))) result.waiting.push(directory);
        else this.begun.delete(directory);
        continue;
      }
      this.begun.delete(directory);
      // While files go, an event starts cycle after cycle.
      if (known && (place === "unknown" || (place === "folder" && (known.missing || !hasGit) && now - known.lookedAt < LOOK_MS.first))) {
        known.goneAt = null;
        result.leaving.push(directory);
        continue;
      }
      const missing = await this.missing(ours, directory), lately = known?.lately ?? (await this.wentBefore(directory, ours));
      if (!missing.length && (place === "folder" ? hasGit : !lately.deleted.size)) {
        if (known) result.back.push(directory);
        this.leaving.delete(directory);
        continue;
      }
      const entry = known ?? this.first(lately);
      if (!known) result.fresh.push(directory);
      this.leaving.set(directory, entry);
      if (entry.missing !== missing.length) Object.assign(entry, { missing: missing.length, since: now });
      entry.lookedAt = now;
      if (place !== "gone") entry.goneAt = null;
      else if (entry.goneAt === null) Object.assign(entry, { goneAt: now, counts: await count() });
      else if (now - entry.goneAt >= GONE_MS && now - entry.since < STILL_MS.others) {
        const counts = await count();
        if (shrank(entry.counts!, counts)) Object.assign(entry, { goneAt: now, counts });
      }
      if (entry.goneAt !== null ? now - entry.goneAt >= GONE_MS : missing.length && now - entry.since >= (hasGit ? STILL_MS.back : STILL_MS.part)) {
        this.leaving.delete(directory);
        this.lately.delete(directory);
        result.lost.push({ directory, missing: entry.goneAt === null ? missing : null, lately });
      } else {
        result.leaving.push(directory);
        if (this.isWhole(directory)) result.whole.push(directory);
      }
    }
    return result;
  }

  /** Remembers what a cycle found deleted in the checkouts, and when something
   * was made or edited there: not one of the files that only a `.gitignore`
   * deleted before had kept out. */
  noteChanges(changes: readonly Change[], checkoutOf: (path: string) => string | null) {
    const now = this.now(), made: Array<[string, string]> = [];
    const edited = (directory: string) => {
      const lately = this.lately.get(directory);
      if (lately) lately.editedAt = now;
    };
    for (const { path: file, before, after } of changes) {
      const directory = checkoutOf(file);
      // What is in the place of a checkout's folder is none of its files.
      if (!directory || file === directory) continue;
      const inside = file.slice(directory.length + 1);
      if (after && before) edited(directory);
      else if (after) made.push([directory, inside]);
      else if (before) {
        const lately = this.lately.get(directory) ?? { deleted: new Map(), uncovered: new Set<string>(), editedAt: -Infinity };
        lately.deleted.set(inside, { entry: before, at: now });
        this.lately.set(directory, lately);
      }
    }
    for (const [directory, file] of made) {
      const lately = this.lately.get(directory);
      let above = parentOf(file);
      while (above && !lately?.deleted.has(joinPath(above, ".gitignore"))) above = parentOf(above);
      if (lately?.deleted.has(joinPath(above, ".gitignore"))) lately.uncovered.add(file);
      else edited(directory);
    }
    for (const [directory, { deleted, editedAt }] of this.lately) {
      for (const [file, { at }] of deleted) if (this.isLongAgo(at, editedAt)) deleted.delete(file);
      if (!deleted.size) this.lately.delete(directory);
    }
  }
  private isLongAgo(at: number, editedAt: number): boolean {
    return this.now() - at > (editedAt > at ? LATELY_MS.edited : LATELY_MS.quiet);
  }
  /** The contents that may come back, which the local store has to keep. */
  *contents(): Generator<string> {
    for (const { deleted } of this.lately.values()) for (const { entry } of deleted.values()) yield entry.id;
    for (const { lately } of this.leaving.values()) for (const { id } of lately.deleted.values()) yield id;
  }

  private now() {
    return (this.options.now ?? (() => performance.now()))();
  }
  private first(lately: Lately): Leaving {
    return { at: new Date().toISOString(), missing: 0, since: this.now(), lookedAt: -Infinity, goneAt: null, counts: null, lately };
  }
  /** What went of a checkout before its `.git`, as far as nobody may have meant
   * just that: `rm -rf` takes the files and folders at the checkout's top one
   * after the other, so nothing of theirs is left in `ours`. */
  private async wentBefore(directory: string, ours: string): Promise<Lately> {
    const known = this.lately.get(directory), deleted = new Map<string, FileEntry>();
    if (!known) return { deleted, uncovered: new Set() };
    const entry = await entryAt(this.options.objects, ours, directory);
    const tops = new Set((entry && isDirectoryMode(entry.mode) ? await this.options.objects.tree(entry.id) : []).map(({ name }) => name));
    for (const [file, { entry, at }] of known.deleted) if (!this.isLongAgo(at, known.editedAt) && !tops.has(file.split("/", 1)[0]!)) deleted.set(file, entry);
    return { deleted, uncovered: new Set(known.uncovered) };
  }
  /** Whether somebody may have begun to delete the checkout: its `.gitignore` is
   * gone, and things went there within the last seconds. Passed on, that brings
   * the ignored folders of every worker to light, and theirs would stop for all
   * that new content. */
  private async mayHaveBegun(directory: string, ours: string): Promise<boolean> {
    const file = `${directory}/.gitignore`;
    if ((await this.isThere(file)) || !(await entryAt(this.options.objects, ours, file)) || (await this.options.isLeftOut(file, false))) return false;
    // Three levels show a folder of packages shrink.
    const now = this.now(), left = await countEntries(this.absolute(directory), 3), begun = this.begun.get(directory) ?? { since: now, changedAt: now, left };
    if (begun.left !== left) Object.assign(begun, { left, changedAt: now });
    this.begun.set(directory, begun);
    return now - begun.changedAt < BEGUN_MS.quiet && now - begun.since < BEGUN_MS.max;
  }
  private absolute(file: string) {
    return path.join(this.options.workspaceRoot, file);
  }
  private isThere(file: string): Promise<boolean> {
    return fs.lstat(this.absolute(file)).then(() => true, (error: unknown) => !vanished(error));
  }
  /** What is the `.git` in a checkout's folder: the `pointer` to a worktree that
   * each checkout has, or a repository. Null: there is none. */
  private gitOf(directory: string): Promise<"pointer" | "repository" | null> {
    return fs.lstat(this.absolute(`${directory}/.git`)).then((stat) => (stat.isDirectory() ? "repository" : "pointer"), (error: unknown) => (vanished(error) ? null : "pointer"));
  }
  /** What is at a checkout's place: its folder, nothing (also an empty folder),
   * something else there or in the place of a folder above it (`other`), or
   * nobody can tell. */
  private async placeOf(directory: string): Promise<"folder" | "gone" | "other" | "unknown"> {
    for (let at = directory; ; at = parentOf(at)) {
      try {
        if (!(await fs.lstat(this.absolute(at))).isDirectory()) return "other";
        if (at !== directory) return "gone";
        return (await fs.readdir(this.absolute(directory))).length ? "folder" : "gone";
      } catch (error) {
        if (!vanished(error)) return "unknown";
      }
      // Without the workspace's own folder nothing says what became of it.
      if (!at) return "unknown";
    }
  }
  /** What `ours` has in `directory` and the disk has not: files, and folders
   * that are gone whole. One that can't be read lacks nothing. */
  private async missing(ours: string, directory: string): Promise<string[]> {
    const entry = await entryAt(this.options.objects, ours, directory);
    return entry && isDirectoryMode(entry.mode) ? this.missingIn(entry.id, directory) : [];
  }
  private async missingIn(id: string, directory: string): Promise<string[]> {
    const names = await fs.readdir(this.absolute(directory)).then((found) => new Set(found.map(asSnapshot)), (error: unknown) => (vanished(error) ? new Set<string>() : null)), found: string[] = [];
    if (!names) return found;
    for (const entry of await this.options.objects.tree(id)) {
      const file = joinPath(directory, entry.name), isDirectory = isDirectoryMode(entry.mode);
      if (names.has(entry.name)) {
        if (isDirectory) found.push(...(await this.missingIn(entry.id, file)));
      } else if (!(await this.options.isLeftOut(file, isDirectory))) found.push(file);
    }
    return found;
  }
}

/** A name on the disk as the snapshot has it: composed, where macOS lists `ä`
 * as two characters. */
export const asSnapshot = (name: string) => (process.platform === "darwin" ? name.normalize("NFC") : name);

async function countEntries(directory: string, levels: number): Promise<number> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  let count = entries.length;
  if (levels > 1) for (const entry of entries) if (entry.isDirectory()) count += await countEntries(path.join(directory, entry.name), levels - 1);
  return count;
}
