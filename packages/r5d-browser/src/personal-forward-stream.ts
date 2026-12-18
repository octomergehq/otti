import {
  BROWSER_FORWARD_STREAM_CAPABILITY,
  FORWARD_FRAME_DATA,
  FORWARD_FRAME_WRITE,
  FORWARD_HEARTBEAT_MS,
  HubToBrowserForwardFrame,
  decodeForwardBytes,
  encodeForwardBytes,
  type BrowserToHubForwardFrame,
  type ForwardBytesHeader,
} from "@ricsam/r5d-api/forward-stream-protocol";

/** The subset of a WebSocket the channel drives; Bun's client fits it, and a
 * harness substitutes its own. */
export type ForwardStreamSocket = {
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  binaryType?: string;
  /** 1 while open, as a WebSocket's. */
  readonly readyState?: number;
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
  terminate?(): void;
};

/** A control frame of one connection, from the browser. */
export type ForwardStreamCommand = Exclude<BrowserToHubForwardFrame, { type: "hello" | "ping" | "pong" }>;
/** A control frame of one connection, from the hub. */
export type ForwardStreamFrame = Exclude<HubToBrowserForwardFrame, { type: "hello" | "ping" | "pong" }>;

export type ForwardStreamListener = {
  /** The socket opened: frames can be sent. */
  up(): void;
  /** The socket is gone: nothing sent on it is answered any more. */
  down(): void;
  frame(frame: ForwardStreamFrame): void;
  /** A `data` frame: bytes of a connection from `header.offset`. `payload` is a view of the frame. */
  bytes(header: ForwardBytesHeader, payload: Uint8Array): void;
};

/** The live channel as PersonalPortForwardManager drives it. */
export type ForwardStreamLink = {
  /** Whether frames can be sent now. */
  readonly up: boolean;
  /** Sends a control frame. False when the channel is down: nothing was sent. */
  send(frame: ForwardStreamCommand): boolean;
  /** Sends Chrome's bytes as one binary `write` frame. False when the channel is down. */
  write(header: ForwardBytesHeader, payload: Uint8Array): boolean;
  /** Sets who hears the channel's events (one listener); returns its removal. */
  listen(listener: ForwardStreamListener): () => void;
};

export type PersonalForwardStreamOptions = {
  /** ws(s) URL of this browser's forward socket, instance included (`personalForwardStreamUrl`). */
  url: string;
  credential: string;
  version: string;
  connect?: (url: string, headers: Record<string, string>) => ForwardStreamSocket;
  log?: (line: string) => void;
  /** Reconnect delays; the last one repeats. */
  backoffMs?: number[];
  /** How often this end pings; a socket silent for three times as long is dropped. */
  heartbeatMs?: number;
};

/** One second, doubling to thirty. */
const DEFAULT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
/** A socket that stayed up this long starts the backoff over when it drops. */
const STABLE_MS = 10_000;
/** How long a closing handshake may take before the socket is dropped. */
const CLOSE_GRACE_MS = 1_000;

/** `<origin>/api/personal/resources/browser/<resourceId>/forward-stream?instanceId=<instanceId>`, as ws(s). */
export function personalForwardStreamUrl(origin: string, resourceId: string, instanceId: string): string {
  const url = new URL(`/api/personal/resources/browser/${encodeURIComponent(resourceId)}/forward-stream`, origin);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.searchParams.set("instanceId", instanceId);
  return url.toString();
}

/** The browser's end of the live channel of port forwards: one socket to
 * the web runtime's forward hub for every forwarded connection of this browser. The
 * socket is a transport only. It keeps no connection: when it drops, the
 * manager carries each connection on over HTTP from its cursors, and moves it
 * back once the socket is up again. */
