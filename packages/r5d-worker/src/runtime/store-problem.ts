import { statfsSync } from "node:fs";
import { ExecutorError } from "./protocol";
import { storeFailureCode } from "./storage";
import { WorkspaceError } from "./workspace/contracts";

/**
 * Why a worker or its keeper can't save what it records, in the words a
 * person or an agent reads: the failure's code (`ENOSPC`, `SQLITE_FULL`),
 * where it is known, the room left on the disk, and the directory on it.
 */
export type StoreProblem = { code?: string; freeBytes?: number | null; directory?: string };

/** A disk with less room than this is full. */
const FULL_DISK_BYTES = 1024 * 1024;
/** One with less than this is nearly full: another keeper's store, which has
 * files of its own, could save next to nothing there either. */
const NEARLY_FULL_DISK_BYTES = 16 * 1024 * 1024;

/** The problem as it is now: `code`, and the room left where `directory` is. */
export function storeProblem(directory: string, code?: string): StoreProblem {
  let freeBytes: number | null = null;
  try {
    const stat = statfsSync(directory);
    freeBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch {
    // Not known: then the code counts alone.
  }
  return { ...(code ? { code } : {}), freeBytes: Number.isFinite(freeBytes) ? freeBytes : null, directory };
}
const lessRoomThan = (problem: StoreProblem, bytes: number) => typeof problem.freeBytes === "number" && problem.freeBytes < bytes;
const diskFull = (problem: StoreProblem) => problem.code === "ENOSPC" || problem.code === "SQLITE_FULL" || lessRoomThan(problem, FULL_DISK_BYTES);
/** Whether the disk is full, or nearly. */
export const lacksRoom = (problem: StoreProblem) => diskFull(problem) || lessRoomThan(problem, NEARLY_FULL_DISK_BYTES);

export function storeProblemReason(problem: StoreProblem): string {
  const { code, directory } = problem, disk = directory ? `the disk of ${directory}` : "its disk";
  if (diskFull(problem)) return `${disk} is full`;
  if (code === "EDQUOT") return `the disk quota${directory ? ` for ${directory}` : ""} is used up`;
  if (code === "EROFS" || code?.startsWith("SQLITE_READONLY")) return `${disk} can only be read`;
  if (lacksRoom(problem)) return `${disk} is nearly full`;
  // An earlier release's keeper names no reason, and does not try again.
  return `writing its files${directory ? ` in ${directory}` : ""} ${code ? `fails (${code})` : "failed"}`;
}
const onceItCan = (problem: StoreProblem) => (lacksRoom(problem) ? "there is room" : "it can");

/** Why new commands are refused while nothing the worker has could record
 * them. `recovers`: commands that already run go on, and what they print is
 * kept (`host-store-recovery-v1`); an earlier release's keeper stops one that
 * prints. */
export function storeProblemMessage(problem: StoreProblem, recovers: boolean): string {
  return `This worker can't save what commands print or how they end: ${storeProblemReason(problem)}. So it starts no new command. ${recovers ? "Commands that already run go on, and what they print is saved later. " : ""}New ones start again by themselves once ${onceItCan(problem)}.`;
}
/** Why anything else is refused that the worker must record before it does it. */
export const unrecordedRequestMessage = (problem: StoreProblem): string =>
  `This worker can't record what it is asked to do: ${storeProblemReason(problem)}. So nothing of this request was done. It takes such requests again by itself once ${onceItCan(problem)}.`;

/** Says in the worker's log that the disk refuses what the store `name` holds
 * (`StoreLog`), once until it takes it again. */
export const refusedByDisk = (name: string, log: (line: string) => void) => (error: unknown, again: boolean) => {
  if (!again) log(`${name}: the disk did not take what was written last (${storeFailureCode(error)}); trying again every second`);
};

const DISK_FAILURE = /^(?:ENOSPC|EDQUOT|EROFS|EIO|SQLITE_(?:FULL|IOERR|READONLY|CANTOPEN)[A-Z_]*)$/;
/** Whether a write failed because the disk took nothing. */
export const isDiskFailure = (error: unknown): boolean => DISK_FAILURE.test(storeFailureCode(error));
/** Makes a write whose failure on such a disk is no reason to fail what it is
 * part of: the record is behind, or made later. Answers whether the disk took
 * it. */
export function recorded(write: () => void): boolean {
  try {
    write();
    return true;
  } catch (error) {
    if (!isDiskFailure(error)) throw error;
    return false;
  }
}

/** Why something could not be recorded or prepared in `directory`, when the
 * disk is why; null when it failed for another reason. A refusal says why by
 * itself, but for a failed Git command, which names nothing. */
export function unrecordedProblem(error: unknown, directory: string): StoreProblem | null {
  if ((error instanceof WorkspaceError && error.code !== "git_failed") || error instanceof ExecutorError) return null;
  const problem = storeProblem(directory, isDiskFailure(error) ? storeFailureCode(error) : undefined);
  return problem.code || diskFull(problem) ? problem : null;
}
/** The refusal of a start that failed because of the disk before anything of
 * it reached the keeper: definite, with why. Any other failure is itself. */
export function refuseUnrecordedStart(error: unknown, directory: string): unknown {
  const problem = unrecordedProblem(error, directory);
  return problem ? new ExecutorError("reconciliation_required", storeProblemMessage(problem, true), true) : error;
}
