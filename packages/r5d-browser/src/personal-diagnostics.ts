export type PersonalBrowserDiagnostic = {
  phase: "accepted" | "received" | "request" | "response" | "failure" | "closed" | "action-error";
  method?: "connect" | "write" | "read" | "close";
  bytes?: number;
  status?: number;
  code?: string;
  action?: string;
  category?: "timeout" | "disconnected" | "invalid-input" | "other";
};
export type PersonalBrowserObserver = (event: PersonalBrowserDiagnostic) => void;

export function browserErrorCategory(error: unknown): PersonalBrowserDiagnostic["category"] {
  const message = error instanceof Error ? error.message : "";
  if (/timeout|timed out/i.test(message)) return "timeout";
  if (/closed|disconnect|ECONNRESET|ECONNREFUSED/i.test(message)) return "disconnected";
  if (/required|invalid|must be|must look|ref or x\/y/i.test(message)) return "invalid-input";
  return "other";
}

/** Opt-in diagnostics contain counts/categories only, never requests or error text. */
export function personalBrowserDiagnosticObserver(
  enabled: boolean,
  write: (line: string) => unknown = line => process.stderr.write(line),
): PersonalBrowserObserver {
  return event => {
    if (!enabled) return;
    const { phase, method, bytes, status, category } = event;
    const code = event.code && /^[a-z_]{1,100}$/.test(event.code) ? event.code : undefined;
    const action = event.action && /^[a-z_]{1,32}$/.test(event.action) ? event.action : undefined;
    try { write(`[otti-browser-diagnostic] ${JSON.stringify({ phase, method, bytes, status, code, action, category })}\n`); }
    catch { /* Diagnostics must never change admission or receipt handling. */ }
  };
}
