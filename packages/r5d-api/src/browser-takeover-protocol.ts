/**
 * Remote takeover (browser-takeover.v1): the user watches one tab of their
 * r5d-browser as a live picture and clicks, scrolls and types in it from any
 * device, a phone included, through the r5d web runtime.
 *
 *   viewer (r5d page) ──WebSocket──▶ web runtime hub ──WebSocket──▶ r5d-browser ──CDP──▶ Chrome tab
 *     /api/user/browser/tabs/<tabId>/takeover/stream    /api/personal/resources/browser/<id>/stream
 *
 * Control frames are JSON text. Pictures are binary frames: a small JSON
 * header (`TakeoverFrameHeader`) and the JPEG bytes. The hub relays both and
 * keeps nothing: nothing on these sockets is durable or retried. A lost
 * picture is replaced by the next one, a lost click is the user's to repeat,
 * as on any remote desktop.
 *
 * Shared by the r5d-browser client, the web runtime and the web page: no
 * Node or browser imports.
 */
import { z } from "zod";
import { MAX_HTTP_AUTH_CREDENTIAL_CHARS } from "./browser-http-auth-input";

export const BROWSER_TAKEOVER_CAPABILITY = "browser-takeover.v1";
export const hasBrowserTakeover = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_TAKEOVER_CAPABILITY);

/** Each side pings the other this often; a socket silent for three times as long is dead. */
export const TAKEOVER_HEARTBEAT_MS = 15_000;
/** Tabs one browser streams at the same time. */
export const TAKEOVER_MAX_STREAMS = 4;
/** A picture larger than this is not sent (the hub reads at most 1 MiB per message). */
export const TAKEOVER_MAX_FRAME_BYTES = 900_000;
/** Pictures in flight between the browser and the viewer before the browser waits for an acknowledgement. */
export const TAKEOVER_FRAME_WINDOW = 2;
export const TAKEOVER_MAX_TEXT = 5_000;

const StreamId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const TabId = z.string().regex(/^[A-Za-z0-9-]{1,100}$/);
const Code = z.string().regex(/^[a-z0-9_]{1,100}$/);
const Coordinate = z.number().finite().min(-100_000).max(100_000);
const Delta = z.number().finite().min(-20_000).max(20_000);
/** CDP's bit field: Alt 1, Control 2, Meta (Command) 4, Shift 8. */
const Modifiers = z.number().int().min(0).max(15);
export const TAKEOVER_MODIFIER = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;

/** The size the viewer asks the tab to lay out at while it is taken over, in CSS pixels. */
export const TakeoverViewport = z.object({ width: z.number().int().min(200).max(4096), height: z.number().int().min(200).max(4096) }).strict();
export type TakeoverViewport = z.infer<typeof TakeoverViewport>;

/** What the viewer wants to see: the largest picture worth sending (the
 * viewer's own pixels), its JPEG quality, and the size the tab lays out at
 * (null: the tab keeps its own, an agent's override or its window's). */
export const TakeoverConfiguration = z
  .object({
    maxWidth: z.number().int().min(160).max(4096),
    maxHeight: z.number().int().min(160).max(4096),
    quality: z.number().int().min(20).max(95),
    viewport: TakeoverViewport.nullable(),
  })
  .strict();
export type TakeoverConfiguration = z.infer<typeof TakeoverConfiguration>;

/** One input event, in the tab's viewport CSS pixels. `modifiers` is the set
 * held during the event: the browser presses or releases modifier keys to
 * match it first, so a key-up the viewer never saw cannot leave one held. */
