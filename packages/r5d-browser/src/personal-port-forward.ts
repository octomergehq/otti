import net, { type Server, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  FORWARD_FRAME_MAX_BYTES,
  FORWARD_HTTP_READ_MAX_BYTES,
  FORWARD_HTTP_READ_START_BYTES,
  FORWARD_LEGACY_OPERATION_BYTES,
  FORWARD_MAX_STREAMS_PER_BROWSER,
  FORWARD_READ_BUDGET_BYTES,
  FORWARD_READ_WINDOW_BYTES,
  FORWARD_WINDOW_MIN_BYTES,
  FORWARD_WRITE_BUDGET_BYTES,
  FORWARD_WRITE_WINDOW_BYTES,
  ForwardLimits,
  type ForwardBytesHeader,
  type ForwardCommand,
} from "@ricsam/r5d-api/forward-stream-protocol";
import type { ForwardStreamFrame, ForwardStreamLink } from "./personal-forward-stream";
import type { PersonalBrowserDiagnostic, PersonalBrowserObserver } from "./personal-diagnostics";

const Definition = z.object({ forwardId: z.string().min(1).max(160), browserPort: z.number().int().min(1).max(65535) }).strict();
type Definition = z.infer<typeof Definition>;
type Method = "connect" | "write" | "read" | "close";
export type ForwardRequest = {
  forwardId: string;
  streamId: string;
  requestId: string;
  command: { method: Method; createdAt?: number; offset?: number; after?: number; base64?: string; end?: boolean; maxBytes?: number };
};
export type ForwardCall = (request: ForwardRequest) => Promise<any>;
type Failure = { error: string; at: string };
type Active = {
  definition: Definition;
  servers: Server[];
  connections: Set<Connection>;
  lastError: Failure | null;
  /** The live channel answered `unavailable` for this forward's worker: its connections use HTTP until this time. */
  liveRetryAt: number;
  liveRetryMs: number;
};
/** The windows of a browser's connections on its live socket, in one direction (FORWARD_READ_BUDGET_BYTES): a
 * connection that goes live takes half of what is free, at least FORWARD_WINDOW_MIN_BYTES and at most `most`, and
 * gives it back when it leaves. However many connections there are, the hub never buffers enough of them to close
 * the socket. */
class WindowBudget {
  private used = 0;
  constructor(private readonly budget: number, private readonly most: number) {}
  take(): number {
    const window = Math.min(this.most, Math.max(FORWARD_WINDOW_MIN_BYTES, Math.floor((this.budget - this.used) / 2)));
    this.used += window;
    return window;
  }
  give(window: number) {
    this.used -= window;
  }
}
/** What a connection needs of its manager. */
type Host = {
  readonly stopping: boolean;
  readonly call: ForwardCall;
  /** Connections that have a frame of theirs unanswered or a subscription on the live channel, by `streamId`. */
  readonly streams: Map<string, Connection>;
  /** The windows of the connections on the live channel: downstream (`subscribe`) and upstream (unconfirmed writes). */
  readonly readBudget: WindowBudget;
  readonly writeBudget: WindowBudget;
  /** The live channel, up or not, once the server relays it. */
  channel(): ForwardStreamLink | undefined;
  observe(event: PersonalBrowserDiagnostic): void;
};
/** A relay refusal: its code and, when the server gave one, its reason (`detail`, such as the access a credential lacks). */
export class PersonalForwardResponseError extends Error { constructor(readonly status: number, message: string, readonly code?: string, readonly detail?: string) { super(message); } }
/** An operation that would start or retry after its connection closed: the close ended it, so it is no failure. */
class ForwardStreamClosed extends Error { constructor() { super("Browser stream closed"); } }

const MAX_CONNECTIONS_PER_FORWARD = 32;
/** A connection on HTTP asks for the live channel at most this often. */
const LIVE_RETRY_MS = 5_000;
/** A forward whose worker the live channel cannot reach is asked about again after this long, doubling up to the maximum. */
const LIVE_RETRY_MAX_MS = 30_000;
/** The answer to an `open` or a `close` on the live channel is waited for this long. */
const LIVE_ANSWER_MS = 20_000;
/** And to the `open` that moves a connection from HTTP, during which the connection stands still, this long. */
const LIVE_ATTACH_ANSWER_MS = 5_000;
const HTTP_RETRY_MS = 200;
/** A relay error that a later attempt of the same operation overcomes, such as the 503s of a web rollout, is no
 * failure of the connection; one operation that keeps failing this long is recorded as the forward's last
 * error, so that an outage shows. */
const TRANSIENT_FAILURE_RECORD_MS = 60_000;
const HTTP_EMPTY_READ_PAUSE_MS = 100;
/** A reset discards what the kernel has not handed to Chrome yet. After a failure of the worker's local socket,
 * Chrome's socket is reset this long after it took the last byte from before the failure, by when a Chrome that
 * reads has them. */
const RESET_GRACE_MS = 100;
/** How the worker says that its local socket ended early, on either transport: it failed (`tcp_stream_reset`; a
 * worker from before it says `tcp_stream_unknown`), or nothing crossed it for five minutes (`tcp_stream_idle`),
 * which is no failure. */
const RESET_CODES = new Set(["tcp_stream_reset", "tcp_stream_unknown", "tcp_stream_idle"]);
/** Early ends that are no failures: a connection nothing crossed for five minutes, and one of a forward that was
 * stopped. Chrome's socket is reset all the same, and the forward's last error stays. */
