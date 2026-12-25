/**
 * A client's end of remote takeovers: one WebSocket to the web runtime, which
 * carries everything of this client's that is taken over. It is opened once a
 * poll answer says the server relays such takeovers, and opened again with
 * growing pauses whenever it ends. Between takeovers it only answers pings.
 */
import { TAKEOVER_HEARTBEAT_MS } from "./takeover-protocol";

/** The subset of a WebSocket the channel drives; Bun's client fits it. */
export type TakeoverSocket = {
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  binaryType?: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
};

export type TakeoverChannelOptions = {
  /** ws(s) URL of this client's stream endpoint, instance included; read at every connect. */
  url: string | (() => string);
  credential: string;
  /** What this client's `hello` says of it, on every socket. */
  version: string;
  capabilities: string[];
  /** A frame of the server, not checked yet. */
  handle(frame: unknown): void;
  /** The socket ended, and so did every viewer's on the server: nothing streams any more. */
  lost(): void;
  log(line: string): void;
  /** Logged once, when the first socket opened. */
  announcement: string;
  connect?: (url: string, headers: Record<string, string>) => TakeoverSocket;
  /** Reconnect delays; the last one repeats. */
  backoffMs?: number[];
};

export type TakeoverChannel = {
  /** Sends a control frame; dropped without a socket. */
  text(frame: object): void;
  /** Sends a picture; whether a socket took it. */
  binary(bytes: Uint8Array): boolean;
  close(reason: string): void;
};

const DEFAULT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];

export function startTakeoverChannel(options: TakeoverChannelOptions): TakeoverChannel {
  // Bun's client takes request headers; the DOM signature the typings expose does not.
  const connect = options.connect ?? ((url: string, headers: Record<string, string>) => {
    const Socket = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => TakeoverSocket;
    return new Socket(url, { headers });
  });
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  let socket: TakeoverSocket | undefined;
  let stopped = false;
  let attempt = 0;
  let announced = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  const text = (frame: object) => {
    try {
      socket?.send(JSON.stringify(frame));
    } catch {
      /* A closing socket; its close ends every stream. */
    }
  };

  function receive(data: unknown) {
    if (typeof data !== "string") return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if ((frame as { type?: unknown } | null)?.type === "ping") return text({ type: "pong" });
    try {
      options.handle(frame);
    } catch (error) {
      options.log(`A takeover frame failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function disconnect(ws: TakeoverSocket) {
    if (socket !== ws) return;
    socket = undefined;
    clearTimeout(watchdog);
    options.lost();
    try {
      if (ws.terminate) ws.terminate();
      else ws.close(1000, "reconnect");
    } catch {
      /* already closed */
    }
    schedule();
  }

  function armWatchdog(ws: TakeoverSocket) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => disconnect(ws), TAKEOVER_HEARTBEAT_MS * 3);
    (watchdog as { unref?(): void }).unref?.();
  }

  function open() {
    if (stopped) return;
    let ws: TakeoverSocket;
    try {
      ws = connect(typeof options.url === "function" ? options.url() : options.url, { authorization: `Bearer ${options.credential}` });
    } catch {
      schedule();
      return;
    }
    socket = ws;
    try {
      ws.binaryType = "arraybuffer";
    } catch {
      /* Only text arrives this way. */
    }
    armWatchdog(ws);
    ws.onopen = () => {
      if (socket !== ws) return;
      attempt = 0;
      if (!announced) options.log(options.announcement);
      announced = true;
      text({ type: "hello", version: options.version, capabilities: options.capabilities });
    };
    ws.onmessage = (event) => {
      if (socket !== ws) return;
      armWatchdog(ws);
      receive(event.data);
    };
    ws.onerror = () => {};
    ws.onclose = () => disconnect(ws);
  }

  function schedule() {
    if (stopped) return;
    const delay = backoff[Math.min(attempt, backoff.length - 1)]!;
    attempt++;
    timer = setTimeout(open, delay);
    (timer as { unref?(): void }).unref?.();
  }

  open();
  return {
    text,
    binary(bytes) {
      if (!socket) return false;
      try {
        socket.send(bytes);
        return true;
      } catch {
        return false;
      }
    },
    close(reason) {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(watchdog);
      const current = socket;
      socket = undefined;
      try {
        current?.close(1000, reason);
      } catch {
        /* already closed */
      }
    },
  };
}
