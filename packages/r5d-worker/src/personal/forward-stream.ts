import {
  FORWARD_FRAME_DATA,
  FORWARD_FRAME_WRITE,
  FORWARD_HEARTBEAT_MS,
  HubToWorkerForwardFrame,
  TCP_FORWARD_STREAM_CAPABILITY,
  decodeForwardBytes,
  encodeForwardBytes,
  type ForwardCommand,
  type WorkerToHubForwardFrame,
} from "@ricsam/r5d-api/forward-stream-protocol";
import { PersonalTcpError, type PersonalTcpManager, type PersonalTcpSink } from "./tcp";
import { WORKER_LOG } from "../log-prefix";

/** The subset of a WebSocket this client drives; Bun's global client fits it
 * and a harness substitutes its own. */
export type ForwardStreamSocket = {
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  binaryType?: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
};
export type ForwardStreamOptions = {
  /** ws(s) URL of this worker's forward socket, instance included; read at
   * every connect, so that it names the boot id this process holds then. */
  url: string | (() => string);
  credential: string;
  version: string;
  tcp: Pick<PersonalTcpManager, "dispatch" | "subscribe" | "ack" | "detach" | "detachSink" | "write">;
  connect?: (url: string, headers: Record<string, string>) => ForwardStreamSocket;
  log?: (line: string) => void;
  /** Reconnect delays; the last one repeats. */
  backoffMs?: number[];
  /** Bounds silence even when the server stops responding. */
  silenceMs?: number;
};
const DEFAULT_BACKOFF_MS = [1000, 2000, 5000, 10000, 20000];
const safeCode = (error: unknown) => {
  const value = (error as { code?: unknown } | null)?.code;
  return typeof value === "string" && /^[a-zA-Z0-9_]{1,100}$/.test(value) ? value : "tcp_forward_failed";
};

/** The worker's end of the live channel of browser port forwards: one
 * socket to the web
 * runtime's forward hub, which carries every forwarded connection the hub
 * opens here. Frames run against the loopback connections at once, off the
 * relay poll. The socket is a transport only: a connection outlives it, and its
 * browser carries on over HTTP or over the next socket from its cursors. */