const QUIET_RESET_CODES = new Set(["tcp_stream_idle", "browser_forward_stopped"]);
/** A refused write that says the worker's local socket takes no more bytes. */
const UPSTREAM_GONE_CODES = new Set(["tcp_stream_unknown_or_closed", "tcp_write_unknown"]);
/** After a write whose outcome the worker does not know (`tcp_write_unknown`), the local socket's end is waited for
 * this long: a current worker reports the socket's failure at once, and a worker from before it may never. */
const WRITE_UNKNOWN_GRACE_MS = 5_000;
/** The hub's `unavailable` reasons that say the forward's worker has no forward socket: every connection of the
 * forward would hear the same, so the forward is left on HTTP for a while. Any other reason concerns one connection. */
const WORKER_AWAY_REASONS = new Set(["worker_not_connected_here", "worker_disconnected"]);
/** The hub or the worker has no such connection on the live channel, which says nothing about the connection. */
const NOT_ON_CHANNEL = "stream_not_open";
const DIAGNOSTIC_METHOD: Record<ForwardCommand, Method> = { open: "connect", subscribe: "read", ack: "read", write: "write", close: "close" };
const ReadResult = z.object({
  // A read of FORWARD_HTTP_READ_MAX_BYTES as base64; the cursor check below is what holds an answer to its read.
  base64: z.string().max(Math.ceil(FORWARD_HTTP_READ_MAX_BYTES / 3) * 4 + 4),
  nextOffset: z.number().int().nonnegative(),
  eof: z.boolean(),
});
const NO_BYTES = Buffer.alloc(0);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** A refusal that no retry changes. */
const definite = (error: unknown): error is PersonalForwardResponseError =>
  error instanceof PersonalForwardResponseError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
/** A failure as the forward's last error names it: the reason the worker or the server gave, else what was answered. */
const failureText = (error: unknown) =>
  error instanceof PersonalForwardResponseError ? error.detail ?? error.message : error instanceof Error ? error.message : "Browser forwarding failed";
/** A local socket that ended early, as the last error names it: the worker's own sentence when it gives one
 * (`The local server's connection failed: ECONNRESET`), else its reason or its code after what happened. */
const resetText = (code: string, detail: string | undefined) =>
  detail && /\s/.test(detail) ? detail : `The worker's connection to the forwarded port was reset: ${detail ?? code}`;

/** Chrome's bytes of one connection from the last one the worker confirmed. */
class ByteQueue {
  private chunks: Buffer[] = [];
  private head = 0;
  private tail = 0;
  /** The first byte the worker has not confirmed. */
  get start() { return this.head; }
  /** Past the last byte Chrome sent. */
  get end() { return this.tail; }
  get size() { return this.tail - this.head; }
  push(data: Buffer) {
    if (!data.length) return;
    this.chunks.push(data);
    this.tail += data.length;
  }
  /** Drops the bytes before `offset` (within [start, end]). */
  drop(offset: number) {
    const target = Math.min(Math.max(offset, this.head), this.tail);
    while (this.chunks.length && this.head + this.chunks[0]!.length <= target) this.head += this.chunks.shift()!.length;
    if (this.chunks.length && target > this.head) {
      this.chunks[0] = this.chunks[0]!.subarray(target - this.head);
      this.head = target;
    }
  }
  /** At most `max` bytes from `from` (within [start, end]). */
  read(from: number, max: number): Buffer {
    const parts: Buffer[] = [];
    let position = this.head;
    let remaining = Math.max(0, Math.min(max, this.tail - from));
    for (const chunk of this.chunks) {
      if (!remaining) break;
      const chunkEnd = position + chunk.length;
      if (chunkEnd > from) {
        const begin = Math.max(0, from - position);
        const part = chunk.subarray(begin, begin + remaining);
        parts.push(part);
        remaining -= part.length;
      }
      position = chunkEnd;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }
  clear() {
    this.chunks = [];
    this.head = this.tail;
  }
}

/** A connection's place on the live channel: `opening` until its `open` is answered, `open` while it is subscribed,
 * `closing` until its `close` is answered. */
type Live = {
  state: "opening" | "open" | "closing";
  /** The `open` moves a connection that is on HTTP; otherwise it connects a new one. */
  attach: boolean;
  /** Past the last of Chrome's bytes sent on this attachment. */
  sent: number;
  endSent: boolean;
  /** The last offset confirmed to the worker: by the subscription, then by each `ack`. */
  acked: number;
  /** Its windows from the budgets while it is subscribed (0 before): how far past `acked` the worker pushes, and how
   * many of Chrome's bytes it sends ahead of `written`. */
  readWindow: number;
  writeWindow: number;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/** One TCP connection Chrome opened to a forward's listener, and the worker's connection to the forwarded port it
 * stands for. Each direction is an ordered byte stream with a cursor.
 * Two transports carry it, the live channel and HTTP operations, one at a time; both move the same cursors, so the
 * connection changes transport at any moment without losing or repeating a byte. */
class Connection {
  /** The browser's name of the connection, on both transports. */
  readonly id = randomUUID();
  /** Immutable: every `connect` and `open` of this connection names it, which is what makes them repeatable. */
  private readonly createdAt = Date.now();
  /** The transport that carries the connection now. */
  transport: "live" | "http" = "http";
  /** Chrome's socket closed, or the connection failed. Nothing still in flight is a failure after that. */
  private closed = false;
  private sequence = 0;
  /** A `connect` or an `open` went out and was not definitely refused: the worker may hold a socket to close. */
  private workerMayHave = false;
  /** The worker acknowledged the connection (`connected` or `opened`). */
  private established = false;

  // Downstream: the worker's bytes, towards Chrome.
  /** The worker's bytes handed to Chrome's socket: the next byte this side needs, on either transport. */
  private readOffset = 0;
  /** How many of them Chrome's socket took, and when it last took some. */
  private taken = 0;
  private tookAt = 0;
  private resetTimer: ReturnType<typeof setTimeout> | undefined;
  /** The worker's local socket ended its side (`eof`), or failed (`reset`). */
  private ended: "eof" | "reset" | null = null;
  private whenTaken: Array<() => void> = [];

  // Upstream: Chrome's bytes, towards the worker.
  /** Chrome's bytes from the last offset the worker confirmed (`upstream.start`). */
  private readonly upstream = new ByteQueue();
  /** Past the last byte ever sent, on either transport. */
  private furthestSent = 0;
  private chromeEnded = false;
  /** An HTTP write that carried Chrome's end was answered. */
  private endConfirmed = false;
  /** The worker's local socket takes no more bytes: Chrome's have nowhere to go. */
  private upstreamGone = false;
  private writeUnknownTimer: ReturnType<typeof setTimeout> | undefined;
  private chromePaused = true;

  // The live channel.
  private live: Live | null = null;
  /** When the connection last asked for the live channel, or left it. */
  private lastLiveAt = 0;
  /** This connection stays on HTTP: the channel did not continue its cursor, or left it unanswered. */
  private liveRefused = false;

  // The HTTP transport.
  private http: "idle" | "connecting" | "running" = "idle";
  /** What an HTTP operation may carry, from this connection's own `connect` answer; undefined until it had one. */
  private limits: ForwardLimits | null | undefined;
  private readBytes = FORWARD_LEGACY_OPERATION_BYTES;
  private reading = false;
  private writing = false;
  private readPause: ReturnType<typeof setTimeout> | undefined;
  /** The connect and the write in flight; neither rejects. */
  private connecting: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();
  private closeSent = false;

  constructor(private readonly host: Host, private readonly forward: Active, private readonly socket: Socket) {}

  start() {
    const socket = this.socket;
    // Chrome's bytes wait in its socket until the worker has the connection.
    socket.pause();
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.chromeData(chunk));
    socket.on("end", () => this.chromeEnd());
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.finish(false));
    if (this.liveAvailable()) this.openLive(false);
    else this.connectHttp();
  }

