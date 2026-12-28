/**
 * Remote takeover of a tab (browser-takeover.v1): the user watches one tab of
 * their r5d-browser as a live picture and clicks, scrolls and types in it from
 * any device, a phone included, through the r5d web runtime.
 *
 *   viewer (r5d page) ──WebSocket──▶ web runtime hub ──WebSocket──▶ r5d-browser ──CDP──▶ Chrome tab
 *     /api/user/browser/tabs/<tabId>/takeover/stream    /api/personal/resources/browser/<id>/stream
 *
 * Pictures, their flow and the input of a hand are `takeover-protocol`'s,
 * which this shares with the takeover of a computer's screen.
 *
 * Shared by the r5d-browser client, the web runtime and the web page: no
 * Node or browser imports.
 */
import { z } from "zod";
import { MAX_HTTP_AUTH_CREDENTIAL_CHARS } from "./browser-http-auth-input";
import {
  TakeoverCapabilities,
  TakeoverCode,
  TakeoverKeyInput,
  TakeoverMouseInput,
  TakeoverPictureSettings,
  TakeoverStreamId,
  TakeoverTextInput,
  TakeoverWheelInput,
  type TakeoverEnd,
} from "./takeover-protocol";

export const BROWSER_TAKEOVER_CAPABILITY = "browser-takeover.v1";
/** Announced beside it by a client that shows the windows a tab opens in the
 * tab's own takeover, such as a sign-in's pop-up (`TakeoverWindows`). */
export const BROWSER_TAKEOVER_WINDOWS_CAPABILITY = "browser-takeover-windows.v1";
const announces = (metadata: Record<string, unknown>, capability: string) => Array.isArray(metadata.capabilities) && metadata.capabilities.includes(capability);
export const hasBrowserTakeover = (metadata: Record<string, unknown>) => announces(metadata, BROWSER_TAKEOVER_CAPABILITY);
export const hasBrowserTakeoverWindows = (metadata: Record<string, unknown>) => announces(metadata, BROWSER_TAKEOVER_WINDOWS_CAPABILITY);

/** Tabs one browser streams at the same time. */
export const TAKEOVER_MAX_STREAMS = 4;
/** Windows a takeover names at most: the tab, the one it shows and the newest of the others. */
export const TAKEOVER_MAX_WINDOWS = 20;

export const TakeoverTabId = z.string().regex(/^[A-Za-z0-9-]{1,100}$/);

/**
 * The address of a tab's stream on the viewer's origin. A viewer that shows
 * windows says so in it (`windows`), since the first thing it sends is the same
 * for every release: an older server reads past it. `shown` is the window it
 * showed before it lost its connection or was loaded again.
 */
export function takeoverStreamPath(tabId: string, shown: string | null): string {
  return `/api/user/browser/tabs/${encodeURIComponent(tabId)}/takeover/stream?${new URLSearchParams({ windows: "1", ...(shown && shown !== tabId ? { shown } : {}) })}`;
}
/** What the address says of windows; null from a viewer that doesn't show them. */
export function takeoverStreamWindows(url: URL): { shown: string | null } | null {
  if (url.searchParams.get("windows") !== "1") return null;
  return { shown: TakeoverTabId.safeParse(url.searchParams.get("shown")).data ?? null };
}

/** The size the viewer asks the tab to lay out at while it is taken over, in CSS pixels. */
export const TakeoverViewport = z.object({ width: z.number().int().min(200).max(4096), height: z.number().int().min(200).max(4096) }).strict();
export type TakeoverViewport = z.infer<typeof TakeoverViewport>;

/** What the viewer wants to see: its pictures, and the size the tab lays out at
 * (null: the tab keeps its own, an agent's override or its window's). */
export const TakeoverConfiguration = z.object({ ...TakeoverPictureSettings, viewport: TakeoverViewport.nullable() }).strict();
export type TakeoverConfiguration = z.infer<typeof TakeoverConfiguration>;

