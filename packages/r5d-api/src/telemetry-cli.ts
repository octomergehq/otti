/** Additional evidence only: never included in the stable fingerprint. */
export const CLI_COMMAND_CATEGORIES = ["account", "projects", "sessions", "workspace", "auth", "transfer", "ps", "get", "set", "describe", "create", "update", "rename", "remote", "delete", "conversation", "shell", "checkout", "session", "schedule", "queue", "folder", "sidebar", "share", "teams", "archive", "unarchive", "files", "search", "answer_questions", "answer_env_request", "dismiss_request", "git_identity", "instructions", "icon", "unknown"] as const;
export const CLI_FAILURE_PHASES = ["global_parsing", "configuration", "command_parsing", "execution", "follow"] as const;
export const CLI_DIAGNOSTIC_TAGS = {
  command_category: CLI_COMMAND_CATEGORIES,
  failure_phase: CLI_FAILURE_PHASES,
};
export type CliInvocationDiagnostic = {
  command_category: typeof CLI_COMMAND_CATEGORIES[number];
  failure_phase: typeof CLI_FAILURE_PHASES[number];
};

/** Bounded CLI diagnostics. Never derive these tags from messages, argv or response bodies. */
export type CliDiagnostic = {
  /** Status carried by the typed API error; may be synthesized locally, not proof of a server response. */
  http_status?: string;
  error_category: "validation" | "cancellation" | "api" | "runtime";
  error_code: "invalid_arguments" | "cancelled" | "http_client_error" | "http_server_error" | "http_error" | "unknown";
  outcome: "expected_validation" | "intentional_cancellation" | "unexpected";
  cancellation_source: "user" | "request_signal" | "unknown" | "none";
};

export class CliValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliValidationError";
  }
}

export class CliCancellationError extends Error {
  constructor(message: string, readonly source: "user" | "request_signal") {
    super(message);
    this.name = "CliCancellationError";
  }
}

export function classifyCliError(error: unknown): CliDiagnostic {
  if (error instanceof CliValidationError) return {
    error_category: "validation", error_code: "invalid_arguments", outcome: "expected_validation", cancellation_source: "none",
  };
  if (error instanceof CliCancellationError) return {
    error_category: "cancellation", error_code: "cancelled", outcome: "intentional_cancellation", cancellation_source: error.source,
  };
  return {
    error_category: "runtime", error_code: "unknown", outcome: "unexpected",
    cancellation_source: error instanceof Error && error.name === "AbortError" ? "unknown" : "none",
  };
}

/** HTTP failures remain unexpected, including 4xx: status alone proves no user mistake. */
export function classifyCliHttpError(status: number): CliDiagnostic {
  return {
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { http_status: String(status) } : {}),
    error_category: "api",
    error_code: status >= 500 && status < 600 ? "http_server_error" : status >= 400 && status < 500 ? "http_client_error" : "http_error",
    outcome: "unexpected", cancellation_source: "none",
  };
}