  /** The forward's last error names failures only. A connection closes when either end closes it, or after
   * its first failure; nothing it still had in flight is a failure then, except its close request's own. */
  private record(error: string) {
    this.forward.lastError = { error, at: new Date().toISOString() };
  }
  private fail(error: unknown) {
    if (this.closed) return;
    // The worker's reset is the failure, and its reason is recorded: what follows on the way out is not another.
    if (!(error instanceof ForwardStreamClosed) && this.ended !== "reset") this.record(failureText(error));
    this.finish(true);
  }
  /** Ends the connection on this side. `reset` resets Chrome's socket, so that Chrome reports a network error and
   * never a response that ended: every end but Chrome's own and the local server's clean one. */
  finish(reset: boolean) {
    if (this.closed) return;
    this.closed = true;
    this.forward.connections.delete(this);
    clearTimeout(this.readPause);
    clearTimeout(this.resetTimer);
    clearTimeout(this.writeUnknownTimer);
    this.whenTaken = [];
    this.upstream.clear();
    const socket = this.socket as Socket & { resetAndDestroy?(): unknown };
    if (!socket.destroyed) {
      try {
        if (reset && typeof socket.resetAndDestroy === "function") socket.resetAndDestroy();
        else socket.destroy();
      } catch {
        socket.destroy();
      }
    }
    this.host.observe({ phase: "closed" });
    this.closeWorker();
  }

  // ---- Chrome's socket

