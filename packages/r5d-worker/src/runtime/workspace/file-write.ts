import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { canonicalJson, RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { WORKER_CANNOT_SAVE_CODE } from "@ricsam/r5d-api/worker-execution";
import { UNHELD_NAMES_CODE } from "@ricsam/r5d-api/worker-state";
import { unrecordedProblem, unrecordedRequestMessage } from "../store-problem";
import { WorkspaceError } from "./contracts";
import { durableJson, noSymlinkAncestors, readHostRegular, readRegular } from "./files";
import { blockedByScanner, heldByProgram, replaceFile, syncDirectory } from "./host-files";
import { safeTreePath } from "./storage-wire";
import { diskRules } from "./sync/disk-rules";

export const WorkspaceFileWrite = z.object({
  method: z.literal("fileWrite"),
  id: RuntimeId,
  path: z.string().min(1).max(4096),
  hostPath: z.boolean().optional(),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  intentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  base64: z.string().max(1_048_576),
}).strict().superRefine((value, ctx) => {
  if (value.hostPath) {
    if ((!path.isAbsolute(value.path) && !value.path.startsWith("~/") && !value.path.startsWith("$OTTI_ROOT/")) || value.path.includes("\0"))
      ctx.addIssue({ code: "custom", path: ["path"], message: "Host paths must be absolute or home-relative" });
    return;
  }
  try { safeTreePath(value.path); }
  catch { ctx.addIssue({ code: "custom", path: ["path"], message: "Workspace paths must be safe and relative" }); }
});
export type WorkspaceFileWrite = z.infer<typeof WorkspaceFileWrite>;
export const WorkspaceFileWriteLookup = z.object({ method: z.literal("fileWriteResult"), id: RuntimeId }).strict();

/**
 * A file tool's write (`write`, `edit`), for a workspace's files and a remote's: once for its ID, however often it is
 * asked for, and only where the file still is as the tool read it (`expectedSha256`).
 *
 * The new content is made beside the file and takes its place in one step, a rename. So its outcome is always known:
 *
 * - **Up to the rename nothing was written.** Whatever fails there is a definite refusal, and nothing of the write stays.
 * - **From the rename on it is written,** whatever becomes of the file: another program may take it, or its folder, away
 *   at once.
 * - **Cut off** by the end of its worker, it is told by its receipt, which is saved once the content stands beside the
 *   file: the content is still there, or it took the file's place.
 *
 * So a write never keeps its checkout from anything.
 */

const FILE_WRITE_BYTES = 768 * 1024;
const FILE_BYTES = 8 * 1024 * 1024;

export type FileWriteResult = {
  method: "fileWrite";
  id: string;
  userId: string;
  sessionId: string;
  path: string;
  sha256: string;
  gitBlobHash: string;
  size: number;
  modifiedAt: string;
  requestHash: string;
  intentHash?: string;
};
export type FileWriteOutcome = { state: "absent" } | { state: "completed"; result: FileWriteResult };
type Receipt = { id: string; hash: string } & (
  | { state: "completed"; result: FileWriteResult }
  /** Its content is made. One an earlier release left doesn't say where. */
  | { state: "pending"; target?: string; expectedSha256?: string | null; result?: FileWriteResult }
);

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const orNull = <T>(found: Promise<T>): Promise<T | null> => found.catch((error: unknown) => (missing(error) ? null : Promise.reject(error)));
const readReceipt = (file: string): Promise<Receipt | null> => orNull(readRegular(file, 1024 * 1024).then((bytes) => JSON.parse(bytes.toString()) as Receipt));
/** Where a write's content stands until it takes the file's place: under a name that is never synchronized
 * (`APPLY_TEMPORARY`), and the same each time the write is asked for. */
const contentBeside = (target: string, id: string) => path.join(path.dirname(target), `.r5d-sync-${sha256(id).slice(0, 16)}`);

/** One write at a time for each file; who asks what became of one waits for it. */
const turns = new Map<string, Promise<unknown>>();
async function inTurn<T>(target: string, task: () => Promise<T>): Promise<T> {
  const turn = (turns.get(target) ?? Promise.resolve()).then(task, task);
  turns.set(target, turn);
  try {
    return await turn;
  } finally {
    if (turns.get(target) === turn) turns.delete(target);
  }
}

/** A file that another program has open: Windows lets nobody read it, or replace it. */
export const FILE_IN_USE_CODE = "file_in_use";
const fileInUse = (label: string) => `${label} is open in another program on this computer that keeps others from changing it. Nothing was written; close that program or let it finish, then write the file again.`;
/** Refuses a write to a file with a name Windows can't hold: `a:b` would go into a stream of the file `a`, `what?.md`
 * fails, and `aux.ts` is a file no program there opens and no other worker gets. */
function refuseUnheldFile(file: string, label: string) {
  const { holdsName } = diskRules();
  if (!holdsName) return;
  const name = file.slice(path.parse(file).root.length).split(/[\\/]/).find((part) => part && part !== "." && part !== ".." && !holdsName(part));
  if (name) throw new WorkspaceError(UNHELD_NAMES_CODE, `Windows can't hold a file or folder called ${JSON.stringify(name)}. ${label} was not written: choose another name, or write it on a worker on Linux, macOS or in WSL.`);
}

/** What a write that failed before the rename answers: a definite refusal, with its reason. `replacing`: the rename is
 * what failed. */
function fileNotWritten(error: unknown, label: string, replacing: boolean): WorkspaceError {
  const refusal = (code: string, message: string) => new WorkspaceError(code, message, true);
  if (error instanceof WorkspaceError) return refusal(error.code, error.message);
  if (blockedByScanner(error)) return refusal("write_failed", `${label} was not written: Windows refuses it, as it does when a virus scanner such as Windows Security takes the content for a virus.`);
  if (replacing && heldByProgram(error)) return refusal(FILE_IN_USE_CODE, fileInUse(label));
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    // Windows: a program keeps the file to itself, so not even a read is possible.
    case "EBUSY":
      return refusal(FILE_IN_USE_CODE, fileInUse(label));
    case "EACCES":
    case "EPERM":
      return refusal("permission_denied", `Permission denied: the worker account may not write ${label}`);
    case "EROFS":
      return refusal("permission_denied", `${label} is on a read-only file system`);
    case "ENOSPC":
      return refusal("disk_full", `${label} was not written: the disk it is on is full`);
    case "EDQUOT":
      return refusal("disk_full", `${label} was not written: the disk quota is used up`);
    case "ELOOP":
      return refusal("symlink_loop", `Too many levels of symbolic links resolving ${label}`);
    case "ENOTDIR":
      return refusal("unsafe_path", `A component of ${label} is not a directory`);
    case "ENAMETOOLONG":
      return refusal("unsafe_path", `Path is too long: ${label}`);
  }
  return refusal("write_failed", `${label} was not written: ${error instanceof Error ? error.message : String(error)}`);
}

