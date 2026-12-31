/** Fixed text only: receipt reasons are untrusted and must never inject terminal
 * control sequences. Share the wording between the Shell tab and r5dctl. */
function terminalExitReason(reason: unknown): string | null {
  switch (reason) {
    case null:
    case undefined: return null;
    case "unattached": return "It was hung up after 10 minutes with no Shell tab or command line attached.";
    case "requested": return "It was stopped by request.";
    case "checkout_deleted": return "It was hung up because its branch was deleted.";
    case "checkout_moved": return "It was hung up because its checkout moved to another directory.";
    case "checkout_retired": return "It was hung up because this worker retired its copy of the checkout.";
    case "worker_stopped": return "It was stopped because its worker stopped.";
    case "runtime_limit": return "It reached its runtime limit.";
    case "output_limit": return "It reached its output limit (64 MiB).";
    case "authority_expired": return "The worker's authorization lease expired.";
    case "executor_shutdown": return "The worker's shell executor shut down.";
    case "pty_helper_lost": return "The worker lost the terminal helper process.";
    case "spawn_failed": return "The worker could not start the shell process.";
    case "disk_busy": return "The worker's disk was too busy to start the shell.";
    case "output_persistence_failed": return "The worker could not save shell output.";
    case "process_cleanup_uncertain": return "The worker could not confirm that all shell processes stopped.";
    case "admission_outcome_uncertain": return "The worker could not confirm whether the shell started.";
    case "executor_restarted_reconciliation_required": return "The shell executor restarted and could not confirm the shell's state.";
    case "run_unreadable": return "The worker can't open the files that say how the shell ended.";
    case "executor_restarted": return "The shell executor restarted; the shell's processes had ended or were stopped.";
    case "host_restarted": return "The worker's machine restarted.";
    case "released": return "It was released after its stop could not be confirmed: its worker no longer tracks it, so it may still be running.";
    default: return "The worker reported an unspecified reason.";
  }
}

const SIGNAL_NAMES: Record<number, string> = { 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 6: "SIGABRT", 9: "SIGKILL", 13: "SIGPIPE", 15: "SIGTERM" };
const SIGNAL_NUMBERS: Record<string, number> = Object.fromEntries(Object.entries(SIGNAL_NAMES).map(([number, name]) => [name, Number(number)]));

/** A signal as a worker reports it: a number, a numeric string (node-pty) or a
 * name. Null for no signal (absent, 0 or empty) and for anything unreadable. */
export function terminalSignal(signal: unknown): { number: number | null; name: string | null } | null {
  if (typeof signal === "number") return Number.isSafeInteger(signal) && signal > 0 ? { number: signal, name: SIGNAL_NAMES[signal] ?? null } : null;
  if (typeof signal !== "string" || !signal || signal === "0") return null;
  if (/^[1-9][0-9]{0,2}$/.test(signal)) return { number: Number(signal), name: SIGNAL_NAMES[Number(signal)] ?? null };
  return /^SIG[A-Z0-9]{1,20}$/.test(signal) ? { number: SIGNAL_NUMBERS[signal] ?? null, name: signal } : null;
}

/** The status a run ended with, the way `r5dctl shell` exits with it: the
 * command's own, or 128 + the signal that ended it. A command the worker
 * ended (a stop, a limit, a hangup) never reads as 0, whatever code the
 * terminal reported. `signalNumbers` resolves a signal the
 * worker reported only by name, such as Node's `os.constants.signals`. */
export function terminalExitStatus(
  event: { exitCode: number | null | undefined; signal?: unknown; reason?: unknown },
  signalNumbers: Readonly<Record<string, number>> = SIGNAL_NUMBERS,
): number {
  const signal = terminalSignal(event.signal);
  if (signal) {
    const number = signal.number ?? (signal.name ? signalNumbers[signal.name] : undefined);
    return typeof number === "number" && number > 0 && number < 128 ? 128 + number : 1;
  }
  const code = typeof event.exitCode === "number" && Number.isInteger(event.exitCode) && event.exitCode >= 0 && event.exitCode <= 255 ? event.exitCode : null;
  if (event.reason != null) return code || 1;
  return code ?? 1;
}

export function formatTerminalExit(exit: { exitCode: unknown; signal?: unknown; reason?: unknown }): string {
  const signal = terminalSignal(exit.signal);
  // node-pty reports a signalled shell with exit code 0; the signal is what ended it.
  const ending = signal
    ? `Shell ended by ${signal.name ?? "signal"}${signal.number === null ? "" : signal.name ? ` (signal ${signal.number})` : ` ${signal.number}`}.`
    : typeof exit.exitCode === "number" && Number.isSafeInteger(exit.exitCode) ? `Shell exited with code ${exit.exitCode}.` : "Shell exited.";
  const reason = terminalExitReason(exit.reason);
  return reason ? `${ending} ${reason}` : ending;
}

/** Platform text (a worker's refusal) made safe to write into a terminal:
 * C0 and C1 controls, which could start escape sequences, become spaces. */
export function terminalSafeText(text: string, limit = 1000): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/ {2,}/g, " ").trim().slice(0, limit);
}
