import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import type { z } from "zod";
import { privateAccessProblem } from "@ricsam/r5d-api/private-access";
import type { OperationEnvelope, OwnershipFence } from "@ricsam/r5d-api/runtime-protocol";
import {
  AdapterConfig,
  answeredByDisk,
  DISCARD_UNSUPPORTED_MESSAGE,
  DISK_ANSWER_MS,
  EXECUTOR_DISCARD_CAPABILITY,
  EXECUTOR_NUL_INPUT_CAPABILITY,
  EXECUTOR_OUTPUT_ORDER_CAPABILITY,
  EXECUTOR_RELEASE_CAPABILITY,
  EXECUTOR_START_CREDENTIALS_CAPABILITY,
  EXECUTOR_TERMINAL_CAPABILITY,
  ExecutorError,
  hasNul,
  isStartNonAdmissionCode,
  MAX_FRAME_BYTES,
  NUL_INPUT_UNSUPPORTED_MESSAGE,
  RELEASE_UNSUPPORTED_MESSAGE,
  type ActionReceipt,
  type AdapterGrant,
  type AdapterRegistration,
  type DiscardResult,
  type ExecutorCommand,
  type ExecutorCredential,
  type InputResult,
  type Lane,
  type PollResult,
  type ReleaseResult,
  type RunIdentity,
  type RunReceipt,
  type StopReason,
  type StreamFrame,
  type SubscribeResult,
} from "./protocol";

export type ExecutorSubscription = SubscribeResult & { close(): void };
export type ExecutorStreamHandlers = {
  frame(frame: StreamFrame): void;
  /** Called once, after the last frame, with the transport's failure if any. */
  close(error?: ExecutorError): void;
};
/** A transport failure never proves that a request was not delivered. The
 * socket error stays attached as `cause`: a refused or missing socket is how a
 * caller tells that no executor listens at all. */
const transportFailure = (cause?: unknown): ExecutorError => {
  const error = new ExecutorError("transport_outcome_unknown");
  if (cause !== undefined) error.cause = cause;
  return error;
};
/** Input with NUL for an older keeper, one without NUL input: refused here,
 * before anything is sent. That keeper would refuse the whole request while
 * parsing it; a refusal of our own says so for certain. */
const nulInputUnsupported = () => Promise.reject(new ExecutorError("nul_input_unsupported", NUL_INPUT_UNSUPPORTED_MESSAGE));

