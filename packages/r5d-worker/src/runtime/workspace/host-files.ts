/**
 * What the workspace code does differently with files on Windows. There
 *
 * - a file that another program has open can't be renamed over or deleted,
 *   and a directory that some process works in, or that holds an open file,
 *   can't be renamed: Windows refuses with EPERM, EBUSY or EACCES, which
 *   `heldByProgram` tells apart. Most of these programs (a virus scanner, the
 *   indexer) are done within moments, so the calls here try again for a while.
 *   A program that opened the file for others to delete, as Node.js and most
 *   editors do, holds up neither (`windowsReplaceFile`);
 * - a virus scanner can refuse a file for good, whoever reads, copies or
 *   renames it: it counts as held too, so it stops that file alone;
 * - a directory can't be opened to be fsynced: NTFS journals its directories,
 *   so there is nothing to do;
 * - a file is flushed only through a handle that may write to it;
 * - nothing opens a file without following a link (`O_NOFOLLOW` is undefined
 *   and ORs in as nothing), so the file opened is compared with the name's.
 *
 * Elsewhere each call is the plain one.
 */
import fs, { type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { msysDrivePath } from "@ricsam/r5d-api/host-paths";
import { sameFile } from "@ricsam/r5d-api/private-access";
import { windowsNativeLoaded, windowsReplaceFile } from "@ricsam/r5d-api/windows-native";
import { nameless } from "./sync/looks";

export const WINDOWS = process.platform === "win32";

/** Whether the absolute path `file` is `directory` or lies beneath it. On
 * Windows a path names the same place in any case, and Git may write the
 * drive's letter in another one. */
export function insideDirectory(file: string, directory: string): boolean {
  const [inner, outer] = WINDOWS ? [file.toLowerCase(), directory.toLowerCase()] : [file, directory];
  return inner === outer || inner.startsWith(`${outer}${path.sep}`);
}
/** Whether the absolute path `file` is an entry of `directory` itself. */
export const directlyInside = (file: string, directory: string) => insideDirectory(path.dirname(file), directory) && insideDirectory(directory, path.dirname(file));
/** On Windows, the file that Git Bash means by the absolute path `value`: on
 * one of its drives (`/c/…` for `C:\…`), or in `/tmp`, which is this user's
 * temporary directory there. Null for any other path, and elsewhere. */
export function gitBashPath(value: string): string | null {
  if (!WINDOWS) return null;
  if (value === "/tmp" || value.startsWith("/tmp/")) return path.join(os.tmpdir(), value.slice("/tmp".length));
  return msysDrivePath(value);
}
/** An absolute path as Git writes one into its files: with `/` on Windows too. */
export const gitPath = (file: string) => (WINDOWS ? file.replaceAll("\\", "/") : file);

const HELD_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
/** How long a call waits for other programs, in all, and between two tries. */
const PATIENCE_MS = 1_000;
const RETRY_MS = 50;

/** Whether Windows refused a rename or a deletion because a program has the
 * file, or something beneath the directory, open, or a virus scanner blocks it.
 * A directory whose last file was deleted while some program still has it open
 * is "not empty" until then. */
export function heldByProgram(error: unknown): boolean {
  return WINDOWS && (HELD_CODES.has((error as NodeJS.ErrnoException | null)?.code ?? "") || nameless(error));
}
/** Whether it was a virus scanner: Windows' error for a file one blocks has no
 * name, as a few rare others haven't. */
export function blockedByScanner(error: unknown): boolean {
  return WINDOWS && nameless(error);
}

/** Whether Windows lets nobody look at a file or directory for now: another
 * program keeps it to itself, or a virus scanner blocks it. */
export function keptForNow(error: unknown): boolean {
  return WINDOWS && ((error as NodeJS.ErrnoException | null)?.code === "EBUSY" || blockedByScanner(error));
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Windows refuses to open a file that someone deleted while a program still
 * has it open, until that program closes it, as it refuses one this account may
 * not read. Whether the file is gone within a moment tells them apart: asked by
 * one look at many files, which waits for the first few only. */
export function deletedSoon(): (file: string) => Promise<boolean> {
  let waits = WINDOWS ? 20 : 0;
  return async (file) => {
    if (waits-- <= 0) return false;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (await fs.lstat(file).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT")) return true;
      await delay(RETRY_MS);
    }
    return false;
  };
}

/** Runs `task`, and again for a while as long as another program's open file
 * is what stops it. */
export async function patiently<T>(task: () => Promise<T>, patienceMs = PATIENCE_MS): Promise<T> {
  const until = performance.now() + patienceMs;
  for (;;) {
    try {
      return await task();
    } catch (error) {
      if (!heldByProgram(error) || performance.now() >= until) throw error;
      await delay(RETRY_MS);
    }
  }
}

/** Renames `from` over the file `to` (or to where nothing is). */
export function replaceFile(from: string, to: string, patienceMs = PATIENCE_MS): Promise<void> {
  return patiently(async () => {
    try {
      await fs.rename(from, to);
    } catch (error) {
      if (!heldByProgram(error) || !windowsNativeLoaded()) throw error;
      try {
        windowsReplaceFile(from, to);
      } catch {
        // The first refusal says as much, with the code the callers know.
        throw error;
      }
    }
  }, patienceMs);
}

/** Renames a directory. */
export function renameDirectory(from: string, to: string, patienceMs = PATIENCE_MS): Promise<void> {
  return patiently(() => fs.rename(from, to), patienceMs);
}

/** Deletes a directory with everything in it, or a file. */
export function removeDirectory(directory: string, options: { force?: boolean } = {}): Promise<void> {
  return patiently(() => (WINDOWS ? deleteEntries(directory, options) : fs.rm(directory, { recursive: true, force: options.force === true })));
}

/** Deletes `target` with everything beneath it, entry by entry, never what a
 * link points at. It goes on past each entry that can't be deleted, and then
 * fails with the first one's error and path. Directories this user owns but
 * may not list or write are made writable first. With `force`, a missing
 * target is not an error.
 *
 * On Windows this is the only way: there a recursive `fs.rm` of Bun's fails
 * with EFAULT on a ReFS drive, as a Dev Drive is one, and never returns while a
 * deleted file is still open somewhere. */
export async function deleteEntries(target: string, options: { force?: boolean } = {}): Promise<void> {
  let failure: NodeJS.ErrnoException | null = null;
  const fail = (error: NodeJS.ErrnoException, file: string) => {
    if (error.code === "ENOENT" && (options.force || file !== target)) return;
    failure ??= Object.assign(new Error(error.message), { code: error.code, path: file });
  };
  const remove = async (directory: string): Promise<void> => {
    const stat = await fs.lstat(directory).catch((error) => (fail(error, directory), null));
    if (!stat) return;
    if (!stat.isDirectory()) return void (await deleteFile(directory, 0).catch((error) => fail(error, directory)));
    if ((stat.mode & 0o700) !== 0o700 && stat.uid === process.getuid?.()) await fs.chmod(directory, (stat.mode & 0o7777) | 0o700).catch(() => undefined);
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => (fail(error, directory), null));
    if (!entries) return;
    // Files, links and sockets go a batch at a time; directories one by one,
    // so the walk never holds more than one batch of open requests.
    const leaves = entries.filter((entry) => !entry.isDirectory());
    for (let index = 0; index < leaves.length; index += 64)
      await Promise.all(leaves.slice(index, index + 64).map((entry) => deleteFile(path.join(directory, entry.name), 0).catch((error) => fail(error, path.join(directory, entry.name)))));
    for (const entry of entries) if (entry.isDirectory()) await remove(path.join(directory, entry.name));
    // A directory left non-empty by a failure below it is not a second cause.
    await fs.rmdir(directory).catch((error) => { if (!(failure && error.code === "ENOTEMPTY")) fail(error, directory); });
  };
  await remove(target);
  if (failure) throw failure;
}

/** Deletes a file or a link, never what it points at. One that is read-only,
 * which Windows refuses to delete, is made writable first. */
export function deleteFile(file: string, patienceMs = PATIENCE_MS): Promise<void> {
  return patiently(async () => {
    try {
      await fs.unlink(file);
    } catch (error) {
      if (!heldByProgram(error)) throw error;
      const stat = await fs.lstat(file).catch(() => null);
      if (!stat?.isFile() || stat.mode & 0o200) throw error;
      await fs.chmod(file, 0o666);
      await fs.unlink(file);
    }
  }, patienceMs);
}

/** Opens `file` for reading, never through a link: ELOOP for one, as the
 * system's own refusal. */
export async function openWithoutFollowing(file: string): Promise<FileHandle> {
  if (!WINDOWS) return fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const named = await fs.lstat(file);
  const refused = () => Object.assign(new Error(`ELOOP: ${file} is a link`), { code: "ELOOP", syscall: "open", path: file });
  if (named.isSymbolicLink()) throw refused();
  const handle = await fs.open(file, constants.O_RDONLY);
  try {
    if (sameFile(named, await handle.stat())) return handle;
    throw refused();
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Makes what a directory's entries are durable: an fsync of the directory. */
export async function syncDirectory(directory: string): Promise<void> {
  if (WINDOWS) return;
  const handle = await fs.open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
