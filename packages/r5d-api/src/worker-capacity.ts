import { z } from "zod";

/**
 * What a worker runs at once, and the load of its host.
 *
 * A worker's keeper runs agent commands in a lane of `commandSlots` slots that
 * every conversation on the worker shares (agent shells); terminals (the Shell
 * page, `r5dctl shell` with or without `-c`) have slots of their
 * own. A command that finds every slot in use is refused before it starts
 * (`capacity_busy`). The worker's owner chooses how many commands it runs at
 * once; the server keeps that choice and sends it to the worker, which applies
 * it to its keeper.
 *
 * The worker reports what it runs and the load of its host in its poll
 * metadata, under `WORKER_LOAD_METADATA_KEY`: metadata is free-form, so a
 * server that predates the report keeps it without refusing the poll.
 */

/** Command slots of a worker whose owner chose none. */
export const DEFAULT_COMMAND_SLOTS = 16;
export const MIN_COMMAND_SLOTS = 1;
/** The keeper's own bound on a lane (`ExecutorConfig.capacity`). */
export const MAX_COMMAND_SLOTS = 100;
export const CommandSlots = z.number().int().min(MIN_COMMAND_SLOTS).max(MAX_COMMAND_SLOTS);

/** A worker that applies the command slots its server sends (`commandSlots`
 * in the register and poll replies) and reports `WorkerLoadReport` names
 * this capability flag: an older one runs its fixed slots. */
export const WORKER_COMMAND_SLOTS_CAPABILITY = "commandSlots";
export const WORKER_LOAD_METADATA_KEY = "load";

const count = z.number().int().nonnegative().max(1_000_000);
const bytes = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().max(64).refine((value) => Number.isFinite(Date.parse(value)));
const SlotUsage = z.object({ used: count, total: count }).strict();

export const WorkerLoadReport = z
  .object({
    /** When the worker took these measurements. */
    sampledAt: timestamp,
    /** The keeper's lanes as its last status reported them; null while the
     * keeper is not open (startup, or a dead one being replaced). */
    slots: z
      .object({
        /** Agent commands: `total` is what the keeper applies, `target` what
         * the worker asks of it (the owner's choice or the default). They
         * differ while an adopted keeper of an earlier release, which cannot
         * change its slots, still runs: until a later start replaces it. */
        commands: z.object({ used: count, total: count, target: count }).strict(),
        terminals: SlotUsage,
      })
      .strict()
      .nullable(),
    /** Load averages over 1, 5 and 15 minutes, and the CPUs this process may
     * use. Null where the platform reports no load average. */
    cpu: z
      .object({
        cores: z.number().int().positive().max(100_000),
        load1: z.number().nonnegative().max(1_000_000),
        load5: z.number().nonnegative().max(1_000_000),
        load15: z.number().nonnegative().max(1_000_000),
      })
      .strict()
      .nullable(),
    /** The host's memory, or a container's limit when one applies, with what
     * the system reports available: MemAvailable on Linux; on macOS the
     * share `memory_pressure` counts as free (`kern.memorystatus_level`, in
     * whole percent of the total). */
    memory: z.object({ totalBytes: bytes, availableBytes: bytes }).strict().nullable(),
    /** The file system that holds the worker's root (workspace and runs). */
    disk: z.object({ totalBytes: bytes, availableBytes: bytes }).strict().nullable(),
  })
  .strict();
export type WorkerLoadReport = z.infer<typeof WorkerLoadReport>;

/** The report in a worker's metadata, read defensively: null when absent or malformed. */
export function workerLoadReport(metadata: Record<string, unknown> | null | undefined): WorkerLoadReport | null {
  const parsed = WorkerLoadReport.safeParse(metadata?.[WORKER_LOAD_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

/** Command slots as a person types them: a whole number from 1 to 100, or
 * `default` (also an empty value) for the default. */
export function parseCommandSlots(input: string): { ok: true; commandSlots: number | null } | { ok: false; error: string } {
  const value = input.trim().toLowerCase();
  if (!value || value === "default") return { ok: true, commandSlots: null };
  const slots = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!CommandSlots.safeParse(slots).success)
    return { ok: false, error: `Command slots are a whole number from ${MIN_COMMAND_SLOTS} to ${MAX_COMMAND_SLOTS}, or default (${DEFAULT_COMMAND_SLOTS})` };
  return { ok: true, commandSlots: slots };
}
