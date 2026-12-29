import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { blockedByScanner, patiently, removeDirectory, WINDOWS } from "../host-files";
import type { LocalObjectStore } from "./objects";
import { isDirectoryMode, parentOf, type PathEntry } from "./tree";

/**
 * What a virus scanner does to the workspace's files (Windows). It refuses to
 * have a file read, copied or renamed that it takes for a virus, and takes it
 * away, soon after or years later when it learnt more. That must never look
 * like a person's deletion, which deletes the file on every other worker.
 *
 * It judges a file by its content. So what it did to one file is known of
 * every other one with that content, and a file that is gone is looked into by
 * writing its content once more, aside: if the scanner refuses or takes that
 * copy as well, it took the file; if the copy stays, somebody deleted it.
 *
 * Each try is another warning on that computer's screen. So a refused content
 * is written again only after a while, longer each time, unless a person asks
 * for a synchronization.
 */
const REFUSED_MS = 10 * 60_000, REFUSED_MAX_MS = 24 * 60 * 60_000;
/** How long a content that was left alone is not looked into again. */
const CLEAN_MS = 10 * 60_000, CLEAN_KEPT = 10_000;
/** How long a scanner gets to take a copy away that it let be read at first. */
const TAKES_MS = 200;
/** Contents looked into at a time. From LOOKED_INTO on, that goes on only
 * while it finds some: somebody deleted the rest. */
const BATCH = 200, LOOKED_INTO = 1_000;
/** Nor are more bytes than this written aside at once. */
const LOOKED_INTO_BYTES = 256 * 1024 * 1024;

export type ScannerOptions = { store: LocalObjectStore; workspaceRoot: string; staging: string; now?: () => number };
/** A path of this worker's disk tree: what it had there before, and now. */
export type ScannerChange = { path: string; before: PathEntry | null; after: PathEntry | null };

export class VirusScanner {
  /** Contents it refused, by blob, with when each is tried again. */
  private readonly contents = new Map<string, { until: number; waitMs: number }>();
  /** Contents it left alone when they were looked into, with until when that holds. */
  private readonly clean = new Map<string, number>();
  private readonly now: () => number;
  constructor(private readonly options: ScannerOptions) {
    this.now = options.now ?? (() => performance.now());
  }

  /** Whether `id` is not written now, because the scanner refused it lately. */
  refuses(id: string): boolean {
    return (this.contents.get(id)?.until ?? 0) > this.now();
  }
  /** It refused a file with the content `id`, or took it away. */
  refused(id: string): void {
    const known = this.contents.get(id), now = this.now();
    if (known && now < known.until) return;
    const waitMs = known ? Math.min(known.waitMs * 6, REFUSED_MAX_MS) : REFUSED_MS;
    this.contents.set(id, { until: now + waitMs, waitMs });
    this.clean.delete(id);
  }
  /** A file with the content `id` can be read. */
  accepted(id: string): void {
    this.contents.delete(id);
  }
  /** Tries every refused content again with the next cycle. */
  tryAgain(): void {
    for (const known of this.contents.values()) known.until = 0;
  }
  /** In how many ms the first of `ids` may be tried again (null: it refuses none of them). */
  nextTry(ids: Iterable<string>): number | null {
    let next: number | null = null;
    for (const id of ids) {
      const known = this.contents.get(id);
      if (known && (next === null || known.until < next)) next = known.until;
    }
    return next === null ? null : Math.max(0, next - this.now());
  }

