import { randomBytes } from "node:crypto";
import { promises as fs, readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readPrivateJson, renamePatiently } from "../runtime/storage";
import { durableJson, removeTree } from "../runtime/workspace/files";
import { windowsKeeperFolderSockets } from "./keeper-socket";

/**
 * The end of a worker's removal from its account:
 * the deletion of its data directory, `<root>/personal/<key>/`, once it
 * stopped, and the marker that lets a start finish what a process killed in
 * the middle of it left.
 *
 * The directory is renamed beside itself first (`.removed-<key>-<random>`),
 * in one step, so that nothing of it is left at its own path while its files
 * are deleted. Where the rename fails (Windows, a file in use), it is deleted
 * in place, as far as it goes. Either way its marker (`removal.json`) goes
 * last: as long as anything else of it is left, the marker is too, and the
 * next start of the worker finishes the deletion instead of starting a new
 * worker there.
 */
export const REMOVAL_MARKER = "removal.json";
/** Where a data directory is deleted from: `.removed-<key>-<16 hex digits>`. */
const REMOVED_PREFIX = ".removed-";

/** What the marker records: the removal, and the registration its stop report names. */
export const RemovalMarker = z
  .object({ removalId: z.string().uuid(), deleteFiles: z.literal(true), resourceId: z.string().min(1).max(200), instanceId: z.string().min(1).max(200) })
  .strict();
export type RemovalMarker = z.infer<typeof RemovalMarker>;

/** What became of a data directory: `deleted`, or `partial` with the path
 * left over (the directory it was renamed to, or the directory itself) and
 * the first failure, one line. */
export type DataDeletion = { files: "deleted"; leftover: null } | { files: "partial"; leftover: string; detail: string };

/** Records, privately and durably, that this worker deletes its data
 * directory: written once the server acknowledged the removal, before the
 * worker stops. */
export function writeRemovalMarker(directory: string, marker: RemovalMarker): Promise<void> {
  return durableJson(path.join(directory, REMOVAL_MARKER), marker);
}

/** The copies of `directory` that a removal renamed and did not finish deleting. */
function renamedCopies(directory: string): string[] {
  const parent = path.dirname(directory), prefix = `${REMOVED_PREFIX}${path.basename(directory)}-`;
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    // No parent (nothing of this worker is left), or one it can't read: none it could delete either.
    return [];
  }
  return names.filter((name) => name.startsWith(prefix) && /^[0-9a-f]{16}$/.test(name.slice(prefix.length))).map((name) => path.join(parent, name));
}

function readMarker(directory: string): RemovalMarker | null {
  try {
    const parsed = RemovalMarker.safeParse(readPrivateJson(path.join(directory, REMOVAL_MARKER)));
    return parsed.success ? parsed.data : null;
  } catch {
    // None (ENOENT), or a file this worker did not write: nothing is deleted for it.
    return null;
  }
}

/** The removal an earlier process of this worker acknowledged and did not
 * finish, as its marker records it: in its data directory (killed before it
 * renamed it, or deleting it in place) or in a renamed copy beside it.
 * Null when there is none. */
export function interruptedRemoval(directory: string): RemovalMarker | null {
  for (const candidate of [directory, ...renamedCopies(directory)]) {
    const marker = readMarker(candidate);
    if (marker) return marker;
  }
  return null;
}

/** `EACCES: permission denied, unlink '…'`: one bounded line. */
function failureLine(error: unknown): string {
  const failure = error as NodeJS.ErrnoException | null;
  const message = failure instanceof Error ? failure.message : String(error);
  const text = failure?.path && !message.includes(failure.path) ? `${message} (${failure.path})` : message;
  return text.replace(/\s+/g, " ").trim().slice(0, 1000);
}

/** Deletes `target`, its marker last: the first failure, or null once it is gone. */
async function deleteMarkerLast(target: string): Promise<unknown> {
  let names: string[];
  try {
    names = await fs.readdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return error;
  }
  let failure: unknown = null;
  for (const name of names) {
    if (name === REMOVAL_MARKER) continue;
    await removeTree(path.join(target, name)).catch((error: unknown) => {
      failure ??= error;
    });
  }
  // Something is left: so is the marker, for the next start to finish it.
  if (failure) return failure;
  return removeTree(target).then(
    () => null,
    (error: unknown) => error,
  );
}

/**
 * Deletes a worker's data directory and what an earlier removal left of it
 * (its renamed copies), and on Windows the keepers' sockets, which belong to
 * no other worker: beside it (`<key>.sock` and a later generation's
 * `<key>-<n>.sock`), and those in this account's folder in %ProgramData%
 * (`keeperSocketPath`). `personal/` and the root above it go too when nothing
 * else is left in them, and so does that folder: other workers on the same
 * root (another label, another server) keep theirs, and nothing outside them
 * is touched. Never throws: what could not be deleted is the answer.
 */
export async function deleteWorkerData(directory: string): Promise<DataDeletion> {
  const parent = path.dirname(directory), name = path.basename(directory);
  const targets = renamedCopies(directory);
  const aside = path.join(parent, `${REMOVED_PREFIX}${name}-${randomBytes(8).toString("hex")}`);
  try {
    renamePatiently(directory, aside);
    targets.unshift(aside);
  } catch (error) {
    // Gone already (a start that finishes a removal), or it can't be renamed
    // (Windows: a file in use): deleted where it is.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") targets.unshift(directory);
  }
  let leftover: { path: string; detail: string } | null = null;
  for (const target of targets) {
    const failure = await deleteMarkerLast(target);
    if (failure && !leftover) leftover = { path: target, detail: failureLine(failure) };
  }
  if (process.platform === "win32") {
    // Every keeper generation's socket (`keeperSocketPath`), `<name>.sock` and
    // `<name>-<n>.sock`, and the Git channel's (`gitChannelSocketPath`).
    const places = [{ folder: parent, name }];
    try {
      places.push(windowsKeeperFolderSockets(directory));
    } catch {
      // Windows can't say which account this is: no folder of its own to look in.
    }
    for (const place of places) {
      const sockets = await fs.readdir(place.folder).catch(() => [] as string[]);
      for (const socket of sockets.filter((entry) => entry.startsWith(place.name) && /^(?:-(?:[1-9][0-9]{0,5}|git))?\.sock$/.test(entry.slice(place.name.length))))
        await fs.rm(path.join(place.folder, socket), { force: true }).catch(() => undefined);
    }
    // The account's folder, when no other root's sockets are in it.
    if (places[1]) await fs.rmdir(places[1].folder).catch(() => undefined);
  }
  // Only empty directories: rmdir deletes nothing else, and the first one
  // that holds something keeps the one above it too.
  for (const empty of [parent, path.dirname(parent)]) {
    try {
      await fs.rmdir(empty);
    } catch {
      break;
    }
  }
  return leftover ? { files: "partial", leftover: leftover.path, detail: leftover.detail } : { files: "deleted", leftover: null };
}
