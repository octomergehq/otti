import type { ExecutorError, StreamFrame } from "../runtime/protocol";
import {
  completeUtf8Prefix,
  ServerToWorkerFrame,
  TERMINAL_EXIT_REASON_CAPABILITY,
  TERMINAL_NUL_INPUT_CAPABILITY,
  TERMINAL_STREAM_CAPABILITY,
  STREAM_HEARTBEAT_MS,
  type StreamWorkbench,
  type WorkerToServerFrame,
} from "./terminal-stream-protocol";
import { WORKER_LOG } from "../log-prefix";

/** The subset of a WebSocket this client drives; Bun's global client fits it
 * and tests substitute a scripted one. */
export type StreamSocket = {
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
};
/** What the channel drives: a worker's workspace runtime or a remote's. */
export type TerminalStreamRuntime = {
  subscribeTerminal(
    input: { sessionId: string; workbench?: StreamWorkbench; operationId: string; offset: number },
    handlers: { frame(frame: StreamFrame): void; close(error?: ExecutorError): void },
  ): Promise<{ offset: number; close(): void }>;
  terminalInput(input: { sessionId: string; operationId: string; data?: string; resize?: { cols: number; rows: number } }): Promise<unknown>;
};
export type TerminalStreamOptions = {
  /** ws(s) URL of this worker's stream endpoint, instance included; read at
   * every connect, so that it can name the boot id this process holds then. */
  url: string | (() => string);
  credential: string;
  version: string;
  runtime: TerminalStreamRuntime;
  connect?: (url: string, headers: Record<string, string>) => StreamSocket;
  log?: (line: string) => void;
  /** Reconnect delays; the last one repeats. */
  backoffMs?: number[];
  /** Bounds silence even when the remote server stops responding. */
  silenceMs?: number;
};
const DEFAULT_BACKOFF_MS = [1000, 2000, 5000, 10000, 20000];
const safeCode = (error: unknown) => {
  const value = (error as { code?: unknown } | null)?.code;
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : "terminal_stream_failed";
};

/** One long-lived socket per worker carries every attached shell. The socket
 * is the transport only: PTYs, their receipts and their bytes stay in the
 * executor, so a reconnect re-attaches at the browser's durable offset. */
