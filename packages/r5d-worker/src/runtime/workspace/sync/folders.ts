import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { removeDirectory, renameDirectory, WINDOWS } from "../host-files";
import type { DiskRules } from "./disk-rules";
import { flushDrive, inBackground, syncFilesystem } from "./durable";
import { DISK_FULL, REFUSED, STAT_FIELDS, type FolderAnswer, type FolderFailure, type FolderJob, type FolderThreadData } from "./folder-thread";
import type { FileMode } from "./format";
import { passesOn } from "./inherited";
import type { LocalObjectStore } from "./objects";
import { isRefusal, refusesFile, type VirusScanner } from "./scanner";
import type { StatRow } from "./state";
import { parentOf, type FileEntry } from "./tree";

/**
 * Whole folders that are not on the disk yet: a worker's first copy, a new
 * branch's checkout, a reset. Each is made aside, in the apply step's private
 * staging directory, and then renamed into place (`placeFolders`). Nothing
 * can be overwritten there and nobody else changes anything there, so a file
 * needs none of the looks one in its place needs.
 *
 * - **Each content is unpacked once,** however many folders hold it. Its
 *   files are made one after another: the first is written, each other one
 *   cloned from it where the file system clones (APFS, btrfs, XFS), else
 *   written from memory, or copied by the system (Windows). On macOS a folder
 *   much like another one is cloned from it whole (`likenesses`).
 * - **In threads** (`folder-thread.ts`), synchronously: the event loop only
 *   hands out the work.
 * - **The disk has them later:** `flushWorkspace` waits for that in the
 *   background, and the engine's state says meanwhile what a power failure
 *   could take (`unflushed`).
 */

