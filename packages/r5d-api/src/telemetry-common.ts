import { z } from "zod";
import { CLI_DIAGNOSTIC_TAGS } from "./telemetry-cli";
import { HTTP_DIAGNOSTIC_TAGS } from "./telemetry-http";
import { personalTelemetryFields } from "./telemetry-personal";
import { TELEMETRY_CATEGORIES, TELEMETRY_COMPONENTS, TELEMETRY_ERROR_CODES, TELEMETRY_ERROR_TYPES, TELEMETRY_EVENTS, telemetryErrorCategory, telemetryFingerprint, telemetrySqlState, telemetryToken } from "./telemetry-classification";

/** What a browser or CLI learns from its server's anonymous `GET /api/observability/config`: the Sentry DSN
 * (production's only), the kind of environment and, as the release, the server's public build label, which names no
 * revision. Other fields are dropped rather than refused, so a client keeps reporting to a server of another release. */
export const TelemetryConfiguration = z.object({
  dsn: z.string().url().nullable(),
  environment: z.enum(["production", "stage", "review", "development", "operator"]),
  release: z.string().max(200).optional(),
});
export type TelemetryConfiguration = z.infer<typeof TelemetryConfiguration>;

/** Sentry is production monitoring only: stage and review apps send
 * nothing, whatever DSN their processes are given. Every runtime and CLI SDK
 * start and the public configuration apply this one rule. */
export function sentryReportingAllowed(environment: string | undefined): boolean {
  return environment !== "stage" && environment !== "review";
}

/** The parts of a Sentry error event that are read and written here, as Sentry's SDKs type them, so that each SDK takes
 * `sanitizeTelemetryEvent` as its `beforeSend`. They are declared here because a project that installs this package
 * has none of the SDKs' types. */
export type TelemetryException = {
  type?: string;
  value?: string;
  stacktrace?: { frames?: { filename?: string; lineno?: number; colno?: number; in_app?: boolean }[] };
  mechanism?: { type: string; handled?: boolean };
};
export type TelemetryErrorEvent = {
  event_id?: string;
  timestamp?: number;
  platform?: string;
  environment?: string;
  release?: string;
  level?: "fatal" | "error" | "warning" | "log" | "info" | "debug";
  exception?: { values?: TelemetryException[] };
  tags?: Record<string, unknown>;
};