type Target = {
  /** The file, absolute. */
  file: string;
  /** The file as refusals name it. */
  label: string;
  /** The checkout it is in, whose files are written only through real directories; null for any other path of the host. */
  checkout: string | null;
};
const readTarget = ({ file, checkout }: Target) => orNull((checkout === null ? readHostRegular : readRegular)(file, FILE_BYTES));

/** The preconditions, which only read. Answers the mode the file is to have.
 *
 * The write contract is strict: an existing parent must be a directory (in a checkout, never a symlink) and the file
 * itself a single-link regular file, never a link. The agent can read files it may not write this way (a symlinked or
 * hard-linked package in node_modules, a checkout's symlink, a read-only system file). */
async function inspectTarget(target: Target, expectedSha256: string | null): Promise<number> {
  const { file, label, checkout } = target;
  refuseUnheldFile(file, label);
  let current = checkout ?? path.parse(file).root, writable = current;
  for (const part of file.slice(current.length).split(path.sep).filter(Boolean).slice(0, -1)) {
    current = path.join(current, part);
    const stat = await orNull(checkout === null ? fs.stat(current) : fs.lstat(current));
    if (!stat) break;
    const parent = checkout === null ? current : path.relative(checkout, current);
    if (checkout !== null && stat.isSymbolicLink())
      throw new WorkspaceError("unsafe_path", `${parent} is a symbolic link; in a checkout, file tools write only through real directories, so a linked directory (such as a package in node_modules) is never changed in place`);
    if (!stat.isDirectory()) throw new WorkspaceError("unsafe_path", `File parent ${parent} is not a directory`);
    writable = current;
  }
  const existing = await orNull(fs.lstat(file));
  if (existing?.isSymbolicLink())
    throw new WorkspaceError("unsafe_path", `${label} is a symbolic link; file tools write only regular files, never through a link, so edit the file it points to instead`);
  if (existing && !existing.isFile()) throw new WorkspaceError("unsafe_file", `${label} is not a regular file`);
  if (existing && existing.nlink !== 1)
    throw new WorkspaceError("unsafe_file", `${label} has ${existing.nlink} hard links; file tools write only single-link files, because an in-place write would also change every linked copy (a package manager's store, for example)`);
  if (existing && existing.size > FILE_BYTES) throw new WorkspaceError("too_large", `${label} is over the 8 MiB file-tool write limit`);
  // The write makes its content beside the file and renames it into place, which needs the directory (or the ancestor
  // it creates missing directories in) to be writable, not the file.
  await fs.access(writable, constants.W_OK | constants.X_OK);
  await sameAsRead(target, expectedSha256);
  return existing ? existing.mode & 0o777 : 0o644;
}
async function sameAsRead(target: Target, expectedSha256: string | null) {
  const now = await readTarget(target);
  if ((now === null ? null : sha256(now)) !== expectedSha256) throw new WorkspaceError("file_changed", "File changed since it was read; read it again before editing");
}

