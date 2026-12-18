/** Only thrown before the refused action reaches its page: at the runtime's
 * initial target check, a batch step's, or an upload's target check.
 * Do not use for failed post-action observations or for effects that may have
 * started. `details` (for example the unresponsive tab's URL) are
 * returned with the refusal. */
export class BrowserDispatchRefusal extends Error {
  constructor(
    readonly code = "browser_tab_not_found",
    message = "This tab is no longer open. List tabs again before choosing a target.",
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "BrowserDispatchRefusal";
  }
}

/** A refused action's result: nothing reached the page, so repeating the
 * action is safe. */
export function browserRefusalResult(refusal: BrowserDispatchRefusal): Record<string, unknown> {
  return {
    status: "Error",
    code: refusal.code,
    error: refusal.message,
    ...refusal.details,
    rejectedBeforeAdmission: true,
    retrySafe: true,
    outcomeVerified: true,
    dispatch: { status: "not_dispatched", code: refusal.code },
  };
}
