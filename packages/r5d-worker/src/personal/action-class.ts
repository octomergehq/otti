/**
 * What a relay action does to a personal worker, as far as a worker switch
 * (an automatic update or a release handoff) is concerned.
 *
 * - `read`: only observes. Every `inspect` method (status, process lists,
 *   files, directories, walks, searches, histories and result lookups) and the
 *   output polls of runs. A read may be answered by the draining process or, if
 *   it is still unanswered when that process leaves, by its successor: running
 *   it twice has no effect.
 * - `control`: input, resizing or cancellation of a run that already exists,
 *   and the release of one whose processes could not be confirmed stopped.
 *   Bounded, deduplicated by its action id in the keeper (a release
 *   is idempotent), and needed to stop a process while a switch is pending,
 *   so it is never held back.
 * - `stream`: bytes of an open TCP forward. Forwards do not survive the worker
 *   process; their peers reconnect after a switch.
 * - `mutation`: everything that starts new work — a shell, a terminal, a
 *   workspace operation (hydration, publication, commit, push, file writes,
 *   imports), a new TCP connection or a CLI installation. A switch waits for
 *   admitted mutations to settle and admits no new ones until it completes.
 *
 * Unknown requests are mutations: holding an unknown read back costs a few
 * seconds, admitting an unknown mutation into a switch could strand it.
 *
 * A remote's requests (`kind: "remote"`) follow the same classes: its
 * output polls, file reads, walks, searches, write receipts, upload source
 * reads and status are reads; input, resize and cancel of a run are controls;
 * starting a command or a PTY and writing a file are mutations.
 *
 * So do the requests for one run on a conversation's previous worker
 * (`kind: "run"`): its output poll is a read, its input, stop and
 * release are controls; it has no other command.
 *
 * And those for a computer's screen (`kind: "computer"`): a look is a read,
 * the cancellation of steps under way a control, and steps are a mutation.
 */
export type PersonalActionClass = "read" | "control" | "stream" | "mutation";

const RUN_KINDS = new Set(["terminal", "agent"]);
const RUN_READS = new Set(["poll", "processPoll"]);
const RUN_CONTROLS = new Set(["write", "resize", "cancel", "processCancel", "processRelease"]);
export const REMOTE_READS = new Set(["status", "poll", "read", "list", "walk", "search", "fileWriteResult", "artifactSource"]);
export const REMOTE_CONTROLS = new Set(["write", "resize", "cancel", "release"]);
const RUN_REQUEST_CONTROLS = new Set(["write", "cancel", "release"]);
const TCP_STREAM = new Set(["read", "write", "close"]);
const ARTIFACT_OPS = new Set(["begin", "status", "write", "finish", "cancel", "metadata", "read", "list", "delete"]);
/** Artifact operations that name a file, not a transfer. */
const ARTIFACT_FILE_OPS = new Set(["metadata", "read", "list", "delete"]);
const BROWSER_TRANSFERS = new Set(["get_download", "upload_begin", "upload_chunk", "upload_status", "upload_abort"]);
const validId = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);

/** Explicit transfer allowlist. The native transfer owner, not the durable
 * action ledger, owns idempotent receipts. Never admit website attachment. */
export function isPersonalTransferAction(request: unknown): boolean {
  const value = request as any;
  if (!value || typeof value !== "object") return false;
  if (value.kind === "artifact") return ARTIFACT_OPS.has(value.command?.op) && (ARTIFACT_FILE_OPS.has(value.command?.op) || validId(value.command?.transferId));
  return BROWSER_TRANSFERS.has(value.action) && value.input && typeof value.input === "object" &&
    (value.action === "get_download" || validId(value.input.uploadId));
}

export function personalActionClass(request: unknown): PersonalActionClass {
  const value = request && typeof request === "object" ? (request as { kind?: unknown; command?: unknown }) : null;
  const kind = typeof value?.kind === "string" ? value.kind : "";
  const command = value?.command && typeof value.command === "object" ? (value.command as { method?: unknown }) : null;
  const method = typeof command?.method === "string" ? command.method : "";
  if (isPersonalTransferAction(request)) return "control";
  if (kind === "remote") return REMOTE_READS.has(method) ? "read" : REMOTE_CONTROLS.has(method) ? "control" : "mutation";
  if (kind === "run") return method === "poll" ? "read" : RUN_REQUEST_CONTROLS.has(method) ? "control" : "mutation";
  if (kind === "computer") return method === "look" ? "read" : method === "cancel" ? "control" : "mutation";
  if (kind === "inspect") return "read";
  if (RUN_KINDS.has(kind) && RUN_READS.has(method)) return "read";
  if (kind === "agent" && method === "status") return "read";
  if (RUN_KINDS.has(kind) && RUN_CONTROLS.has(method)) return "control";
  if (kind === "tcp" && TCP_STREAM.has(method)) return "stream";
  return "mutation";
}

/** A request that starts a command or opens a terminal. */
export function isPersonalStart(request: unknown): boolean {
  const value = request as { kind?: unknown; command?: { method?: unknown } } | null, method = value?.command?.method;
  return value?.kind === "agent" ? method === "start" : (value?.kind === "terminal" || value?.kind === "remote") && (method === "open" || method === "start");
}

/** Whether a switch must wait for this action and hold back new ones like it. */
export const isPersonalMutation = (request: unknown) => personalActionClass(request) === "mutation";

/** Native processes and TCP streams own effect identities. Repeating their
 * transport cannot repeat input; unknown native outcomes stay unknown. */
export function isTransientPersonalAction(request: unknown): boolean {
  if (isPersonalTransferAction(request)) return true;
  const kind = personalActionClass(request);
  if (kind === "read") return true;
  const value = request as { kind: string; command: Record<string, unknown> };
  if (value?.kind === "tcp" && value.command && typeof value.command.streamId === "string") {
    const command = value.command;
    if (typeof command.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(command.id)) return false;
    // Native stream identity, offset/hash and immutable admission deadline own
    // replay protection. TCP failures remain ambiguous, unlike pure reads.
    return TCP_STREAM.has(String(command.method)) || (command.method === "connect" && Number.isSafeInteger(command.createdAt) && Number(command.createdAt) >= 0);
  }
  if (kind !== "control") return false;
  const id = value.command[value.kind === "agent" || value.kind === "remote" || value.kind === "run" ? "actionId" : "id"];
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(id);
}
