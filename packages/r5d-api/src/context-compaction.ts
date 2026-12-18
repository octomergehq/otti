/**
 * Asking a session to compact its context (`r5dctl session compact`, the
 * product API's `POST /api/r5dctl/sessions/:id/compact`, and the web app's
 * `POST /api/sessions/:id/compact`): the compaction a full context window
 * forces (a summary of the conversation, written by the session's model and
 * retried until it is, then a fresh context that starts from it), started on
 * request, with optional instructions for the summary.
 */

/** The longest optional instructions for the summary. */
export const COMPACTION_INSTRUCTIONS_MAX_CHARS = 2_000;

/**
 * What a request did:
 * - `requested`: recorded. A working session compacts at its next settled
 *   tool boundary and works on (`when: "next_boundary"`); a stopped one that
 *   can't compact before it continues (a model failure stopped it, or its tool
 *   calls wait for the user's confirmation or for Resume to settle them)
 *   compacts when it continues, before its next model step (`on_continue`).
 * - `started`: an idle, waiting or stopped session compacts now, without a
 *   model step of its own, and stays idle, keeps waiting or stays stopped
 *   (`now`; `stopped` for one a Stop holds, which Resume then continues from
 *   the fresh context). A compaction needs no worker: this holds also while
 *   the session's worker is offline or gone.
 * - `already_compacting`: a compaction is in progress: nothing was recorded,
 *   and the instructions were not used.
 * A refused request answers HTTP 409 with one of `COMPACTION_REFUSAL_CODES`
 * as its `code`, and nothing is recorded.
 */
export type CompactionRequestStatus = "requested" | "started" | "already_compacting";
export type CompactionRequestWhen = "next_boundary" | "on_continue" | "now";

/** Why a request is refused, as the refusal's `code`. */
export const COMPACTION_REFUSAL_CODES = {
  /** Its recovery waits for a decision (Reconcile and resume). */
  blocked: "compaction_blocked",
  /** Its context has no model step since it started or was last reset. */
  nothingToCompact: "nothing_to_compact",
  /** It cannot run: a passive conversation. */
  notRunnable: "compaction_not_runnable",
} as const;
export type CompactionRefusalCode = (typeof COMPACTION_REFUSAL_CODES)[keyof typeof COMPACTION_REFUSAL_CODES];

export type SessionCompactionReceipt = {
  sessionId: string;
  compaction: {
    /** The request's ID: a retry with it answers what the first request did. */
    requestId: string;
    status: CompactionRequestStatus;
    /** When the session compacts; absent for `already_compacting`. */
    when?: CompactionRequestWhen;
    /** A Stop holds the session: it compacts now (`when: "now"`) and stays stopped. */
    stopped?: true;
    /** Whether the request carried instructions for the summary. */
    instructions: boolean;
    /** One sentence saying what happens next. */
    detail: string;
  };
};
