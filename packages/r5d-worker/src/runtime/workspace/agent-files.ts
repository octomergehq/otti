import fs, { type FileHandle } from "node:fs/promises";
import { constants, type Dirent, type Stats } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { WorkspaceError } from "./contracts";

/** The agent file tools (`read`, `ls`, `find`, `grep`) read with ordinary host
 * semantics: symlinks are followed, in ancestors and at the end, even out of
 * the checkout; a regular file with any number of hard links reads normally;
 * `.git` is an ordinary name. What bounds these reads is the worker account's
 * own OS permissions — the agent's shell runs as that same account and can
 * `cat` every one of these files, so refusing them protected nothing and only
 * pushed the agent from `read` to `cat`, losing line numbers and the read
 * fingerprint that `edit` needs. Package managers break the synchronization
 * contract for nearly every installed file: Bun's isolated linker and pnpm
 * symlink package directories, and Bun and pnpm hard-link package files from
 * their stores.
 *
 * The strict contract in `./files` (`readRegular`, `noSymlinkAncestors`,
 * single-link files, `safeTreePath`) is deliberately untouched: it still
 * governs synchronization, publication, snapshots, storage and file writes.
 *
 * The only refusals here protect the tool itself: targets that could block or
 * never end (FIFOs, sockets, devices — the open is `O_NONBLOCK` and the opened
 * file is checked again), and the output budget. Every refusal is a typed
 * `WorkspaceError` whose message says why, for the model to read. */

export const AGENT_FILE_LIMITS = Object.freeze({
  /** A whole-file read: the default, and what edit, write and images need. */
  wholeFileBytes: 8 * 1024 * 1024,
  /** UTF-16 units kept from one line of a ranged read. The tool shows 2000
   * and marks a longer line, so one more unit is enough to tell. */
  lineChars: 2001,
  /** Line characters one ranged read returns before it stops early. */
  rangeChars: 50_000,
  /** Bytes read from the file at a time by a ranged read. */
  chunkBytes: 256 * 1024,
  /** Bytes a ranged read may pass through to reach and read its range. */
  scanBytes: 1024 * 1024 * 1024,
  /** Bytes scanned past a range to count the file's lines; beyond this the
   * total is reported as unknown rather than making every read slow. */
  countBytes: 64 * 1024 * 1024,
  /** Entries one directory listing reports; `ls` shows at most 5000. */
  listEntries: 5000,
});
export type AgentFileLimits = typeof AGENT_FILE_LIMITS;

/** Inspect command: read one file for the agent. Without `offset`/`limit`
 * the whole file is returned (up to `wholeFileBytes`); a larger file is read
 * in line ranges, which the worker streams so any size can be read. */
export const AgentFileRead = z.object({
  method: z.literal("read"),
  // Empty names the checkout itself, refused as a directory like any other.
  path: z.string().max(4096),
  hostPath: z.boolean().optional(),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(5000).optional(),
}).strict();
export type AgentFileRead = z.infer<typeof AgentFileRead>;

/** Inspect command: list one directory for the agent, symlinks included. */
export const AgentDirectoryList = z.object({
  method: z.literal("list"),
  path: z.string().max(4096),
  hostPath: z.boolean().optional(),
}).strict();
export type AgentDirectoryList = z.infer<typeof AgentDirectoryList>;

export type AgentFileWhole = { path: string; size: number; modifiedAt: string; base64: string };
/** Lines `startLine`… of a file too large to return whole. `more` says
 * whether anything follows the last returned line; `totalLines` counts lines
 * as `content.split("\n")` would, or is null past the counting budget. */
export type AgentFileRange = {
  path: string;
  size: number;
  modifiedAt: string;
  range: { startLine: number; lines: string[]; more: boolean; totalLines: number | null };
};
/** What a directory entry is. A symlink carries its `link` text and is typed
 * by what it points to; one that does not resolve is `broken`. */
export type AgentEntryKind = {
  type: "file" | "directory" | "other";
  size: number | null;
  modifiedAt: string | null;
  link?: string;
  broken?: true;
  special?: "fifo" | "socket" | "device";
};
export type AgentDirectoryEntry = AgentEntryKind & { name: string; path: string };
export type AgentDirectory = { directory: string; entries: AgentDirectoryEntry[]; truncated?: true };

