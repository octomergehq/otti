/** Telemetry identifiers are a vocabulary, not truncated user strings. Extend it
 * when adding a reporting site. Unknown values must never become grouping keys. */
export const TELEMETRY_COMPONENTS = ["frontend", "backend", "runtime", "web", "runner", "storage", "gateway", "r5dctl", "r5d-worker", "r5d-browser", "r5d-macos-vm", "r5dinfra"] as const;
export const TELEMETRY_EVENTS = [
  "personal_action_scheduler", "personal_action_failed", "personal_worker_update", "personal_worker_drain",
  "sdk_exception", "cli_error", "r5dctl_command_failed", "native_command_failed", "macos_vm_command_failed", "r5dinfra_failed",
  "worker_startup_failed", "browser_startup_failed", "manager_startup_failed", "worker_reconnect", "browser_tool_failed",
  "database_idle_client_error", "database_stall_sample_failed", "http_request_failed", "personal_observation_transport_failed", "lease_renewal_retry", "model_failure",
  "product_tool_failed", "run_blocked", "run_execution_interrupted", "runner_admission_delayed", "runner_stood_still", "shell_preparation_failed", "storage_lease_lost",
  "session_status_read_failed", "control_reconciliation_failed",
  "account_disabling_failed", "account_erasure_failed", "approval_settlement_failed", "confirmation_ways_unavailable", "contact_request_store_failed", "passkey_push_failed", "your_agents_sync_failed",
  "call_records_failed", "conversation_chapter_failed", "conversation_erasure_failed", "conversation_file_synchronized_read_failed", "conversation_files_record_failed", "conversation_search_index_failed",
  "conversation_usage_failed", "deleted_session_files_announcement_failed", "history_archive_failed", "history_restore_unavailable", "recorded_version_read_failed",
  "artifact_transfer_failed", "artifact_transfer_interrupted", "artifact_transfer_sweep", "file_cache_eviction_failed", "file_cache_fill_failed", "file_cache_request_failed", "older_file_copies_failed", "older_file_measure_failed",
  "message_model_change_failed", "model_stream_compaction_failed", "model_usage_backfill_failed", "model_usage_record_failed", "model_usage_rollup_backfill_failed", "session_model_read_failed",
  "mcp_auth_failed", "mcp_call_failed", "mcp_discovery_failed", "mcp_oauth_prune_failed", "mcp_result_mapping_failed",
  "command_environment_unavailable", "shell_exit_wake_registration_failed", "shell_first_output_failed", "shell_poll_failed", "worker_switch_recovery_failed",
  "database_pool_close_error", "instance_slot_superseded", "operation_waiters_delivery_failed", "personal_receipt_reconciliation_failed", "remediation_message_delivery_failed", "remediation_settlement_failed",
  "runner_admitted_work_delayed", "runner_adoption_delayed", "runtime_notifications_failed", "scheduled_session_dispatch_failed", "standstill_unreported",
  "work_queue_advance_failed", "work_queue_delivery_failed", "work_queue_dispatch_failed", "work_queue_start_failed", "work_queue_turn_failed",
] as const;
/** What a reporting site may call its event. A name that isn't in the list fails the typecheck: it would arrive as
 * `unknown_event`, where faults that have nothing in common share one group. */
export type TelemetryEvent = (typeof TELEMETRY_EVENTS)[number];
export const TELEMETRY_ERROR_TYPES = ["Error", "TypeError", "RangeError", "TimeoutError", "AbortError", "SyntaxError", "ReferenceError", "BrowserKeeperError", "PersonalRelayError", "ControlStoreError", "DatabaseError", "RecoveryPaused"] as const;
export const TELEMETRY_ERROR_CODES = [
  "invalid_arguments", "cancelled", "http_client_error", "http_server_error", "http_error", "unknown",
  "not_found", "conflict", "stale_fence", "admission_changed", "invalid_transition", "release_busy", "capacity", "invalid_input",
  "personal_operation_pending", "personal_operation_unknown", "personal_operation_rejected", "personal_resource_disconnected",
  "busy", "workbench_busy", "run_receipt_unknown", "personal_action_payload_mismatch", "worker_selection_required", "selected_worker_unavailable",
  "capacity_busy", "personal_worker_authority_rotating", "personal_worker_updating", "timeout",
  // Run control outcomes.
  "stdin_closed", "run_not_running", "outcome_unknown", "not_a_pty", "action_payload_mismatch", "run_not_found", "action_unknown", "workbench_blocked",
  "transport_outcome_unknown", "input_outcome_unknown", "manager_delivery_unknown", "reconciliation_unproven", "reconciliation_unavailable",
  "ENOENT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "EACCES", "EPERM",
] as const;
/** Faults of the browser tools that say their own reason, beside the categories an exception gets. Each is a kind of
 * error of its own. A failed action whose code isn't here got an ordinary answer, such as an element that is gone. */
