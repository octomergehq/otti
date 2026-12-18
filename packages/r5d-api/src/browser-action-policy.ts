/** Bounds are independent of heartbeat freshness and of an individual CDP call's timeout. */
export const BROWSER_ACTION_DEADLINE_MS = 60_000;
export const BROWSER_ADMISSION_DEADLINE_MS = 30_000;

const readOnlyActions = new Set([
  "list_tabs", "list_downloads", "read_page", "screenshot", "wait_for",
  "capabilities", "inspect", "events", "diagnostics", "webmcp_list",
  "list_sessions",
]);

/** Conservative, shared effect classification. Unknown actions, JavaScript,
 * WebMCP calls and mixed batches are never inferred to be read-only from their
 * names or from client-supplied annotations. Artifact transfers have their own
 * settlement protocol and are deliberately excluded here. Of the profiling
 * modes only status is read-only: start and stop change a recording. */
export function isReadOnlyBrowserAction(action: string, input?: unknown): boolean {
  if (readOnlyActions.has(action)) return true;
  if (action === "profile") return !!input && typeof input === "object" && (input as Record<string, unknown>).mode === "status";
  if (action !== "batch" || !input || typeof input !== "object" || Array.isArray(input)) return false;
  const steps = (input as Record<string, unknown>).steps;
  return Array.isArray(steps) && steps.length > 0 && steps.length <= 8 && steps.every(step =>
    step && typeof step === "object" && !Array.isArray(step) &&
    typeof step.action === "string" && readOnlyActions.has(step.action),
  );
}