export function startPersonalForwardStream(options: PersonalForwardStreamOptions): ForwardStreamLink & { close(): Promise<void> } {
  // Bun's client takes request headers; the DOM signature the typings expose does not.
  const Socket = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => ForwardStreamSocket;
  const connect = options.connect ?? ((url: string, headers: Record<string, string>) => new Socket(url, { headers }));
  const log = options.log ?? (() => {});
  const backoff = options.backoffMs?.length ? options.backoffMs : DEFAULT_BACKOFF_MS;
  const heartbeatMs = options.heartbeatMs ?? FORWARD_HEARTBEAT_MS;
  let listener: ForwardStreamListener | undefined;
  let socket: ForwardStreamSocket | undefined;
  /** Whether the current socket opened and still takes frames. */
  let up = false;
  /** Whether the listener was told `up` and not yet `down`. */
  let announced = false;
  let openedAt = 0;
  let lastHeardAt = 0;
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  const notify = (event: (target: ForwardStreamListener) => void) => {
    if (!listener) return;
    try {
      event(listener);
    } catch (error) {
      // One connection's failure must not take the socket of the others down.
      log(`forward stream event failed: ${error instanceof Error ? error.name : "error"}`);
    }
  };
  /** Sends on the current socket. A socket that refuses a frame is dropped,
   * after the caller returned: `down` never interrupts the manager mid-step. */
  const transmit = (data: string | Uint8Array): boolean => {
    const current = socket;
    if (!current || !up) return false;
    try {
      // A socket that closed drops what it is sent without a word, until its close event arrives.
      if (current.readyState !== undefined && current.readyState !== 1) throw new Error("closed");
      current.send(data);
      return true;
    } catch {
      up = false;
      setTimeout(() => disconnect(current, "send_failed"), 0);
      return false;
    }
  };

  function handleText(text: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const result = HubToBrowserForwardFrame.safeParse(parsed);
    // A frame of a newer hub: nothing of it is understood here, and no connection is harmed.
    if (!result.success) return;
    const frame = result.data;
    if (frame.type === "ping") return void transmit(JSON.stringify({ type: "pong" } satisfies BrowserToHubForwardFrame));
    if (frame.type === "pong" || frame.type === "hello") return;
    notify((target) => target.frame(frame));
  }
  function handleBytes(bytes: Uint8Array) {
    const frame = decodeForwardBytes(bytes);
    if (!frame || frame.kind !== FORWARD_FRAME_DATA) return;
    notify((target) => target.bytes(frame.header, frame.payload));
  }

  /** The listener hears `down` once for every `up`, however the socket went. */
  function wentDown(reason: string) {
    if (!announced) return;
    announced = false;
    log(`forward stream down: ${reason}`);
    notify((target) => target.down());
  }
  function disconnect(ws: ForwardStreamSocket, reason: string) {
    if (socket !== ws) return;
    socket = undefined;
    up = false;
    clearInterval(heartbeat);
    clearTimeout(watchdog);
    // Detach before closing: a synchronous or delayed close event is harmless.
    try {
      if (ws.terminate) ws.terminate();
      else ws.close(1000, reason);
    } catch {
      /* already closed */
    }
    // A socket that held starts the backoff over; one that keeps dropping right away backs off.
    if (announced && Date.now() - openedAt >= STABLE_MS) attempt = 0;
    wentDown(reason);
    schedule();
  }

  /** Drops a socket that sent nothing for three heartbeats: each end pings every one. */
  function watch(ws: ForwardStreamSocket, waitMs: number) {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (socket !== ws) return;
      const silentFor = Date.now() - lastHeardAt;
      if (silentFor >= heartbeatMs * 3) disconnect(ws, "heartbeat_timeout");
      else watch(ws, heartbeatMs * 3 - silentFor);
    }, waitMs);
    watchdog.unref?.();
  }

  function open() {
    if (stopped) return;
    let ws: ForwardStreamSocket;
    try {
      ws = connect(options.url, { authorization: `Bearer ${options.credential}` });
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
    lastHeardAt = Date.now();
    watch(ws, heartbeatMs * 3);
    ws.onopen = () => {
      if (socket !== ws || up) return;
      up = true;
      openedAt = lastHeardAt = Date.now();
      if (!transmit(JSON.stringify({ type: "hello", version: options.version, capabilities: [BROWSER_FORWARD_STREAM_CAPABILITY] } satisfies BrowserToHubForwardFrame))) return;
      heartbeat = setInterval(() => void transmit(JSON.stringify({ type: "ping" } satisfies BrowserToHubForwardFrame)), heartbeatMs);
      heartbeat.unref?.();
      log("forward stream connected");
      announced = true;
      notify((target) => target.up());
    };
    ws.onmessage = (event) => {
      if (socket !== ws) return;
      lastHeardAt = Date.now();
      const data = event.data;
      if (typeof data === "string") handleText(data);
      else if (data instanceof ArrayBuffer) handleBytes(new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) handleBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    };
    ws.onerror = () => {};
    ws.onclose = () => disconnect(ws, "server_closed");
  }

  function schedule() {
    if (stopped) return;
    const delay = backoff[Math.min(attempt, backoff.length - 1)]!;
    attempt++;
    clearTimeout(timer);
    timer = setTimeout(open, delay);
    timer.unref?.();
  }

  open();
  return {
    get up() {
      return up;
    },
    send: (frame) => transmit(JSON.stringify(frame)),
    write: (header, payload) => {
      if (!up) return false;
      return transmit(encodeForwardBytes(FORWARD_FRAME_WRITE, header, payload));
    },
    listen(next) {
      listener = next;
      return () => {
        if (listener === next) listener = undefined;
      };
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      clearTimeout(watchdog);
      const current = socket;
      socket = undefined;
      up = false;
      try {
        current?.close(1000, "browser stopping");
      } catch {
        /* already closed */
      }
      // A peer that never completes the closing handshake must not keep the client from exiting.
      if (current?.terminate) {
        const linger = setTimeout(() => {
          try {
            current.terminate?.();
          } catch {
            /* already closed */
          }
        }, CLOSE_GRACE_MS);
        linger.unref?.();
      }
      wentDown("browser stopping");
    },
  };
}
