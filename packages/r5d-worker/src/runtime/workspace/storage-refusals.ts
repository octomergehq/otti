import { z } from "zod";
import { BRANCH_NAME_MAX_BYTES } from "@ricsam/r5d-api/branch-names";
import { WorkspaceError } from "./contracts";

/**
 * How the storage authority refuses a request, and how its clients pass the
 * refusal on. Shared by the authority (the server's storage runtime), the
 * server's HTTP client, the relay and the worker's transport.
 *
 * A typed refusal is answered `{ error, message, detail?, rejectedBeforeAdmission? }`:
 * `error` is the code, `message` storage's own reason (platform-authored,
 * single-line and bounded: never a request payload or file contents),
 * `detail` what a capacity refusal measured, `reason` why a conflict or a
 * missing record was refused (workspace sync engine, below). An untyped
 * failure stays a bare `internal_error`, its message only in storage's log.
 * Clients pass `message`, `detail` and `reason` on as a `StorageRefusalError`;
 * an older authority answers no message, and the client words one by
 * `rejectedBeforeAdmission`.
 */

/** Every code the authority answers a typed refusal with. Only these carry a
 * definite refusal (`rejectedBeforeAdmission`) to a worker: a transport or
 * relay failure under another code never becomes a safe retry. */
export const STORAGE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "invalid_input", "conflict", "not_found", "busy", "stale_fence", "unknown", "unsafe_path", "unsafe_file", "git_failed",
  "workspace_too_large", "repository_too_large", "archive_too_large",
]);

/** The server relay's code for its database failing it for a moment:
 * no connection free or opened in time, a query that waited too long or
 * conflicted with another. */
export const SERVER_BUSY = "server_busy";
/** Codes of a refusal that a short failure inside the platform caused, not
 * the request: storage busy (its decode gate, its Git read budget), an
 * untyped failure of storage (`internal_error`), the server unable to reach
 * storage (`storage_unavailable`) or its database (`server_busy`), another
 * failure of the server's relay (`personal_relay_unavailable`), and a request
 * that got no answer the worker could read: a dropped connection or an edge's
 * error page (`personal_transport_failed`, `personal_transport_rejected`). A
 * read is safe to send again, so the callers that need one to go through (the
 * Git channel, a checkout's preparation) send it again
 * (`shortFailureRetryDelay`) before they report the refusal. A timeout
 * (`personal_transport_timeout`) is not one: the same request would most
 * likely take as long again. */
export const SHORT_PLATFORM_FAILURES: ReadonlySet<string> = new Set([
  "busy", "internal_error", "storage_unavailable", SERVER_BUSY, "personal_relay_unavailable", "personal_transport_failed", "personal_transport_rejected",
]);
/** The waits before each new attempt of a read refused for a short failure
 * inside the platform: 15.75 s in all. */
export const SHORT_FAILURE_RETRY_MS: readonly number[] = [250, 500, 1000, 2000, 4000, 8000];
/** How long from its first attempt such a read is sent again: a wait that
 * would end later is not taken. Refusals that come at once get every wait;
 * a read that is slow to be refused (the server's 30 s wait for storage) is
 * not repeated past it, well inside the 25 s a read of a worker is given and
 * the 120 s of an agent's tool call. */
export const SHORT_FAILURE_BUDGET_MS = 20_000;
/** The wait before attempt `retries + 2` of a read refused for a short
 * failure inside the platform, `elapsedMs` after its first attempt began, or
 * null when it is not sent again. */
export function shortFailureRetryDelay(retries: number, elapsedMs: number): number | null {
  const delay = SHORT_FAILURE_RETRY_MS[retries];
  return delay !== undefined && elapsedMs + delay <= SHORT_FAILURE_BUDGET_MS ? delay : null;
}

/** A change would take the account's synchronized workspace past storage's
 * limits (`workspace_too_large`): 200,000 files or 10 GiB of file content,
 * 205,000 entries in one directory, or 10 GiB of a worker's unpublished
 * uploads on storage's disk. Or a branch's tree, a repository's history
 * store or its export past theirs (`repository_too_large`). Refused before
 * admission, nothing changed (`rejectedBeforeAdmission`): every workspace
 * store refusal, and a Git write's in its preparation. The one exception is
 * a Git operation admitted before (a retry of one whose earlier attempt was
 * admitted but never started): refused while it runs, its receipt reads
 * unknown, and the flag is absent. Requests are valid; the account or the
 * repository ran out of room, so a retry fails the same way until room is
 * freed. An archive that would take the account's archived work past its
 * quota is `archive_too_large` (measure `archives`), refused the same way. */
