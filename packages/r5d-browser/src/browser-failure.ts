/** Stable reasons of failures r5d's browser client detects itself.
 * They reach an error's diagnostic and its fingerprint, which keep no message:
 * Chrome's and Playwright's messages can contain page data. Add a reason for a
 * new failure; never rename or reuse one. */
export const BROWSER_FAILURE_REASONS = [
  // Upload staging and attachment (upload-store.ts).
  /** A malformed upload request: its ID, file list, chunk or checksums. */
  "browser_upload_invalid",
  /** No staged upload has this ID for this tab and session: it expired, was
   * aborted or attached, or its tab closed. */
  "browser_upload_missing",
  /** This ID's staging is gone, for example after the client restarted; its
   * original target cannot be restored. */
  "browser_upload_id_expired",
  /** This ID was used for other files or another target. */
  "browser_upload_id_reused",
  "browser_upload_already_attached",
  /** A repeated chunk differs from the bytes already staged. */
  "browser_upload_chunk_conflict",
  /** Staged bytes are missing, or their checksum differs from the sender's. */
  "browser_upload_incomplete",
  /** A staged file changed on disk before it was attached. */
  "browser_upload_staging_changed",
  "browser_upload_write_failed",
  /** The upload's retained target is not the one it began with. */
  "browser_upload_target_replaced",
  // Isolated browser sessions (browser-sessions.ts).
  /** A session's Chrome could not be started or reconnected. */
  "browser_session_start_failed",
  /** A session's Chrome did not quit, or still runs, so its profile was not deleted. */
  "browser_session_end_failed",
  // Pointer and form actions on a ref (browser-target.ts).
  /** The ref's element did not become clickable, hoverable or editable within
   * the action's time; the message says what held it (covered, hidden,
   * disabled, moving). */
  "browser_target_not_actionable",
  /** A click on a checkbox or radio's widget did not change its state. */
  "browser_check_state_unchanged",
] as const;
export type BrowserFailureReason = (typeof BROWSER_FAILURE_REASONS)[number];

/** A failure r5d's browser client detects itself, as opposed to one Chrome or
 * Playwright reports. Its message is r5d's own; its reason identifies it in
 * diagnostics. It does not say whether the action had an effect: a
 * check that ran before anything reached the page throws
 * BrowserDispatchRefusal instead. `cause` keeps the underlying error's
 * category (a timeout, for example) in diagnostics; its message stays out. */
export class BrowserFailure extends Error {
  constructor(
    readonly reason: BrowserFailureReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export function browserFailureReason(error: unknown): BrowserFailureReason | undefined {
  const reason = error && typeof error === "object" ? (error as { reason?: unknown }).reason : undefined;
  return typeof reason === "string" && (BROWSER_FAILURE_REASONS as readonly string[]).includes(reason) ? (reason as BrowserFailureReason) : undefined;
}