  private chromeData(chunk: Buffer) {
    this.host.observe({ phase: "received", bytes: chunk.length });
    if (this.closed || this.upstreamGone) return;
    this.upstream.push(Buffer.from(chunk));
    this.syncChrome();
    this.pumpUpstream();
  }
  private chromeEnd() {
    if (this.closed || this.chromeEnded) return;
    this.chromeEnded = true;
    // Once the worker's side ended too, the socket closes, and its close ends the worker's connection.
    if (!this.ended) this.pumpUpstream();
  }
  /** Chrome's socket is read while the worker has confirmed all but a window of its bytes: the connection's own on
   * the live channel, FORWARD_WRITE_WINDOW_BYTES over HTTP. */
  private syncChrome() {
    const window = this.live?.state === "open" ? this.live.writeWindow : FORWARD_WRITE_WINDOW_BYTES;
    const read = this.established && !this.closed && (this.upstreamGone || this.upstream.size < window);
    if (read === !this.chromePaused) return;
    this.chromePaused = !read;
    if (read) this.socket.resume();
    else this.socket.pause();
  }
  private pumpUpstream() {
    if (this.live?.state === "open") this.pumpLive();
    else this.pumpHttp();
  }
  /** Hands the worker's next bytes to Chrome's socket, which holds them until Chrome takes them. */
  private deliver(bytes: Uint8Array) {
    const length = bytes.length;
    this.readOffset += length;
    this.socket.write(bytes, (error) => {
      if (!error) this.took(length);
    });
  }
  private took(length: number) {
    this.taken += length;
    this.tookAt = Date.now();
    if (this.closed) return;
    const live = this.live;
    // The live channel's window moves with what Chrome's socket took: confirmed at least every quarter of the
    // connection's window, and whenever the socket drained with nothing pending.
    if (live?.state === "open" && (this.taken - live.acked >= live.readWindow / 4 || this.taken === this.readOffset)) this.ack(live);
    if (this.taken !== this.readOffset) return;
    for (const run of this.whenTaken.splice(0)) run();
    // The next HTTP read waited for these bytes.
    this.pumpHttp();
  }
  /** The local server ended its side after the bytes delivered: so does this side, once they went out. */
  private remoteEof() {
    this.ended = "eof";
    if (!this.socket.destroyed) this.socket.end();
  }
  /** The worker's local socket ended early. Chrome gets the bytes before that, then a reset. */
  private remoteReset(code: string, detail: string | undefined) {
    if (this.closed || this.ended === "reset") return;
    if (this.ended === "eof") {
      // The local server had ended its side, and Chrome has all of it: only Chrome's own bytes are lost.
      this.upstreamGone = true;
      this.upstream.clear();
      this.syncChrome();
      return;
    }
    this.ended = "reset";
    // Any other early end is a failure, and the last error names its reason.
    if (!QUIET_RESET_CODES.has(code)) this.record(resetText(code, detail));
    // The socket that ended takes none of Chrome's bytes either.
    this.upstreamGone = true;
    this.upstream.clear();
    this.syncChrome();
    const reset = () => {
      const wait = RESET_GRACE_MS - (Date.now() - this.tookAt);
      if (wait <= 0) return this.finish(true);
      this.resetTimer = setTimeout(() => this.finish(true), wait);
    };
    if (this.taken === this.readOffset) reset();
    else this.whenTaken.push(reset);
  }
  /** The worker refused Chrome's bytes, definitely. */
  private upstreamRefused(code: string, detail: string | undefined, error: unknown) {
    if (this.closed) return;
    if (RESET_CODES.has(code)) return this.remoteReset(code, detail);
    if (!UPSTREAM_GONE_CODES.has(code)) return this.fail(error);
    // Its local socket takes no more bytes: it ended or it failed. What it sent before still arrives, and then its
    // end (`eof`, or a reset with the reason), which ends this connection. Chrome's bytes are read and dropped.
    this.upstreamGone = true;
    this.upstream.clear();
    this.syncChrome();
    // Unless no end follows a write the worker could not vouch for: then that write is the failure.
    if (code === "tcp_write_unknown" && !this.ended && this.writeUnknownTimer === undefined) {
      this.writeUnknownTimer = setTimeout(() => {
        if (!this.ended) this.fail(error);
      }, WRITE_UNKNOWN_GRACE_MS);
      this.writeUnknownTimer.unref?.();
    }
  }

  // ---- The live channel

