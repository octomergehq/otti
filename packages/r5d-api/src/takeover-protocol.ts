/**
 * What remote takeovers share. The user watches something of their own as a
 * live picture in the web app, on any device, a phone included, and clicks and
 * types in it: a tab of their browser (`browser-takeover-protocol`), or the
 * screen of a computer one of their workers reaches
 * (`computer-takeover-protocol`).
 *
 *   viewer (web page) ──WebSocket──▶ web runtime hub ──WebSocket──▶ source (browser client, worker)
 *
 * Control frames are JSON text. Pictures are binary frames: a small JSON
 * header (`TakeoverFrameHeader`) and the JPEG bytes. The hub relays both and
 * keeps nothing: nothing on these sockets is durable or retried. A lost
 * picture is replaced by the next one, a lost click is the user's to repeat,
 * as on any remote desktop.
 *
 * Shared by the clients, the web runtime and the web pages: no Node or browser
 * imports.
 */
import { z } from "zod";

/** Each side pings the other this often; a socket silent for three times as long is dead. */
export const TAKEOVER_HEARTBEAT_MS = 15_000;
/** A picture larger than this is not sent (the hub reads at most 1 MiB per message). */
export const TAKEOVER_MAX_FRAME_BYTES = 900_000;
/** Pictures in flight between the source and the viewer before the source waits for an acknowledgement. */
export const TAKEOVER_FRAME_WINDOW = 2;
/** Without the viewer's acknowledgement this long, pictures go out again: one was lost. */
export const TAKEOVER_STALL_MS = 4_000;
/** Characters of one piece of typed text. */
export const TAKEOVER_MAX_TEXT = 5_000;

export const TakeoverStreamId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const TakeoverCode = z.string().regex(/^[a-z0-9_]{1,100}$/);
/** What a client understands beyond the first version of its protocol. */
export const TakeoverCapabilities = z.array(z.string().max(100)).max(32);
const Coordinate = z.number().finite().min(-100_000).max(100_000);
const Delta = z.number().finite().min(-20_000).max(20_000);
/** A bit field, as Chrome's DevTools protocol has it: Alt 1, Control 2, Meta (Command) 4, Shift 8. */
const Modifiers = z.number().int().min(0).max(15);
export const TAKEOVER_MODIFIER = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;

/** What the viewer wants to see: the largest picture worth sending (its own pixels) and the JPEG quality. */
export const TakeoverPictureSettings = {
  maxWidth: z.number().int().min(160).max(4096),
  maxHeight: z.number().int().min(160).max(4096),
  quality: z.number().int().min(20).max(95),
};

/** The input every takeover takes, in the pixels the last picture's header
 * counts in. `modifiers` is the set held during the event: the source presses
 * or releases modifier keys to match it first, so a key-up the viewer never
 * saw cannot leave one held. */
export const TakeoverMouseInput = z
  .object({
    kind: z.literal("mouse"),
    type: z.enum(["move", "down", "up"]),
    x: Coordinate,
    y: Coordinate,
    button: z.enum(["none", "left", "middle", "right"]),
    clickCount: z.number().int().min(0).max(3),
    modifiers: Modifiers,
  })
  .strict();
export const TakeoverWheelInput = z.object({ kind: z.literal("wheel"), x: Coordinate, y: Coordinate, deltaX: Delta, deltaY: Delta, modifiers: Modifiers }).strict();
/** `key` is the KeyboardEvent key ("a", "Enter", "ArrowLeft"); `code` its physical key, when known. */
export const TakeoverKeyInput = z.object({ kind: z.literal("key"), type: z.enum(["down", "up"]), key: z.string().min(1).max(32), code: z.string().max(32), modifiers: Modifiers }).strict();
/** Typed or pasted text, inserted at the caret like an input method's. */
export const TakeoverTextInput = z.object({ kind: z.literal("text"), text: z.string().min(1).max(TAKEOVER_MAX_TEXT) }).strict();
/** What a pointer and a keyboard do, the same in every takeover. */
export type TakeoverHandInput = z.infer<typeof TakeoverMouseInput> | z.infer<typeof TakeoverWheelInput> | z.infer<typeof TakeoverKeyInput> | z.infer<typeof TakeoverTextInput>;

