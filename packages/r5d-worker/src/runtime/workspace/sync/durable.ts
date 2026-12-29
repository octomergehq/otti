import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { heldByProgram, patiently, WINDOWS } from "../host-files";

/**
 * Making written files durable before the state that names them commits:
 * local objects (`objects.ts`) and the workspace files the apply step wrote,
 * which the stat cache records (`engine.ts`). Up to FSYNC_BATCH files are
 * fsynced in parallel with their directories (one round trip, which nobody
 * else's dirty data delays); more are made durable by one `syncfs` of their
 * file system (`sync -f`, Linux). Measured on a Linux x64 server (md RAID): 16
 * files 34 ms either way; 200 files 364 ms fsynced against 20 ms syncfs;
 * 4,000 files 7 s against 140 ms. A syncfs also waits for unrelated dirty
 * data on that file system (552 ms with 1 GiB of it).
 *
 * On macOS, fsync does not flush the drive's own cache; `F_FULLFSYNC` does
 * (through `bun:ffi`), and flushes everything the drive holds: every file
 * and directory is fsynced, then one `F_FULLFSYNC` per file system of the
 * batch makes all of it durable (one drive flush, not one per file).
 * Elsewhere a file is fsynced; on Windows through a handle that may write to
 * it, without which Windows flushes nothing (EPERM), and no directory, which
 * NTFS journals itself. A file that a program keeps to itself there for longer
 * than a moment, or one that is read-only, is left to Windows' own flush.
 */
export const FSYNC_BATCH = 16;

let fullSync: Promise<((fd: number) => number) | null> | null = null;
/** `fcntl(fd, F_FULLFSYNC)` on macOS, or null. */
function fullFsync() {
  fullSync ??= (async () => {
    if (process.platform !== "darwin") return null;
    try {
      const { dlopen, FFIType } = await import("bun:ffi");
      // fcntl is variadic; F_FULLFSYNC takes no third argument, so the fixed
      // two-argument call is the same on x86-64 and arm64.
      const library = dlopen("/usr/lib/libSystem.B.dylib", { fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
      const F_FULLFSYNC = 51;
      return (fd: number) => library.symbols.fcntl(fd, F_FULLFSYNC) as number;
    } catch {
      return null;
    }
  })();
  return fullSync;
}

/** fsyncs one file or directory, answering its device (null: deleted since
 * it was written, which needs nothing). */
export async function syncPath(file: string): Promise<number | null> {
  let handle;
  try {
    handle = await (WINDOWS ? patiently(() => fs.open(file, "r+"), 500) : fs.open(file, "r"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || heldByProgram(error)) return null;
    throw error;
  }
  try {
    await handle.sync();
    return (await handle.stat()).dev;
  } finally {
    await handle.close();
  }
}

/** The drive flush of macOS (`F_FULLFSYNC`) through one file or directory
 * of its file system; elsewhere, or where it fails, an fsync. A file gone
 * since it was fsynced is flushed through its directory, and that through
 * its parent, so the device's flush is never skipped. */
export async function flushDrive(file: string) {
  let handle;
  for (let target = file; ; ) {
    try {
      handle = await fs.open(target, "r");
      break;
    } catch {
      const parent = path.dirname(target);
      if (parent === target) return;
      target = parent;
    }
  }
  try {
    const full = await fullFsync();
    if (full && full(handle.fd) === 0) return;
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** `sync -f` (syncfs through coreutils): every file written before it on
 * that file system becomes durable. False where it is unavailable. */
let syncfsAvailable = process.platform === "linux";
/** How many whole file systems are being flushed for the background
 * (`flushWorkspace`): another `syncfs` would wait for all they wait for. */
let flushingInBackground = 0;
export async function inBackground(flush: () => Promise<boolean>): Promise<boolean> {
  flushingInBackground++;
  try {
    return await flush();
  } finally {
    flushingInBackground--;
  }
}
export function syncFilesystem(directory: string): Promise<boolean> {
  if (!syncfsAvailable) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const child = spawn("sync", ["-f", directory], { env: { PATH: "/usr/bin:/bin" }, stdio: "ignore" });
    child.on("error", () => resolve((syncfsAvailable = false)));
    child.on("close", (code) => resolve(code === 0 || (syncfsAvailable = false)));
  });
}

async function inParallel<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await task(items[next++]!);
  }));
}

/**
 * Makes `files` durable, with the directories that hold their names
 * (`directories`: those whose entries were created, renamed or removed):
 * fsynced one by one up to FSYNC_BATCH files, else one syncfs of the file
 * system holding `root`; on macOS then one drive flush per file system.
 */
export async function makeDurable(input: { root: string; files: readonly string[]; directories: readonly string[] }) {
  if (!input.files.length && !input.directories.length) return;
  if (input.files.length > FSYNC_BATCH && !flushingInBackground && (await syncFilesystem(input.root))) return;
  const flushes = new Map<number, string>();
  const directories = WINDOWS ? [] : new Set([...input.directories, ...input.files.map((file) => path.dirname(file))]);
  await inParallel([...input.files, ...directories], 32, async (file) => {
    const device = await syncPath(file);
    if (device !== null && !flushes.has(device)) flushes.set(device, file);
  });
  if (await fullFsync()) for (const file of flushes.values()) await flushDrive(file);
}