export const TakeoverInput = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("mouse"),
      type: z.enum(["move", "down", "up"]),
      x: Coordinate,
      y: Coordinate,
      button: z.enum(["none", "left", "middle", "right"]),
      clickCount: z.number().int().min(0).max(3),
      modifiers: Modifiers,
    })
    .strict(),
  z.object({ kind: z.literal("wheel"), x: Coordinate, y: Coordinate, deltaX: Delta, deltaY: Delta, modifiers: Modifiers }).strict(),
  // `key` is the KeyboardEvent key ("a", "Enter", "ArrowLeft"); `code` its physical key, when known.
  z.object({ kind: z.literal("key"), type: z.enum(["down", "up"]), key: z.string().min(1).max(32), code: z.string().max(32), modifiers: Modifiers }).strict(),
  // Typed or pasted text, inserted at the caret like an input method's.
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(TAKEOVER_MAX_TEXT) }).strict(),
  z.object({ kind: z.literal("navigate"), action: z.enum(["back", "forward", "reload"]) }).strict(),
]);
export type TakeoverInput = z.infer<typeof TakeoverInput>;

/** A JavaScript dialog the tab shows: Chrome draws it outside the page, so the viewer shows it instead. */
export const TakeoverDialog = z
  .object({ dialogId: z.string().max(100), type: z.string().max(40), message: z.string().max(10_000), defaultValue: z.string().max(10_000).optional() })
  .strict();
export type TakeoverDialog = z.infer<typeof TakeoverDialog>;

/** The passkey prompt Chrome shows for the tab, also outside the page:
 * `request` says whether the page asked to sign in with a passkey (`get`) or
 * to create one. It is completed on the browser's Mac only; the viewer can
 * cancel it with a `dialog` frame for its dialogId and decision `dismiss`. */
export const TakeoverPasskey = z.object({ dialogId: z.string().max(100), request: z.enum(["get", "create"]) }).strict();
export type TakeoverPasskey = z.infer<typeof TakeoverPasskey>;

/** An HTTP sign-in a server asks for in the tab: Chrome holds the
 * tab's navigation until it is answered. `origin` is the server the
 * credentials go to; `realm` its own text; `attempt` counts the challenges
 * of the same navigation, so 2 follows rejected credentials. The viewer
 * answers it with a `dialog` frame for its dialogId: `accept` with the
 * `username` and `password` the user typed, or `dismiss`, after which the tab
 * shows the site's 401 response. */
export const TakeoverHttpAuth = z
  .object({
    dialogId: z.string().max(100),
    origin: z.string().max(300),
    realm: z.string().max(200),
    scheme: z.enum(["basic", "digest"]),
    attempt: z.number().int().min(1).max(10_000),
  })
  .strict();
export type TakeoverHttpAuth = z.infer<typeof TakeoverHttpAuth>;

/** A username or password the viewer sends to answer an HTTP sign-in. */
const Credential = z.string().max(MAX_HTTP_AUTH_CREDENTIAL_CHARS);

/** The tab as the viewer shows it around the picture. */
export const TakeoverTabState = z
  .object({
    title: z.string().max(2_000),
    url: z.string().max(8_000),
    dialog: TakeoverDialog.nullable(),
    // Absent from a client that predates passkey reports.
    passkey: TakeoverPasskey.nullable().optional(),
    // Absent from a client that predates HTTP sign-ins.
    httpAuth: TakeoverHttpAuth.nullable().optional(),
    // Whether the focused element takes typing: a phone then offers its keyboard.
    editable: z.boolean(),
    // Whether the takeover's clicks and key presses stopped reaching the page:
    // Chrome holds them while it shows a dialog of its own over the tab (an
    // HTTP sign-in Chrome answers itself, or a passkey prompt `passkey` does
    // not report), which no picture shows.
    blocked: z.boolean(),
  })
  .strict();
export type TakeoverTabState = z.infer<typeof TakeoverTabState>;

