/** Bounded lifecycle evidence only. These dimensions are deliberately NOT part
 * of the r5d-v1 fingerprint: instrumentation must not split existing issues. */
export const HTTP_OPERATIONS = [
  "personal_observe", "personal_observe_cancelled", "personal_read_result", "personal_register", "personal_worker_poll", "personal_browser_poll",
  "personal_ack", "personal_admit", "personal_retire", "personal_storage", "personal_publication", "personal_forward", "personal_output",
  "personal_deleted_sessions",
  // The device sign-in and credential routes.
  "auth_device_start", "auth_device_poll", "auth_device_enroll", "auth_device_enrollments", "auth_device_enrollment_revoke",
  "auth_device_verify", "auth_device_approve", "auth_device_deny",
  "auth_device_pairing_create", "auth_device_pairing_state", "auth_device_pairing_approve", "auth_device_pairing_deny",
  "auth_devices_list", "auth_device_revoke", "auth_status", "auth_logout", "auth_api_keys", "auth_api_key_revoke", "auth_credential_narrow",
  "unknown",
] as const;
export const HTTP_PHASES = ["received", "body", "dispatch", "authentication", "validation", "resource_lookup", "session_authorization", "observation_wait", "response", "unknown"] as const;
export const OBSERVATION_CLASSES = ["read", "control", "stream", "mutation", "unknown"] as const;
// Offered means included in a worker poll, NOT worker admission or execution.
export const OBSERVATION_DELIVERIES = ["not_queued", "queued", "offered", "settled", "unknown"] as const;
export const HTTP_CANCELLATION_INITIATORS = ["caller_signal", "transport_deadline", "request_transport", "unknown", "none"] as const;

export const OBSERVATION_CANCELLATION_CAUSES = ["shell_initial_wait_expired", "shell_poll_wait_expired", "unknown"] as const;

export type HttpDiagnosticFields = {
  httpOperation?: typeof HTTP_OPERATIONS[number];
  httpPhase?: typeof HTTP_PHASES[number];
  observationClass?: typeof OBSERVATION_CLASSES[number];
  observationDelivery?: typeof OBSERVATION_DELIVERIES[number];
  cancellationInitiator?: typeof HTTP_CANCELLATION_INITIATORS[number];
  observationCancellationCause?: typeof OBSERVATION_CANCELLATION_CAUSES[number];
  httpRequestId?: string;
  observationId?: string;
  httpDurationMs?: number;
  observationBudgetMs?: number;
};

export const HTTP_DIAGNOSTIC_TAGS = {
  http_operation: HTTP_OPERATIONS,
  http_phase: HTTP_PHASES,
  observation_class: OBSERVATION_CLASSES,
  observation_delivery: OBSERVATION_DELIVERIES,
  cancellation_initiator: HTTP_CANCELLATION_INITIATORS,
  observation_cancellation_cause: OBSERVATION_CANCELLATION_CAUSES,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function observationCorrelationId(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value : undefined;
}

/** Also used for JSON logs; static typing is not a telemetry privacy boundary. */
export function httpDiagnosticMetadata(fields: HttpDiagnosticFields): HttpDiagnosticFields {
  const result: Record<string, string | number> = {};
  const enums = { httpOperation: HTTP_OPERATIONS, httpPhase: HTTP_PHASES, observationClass: OBSERVATION_CLASSES,
    observationDelivery: OBSERVATION_DELIVERIES, cancellationInitiator: HTTP_CANCELLATION_INITIATORS,
    observationCancellationCause: OBSERVATION_CANCELLATION_CAUSES };
  for (const [key, allowed] of Object.entries(enums)) {
    const value = fields[key as keyof HttpDiagnosticFields];
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) result[key] = value;
  }
  for (const key of ["httpRequestId", "observationId"] as const) {
    const value = observationCorrelationId(fields[key]);
    if (value) result[key] = value;
  }
  for (const key of ["httpDurationMs", "observationBudgetMs"] as const) {
    const value = fields[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 86_400_000) result[key] = Math.round(value);
  }
  return result as HttpDiagnosticFields;
}
