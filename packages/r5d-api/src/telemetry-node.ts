import http from "node:http";
import https from "node:https";
import { discoverTelemetry, sanitizeTelemetryEvent, sentryReportingAllowed } from "./telemetry-common";

import type { TelemetryEvent } from "./telemetry-classification";
import { classifyCliError, type CliDiagnostic, type CliInvocationDiagnostic } from "./telemetry-cli";
export { CliValidationError, CliCancellationError, classifyCliError, classifyCliHttpError, type CliDiagnostic, type CliInvocationDiagnostic } from "./telemetry-cli";

export { personalActionTelemetry } from "./telemetry-personal";
import { personalTelemetryFields, WORKER_TELEMETRY_EVENTS, type WorkerTelemetryEvent } from "./telemetry-personal";

/** Bounded best-effort queue drained over the worker's authenticated poll.
 * This shares the CLI privacy boundary, but server-owned identity is authoritative. */
export function createWorkerTelemetryQueue() {
  const events: WorkerTelemetryEvent[] = [];
  return {
    emit(event: WorkerTelemetryEvent["event"], fields: unknown) {
      if (!WORKER_TELEMETRY_EVENTS.includes(event)) return;
      if (events.length >= 32) events.shift();
      events.push({ event, fields: personalTelemetryFields(fields) });
    },
    take() { return events.splice(0, 16); },
  };
}

/** How long one report may take. The process doesn't end while one is on its way, and on a connection that loses
 * packets its answer may never come. */
const REPORT_MS = 5_000;
/** `node:http` or `node:https`, with requests that end after REPORT_MS. */
const limitedHttp = (protocol: string) => ({
  request: ((options: http.RequestOptions, callback?: (response: http.IncomingMessage) => void) => {
    const request = (protocol === "http:" ? http : https).request(options, callback), limit = setTimeout(() => request.destroy(new Error("The report took too long")), REPORT_MS);
    return request.once("close", () => clearTimeout(limit));
  }) as typeof http.request,
});
let sdk: typeof import("@sentry/node") | undefined;
let identity: string | undefined;
/** The Sentry settings a CLI starts with. Discovered from its server, they are the server's public configuration
 * (`TelemetryConfiguration`): no namespace or slug, and the server's public build label as its release, which
 * events carry as `server_release`. Given by the process's operator, through its environment (`SENTRY_DSN`) or as
 * `configuration`, they may also name the namespace and the environment's slug. */
export type CliTelemetryConfiguration = { dsn: string | null; environment: string; release?: string; namespace?: string; slug?: string };
export async function initializeCliTelemetry(component: string, version: string, origin?: string, configuration?: CliTelemetryConfiguration) {
  try {
    const config: CliTelemetryConfiguration | undefined = configuration ?? (origin ? await discoverTelemetry(origin) : process.env.SENTRY_DSN ? {
      dsn: process.env.SENTRY_DSN, environment: process.env.R5D_PRODUCT_ENVIRONMENT ?? "development",
      namespace: process.env.R5D_PRODUCT_NAMESPACE, slug: process.env.R5D_PRODUCT_ENVIRONMENT_SLUG,
      release: process.env.R5D_PRODUCT_SOURCE_REVISION,
    } : await discoverTelemetry(origin ?? process.env.OTTI_BASE_URL ?? "https://octomerge.dev"));
    // Discovered, passed in or taken from SENTRY_DSN: stage and review never start Sentry.
    if (!config?.dsn || !sentryReportingAllowed(config.environment)) return;
    const nextIdentity = JSON.stringify([component, version, config]);
    if (identity === nextIdentity) return;
    if (sdk) await sdk.close(1000);
    sdk = await import("@sentry/node");
    sdk.init({
      dsn: config.dsn, environment: config.environment, release: `${component}@${version}`,
      defaultIntegrations: false,
      integrations: [sdk.onUncaughtExceptionIntegration(), sdk.onUnhandledRejectionIntegration({ mode: "strict" })],
      // No ESM loader hooks: they serve auto-instrumentation, which none of these integrations uses, and on Node 26
      // their `module.register()` printed a DeprecationWarning (DEP0205) on every command.
      registerEsmLoaderHooks: false,
      sendDefaultPii: false, maxBreadcrumbs: 0, beforeSend: sanitizeTelemetryEvent,
      // No report about reports that didn't arrive: it would wait once more.
      transportOptions: { httpModule: limitedHttp(new URL(config.dsn).protocol) }, sendClientReports: false,
      initialScope: { tags: { component, environment_slug: config.slug, namespace: config.namespace, server_release: config.release } },
    });
    identity = nextIdentity;
  } catch { console.error(`[${component}] Sentry initialization failed; continuing without telemetry`); }
}
export function reportCliError(error: unknown, event: TelemetryEvent = "cli_error", diagnostic: CliDiagnostic & Partial<CliInvocationDiagnostic> = classifyCliError(error)) {
  try {
    return sdk?.captureException(error, {
      level: diagnostic.outcome === "unexpected" ? "error" : "info",
      tags: { event, ...diagnostic },
    });
  } catch { /* reporting cannot break recovery */ }
}
export async function flushCliTelemetry() {
  try { await sdk?.flush(1500); } catch {}
}