  /** The files among `changes` that are gone because the scanner took them
   * (`taken`), and those where nobody can tell for now (`unknown`). It never
   * takes a folder: a file whose folder is gone too was deleted. `blocked`: the
   * files that it refused to have read right before. */
  async took(changes: readonly ScannerChange[], blocked: ReadonlySet<string>): Promise<{ taken: Set<string>; unknown: Set<string> }> {
    const taken = new Set<string>(), unknown = new Set<string>(), gone = new Map<string, string[]>(), here = new Set<string>(), folders = new Map<string, Promise<boolean>>();
    const isThere = (folder: string) => {
      let there = folders.get(folder);
      if (!there) folders.set(folder, (there = fs.lstat(path.join(this.options.workspaceRoot, folder)).then((stat) => stat.isDirectory(), () => false)));
      return there;
    };
    for (const { after } of changes) if (after) here.add(after.id);
    for (const { path: file, before, after } of changes) {
      if (after || !before || isDirectoryMode(before.mode) || !(await isThere(parentOf(file)))) continue;
      if (blocked.has(file)) taken.add(file);
      // One that is somewhere else now was moved, and could be read there.
      else if (!here.has(before.id)) gone.set(before.id, [...(gone.get(before.id) ?? []), file]);
    }
    const now = this.now(), open = [...gone.keys()].filter((id) => !this.contents.has(id) && !((this.clean.get(id) ?? 0) > now));
    for (let at = 0, found = 0; at < open.length && (at < LOOKED_INTO || found); at += BATCH) {
      const batch = open.slice(at, at + BATCH), said = await this.lookInto(batch.map((id) => [id, gone.get(id)![0]!]));
      found = 0;
      for (const id of batch) {
        const answer = said.get(id);
        if (answer === "refused") {
          this.refused(id);
          found++;
        } else if (answer === "busy") for (const file of gone.get(id)!) unknown.add(file);
        else this.clean.set(id, now + CLEAN_MS);
      }
    }
    for (const id of this.clean.keys()) {
      if (this.clean.size <= CLEAN_KEPT) break;
      this.clean.delete(id);
    }
    for (const [id, files] of gone) if (this.contents.has(id)) for (const file of files) taken.add(file);
    return { taken, unknown };
  }

  /** Writes each content aside, under its file's name, and answers those that
   * the scanner refused or took away, and those that some program keeps to
   * itself, so that nobody can tell. */
  private async lookInto(contents: ReadonlyArray<readonly [id: string, file: string]>): Promise<Map<string, "refused" | "busy">> {
    const { store, staging } = this.options, said = new Map<string, "refused" | "busy">(), copies: Array<[id: string, copy: string]> = [];
    const directory = path.join(staging, `look-${randomBytes(8).toString("hex")}`);
    let room = LOOKED_INTO_BYTES;
    const check = () => Promise.all(copies.map(async ([id, copy]) => {
      if (said.get(id) === "refused") return;
      const answer = await askScanner(copy);
      if (answer === "free") said.delete(id);
      else said.set(id, answer);
    }));
    try {
      await fs.mkdir(directory, { mode: 0o700 });
      await Promise.all(contents.map(async ([id, file], index) => {
        const copy = path.join(directory, `${index}-${path.posix.basename(file)}`);
        try {
          const size = await store.size(id);
          if (size > room) return;
          room -= size;
          await store.blobToFile(id, copy, { mode: 0o600 });
          copies.push([id, copy]);
        } catch (error) {
          if (await isRefusal(error, copy)) said.set(id, "refused");
        }
      }));
      await check();
      if (copies.some(([id]) => !said.has(id))) await new Promise((resolve) => setTimeout(resolve, TAKES_MS));
      await check();
    } catch {
      // No room on the disk, for one: what is gone counts as deleted, as it does elsewhere.
    } finally {
      await removeDirectory(directory, { force: true }).catch(() => undefined);
    }
    return said;
  }
}

/** Opens the new file `file`, as whoever opens it next does. A scanner judges a
 * file when it is closed, and says then that it refuses it, or took it away
 * already. "busy": some program keeps it to itself, for `patienceMs` at least
 * (a second). */
export async function askScanner(file: string, patienceMs?: number): Promise<"free" | "refused" | "busy"> {
  try {
    // A refusal lasts: only another program's file is waited for.
    const refusal = await patiently(async () => {
      const handle = await fs.open(file, "r").catch((error: unknown) => {
        if (blockedByScanner(error)) return null;
        throw error;
      });
      if (!handle) return true;
      try {
        await handle.read(Buffer.alloc(1), 0, 1, 0);
        return false;
      } finally {
        await handle.close();
      }
    }, patienceMs);
    return refusal ? "refused" : "free";
  } catch (error) {
    return (await isRefusal(error, file)) ? "refused" : "busy";
  }
}
/** Whether a scanner refuses the new file `file`. */
export const refusesFile = async (file: string) => (await askScanner(file)) === "refused";
/** Whether making or using the new file `file` failed because of a scanner: it
 * refuses it, or took it out of its folder. */
export async function isRefusal(error: unknown, file: string): Promise<boolean> {
  if (!WINDOWS || (error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return blockedByScanner(error);
  const there = (at: string) => fs.lstat(at).then(() => true, () => false);
  return !(await there(file)) && (await there(path.dirname(file)));
}