  /** Whether a new `open` may go out on the live channel now. */
  private liveAvailable() {
    return (
      !this.liveRefused &&
      this.host.channel()?.up === true &&
      this.host.streams.size < FORWARD_MAX_STREAMS_PER_BROWSER &&
      Date.now() >= this.forward.liveRetryAt
    );
  }
  /** Whether a connection on HTTP moves to the live channel at its next pause between two operations. */
  private liveDue() {
    return this.established && !this.ended && !this.upstreamGone && Date.now() - this.lastLiveAt >= LIVE_RETRY_MS && this.liveAvailable();
  }
  /** Connects the connection on the live channel, or attaches to it there when the worker already has it. */
  private openLive(attach: boolean) {
    const live: Live = { state: "opening", attach, sent: 0, endSent: false, acked: 0, readWindow: 0, writeWindow: 0, timer: undefined };
    this.live = live;
    this.lastLiveAt = Date.now();
    this.workerMayHave = true;
    if (!attach) this.transport = "live";
    this.host.streams.set(this.id, this);
    live.timer = setTimeout(() => this.liveUnanswered(live), attach ? LIVE_ATTACH_ANSWER_MS : LIVE_ANSWER_MS);
    live.timer.unref?.();
    this.host.observe({ phase: "request", method: "connect" });
    if (!this.host.channel()?.send({ type: "open", streamId: this.id, forwardId: this.forward.definition.forwardId, createdAt: this.createdAt }))
      this.leaveLive("down");
  }
  private liveUnanswered(live: Live) {
    if (this.live !== live) return;
    // An unanswered `open`: the forward's connections use HTTP for a while, and this one for good.
    if (live.state === "opening") {
      this.liveRefused = true;
      liveUnavailable(this.forward);
    }
    this.leaveLive("unanswered");
  }
  /** The connection leaves the live channel and carries on over HTTP from its cursors. Frames of it that are still
   * on their way are dropped when they arrive. */
  leaveLive(why: "down" | "unavailable" | "refused" | "unanswered" | "protocol" | "closing") {
    const live = this.live;
    if (!live) return;
    this.dropLive(live);
    this.transport = "http";
    this.lastLiveAt = Date.now();
    // The worker stops pushing and keeps the connection. Nothing is to say on a channel that is down, or about a
    // connection the hub or the worker gave up itself.
    if (why === "unanswered" || why === "protocol" || why === "closing") this.host.channel()?.send({ type: "detach", streamId: this.id });
    if (why === "protocol") this.liveRefused = true;
    if (this.closed) return void this.closeOverHttp();
    // An attach that did not come about: the connection never left HTTP.
    if (live.attach && live.state === "opening") return this.pumpHttp();
    // This connection's own `connect` answer said what its HTTP operations carry; without one, it connects with the
    // same `createdAt`, which answers `connected` for the connection the worker has.
    if (this.limits !== undefined) return this.resumeHttp();
    this.connectHttp();
  }
  /** A control frame of this connection. */
  frame(frame: ForwardStreamFrame) {
    const live = this.live;
    if (!live) return;
    switch (frame.type) {
      case "opened":
        return this.liveOpened(live);
      case "written":
        return this.liveWritten(live, frame.nextOffset);
      case "eof":
        // Every byte before `offset` was pushed before it.
        if (live.state !== "open" || this.closed || this.ended) return;
        if (frame.offset !== this.readOffset) return this.leaveLive("protocol");
        return this.remoteEof();
      case "reset":
        if (live.state !== "open") return;
        return this.remoteReset(frame.code, frame.detail);
      case "closed":
        if (live.state !== "closing") return;
        this.host.observe({ phase: "response", method: "close" });
        // Every frame the worker pushed before it came first: its windows are free again.
        return this.dropLive(live);
      case "unavailable":
        // Nothing failed: the live channel cannot carry this connection now.
        if (live.state !== "closing" && WORKER_AWAY_REASONS.has(frame.reason)) liveUnavailable(this.forward);
        return this.leaveLive("unavailable");
      case "error":
        return this.liveError(live, frame);
    }
  }
  /** `data`: the worker's bytes from `offset`. */
  bytes(offset: number, payload: Uint8Array) {
    const live = this.live;
    if (!live || live.state !== "open" || this.closed || this.ended || this.socket.destroyed) return;
    // A frame that does not continue the cursor: HTTP reads on from it.
    if (offset > this.readOffset) return this.leaveLive("protocol");
    // Bytes this side already has; the bytes of a connection at an offset never change.
    const known = this.readOffset - offset;
    if (known >= payload.length) return;
    const fresh = known ? payload.subarray(known) : payload;
    this.host.observe({ phase: "response", method: "read", bytes: fresh.length });
    this.deliver(fresh);
  }
  private liveOpened(live: Live) {
    if (live.state !== "opening") return;
    clearTimeout(live.timer);
    live.timer = undefined;
    this.established = true;
    this.forward.liveRetryAt = 0;
    this.forward.liveRetryMs = 0;
    this.host.observe({ phase: "response", method: "connect" });
    // Chrome closed the connection while the worker connected it.
    if (this.closed) return this.closeLive(live);
    live.state = "open";
    this.transport = "live";
    live.sent = this.upstream.start;
    live.acked = this.readOffset;
    // Its windows, from what the other connections on the live channel leave free.
    live.readWindow = this.host.readBudget.take();
    live.writeWindow = this.host.writeBudget.take();
    // Confirms what this side has, and asks for the rest as its window allows.
    if (!this.host.channel()?.send({ type: "subscribe", streamId: this.id, after: this.readOffset, window: live.readWindow }))
      return this.leaveLive("down");
    this.syncChrome();
    this.pumpLive();
  }
  private liveWritten(live: Live, nextOffset: number) {
    if (live.state !== "open") return;
    // The worker cannot have written what was never sent.
    if (nextOffset > this.furthestSent) return this.leaveLive("protocol");
    this.host.observe({ phase: "response", method: "write" });
    if (nextOffset <= this.upstream.start) return;
    this.upstream.drop(nextOffset);
    this.syncChrome();
    this.pumpLive();
  }
  /** A command the worker or the hub refused, definitely, as an HTTP 4xx would be. */
  private liveError(live: Live, frame: Extract<ForwardStreamFrame, { type: "error" }>) {
    this.host.observe({ phase: "failure", method: DIAGNOSTIC_METHOD[frame.command], code: frame.code });
    const refusal = new Error(frame.detail ?? `The worker refused the forwarded connection's ${frame.command} (${frame.code})`);
    switch (frame.command) {
      case "open":
        if (live.state !== "opening") return;
        // A connection the worker acknowledged before stays on HTTP, whose operations say what became of it.
        if (live.attach) {
          this.liveRefused = true;
          return this.leaveLive("refused");
        }
        // A new one was not connected: the connection failed, and the worker has nothing to close.
        this.dropLive(live);
        this.transport = "http";
        this.workerMayHave = false;
        return this.fail(refusal);
      case "subscribe":
      case "ack":
        // The channel does not continue this connection's cursor: HTTP reads on from it, or says why not.
        if (live.state === "open") this.leaveLive("protocol");
        return;
      case "write":
        if (live.state !== "open") return;
        // HTTP writes on from the last offset the worker confirmed.
        if (frame.code === NOT_ON_CHANNEL) return this.leaveLive("protocol");
        return this.upstreamRefused(frame.code, frame.detail, refusal);
      case "close":
        if (live.state === "closing") this.leaveLive("refused");
        return;
    }
  }
  /** Sends the bytes of Chrome the upstream window allows, in order, and Chrome's end after its last byte. */
  private pumpLive() {
    const live = this.live;
    const channel = this.host.channel();
    if (!live || live.state !== "open" || !channel || this.closed || this.upstreamGone) return;
    // After a move, the worker may confirm bytes of an earlier attachment before this one sent them again.
    live.sent = Math.max(live.sent, this.upstream.start);
    const limit = Math.min(this.upstream.end, this.upstream.start + live.writeWindow);
    while (live.sent < limit) {
      const offset = live.sent;
      const chunk = this.upstream.read(offset, Math.min(FORWARD_FRAME_MAX_BYTES, limit - offset));
      const end = this.chromeEnded && offset + chunk.length === this.upstream.end;
      const header: ForwardBytesHeader = end ? { streamId: this.id, offset, end: true } : { streamId: this.id, offset };
      // A channel that is going down: its `down` moves this connection.
      if (!channel.write(header, chunk)) return;
      live.sent = offset + chunk.length;
      if (end) live.endSent = true;
      this.furthestSent = Math.max(this.furthestSent, live.sent);
      this.host.observe({ phase: "request", method: "write", bytes: chunk.length });
    }
    if (this.chromeEnded && !this.endConfirmed && !live.endSent && live.sent === this.upstream.end) {
      if (!channel.write({ streamId: this.id, offset: live.sent, end: true }, NO_BYTES)) return;
      live.endSent = true;
      this.host.observe({ phase: "request", method: "write", bytes: 0 });
    }
  }
  /** The connection's time on the live channel ends: its windows go back to the budgets. */
  private dropLive(live: Live) {
    clearTimeout(live.timer);
    live.timer = undefined;
    this.host.readBudget.give(live.readWindow);
    this.host.writeBudget.give(live.writeWindow);
    live.readWindow = live.writeWindow = 0;
    if (this.live === live) this.live = null;
    this.host.streams.delete(this.id);
  }
  private ack(live: Live) {
    if (this.taken <= live.acked) return;
    if (this.host.channel()?.send({ type: "ack", streamId: this.id, offset: this.taken })) live.acked = this.taken;
  }
  private closeLive(live: Live) {
    live.state = "closing";
    clearTimeout(live.timer);
    live.timer = setTimeout(() => this.liveUnanswered(live), LIVE_ANSWER_MS);
    live.timer.unref?.();
    this.host.observe({ phase: "request", method: "close" });
    if (!this.host.channel()?.send({ type: "close", streamId: this.id })) this.leaveLive("down");
  }

