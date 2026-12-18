/**
 * Browser port forwards: the shared constants, capabilities and the live
 * channel's frames.
 *
 *   otti-browser ──WebSocket──▶ web runtime forward hub ──WebSocket──▶ worker
 *     /api/personal/resources/browser/<id>/forward-stream   /api/personal/resources/worker/<id>/forward-stream
 *
 * Control frames are JSON text. A connection's bytes travel in binary frames:
 * a version byte, a kind byte (`write`: browser to worker, `data`: worker to
 * browser), a big-endian uint16 header length, the header's JSON
 * (`ForwardBytesHeader`) and at most FORWARD_FRAME_MAX_BYTES of payload.
 *
 * On each leg `streamId` is that leg's name of the connection: the browser's
 * UUID between the browser and the hub, the worker's derived name
 * (`stream-<hash>`) between the hub and the worker.
 *
 * Shared by the worker, the browser and the web runtime: no Node imports.
 */
import { z } from "zod";

/** A worker that takes larger HTTP reads (`maxBytes`) and writes, overlapping writes and `tcp_stream_reset`. */
export const TCP_FORWARD_FLOW_CAPABILITY = "tcp-forward-flow-v1";
/** A worker that opens its forward socket when a poll answer says `forwardStream: true`. */
export const TCP_FORWARD_STREAM_CAPABILITY = "tcp-forward-stream-v1";
/** A browser that opens its forward socket when a poll answer says `forwardStream: true`. */
export const BROWSER_FORWARD_STREAM_CAPABILITY = "browser-forward-stream-v1";

/** What an older worker takes per HTTP operation, and what a browser uses without `limits`. */
export const FORWARD_LEGACY_OPERATION_BYTES = 32 * 1024;
/** Per HTTP read (`maxBytes`), from a worker with TCP_FORWARD_FLOW_CAPABILITY. */
export const FORWARD_HTTP_READ_MAX_BYTES = 2 * 1024 * 1024;
/** Per HTTP write, to a worker with TCP_FORWARD_FLOW_CAPABILITY. Its base64 JSON stays under the relay's 1 MB observation bound. */
export const FORWARD_HTTP_WRITE_MAX_BYTES = 512 * 1024;
/** The first read size of a connection on HTTP; it doubles while reads come back full. */
export const FORWARD_HTTP_READ_START_BYTES = 64 * 1024;
/** Payload of one binary frame on the live channel. */
export const FORWARD_FRAME_MAX_BYTES = 256 * 1024;
/** The downstream window a browser subscribes with, and the most it may ask for. */
export const FORWARD_READ_WINDOW_BYTES = 4 * 1024 * 1024;
export const FORWARD_READ_WINDOW_MAX_BYTES = 8 * 1024 * 1024;
/** Upstream bytes the browser sends ahead of the worker's `written`. */
export const FORWARD_WRITE_WINDOW_BYTES = 2 * 1024 * 1024;
/** Each end pings this often; a socket silent for three times as long is dead. */
export const FORWARD_HEARTBEAT_MS = 15_000;
/** Connections one browser socket carries at once. */
export const FORWARD_MAX_STREAMS_PER_BROWSER = 64;
/** The hub closes a socket that buffers more than this (connections carry on over HTTP). */
export const FORWARD_SOCKET_MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
/**
 * What a browser lets all its connections on one socket have in flight together. Each connection takes its window
 * when it goes live (each `subscribe`, and on the way up), half of what is free but at least
 * FORWARD_WINDOW_MIN_BYTES and at most FORWARD_READ_WINDOW_BYTES (FORWARD_WRITE_WINDOW_BYTES), and gives it back
 * when it leaves. So the downstream windows of one socket stay below
 * FORWARD_READ_BUDGET_BYTES + FORWARD_MAX_STREAMS_PER_BROWSER × FORWARD_WINDOW_MIN_BYTES = 24 MiB, under the
 * FORWARD_SOCKET_MAX_BUFFERED_BYTES at which the hub closes a socket: what the windows let the worker push never
 * gets the browser's socket closed, however slow its link. Upstream, the browsers of one user share their worker's
 * socket, so each browser keeps a smaller budget: 8 MiB + 64 × 128 KiB = 16 MiB.
 */
export const FORWARD_READ_BUDGET_BYTES = 16 * 1024 * 1024;
export const FORWARD_WRITE_BUDGET_BYTES = 8 * 1024 * 1024;
export const FORWARD_WINDOW_MIN_BYTES = 128 * 1024;

/** The `limits` the web runtime adds to an HTTP `connect` answer for a worker with TCP_FORWARD_FLOW_CAPABILITY. */
export const ForwardLimits = z
  .object({
    readBytes: z.number().int().min(1).max(FORWARD_HTTP_READ_MAX_BYTES),
    writeBytes: z.number().int().min(1).max(FORWARD_HTTP_WRITE_MAX_BYTES),
  })
  .strict();
export type ForwardLimits = z.infer<typeof ForwardLimits>;

const StreamId = z.string().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Code = z.string().regex(/^[a-zA-Z0-9_]{1,100}$/);
const Detail = z.string().max(1000);
const Window = z.number().int().min(1).max(FORWARD_READ_WINDOW_MAX_BYTES);
const Capabilities = z.array(z.string().max(100)).max(32);
export const ForwardCommand = z.enum(["open", "subscribe", "ack", "write", "close"]);
export type ForwardCommand = z.infer<typeof ForwardCommand>;

