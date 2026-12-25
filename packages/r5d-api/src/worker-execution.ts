import { z } from "zod";

/**
 * Whether a worker takes work, as it reports it in its registration and poll
 * metadata under `WORKER_EXECUTION_METADATA_KEY`.
 *
 * A worker takes work while its keeper (the process that runs its commands)
 * renews the executor authority its polls grant. A keeper that does not
 * answer, or refuses the renewal, keeps the worker from starting anything,
 * although the worker still polls and looks connected: nothing it is sent
 * starts until the keeper renews again. The worker says so here once its
 * keeper has not renewed for WORKER_NOT_TAKING_WORK_AFTER_MS by its own clock
 * (a shorter failure is a passing moment it gets past by itself), so that the
 * server can refuse work for it at once, hold its conversations and show why,
 * instead of waiting for each request to time out. The worker applies that
 * threshold itself, so that a clock that differs from the server's cannot
 * turn a passing moment into a stall. A report of `notTakingWork: null` ends
 * it.
 *
 * Metadata is free-form, so a server reads the report defensively
 * (`workerExecutionReport`): an absent or malformed report says nothing, as
 * from a worker that predates it.
 */
export const WORKER_EXECUTION_METADATA_KEY = "execution";
/** The capability of a worker that reports it: one without it says nothing
 * about whether it takes work. */
export const WORKER_EXECUTION_REPORT_CAPABILITY = "executionReport";

export const WorkerExecutionReport = z
  .object({
    /** Null while the worker takes work. Otherwise: since when its keeper
     * has not renewed the executor authority (the worker's clock), why (a
     * short code such as `transport_outcome_unknown`, the keeper not
     * answering in time), how many renewals failed, and the keeper's process. */
    notTakingWork: z
      .object({
        since: z.string().max(64),
        reason: z.string().min(1).max(200),
        attempts: z.number().int().min(1).max(1_000_000_000),
        keeperPid: z.number().int().positive().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type WorkerExecutionReport = z.infer<typeof WorkerExecutionReport>;

/** The code of a request a worker refused before it did any of it, because it
 * can't record it: its disk is full, say. The refusal's message says why. A
 * start is refused `reconciliation_required` instead, as when the keeper can
 * record none. */
export const WORKER_CANNOT_SAVE_CODE = "worker_cannot_save";
/** The code of a request about a command whose keeper can't open its files:
 * its worker can neither read nor stop it, and doesn't know how it ended. The
 * refusal's message says so. The process lists give it as such a command's
 * `reason`, with the state `unknown`. */
export const RUN_UNREADABLE_CODE = "run_unreadable";

/** The report in a worker's metadata, read defensively: null when absent or malformed. */
export function workerExecutionReport(metadata: Record<string, unknown> | null | undefined): WorkerExecutionReport | null {
  const parsed = WorkerExecutionReport.safeParse(metadata?.[WORKER_EXECUTION_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

/** A renewal that fails for less than this is a passing moment (the worker
 * retries within a second): a worker reports that it takes no work only once
 * its keeper has not renewed for this long. */
export const WORKER_NOT_TAKING_WORK_AFTER_MS = 30_000;

/** Since when a worker has not taken work (its clock), by its report; null
 * while it takes work and for a worker that reports nothing. */
export function workerNotTakingWorkSince(metadata: Record<string, unknown> | null | undefined): Date | null {
  const stall = workerExecutionReport(metadata)?.notTakingWork;
  if (!stall) return null;
  const since = Date.parse(stall.since);
  return Number.isFinite(since) ? new Date(since) : null;
}