  // ---- The HTTP transport

  /** One HTTP operation, repeated until it is answered: its acknowledgement may be lost, and the worker takes each
   * operation again (a connect by its `createdAt`, a write and a read by their cursors). A definite refusal is
   * thrown for the caller, since what it means depends on the operation. */
  private async request(command: ForwardRequest["command"], closing = false): Promise<any> {
    const request: ForwardRequest = { forwardId: this.forward.definition.forwardId, streamId: this.id, requestId: `${this.id}-${++this.sequence}`, command };
    let failingSince: number | undefined;
    for (;;) {
      if (this.host.stopping || (this.closed && !closing)) throw new ForwardStreamClosed();
      try {
        this.host.observe({ phase: "request", method: command.method, ...(command.method === "write" ? { bytes: Buffer.byteLength(command.base64 ?? "", "base64") } : {}) });
        const result = await this.host.call(request);
        this.host.observe({ phase: "response", method: command.method, ...(command.method === "read" && typeof result?.base64 === "string" ? { bytes: Buffer.byteLength(result.base64, "base64") } : {}) });
        return result;
      } catch (error) {
        this.host.observe({ phase: "failure", method: command.method, ...(error instanceof PersonalForwardResponseError ? { status: error.status, code: error.code } : {}) });
        if (definite(error)) throw error;
        failingSince ??= Date.now();
        if ((closing || !this.closed) && Date.now() - failingSince >= TRANSIENT_FAILURE_RECORD_MS)
          this.record(error instanceof PersonalForwardResponseError ? error.message : "Personal forwarding request lost its acknowledgement");
        await delay(HTTP_RETRY_MS);
      }
    }
  }
  /** Connects over HTTP: a new connection, or one that left the live channel, with the same `createdAt`. */
  private connectHttp() {
    this.transport = "http";
    this.http = "connecting";
    this.workerMayHave = true;
    const again = this.established;
    this.connecting = this.request({ method: "connect", createdAt: this.createdAt })
      .then((result) => {
        if (result?.connected !== true) throw new Error("Worker did not acknowledge the TCP connection");
        // What the forward's worker takes per operation; without it, the 32 KiB every worker takes, and no `maxBytes`.
        const limits = ForwardLimits.safeParse(result.limits);
        this.limits = limits.success ? limits.data : null;
        this.established = true;
        this.resumeHttp();
      })
      .catch((error: unknown) => {
        // A connect the worker refused left nothing to close there.
        if (!again && definite(error)) this.workerMayHave = false;
        if (this.closed || error instanceof ForwardStreamClosed) return;
        // The worker no longer answers for a connection it had acknowledged: reading it says what became of it.
        if (again && definite(error)) return this.resumeHttp();
        this.fail(error);
      });
  }
  /** Reads from `readOffset` and writes from the last confirmed offset, over HTTP. */
  private resumeHttp() {
    this.http = "running";
    this.readBytes = Math.min(FORWARD_HTTP_READ_START_BYTES, this.limits?.readBytes ?? FORWARD_LEGACY_OPERATION_BYTES);
    this.syncChrome();
    this.pumpHttp();
  }
  /** Starts what the HTTP transport can start now: the move to the live channel when one is due, else a read and a
   * write, one of each in flight. */
  private pumpHttp() {
    if (this.closed || this.live || this.transport !== "http" || this.http !== "running") return;
    if (this.liveDue()) {
      // Between two operations: none is started, and the move waits for those in flight, whose ends come back here.
      if (!this.reading && !this.writing) this.openLive(true);
      return;
    }
    this.readHttp();
    this.writeHttp();
  }
  private readHttp() {
    // A read waits for Chrome's socket to take the bytes of the one before, and pauses after an empty one.
    if (this.reading || this.ended || this.readPause !== undefined || this.taken !== this.readOffset) return;
    const limits = this.limits;
    const maxBytes = limits ? this.readBytes : undefined;
    this.reading = true;
    this.request({ method: "read", after: this.readOffset, ...(maxBytes !== undefined ? { maxBytes } : {}) })
      .then((result) => {
        this.reading = false;
        if (this.closed) return;
        const answer = ReadResult.safeParse(result);
        if (!answer.success) throw new Error("Worker TCP read answer is not a read's");
        const parsed = answer.data;
        const bytes = Buffer.from(parsed.base64, "base64");
        if (parsed.nextOffset !== this.readOffset + bytes.length) throw new Error("Worker TCP read cursor mismatch");
        // Reads grow while they come back full, and start over after an empty one: an idle connection reserves little.
        if (limits && maxBytes !== undefined) {
          if (!bytes.length) this.readBytes = Math.min(FORWARD_HTTP_READ_START_BYTES, limits.readBytes);
          else if (bytes.length >= maxBytes) this.readBytes = Math.min(maxBytes * 2, limits.readBytes);
        }
        if (bytes.length) this.deliver(bytes);
        if (parsed.eof) this.remoteEof();
        else if (!bytes.length)
          this.readPause = setTimeout(() => {
            this.readPause = undefined;
            this.pumpHttp();
          }, HTTP_EMPTY_READ_PAUSE_MS);
        this.pumpHttp();
      })
      .catch((error: unknown) => {
        this.reading = false;
        if (this.closed || error instanceof ForwardStreamClosed) return;
        if (definite(error) && RESET_CODES.has(error.code ?? "")) return this.remoteReset(error.code!, error.detail);
        this.fail(error);
      });
  }
  private writeHttp() {
    if (this.writing || this.upstreamGone) return;
    const offset = this.upstream.start;
    const chunk = this.upstream.read(offset, this.limits?.writeBytes ?? FORWARD_LEGACY_OPERATION_BYTES);
    const sent = offset + chunk.length;
    const end = this.chromeEnded && !this.endConfirmed && sent === this.upstream.end;
    if (!chunk.length && !end) return;
    this.furthestSent = Math.max(this.furthestSent, sent);
    this.writing = true;
    this.writes = this.request({ method: "write", offset, base64: chunk.toString("base64"), ...(end ? { end: true } : {}) })
      .then((result) => {
        this.writing = false;
        if (this.closed) return;
        // After a move from the live channel the worker may hold more of Chrome's bytes than this write carried:
        // anything up to the furthest byte ever sent.
        const next: unknown = result?.nextOffset;
        if (typeof next !== "number" || !Number.isSafeInteger(next) || next < sent || next > this.furthestSent) throw new Error("Worker TCP write cursor mismatch");
        this.upstream.drop(next);
        if (end) this.endConfirmed = true;
        this.syncChrome();
        this.pumpHttp();
      })
      .catch((error: unknown) => {
        this.writing = false;
        if (this.closed || error instanceof ForwardStreamClosed) return;
        if (definite(error)) {
          this.upstreamRefused(error.code ?? "", error.detail, error);
          return this.pumpHttp();
        }
        this.fail(error);
      });
  }