const hello = z.object({ type: z.literal("hello"), version: z.string().max(100), capabilities: Capabilities }).strict();
const ping = z.object({ type: z.literal("ping") }).strict();
const pong = z.object({ type: z.literal("pong") }).strict();
const subscribe = z.object({ type: z.literal("subscribe"), streamId: StreamId, after: Offset, window: Window }).strict();
const ack = z.object({ type: z.literal("ack"), streamId: StreamId, offset: Offset }).strict();
const detach = z.object({ type: z.literal("detach"), streamId: StreamId }).strict();
const close = z.object({ type: z.literal("close"), streamId: StreamId }).strict();
const opened = z.object({ type: z.literal("opened"), streamId: StreamId }).strict();
const written = z.object({ type: z.literal("written"), streamId: StreamId, nextOffset: Offset }).strict();
const eof = z.object({ type: z.literal("eof"), streamId: StreamId, offset: Offset }).strict();
const reset = z.object({ type: z.literal("reset"), streamId: StreamId, code: Code, detail: Detail.optional() }).strict();
const closed = z.object({ type: z.literal("closed"), streamId: StreamId }).strict();
const error = z.object({ type: z.literal("error"), streamId: StreamId, command: ForwardCommand, code: Code, detail: Detail.optional() }).strict();

/** The browser's control frames to the hub. */
export const BrowserToHubForwardFrame = z.discriminatedUnion("type", [
  hello,
  ping,
  pong,
  z.object({ type: z.literal("open"), streamId: StreamId, forwardId: StreamId, createdAt: Offset }).strict(),
  subscribe,
  ack,
  detach,
  close,
]);
export type BrowserToHubForwardFrame = z.infer<typeof BrowserToHubForwardFrame>;

/** The hub's control frames to the browser. */
export const HubToBrowserForwardFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), capabilities: Capabilities }).strict(),
  ping,
  pong,
  opened,
  written,
  eof,
  reset,
  closed,
  error,
  z.object({ type: z.literal("unavailable"), streamId: StreamId, reason: Code }).strict(),
]);
export type HubToBrowserForwardFrame = z.infer<typeof HubToBrowserForwardFrame>;

/** The hub's control frames to the worker: the session and the port come from the forward's definition. */
export const HubToWorkerForwardFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), capabilities: Capabilities }).strict(),
  ping,
  pong,
  z
    .object({
      type: z.literal("open"),
      streamId: StreamId,
      sessionId: StreamId,
      port: z.number().int().min(1).max(65535),
      createdAt: Offset,
    })
    .strict(),
  subscribe,
  ack,
  detach,
  close,
]);
export type HubToWorkerForwardFrame = z.infer<typeof HubToWorkerForwardFrame>;

/** The worker's control frames to the hub. */
export const WorkerToHubForwardFrame = z.discriminatedUnion("type", [hello, ping, pong, opened, written, eof, reset, closed, error]);
export type WorkerToHubForwardFrame = z.infer<typeof WorkerToHubForwardFrame>;

const FRAME_VERSION = 1;
const FRAME_PREFIX_BYTES = 4;
const MAX_HEADER_BYTES = 1024;
/** Browser to worker: bytes from Chrome. */
export const FORWARD_FRAME_WRITE = 1;
/** Worker to browser: bytes from the local server. */
export const FORWARD_FRAME_DATA = 2;
export type ForwardBytesKind = typeof FORWARD_FRAME_WRITE | typeof FORWARD_FRAME_DATA;

export const ForwardBytesHeader = z
  .object({
    streamId: StreamId,
    offset: Offset,
    /** On a `write` only: Chrome ended its side after these bytes. */
    end: z.literal(true).optional(),
  })
  .strict();
export type ForwardBytesHeader = z.infer<typeof ForwardBytesHeader>;

/** A binary frame of a connection's bytes. */
export function encodeForwardBytes(kind: ForwardBytesKind, header: ForwardBytesHeader, payload: Uint8Array): Uint8Array {
  if (payload.length > FORWARD_FRAME_MAX_BYTES) throw new Error("Forward frame payload too large");
  if (kind === FORWARD_FRAME_DATA && header.end) throw new Error("Only a write ends a side");
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.length > MAX_HEADER_BYTES) throw new Error("Forward frame header too large");
  const frame = new Uint8Array(FRAME_PREFIX_BYTES + json.length + payload.length);
  frame[0] = FRAME_VERSION;
  frame[1] = kind;
  new DataView(frame.buffer).setUint16(2, json.length);
  frame.set(json, FRAME_PREFIX_BYTES);
  frame.set(payload, FRAME_PREFIX_BYTES + json.length);
  return frame;
}

/** The kind, header and payload of a binary frame, or null for anything else. The payload is a view into `bytes`. */
export function decodeForwardBytes(bytes: Uint8Array): { kind: ForwardBytesKind; header: ForwardBytesHeader; payload: Uint8Array } | null {
  if (bytes.length < FRAME_PREFIX_BYTES || bytes[0] !== FRAME_VERSION) return null;
  const kind = bytes[1];
  if (kind !== FORWARD_FRAME_WRITE && kind !== FORWARD_FRAME_DATA) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(2);
  if (length > MAX_HEADER_BYTES || FRAME_PREFIX_BYTES + length > bytes.length) return null;
  if (bytes.length - FRAME_PREFIX_BYTES - length > FORWARD_FRAME_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(FRAME_PREFIX_BYTES, FRAME_PREFIX_BYTES + length)));
  } catch {
    return null;
  }
  const header = ForwardBytesHeader.safeParse(parsed);
  if (!header.success || (kind === FORWARD_FRAME_DATA && header.data.end)) return null;
  return { kind, header: header.data, payload: bytes.subarray(FRAME_PREFIX_BYTES + length) };
}

/** The same frame on the next leg, under that leg's name of the connection. */
export function renameForwardBytes(bytes: Uint8Array, streamId: string): Uint8Array | null {
  const frame = decodeForwardBytes(bytes);
  return frame ? encodeForwardBytes(frame.kind, { ...frame.header, streamId }, frame.payload) : null;
}
