/**
 * A thread of `folders.ts`: makes directories, writes the files and links of
 * folders that are not in their place yet, and waits until the disk has them
 * for good. Everything here is synchronous, which costs a file a fraction of
 * what the event loop's calls cost it, and only this thread waits.
 *
 * A content is read from the local object store once, inflated and verified,
 * and then put at every place that needs it. It loads nothing but Node's own
 * modules and the object format, so that a thread starts in milliseconds.
 */
import fs from "node:fs";
import path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { objectPath, storedObjectLength, verifyObject, type TreeMode } from "../workspace-objects";
import { nameless } from "./looks";

/** What a thread is started with: the local object store's directory, whether
 * a link is written as a file that holds its target (Windows, `disk-rules.ts`),
 * and whether a virus scanner may refuse what it writes (`scanner.ts`). */
export type FolderThreadData = { objects: string; linksAsFiles?: boolean; scanned?: boolean };

/** One content and the files (or links) to make of it. `made`: the first one
 * is there already, made by the event loop (`FolderAnswer.large`). */
export type FolderContent = { id: string; mode: Exclude<TreeMode, "40000">; targets: string[]; made?: true };
export type FolderJob =
  /** Directories to make, each after the one that holds it. */
  | { kind: "directories"; directories: string[] }
  | { kind: "contents"; contents: FolderContent[] }
  /** A whole folder cloned (macOS), and then changed into the one wanted:
   * what is not in it removed (each directory after what it holds), further
   * directories made. Answers the stat data of `files`, those that stay. */
  | { kind: "clone"; from: string; to: string; remove: string[]; removeDirectories: string[]; directories: string[]; files: string[] }
  /** Everything written so far on the file system that holds `root`, made
   * durable at once (macOS). Answers a failure where that is not possible. */
  | { kind: "flush-all"; root: string }
  /** Files and directories, made durable one by one. */
  | { kind: "flush"; paths: string[] }
  | { kind: "end" };

/** Why a target was not made: `object` for a content the store does not hold
 * intact, REFUSED for one that a virus scanner refuses, else the system's error
 * code. */
export type FolderFailure = { content: number; target: number; code: string; message: string };
export type FolderAnswer = {
  /** For each target in order `STAT_FIELDS` numbers: its size, mtime and
   * ctime in nanoseconds, and inode (0 for one that failed). */
  stats: BigInt64Array;
  failures: FolderFailure[];
  /** Contents left to the event loop, which writes them as streams. */
  large: number[];
};
export const STAT_FIELDS = 4;

/** From these sizes, of its stored form or of itself, a content is left to
 * the event loop: a thread holds what it writes whole, and files can be large. */
const LARGE_STORED_BYTES = 1024 * 1024, LARGE_BYTES = 16 * 1024 * 1024;
const { COPYFILE_EXCL, COPYFILE_FICLONE_FORCE } = fs.constants;
export const REFUSED = "refused";
/** Nothing more fits on the disk, whatever is tried next. */
export const DISK_FULL: ReadonlySet<string> = new Set(["ENOSPC", "EDQUOT"]);

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** Whether this file system clones files (APFS, btrfs, XFS): a clone takes no
 * disk space of its own until it or its source changes. The first copy finds
 * out. */
let clones: boolean | null = process.platform === "win32" ? false : null;

function writeFile(target: string, data: Buffer, mode: number) {
  const file = fs.openSync(target, "wx", mode);
  try {
    for (let written = 0; written < data.length; ) written += fs.writeSync(file, data, written, data.length - written);
  } finally {
    fs.closeSync(file);
  }
}

/** Gives the new file `target` the content of `from`: as a clone, else
 * written from memory (`data`), else copied by the system. On Windows the
 * system copies: a virus scanner reads what a program writes, and knows a
 * copy's content already (2.4 times the files a second, measured with
 * Microsoft Defender). */