export const TELEMETRY_BROWSER_FAULTS = [
  "browser_admission_timeout", "browser_read_timeout",
  "browser_upload_invalid", "browser_upload_missing", "browser_upload_id_expired", "browser_upload_id_reused", "browser_upload_already_attached",
  "browser_upload_chunk_conflict", "browser_upload_incomplete", "browser_upload_staging_changed", "browser_upload_write_failed", "browser_upload_target_replaced",
  "browser_session_start_failed", "browser_session_end_failed",
] as const;
export const TELEMETRY_CATEGORIES = [
  "validation", "cancellation", "api", "runtime", "runtime_exception", "execution_error", "operation_timeout", "database_timeout", "database_error", "network_error", "operation_aborted",
  "browser_timeout", "browser_stale_ref", "browser_navigation_interrupted", "browser_disconnected", "browser_element_detached", ...TELEMETRY_BROWSER_FAULTS,
  "recovery_pending", "recovery_unresolved", ...TELEMETRY_ERROR_CODES,
] as const;
export function telemetryToken(value: unknown, allowed: readonly string[], fallback: string): string {
  return typeof value === "string" && allowed.includes(value) ? value : fallback;
}
export function telemetrySqlState(value: unknown): string | undefined {
  // PostgreSQL SQLSTATE classes, not arbitrary five-letter tokens (e.g. EPIPE).
  return typeof value === "string" && /^(?:0[0-3]|08|09|0A|0B|0F|0L|0P|0Z|2[0-8]|2B|2D|2F|34|38|39|3B|3D|3F|40|42|44|53|54|55|57|58|F0|HV|P0|XX)[0-9A-Z]{3}$/.test(value) ? value : undefined;
}

/** Read messages only to classify; never return them or a hash of them. A timeout
 * is browser-specific only at a browser reporting boundary, not by default. */
export function telemetryErrorCategory(message: unknown, type: unknown, code?: unknown, domain: "operation" | "browser" = "operation"): string {
  const text = typeof message === "string" ? message : "";
  if (telemetrySqlState(code)) return code === "57014" || code === "55P03" ? "database_timeout" : "database_error";
  // pg/pg-pool connection acquisition errors have no SQLSTATE.
  if (/timeout exceeded when trying to connect|connection terminated due to connection timeout/i.test(text)) return "database_timeout";
  if (type === "TimeoutError" || /timeout|timed out/i.test(text) || code === "ETIMEDOUT" || code === "timeout") return domain === "browser" ? "browser_timeout" : "operation_timeout";
  if (type === "AbortError") return "operation_aborted";
  if (domain === "browser") {
    if (/(?:ref.*(?:not found|stale)|(?:not found|stale).*ref|No element matches)/i.test(text)) return "browser_stale_ref";
    if (/(?:Execution context was destroyed|Cannot find context|because of a navigation)/i.test(text)) return "browser_navigation_interrupted";
    if (/(?:Target.*closed|browser.*(?:closed|disconnected)|page.*closed)/i.test(text)) return "browser_disconnected";
    if (/(?:detached|not attached)/i.test(text)) return "browser_element_detached";
  }
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE/.test(text) || ["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE"].includes(String(code))) return "network_error";
  return "runtime_exception";
}

/** Stable across releases/line moves and incidental message values. No default
 * stack grouping, message hashes, release, instance, session or request IDs. */
export function telemetryFingerprint(tags: Record<string, string>, errorType: string): string[] {
  return ["r5d-v1", tags.component!, tags.event!, tags.error_category!, errorType,
    tags.error_code ?? "none", tags.outcome ?? "unexpected", tags.sql_state ?? "none",
    tags.model_failure_reason ?? "none", tags.sample_component ?? "none", tags.sample_failure_reason ?? "none",
    tags.route_category ?? "none", tags.cancellation_source ?? "none"];
}
