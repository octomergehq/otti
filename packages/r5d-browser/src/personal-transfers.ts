import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import type { BrowserRuntime } from "./browser-runtime";
import { BrowserDispatchRefusal, browserRefusalResult } from "./browser-refusal";
import { PersonalBrowserAction } from "./personal-relay-client";
import { errorDiagnostics } from "./runtime/error-diagnostics";

export const TRANSIENT_BROWSER_ACTIONS = new Set(["get_download", "upload_begin", "upload_chunk", "upload_status", "upload_abort"]);

/** Authenticated relay requests only. Never persist transfer bytes in the keeper ledger. */
export async function executeTransientBrowserAction(runtime: Pick<BrowserRuntime, "execute">, raw: unknown) {
  const message = PersonalBrowserAction.extend({ transient: z.literal(true), queuedAt: z.number().optional(), schedulingPriority: z.enum(["background", "interactive"]).optional() }).parse(raw);
  if (!TRANSIENT_BROWSER_ACTIONS.has(message.request.action) || !message.request.sessionId)
    throw new Error("Invalid transient browser action or missing session owner");
  if (createHash("sha256").update(canonicalJson(message.request)).digest("hex") !== message.requestHash)
    throw new Error("Browser request hash mismatch");
  try {
    return { state: "completed" as const, result: await runtime.execute(message.request.action, message.request.input, { sessionId: message.request.sessionId, operationId: message.id }) };
  } catch (error) {
    // An upload whose target check failed staged nothing.
    if (error instanceof BrowserDispatchRefusal) return { state: "completed" as const, result: browserRefusalResult(error) };
    return {
      state: "completed" as const,
      result: { status: "Error", error: error instanceof Error ? error.message : "Browser transfer failed", diagnostic: errorDiagnostics(error) },
    };
  }
}
