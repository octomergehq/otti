import { reportCliError } from "@ricsam/r5d-api/telemetry-node";
import { BrowserFailure } from "../browser-failure";
import { BrowserDispatchRefusal, browserRefusalResult } from "../browser-refusal";
import { errorDiagnostics } from "./error-diagnostics";
import type { BrowserAction, BrowserRuntime } from "../browser-runtime";
import type { BrowserExecutor } from "./keeper";

/**
 * The supplied runtime must be constructed/retained by the independently supervised keeper.
 * It is not recreated on adapter replacement. This uses the existing action implementation,
 * including its retained tab IDs, cursor, CDP sessions and upload store, without profile copies.
 */
export function browserRuntimeExecutor(runtime: Pick<BrowserRuntime, "execute">): BrowserExecutor {
  return {
    execute: async (operation) => {
      let result: unknown;
      try {
        result = await runtime.execute(operation.kind as BrowserAction, operation.payload as Record<string, unknown>, { sessionId: operation.sessionId, operationId: operation.operationId });
      } catch (error) {
        if (error instanceof BrowserDispatchRefusal) return { ...browserRefusalResult(error), operationId: operation.operationId };
        reportCliError(error, "browser_tool_failed");
        const diagnostic = errorDiagnostics(error);
        // The invocation ended with an observed exception. Completing its receipt
        // records that failure, not that the browser effect succeeded or did not occur.
        // Only a failure r5d detected itself returns its message: Chrome's and
        // Playwright's can contain page data.
        result = {
          status: "Error", error: error instanceof BrowserFailure ? error.message : diagnostic.code, diagnostic,
          operationId: operation.operationId,
          ...(typeof (operation.payload as any).tabId === "string" ? { tabId: (operation.payload as any).tabId } : {}),
          outcomeVerified: false, retrySafe: false,
          recovery: "The browser tool threw an error. The action may have partially or fully happened. Inspect browser_list_tabs, browser_read_page, browser_events or a screenshot to establish the current state before deciding the next action. Do not blindly repeat the failed action. If its outcome cannot be verified, explain the uncertainty and continue independent work or ask the user.",
        };
        try { console.error(JSON.stringify({ event: "browser_tool_failed", sessionId: operation.sessionId, operationId: operation.operationId, action: operation.kind, ...diagnostic })); } catch {}
      }
      // Existing runtime replies are WebSocket JSON: optional `failure: undefined`, etc. are omitted.
      // Normalize at this legacy-runtime boundary only; caller inputs still require lossless canonical JSON.
      return JSON.parse(JSON.stringify(result ?? null));
    },
  };
}
