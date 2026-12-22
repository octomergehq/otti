import { z } from "zod";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";

/**
 * A relay request for one run that a worker with a workspace already
 * admitted: a conversation's poll, input or stop of a command it
 * started on this worker, which keeps running here after the conversation
 * moved to another worker (a Resume or message that names another worker,
 * `r5dctl session set-worker`, `switch_worker`).
 *
 * It names the run, never a workbench. The worker finds the checkout that
 * admitted the run from its own record of it, refuses a run of another
 * conversation or user, and neither approves nor publishes any checkout on
 * the conversation's behalf: a workspace request (kinds `agent`, `inspect`,
 * `terminal`) makes the worker it reaches publish the conversation's
 * checkout, which a worker the conversation left must not do. Commands:
 *
 * - `poll` (read): output and receipt of the run. It never attaches a
 *   terminal: only the Shell view of the conversation's own worker does.
 *   `ordered` and `tail` read the output in the order it was written
 *   (`HostExecutorClient.poll`), only for a worker that reports
 *   `RUN_OUTPUT_ORDER_CAPABILITY`.
 * - `write` (control): input or EOF, deduplicated by `actionId`.
 * - `cancel` (control): the run's stop signal, deduplicated by `actionId`.
 * - `release` (control): releases a run whose processes could not be
 *   confirmed stopped, only for a worker that reports
 *   `RUN_RELEASE_CAPABILITY`. It is idempotent; `actionId` only names the
 *   request.
 *
 * Only a worker that reports `RUN_REQUESTS_CAPABILITY` takes it. A remote
 * never does: its runs are named `remote:<label>:…` and reached with
 * `kind: "remote"` wherever the conversation runs.
 */
const Run = z.object({ operationId: RuntimeId }).strict();
export const PersonalRunCommand = z.discriminatedUnion("method", [
  z
    .object({
      method: z.literal("poll"),
      run: Run,
      stdoutOffset: z.number().int().nonnegative().default(0),
      stderrOffset: z.number().int().nonnegative().default(0),
      maxBytes: z.number().int().min(1).max(65_536).default(32_768),
      ordered: z.literal(true).optional(),
      tail: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("write"),
      run: Run,
      actionId: RuntimeId,
      data: z.string().max(256 * 1024),
      eof: z.boolean().default(false),
    })
    .strict(),
  z.object({ method: z.literal("cancel"), run: Run, actionId: RuntimeId }).strict(),
  z.object({ method: z.literal("release"), run: Run, actionId: RuntimeId }).strict(),
]);
export type PersonalRunCommand = z.input<typeof PersonalRunCommand>;
export const PersonalRunRequest = z
  .object({
    protocol: z.literal(1),
    userId: RuntimeId,
    sessionId: RuntimeId,
    kind: z.literal("run"),
    command: PersonalRunCommand,
  })
  .strict();
export type PersonalRunRequest = z.infer<typeof PersonalRunRequest>;

/** The capability a worker with a workspace reports when it answers
 * `kind: "run"` requests. The server sends none to a worker without
 * it: an older worker would take the request for unknown work. */
export const RUN_REQUESTS_CAPABILITY = "runRequests";
/** The capability a worker reports when it releases a run whose processes
 * could not be confirmed stopped: `processRelease` for a terminal
 * request, `release` for a `kind: "run"` one, and a remote `release` for a
 * `kind: "remote"` one. The server sends none of them to a worker without it. */
export const RUN_RELEASE_CAPABILITY = "runRelease";
/** The capability a worker reports when a run request's `poll` takes
 * `ordered` and `tail`: the output in the order it was written, which its
 * keeper answers as `order` when it records that
 * (`host-output-order-v1`). The server sends neither to a worker without
 * it: an older one refuses a poll with fields it does not know. */
export const RUN_OUTPUT_ORDER_CAPABILITY = "runOutputOrder";
