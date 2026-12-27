import { z } from "zod";
import { OperationEnvelope, OwnershipFence, RuntimeHello, RuntimeId, RUNTIME_PROTOCOL } from "@ricsam/r5d-api/runtime-protocol";

export const BROWSER_KEEPER_CAPABILITY = "browser-operations.v1";
export const BrowserAction = z.enum([
  "list_tabs",
  "list_downloads",
  "get_download",
  "delete_download",
  "open_tab",
  "close_tab",
  "navigate",
  "set_viewport",
  "emulate_media",
  "read_page",
  "screenshot",
  "move_mouse",
  "mouse_click",
  "scroll",
  "wait_for",
  "form_input",
  "fill_secret",
  "keyboard",
  "keyboard_type",
  "run_js",
  "upload_begin",
  "upload_chunk",
  "upload_attach",
  "upload_abort",
  "upload_status",
  "capabilities", "batch", "inspect", "hover", "drag", "select_text", "edit_text",
  "events", "handle_dialog", "diagnostics", "history", "present", "tab_lifecycle",
  "clipboard", "cancel_transfer", "export_page", "webmcp_list", "webmcp_call", "profile",
  // Isolated browser sessions: they address the browser, not a tab.
  "create_session", "list_sessions", "end_session",
]);
/** Actions that address the browser rather than one tab: fenced by the user
 * resource, without a tab target. */
export const BROWSER_USER_ACTIONS: ReadonlySet<string> = new Set(["list_tabs", "list_downloads", "get_download", "delete_download", "open_tab", "create_session", "list_sessions", "end_session"]);
const userActions = BROWSER_USER_ACTIONS;
export const BrowserFence = OwnershipFence.refine(
  (fence) => fence.resourceType === "browser-tab" || fence.resourceType === "browser-user",
  "Not a browser resource",
);
export const BrowserOperation = OperationEnvelope.superRefine((operation, context) => {
  if (!BrowserAction.safeParse(operation.kind).success) context.addIssue({ code: "custom", message: "Unsupported browser action" });
  const payload = operation.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    context.addIssue({ code: "custom", message: "Browser input must be an object" });
    return;
  }
  if (userActions.has(operation.kind)) {
    if (operation.fence.resourceType !== "browser-user" || operation.fence.resourceId !== operation.userId || "tabId" in payload) {
      context.addIssue({ code: "custom", message: "User action requires its user resource fence, without a tab target" });
    }
  } else if (operation.fence.resourceType !== "browser-tab" || !("tabId" in payload) || payload.tabId !== operation.fence.resourceId) {
    context.addIssue({ code: "custom", message: "Tab target must match its fence" });
  }
});
export type BrowserOperation = z.infer<typeof BrowserOperation>;
const lease = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const BrowserKeeperRequest = z.discriminatedUnion("method", [
  z.object({ method: z.literal("claim"), userId: RuntimeId, fence: BrowserFence, expiresAt: lease }).strict(),
  z.object({ method: z.literal("renew"), userId: RuntimeId, fence: BrowserFence, expiresAt: lease }).strict(),
  z.object({ method: z.literal("release"), userId: RuntimeId, fence: BrowserFence }).strict(),
  z.object({ method: z.literal("execute"), operation: BrowserOperation }).strict(),
  z.object({ method: z.literal("inspect"), operation: BrowserOperation }).strict(),
]);
export type BrowserKeeperRequest = z.infer<typeof BrowserKeeperRequest>;
export const BrowserKeeperMessage = z.object({ hello: RuntimeHello, request: BrowserKeeperRequest }).strict();
export type BrowserKeeperMessage = z.infer<typeof BrowserKeeperMessage>;
export type BrowserReceipt = {
  protocol: typeof RUNTIME_PROTOCOL;
  installationId: string;
  userId: string;
  operationId: string;
  payloadHash: string;
  state: "accepted" | "running" | "completed" | "cancelled" | "unknown";
  resultAvailable: boolean;
  result?: unknown;
  reason?: "keeper_restarted" | "executor_uncertain" | "stale_before_start" | "receipt_too_large";
};
/** Only `code` crosses the keeper's control wire: never put page text, URLs,
 * input values or executor errors in it. `detail`, when given, becomes the
 * message for the person starting a client, and may name local paths;
 * the operator keeper prints neither. */
export class BrowserKeeperError extends Error {
  constructor(readonly code: string, detail?: string) {
    super(detail ?? code);
    this.name = "BrowserKeeperError";
  }
}