/** SDK automatic capture must not transmit requests, console data, argv, local variables or user content. */
export function sanitizeTelemetryEvent(event: TelemetryErrorEvent, hint?: { originalException?: unknown }) {
  const input = event.tags ?? {};
  const component = telemetryToken(input.component, TELEMETRY_COMPONENTS, "unknown_component");
  const eventName = telemetryToken(input.event, TELEMETRY_EVENTS, input.event === undefined ? "sdk_exception" : "unknown_event");
  const domain = eventName === "browser_tool_failed" || component === "r5d-browser" ? "browser" : "operation";
  const declaredCategory = telemetryToken(input.error_category, TELEMETRY_CATEGORIES, "");
  // CLI's generic runtime fallback must not hide network/timeout diagnostics.
  const category = declaredCategory === "runtime" ? "" : declaredCategory;
  const original = hint?.originalException;
  const originalCode = original && typeof original === "object" ? (original as { code?: unknown }).code : undefined;
  const values = (event.exception?.values ?? []).slice(-4).map((value): TelemetryException => ({
    type: telemetryToken(value.type, TELEMETRY_ERROR_TYPES, "Error"),
    value: category || telemetryErrorCategory(value.value, value.type, originalCode, domain),
    stacktrace: { frames: (value.stacktrace?.frames ?? []).slice(-30).flatMap((frame) => {
      const filename = String(frame.filename ?? "").split(/[?#]/)[0]!;
      // r5d's own files: a checkout's, or a published package's, but not the third-party code that one carries
      // (`dist/<format>/vendor`).
      const match = /(?:^|\/)((?:packages\/r5d[\w-]*\/(?:src|dist)|@ricsam\/r5d[\w-]*\/dist(?!\/[cm]js\/vendor\/)|server|shared|src)\/[\w./-]+\.[cm]?[jt]sx?)$/.exec(filename);
      const asset = /\/([\w-]+-[a-zA-Z0-9]+\.js)$/.exec(filename);
      const safe = match?.[1] ?? asset?.[1];
      return safe ? [{ filename: safe, lineno: frame.lineno, colno: frame.colno, in_app: true }] : [];
    }) },
    mechanism: { type: "r5d", handled: value.mechanism?.handled !== false },
  }));
  // Sentry rejects empty frame arrays after privacy filtering.
  for (const value of values) if (!value.stacktrace?.frames?.length) delete value.stacktrace;
  const tags: Record<string, string> = { component, event: eventName, error_category: category || values.at(-1)?.value || "runtime_exception" };
  for (const key of ["environment_slug", "namespace", "server_release"])
    if (typeof input[key] === "string") tags[key] = input[key].slice(0, 200);
  const vocabularies: Record<string, readonly string[]> = {
    ...HTTP_DIAGNOSTIC_TAGS,
    ...CLI_DIAGNOSTIC_TAGS,
    error_code: TELEMETRY_ERROR_CODES,
    outcome: ["unexpected", "expected_validation", "intentional_cancellation", "error"],
    route_category: ["health", "observability", "personal", "auth", "events", "admin", "product", "runtime", "preview", "web", "unknown"],
    request_method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE", "unknown"],
    cancellation_source: ["user", "request_signal", "unknown", "none"],
    phase: ["http", "stall_sampling", "lease_renewal", "execution", "admission", "preparation", "database_idle", "heartbeat_database_idle"],
    model_failure_reason: ["transport", "timeout", "usage_limit", "rate_limited", "auth", "provider_error", "rejected"],
    sample_component: ["server_version", "blockers", "io", "wal_io"],
    sample_failure_reason: ["timeout", "connect_timeout", "connection_failed", "skipped_after_connection_failure", "server_version_unknown", "unknown"],
  };
  for (const [key, allowed] of Object.entries(vocabularies)) {
    const value = telemetryToken(input[key], allowed, "");
    if (value) tags[key] = value;
  }
  // Canonical three-digit HTTP status only; no coercion of caller objects.
  if (typeof input.http_status === "string" && input.http_status.length === 3 && /^[1-5][0-9]{2}$/.test(input.http_status)) tags.http_status = input.http_status;
  if (eventName === "product_tool_failed" || eventName.startsWith("personal_"))
    for (const [key, value] of Object.entries(personalTelemetryFields(input))) tags[key] = String(value);
  const safeCode = telemetryToken(originalCode, TELEMETRY_ERROR_CODES, "");
  if (safeCode && (!tags.error_code || tags.error_code === "unknown")) tags.error_code = safeCode;
  const sqlState = telemetrySqlState(input.sql_state) ?? telemetrySqlState(originalCode);
  if (sqlState) tags.sql_state = sqlState;
  if (typeof input.sample_failure_reason === "string" && /^sqlstate_[0-9A-Z]{5}$/.test(input.sample_failure_reason)) tags.sample_failure_reason = input.sample_failure_reason;
  return {
    type: undefined,
    event_id: event.event_id, timestamp: event.timestamp, platform: event.platform,
    environment: event.environment, release: event.release, level: event.level ?? "error",
    exception: { values }, tags,
    // Never trust a caller-supplied fingerprint: it can contain content or IDs.
    fingerprint: telemetryFingerprint(tags, values.at(-1)?.type ?? "Error"),
  };
}

export async function discoverTelemetry(origin: string, request: typeof fetch = fetch): Promise<TelemetryConfiguration | undefined> {
  try {
    const url = new URL(origin);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return;
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
    const response = await request(new URL("/api/observability/config", url), { signal: AbortSignal.timeout(1500), redirect: "error", credentials: "omit" });
    if (!response.ok) return;
    const parsed = TelemetryConfiguration.safeParse(await response.json());
    return parsed.success ? parsed.data : undefined;
  } catch { return; } // Telemetry discovery never prevents CLI/app startup.
}