/** A checkout-relative path for the agent's reads. Traversal, empty
 * components, backslashes and control characters are refused as before; unlike
 * the synchronization contract, `.git` and `$` are ordinary names here. */
export function agentTreePath(value: string) {
  if (!value || value.length > 4096 || value.includes("\\") || [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || value.split("/").some((part) => !part || part === "." || part === ".."))
    throw new WorkspaceError("unsafe_path", "Checkout paths are relative and may not contain '.' or '..' components, empty components, backslashes or control characters", true);
}

export function formatByteSize(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} bytes`;
}

/** Maps a filesystem failure to a typed refusal naming the path. */
export function agentFileError(error: unknown, label: string): Error {
  if (error instanceof WorkspaceError) return error;
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case "ENOENT":
      return new WorkspaceError("not_found", `No such file or directory: ${label}`);
    case "ENOTDIR":
      return new WorkspaceError("not_found", `No such file or directory: ${label} (a component of the path is not a directory)`);
    case "EACCES":
    case "EPERM":
      return new WorkspaceError("permission_denied", `Permission denied: the worker account cannot read ${label}`);
    case "ELOOP":
      return new WorkspaceError("symlink_loop", `Too many levels of symbolic links resolving ${label}`);
    case "ENAMETOOLONG":
      return new WorkspaceError("unsafe_path", `Path is too long: ${label}`);
    case "EISDIR":
      return new WorkspaceError("is_directory", `${label} is a directory; list it with ls or find`);
    case "ENXIO":
    case "EAGAIN":
    case "EWOULDBLOCK":
      return new WorkspaceError("special_file", `${label} cannot be read without blocking; only regular files can be read`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function notRegularFile(stat: Stats, label: string) {
  if (stat.isDirectory()) return new WorkspaceError("is_directory", `${label} is a directory; list it with ls or find`);
  const kind = stat.isFIFO() ? "a FIFO (named pipe)"
    : stat.isSocket() ? "a socket"
    : stat.isCharacterDevice() ? "a character device"
    : stat.isBlockDevice() ? "a block device"
    : "not a regular file";
  return new WorkspaceError("special_file", `${label} is ${kind}; only regular files can be read, because reading this could block or never end`);
}

/** `stat` with host semantics: every symlink is followed. A final symlink
 * that does not resolve is named as such. */
async function statAgentPath(target: string, label: string): Promise<Stats> {
  try {
    return await fs.stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const link = await fs.readlink(target).catch(() => null);
      if (link !== null) throw new WorkspaceError("not_found", `Broken symbolic link: ${label} -> ${link} (its target does not exist)`);
    }
    throw agentFileError(error, label);
  }
}

/** Opens a regular file for reading, following symlinks. The type is checked
 * before the open, so a FIFO or device is never opened, and again on the
 * opened descriptor, so one swapped in between cannot be read either; the open
 * is non-blocking for that window. */
async function openRegularFile(target: string, label: string): Promise<{ handle: FileHandle; stat: Stats }> {
  const before = await statAgentPath(target, label);
  if (!before.isFile()) throw notRegularFile(before, label);
  let handle: FileHandle;
  try {
    handle = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw agentFileError(error, label);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw notRegularFile(stat, label);
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function tooLargeForWholeRead(label: string, size: number, limit: number, image: boolean) {
  return image
    ? new WorkspaceError("too_large", `${label} is an image of ${formatByteSize(size)} (${size} bytes), over the ${formatByteSize(limit)} read limit`)
    : new WorkspaceError("too_large", `${label} is ${formatByteSize(size)} (${size} bytes), over the ${formatByteSize(limit)} whole-file read limit; pass offset and limit to read it in ranges of lines`);
}

/** Reads the whole opened file, never more than `limit` bytes: a file that
 * grows past the limit while it is read is refused, not cut. */
async function readWhole(handle: FileHandle, label: string, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, limit + 1 - total));
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.length, total));
    } catch (error) {
      throw agentFileError(error, label);
    }
    if (!bytesRead) break;
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
    if (total > limit) throw tooLargeForWholeRead(label, total, limit, false);
  }
  return Buffer.concat(chunks, total);
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
async function looksLikeImage(handle: FileHandle) {
  const head = Buffer.alloc(8);
  const { bytesRead } = await handle.read(head, 0, 8, 0).catch(() => ({ bytesRead: 0 }));
  return (bytesRead >= 8 && head.equals(PNG_SIGNATURE)) || (bytesRead >= 3 && head[0] === 255 && head[1] === 216 && head[2] === 255);
}

/** A whole regular file of at most `limit` bytes, with host semantics. Used by
 * the worker's search for each candidate within its remaining byte budget. */
export async function readAgentFileBytes(target: string, label: string, limit: number = AGENT_FILE_LIMITS.wholeFileBytes): Promise<Buffer> {
  const { handle, stat } = await openRegularFile(target, label);
  try {
    if (stat.size > limit) throw tooLargeForWholeRead(label, stat.size, limit, false);
    return await readWhole(handle, label, limit);
  } finally {
    await handle.close();
  }
}

/** Reads one file for the agent's `read` tool. A file within the whole-file
 * budget is returned whole (the server numbers its lines, detects images and
 * fingerprints it for `edit`). A larger one is refused unless a line range is
 * asked for, and a range is streamed so any size can be read. */
export async function readAgentFile(
  target: string,
  display: string,
  options: { label?: string; offset?: number; limit?: number; limits?: AgentFileLimits } = {},
): Promise<AgentFileWhole | AgentFileRange> {
  const limits = options.limits ?? AGENT_FILE_LIMITS, label = options.label ?? display;
  const { handle, stat } = await openRegularFile(target, label);
  try {
    const modifiedAt = stat.mtime.toISOString();
    if (stat.size <= limits.wholeFileBytes) {
      const bytes = await readWhole(handle, label, limits.wholeFileBytes);
      return { path: display, size: bytes.length, modifiedAt, base64: bytes.toString("base64") };
    }
    if (options.offset === undefined && options.limit === undefined)
      throw tooLargeForWholeRead(label, stat.size, limits.wholeFileBytes, await looksLikeImage(handle));
    const range = await readLineRange(handle, label, options.offset ?? 1, options.limit ?? 2000, limits);
    return { path: display, size: stat.size, modifiedAt, range };
  } finally {
    await handle.close();
  }
}

/** Streams lines `offset`…`offset+limit-1` of an opened file. Lines before the
 * range are skipped without decoding; returned lines are decoded as UTF-8
 * (invalid bytes become U+FFFD, as a log file's occasional stray byte should
 * not make the rest unreadable) and cut after `lineChars` units. A NUL byte up
 * to the end of the range means a binary file, refused as the whole-file read
 * refuses it. Lines are counted as `split("\n")` counts them, so a trailing
 * newline ends in one more, empty, line. About `scanBytes` are read to reach
 * and read the range: a range starting deeper is refused, and once the budget
 * is spent inside the range the line being read is finished (whole, or as far
 * as it is shown) and returned as the last one. */
async function readLineRange(handle: FileHandle, label: string, offset: number, limit: number, limits: AgentFileLimits): Promise<AgentFileRange["range"]> {
  const last = offset + limit - 1, byteCap = limits.lineChars * 4;
  const buffer = Buffer.allocUnsafe(limits.chunkBytes);
  const lines: string[] = [];
  let pending: Buffer[] = [], pendingBytes = 0;
  let position = 0, line = 1, chars = 0, collected = false, countedFrom = 0, totalKnown = true, spent = false;
  const collecting = () => !collected && line >= offset && line <= last;
  const finishLine = () => {
    const text = new TextDecoder("utf-8").decode(Buffer.concat(pending, pendingBytes)).slice(0, limits.lineChars);
    lines.push(text);
    chars += text.length;
    pending = [];
    pendingBytes = 0;
  };
  read: for (;;) {
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.length, position));
    } catch (error) {
      throw agentFileError(error, label);
    }
    if (!bytesRead) break;
    if (!collected && position >= limits.scanBytes) {
      if (line < offset)
        throw new WorkspaceError("too_large", `Line ${offset} of ${label} is beyond the first ${formatByteSize(limits.scanBytes)} of the file; read positions this deep with the shell (tail, sed -n)`);
      spent = true;
    }
    const bytes = buffer.subarray(0, bytesRead);
    position += bytesRead;
    let index = 0;
    while (index < bytes.length) {
      const newline = bytes.indexOf(10, index), end = newline < 0 ? bytes.length : newline;
      if (!collected) {
        const segment = bytes.subarray(index, end);
        if (segment.includes(0)) throw new WorkspaceError("binary_file", `${label} is a binary file and cannot be read as text`);
        if (collecting() && pendingBytes < byteCap) {
          const kept = segment.subarray(0, byteCap - pendingBytes);
          pending.push(Buffer.from(kept));
          pendingBytes += kept.length;
        }
        // Out of budget with this line shown as far as it ever is: stop here.
        if (spent && collecting() && pendingBytes >= byteCap) {
          finishLine();
          collected = true;
          totalKnown = false;
          break read;
        }
      }
      if (newline < 0) break;
      if (collecting()) {
        finishLine();
        if (spent || line === last || chars >= limits.rangeChars) {
          collected = true;
          countedFrom = position - bytes.length + newline + 1;
          if (spent) {
            totalKnown = false;
            break read;
          }
        }
      }
      line++;
      index = newline + 1;
    }
    if (collected && position - countedFrom > limits.countBytes) {
      totalKnown = false;
      break;
    }
  }
  // End of file: the final segment is a line of its own (possibly empty).
  if (totalKnown && collecting()) finishLine();
  return { startLine: offset, lines, more: collected, totalLines: totalKnown ? line : null };
}

function kindOf(stat: Stats): AgentEntryKind {
  const modifiedAt = stat.mtime.toISOString();
  if (stat.isDirectory()) return { type: "directory", size: null, modifiedAt };
  if (stat.isFile()) return { type: "file", size: stat.size, modifiedAt };
  const special = stat.isFIFO() ? "fifo" : stat.isSocket() ? "socket" : stat.isCharacterDevice() || stat.isBlockDevice() ? "device" : undefined;
  return { type: "other", size: null, modifiedAt, ...(special ? { special } : {}) };
}

/** Describes one directory entry. A symlink is typed by what it points to and
 * carries its link text; one that does not resolve (dangling, looping, or
 * unreadable) is `broken`. Null when the entry vanished meanwhile. */
export async function describeAgentEntry(file: string, entry: Dirent): Promise<AgentEntryKind | null> {
  if (entry.isSymbolicLink()) {
    const link = await fs.readlink(file).catch(() => null);
    if (link === null) return null;
    try {
      return { ...kindOf(await fs.stat(file)), link };
    } catch {
      return { type: "other", size: null, modifiedAt: null, link, broken: true };
    }
  }
  try {
    return kindOf(await fs.lstat(file));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]!);
    }
  }));
  return results;
}

/** Lists one directory for the agent. The directory itself may be reached
 * through symlinks; its entries include symlinks (typed by their targets, with
 * their link text), `.git` and special files. Sorted by name and bounded. */
export async function listAgentDirectory(
  target: string,
  display: string,
  childPath: (name: string) => string,
  options: { label?: string; limits?: AgentFileLimits } = {},
): Promise<AgentDirectory> {
  const limits = options.limits ?? AGENT_FILE_LIMITS, label = options.label ?? display;
  const stat = await statAgentPath(target, label);
  if (!stat.isDirectory()) throw new WorkspaceError("not_a_directory", `${label} is not a directory; read it with read`);
  let names: Dirent[];
  try {
    names = await fs.readdir(target, { withFileTypes: true });
  } catch (error) {
    throw agentFileError(error, label);
  }
  names.sort((a, b) => a.name.localeCompare(b.name));
  const selected = names.slice(0, limits.listEntries);
  const described = await mapBounded(selected, 32, (entry) => describeAgentEntry(path.join(target, entry.name), entry));
  const entries: AgentDirectoryEntry[] = [];
  selected.forEach((entry, index) => {
    const kind = described[index];
    if (kind) entries.push({ name: entry.name, path: childPath(entry.name), ...kind });
  });
  return { directory: display, entries, ...(names.length > selected.length ? { truncated: true as const } : {}) };
}
