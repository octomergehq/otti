import { z } from "zod";

/** Correlation only: never use these identifiers as metric labels or fingerprints.
 * No arbitrary strings from commands, errors, scheduler samples or metadata. */
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/);
const version = z.string().regex(/^(?:development|\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)$/).max(100);
const duration = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const PersonalTelemetryFields = z.object({
  actionId: identifier.optional(),
  actionKind: z.enum(["inspect", "terminal", "product", "agent", "tcp", "update-clis", "browser", "computer", "other"]).optional(),
  actionMethod: z.enum(["publish", "hydrate", "start", "open", "stop", "cancel", "status", "metadata", "processes", "read", "list", "search", "write", "edit", "act", "look", "other"]).optional(),
  transferStep: z.enum(["publish", "hydrate", "none"]).optional(),
  workerLabel: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/).optional(), workerResourceId: identifier.optional(), workerInstanceId: identifier.optional(),
  workerGeneration: z.number().int().nonnegative().optional(), workerVersion: version.optional(),
  admissionState: z.enum(["admitted", "not_admitted", "unknown", "retired"]).optional(),
  actionState: z.enum(["pending", "completed", "rejected", "unknown"]).optional(),
  ageMs: duration.optional(), waitMs: duration.optional(), durationMs: duration.optional(),
  deliveryToAdmissionMs: duration.optional(), admissionToAckMs: duration.optional(),
  queuedToDeliveryMs: duration.optional(), queuedToAdmissionMs: duration.optional(), queuedToAckMs: duration.optional(),
  targetVersion: version.optional(), drainPhase: z.enum(["draining", "switching", "cancelled", "expired"]).optional(),
  queued: z.number().int().nonnegative().optional(), running: z.number().int().nonnegative().optional(),
  /** A failed action's typed code (`stdin_closed`, `action_unknown`): a
   * platform identifier, never an exception message. */
  errorCode: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/).optional(),
});
export type PersonalTelemetryFields = z.infer<typeof PersonalTelemetryFields>;
export const WORKER_TELEMETRY_EVENTS = ["personal_action_scheduler", "personal_action_failed", "personal_worker_update", "personal_worker_drain"] as const;
export const WorkerTelemetryEvent = z.object({ event: z.enum(WORKER_TELEMETRY_EVENTS), fields: PersonalTelemetryFields }).strict();
export type WorkerTelemetryEvent = z.infer<typeof WorkerTelemetryEvent>;

/** Drop invalid individual fields as well as unknown keys. A poisoned optional
 * field must not erase the useful safe evidence in the rest of an event. */
export function personalTelemetryFields(input: unknown): PersonalTelemetryFields {
  const result: Record<string, unknown> = {};
  if (!input || typeof input !== "object") return result;
  for (const [key, schema] of Object.entries(PersonalTelemetryFields.shape)) {
    const parsed = schema.safeParse((input as Record<string, unknown>)[key]);
    if (parsed.success && parsed.data !== undefined) result[key] = parsed.data;
  }
  return result as PersonalTelemetryFields;
}
export function personalActionTelemetry(request: unknown): PersonalTelemetryFields {
  const value = request && typeof request === "object" ? request as { kind?: unknown; command?: { method?: unknown } } : {};
  const kind = PersonalTelemetryFields.shape.actionKind.safeParse(value.kind);
  // A checkout's preparation (`ensureHydrated`) is the hydration.
  const method = PersonalTelemetryFields.shape.actionMethod.safeParse(value.command?.method === "ensureHydrated" ? "hydrate" : value.command?.method);
  return { actionKind: kind.success && kind.data ? kind.data : "other", actionMethod: method.success && method.data ? method.data : "other",
    transferStep: value.command?.method === "publish" || value.command?.method === "hydrate" ? value.command.method : "none" };
}