export const STORAGE_CAPACITY_CODES = ["workspace_too_large", "repository_too_large", "archive_too_large"] as const;
export type StorageCapacityCode = (typeof STORAGE_CAPACITY_CODES)[number];
export const isStorageCapacityCode = (code: unknown): code is StorageCapacityCode =>
  typeof code === "string" && (STORAGE_CAPACITY_CODES as readonly string[]).includes(code);

/** What a capacity refusal measured, against which limit. */
export const StorageRefusalDetail = z.object({
  /** The tree a change would publish, one directory of the workspace (its
   * entries), a worker's uploads to the workspace that no snapshot
   * references yet (their stored bytes on storage's disk), a repository's
   * history store (its files' bytes or its entries), the bundle its
   * history exports as, or the account's archived work (its archive
   * records' bytes by path). */
  measure: z.enum(["tree", "directory", "uploads", "store", "export", "archives"]),
  unit: z.enum(["files", "entries", "bytes"]),
  measured: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  /** Counting stopped early: the value is at least `measured`. */
  atLeast: z.literal(true).optional(),
  /** Whose: the account's synchronized workspace or a project's history. */
  repository: z.enum(["workspace", "project"]).optional(),
});
export type StorageRefusalDetail = z.infer<typeof StorageRefusalDetail>;

/**
 * Why storage refused: a conflict's or a missing record's cause, and the
 * facts a caller acts on. `code` names it; a caller decides on it, never on
 * the message:
 *
 * - `conflict`:
 *   - `sequence_moved`: a workspace publish's `expected` is not the current
 *     snapshot (`sequence`); read it, merge and publish again.
 *   - `checkout_changed`: a publish's new root no longer holds the current
 *     snapshot's checkout at `path` as a directory (removed, or a file or
 *     symbolic link now). An empty directory there is a checkout too.
 *   - `exists`: the path (`path`), branch, repository or snapshot exists
 *     already; nothing to retry.
 *   - `file_changed`: a file write's `expected` version is not the current
 *     one (`current`: its id, or `absent`) at `path`.
 *   - `head_moved`: a head compare-and-set failed; read the head and retry.
 *     The only conflict a caller retries as it is.
 *   - `workspace_switched`: the account's Git repository refuses every write
 *     once the account has moved to the workspace store.
 *   - `offset_mismatch`: an upload's slice of object `id` does not start
 *     where the upload stands (`offset`, 0 when storage holds none of it).
 *   - `operation_cancelled`: storage cancelled this operation ID when it
 *     restarted (it never committed); retry under a new operation ID.
 *   - `transfer_expired`: a transfer's identity expired; restart at offset 0.
 *   - `blob_changed`: an uploaded blob's offset, kind or sealed state is not
 *     what the request assumes (`size` and `sealed`: what storage holds).
 *   - `base_restored`: a workspace acknowledgement names a snapshot the
 *     store's history no longer has: one the history a restore of the
 *     database discarded issued, or one past the head. The worker is ahead of
 *     the restore: it merges what it holds onto snapshot `sequence`, the
 *     newest one both share (its tree `root`), and acknowledges that one. With
 *     `root` null (`sequence` 0) the store keeps none, and the worker merges
 *     against the empty tree as a first copy does.
 * - `busy`:
 *   - `others_turn`: another worker of the account, which lost to the others
 *     twice, publishes first. Nothing was changed: the same publish is sent
 *     again shortly. Other `busy` refusals carry no reason.
 * - `not_found`:
 *   - `object_missing`: storage holds none of `ids` (at most 10,000; more may
 *     be missing): upload them, or read the snapshot again.
 *   - `path_missing`: nothing is at `path`, or it is not a directory.
 *   - `commit_gone`: the project store holds no commit `commit` (or no store).
 *   - `snapshot_gone`: storage no longer keeps snapshot `sequence`.
 *   - `repository_missing`: the repository has never been provisioned.
 *   - `branch_missing`: the repository holds no such branch (`branch`), or
 *     no published history at all.
 *   - `blob_missing`: storage holds no such uploaded blob.
 *   - `operation_missing`: storage holds no receipt for that operation ID.
 *   - `archive_missing`: storage keeps no archive record `archiveId`.
 * - `unsafe_path`, `unsafe_file`: `rule`: the path or file `path` breaks one
 *   of the workspace's path and file rules (workspace-objects.ts; `rule` says
 *   which, as a clause about the path). A refusal of a tree taken from Git
 *   history (`workspace.import`, a checkout
 *   created from a commit) names every breach: `others` lists up to 99 more
 *   after the first, and `count` says how many there are in all.
 */
