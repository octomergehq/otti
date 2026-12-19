/**
 * Agents' command output kept by the server: what a worker or remote uploads
 * once one of its agents' commands ended (`CommandOutputUpload`, the relay's
 * `output` route) and what the server answers for each command
 * (`CommandOutputRunAnswer`). Shared by the worker and the server.
 *
 * A command's output is uploaded whole, once it ended, in chunks of at most
 * `COMMAND_OUTPUT_CHUNK_BYTES` per stream, in order. Each chunk names where it
 * starts in each stream (`from`) and its place in the sequence (`seq`); the
 * server keeps them by run and sequence, so a chunk sent again changes nothing,
 * and a chunk out of turn is answered with where the server stands
 * (`continue`). Once the server holds the last chunk it answers `stored`: from
 * then on it reads the command's output from its own copy, and the worker may
 * delete its own once its retention period has passed, after the server
 * confirmed again that it still holds it (`confirm`, `held`): a restore of the
 * server's database may have taken the upload back.
 */
import { z } from "zod";
import { RuntimeId } from "./runtime-protocol";

/** The version of the upload a server takes. A server that keeps command
 * output names it in its poll answers as `commandOutput`; a worker uploads
 * only while the latest answer named a version it speaks, and deletes nothing
 * of its own otherwise. */
export const COMMAND_OUTPUT_PROTOCOL = 1;
/** The poll answer's field that carries `COMMAND_OUTPUT_PROTOCOL`. */
export const COMMAND_OUTPUT_POLL_FIELD = "commandOutput";
/** A worker or remote that uploads its agents' command output advertises
 * this capability. */
export const COMMAND_OUTPUT_UPLOAD_CAPABILITY = "commandOutputUpload";

/** The most bytes of one stream a chunk carries. */
export const COMMAND_OUTPUT_CHUNK_BYTES = 1024 * 1024;
/** The most order runs a chunk carries: a chunk whose order grows past it
 * ends early. The server takes up to twice as many. */
export const COMMAND_OUTPUT_CHUNK_ORDER_RUNS = 16_384;
/** The most runs one request carries. */
export const COMMAND_OUTPUT_REQUEST_RUNS = 64;
/** The most output bytes (both streams of every chunk) one request carries. */
export const COMMAND_OUTPUT_REQUEST_BYTES = 4 * 1024 * 1024;
/** The most output bytes of one run the server keeps, what a worker's keeper
 * keeps of a run by default: a run that kept more on its worker is uploaded
 * from its last this many bytes. */
export const COMMAND_OUTPUT_RUN_MAX_BYTES = 64 * 1024 * 1024;

/** An agent's command: `shell:…` on a worker with a workspace, `remote:…` on a
 * remote. A person's own terminal (`terminal:…`) is not one. */