/** Web runtime → r5d-browser. */
export const ServerToBrowserTakeoverFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), capabilities: z.array(z.string().max(100)).max(32) }).strict(),
  z.object({ type: z.literal("start"), streamId: StreamId, tabId: TabId, configuration: TakeoverConfiguration }).strict(),
  z.object({ type: z.literal("configure"), streamId: StreamId, configuration: TakeoverConfiguration }).strict(),
  z.object({ type: z.literal("pause"), streamId: StreamId }).strict(),
  z.object({ type: z.literal("resume"), streamId: StreamId }).strict(),
  z.object({ type: z.literal("ack"), streamId: StreamId, frame: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal("input"), streamId: StreamId, event: TakeoverInput }).strict(),
  z
    .object({
      type: z.literal("dialog"),
      streamId: StreamId,
      dialogId: z.string().max(100),
      decision: z.enum(["accept", "dismiss"]),
      promptText: z.string().max(10_000).optional(),
      // An HTTP sign-in's answer: what the user typed. Relayed, never kept.
      username: Credential.optional(),
      password: Credential.optional(),
    })
    .strict(),
  z.object({ type: z.literal("stop"), streamId: StreamId, reason: Code }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
]);
export type ServerToBrowserTakeoverFrame = z.infer<typeof ServerToBrowserTakeoverFrame>;

/** r5d-browser → web runtime (text frames; pictures are binary). */
export const BrowserToServerTakeoverFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.string().max(100), capabilities: z.array(z.string().max(100)).max(32) }).strict(),
  z.object({ type: z.literal("started"), streamId: StreamId, state: TakeoverTabState }).strict(),
  z.object({ type: z.literal("state"), streamId: StreamId, state: TakeoverTabState }).strict(),
  // The browser ended the stream: the tab closed, its Chrome reconnected, it could not stream.
  z.object({ type: z.literal("stopped"), streamId: StreamId, code: Code, message: z.string().max(1_000) }).strict(),
  z.object({ type: z.literal("pong") }).strict(),
]);
export type BrowserToServerTakeoverFrame = z.infer<typeof BrowserToServerTakeoverFrame>;

/** Viewer → web runtime. The tab is fixed by the socket's address. The first
 * frame is `configure`; the stream starts with it. */
export const ViewerToServerTakeoverFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("configure"), configuration: TakeoverConfiguration }).strict(),
  z.object({ type: z.literal("pause") }).strict(),
  z.object({ type: z.literal("resume") }).strict(),
  z.object({ type: z.literal("ack"), frame: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal("input"), event: TakeoverInput }).strict(),
  z
    .object({
      type: z.literal("dialog"),
      dialogId: z.string().max(100),
      decision: z.enum(["accept", "dismiss"]),
      promptText: z.string().max(10_000).optional(),
      username: Credential.optional(),
      password: Credential.optional(),
    })
    .strict(),
  z.object({ type: z.literal("end") }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  z.object({ type: z.literal("pong") }).strict(),
]);
export type ViewerToServerTakeoverFrame = z.infer<typeof ViewerToServerTakeoverFrame>;

/** Why a takeover ended or could not start. `retry`: the viewer may connect
 * again by itself (the browser reconnected, the server changed). */
export type TakeoverEnd = { code: string; message: string; retry: boolean };

/** Web runtime → viewer (text frames; pictures are binary, as the browser sent them).
 * `attached` names the browser's system (`platform`: `darwin`, `linux` or
 * `win32`; absent from an older server, which means a Mac), which the viewer
 * maps shortcuts to, and whether the viewer offers Bring to front (`front`;
 * absent from an older server, which offered it for a Mac only). */
export type ServerToViewerTakeoverFrame =
  | { type: "attached"; tabId: string; browser: { id: string; label: string; platform?: string | null; front?: boolean }; title: string | null; url: string | null }
  | { type: "started"; state: TakeoverTabState }
  | { type: "state"; state: TakeoverTabState }
  | ({ type: "ended" } & TakeoverEnd)
  | { type: "ping" }
  | { type: "pong" };

/** The header of a picture. `width`/`height`: the tab's viewport in CSS
 * pixels, the space input coordinates are in; the JPEG itself is usually
 * larger (device pixels) or smaller (scaled to the viewer). */
export const TakeoverFrameHeader = z
  .object({
    streamId: StreamId,
    frame: z.number().int().nonnegative(),
    width: z.number().positive().max(100_000),
    height: z.number().positive().max(100_000),
  })
  .strict();
export type TakeoverFrameHeader = z.infer<typeof TakeoverFrameHeader>;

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
