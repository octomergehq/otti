import { ClientConnectionError } from "@ricsam/r5d-api/client-connection";
import { PersonalForwardResponseError } from "./personal-port-forward";
import { BROWSER_LOG } from "./log-prefix";

/** How long the client waits between attempts while r5d cannot be
 * reached: soon after a short drop, then every 15 seconds until it answers. */
const RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 15_000] as const;
export const MAX_RECONNECT_DELAY_MS = RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1]!;
/** A request while r5d cannot be reached gives up sooner than one expected to
 * succeed, so a network that is back is noticed within about one delay. */
export const UNREACHABLE_REQUEST_TIMEOUT_MS = 10_000;
/** An outage is reported once it lasts this long; a server deployment's brief
 * gap is not. */
const OUTAGE_NOTICE_MS = 10_000;

export function reconnectDelayMs(failures: number): number {
  return RECONNECT_DELAYS_MS[Math.min(Math.max(failures - 1, 0), RECONNECT_DELAYS_MS.length - 1)]!;
}

/** r5d did not answer, or something else answered in its place: the network,
 * a gateway in front of it or the server itself is down. A later attempt can
 * succeed. */
export class RelayUnavailableError extends ClientConnectionError {
  constructor(
    message: string,
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const NETWORK_ERRORS: Record<string, string> = {
  ENOTFOUND: "its address could not be resolved",
  EAI_AGAIN: "its address could not be resolved",
  ECONNREFUSED: "the connection was refused",
  ConnectionRefused: "the connection was refused",
  ECONNRESET: "the connection was reset",
  ConnectionClosed: "the connection was closed",
  ETIMEDOUT: "the connection timed out",
  ENETUNREACH: "the network is unreachable",
  EHOSTUNREACH: "the host is unreachable",
  ENETDOWN: "the network is down",
};

function networkErrorCode(error: Error): string | undefined {
  for (const value of [error, error.cause]) {
    const code = value && typeof value === "object" ? (value as { code?: unknown }).code : undefined;
    if (typeof code === "string" && (code in NETWORK_ERRORS || /^(?:E[A-Z0-9_]+|UND_ERR_[A-Z_]+|FailedToOpenSocket)$/.test(code) || secureConnectionCode(code))) return code;
  }
  return undefined;
}

/** A failed TLS handshake: for example a captive portal answering in r5d's place. */
function secureConnectionCode(code: string): boolean {
  return /^(?:ERR_(?:TLS|SSL)_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_)|CERT/.test(code);
}

/** Why a request to r5d failed, when the reason is that r5d could not be
 * reached; undefined for a refusal or any other error. */
export function unreachableReason(error: unknown): string | undefined {
  if (error instanceof RelayUnavailableError) return error.reason;
  if (error instanceof PersonalForwardResponseError)
    return error.status >= 500 || error.status === 408 || error.status === 429 ? `it answered HTTP ${error.status}` : undefined;
  if (!(error instanceof Error)) return undefined;
  if (error.name === "TimeoutError") return "it did not answer in time";
  // A captive portal or proxy answering in r5d's place.
  if (error instanceof SyntaxError) return "something other than the server answered";
  const code = networkErrorCode(error);
  if (code) return NETWORK_ERRORS[code] ? `${NETWORK_ERRORS[code]} (${code})` : secureConnectionCode(code) ? `the secure connection failed (${code})` : code;
  if (error instanceof TypeError && /fetch failed|unable to connect|socket/i.test(error.message)) return error.message;
  return undefined;
}

function duration(milliseconds: number): string {
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  if (seconds < 120) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
}

/** Waits, ending early when any of the signals aborts. */
export function pause(milliseconds: number, ...signals: Array<AbortSignal | undefined>): Promise<void> {
  const active = signals.filter((signal): signal is AbortSignal => !!signal);
  if (active.some((signal) => signal.aborted)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      for (const signal of active) signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    for (const signal of active) signal.addEventListener("abort", done, { once: true });
  });
}

/** Whether this client reaches r5d. A connection lost for longer than
 * a deployment's gap is reported once, and so is its return; meanwhile the
 * client retries with growing delays, at most MAX_RECONNECT_DELAY_MS apart,
 * for as long as it runs. Chrome, its tabs and the action receipts are local
 * and stay as they are. */
export class RelayReachability {
  private since: number | undefined;
  private failures = 0;
  private announced = false;
  /** Ends the waits of attempts that failed, once another one got through. */
  private reconnected = new AbortController();

  constructor(
    private readonly origin: string,
    private readonly write: (stream: "stdout" | "stderr", line: string) => void = (stream, line) => process[stream].write(`${line}\n`),
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether the last attempt failed because r5d could not be reached. */
  get unreachable(): boolean {
    return this.since !== undefined;
  }

  /** Waits before the next attempt: longer the longer r5d has not answered,
   * and no longer than until another request (such as the heartbeat's)
   * reaches it, or the signal aborts. */
  waitBeforeRetry(signal?: AbortSignal): Promise<void> {
    return pause(reconnectDelayMs(this.failures), signal, this.reconnected.signal);
  }

  failed(reason: string): void {
    const now = this.now();
    this.since ??= now;
    this.failures++;
    if (this.announced || now - this.since < OUTAGE_NOTICE_MS) return;
    this.announced = true;
    this.write(
      "stderr",
      `${BROWSER_LOG} Lost the connection to ${this.origin}: ${reason}. Retrying until it answers, at most ${MAX_RECONNECT_DELAY_MS / 1000} seconds apart; Chrome and its tabs stay open.`,
    );
  }

  reached(): void {
    if (this.since === undefined) return;
    if (this.announced) this.write("stdout", `${BROWSER_LOG} Reconnected to ${this.origin} after ${duration(this.now() - this.since)}.`);
    this.since = undefined;
    this.failures = 0;
    this.announced = false;
    this.reconnected.abort();
    this.reconnected = new AbortController();
  }
}