  // ---- Closing the worker's connection

  /** Chrome's side is gone: the worker closes its socket, told over the connection's transport. */
  private closeWorker() {
    const live = this.live;
    if (this.host.stopping) {
      // The client stops: a connection on the live channel is closed in passing, and no answer is waited for.
      if (!live) return;
      if (live.state === "open") this.host.channel()?.send({ type: "close", streamId: this.id });
      this.dropLive(live);
      return;
    }
    if (!live) return void this.closeOverHttp();
    if (live.state === "open") return this.closeLive(live);
    // The worker has a connection that was moving from HTTP: it is closed there.
    if (live.state === "opening" && live.attach) return this.leaveLive("closing");
    // A new connection the worker may still be connecting cannot be closed yet: the answer to its `open` closes it.
  }
  private async closeOverHttp() {
    if (this.closeSent) return;
    this.closeSent = true;
    // The close waits for a connect and a write in flight: reaching the worker after the close, a write would be
    // refused, and a connect would open a socket that nothing closes.
    await this.connecting;
    await this.writes;
    if (!this.workerMayHave || this.host.stopping) return;
    try {
      await this.request({ method: "close" }, true);
    } catch (error) {
      // A close that finds no connection has nothing left to close: the worker never admitted it, or already retired it.
      if (error instanceof ForwardStreamClosed || (error instanceof PersonalForwardResponseError && error.code === "tcp_stream_not_found")) return;
      this.record(failureText(error));
    }
  }
}

function liveUnavailable(forward: Active) {
  forward.liveRetryMs = Math.min(LIVE_RETRY_MAX_MS, Math.max(LIVE_RETRY_MS, forward.liveRetryMs * 2));
  forward.liveRetryAt = Date.now() + forward.liveRetryMs;
}

/** The browser's end of port forwards: it listens on the browser's
 * loopback at each forward's port and carries every connection Chrome opens there to the forward's worker, over the
 * live channel when its socket is up (`useStream`) and over HTTP operations (`call`) otherwise. Local loopback
 * sockets outlive every relay request and every socket to the web runtime. */
