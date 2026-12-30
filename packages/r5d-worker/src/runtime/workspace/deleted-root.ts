import fs from "node:fs/promises";
import path from "node:path";
import { privateDirectory } from "../storage";
import { WorkspaceError } from "./contracts";
import { removeTree } from "./files";
import { heldByProgram, renameDirectory, syncDirectory } from "./host-files";

/** A start refused because another program has a file open in what is left of the worker's deleted folder (Windows). */
export const WORKER_FOLDER_IN_USE_CODE = "worker_folder_in_use";
/** What a root's first open writes before anything else: which installation it belongs to. */
export const ROOT_BINDING = "installation.json";
/** What nobody could use without the rest: the databases, which a running worker has open, the sync engine's own files,
 * what was on its way out anyway, and the locks that starts archived. */
const RECORDS = /^(?:installation\.json(?:\.[0-9a-f]+\.next)?|state\/workspace\.sqlite(?:-wal|-shm|-journal)?|workspace-sync|deleting|artifact-cache|sync-lock-archived-[^/]+)$/;

/** Whether there is nothing but those records beneath `directory`, and empty folders. */
async function holdsOnlyRecords(root: string, directory = ""): Promise<boolean> {
  for (const entry of await fs.readdir(path.join(root, directory), { withFileTypes: true })) {
    const name = directory ? `${directory}/${entry.name}` : entry.name;
    if (!RECORDS.test(name) && !(entry.isDirectory() && (await holdsOnlyRecords(root, name)))) return false;
  }
  return true;
}

/**
 * Makes a root empty again that somebody deleted while the worker ran, so that this start begins as the first one and
 * downloads everything. Windows deletes no file that a program has open, so the databases stay there, without the
 * binding and without everything that they tell about, and no start could go on with them. (On Linux and macOS they go
 * with the rest.)
 *
 * They go, too. When a part of a repository is left, which another program had open, or whoever deleted the folder
 * stopped halfway, all of it is moved aside: it can hold commits that are nowhere else.
 */
export async function clearDeletedRoot(root: string, log?: (line: string) => void): Promise<void> {
  const left = await fs.readdir(root);
  // Every root that was ever opened has both. Only a first open or a deletion that was cut short leaves the binding alone.
  if (!left.length || (left.includes(ROOT_BINDING) && left.includes("state"))) return;
  try {
    if (await holdsOnlyRecords(root)) {
      for (const name of left) await removeTree(path.join(root, name));
      log?.(`somebody deleted this worker's folder while it ran, all but the files that it had open in ${root}: these are deleted now, too, and it downloads everything again`);
      return;
    }
    const aside = `${root}.left-${new Date().toISOString().replace(/[-:.]/g, "")}`;
    await renameDirectory(root, aside);
    log?.(`somebody deleted a part of this worker's folder: what was left in ${root} is in ${aside} now, and it downloads everything again. Delete that folder once you don't need it`);
    privateDirectory(root);
    await syncDirectory(path.dirname(root));
  } catch (error) {
    if (!heldByProgram(error)) throw error;
    throw new WorkspaceError(WORKER_FOLDER_IN_USE_CODE, `Somebody deleted this worker's folder, and another program still has a file open in what is left of it (${(error as NodeJS.ErrnoException).path ?? root}). Close that program, or restart the worker's computer. The worker tries again by itself.`, true);
  }
}