/** Whether a write that was cut off took the file's place. Its content was made, so it did unless that is still beside
 * the file. Only a power failure can take that along: the file then holds what the tool had read. */
async function tookItsPlace(receipt: { id: string; target: string; expectedSha256: string | null; result: FileWriteResult }): Promise<boolean> {
  if (await orNull(fs.lstat(contentBeside(receipt.target, receipt.id)))) return false;
  const now = await readHostRegular(receipt.target, FILE_BYTES).then(sha256, () => null);
  return now === null || now === receipt.result.sha256 || now !== receipt.expectedSha256;
}
/** Settles a write that was cut off: its result, now recorded; or null, and nothing of it is left. */
async function settle(receiptFile: string, receipt: Extract<Receipt, { state: "pending" }>): Promise<FileWriteResult | null> {
  const { id, hash, target, expectedSha256, result } = receipt;
  if (target === undefined || expectedSha256 === undefined || result === undefined)
    throw new WorkspaceError("product_action_unknown", "An earlier release of this worker was cut off in this write; read the file to see whether it was written");
  if (!(await tookItsPlace({ id, target, expectedSha256, result }))) {
    await withdraw(receiptFile, contentBeside(target, id));
    return null;
  }
  await durableJson(receiptFile, { id, hash, state: "completed", result } satisfies Receipt);
  return result;
}
/** Takes back a write that never took the file's place. The receipt goes first: without the content beside the file it
 * would say that it did. */
async function withdraw(receiptFile: string, content: string) {
  await fs.rm(receiptFile, { force: true });
  await fs.rm(content, { force: true });
}

/** Writes a file as a file tool asks. `admit` refuses what the file's checkout can't take now; a repeated write that
 * is finished answers all the same. */