/** One input event, in the tab's viewport CSS pixels. */
export const TakeoverInput = z.discriminatedUnion("kind", [
  TakeoverMouseInput,
  TakeoverWheelInput,
  TakeoverKeyInput,
  TakeoverTextInput,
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

/**
 * The taken-over tab and the windows it opened, those that they opened in turn
 * included: a pop-up, a link in a new tab. One of them is in the picture
 * (`shown`), a new one as soon as it has a page, and when it closes, the one
 * before it. No other tab is ever among them, such as one an agent opens
 * meanwhile. The tab itself is gone from `open` once it closed: the takeover
 * goes on in its windows.
 */
export const TakeoverWindows = z
  .object({
    shown: TakeoverTabId,
    /** In the order they were opened, the tab first. */
    open: z.array(z.object({ tabId: TakeoverTabId, title: z.string().max(300), url: z.string().max(2_000) }).strict()).max(TAKEOVER_MAX_WINDOWS),
    /** Another one opens: its first page is still on its way. */
    opening: z.boolean(),
  })
  .strict();
export type TakeoverWindows = z.infer<typeof TakeoverWindows>;

/** The tab as the viewer shows it around the picture: the window that `windows` says is shown. */
export const TakeoverTabState = z
  .object({
    title: z.string().max(2_000),
    url: z.string().max(8_000),
    // A dialog of a window that isn't shown is told as well, since it holds up the pages it belongs to.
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
    // Only for a viewer that shows windows (`start`).
    windows: TakeoverWindows.optional(),
  })
  .strict();
export type TakeoverTabState = z.infer<typeof TakeoverTabState>;

/** Web runtime → r5d-browser. */
export const ServerToBrowserTakeoverFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), capabilities: TakeoverCapabilities }).strict(),
  z
    .object({
      type: z.literal("start"),
      streamId: TakeoverStreamId,
      tabId: TakeoverTabId,
      configuration: TakeoverConfiguration,
      // The viewer shows the windows the tab opens; `shown` is the one it showed before. Sent only to a client that
      // announces them, and everything else about windows follows from it.
      windows: z.object({ shown: TakeoverTabId.nullable() }).strict().optional(),
    })
    .strict(),
  z.object({ type: z.literal("configure"), streamId: TakeoverStreamId, configuration: TakeoverConfiguration }).strict(),
  z.object({ type: z.literal("pause"), streamId: TakeoverStreamId }).strict(),
  z.object({ type: z.literal("resume"), streamId: TakeoverStreamId }).strict(),
  z.object({ type: z.literal("ack"), streamId: TakeoverStreamId, frame: z.number().int().nonnegative() }).strict(),
  // `window`: the one whose picture the user saw, which gets the input, whatever is shown by the time it arrives.
  z.object({ type: z.literal("input"), streamId: TakeoverStreamId, event: TakeoverInput, window: TakeoverTabId.optional() }).strict(),
  // The user chose another window to see, or closes one that the tab opened.
  z.object({ type: z.literal("window"), streamId: TakeoverStreamId, tabId: TakeoverTabId, action: z.enum(["show", "close"]) }).strict(),
  z
    .object({
      type: z.literal("dialog"),
      streamId: TakeoverStreamId,
      dialogId: z.string().max(100),
      decision: z.enum(["accept", "dismiss"]),
      promptText: z.string().max(10_000).optional(),
      // An HTTP sign-in's answer: what the user typed. Relayed, never kept.
      username: Credential.optional(),
      password: Credential.optional(),
    })
    .strict(),
  z.object({ type: z.literal("stop"), streamId: TakeoverStreamId, reason: TakeoverCode }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
]);
export type ServerToBrowserTakeoverFrame = z.infer<typeof ServerToBrowserTakeoverFrame>;

/** r5d-browser → web runtime (text frames; pictures are binary). */
export const BrowserToServerTakeoverFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.string().max(100), capabilities: TakeoverCapabilities }).strict(),
  z.object({ type: z.literal("started"), streamId: TakeoverStreamId, state: TakeoverTabState }).strict(),
  z.object({ type: z.literal("state"), streamId: TakeoverStreamId, state: TakeoverTabState }).strict(),
  // The browser ended the stream: the tab closed, its Chrome reconnected, it could not stream.
  z.object({ type: z.literal("stopped"), streamId: TakeoverStreamId, code: TakeoverCode, message: z.string().max(1_000) }).strict(),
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
  // `window` as the picture's header had it, and a `window` frame, only after the state named windows: an older server
  // ends the takeover of a page that sends what it can't read.
  z.object({ type: z.literal("input"), event: TakeoverInput, window: TakeoverTabId.optional() }).strict(),
  z.object({ type: z.literal("window"), tabId: TakeoverTabId, action: z.enum(["show", "close"]) }).strict(),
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