function copyFile(from: string, target: string, data: Buffer | null, mode: number) {
  if (clones !== false) {
    try {
      fs.copyFileSync(from, target, COPYFILE_EXCL | COPYFILE_FICLONE_FORCE);
      clones = true;
      return;
    } catch (error) {
      if (codeOf(error) === "EEXIST" || DISK_FULL.has(codeOf(error))) throw error;
      // A file system that clones can still refuse one (ZFS, for a file just written).
      clones ??= false;
    }
  }
  if (data && process.platform !== "win32") writeFile(target, data, mode);
  else fs.copyFileSync(from, target, COPYFILE_EXCL);
}

/** Whether a virus scanner is why the new file `file` could not be made or
 * opened: it refuses it, or the one it is copied from, or took that one away. */
const isRefused = (error: unknown, file: string) => nameless(error) || (codeOf(error) === "ENOENT" && fs.existsSync(path.dirname(file)));
/** Opens the new file `file`, as whoever opens it next does. */
function openOnce(file: string) {
  const handle = fs.openSync(file, "r");
  try {
    fs.readSync(handle, ONE_BYTE, 0, 1, 0);
  } finally {
    fs.closeSync(handle);
  }
}
const ONE_BYTE = Buffer.alloc(1);

function makeContents({ objects, linksAsFiles = false, scanned = false }: FolderThreadData, contents: readonly FolderContent[]): FolderAnswer {
  const stats = new BigInt64Array(contents.reduce((sum, content) => sum + content.targets.length, 0) * STAT_FIELDS);
  const failures: FolderFailure[] = [], large: number[] = [];
  /** A file that was made of each content. */
  const written = new Map<number, string>();
  /** None of a refused content's files stays: the first `count` were made. */
  const refuse = (content: number, count: number, error: unknown) => {
    for (const [target, file] of contents[content]!.targets.entries()) {
      if (target < count) removeQuietly(file);
      failures.push({ content, target, code: REFUSED, message: messageOf(error) });
    }
  };
  let next = 0;
  for (const [content, { id, mode, targets, made }] of contents.entries()) {
    const start = next;
    next += targets.length * STAT_FIELDS;
    let data: Buffer | null = null;
    /** A file that holds the content: what the others are copied from. */
    let from = made ? targets[0]! : null;
    if (!made)
      try {
        const stored = fs.readFileSync(path.join(objects, objectPath(id)));
        if (mode !== "120000" && (stored.length >= LARGE_STORED_BYTES || storedObjectLength(stored) >= LARGE_BYTES)) {
          large.push(content);
          continue;
        }
        data = verifyObject(id, stored, "blob").data;
      } catch (error) {
        for (const target of targets.keys()) failures.push({ content, target, code: "object", message: messageOf(error) });
        continue;
      }
    // The user's umask applies, as for a file Git checks out.
    const bits = mode === "100755" ? 0o777 : 0o666;
    for (const [target, file] of targets.entries())
      try {
        if (mode === "120000" && !linksAsFiles) fs.symlinkSync(data!.toString("utf8"), file);
        else if (from === null) writeFile(file, data!, bits);
        else if (from !== file) copyFile(from, file, data, bits);
        from ??= file;
        stats.set(statOf(file), start + target * STAT_FIELDS);
        if (!made) written.set(content, from);
      } catch (error) {
        if (scanned && isRefused(error, file)) {
          // No other is made: each one is a warning on the screen.
          refuse(content, target + 1, error);
          written.delete(content);
          break;
        }
        failures.push({ content, target, code: codeOf(error), message: messageOf(error) });
        if (DISK_FULL.has(codeOf(error))) return { stats, failures, large };
      }
  }
  // A scanner judges a file when it is closed, and whoever opens it next waits
  // for that. By now it is through with most of them, so this waits for few.
  if (scanned)
    for (const [content, file] of written)
      try {
        openOnce(file);
      } catch (error) {
        if (isRefused(error, file)) refuse(content, Infinity, error);
      }
  return { stats, failures, large };
}

function removeQuietly(file: string) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // The scanner has it, or goes on refusing it.
  }
}

const statOf = (file: string): readonly bigint[] => {
  const stat = fs.lstatSync(file, { bigint: true });
  return [stat.size, stat.mtimeNs, stat.ctimeNs, BigInt.asIntN(64, stat.ino)];
};

