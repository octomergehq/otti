/**
 * The removal or shutdown of a worker or remote: what the server
 * asks a connected worker (`WorkerRemovalRequest`, a durable `remove` action),
 * what the worker answers (`WorkerRemovalResult`) and what it reports last, in
 * its stop report, once it stopped and deleted its files (`WorkerRemovalReport`).
 * A shutdown is the same request without deleting anything: the worker stops
 * for good, and the account keeps it on its lists. Shared by the worker and
 * the server.
 */
import { z } from "zod";

/** A worker that takes `{ kind: "remove" }` advertises this capability: it
 * publishes what it can, stops for good and deletes its data directory when
 * asked. Without it a connected worker is removed by its sign-in alone, and
 * its files stay. */
export const WORKER_REMOVAL_CAPABILITY = "workerRemoval";

/** A worker that reads `shutdown` in its `remove` command advertises this
 * capability: it then says it was shut down, not removed. A worker without it
 * is never sent the field (its command is strict), and stops all the same. */
export const WORKER_SHUTDOWN_CAPABILITY = "workerShutdown";

/** Where a worker keeps its data (its `personal/<key>` directory under its
 * root), in its poll metadata: what the removal deletes, and what the dialog
 * names for a machine that is offline. */
export const WORKER_DATA_DIRECTORY_METADATA_KEY = "dataDirectory";

/** The removal of this worker: `removalId` is the operation's id. */
export const WorkerRemovalCommand = z
  .object({
    removalId: z.string().uuid(),
    /** Delete its data directory once it stopped. */
    deleteFiles: z.boolean(),
    /** Go on although something could not be published (Remove anyway). */
    force: z.boolean(),
    /** A shutdown: it stops for good and stays on the account's lists, its
     * files kept (`deleteFiles` is false). Only for a worker that advertises
     * `WORKER_SHUTDOWN_CAPABILITY`. */
    shutdown: z.boolean().optional(),
  })
  .strict();
export type WorkerRemovalCommand = z.infer<typeof WorkerRemovalCommand>;

export const WorkerRemovalRequest = z
  .object({ protocol: z.literal(1), kind: z.literal("remove"), userId: z.string().min(1).max(200), command: WorkerRemovalCommand })
  .strict();
export type WorkerRemovalRequest = z.infer<typeof WorkerRemovalRequest>;

/** A refusal's code: the worker's own, as its other refusals carry it. */
const RefusalCode = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);

/** One thing the worker could not publish before its removal: its workspace
 * as a whole (`directory: null`: a cycle that was refused, a stopped or
 * paused synchronization), or one checkout's history (`directory`: its
 * directory in the account workspace, `projects/<slug>/<branch>`). `detail`:
 * the refusal's own reason, one bounded line, when it gave one. */
export const WorkerRemovalProblem = z
  .object({
    directory: z.string().min(1).max(4096).nullable(),
    code: RefusalCode,
    detail: z.string().max(1000).optional(),
  })
  .strict();
export type WorkerRemovalProblem = z.infer<typeof WorkerRemovalProblem>;

/** At most this many problems travel; `more` counts the rest. */
export const WORKER_REMOVAL_PROBLEMS_SHOWN = 100;

const Problems = { problems: z.array(WorkerRemovalProblem).max(WORKER_REMOVAL_PROBLEMS_SHOWN), more: z.number().int().nonnegative() };

/**
 * The worker's answer to `remove`:
 *
 * - `unpublished`: it deletes its files, was not forced, and could not
 *   publish everything. Nothing changed: it keeps running.
 * - `stopping`: it stops now, and deletes its data directory (`directory`)
 *   when `deleteFiles`. `problems`: what it could not publish all the same
 *   (forced, or keeping its files).
 */
export const WorkerRemovalResult = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("unpublished"), ...Problems }).strict(),
  z.object({ outcome: z.literal("stopping"), deleteFiles: z.boolean(), directory: z.string().min(1).max(4096), ...Problems }).strict(),
]);
export type WorkerRemovalResult = z.infer<typeof WorkerRemovalResult>;

/**
 * What the worker reports last, in its stop report (`POST
 * …/worker/<id>/stopped`, its `removal`), after it stopped:
 *
 * - `deleted`: its data directory is gone.
 * - `partial`: some of it could not be deleted; `leftover` is where it is
 *   (the directory it was renamed to, or the directory itself), `detail` the
 *   first failure.
 * - `kept`: it was not asked to delete it.
 */
export const WorkerRemovalReport = z
  .object({
    removalId: z.string().uuid(),
    files: z.enum(["deleted", "partial", "kept"]),
    directory: z.string().min(1).max(4096),
    leftover: z.string().min(1).max(4096).nullable(),
    detail: z.string().max(1000).optional(),
  })
  .strict();
export type WorkerRemovalReport = z.infer<typeof WorkerRemovalReport>;

/** The removal's action id: one per removal operation. */
export const workerRemovalActionId = (removalId: string) => `worker-removal-${removalId}`;
