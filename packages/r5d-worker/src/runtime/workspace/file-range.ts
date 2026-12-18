import fs from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import { z } from "zod";
import { WorkspaceError } from "./contracts";

/**
 * Byte ranges of a worker file. A worker that reports this capability
 * answers an `inspect raw` that names `offset` and `length` with that slice of
 * the file, whatever the file's size, instead of the whole file of at most
 * 8 MiB: the chat's previews and downloads read any file the worker may read,
 * a slice at a time. Each slice reports the file's size and `version` (its
 * identity and last change, from `stat`); a read that names a `version` is
 * refused with `file_changed` once the file is another, so the slices of one
 * preview or download come from one file. A worker without the capability
 * ignores the fields and answers with the whole file.
 */
export const WORKER_FILE_RANGES_CAPABILITY = "workerFileRanges";

/** The most one ranged read returns: the single-read budget, below the relay's result cap. */
export const WORKER_FILE_RANGE_MAX_BYTES = 8 * 1024 * 1024;

const Offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** A file's version as a ranged read reports it: printable ASCII, so it travels in a header and a query. */
export const WorkerFileVersion = z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/);

/** The fields that make an `inspect raw` a ranged read. */
export const WorkerFileRange = z
  .object({
    offset: Offset,
    length: z.number().int().min(1).max(WORKER_FILE_RANGE_MAX_BYTES),
    version: WorkerFileVersion.optional(),
  })
  .strict();
export type WorkerFileRange = z.infer<typeof WorkerFileRange>;

/** A ranged read's answer: `base64` holds the bytes from `offset` (none past the end), `fileSize` the whole file's size. */
export const WorkerFileRangeResult = z
  .object({
    path: z.string(),
    base64: z.string(),
    offset: Offset,
    fileSize: Offset,
    modifiedAt: z.string(),
    version: WorkerFileVersion,
  })
  .strict();
export type WorkerFileRangeResult = z.infer<typeof WorkerFileRangeResult>;

/** Which file a path names and when it last changed: another file, or a write to this one, is another version. */
export function fileVersion(stat: Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/**
 * One slice of a single-link regular file, under the same rules as a whole
 * read of it (`readRegular`, `readHostRegular`): the final component is never
 * followed. The file is stat'ed before and after the read, so a slice is all
 * of one version.
 */
export async function readRegularRange(file: string, range: WorkerFileRange): Promise<Omit<WorkerFileRangeResult, "path">> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1) throw new WorkspaceError("unsafe_file", "Only single-link regular files accepted");
    const version = fileVersion(before);
    if (range.version !== undefined && range.version !== version) throw new WorkspaceError("file_changed", "The file changed since the version asked for");
    const length = Math.max(0, Math.min(range.length, before.size - range.offset));
    const bytes = Buffer.alloc(length);
    for (let read = 0; read < length; ) {
      const { bytesRead } = await handle.read(bytes, read, length - read, range.offset + read);
      if (!bytesRead) throw new WorkspaceError("file_changed", "The file shrank while it was read");
      read += bytesRead;
    }
    if (fileVersion(await handle.stat()) !== version) throw new WorkspaceError("file_changed", "The file changed while it was read");
    return { base64: bytes.toString("base64"), offset: range.offset, fileSize: before.size, modifiedAt: before.mtime.toISOString(), version };
  } finally {
    await handle.close();
  }
}