/** Stateless one-request connections: disconnect/timeout never implies the operation did not happen. */
export class HostExecutorClient {
  readonly config: ReturnType<typeof AdapterConfig.parse>;
  /** `capabilities` reports what the executor on the socket advertises (its
   * `status` hello), for fields an older executor would refuse; without it
   * none of them is sent. */
  constructor(config: AdapterConfig, private readonly capabilities: () => readonly string[] = () => []) {
    this.config = AdapterConfig.parse(config);
  }
  private supports(capability: string) {
    return this.capabilities().includes(capability);
  }
  /** Windows: the socket's directory was found private (once per client). */
  private socketDirectoryChecked = false;
  /** That the socket is this user's alone before anything is sent to it. On
   * POSIX, every request checks the socket itself: a socket of this user
   * with mode 0600. On Windows a socket file can't be `lstat`ed (EACCES: it
   * is a reparse point), and its private directory's access list is the
   * socket's (nobody else can create or reach a socket in it), so the
   * directory is checked, once. */
  private checkSocket() {
    if (process.platform === "win32") {
      if (this.socketDirectoryChecked) return;
      const directory = dirname(this.config.socketPath), stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || privateAccessProblem(directory, stat, "directory")) throw new ExecutorError("insecure_socket");
      this.socketDirectoryChecked = true;
      return;
    }
    const stat = lstatSync(this.config.socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new ExecutorError("insecure_socket");
  }
  private frame(command: ExecutorCommand): string {
    this.checkSocket();
    const request =
      JSON.stringify({
        protocol: 1,
        requestId: randomUUID(),
        auth: { principalId: this.config.principalId, token: this.config.token },
        hello: this.config.hello,
        command,
      }) + "\n";
    if (Buffer.byteLength(request) > MAX_FRAME_BYTES) throw new ExecutorError("request_too_large");
    return request;
  }
  /** Keeps its socket open: the admission reply resolves the promise, then every
   * newline-delimited frame reaches `handlers.frame` until either side closes. */
  subscribe(run: RunIdentity, offset: number, handlers: ExecutorStreamHandlers): Promise<ExecutorSubscription> {
    let request: string;
    try {
      request = this.frame({ method: "subscribe", run, offset });
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<ExecutorSubscription>((resolve, reject) => {
      const socket = createConnection(this.config.socketPath);
      let buffer = Buffer.alloc(0);
      let admitted = false;
      let closed = false;
      const finish = (error?: ExecutorError) => {
        if (closed) return;
        closed = true;
        socket.destroy();
        if (!admitted) reject(error ?? new ExecutorError("transport_outcome_unknown"));
        else handlers.close(error);
      };
      socket.setTimeout(this.config.timeoutMs, () => {
        if (!admitted) finish(new ExecutorError("transport_outcome_unknown"));
      });
      socket.once("connect", () => socket.write(request));
      socket.on("error", (error) => finish(transportFailure(error)));
      socket.once("close", () => finish(admitted ? undefined : new ExecutorError("transport_outcome_unknown")));
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_FRAME_BYTES) return finish(new ExecutorError("invalid_response"));
        for (;;) {
          const newline = buffer.indexOf(10);
          if (newline < 0) return;
          const line = buffer.subarray(0, newline).toString("utf8");
          buffer = buffer.subarray(newline + 1);
          let parsed: { ok?: boolean; result?: SubscribeResult; error?: { code?: string }; event?: string };
          try {
            parsed = JSON.parse(line);
          } catch {
            return finish(new ExecutorError("invalid_response"));
          }
          if (!admitted) {
            if (parsed.ok !== true || !parsed.result) return finish(new ExecutorError(parsed.error?.code ?? "invalid_response"));
            admitted = true;
            socket.setTimeout(0);
            resolve({ ...parsed.result, close: () => finish() });
            continue;
          }
          if (parsed.event !== "output" && parsed.event !== "exit") return finish(new ExecutorError("invalid_response"));
          handlers.frame(parsed as StreamFrame);
        }
      });
    });
  }
  request<T = unknown>(command: ExecutorCommand): Promise<T> {
    // A missing or unsafe socket is a rejection like any other transport failure.
    let request: string;
    try {
      request = this.frame(command);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<T>((resolve, reject) => {
      const socket = createConnection(this.config.socketPath);
      let buffer = Buffer.alloc(0);
      let settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (error) reject(error);
        else resolve(value!);
      };
      socket.setTimeout(answeredByDisk(command.method) ? Math.max(this.config.timeoutMs, DISK_ANSWER_MS) : this.config.timeoutMs, () => finish(new ExecutorError("transport_outcome_unknown")));
      socket.once("connect", () => socket.write(request));
      socket.on("error", (error) => finish(transportFailure(error)));
      socket.once("close", () => finish(new ExecutorError("transport_outcome_unknown")));
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_FRAME_BYTES) {
          finish(new ExecutorError("invalid_response"));
          return;
        }
        if (!buffer.includes(10)) return;
        try {
          const response = JSON.parse(buffer.toString("utf8")) as {
            ok: boolean;
            result?: T;
            /** `detail`: SQLite's reason, with `store_failed`. */
            error?: { code: string; detail?: string; rejectedBeforeAdmission?: boolean };
          };
          if (response.ok === true) finish(undefined, response.result);
          else
            finish(
              new ExecutorError(
                response.error?.code ?? "invalid_response",
                response.error?.detail,
                response.ok === false &&
                  command.method === "start" &&
                  isStartNonAdmissionCode(response.error?.code) &&
                  response.error?.rejectedBeforeAdmission === true,
              ),
            );
        } catch {
          finish(new ExecutorError("invalid_response"));
        }
      });
    });
  }
  status() {
    return this.request({ method: "status" });
  }
  registerAdapter(grant: AdapterGrant) {
    return this.request<AdapterRegistration>({ method: "adapter.register", grant });
  }
  retireAdapter(principalId: string) {
    return this.request<AdapterRegistration>({ method: "adapter.retire", principalId });
  }
  setAuthority(fence: OwnershipFence, validUntil: number) {
    return this.request({ method: "authority", fence, validUntil });
  }
  /** Whether the executor takes a start's credentials with it
   * (`host-start-credentials-v1`). One that names no capability at all is a
   * keeper that died and is being replaced: by one of this release, which
   * does. */
  get takesStartCredentials(): boolean {
    return !this.capabilities().length || this.supports(EXECUTOR_START_CREDENTIALS_CAPABILITY);
  }
  /** `credentials`: the snapshots the operation references, only for an
   * executor that takes them (`takesStartCredentials`). */
  start(operation: OperationEnvelope, credentials: ExecutorCredential[] = []) {
    return this.request<RunReceipt>({ method: "start", operation, ...(credentials.length ? { credentials } : {}) });
  }
  /** `attach`: a terminal client reads its screen, which keeps the terminal
   * attached. Inventories and agent reads leave it out. `ordered`:
   * both streams in the order they were written, within `maxBytes` together,
   * and `tail` with it: the last `maxBytes` of that instead of the offsets
   * (`host-output-order-v1`). An executor without that answers as without
   * them, so a result without `order` is read stream by stream. */
  poll(run: RunIdentity, stdoutOffset = 0, stderrOffset = 0, maxBytes = 32768, options: { attach?: boolean; ordered?: boolean; tail?: boolean } = {}) {
    const ordered = options.ordered === true && this.supports(EXECUTOR_OUTPUT_ORDER_CAPABILITY);
    return this.request<PollResult>({
      method: "poll", run, stdoutOffset, stderrOffset, maxBytes,
      ...(options.attach && this.supports(EXECUTOR_TERMINAL_CAPABILITY) ? { attach: true as const } : {}),
      ...(ordered ? { ordered: true as const, ...(options.tail ? { tail: true as const } : {}) } : {}),
    });
  }
  write(run: RunIdentity, actionId: string, data: string, eof = false) {
    if (hasNul(data) && !this.supports(EXECUTOR_NUL_INPUT_CAPABILITY)) return nulInputUnsupported();
    return this.request<ActionReceipt>({ method: "write", run, actionId, data, eof });
  }
  resize(run: RunIdentity, actionId: string, cols: number, rows: number) {
    return this.request<ActionReceipt>({ method: "resize", run, actionId, cols, rows });
  }
  /** `reason` records why the worker stops the run; an executor that predates
   * stop reasons records `requested`. */
  cancel(run: RunIdentity, actionId: string, reason?: StopReason) {
    return this.request<ActionReceipt>({
      method: "cancel", run, actionId,
      ...(reason && reason !== "requested" && this.supports(EXECUTOR_TERMINAL_CAPABILITY) ? { reason } : {}),
    });
  }
  /** Releases a run whose processes could not be confirmed stopped.
   * Only an executor that advertises `host-release-v1` knows the command; for
   * an older one it is refused here (`release_unsupported`), before anything
   * is sent. */
  release(run: RunIdentity) {
    if (!this.supports(EXECUTOR_RELEASE_CAPABILITY)) return Promise.reject(new ExecutorError("release_unsupported", RELEASE_UNSUPPORTED_MESSAGE));
    return this.request<ReleaseResult>({ method: "release", run });
  }
  /** Deletes settled runs' output (at most `DISCARD_MAX_RUNS`), and with
   * `forget` their receipts, once the worker's server keeps it. Only an
   * executor that advertises `host-output-discard-v1` knows the command; for
   * an older one it is refused here (`discard_unsupported`), before anything
   * is sent. */
  discard(runs: RunIdentity[], forget: boolean) {
    if (!this.supports(EXECUTOR_DISCARD_CAPABILITY)) return Promise.reject(new ExecutorError("discard_unsupported", DISCARD_UNSUPPORTED_MESSAGE));
    return this.request<DiscardResult>({ method: "discard", runs, forget });
  }
  /** Live PTY input without a durable action: nothing to replay, nothing to poison. */
  input(run: RunIdentity, data?: string, resize?: { cols: number; rows: number }) {
    if (hasNul(data) && !this.supports(EXECUTOR_NUL_INPUT_CAPABILITY)) return nulInputUnsupported();
    return this.request<InputResult>({ method: "input", run, ...(data !== undefined ? { data } : {}), ...(resize ? { resize } : {}) });
  }
  /** Controller only: asks a personal keeper process to finish its runs and
   * exit. The reply precedes the stop; executors without such an owner
   * refuse with `unsupported_operation`. */
  shutdown() {
    return this.request<{ shuttingDown: true }>({ method: "shutdown" });
  }
  /** Controller only: the slots of the named lanes from now on. Only an
   * executor that advertises `host-capacity-v1` knows the command; an older
   * one refuses it as an invalid request and keeps its slots. */
  setCapacity(capacity: Partial<Record<z.infer<typeof Lane>, number>>) {
    return this.request<{ capacity: Record<z.infer<typeof Lane>, number> }>({ method: "capacity", capacity });
  }
}
