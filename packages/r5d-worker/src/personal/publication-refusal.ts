import { CHECKOUT_LEAVING_CODE } from "@ricsam/r5d-api/worker-state";
import { WorkspaceError } from "../runtime/workspace/contracts";
import { StorageRefusalError } from "../runtime/workspace/storage-refusals";
/** How the worker accounts for a workspace cycle or a checkout history step
 * that failed, for its publication state and its log. A stop, with
 * its evidence and incident, is the engine's own (`sync/engine.ts`); these
 * are failures that leave the next cycle or step to try again. */

/** Failures that clear themselves: the next cycle or history step repeats
 * the work, nothing durable happened, and one is reported in the publication
 * state only once it persisted for a few runs in a row. */
export const TRANSIENT_PUBLICATION_CODES: ReadonlySet<string> = new Set([
  "not_initialized",
  // One that lasts is reported on its own (`stillLeaving`, `sync/engine.ts`).
  CHECKOUT_LEAVING_CODE,
  "apply_refused",
  "mirror_advanced",
  // The checkout, or the server's head of its branch, moved while its history
  // was synchronized: the next step sees both as they are.
  "mirror_head_changed",
  "authority_closed",
  "busy",
  // The relay or the storage behind it did not answer this cycle: nothing was
  // refused about the workspace, the next cycle asks again.
  "internal_error",
  "personal_transport_failed",
  "personal_transport_timeout",
  "personal_transport_rejected",
  "personal_transport_invalid",
  // A base still behind the sequence a `sync` asked for, after cycles that
  // failed for another reason.
  "workspace_behind",
  // The server is writing the checkouts of an account's live branches into
  // its snapshot (an account whose branches existed before its first
  // snapshot), one branch at a time: the relay refuses every publication and
  // snapshot read meanwhile, and the cycle after it merges as usual.
  "workspace_checkouts_pending",
]);

/** The journal's account of a synchronization failure: a typed refusal is its
 * code; anything else keeps its name and message, since the code alone
 * (`publication_failed`) tells nobody what broke. A
 * refusal storage answered keeps storage's reason too: "the
 * synchronized workspace would hold 200,520 files" is what `workspace status`
 * shows beside `workspace_too_large`. */
export function publicationFailureDetail(error: unknown): { code: string; detail?: string } {
  if (error instanceof StorageRefusalError) return { code: error.code, detail: error.message.slice(0, 300) };
  if (error instanceof WorkspaceError) return { code: error.code };
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { code: "publication_failed", detail: detail.replace(/\s+/g, " ").slice(0, 300) };
}
