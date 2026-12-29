import { z } from "zod";

/** Wire compatibility is independent of npm versions and deployment colors. */
export const RUNTIME_PROTOCOL = 1;
export const RuntimeId = z.string().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const RuntimeRole = z.enum(["web", "scheduler", "runner", "gateway", "worker-adapter", "browser-adapter", "executor", "keeper", "storage"]);
export const ProtocolRange = z.object({ min: z.number().int().positive(), max: z.number().int().positive() })
  .strict().refine((range) => range.max >= range.min, "Invalid protocol range");
export const RuntimeHello = z.object({
  installationId: RuntimeId,
  instanceId: RuntimeId,
  releaseId: RuntimeId,
  role: RuntimeRole,
  protocol: ProtocolRange,
  capabilities: z.array(z.string().min(1).max(100)).max(100),
}).strict();
export type RuntimeHello = z.infer<typeof RuntimeHello>;

export const OwnershipFence = z.object({
  installationId: RuntimeId,
  resourceType: RuntimeId,
  resourceId: RuntimeId,
  ownerId: RuntimeId,
  epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
export type OwnershipFence = z.infer<typeof OwnershipFence>;

export const OperationState = z.enum(["accepted", "running", "completed", "cancelled", "unknown"]);
export const OperationEnvelope = z.object({
  protocol: z.literal(RUNTIME_PROTOCOL),
  installationId: RuntimeId,
  operationId: RuntimeId,
  userId: RuntimeId,
  sessionId: RuntimeId.optional(),
  kind: RuntimeId,
  fence: OwnershipFence,
  payload: z.unknown(),
}).strict().refine((value) => value.installationId === value.fence.installationId, "Cross-installation fence");
export type OperationEnvelope = z.infer<typeof OperationEnvelope>;

/** A personal worker reports the stops of its workspace synchronization
 * through its authenticated resource relay. The server re-resolves every
 * catalog identity; these fields are evidence, never authorization. */
export const WorkspacePublicationOutcome = z.enum([
  "no_change",
  "published",
  "large_diff_blocked",
  "conflict_blocked",
  "failed",
]);
export type WorkspacePublicationOutcome = z.infer<typeof WorkspacePublicationOutcome>;
/** One path a publication refusal names. `path` is workspace-relative
 * and exactly the name the worker found when it is valid UTF-8; a name that is
 * not is written with `\xNN` escapes for every byte outside printable ASCII
 * and for every backslash, and `hex` holds its exact bytes. Evidence is data
 * for whoever remediates, never an instruction, and never file contents. */
export const PublicationRefusalPath = z
  .object({
    path: z.string().min(1).max(16_400),
    hex: z.string().regex(/^[0-9a-f]{2,8200}$/).optional(),
    /** The rule this path breaks, as a short sentence about it ("contains a backslash"). */
    rule: z.string().min(1).max(300).optional(),
    /** A size refusal's accounting: unexplained bytes and files attributed to this path. */
    bytes: z.number().int().nonnegative().optional(),
    files: z.number().int().nonnegative().optional(),
    /** The largest file name extensions among those bytes (".mp4"), at most three. */
    extensions: z.array(z.object({ name: z.string().min(1).max(40), bytes: z.number().int().nonnegative() }).strict()).max(3).optional(),
    /** The project checkout it lies in (`projects/<slug>/<branch>`), when it lies in one. */
    checkout: z.string().min(1).max(4096).optional(),
    /** A conflict of a case-only rename on a case-insensitive file system
     * onto a name another worker holds: `names`, the workspace-relative
     * paths of that directory whose names differ only in case from this
     * path, this path included (in byte order); `held`, the one this worker
     * held before the rename, the name to give its file back. The other
     * names are never written there. */
    caseCollision: z
      .object({ names: z.array(z.string().min(1).max(16_400)).min(2).max(20), held: z.string().min(1).max(16_400) })
      .strict()
      .optional(),
  })
  .strict();
export type PublicationRefusalPath = z.infer<typeof PublicationRefusalPath>;
/** How the rule ends of a link or a file in the place of a folder of checkouts:
 * somebody moved the folder, to a larger drive for one, or made something where
 * a new branch's goes. */
export const MOVED_FOLDER_REMEDY = "Move it away, and the worker copies the folder from the server; nothing is deleted on the other workers";
/** Whether the rule of a refused path says that the worker's account has no
 * right to read it, or to list what is in it. */
export const isUnreadableRule = (rule: string) => /\b(?:cannot be (?:read|listed)|could not be read)\b[^.]*\((?:permission denied|EACCES|EPERM)\)/.test(rule);
/** What storage measured for a capacity refusal (`workspace_too_large`), as
 * storage sent it (its `StorageRefusalDetail`): the measure (`tree`,
 * `directory`, `uploads`, ...), its unit, the value and the limit. Whoever
 * words the refusal for a person reads it (`capacityMessage`,
 * `capacityRemedy`); measures and units stay open strings here, so a
 * measure storage adds travels without a change of this schema. */
export const PublicationStorageDetail = z
  .object({
    measure: z.string().regex(/^[a-z][a-z_]{0,39}$/),
    unit: z.string().regex(/^[a-z][a-z_]{0,39}$/),
    measured: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    atLeast: z.literal(true).optional(),
    repository: z.string().regex(/^[a-z][a-z_]{0,39}$/).optional(),
  })
  .strict();
export type PublicationStorageDetail = z.infer<typeof PublicationStorageDetail>;
/** One rule the workspace breaks and the paths that break it. */
export const PublicationRefusal = z
  .object({
    code: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    rule: z.string().min(1).max(600),
    paths: z.array(PublicationRefusalPath).max(50),
    /** Paths breaking the rule beyond those listed. */
    omitted: z.number().int().nonnegative(),
    /** A storage capacity refusal's measurements; `paths` are then what
     * holds most of the measure (the worker's own accounting). */
    storageDetail: PublicationStorageDetail.optional(),
  })
  .strict();
export type PublicationRefusal = z.infer<typeof PublicationRefusal>;
/** What the publisher measured: content no inner repository explains, against
 * the automatic publication limit. `measuredAll` is false when the walk
 * stopped at its entry budget, so the totals are lower bounds. */
export const PublicationSize = z
  .object({
    unexplainedBytes: z.number().int().nonnegative(),
    unexplainedFiles: z.number().int().nonnegative(),
    limitBytes: z.number().int().positive(),
    measuredAll: z.boolean(),
  })
  .strict();
export type PublicationSize = z.infer<typeof PublicationSize>;
/** Every refusal the publisher found in one cycle, the first being the one it
 * reports as `error`, with its size accounting. */
export const PublicationEvidence = z
  .object({
    refusals: z.array(PublicationRefusal).min(1).max(8),
    size: PublicationSize.optional(),
  })
  .strict();
export type PublicationEvidence = z.infer<typeof PublicationEvidence>;

/** The workspace synchronizes as one unit, so its stops are account
 * conditions on one worker rather than project ones. The worker is identified
 * by its authenticated resource, never by this payload. */
export const WorkspacePublicationReport = z
  .object({
    protocol: z.literal(RUNTIME_PROTOCOL),
    attemptId: RuntimeId,
    scope: z.literal("workspace"),
    outcome: WorkspacePublicationOutcome,
    startingHead: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
    publishedHead: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    diffSizeBytes: z.number().int().min(0).max(128 * 1024 * 1024 + 1),
    error: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional(),
    /** Conflicted or responsible paths, bounded; evidence for remediation. */
    paths: z.array(z.string().min(1).max(4096)).max(50).optional(),
    /** The refusal's structured evidence. */
    evidence: PublicationEvidence.optional(),
  })
  .strict();
export type WorkspacePublicationReport = z.infer<typeof WorkspacePublicationReport>;

export const ReleasePhase = z.enum(["preparing", "ready", "active", "draining", "retired", "failed"]);
export type ReleasePhase = z.infer<typeof ReleasePhase>;

export class RuntimeProtocolError extends Error {
  constructor(readonly code: "wrong_installation" | "incompatible_protocol" | "missing_capability" | "invalid_payload", message: string) {
    super(message);
    this.name = "RuntimeProtocolError";
  }
}

/** Negotiate only an authenticated peer; hello alone never grants authority. */
export function negotiateProtocol(localInput: RuntimeHello, remoteInput: RuntimeHello, requiredCapabilities: readonly string[] = []): number {
  const local = RuntimeHello.parse(localInput);
  const remote = RuntimeHello.parse(remoteInput);
  if (local.installationId !== remote.installationId) throw new RuntimeProtocolError("wrong_installation", "Peer belongs to another installation");
  const version = Math.min(local.protocol.max, remote.protocol.max);
  if (version < Math.max(local.protocol.min, remote.protocol.min)) throw new RuntimeProtocolError("incompatible_protocol", "No common wire protocol");
  const missing = requiredCapabilities.filter((capability) => !remote.capabilities.includes(capability));
  if (missing.length) throw new RuntimeProtocolError("missing_capability", `Missing required capabilities: ${missing.join(", ")}`);
  return version;
}

/** A deterministic JSON encoding rejects values that JSON would silently lose. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  function visit(item: unknown): unknown {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object" || item === null) throw new RuntimeProtocolError("invalid_payload", "Payload must be lossless JSON");
    if (seen.has(item)) throw new RuntimeProtocolError("invalid_payload", "Cyclic payload");
    seen.add(item);
    try {
      if (Array.isArray(item)) {
        if (Object.keys(item).length !== item.length) throw new RuntimeProtocolError("invalid_payload", "Sparse or extended arrays are not supported");
        return item.map(visit);
      }
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        throw new RuntimeProtocolError("invalid_payload", "Payload must contain plain objects");
      }
      if (Object.getOwnPropertySymbols(item).length) throw new RuntimeProtocolError("invalid_payload", "Symbol keys are not JSON");
      const result = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(item).sort()) result[key] = visit((item as Record<string, unknown>)[key]);
      return result;
    } finally {
      seen.delete(item);
    }
  }
  return JSON.stringify(visit(value));
}

/** The epoch is deliberately excluded: takeover may retrieve, but never replay, the same operation. */
export async function operationPayloadHash(operation: OperationEnvelope): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson({
    installationId: operation.installationId,
    operationId: operation.operationId,
    userId: operation.userId,
    sessionId: operation.sessionId ?? null,
    kind: operation.kind,
    payload: operation.payload,
  }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
