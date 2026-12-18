import { z } from "zod";
import { createHash } from "node:crypto";
import { telemetryErrorCategory } from "@ricsam/r5d-api/telemetry-classification";
import { BROWSER_FAILURE_REASONS, browserFailureReason } from "../browser-failure";

/** r5d's own source files, never a user's directories: in a checkout
 * `packages/r5d-<name>/src`, `server`, `shared` and `src`; in a published
 * package `@ricsam/r5d-<name>/dist/mjs` (or `cjs`), which is what an installed
 * r5d-browser runs. */
const OWN_SOURCE = String.raw`(?:packages\/r5d[\w-]*\/src|@ricsam\/r5d[\w-]*\/dist\/(?:mjs|cjs)|server|shared|src)\/[\w./-]+\.[cm]?[jt]s`;
const OWN_FRAME = new RegExp(String.raw`(?:^|\/)(${OWN_SOURCE}):(\d+):(\d+)\)?$`);

/** Bounded diagnostics cross the browser/runner boundary, never page text or call logs. */
export function errorDiagnostics(error: unknown, domain: "browser" | "operation" = "browser") {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const message = cause instanceof Error ? cause.message : "";
  const names = new Set(["Error", "TypeError", "RangeError", "TimeoutError", "AbortError", "SyntaxError", "BrowserKeeperError", "PersonalRelayError", "ControlStoreError"]);
  const errorType = error instanceof Error && names.has(error.name) ? error.name : "Error";
  const suppliedCode = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  const knownCodes = new Set(["not_found", "conflict", "stale_fence", "admission_changed", "invalid_transition", "release_busy", "capacity", "invalid_input", "personal_operation_pending", "personal_operation_unknown", "personal_operation_rejected", "personal_resource_disconnected", "timeout", "ENOENT", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"]);
  const category = telemetryErrorCategory(message, cause instanceof Error ? cause.name : errorType, suppliedCode, domain);
  const code = typeof suppliedCode === "string" && knownCodes.has(suppliedCode) ? suppliedCode
    : category === "runtime_exception" ? "execution_error" : category;
  // A failure r5d detects itself names its stable reason; its message stays
  // out like any other.
  const reason = browserFailureReason(error) ?? browserFailureReason(cause);
  // Keep source locations only. Exception messages and Playwright call logs may contain credentials.
  const frames = (cause instanceof Error ? cause.stack ?? "" : "").split("\n")
    .filter(line => /^\s+at\s/.test(line))
    .flatMap(line => {
      const match = OWN_FRAME.exec(line);
      return match ? [{ filename: match[1]!, lineno: Number(match[2]), colno: Number(match[3]) }] : [];
    }).slice(0, 12);
  // This transported diagnostic identity must not vary with private/incidental
  // message values. Sentry grouping adds the reporting component and event.
  const fingerprint = createHash("sha256").update([errorType, code, ...(reason ? [reason] : [])].join("\n")).digest("hex").slice(0, 24);
  return { code, errorType, ...(reason ? { reason } : {}), fingerprint, frames };
}
export type ErrorDiagnostic = ReturnType<typeof errorDiagnostics>;

export const ErrorDiagnosticSchema = z.object({
  code: z.enum(["execution_error", "operation_timeout", "database_timeout", "database_error", "network_error", "operation_aborted", "browser_timeout", "browser_stale_ref", "browser_navigation_interrupted", "browser_disconnected", "browser_element_detached", "not_found", "conflict", "stale_fence", "admission_changed", "invalid_transition", "release_busy", "capacity", "invalid_input", "personal_operation_pending", "personal_operation_unknown", "personal_operation_rejected", "personal_resource_disconnected", "timeout", "ENOENT", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"]),
  errorType: z.enum(["Error", "TypeError", "RangeError", "TimeoutError", "AbortError", "SyntaxError", "BrowserKeeperError", "PersonalRelayError", "ControlStoreError"]),
  reason: z.enum(BROWSER_FAILURE_REASONS).optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{24}$/),
  frames: z.array(z.object({
    filename: z.string().max(240).regex(new RegExp(String.raw`^${OWN_SOURCE}$`)),
    lineno: z.number().int().positive(), colno: z.number().int().positive(),
  }).strict()).max(12),
}).strict();