export function isAgentCommandRunId(runId: string): boolean {
  return runId.startsWith("shell:") || runId.startsWith("remote:");
}

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), "Expected a timestamp");
/** Canonical base64 of at most `COMMAND_OUTPUT_CHUNK_BYTES` bytes. */
const Base64 = z
  .string()
  .max(Math.ceil(COMMAND_OUTPUT_CHUNK_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "Expected base64");

/** A settled run's final receipt as its keeper gave it: the fields the
 * server reads are checked, the rest kept as they are (a later keeper may
 * add some). */
export const CommandOutputReceipt = z
  .object({
    operationId: RuntimeId,
    userId: RuntimeId,
    sessionId: z.string().max(200).nullable(),
    state: z.enum(["completed", "cancelled"]),
    pid: z.number().int().nullable(),
    pty: z.boolean(),
    stdoutBytes: count,
    stderrBytes: count,
    exitCode: z.number().int().nullable(),
    signal: z.string().max(64).nullable(),
    reason: z.string().max(200).nullable(),
    stdoutDroppedBytes: count.optional(),
    stderrDroppedBytes: count.optional(),
  })
  .passthrough();
export type CommandOutputReceipt = z.infer<typeof CommandOutputReceipt>;

/** What the lists show of a run, from its worker's own record of it: its
 * command line (at most 128 arguments of 4096 characters, as the worker's
 * state report bounds it), its directory and checkout, and its times. */
export const CommandOutputFacts = z
  .object({
    argv: z.array(z.string().max(4096)).max(128),
    commandTruncated: z.boolean(),
    cwd: z.string().max(4096),
    workbenchId: RuntimeId.optional(),
    startedAt: timestamp,
    updatedAt: timestamp.optional(),
    completedAt: timestamp,
    receipt: CommandOutputReceipt,
  })
  .strict();
export type CommandOutputFacts = z.infer<typeof CommandOutputFacts>;

/** The order of a chunk's bytes: runs of one stream (0 stdout, 1 stderr) and
 * their byte counts, as an ordered keeper read answers it. */
export const CommandOutputOrder = z
  .array(z.tuple([z.union([z.literal(0), z.literal(1)]), z.number().int().positive()]))
  .max(COMMAND_OUTPUT_CHUNK_ORDER_RUNS * 2);
export type CommandOutputOrder = z.infer<typeof CommandOutputOrder>;

/** One chunk of a run's output: `seq` from 0, `from` where it starts in each
 * stream (stdout's, stderr's), each stream's bytes, their order when the
 * keeper recorded it (every chunk of a run has one, or none has), and whether
 * it is the run's last. */
export const CommandOutputChunk = z
  .object({
    seq: z.number().int().nonnegative().max(1_000_000),
    from: z.tuple([count, count]),
    stdout: Base64,
    stderr: Base64,
    order: CommandOutputOrder.optional(),
    last: z.boolean(),
  })
  .strict();
export type CommandOutputChunk = z.infer<typeof CommandOutputChunk>;

/** One run's part of a request: `facts` with its first chunk. `backlog`: the
 * run ended before its worker first uploaded anything, so its output was not
 * kept until now; the server takes it only while the account's storage has
 * room to spare, and answers `deferred` otherwise. */
export const CommandOutputRunUpload = z
  .object({
    runId: RuntimeId,
    sessionId: RuntimeId,
    facts: CommandOutputFacts.optional(),
    chunk: CommandOutputChunk,
    backlog: z.literal(true).optional(),
  })
  .strict();
export type CommandOutputRunUpload = z.infer<typeof CommandOutputRunUpload>;

/** The most runs one request asks the server to confirm. */
export const COMMAND_OUTPUT_CONFIRM_RUNS = 256;
/** The relay's `output` request carries these, beside the resource's
 * `instanceId`: runs to upload, and runs whose copy the worker is about to
 * delete (`confirm`), which the server answers with those it holds whole
 * (`held`). A run it does not hold is uploaded again. */
export const CommandOutputUpload = z
  .object({
    runs: z.array(CommandOutputRunUpload).max(COMMAND_OUTPUT_REQUEST_RUNS),
    confirm: z.array(RuntimeId).max(COMMAND_OUTPUT_CONFIRM_RUNS).optional(),
  })
  .strict()
  .refine((value) => value.runs.length > 0 || (value.confirm?.length ?? 0) > 0, "Nothing to upload or confirm");
export type CommandOutputUpload = z.infer<typeof CommandOutputUpload>;

/** Where the server expects a run's next chunk. */
export const CommandOutputNext = z.object({ seq: z.number().int().nonnegative(), from: z.tuple([count, count]) }).strict();
export type CommandOutputNext = z.infer<typeof CommandOutputNext>;

const Code = z.string().regex(/^[a-z0-9_]{1,100}$/);
/**
 * The server's answer for one run:
 * - `stored`: it holds the run's whole output;
 * - `continue`: send `next` (the chunk was stored, or the server stands elsewhere);
 * - `discard`: nobody can read this output any more (its conversation was
 *   deleted): the worker deletes its copy now;
 * - `refused`: never taken (`code` says why); the worker keeps its copy and
 *   does not send it again;
 * - `deferred`: not now; send it again after `retryAfterMs`.
 */
export const CommandOutputRunAnswer = z.discriminatedUnion("outcome", [
  z.object({ runId: RuntimeId, outcome: z.literal("stored") }).strict(),
  z.object({ runId: RuntimeId, outcome: z.literal("continue"), next: CommandOutputNext }).strict(),
  z.object({ runId: RuntimeId, outcome: z.literal("discard"), code: Code }).strict(),
  z.object({ runId: RuntimeId, outcome: z.literal("refused"), code: Code, detail: z.string().max(1000).optional() }).strict(),
  z.object({ runId: RuntimeId, outcome: z.literal("deferred"), code: Code, retryAfterMs: z.number().int().min(1000).max(86_400_000) }).strict(),
]);
export type CommandOutputRunAnswer = z.infer<typeof CommandOutputRunAnswer>;

/** Each run's answer, and of the runs the request asked to confirm, those the server holds whole. */
export const CommandOutputUploadAnswer = z.object({ runs: z.array(CommandOutputRunAnswer), held: z.array(RuntimeId).optional() }).strict();
export type CommandOutputUploadAnswer = z.infer<typeof CommandOutputUploadAnswer>;