/** Why a takeover ended or could not start. `retry`: the viewer may connect
 * again by itself (the source reconnected, the server changed). */
export type TakeoverEnd = { code: string; message: string; retry: boolean };

/** The header of a picture. `width`/`height`: the space input coordinates are
 * in, a tab's viewport in CSS pixels or a screen's own pixels; the JPEG itself
 * may be larger (device pixels) or smaller (scaled to the viewer). */
export const TakeoverFrameHeader = z
  .object({
    streamId: TakeoverStreamId,
    frame: z.number().int().nonnegative(),
    width: z.number().positive().max(100_000),
    height: z.number().positive().max(100_000),
    /** The picture is the one frame `same` had, which the viewer keeps: no image follows (`TAKEOVER_KEPT_FRAMES`). */
    same: z.number().int().nonnegative().optional(),
    /** Which of a tab's windows it shows, for a viewer that shows them (browser-takeover-protocol's `TakeoverWindows`). */
    window: z.string().regex(/^[A-Za-z0-9-]{1,100}$/).optional(),
  })
  .strict();
export type TakeoverFrameHeader = z.infer<typeof TakeoverFrameHeader>;
/** How many of the pictures with an image, from the last one back, a viewer keeps for a header to name again. */
export const TAKEOVER_KEPT_FRAMES = 8;

/** Binary picture frames: version byte, kind byte, header length (uint16,
 * big-endian), the header's JSON and the JPEG bytes. */
const FRAME_VERSION = 1;
const FRAME_KIND_JPEG = 1;
const FRAME_PREFIX_BYTES = 4;
const MAX_HEADER_BYTES = 1_024;

export function encodeTakeoverFrame(header: TakeoverFrameHeader, image: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.length > MAX_HEADER_BYTES) throw new Error("Takeover frame header too large");
  const frame = new Uint8Array(FRAME_PREFIX_BYTES + json.length + image.length);
  frame[0] = FRAME_VERSION;
  frame[1] = FRAME_KIND_JPEG;
  new DataView(frame.buffer).setUint16(2, json.length);
  frame.set(json, FRAME_PREFIX_BYTES);
  frame.set(image, FRAME_PREFIX_BYTES + json.length);
  return frame;
}

/** The header and JPEG of a picture frame, or null for anything else. */
export function decodeTakeoverFrame(bytes: Uint8Array): { header: TakeoverFrameHeader; image: Uint8Array } | null {
  if (bytes.length < FRAME_PREFIX_BYTES || bytes[0] !== FRAME_VERSION || bytes[1] !== FRAME_KIND_JPEG) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(2);
  if (length > MAX_HEADER_BYTES || FRAME_PREFIX_BYTES + length > bytes.length) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(FRAME_PREFIX_BYTES, FRAME_PREFIX_BYTES + length)));
  } catch {
    return null;
  }
  const header = TakeoverFrameHeader.safeParse(parsed);
  return header.success ? { header: header.data, image: bytes.subarray(FRAME_PREFIX_BYTES + length) } : null;
}

/**
 * The flow of one stream's pictures, at the source: at most
 * TAKEOVER_FRAME_WINDOW travel unacknowledged, so that a slow viewer gets
 * fewer pictures rather than late ones.
 */
export class TakeoverFlow {
  private sent = 0;
  private acked = 0;
  private ackedAt = Date.now();

  /** The number of the next picture. */
  get next(): number {
    return this.sent + 1;
  }
  /** Whether another picture may go out now. */
  open(): boolean {
    if (this.sent - this.acked < TAKEOVER_FRAME_WINDOW) return true;
    if (Date.now() - this.ackedAt < TAKEOVER_STALL_MS) return false;
    // An acknowledgement was lost: pictures go out again rather than stall.
    this.acked = this.sent;
    this.ackedAt = Date.now();
    return true;
  }
  /** Picture `next` went out. */
  advance(): void {
    this.sent += 1;
  }
  /** The viewer has shown picture `frame`, and those before it. */
  acknowledge(frame: number): void {
    if (frame <= this.acked || frame > this.sent) return;
    this.acked = frame;
    this.ackedAt = Date.now();
  }
}