export function startForwardStream(options: ForwardStreamOptions) {
  // Bun's client takes request headers; the DOM signature the typings expose does not.
  const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => ForwardStreamSocket;
  const connect = options.connect ?? ((url: string, headers: Record<string, string>) => new Socket(url, { headers }));
  const log = options.log ?? ((line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`));
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const tcp = options.tcp;
  /** One socket: the connections opened over it, with their sessions, and where it pushes their bytes. */
  type Link = { ws: ForwardStreamSocket; routes: Map<string, string>; sink: PersonalTcpSink };
  let link: Link | undefined;
  /** Whether the current socket opened. */
  let up = false;
  let stopped = false;
  let attempt = 0;
  let announced = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const send = (current: Link, frame: WorkerToHubForwardFrame) => {
    try {
      current.ws.send(JSON.stringify(frame));
    } catch {
      /* A closing socket; its connections carry on from their cursors. */
    }
  };
  const refuse = (current: Link, streamId: string, command: ForwardCommand, error: unknown) => {
    const detail = error instanceof PersonalTcpError ? error.detail : undefined;
    send(current, { type: "error", streamId, command, code: safeCode(error), ...(detail ? { detail: detail.slice(0, 1000) } : {}) });
  };
  const session = (current: Link, streamId: string, command: ForwardCommand) => {
    const value = current.routes.get(streamId);
    if (!value) send(current, { type: "error", streamId, command, code: "stream_not_open" });
    return value;
  };
  function handleText(current: Link, text: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const result = HubToWorkerForwardFrame.safeParse(parsed);
    // A frame of a newer hub: nothing of it is understood here, and no connection is harmed.
    if (!result.success) return;
    const frame = result.data;
    switch (frame.type) {
      case "ping":
        return send(current, { type: "pong" });
      case "pong":
      case "hello":
        return;
      case "open": {
        current.routes.set(frame.streamId, frame.sessionId);
        void tcp.dispatch(frame.sessionId, { method: "connect", streamId: frame.streamId, port: frame.port, createdAt: frame.createdAt }).then(
          () => send(current, { type: "opened", streamId: frame.streamId }),
          (error: unknown) => {
            if (current.routes.get(frame.streamId) === frame.sessionId) current.routes.delete(frame.streamId);
            refuse(current, frame.streamId, "open", error);
          },
        );
        return;
      }
      case "subscribe": {
        const sessionId = session(current, frame.streamId, "subscribe");
        if (!sessionId) return;
        try {
          tcp.subscribe(sessionId, frame.streamId, frame.after, frame.window, current.sink);
        } catch (error) {
          refuse(current, frame.streamId, "subscribe", error);
        }
        return;
      }
      case "ack": {
        const sessionId = session(current, frame.streamId, "ack");
        if (!sessionId) return;
        try {
          tcp.ack(sessionId, frame.streamId, frame.offset);
        } catch (error) {
          refuse(current, frame.streamId, "ack", error);
        }
        return;
      }
      case "detach":
        tcp.detach(frame.streamId, current.sink);
        current.routes.delete(frame.streamId);
        return;
      case "close": {
        const sessionId = session(current, frame.streamId, "close");
        if (!sessionId) return;
        tcp.detach(frame.streamId, current.sink);
        current.routes.delete(frame.streamId);
        void tcp.dispatch(sessionId, { method: "close", streamId: frame.streamId }).then(
          () => send(current, { type: "closed", streamId: frame.streamId }),
          (error: unknown) => {
            // A connection this worker no longer has is closed already.
            if (error instanceof PersonalTcpError && error.code === "tcp_stream_not_found") send(current, { type: "closed", streamId: frame.streamId });
            else refuse(current, frame.streamId, "close", error);
          },
        );
        return;
      }
    }
  }
  function handleBytes(current: Link, bytes: Uint8Array) {
    const frame = decodeForwardBytes(bytes);
    if (!frame || frame.kind !== FORWARD_FRAME_WRITE) return;
    const { streamId, offset, end } = frame.header;
    const sessionId = session(current, streamId, "write");
    if (!sessionId) return;
    // Written in arrival order: the connection queues each write before this returns.
    void tcp.write(sessionId, streamId, offset, frame.payload, end === true).then(
      (nextOffset) => send(current, { type: "written", streamId, nextOffset }),
      (error: unknown) => refuse(current, streamId, "write", error),
    );
  }
  function disconnect(current: Link, reason: string) {
    if (link !== current) return;
    link = undefined;
    up = false;
    clearTimeout(watchdog);
    // The connections stay; nothing is pushed to this socket any more.
    tcp.detachSink(current.sink);
    current.routes.clear();
    try {
      if (current.ws.terminate) current.ws.terminate();
      else current.ws.close(1000, reason);
    } catch {
      /* already closed */
    }
    log(`forward stream reconnect: ${reason}`);
    schedule();
  }
  function armWatchdog(current: Link) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => disconnect(current, "heartbeat_timeout"), options.silenceMs ?? FORWARD_HEARTBEAT_MS * 3);
    watchdog.unref?.();
  }
  function open() {
    if (stopped) return;
    let ws: ForwardStreamSocket;
    try {
      ws = connect(typeof options.url === "function" ? options.url() : options.url, { authorization: `Bearer ${options.credential}` });
    } catch (error) {
      log(`forward stream unavailable: ${safeCode(error)}`);
      schedule();
      return;
    }
    try {
      ws.binaryType = "arraybuffer";
    } catch {
      /* Only text arrives this way. */
    }
    const current: Link = {
      ws,
      routes: new Map(),
      sink: {
        // Throws on a closed socket: the connection then stops pushing to it.
        data: (streamId, offset, bytes) => ws.send(encodeForwardBytes(FORWARD_FRAME_DATA, { streamId, offset }, bytes)),
        eof: (streamId, offset) => send(current, { type: "eof", streamId, offset }),
        reset: (streamId, code, detail) => send(current, { type: "reset", streamId, code, ...(detail ? { detail: detail.slice(0, 1000) } : {}) }),
      },
    };
    link = current;
    armWatchdog(current);
    ws.onopen = () => {
      if (link !== current) return;
      attempt = 0;
      up = true;
      if (!announced) log("forward stream connected");
      announced = true;
      send(current, { type: "hello", version: options.version, capabilities: [TCP_FORWARD_STREAM_CAPABILITY] });
    };
    ws.onmessage = (event) => {
      if (link !== current) return;
      armWatchdog(current);
      const data = event.data;
      try {
        if (typeof data === "string") handleText(current, data);
        else if (data instanceof ArrayBuffer) handleBytes(current, new Uint8Array(data));
        else if (ArrayBuffer.isView(data)) handleBytes(current, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      } catch (error) {
        log(`forward stream frame failed: ${safeCode(error)}`);
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (link !== current) return;
      disconnect(current, "server_closed");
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
    /** Whether a socket is connected now (for diagnostics). */
    get connected() {
      return up;
    },
    async close() {
      stopped = true;
      up = false;
      clearTimeout(timer);
      clearTimeout(watchdog);
      const current = link;
      link = undefined;
      if (!current) return;
      tcp.detachSink(current.sink);
      current.routes.clear();
      try {
        current.ws.close(1000, "worker stopping");
      } catch {
        /* already closed */
      }
    },
  };
}