export async function writeFileOnce(input: {
  /** Where the write's receipt is kept, by its ID. */
  receipt: string;
  request: WorkspaceFileWrite;
  userId: string;
  sessionId: string;
  target: Target;
  admit?: () => void;
}): Promise<FileWriteResult> {
  const { request, userId, sessionId, target } = input, { file, label } = target, { id, expectedSha256 } = request;
  const bytes = Buffer.from(request.base64, "base64");
  if (bytes.toString("base64") !== request.base64 || bytes.length > FILE_WRITE_BYTES)
    throw new WorkspaceError("invalid_input", "Expected canonical base64 for at most 768 KiB", true);
  const hash = sha256(canonicalJson({ ...request, userId, sessionId }));
  return inTurn(file, async () => {
    const receipt = await readReceipt(input.receipt);
    if (receipt && receipt.hash !== hash) throw new WorkspaceError("operation_payload_mismatch", "Action ID already bound to different input", true);
    const finished = receipt && (receipt.state === "completed" ? receipt.result : await settle(input.receipt, receipt));
    if (finished) return finished;
    const content = contentBeside(file, id);
    let result: FileWriteResult, replacing = false;
    try {
      input.admit?.();
      const mode = await inspectTarget(target, expectedSha256);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
      if (target.checkout !== null) await noSymlinkAncestors(path.dirname(file));
      // One that was cut off before its receipt was saved.
      await fs.rm(content, { force: true });
      const handle = await fs.open(content, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), mode);
      let modifiedAt: Date;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
        modifiedAt = (await handle.stat()).mtime;
      } finally {
        await handle.close();
      }
      result = {
        method: "fileWrite", id, userId, sessionId, path: request.path,
        sha256: sha256(bytes), gitBlobHash: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
        size: bytes.length, modifiedAt: modifiedAt.toISOString(), requestHash: hash, ...(request.intentHash ? { intentHash: request.intentHash } : {}),
      };
      await durableJson(input.receipt, { id, hash, state: "pending", target: file, expectedSha256, result } satisfies Receipt).catch((error: unknown) => {
        const problem = unrecordedProblem(error, path.dirname(input.receipt));
        throw problem ? new WorkspaceError(WORKER_CANNOT_SAVE_CODE, unrecordedRequestMessage(problem), true) : error;
      });
      // Again right before the rename: somebody may have edited the file meanwhile.
      await sameAsRead(target, expectedSha256);
      // On Windows a file that another program has open (an editor, a scanner)
      // can't be replaced for that moment: tried again briefly.
      replacing = true;
      await replaceFile(content, file);
    } catch (error) {
      await withdraw(input.receipt, content).catch(() => undefined);
      throw fileNotWritten(error, label, replacing);
    }
    await syncDirectory(path.dirname(file)).catch(() => undefined);
    // A disk that takes no receipt now doesn't undo the write: the one it has tells it (`settle`).
    await durableJson(input.receipt, { id, hash, state: "completed", result } satisfies Receipt).catch(() => undefined);
    return result;
  });
}

/** What became of the write whose receipt this is: `absent` where nothing was written. */
export async function fileWriteOutcome(receiptFile: string, identity: { userId: string; sessionId: string }): Promise<FileWriteOutcome> {
  const receipt = await readReceipt(receiptFile);
  if (!receipt) return { state: "absent" };
  if (receipt.state === "pending" && receipt.target !== undefined)
    return inTurn(receipt.target, async () => {
      const latest = await readReceipt(receiptFile);
      return answer(latest && (latest.state === "completed" ? latest.result : await settle(receiptFile, latest)), identity);
    });
  return answer(receipt.state === "completed" ? receipt.result : await settle(receiptFile, receipt), identity);
}
function answer(result: FileWriteResult | null, identity: { userId: string; sessionId: string }): FileWriteOutcome {
  if (!result) return { state: "absent" };
  if (result.method !== "fileWrite" || result.userId !== identity.userId || result.sessionId !== identity.sessionId)
    throw new WorkspaceError("operation_payload_mismatch", "This action belongs to another operation or conversation");
  return { state: "completed", result };
}