const THREAD_ENTRYPOINT = new URL(`./folder-thread${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url);
/** More threads than this were slower on every system: they wait for each
 * other in the file system. */
const MAX_THREADS = 4;
/** Files a thread makes, or flushes, for one message. */
const JOB_FILES = 400;
/** Jobs a thread has waiting, so that it never waits for the event loop. */
const JOBS_WAITING = 2;
/** For fewer files than this, starting threads costs more than it spares. */
const WORTH_THREADS = 64;
/** For this many, a move from the staging directory is tried first. */
const WORTH_A_TRY = 5_000;
/** Windows: how long one call waits, in all, for programs that have a file of
 * a folder open (a virus scanner, the indexer), which keeps the folder from
 * being renamed, and for one folder. */
const HELD_MS = 30_000;
const HELD_FOLDER_MS = 1_000;
/** How long ago a file has to have changed for its timestamps to tell any
 * later change: on a file system that keeps whole seconds, and on one that
 * keeps fractions, whose clock moves every few milliseconds. */
const COARSE_NS = 2_000_000_000n;
const FINE_NS = 50_000_000n;
/** The files that decide what beneath their directory is synchronized. */
const RULE_FILE = /(^|\/)\.git(ignore|attributes)$/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---- Into place --------------------------------------------------------------

/** A file or link of a folder, by its workspace path. */
export type FolderFile = { path: string; to: FileEntry };
export type PlaceFolders = {
  store: LocalObjectStore;
  workspaceRoot: string;
  staging: string;
  /** Folders the disk does not hold, each with everything that goes into it. */
  folders: ReadonlyMap<string, readonly FolderFile[]>;
  /** The checkout roots. One that is an empty directory counts as not there:
   * a checkout registered before its files came. */
  roots: ReadonlySet<string>;
  /** Makes a directory with those above it, through real directories only: whether it is there. */
  makeDirectory: (directory: string) => Promise<boolean>;
  now: () => bigint;
  rules: DiskRules;
  /** What a virus scanner refused so far, and does now. */
  scanner?: VirusScanner | null;
  /** Takes the folders and the stat rows of their files before any of them is
   * moved into place, and answers once both are durable. */
  record: (folders: Iterable<{ path: string; rows: StatRow[] }>) => Promise<void>;
  /** Whether waiting for coarse timestamps is worth it (`settled`). */
  firstCopy: boolean;
  /** Called right before a folder is moved into its place, and right after
   * (`placed`). `rules`: its files that decide what is synchronized. */
  onFolder: (folder: { path: string; files: number; rules: string[] }, placed: boolean) => void;
  halted?: () => boolean;
  log?: (line: string) => void;
};

/**
 * Makes folders whole in the staging directory and renames them into place,
 * where still nothing is. Answers the folders placed, with how many files that
 * makes, and the files left to write one by one: those of folders that
 * something kept from it, whatever it was, and those that a virus scanner
 * refuses.
 */
export async function placeFolders(input: PlaceFolders): Promise<{ placed: string[]; files: number; left: FolderFile[] }> {
  const placed: string[] = [], left: FolderFile[] = [], problems = new Map<string, string[]>();
  let count = 0;
  type Folder = readonly [string, readonly FolderFile[]];
  const leave = ([folder, files]: Folder, problem?: string) => {
    for (const file of files) left.push(file);
    if (problem) problems.set(problem, [...(problems.get(problem) ?? []), folder]);
  };
  const absolute = (file: string) => path.join(input.workspaceRoot, file);
  const all: Folder[] = [...input.folders].filter(([, files]) => files.length), wanted: Folder[] = [];
  const wantedFiles = all.reduce((sum, [, files]) => sum + files.length, 0);
  const staging = wantedFiles >= WORTH_THREADS ? await fs.lstat(input.staging).catch(() => null) : null;
  const like = staging && { device: staging.dev, passesOn: await passesOn(input.staging, staging) };
  for (const folder of all) {
    const problem = like && (await movesChanged(input, like, folder[0]));
    if (like && !problem) wanted.push(folder);
    else leave(folder, problem ?? undefined);
  }
  const into = path.join(input.staging, randomBytes(8).toString("hex"));
  try {
    if (!wanted.length) return { placed, files: count, left };
    await fs.mkdir(into, { mode: 0o700 });
    if (wantedFiles >= WORTH_A_TRY) {
      const problem = await cannotMove(input, into, wanted[0]![0]);
      if (problem) {
        for (const folder of wanted) leave(folder, problem);
        return { placed, files: count, left };
      }
    }
    const made = await makeFolders({
      store: input.store, into, linksAsFiles: !input.rules.symbolicLinks, scanner: input.scanner, halted: input.halted,
      folders: wanted.map(([folder, files]) => ({ files: files.map(({ path: file, to }) => ({ path: file.slice(folder.length + 1), mode: to.mode, id: to.id })) })),
    });
    const verified = await settled(made, input.now, input.firstCopy);
    await input.record((function* () {
      for (const [index, folder] of made.entries()) {
        if ("failed" in folder) continue;
        const [target, files] = wanted[index]!, { stats, refused } = folder;
        yield {
          path: target,
          rows: files.flatMap(({ path: file, to }, position): StatRow[] => {
            const at = position * STAT_FIELDS;
            if (refused?.has(position)) return [];
            return [{ path: file, size: Number(stats[at]!), mtime: String(stats[at + 1]!), ctime: String(stats[at + 2]!), ino: String(BigInt.asUintN(64, stats[at + 3]!)), mode: to.mode, id: to.id, verified }];
          }),
        };
      }
    })());
    let patience = HELD_MS;
    for (const [index, folder] of made.entries()) {
      const [target, files] = wanted[index]!;
      if ("failed" in folder) {
        leave(wanted[index]!, folder.failed);
        continue;
      }
      if (!(await input.makeDirectory(parentOf(target))) || !(await isFree(absolute(target), input.roots.has(target)))) {
        leave(wanted[index]!, "something is in its place");
        continue;
      }
      const refused = [...(folder.refused ?? [])].map((position) => files[position]!), there = files.length - refused.length;
      const placing = { path: target, files: there, rules: files.flatMap((file) => (RULE_FILE.test(file.path) ? [file.path] : [])) };
      input.onFolder(placing, false);
      const started = performance.now(), problem = await moveInto(folder.directory, absolute(target), Math.min(HELD_FOLDER_MS, patience)).then(() => null, messageOf);
      patience = Math.max(0, patience - (performance.now() - started));
      if (problem !== null) {
        leave(wanted[index]!, problem);
        continue;
      }
      input.onFolder(placing, true);
      placed.push(target);
      count += there;
      for (const file of refused) left.push(file);
    }
    return { placed, files: count, left };
  } finally {
    for (const [problem, targets] of [...problems].slice(0, 5)) input.log?.(`${JSON.stringify(targets[0])}${targets.length > 1 ? ` and ${targets.length - 1} other folder${targets.length === 2 ? "" : "s"}` : ""} written file by file: ${problem}`);
    // A worker that stops leaves them to its next start.
    if (!input.halted?.()) await removeDirectory(into, { force: true }).catch(() => undefined);
  }
}

/** Whether nothing is at `absolute`, or for a checkout an empty directory. */
export async function isFree(absolute: string, checkout: boolean): Promise<boolean> {
  try {
    return (await fs.lstat(absolute)).isDirectory() && checkout && !(await fs.readdir(absolute)).length;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Renames the directory `from` to `to`, where nothing is or an empty
 * directory, whose mode it takes over. No system replaces one that holds
 * anything. */
async function moveInto(from: string, to: string, patienceMs: number): Promise<void> {
  const there = await fs.lstat(to).catch(() => null);
  if (there && WINDOWS) await fs.rmdir(to);
  else if (there) await fs.chmod(from, there.mode & 0o7777);
  await renameDirectory(from, to, patienceMs);
}

/** Why a folder made in the staging directory and moved to `folder` is not
 * like one made in its place: null when it is, on the same file system and
 * where the directory above it passes on the same. */
async function movesChanged(input: PlaceFolders, staging: { device: number; passesOn: string }, folder: string): Promise<string | null> {
  for (let above = parentOf(folder); ; above = parentOf(above)) {
    const directory = path.join(input.workspaceRoot, above), stat = await fs.lstat(directory).catch(() => null);
    if (stat && !stat.isDirectory()) return "something is above its place";
    if (stat && stat.dev !== staging.device) return "its place is on another file system than the worker's state";
    if (stat) return (await passesOn(directory, stat)) === staging.passesOn ? null : "the directory above it passes on a group or access rights of its own";
    if (!above) return "the workspace is not there";
  }
}

/** Why a directory can't be renamed from `into` to where `folder` goes, or
 * null: two mounts of one file system look the same and refuse it. */
async function cannotMove(input: PlaceFolders, into: string, folder: string): Promise<string | null> {
  let above = path.join(input.workspaceRoot, parentOf(folder));
  while (await isFree(above, false)) above = path.dirname(above);
  // The name of the apply step's temporary files: nobody synchronizes it.
  const from = path.join(into, "try"), to = path.join(above, `.r5d-sync-${randomBytes(8).toString("hex")}`);
  await fs.mkdir(from);
  const problem = await renameDirectory(from, to, HELD_FOLDER_MS).then(() => null, messageOf);
  await fs.rmdir(problem === null ? to : from).catch(() => undefined);
  return problem;
}

/** Waits until a change from now on gives a file later timestamps than it
 * has, so that nobody has to read it again to see one: whether that is so.
 * Where the file system keeps whole seconds that takes two, and is worth it
 * for a first copy only. A file system whose clock is far ahead of this one
 * (a network share) is not waited for. */
async function settled(made: readonly MadeFolder[], now: () => bigint, firstCopy: boolean): Promise<boolean> {
  let last = 0n, fine = false;
  for (const folder of made) {
    if ("failed" in folder) continue;
    for (let at = 0; at < folder.stats.length; at += STAT_FIELDS) {
      const mtime = folder.stats[at + 1]!, ctime = folder.stats[at + 2]!, changed = mtime > ctime ? mtime : ctime;
      if (changed > last) last = changed;
      fine ||= changed % 10_000_000n !== 0n;
    }
  }
  const quiet = fine ? FINE_NS : COARSE_NS, wait = last + quiet - now();
  if (wait > 0n && wait <= 2n * quiet && (fine || firstCopy)) await sleep(Number(wait / 1_000_000n) + 1);
  return now() - last >= quiet;
}

// ---- Aside -------------------------------------------------------------------

export type NewFolder = {
  /** Its files and links; `path` is relative to the folder. */
  files: ReadonlyArray<{ path: string; mode: FileMode; id: string }>;
};
/** A folder made at `directory`, with the stat data of each of its files in
 * their order (`FolderAnswer.stats`); or why it was not made. `refused`: the
 * files (by their place in that order) that a virus scanner keeps from it. */
export type MadeFolder = { directory: string; stats: BigInt64Array; refused?: Set<number> } | { failed: string };

/** One content, and every file of the folders that holds it. */
type Content = { id: string; mode: FileMode; places: Array<{ folder: number; file: number }>; made?: true };

/**
 * Makes `folders` in the empty directory `into`, each as a directory named by
 * its index. One that could not be made whole says why. A full disk and a
 * content the store no longer holds (`MissingObjectError`) are thrown: they
 * keep the files from being written one by one, too. So is the worker's stop.
 */
export async function makeFolders(input: { store: LocalObjectStore; into: string; folders: readonly NewFolder[]; linksAsFiles?: boolean; scanner?: VirusScanner | null; halted?: () => boolean }): Promise<MadeFolder[]> {
  const { store, into, folders, scanner } = input;
  const made: MadeFolder[] = folders.map((folder, index) => ({ directory: path.join(into, String(index)), stats: new BigInt64Array(folder.files.length * STAT_FIELDS) }));
  const fail = (index: number, why: string) => {
    if (!("failed" in made[index]!)) made[index] = { failed: why };
  };
  const target = ({ folder, file }: Content["places"][number]) => path.join(into, String(folder), folders[folder]!.files[file]!.path);
  const refuse = (id: string, places: Iterable<Content["places"][number]>) => {
    scanner!.refused(id);
    for (const { folder, file } of places) {
      const entry = made[folder]!;
      if (!("failed" in entry)) (entry.refused ??= new Set()).add(file);
    }
  };
  const check = (failures: readonly FolderFailure[]) => {
    if (input.halted?.()) throw new Error("The worker is stopping");
    for (const { code, message } of failures) if (DISK_FULL.has(code)) throw Object.assign(new Error(message), { code });
  };
  const threads = FolderThreads.start({ objects: store.directory, linksAsFiles: input.linksAsFiles, scanned: !!scanner }, folders.reduce((sum, folder) => sum + folder.files.length, 0));
  const missing = new Set<string>();
  const makeDirectories = (wanted: readonly number[]) =>
    threads.run(wanted.map((folder) => ({ kind: "directories", directories: absolute(folder, ["", ...directoriesOf(folders[folder]!)]) })), ({ failures }, index) => {
      check(failures);
      for (const failure of failures) fail(wanted[index]!, failure.message);
    });
  const absolute = (folder: number, paths: readonly string[]) => paths.map((file) => path.join(into, String(folder), file));
  const keep = (stats: BigInt64Array, at: number, { folder, file }: Content["places"][number]) => {
    const entry = made[folder]!;
    if (!("failed" in entry)) entry.stats.set(stats.subarray(at, at + STAT_FIELDS), file * STAT_FIELDS);
  };
  /** Makes the files of `all`; answers the contents too large for a thread. */
  const write = async (all: Iterable<Content>) => {
    const jobs: Content[][] = [], large: Content[] = [];
    let files = Infinity;
    for (const content of all) {
      if (files >= JOB_FILES) {
        jobs.push([]);
        files = 0;
      }
      jobs.at(-1)!.push(content);
      files += content.places.length;
    }
    // Each job's paths are made when a thread takes it: a large workspace's
    // are never all in memory at once.
    const messages = (function* (): Generator<FolderJob> {
      for (const job of jobs) yield { kind: "contents", contents: job.map(({ id, mode, places, made }) => ({ id, mode, targets: places.map(target), ...(made ? { made } : {}) })) };
    })();
    await threads.run(messages, (answer, index) => {
      check(answer.failures);
      const job = jobs[index]!;
      let at = 0;
      for (const { places } of job)
        for (const place of places) {
          keep(answer.stats, at, place);
          at += STAT_FIELDS;
        }
      for (const { content, target, code, message } of answer.failures) {
        const { id, places } = job[content]!, place = places[target]!;
        if (code === "object") missing.add(id);
        if (code === REFUSED) refuse(id, [place]);
        else fail(place.folder, message);
      }
      for (const content of answer.large) large.push(job[content]!);
    });
    return large;
  };
  /** Makes files of folders whose directories are there: all of a folder's,
   * or the ones named. */
  const makeFiles = async (wanted: ReadonlyArray<{ folder: number; files?: readonly number[] }>) => {
    // In the order of their first files, so that threads at work at the same
    // time write into different directories. Not what is refused already.
    const contents = new Map<string, Content>();
    const add = (folder: number, file: number) => {
      const { id, mode } = folders[folder]!.files[file]!, known = contents.get(`${mode}${id}`);
      if (scanner?.refuses(id)) refuse(id, [{ folder, file }]);
      else if (known) known.places.push({ folder, file });
      else contents.set(`${mode}${id}`, { id, mode, places: [{ folder, file }] });
    };
    for (const { folder, files } of wanted) {
      if ("failed" in made[folder]!) continue;
      if (files) for (const file of files) add(folder, file);
      else for (const file of folders[folder]!.files.keys()) add(folder, file);
    }
    // A large content is never whole in memory: its first file is written as
    // a stream, and the others are copied from that.
    const large = await write(contents.values());
    for (const content of large) {
      check([]);
      const file = target(content.places[0]!);
      try {
        await store.blobToFile(content.id, file, { mode: content.mode === "100755" ? 0o777 : 0o666 });
        if (scanner && (await refusesFile(file))) refuse(content.id, content.places);
        else content.made = true;
      } catch (error) {
        if (scanner && (await isRefusal(error, file))) {
          refuse(content.id, content.places);
          continue;
        }
        const { code = "" } = error as NodeJS.ErrnoException;
        if (DISK_FULL.has(code)) throw error;
        if (code === "object_missing") missing.add(content.id);
        for (const { folder } of content.places) fail(folder, messageOf(error));
      }
    }
    await write(large.filter((content) => content.made));
  };
  try {
    const clones = process.platform === "darwin" ? likenesses(folders) : [];
    const cloned = new Set(clones.map((clone) => clone.folder));
    const own = [...folders.keys()].filter((folder) => !cloned.has(folder));
    await makeDirectories(own);
    await makeFiles(own.map((folder) => ({ folder })));
    if (clones.length) {
      const rest: Array<{ folder: number; files?: readonly number[] }> = [], again: number[] = [];
      const ready = clones.filter(({ folder, of }) => !("failed" in made[of]!) || void again.push(folder));
      const messages = (function* (): Generator<FolderJob> {
        for (const { folder, of, same, remove, removeDirectories, directories } of ready)
          yield { kind: "clone", from: path.join(into, String(of)), to: path.join(into, String(folder)), remove: absolute(folder, remove), removeDirectories: absolute(folder, removeDirectories), directories: absolute(folder, directories), files: same.map((file) => target({ folder, file })) };
      })();
      await threads.run(messages, (answer, index) => {
        check(answer.failures);
        const { folder, same, other } = ready[index]!;
        if (answer.failures.length) return void again.push(folder);
        for (const [position, file] of same.entries()) keep(answer.stats, position * STAT_FIELDS, { folder, file });
        rest.push({ folder, files: other });
      });
      await makeDirectories(again);
      for (const folder of again) rest.push({ folder });
      await makeFiles(rest);
    }
    // The store says which contents are gone or damaged, and forgets them:
    // all of them are fetched again.
    let gone: { error: unknown } | null = null;
    for (const id of missing) await store.blob(id).catch((error: unknown) => void (gone ??= { error }));
    if (gone) throw (gone as { error: unknown }).error;
    return made;
  } catch (error) {
    const { code = "" } = error as NodeJS.ErrnoException;
    if (input.halted?.() || DISK_FULL.has(code) || code === "object_missing") throw error;
    return folders.map(() => ({ failed: messageOf(error) }));
  } finally {
    threads.end();
  }
}

/** A folder that is mostly what another one is (`of`): its files that are the
 * same there, its others, and what only the other one has. */
type Likeness = { folder: number; of: number; same: number[]; other: number[]; remove: string[]; removeDirectories: string[]; directories: string[] };
/** The fewest files a folder is worth comparing for. */
const LIKENESS_FILES = 32;

/**
 * Finds folders to clone from another one instead of making them file by
 * file: a project's branches, which share most of their files. macOS clones
 * a whole folder in a quarter of the time its files take one by one.
 */
function likenesses(folders: readonly NewFolder[]): Likeness[] {
  const found: Likeness[] = [], bases: Array<{ index: number; files: Map<string, string>; directories: string[] }> = [];
  for (const [folder, { files }] of folders.entries()) {
    if (files.length < LIKENESS_FILES) continue;
    const step = Math.ceil(files.length / LIKENESS_FILES);
    let best: { base: (typeof bases)[number]; hits: number } | null = null;
    // The latest first: the folders come sorted, so a project's stand together.
    for (let index = bases.length - 1; index >= Math.max(0, bases.length - 32); index--) {
      const base = bases[index]!;
      let hits = 0, looked = 0;
      for (let file = 0; file < files.length; file += step, looked++) if (base.files.get(files[file]!.path) === `${files[file]!.mode}${files[file]!.id}`) hits++;
      if (hits * 3 >= looked * 2 && hits > (best?.hits ?? 0)) best = { base, hits };
    }
    const directories = directoriesOf(folders[folder]!);
    if (best) {
      const { base } = best, same: number[] = [], other: number[] = [], shared = new Set<string>();
      for (const [file, { path: name, mode, id }] of files.entries())
        if (base.files.get(name) === `${mode}${id}`) {
          same.push(file);
          shared.add(name);
        } else other.push(file);
      const remove = [...base.files.keys()].filter((name) => !shared.has(name));
      if (same.length > other.length + remove.length) {
        const here = new Set(directories), there = new Set(base.directories);
        found.push({ folder, of: base.index, same, other, remove, removeDirectories: base.directories.filter((directory) => !here.has(directory)).reverse(), directories: directories.filter((directory) => !there.has(directory)) });
        continue;
      }
    }
    bases.push({ index: folder, files: new Map(files.map(({ path: name, mode, id }) => [name, `${mode}${id}`])), directories });
  }
  return found;
}

/** The directories in a folder, each after the one that holds it. */
function directoriesOf(folder: NewFolder): string[] {
  const directories = new Set<string>();
  const add = (directory: string) => {
    if (!directory || directories.has(directory)) return;
    add(parentOf(directory));
    directories.add(directory);
  };
  for (const file of folder.files) add(parentOf(file.path));
  return [...directories];
}

// ---- For good ----------------------------------------------------------------

/**
 * Waits until the disk holds for good what was written beneath `root` so far.
 * The event loop never waits with it: for a large first copy that takes
 * minutes. Where the system can't flush a whole file system, `files` names
 * what was written, some at a time.
 */
export async function flushWorkspace(input: { root: string; objects: string; files: () => Iterable<readonly string[]>; halted?: () => boolean }): Promise<void> {
  if (await inBackground(() => syncFilesystem(input.root))) return;
  const threads = FolderThreads.start({ objects: input.objects }, Infinity);
  try {
    let done = false;
    await threads.run([{ kind: "flush-all", root: input.root }], ({ failures }) => void (done = !failures.length));
    if (done) return;
    const check = ({ failures }: FolderAnswer) => {
      if (input.halted?.()) throw new Error("The worker is stopping");
      if (failures.length) throw Object.assign(new Error(failures[0]!.message), { code: failures[0]!.code });
    };
    const directories = new Set<string>([input.root]);
    let any = false;
    const messages = (function* (): Generator<FolderJob> {
      for (const paths of input.files()) {
        any ||= paths.length > 0;
        for (const file of paths) for (let directory = path.dirname(file); directory.length > input.root.length && !directories.has(directory); directory = path.dirname(directory)) directories.add(directory);
        yield { kind: "flush", paths: [...paths] };
      }
    })();
    await threads.run(messages, check);
    // The files are with the drive: one real flush makes them durable. NTFS
    // journals its directories. It goes through a file of our own, since any
    // other can be gone by now, or kept by a program, and then nothing is flushed.
    if (WINDOWS) return any ? flushThroughFile(input.root) : undefined;
    await threads.run([{ kind: "flush", paths: [...directories] }], check);
    // On macOS the drive's own cache is left.
    if (process.platform === "darwin") await flushDrive(input.root);
  } finally {
    threads.end();
  }
}

/** Flushes the drive that holds `directory`. */
async function flushThroughFile(directory: string): Promise<void> {
  // The name of the apply step's temporary files: nobody synchronizes it.
  const file = path.join(directory, `.r5d-sync-${randomBytes(8).toString("hex")}`);
  try {
    await fs.writeFile(file, "flush", { flag: "wx", mode: 0o600, flush: true });
  } finally {
    await fs.rm(file, { force: true }).catch(() => undefined);
  }
}

/** The threads of one call. */
class FolderThreads {
  private constructor(private readonly threads: readonly Worker[]) {}
  static start(data: FolderThreadData, files: number): FolderThreads {
    const count = Math.max(1, Math.min(MAX_THREADS, os.availableParallelism() - 1, Math.ceil(files / JOB_FILES)));
    return new FolderThreads(Array.from({ length: count }, () => new Worker(THREAD_ENTRYPOINT, { workerData: data })));
  }
  /** Hands `jobs` out in order and passes each answer on with its job's
   * index. What `each` throws, or a thread's own end, ends the run, once the
   * threads are done with what they have. */
  run(jobs: Iterable<FolderJob>, each: (answer: FolderAnswer, index: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiting = jobs[Symbol.iterator]();
      let next = 0, given = 0, over = false, failure: { error: unknown } | null = null;
      const listening: Array<() => void> = [];
      const settle = () => {
        if (given || !(over || failure)) return;
        for (const stop of listening) stop();
        if (failure) reject(failure.error);
        else resolve();
      };
      for (const thread of this.threads) {
        const own: number[] = [];
        const give = () => {
          try {
            while (!failure && !over && own.length < JOBS_WAITING) {
              const job = waiting.next();
              if (job.done) over = true;
              else {
                thread.postMessage(job.value);
                own.push(next++);
                given++;
              }
            }
          } catch (error) {
            failure ??= { error };
          }
        };
        const answered = (answer: FolderAnswer) => {
          const index = own.shift()!;
          given--;
          try {
            if (!failure) each(answer, index);
          } catch (error) {
            failure = { error };
          }
          give();
          settle();
        };
        const ended = (error?: unknown) => {
          given -= own.length;
          own.length = 0;
          failure ??= { error: error instanceof Error ? error : new Error("A thread that writes folders ended") };
          settle();
        };
        thread.on("message", answered);
        thread.on("error", ended);
        thread.on("exit", ended);
        listening.push(() => {
          thread.off("message", answered);
          thread.off("error", ended);
          thread.off("exit", ended);
        });
        give();
      }
      settle();
    });
  }
  end() {
    for (const thread of this.threads) {
      // From here on its end is no failure.
      thread.on("error", () => undefined);
      thread.postMessage({ kind: "end" } satisfies FolderJob);
    }
  }
}