export class PersonalPortForwardManager {
  private active = new Map<string, Active>();
  private failures = new Map<string, Failure>();
  private queue = Promise.resolve();
  private stopping = false;
  private link: ForwardStreamLink | undefined;
  private unlisten: (() => void) | undefined;
  private readonly streams = new Map<string, Connection>();
  private readonly host: Host;
  constructor(call: ForwardCall, private readonly observer?: PersonalBrowserObserver) {
    const manager = this;
    this.host = {
      get stopping() { return manager.stopping; },
      call,
      streams: this.streams,
      readBudget: new WindowBudget(FORWARD_READ_BUDGET_BYTES, FORWARD_READ_WINDOW_BYTES),
      writeBudget: new WindowBudget(FORWARD_WRITE_BUDGET_BYTES, FORWARD_WRITE_WINDOW_BYTES),
      channel: () => this.link,
      observe: (event) => this.observe(event),
    };
  }
  private observe(event: PersonalBrowserDiagnostic) { try { this.observer?.(event); } catch { /* Observation cannot affect a TCP effect. */ } }
  /** The live channel, once the server relays it (`startPersonalForwardStream`). A new connection opens on it
   * while its socket is up, connections on HTTP move to it between two operations, and every connection on it
   * carries on over HTTP when its socket drops. */
  useStream(link: ForwardStreamLink | undefined) {
    this.unlisten?.();
    for (const connection of [...this.streams.values()]) connection.leaveLive("down");
    this.link = link;
    this.unlisten = link?.listen({
      // A new socket may reach workers the last one did not.
      up: () => { for (const forward of this.active.values()) { forward.liveRetryAt = 0; forward.liveRetryMs = 0; } },
      down: () => { for (const connection of [...this.streams.values()]) connection.leaveLive("down"); },
      frame: (frame) => this.streams.get(frame.streamId)?.frame(frame),
      bytes: (header, payload) => this.streams.get(header.streamId)?.bytes(header.offset, payload),
    });
  }
  list() {
    return [...this.active.values()]
      .map(value => ({
        forwardId: value.definition.forwardId,
        ready: true,
        activeConnections: value.connections.size,
        /** How many of them the live channel carries now; the others use HTTP operations. */
        liveConnections: [...value.connections].filter(connection => connection.transport === "live").length,
        lastError: value.lastError,
      }))
      .concat([...this.failures].map(([forwardId, lastError]) => ({ forwardId, ready: false, activeConnections: 0, liveConnections: 0, lastError })));
  }
  reconcile(raw: unknown): Promise<void> {
    const definitions = z.array(Definition).max(32).parse(raw);
    const next = this.queue.then(async () => {
      for (const [id, value] of this.active) {
        const expected = definitions.find(definition => definition.forwardId === id);
        if (!expected || expected.browserPort !== value.definition.browserPort) await this.stop(value);
      }
      for (const id of this.failures.keys()) if (!definitions.some(row => row.forwardId === id)) this.failures.delete(id);
      if (this.stopping) return;
      for (const definition of definitions) {
        if (this.active.has(definition.forwardId) || this.failures.has(definition.forwardId)) continue;
        try { await this.start(definition); } catch (error) { this.failures.set(definition.forwardId, { error: error instanceof Error ? error.message : "Could not bind browser loopback port", at: new Date().toISOString() }); }
      }
    });
    this.queue = next.catch(() => {}); return next;
  }
  private async start(definition: Definition) {
    const active: Active = { definition, servers: [], connections: new Set(), lastError: null, liveRetryAt: 0, liveRetryMs: 0 };
    try {
      for (const host of ["127.0.0.1", "::1"]) {
        const server = net.createServer({ allowHalfOpen: true }, socket => this.accept(active, socket)); active.servers.push(server);
        try {
          await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host, port: definition.browserPort, ipv6Only: host === "::1", exclusive: true }, () => { server.off("error", reject); resolve(); }); });
        } catch (error) {
          // A machine without IPv6, such as a container on a network that has
          // none, has no ::1 to listen on: Chrome's localhost is 127.0.0.1 there.
          const code = (error as NodeJS.ErrnoException).code;
          if (host === "::1" && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")) { active.servers.pop(); continue; }
          throw error;
        }
        server.on("error", error => { active.lastError = { error: error.message, at: new Date().toISOString() }; });
      }
      this.active.set(definition.forwardId, active);
    } catch (error) { await this.stop(active); throw error; }
  }
  private async stop(active: Active) {
    this.active.delete(active.definition.forwardId);
    // Whatever Chrome was still receiving was cut short: a reset, never a response that ended.
    for (const connection of [...active.connections]) connection.finish(true);
    await Promise.all(active.servers.map(server => new Promise<void>(resolve => { if (!server.listening) resolve(); else server.close(() => resolve()); })));
  }
  private accept(active: Active, socket: Socket) {
    if (active.connections.size >= MAX_CONNECTIONS_PER_FORWARD || this.stopping) { socket.destroy(); return; }
    this.observe({ phase: "accepted" });
    const connection = new Connection(this.host, active, socket);
    active.connections.add(connection);
    connection.start();
  }
  async close() {
    this.stopping = true;
    await this.queue;
    await Promise.all([...this.active.values()].map(active => this.stop(active)));
    // Connections that closed before and still waited for the channel's answer wait no longer.
    for (const connection of [...this.streams.values()]) connection.leaveLive("down");
    this.unlisten?.();
    this.unlisten = undefined;
    this.link = undefined;
  }
}