export function startTerminalStream(options: TerminalStreamOptions) {
  // Bun's client takes request headers; the DOM signature the typings expose does not.
  const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => StreamSocket;
  const connect = options.connect ?? ((url: string, headers: Record<string, string>) => new Socket(url, { headers }));
  const log = options.log ?? ((line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`));
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  type Input = { data?: string; resize?: { cols: number; rows: number } };
  type Attached = { streamId: string; sessionId: string; operationId: string; close(): void; pending: Buffer; closed: boolean; queue: Input[]; draining: Promise<void> | null };
  let socket: StreamSocket | undefined;
  // What the server on each socket announced in its hello: an older server
  // announces nothing and refuses an exit `reason`.
  const serverCapabilities = new WeakMap<StreamSocket, readonly string[]>();
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const streams = new Map<string, Promise<Attached | null>>();
  const send = (ws: StreamSocket, frame: WorkerToServerFrame) => {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      /* A closing socket drops the frame; the browser re-reads from its offset. */
    }
  };
  async function attach(ws: StreamSocket, frame: Extract<ServerToWorkerFrame, { type: "attach" }>): Promise<Attached | null> {
    const stream: Attached = { streamId: frame.streamId, sessionId: frame.sessionId, operationId: frame.operationId, close: () => {}, pending: Buffer.alloc(0), closed: false, queue: [], draining: null };
    try {
      const subscription = await options.runtime.subscribeTerminal(
        { sessionId: frame.sessionId, workbench: frame.workbench, operationId: frame.operationId, offset: frame.offset },
        {
          frame: (event) => {
            if (stream.closed) return;
            if (event.event === "output") {
              // Offsets are reported at character boundaries: a split multi-byte
              // sequence waits for its continuation bytes.
              const bytes = Buffer.concat([stream.pending, Buffer.from(event.base64, "base64")]);
              const count = completeUtf8Prefix(bytes);
              stream.pending = bytes.subarray(count);
              if (count) send(ws, { type: "output", streamId: frame.streamId, offset: event.offset - stream.pending.length, base64: bytes.subarray(0, count).toString("base64") });
              return;
            }
            if (stream.pending.length) {
              send(ws, { type: "output", streamId: frame.streamId, offset: event.receipt.stdoutBytes, base64: stream.pending.toString("base64") });
              stream.pending = Buffer.alloc(0);
            }
            send(ws, {
              type: "exit", streamId: frame.streamId, exitCode: event.receipt.exitCode, signal: event.receipt.signal,
              ...(serverCapabilities.get(ws)?.includes(TERMINAL_EXIT_REASON_CAPABILITY) ? { reason: event.receipt.reason } : {}),
            });
          },
          close: (error?: ExecutorError) => {
            if (stream.closed) return;
            stream.closed = true;
            streams.delete(frame.streamId);
            send(ws, { type: "detached", streamId: frame.streamId, ...(error ? { code: error.code } : {}) });
          },
        },
      );
      stream.close = () => {
        if (stream.closed) return;
        stream.closed = true;
        streams.delete(frame.streamId);
        subscription.close();
      };
      if (stream.closed) {
        subscription.close();
        return null;
      }
      send(ws, { type: "attached", streamId: frame.streamId, offset: subscription.offset });
      return stream;
    } catch (error) {
      streams.delete(frame.streamId);
      send(ws, { type: "error", streamId: frame.streamId, code: safeCode(error) });
      return null;
    }
  }
  async function handle(ws: StreamSocket, text: string) {
    const parsed = ServerToWorkerFrame.safeParse(JSON.parse(text));
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.type === "ping") return send(ws, { type: "pong" });
    if (frame.type === "hello") {
      serverCapabilities.set(ws, [...frame.capabilities]);
      return;
    }
    if (frame.type === "attach") {
      if (streams.has(frame.streamId)) return;
      streams.set(frame.streamId, attach(ws, frame));
      return;
    }
    const pending = streams.get(frame.streamId);
    if (frame.type === "detach") {
      if (!pending) return;
      const stream = await pending;
      stream?.close();
      send(ws, { type: "detached", streamId: frame.streamId });
      return;
    }
    if (!pending) return send(ws, { type: "error", streamId: frame.streamId, code: "stream_not_attached" });
    const stream = await pending;
    if (!stream || stream.closed) return send(ws, { type: "error", streamId: frame.streamId, code: "stream_not_attached" });
    // Keystrokes reach the PTY in the order typed: frames are queued as they
    // arrive and one executor write per stream is in flight at a time.
    stream.queue.push({ ...(frame.data !== undefined ? { data: frame.data } : {}), ...(frame.resize ? { resize: frame.resize } : {}) });
    if (!stream.draining) stream.draining = drain(ws, stream);
  }
  /** Writes a stream's queued input in order. Whatever arrives while a write
   * is in flight is coalesced into the next one: the bytes typed before a
   * resize go first, the resize rides along, and a burst typed while the
   * worker is busy costs one round trip instead of one per key. Each frame
   * used to be written concurrently, so a burst could reach the shell
   * reordered. A frame with NUL (Ctrl-Space, Ctrl-@) is written on its own:
   * under a keeper that predates NUL input the whole write is
   * refused, and the keys typed around it must still arrive. */
  async function drain(ws: StreamSocket, stream: Attached) {
    const nul = (text: string) => text.includes("\0");
    while (stream.queue.length && !stream.closed) {
      let data = "";
      while (stream.queue.length && stream.queue[0]!.data !== undefined) {
        if (data !== "" && (nul(data) || nul(stream.queue[0]!.data!))) break;
        data += stream.queue.shift()!.data!;
      }
      const resize = !nul(data) && stream.queue[0]?.resize ? stream.queue.shift()!.resize : undefined;
      if (data === "" && !resize) continue;
      try {
        await options.runtime.terminalInput({
          sessionId: stream.sessionId,
          operationId: stream.operationId,
          ...(data !== "" ? { data } : {}),
          ...(resize ? { resize } : {}),
        });
      } catch (error) {
        send(ws, { type: "error", streamId: stream.streamId, code: safeCode(error) });
      }
    }
    stream.draining = null;
  }
  function disconnect(ws: StreamSocket, reason: string) {
    if (socket !== ws) return;
    socket = undefined;
    clearTimeout(watchdog);
    for (const pending of streams.values()) void pending.then((stream) => stream?.close());
    streams.clear();
    // Detach before closing: a synchronous or delayed close event is harmless.
    try { if (ws.terminate) ws.terminate(); else ws.close(1000, reason); } catch { /* already closed */ }
    log(`terminal stream reconnect: ${reason}`);
    schedule();
  }
  function armWatchdog(ws: StreamSocket) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => disconnect(ws, "heartbeat_timeout"), options.silenceMs ?? STREAM_HEARTBEAT_MS * 3);
    watchdog.unref?.();
  }
  function open() {
    if (stopped) return;
    let ws: StreamSocket;
    try {
      ws = connect(typeof options.url === "function" ? options.url() : options.url, { authorization: `Bearer ${options.credential}` });
    } catch (error) {
      log(`terminal stream unavailable: ${safeCode(error)}`);
      schedule();
      return;
    }
    socket = ws;
    armWatchdog(ws);
    ws.onopen = () => {
      if (socket !== ws) return;
      log("terminal stream connected");
      attempt = 0;
      send(ws, { type: "hello", version: options.version, capabilities: [TERMINAL_STREAM_CAPABILITY, TERMINAL_NUL_INPUT_CAPABILITY] });
    };
    ws.onmessage = (event) => {
      if (socket !== ws) return;
      armWatchdog(ws);
      void handle(ws, String(event.data)).catch((error) => log(`terminal stream frame failed: ${safeCode(error)}`));
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (socket !== ws) return;
      disconnect(ws, "server_closed");
    };
  }
  function schedule() {
    if (stopped) return;
    const delay = backoff[Math.min(attempt, backoff.length - 1)]!;
    attempt++;
    timer = setTimeout(open, delay);
    timer.unref?.();
  }
  open();
  return {
    async close() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(watchdog);
      const current = socket;
      socket = undefined;
      for (const pending of streams.values()) void pending.then((stream) => stream?.close());
      streams.clear();
      try {
        current?.close(1000, "worker stopping");
      } catch {
        /* already closed */
      }
    },
  };
}