const nothing = (failures: FolderFailure[] = []): FolderAnswer => ({ stats: new BigInt64Array(0), failures, large: [] });
const failed = (error: unknown, target = 0): FolderFailure => ({ content: 0, target, code: codeOf(error), message: messageOf(error) });

function makeDirectories(directories: readonly string[]): FolderAnswer {
  for (const [target, directory] of directories.entries())
    try {
      fs.mkdirSync(directory);
    } catch (error) {
      return nothing([failed(error, target)]);
    }
  return nothing();
}

let loaded: Promise<{ clonefile(from: string, to: string): number; flushVolume(root: string): number }> | undefined;
/** The macOS calls that Node has no name for. */
function macos() {
  return (loaded ??= (async () => {
    if (process.platform !== "darwin") throw new Error("only on macOS");
    const { dlopen, FFIType } = await import("bun:ffi");
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
      clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
      sync_volume_np: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
    });
    const SYNC_VOLUME_FULLSYNC = 1, SYNC_VOLUME_WAIT = 2;
    const text = (value: string) => Buffer.from(`${value}\0`);
    return {
      clonefile: (from, to) => symbols.clonefile(text(from), text(to), 0),
      flushVolume: (root) => symbols.sync_volume_np(text(root), SYNC_VOLUME_FULLSYNC | SYNC_VOLUME_WAIT),
    };
  })());
}

async function cloneFolder({ from, to, remove, removeDirectories, directories, files }: Extract<FolderJob, { kind: "clone" }>): Promise<FolderAnswer> {
  try {
    if ((await macos()).clonefile(from, to) !== 0) throw new Error("the file system does not clone folders");
    for (const file of remove) fs.unlinkSync(file);
    for (const directory of removeDirectories) fs.rmdirSync(directory);
    for (const directory of directories) fs.mkdirSync(directory);
    const stats = new BigInt64Array(files.length * STAT_FIELDS);
    for (const [index, file] of files.entries()) stats.set(statOf(file), index * STAT_FIELDS);
    return { stats, failures: [], large: [] };
  } catch (error) {
    fs.rmSync(to, { recursive: true, force: true });
    return nothing([failed(error)]);
  }
}

/** Every file's data and metadata on the volume, and the drive's own cache. */
async function flushVolume(root: string): Promise<FolderAnswer> {
  try {
    if ((await macos()).flushVolume(root) !== 0) throw new Error("the volume was not flushed");
    return nothing();
  } catch (error) {
    return nothing([failed(error)]);
  }
}

async function flushPaths(paths: readonly string[]): Promise<FolderAnswer> {
  if (process.platform === "win32") {
    // One that can't be opened is left to Windows' own flush.
    const { loadWindowsNative, windowsWriteOut } = await import("@ricsam/r5d-api/windows-native");
    if (!(await loadWindowsNative())) return nothing([failed(new Error("Windows' own functions can't be called"))]);
    for (const file of paths) windowsWriteOut(file);
    return nothing();
  }
  for (const [target, file] of paths.entries()) {
    let handle: number;
    try {
      handle = fs.openSync(file, "r");
    } catch {
      // Gone or replaced since: nothing to wait for.
      continue;
    }
    try {
      fs.fsyncSync(handle);
    } catch (error) {
      return nothing([failed(error, target)]);
    } finally {
      fs.closeSync(handle);
    }
  }
  return nothing();
}

if (!isMainThread && parentPort) {
  const port = parentPort, data = workerData as FolderThreadData;
  const answer = (job: Exclude<FolderJob, { kind: "end" }>) => {
    if (job.kind === "contents") return makeContents(data, job.contents);
    if (job.kind === "directories") return makeDirectories(job.directories);
    if (job.kind === "clone") return cloneFolder(job);
    return job.kind === "flush" ? flushPaths(job.paths) : flushVolume(job.root);
  };
  port.on("message", async (job: FolderJob) => {
    if (job.kind === "end") return port.close();
    const result = await answer(job);
    port.postMessage(result, [result.stats.buffer as ArrayBuffer]);
  });
}
