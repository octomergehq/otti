import { z } from "zod";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";

/** Live terminal channel between a personal worker and the web runtime, and
 * between the web runtime and a browser. Frames are JSON text messages.
 *
 * Nothing on this channel is durable: a lost frame is retyped by the person
 * at the keyboard or re-read from the durable offset by the browser. That is
 * what keeps a keystroke off the relay ledger and out of every workspace queue. */
export const TERMINAL_STREAM_CAPABILITY = "terminal-stream-v1";
/** Announced by a web runtime that accepts `reason` on `exit` frames.
 * A worker sends `reason` only after a server `hello` that names it: a server
 * from before it refuses the unknown field. */
export const TERMINAL_EXIT_REASON_CAPABILITY = "terminal-exit-reason-v1";
/** Announced in the hello of a worker whose `input` frames may carry NUL:
 * Ctrl-Space or Ctrl-@, which a terminal sends as a NUL byte. It
 * delivers them, or answers a definite `nul_input_unsupported` error under a
 * keeper that predates them. A worker from before it ignores a whole frame
 * with NUL, so the web runtime refuses such input itself instead of
 * forwarding it there. */
export const TERMINAL_NUL_INPUT_CAPABILITY = "terminal-nul-input-v1";
export const STREAM_INPUT_MAX_CHARS = 100_000;
export const STREAM_HEARTBEAT_MS = 25_000;

const Size = z.object({ cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) }).strict();
/** Keystrokes and pasted text, NUL included. */
const Input = z.string().max(STREAM_INPUT_MAX_CHARS);
export const StreamWorkbench = z
  .object({
    id: z.string().min(1).max(200),
    repositoryId: z.string().min(1).max(200),
    branch: z.string().min(1).max(400),
    sessionId: RuntimeId,
    rootProfile: z.enum(["account", "project"]).default("project"),
    slug: z.string().max(100).optional(),
    remoteUrl: z.string().max(2048).optional(),
    baseCommitHash: z.string().max(64).optional(),
  })
  .strict();
export type StreamWorkbench = z.output<typeof StreamWorkbench>;

/** Web runtime → worker. */
export const ServerToWorkerFrame = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("attach"),
      streamId: RuntimeId,
      sessionId: RuntimeId,
      operationId: RuntimeId,
      offset: z.number().int().nonnegative(),
      // Absent for a remote's PTY: a remote has no workbench.
      workbench: StreamWorkbench.optional(),
    })
    .strict(),
  z.object({ type: z.literal("input"), streamId: RuntimeId, data: Input.optional(), resize: Size.optional() }).strict(),
  z.object({ type: z.literal("detach"), streamId: RuntimeId }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  // What the web runtime understands, sent first on every worker socket. A
  // worker from before it ignores the frame.
  z.object({ type: z.literal("hello"), capabilities: z.array(z.string().max(100)).max(32) }).strict(),
]);
export type ServerToWorkerFrame = z.infer<typeof ServerToWorkerFrame>;

/** Worker → web runtime. */
export const WorkerToServerFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.string().max(100), capabilities: z.array(z.string().max(100)).max(32) }).strict(),
  z.object({ type: z.literal("attached"), streamId: RuntimeId, offset: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal("output"), streamId: RuntimeId, offset: z.number().int().nonnegative(), base64: z.string().max(200_000) }).strict(),
  // `reason` is absent from older workers, and from newer ones until the
  // server's hello announced it.
  z.object({ type: z.literal("exit"), streamId: RuntimeId, exitCode: z.number().int().nullable(), signal: z.string().max(40).nullable(), reason: z.string().max(1000).nullable().optional() }).strict(),
  z.object({ type: z.literal("error"), streamId: RuntimeId, code: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/) }).strict(),
  z.object({ type: z.literal("detached"), streamId: RuntimeId, code: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional() }).strict(),
  z.object({ type: z.literal("pong") }).strict(),
]);
export type WorkerToServerFrame = z.infer<typeof WorkerToServerFrame>;

/** Browser → web runtime. The PTY, its offset and the worker are fixed by the
 * socket's URL, so the browser only ever sends what a keyboard produces. */
export const BrowserToServerFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: Input }).strict(),
  z.object({ type: z.literal("resize"), cols: Size.shape.cols, rows: Size.shape.rows }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  z.object({ type: z.literal("pong") }).strict(),
]);
export type BrowserToServerFrame = z.infer<typeof BrowserToServerFrame>;

/** Web runtime → browser. `offset` is the durable stdout offset after the
 * frame's bytes, the same number the polling transport calls its cursor. */
export type ServerToBrowserFrame =
  | { type: "attached"; offset: number }
  | { type: "output"; offset: number; base64: string }
  | { type: "exit"; exitCode: number | null; signal: string | null; reason: string | null }
  | { type: "error"; code: string }
  | { type: "unavailable"; reason?: string }
  | { type: "ping" }
  | { type: "pong" };

/** Number of leading bytes that end on a UTF-8 sequence boundary. A split
 * suffix is carried into the next frame so offsets never cut a character. */
export function completeUtf8Prefix(bytes: Uint8Array): number {
  let count = bytes.length;
  let start = count - 1;
  while (start >= 0 && (bytes[start]! & 0xc0) === 0x80) start--;
  if (start >= 0) {
    const lead = bytes[start]!;
    const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (count - start < width) count = start;
  }
  return count;
}