const ReasonPath = z.string().max(4096);
const ReasonObjectId = z.string().regex(/^[0-9a-f]{40}$/);
export const StorageRefusalReason = z.discriminatedUnion("code", [
  z.object({ code: z.literal("sequence_moved"), sequence: z.number().int().nonnegative() }),
  z.object({ code: z.literal("checkout_changed"), path: ReasonPath }),
  z.object({ code: z.literal("exists"), path: ReasonPath.optional(), sequence: z.number().int().nonnegative().optional() }),
  z.object({ code: z.literal("file_changed"), path: ReasonPath, current: z.union([z.literal("absent"), ReasonObjectId]) }),
  z.object({ code: z.literal("head_moved"), branch: z.string().max(BRANCH_NAME_MAX_BYTES).optional() }),
  z.object({ code: z.literal("workspace_switched") }),
  z.object({ code: z.literal("offset_mismatch"), id: ReasonObjectId, offset: z.number().int().nonnegative() }),
  z.object({ code: z.literal("operation_cancelled") }),
  z.object({ code: z.literal("transfer_expired") }),
  z.object({ code: z.literal("others_turn") }),
  z.object({ code: z.literal("object_missing"), ids: z.array(ReasonObjectId).max(10_000) }),
  z.object({ code: z.literal("path_missing"), path: ReasonPath }),
  z.object({ code: z.literal("commit_gone"), commit: ReasonObjectId.optional() }),
  z.object({ code: z.literal("snapshot_gone"), sequence: z.number().int().nonnegative() }),
  z.object({ code: z.literal("repository_missing") }),
  z.object({ code: z.literal("branch_missing"), branch: z.string().max(BRANCH_NAME_MAX_BYTES).optional() }),
  z.object({ code: z.literal("blob_missing") }),
  z.object({ code: z.literal("blob_changed"), size: z.number().int().nonnegative().optional(), sealed: z.boolean().optional() }),
  z.object({ code: z.literal("base_restored"), sequence: z.number().int().nonnegative(), root: ReasonObjectId.nullable() }),
  z.object({ code: z.literal("operation_missing") }),
  z.object({ code: z.literal("archive_missing"), archiveId: z.string().max(200) }),
  z.object({ code: z.literal("rule"), path: ReasonPath, rule: z.string().max(200),
    others: z.array(z.object({ path: ReasonPath, rule: z.string().max(200) })).max(99).optional(),
    count: z.number().int().positive().optional() }),
]);
export type StorageRefusalReason = z.infer<typeof StorageRefusalReason>;
export type StorageRefusalReasonCode = StorageRefusalReason["code"];
/** The ids an `object_missing` reason lists at most. */
export const OBJECT_MISSING_IDS = 10_000;

/** A refusal's reason as it travels: one line, at most 1,000 characters (as
 * much as a worker reads of a relay answer's `detail`), so that a long one
 * keeps its last sentence, which says what happens next. */
export function boundedRefusalMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = [...value].map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char)).join("").replace(/ {2,}/g, " ").trim();
  return text ? text.slice(0, 1000) : undefined;
}

export const formatCount = (value: number) => value.toLocaleString("en-US");
/** `256 MiB`, `257.6 MiB`, `1.2 GiB`. */
export function formatBytes(bytes: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (!unit) return `${formatCount(bytes)} ${bytes === 1 ? "byte" : "bytes"}`;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${units[unit]}`;
}
/** `200,520 files`, `1 file`, `257.6 MiB (270,116,782 bytes)`, `at least 128.1 MiB`. */
export function formatMeasure(value: number, unit: StorageRefusalDetail["unit"], atLeast = false): string {
  const one = value === 1;
  const amount = unit === "bytes"
    ? formatBytes(value) + (value >= 1024 && !atLeast ? ` (${formatCount(value)} bytes)` : "")
    : `${formatCount(value)} ${unit === "files" ? (one ? "file" : "files") : one ? "file or directory" : "files and directories"}`;
  return atLeast ? `at least ${amount}` : amount;
}
const formatLimit = (limit: number, unit: StorageRefusalDetail["unit"]) => (unit === "bytes" ? formatBytes(limit) : formatCount(limit));

/** Storage's message for a capacity refusal, from what it measured:
 * "The synchronized workspace would hold 200,520 files; the limit is 200,000".
 * The user's voice says whose it is to them: "Your synchronized workspace",
 * "This project's history", "This branch". */
export function capacityMessage(detail: StorageRefusalDetail, voice: "storage" | "user" = "storage"): string {
  const user = voice === "user";
  const workspace = user ? "Your synchronized workspace" : "The synchronized workspace";
  const owner = detail.repository === "workspace" ? workspace : detail.repository === "project" ? (user ? "This project" : "The project") : "The repository";
  const measured = formatMeasure(detail.measured, detail.unit, detail.atLeast);
  const limit = `the limit is ${formatLimit(detail.limit, detail.unit)}`;
  if (detail.measure === "tree")
    return `${detail.repository === "workspace" ? workspace : user ? "This branch" : "The branch"} would hold ${measured}; ${limit}`;
  if (detail.measure === "directory") return `A directory of ${user ? "your" : "the"} synchronized workspace would hold ${measured}; ${limit}`;
  if (detail.measure === "uploads")
    return `${user ? "This worker's" : "The worker's"} unpublished uploads to ${user ? "your" : "the"} synchronized workspace would take ${measured} on storage's disk; ${limit}`;
  if (detail.measure === "store") return `${owner}'s history store holds ${measured}; ${limit}`;
  if (detail.measure === "archives") return `${user ? "Your" : "The account's"} archived work would hold ${measured}; ${limit}`;
  // An export is measured only until it passes the limit.
  return detail.atLeast
    ? `${owner}'s history would export as more than the limit of ${formatLimit(detail.limit, detail.unit)}`
    : `${owner}'s history would export as ${measured}; ${limit}`;
}

/** A refusal storage answered, with its reason: storage's own message
 * when it gave one, else one worded by whether it was refused before
 * admission. `detail` is what a capacity refusal measured, `reason` why a
 * conflict or a missing record was refused. */
export class StorageRefusalError extends WorkspaceError {
  constructor(code: string, message: string, rejectedBeforeAdmission: boolean, readonly detail?: StorageRefusalDetail, readonly reason?: StorageRefusalReason) {
    super(code, message, rejectedBeforeAdmission);
  }
}

/** `error` as a refusal before admission, for a step that changed nothing
 * before it failed: a read refused under a code that cannot promise
 * it (the relay's, `storage_unavailable`) did not change anything either. It
 * keeps its code and message, and storage's refusal what it measured and why
 * (another subclass of `WorkspaceError` becomes a plain one); anything else
 * is returned as it is. */
export function refusedBeforeAdmission(error: unknown): unknown {
  if (!(error instanceof WorkspaceError) || error.rejectedBeforeAdmission) return error;
  return error instanceof StorageRefusalError
    ? new StorageRefusalError(error.code, error.message, true, error.detail, error.reason)
    : new WorkspaceError(error.code, error.message, true);
}

/** The reason for a refusal that came without one: from an older authority,
 * an older server refusing on its own (a current one names its own failures:
 * the relay's `detail`), or a request that got no
 * answer the worker could read (`personal_transport_*`), which nothing
 * refused. Before admission nothing was changed; a mutation without that
 * promise may have been admitted, so only then is its receipt mentioned; a
 * read records nothing, and a workspace store write (no receipt, both
 * fences) is named a write. It says that no reason came, so a refusal never
 * reads as if one had. It does not name the code: every surface
 * shows the code beside the reason (Git prints `<reason> (<code>)`, a shell
 * refused in its preparation `(<code>): <reason>`). `request` is the storage request. */
export function storageRefusalFallback(code: string, rejectedBeforeAdmission: boolean, request?: unknown): string {
  const who = STORAGE_REFUSAL_CODES.has(code) ? "Storage" : "The server";
  const unanswered = code.startsWith("personal_transport_");
  const operationId = request && typeof request === "object" && "operationId" in request ? (request as { operationId?: unknown }).operationId : undefined;
  if (rejectedBeforeAdmission) return `${who} refused the request before admitting it, without giving a reason; nothing was changed`;
  if (typeof operationId === "string")
    return `${who} ${unanswered ? "did not answer the request" : "refused the request without giving a reason or saying whether it was admitted"}; inspect the receipt of operation ${operationId} before retrying it`;
  const what = request && typeof request === "object" && "callerFence" in request ? "write" : "read";
  return unanswered ? `${who} did not answer the ${what}` : `${who} refused the ${what} without giving a reason`;
}

/** The refusal a client raises for storage's answer: its code, its message
 * (storage's or the fallback), and its detail and reason when valid. */
export function storageRefusal(input: { code: unknown; message?: unknown; detail?: unknown; reason?: unknown; rejectedBeforeAdmission: boolean; request?: unknown }): StorageRefusalError {
  const code = typeof input.code === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(input.code) ? input.code : "storage_unavailable";
  const detail = StorageRefusalDetail.safeParse(input.detail);
  const reason = StorageRefusalReason.safeParse(input.reason);
  return new StorageRefusalError(
    code,
    boundedRefusalMessage(input.message) ?? storageRefusalFallback(code, input.rejectedBeforeAdmission, input.request),
    input.rejectedBeforeAdmission,
    detail.success ? detail.data : undefined,
    reason.success ? reason.data : undefined,
  );
}
