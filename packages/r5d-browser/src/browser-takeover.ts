/**
 * Remote takeover, the r5d-browser side. The user
 * watches a tab as a live picture and clicks, scrolls and types in it from
 * r5d on any device. One WebSocket to the web runtime (`takeover-channel`)
 * carries every tab taken over. A tab streams only while a viewer has it open:
 * nothing is captured otherwise.
 *
 * A viewer's takeover is a `TakeoverStream`. It has the tab, and the windows
 * the tab opens (takeover-windows.ts), such as a sign-in's pop-up. One of them
 * is in the picture at a time, each a `TakenTab`: a new window as soon as it
 * has a page, and when it closes, the one before it.
 *
 * Pictures come from Chrome's screencast, which sends one when the page
 * repaints. Chrome paints no tab it does not show (a minimized window, a tab
 * behind another in its window), so such a tab is captured instead: a
 * screenshot every few hundred milliseconds, sent only when it changed. At
 * most TAKEOVER_FRAME_WINDOW pictures travel unacknowledged; the newest waits
 * for the viewer, and Chrome waits for it, so a slow phone gets fewer
 * pictures rather than late ones.
 *
 * Input goes through Playwright's mouse and keyboard, which add the editing
 * commands macOS needs for keys such as Backspace and the arrows. It is the
 * user's own action: no tab lock, and no agent's pending action holds it.
 */
import type { CDPSession, Page } from "playwright-core";
import { createHash } from "node:crypto";
import type { BrowserRuntime } from "./browser-runtime";
import type { SessionChrome } from "./browser-sessions";
import { startTakeoverChannel, type TakeoverSocket } from "@ricsam/r5d-api/takeover-channel";
import { TAKEOVER_MAX_FRAME_BYTES, TAKEOVER_MODIFIER, TAKEOVER_STALL_MS, TakeoverFlow, encodeTakeoverFrame } from "@ricsam/r5d-api/takeover-protocol";
import {
  BROWSER_TAKEOVER_CAPABILITY,
  ServerToBrowserTakeoverFrame,
  BROWSER_TAKEOVER_WINDOWS_CAPABILITY,
  TAKEOVER_MAX_STREAMS,
  type BrowserToServerTakeoverFrame,
  type TakeoverConfiguration,
  type TakeoverInput,
  type TakeoverTabState,
  type TakeoverViewport,
} from "@ricsam/r5d-api/browser-takeover-protocol";
import { BROWSER_COMMAND, BROWSER_LOG } from "./log-prefix";
import { OpenedWindows } from "./takeover-windows";

export type BrowserTakeoverOptions = {
  /** ws(s) URL of this browser's stream endpoint, instance included. */
  url: string;
  credential: string;
  version: string;
  /** The running session Chrome that has this tab now, if any. */
  chromeOfTab(tabId: string): SessionChrome | undefined;
  connect?: (url: string, headers: Record<string, string>) => TakeoverSocket;
  log?: (line: string) => void;
  /** Reconnect delays; the last one repeats. */
  backoffMs?: number[];
};

/** A screencast that sent no picture this long after it started is helped by a capture. */
const FIRST_FRAME_WAIT_MS = 1_200;
/** How long starting or stopping the screencast waits for Chrome's answer. */
const SCREENCAST_ANSWER_MS = 2_000;
/** Capture pacing: soon after a change or input, slower while nothing changes. */
const CAPTURE_MIN_MS = 120;
const CAPTURE_IDLE_MS = 700;
const INPUT_TIMEOUT_MS = 5_000;
const MAX_QUEUED_INPUT = 200;
const STATE_INTERVAL_MS = 1_000;
/** How long a takeover whose tab closed waits for the window that the tab had just opened: its server may take its time. */
const COMES_WITHIN_MS = 30_000;
/** How long a takeover waits to hear which windows are open before it starts without them. */
const WINDOWS_WAIT_MS = 2_000;
/** What a window does this soon after a click or a key is taken for the page's answer to it. */
const ANSWERS_WITHIN_MS = 2_000;
/** A click or key press is checked this long after the last one: the page has it by then. */
const DELIVERY_CHECK_MS = 400;
/** Presses that never reached the page before the viewer hears that Chrome holds the tab's input. */
const MISSED_PRESSES_BLOCKED = 2;
/** A takeover's fitted layout outlives it this long, so a viewer that reconnects
 * (a phone back from another app) does not make the page lay out twice. */
const VIEWPORT_LINGER_MS = 15_000;
/** How long a tab may take to get its own layout back: while the client runs, and when it stops. Chrome answers within
 * milliseconds, and drops the layout itself with the client's connection, so a stop, or an update's restart, doesn't wait
 * for one that hangs. */
const VIEWPORT_RETURN_MS = 15_000;
const VIEWPORT_RETURN_ON_STOP_MS = 1_000;
const GONE = "This tab is gone: it was closed, or Chrome restarted and gave its tabs new IDs.";
const TAKEN_ELSEWHERE = "You took this tab over in another window.";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** A DevTools call nothing waits for. Once a browser session ends, its fenced
 * CDP session throws at the call (browser-action-deadline.ts) instead of
 * rejecting: stopping a takeover then must not throw, or the rejection of
 * whatever stopped it (the state timer's report) ends r5d-browser. */
function quietly(call: () => Promise<unknown> | undefined): void {
  try {
    void call()?.catch(() => undefined);
  } catch {
    /* The tab's browser session ended: nothing is left to tell Chrome. */
  }
}
function withTimeout<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TakeoverTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
class TakeoverTimeout extends Error {
  constructor() {
    super("The tab did not answer in time");
  }
}
const sameViewport = (left: TakeoverViewport | null, right: TakeoverViewport | null) =>
  left === right || (!!left && !!right && left.width === right.width && left.height === right.height);

/** Whether the focused element takes typing, through same-origin frames. A
 * focused cross-origin frame is taken as a field: most are sign-in or payment
 * forms. Only offers the viewer's keyboard; a page that lies changes nothing else. */
const EDITABLE_EXPRESSION = `(() => {
  let element = document.activeElement;
  for (let depth = 0; depth < 5 && element && element.tagName === "IFRAME"; depth++) {
    let inner;
    try { inner = element.contentDocument; } catch { return true; }
    if (!inner) return true;
    element = inner.activeElement;
  }
  if (!element) return false;
  if (element.isContentEditable) return true;
  if (element.tagName === "TEXTAREA") return !element.readOnly && !element.disabled;
  if (element.tagName !== "INPUT") return false;
  return !element.readOnly && !element.disabled && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(String(element.type).toLowerCase());
})()`;

type Point = { x: number; y: number };
type PressCounts = { document: number; presses: number; frame: boolean };

/** The clicks and key presses the page's document received (its Event Timing
 * counts, kept by Chrome), the document's identity, and whether the point, or
 * the focus, is in a frame: a frame's document counts its own. Reads nothing
 * the page could not, and changes nothing. */
function pressCountsExpression(point: Point | null): string {
  const element = point ? `document.elementFromPoint(${Number(point.x) || 0}, ${Number(point.y) || 0})` : "document.activeElement";
  return `(() => {
  const counts = performance.eventCounts;
  const element = ${element};
  return {
    document: performance.timeOrigin,
    presses: (counts?.get("pointerdown") ?? 0) + (counts?.get("mousedown") ?? 0) + (counts?.get("keydown") ?? 0),
    frame: !!element && /^(IFRAME|FRAME|EMBED|OBJECT|FENCEDFRAME|PORTAL)$/.test(element.tagName),
  };
})()`;
}

/** What a stream needs of its channel. */
type StreamLink = {
  text(frame: BrowserToServerTakeoverFrame): void;
  binary(bytes: Uint8Array): boolean;
  ended(stream: TakeoverStream): void;
  /** The stream shows this tab from now on: no other one does. */
  shows(stream: TakeoverStream, tabId: string): void;
  /** The stream ended with the tab laid out at `viewport`: give it back later. */
  linger(tabId: string, runtime: BrowserRuntime, viewport: TakeoverViewport): void;
  /** The viewport a lingering takeover of this tab left, for a new stream of it. */
  reclaim(tabId: string, runtime: BrowserRuntime): TakeoverViewport | null;
  log(line: string): void;
};

type ScreencastFrame = { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } };

/** What a taken-over tab needs of its stream. */
type TabHost = Pick<StreamLink, "linger" | "reclaim" | "log"> & {
  /** The stream's, across its windows. */
  flow: TakeoverFlow;
  picture(tab: TakenTab, size: { width: number; height: number }, image: Uint8Array): boolean;
  /** Its state was read, or changed. */
  told(tab: TakenTab): void;
  /** It ended by itself: it closed, its Chrome reconnected, or it could not stream. */
  ended(tab: TakenTab, code: string, text: string): void;
};

/** One tab of a takeover: its pictures while it is shown, the viewer's input, and what the viewer shows around it. */
class TakenTab {
  private chrome?: SessionChrome;
  private runtime?: BrowserRuntime;
  private page?: Page;
  private cdp?: CDPSession;
  private configuration?: TakeoverConfiguration;
  /** Configuration changes apply one at a time, in order. */
  private applying: Promise<void> = Promise.resolve();
  /** The quality pictures stay under after one came out too large. */
  private qualityCap = 95;
  /** The tab's viewport size in the last picture, for one Chrome reports without it. */
  private lastSize = { width: 1, height: 1 };
  /** The layout size this takeover gave the tab, null for its own. */
  private applied: TakeoverViewport | null = null;
  private stopped = false;
  private paused = false;
  private casting = false;
  private capturing = false;
  private wakeCapture?: () => void;
  private idleCaptures = 0;
  private lastImageHash = "";
  private lastScreencastAt = 0;
  private firstFrameTimer?: ReturnType<typeof setTimeout>;
  private stallTimer?: ReturnType<typeof setTimeout>;
  /** The newest screencast picture waiting for the viewer, and every picture Chrome waits to have acknowledged. */
  private held: { data: string; width: number; height: number; acks: number[] } | null = null;
  private queue: TakeoverInput[] = [];
  private draining = false;
  /** Lets go of everything held once what is queued is done. */
  private releases = false;
  /** Modifier keys, mouse buttons and keys this stream holds down in the page. */
  private modifiers = 0;
  private readonly buttons = new Set<"left" | "middle" | "right">();
  private readonly keys = new Set<string>();
  private editable = false;
  private editableTimer?: ReturnType<typeof setTimeout>;
  /** Whether Chrome holds the tab's input: clicks and key presses stopped
   * reaching the page. Chrome's own dialogs over a tab (an HTTP sign-in, a
   * passkey prompt) do that, and the picture cannot show them. A passkey
   * prompt the client knows of is reported as `passkey` instead. */
  private blocked = false;
  private missedPresses = 0;
  /** The page's counts at the last delivery check, the presses made since, and where the last one went. */
  private pressBaseline: { document: number; presses: number } | null = null;
  private pressesSinceCheck = 0;
  private lastPress: Point | null = null;
  private checkingDelivery = false;
  private deliveryTimer?: ReturnType<typeof setTimeout>;
  private dialogOpen = false;
  /** The passkey prompt the tab shows, by its dialogId. */
  private passkeyOpen: string | null = null;
  /** The HTTP sign-in the tab waits for, by its dialogId. */
  private httpAuthOpen: string | null = null;
  /** Whether this stream told the runtime it takes the tab over. */
  private registered = false;
  private stateTimer?: ReturnType<typeof setInterval>;
  private stating = false;
  private readonly closed = () => this.fail("browser_tab_closed", "The tab was closed.");

  constructor(
    readonly tabId: string,
    private readonly host: TabHost,
    private readonly chromeOfTab: (tabId: string) => SessionChrome | undefined,
    /** Its state as last read; null until then. */
    public current: TakeoverTabState | null = null,
  ) {}

  async start(configuration: TakeoverConfiguration): Promise<void> {
    this.configuration = configuration;
    try {
      const chrome = this.chromeOfTab(this.tabId);
      const tab = chrome?.runtime.takeoverPage(this.tabId);
      if (!chrome || !tab) return this.fail("browser_tab_not_found", GONE);
      this.chrome = chrome;
      this.runtime = chrome.runtime;
      this.page = tab.page;
      this.runtime.forgetCursor(this.tabId);
      // While the tab is taken over, r5d answers its HTTP sign-ins, so that this viewer can.
      this.runtime.takeoverStarted(this.tabId);
      this.registered = true;
      tab.page.once("close", this.closed);
      const cdp = await tab.context.newCDPSession(tab.page);
      if (this.stopped) {
        quietly(() => cdp.detach());
        return;
      }
      this.cdp = cdp;
      cdp.on("Page.screencastFrame", (event: ScreencastFrame) => this.screencastFrame(event));
      cdp.on("Page.screencastVisibilityChanged", ({ visible }: { visible: boolean }) => {
        if (!visible) this.startCapturing();
      });
      // A page that has just come up may have put the caret into a field itself, as a sign-in does.
      cdp.on("Page.loadEventFired", () => this.scheduleEditableCheck(150));
      // While r5d holds an HTTP sign-in of the tab, Chrome holds what
      // DevTools sends the page until its navigation goes on: the stream
      // starts at once, so that the viewer can answer the sign-in, and its
      // pictures come once Chrome sends them.
      const signIn = !!this.runtime.httpAuthPrompt(this.tabId);
      // A modal dialog can delay Page.enable; the stream does not wait for it.
      const enabled = withTimeout(cdp.send("Page.enable"), 2_000).catch(() => undefined);
      if (!signIn) await enabled;
      this.applied = this.host.reclaim(this.tabId, this.runtime);
      // The newest settings: the viewer may have changed them while this started.
      const newest = this.configuration ?? configuration;
      this.configuration = undefined;
      const applying = this.serially(() => this.apply(newest));
      if (signIn) void applying.catch((error) => this.fail("takeover_failed", `The browser could not stream this tab: ${message(error)}`.slice(0, 1_000)));
      else await applying;
      const state = await this.state();
      if (!state || this.stopped) return;
      this.current = state;
      this.host.told(this);
      this.stateTimer = setInterval(() => void this.reportState(), STATE_INTERVAL_MS);
      this.scheduleEditableCheck(0);
      // The counts later presses are checked against.
      void this.checkDelivery();
    } catch (error) {
      this.fail("takeover_failed", `The browser could not stream this tab: ${message(error)}`.slice(0, 1_000));
    }
  }

  /** A change of the viewer's settings; one that comes while the stream starts applies after it. */
  configure(configuration: TakeoverConfiguration): void {
    if (this.stopped) return;
    void this.serially(() => this.apply(configuration)).catch((error) => this.host.log(`A takeover could not apply the viewer's settings: ${message(error)}`));
  }

  private serially(step: () => Promise<void>): Promise<void> {
    const next = this.applying.then(() => (this.stopped ? undefined : step()));
    this.applying = next.catch(() => undefined);
    return next;
  }

  private effective(): TakeoverConfiguration {
    const configuration = this.configuration!;
    return { ...configuration, quality: Math.min(configuration.quality, this.qualityCap) };
  }

  private async apply(next: TakeoverConfiguration): Promise<void> {
    if (!this.cdp) {
      // Before the stream's session exists: start() applies the newest.
      this.configuration = next;
      return;
    }
    const previous = this.configuration;
    this.configuration = next;
    if (!sameViewport(this.applied, next.viewport)) {
      try {
        await this.runtime!.takeoverViewport(this.tabId, next.viewport);
        this.applied = next.viewport;
      } catch (error) {
        // The picture keeps the tab's own size. An override that did take is
        // still given back when the takeover ends.
        if (next.viewport) this.applied = next.viewport;
        this.host.log(`A takeover could not lay the tab out at the viewer's size: ${message(error)}`);
      }
    }
    if (
      !previous ||
      previous.maxWidth !== next.maxWidth ||
      previous.maxHeight !== next.maxHeight ||
      previous.quality !== next.quality ||
      !sameViewport(previous.viewport, next.viewport)
    )
      await this.restartScreencast();
  }

  private async restartScreencast(): Promise<void> {
    const cdp = this.cdp;
    if (this.stopped || this.paused || !cdp || !this.configuration) return;
    const { maxWidth, maxHeight, quality } = this.effective();
    this.releaseHeld();
    // Chrome may answer these only once the page does, which a navigation
    // waiting for an HTTP sign-in holds: the screencast starts
    // meanwhile, and a capture covers until its first picture.
    if (this.casting) await withTimeout(cdp.send("Page.stopScreencast"), SCREENCAST_ANSWER_MS).catch(() => undefined);
    this.casting = true;
    this.lastScreencastAt = 0;
    this.lastImageHash = "";
    await withTimeout(cdp.send("Page.startScreencast", { format: "jpeg", quality, maxWidth, maxHeight, everyNthFrame: 1 }), SCREENCAST_ANSWER_MS).catch((error) => {
      if (!(error instanceof TakeoverTimeout)) throw error;
    });
    clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = setTimeout(() => {
      if (!this.lastScreencastAt) this.startCapturing();
    }, FIRST_FRAME_WAIT_MS);
  }

  private screencastFrame({ data, metadata, sessionId }: ScreencastFrame): void {
    if (this.stopped) return;
    this.lastScreencastAt = Date.now();
    // Chrome paints the tab: pictures come from its screencast again.
    this.stopCapturing();
    const acks = [...(this.held?.acks ?? []), sessionId];
    if (this.paused) {
      this.held = null;
      this.ackChrome(acks);
      return;
    }
    if (metadata.deviceWidth > 0 && metadata.deviceHeight > 0) this.lastSize = { width: metadata.deviceWidth, height: metadata.deviceHeight };
    this.held = { data, ...this.lastSize, acks };
    this.flush();
  }

  private flush(): void {
    const held = this.held;
    if (!held || this.stopped || this.paused) return;
    if (!this.host.flow.open()) return this.scheduleStallCheck();
    this.held = null;
    this.sendImage(held.data, held.width, held.height);
    this.ackChrome(held.acks);
  }

  private scheduleStallCheck(): void {
    if (this.stallTimer) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined;
      this.flush();
      this.wakeCapture?.();
    }, TAKEOVER_STALL_MS + 50);
  }

  private ackChrome(acks: number[]): void {
    for (const sessionId of acks) quietly(() => this.cdp?.send("Page.screencastFrameAck", { sessionId }));
  }

  private releaseHeld(): void {
    const held = this.held;
    this.held = null;
    if (held) this.ackChrome(held.acks);
  }

  private sendImage(base64: string, width: number, height: number): boolean {
    const image = Buffer.from(base64, "base64");
    if (image.length > TAKEOVER_MAX_FRAME_BYTES) {
      // Too large for the relay: lower the quality and start again.
      this.qualityCap = Math.max(20, this.effective().quality - 15);
      void this.serially(() => this.restartScreencast()).catch(() => undefined);
      return false;
    }
    return this.host.picture(this, { width, height }, image);
  }

  /** The viewer is ready for another picture. */
  acknowledged(): void {
    this.flush();
    this.wakeCapture?.();
  }

  private startCapturing(): void {
    if (this.capturing || this.stopped || this.paused || !this.cdp) return;
    this.capturing = true;
    this.idleCaptures = 0;
    void this.captureLoop();
  }

  private stopCapturing(): void {
    if (!this.capturing) return;
    this.capturing = false;
    this.wakeCapture?.();
  }

  private async captureLoop(): Promise<void> {
    while (this.capturing && !this.stopped && !this.paused) {
      if (this.host.flow.open()) {
        const shot = await this.capture().catch(() => null);
        if (!this.capturing || this.stopped || this.paused) break;
        const hash = shot ? createHash("sha1").update(shot.data).digest("hex") : "";
        if (shot && hash !== this.lastImageHash && this.sendImage(shot.data, shot.width, shot.height)) {
          this.lastImageHash = hash;
          this.idleCaptures = 0;
        } else this.idleCaptures++;
      }
      await this.waitBeforeCapture(Math.min(CAPTURE_IDLE_MS, CAPTURE_MIN_MS + this.idleCaptures * 60));
    }
  }

  /** Waits, unless input or an acknowledgement wakes the capture loop first. */
  private waitBeforeCapture(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      this.wakeCapture = done;
      function done() {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  /** The tab's visible area as a JPEG at most the viewer's size, in its own
   * CSS pixel space. Chrome paints it for the capture even when it is hidden. */
  private async capture(): Promise<{ data: string; width: number; height: number } | null> {
    const cdp = this.cdp;
    if (!cdp) return null;
    const { maxWidth, maxHeight, quality } = this.effective();
    const metrics = await withTimeout(cdp.send("Page.getLayoutMetrics"), 3_000);
    const view = metrics.cssVisualViewport;
    const width = Math.max(1, view.clientWidth),
      height = Math.max(1, view.clientHeight);
    // Device pixels per CSS pixel: the screenshot is that much larger than its clip.
    const ratio = metrics.layoutViewport && metrics.cssLayoutViewport.clientWidth ? metrics.layoutViewport.clientWidth / metrics.cssLayoutViewport.clientWidth : 1;
    const scale = Math.min(1, maxWidth / (width * ratio), maxHeight / (height * ratio));
    const shot = await withTimeout(
      cdp.send("Page.captureScreenshot", { format: "jpeg", quality, optimizeForSpeed: true, clip: { x: view.pageX, y: view.pageY, width, height, scale } }),
      5_000,
    );
    return { data: shot.data, width, height };
  }

  pause(): void {
    if (this.paused || this.stopped) return;
    this.paused = true;
    this.stopCapturing();
    clearTimeout(this.firstFrameTimer);
    if (this.casting) {
      this.casting = false;
      quietly(() => this.cdp?.send("Page.stopScreencast"));
    }
    this.releaseHeld();
  }

  resume(): void {
    if (!this.paused || this.stopped) return;
    this.paused = false;
    void this.serially(() => this.restartScreencast()).catch(() => undefined);
  }

  /** Another window is in the picture now. What was sent to this one is still done, and then it lets go of what it
   * holds: the release of a button that opened the other window goes there. */
  hide(): void {
    this.pause();
    this.releases = true;
    if (!this.draining) void this.drain();
  }

  input(event: TakeoverInput): void {
    if (this.stopped || !this.page) return;
    // Pointer moves and wheel turns queued behind a slow page coalesce.
    const last = this.queue.at(-1);
    if (event.kind === "mouse" && event.type === "move" && last?.kind === "mouse" && last.type === "move") this.queue[this.queue.length - 1] = event;
    else if (event.kind === "wheel" && last?.kind === "wheel" && last.modifiers === event.modifiers)
      this.queue[this.queue.length - 1] = {
        ...event,
        deltaX: Math.max(-20_000, Math.min(20_000, last.deltaX + event.deltaX)),
        deltaY: Math.max(-20_000, Math.min(20_000, last.deltaY + event.deltaY)),
      };
    else this.queue.push(event);
    if (this.queue.length > MAX_QUEUED_INPUT) this.queue.splice(0, this.queue.length - MAX_QUEUED_INPUT);
    if (!this.draining) void this.drain();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length && !this.stopped) {
        const event = this.queue.shift()!;
        try {
          await withTimeout(this.dispatch(event), INPUT_TIMEOUT_MS);
        } catch (error) {
          // The page does not take input now, for example behind a dialog:
          // what came meanwhile is dropped, never replayed later.
          this.queue = [];
          if (!(error instanceof TakeoverTimeout) && this.chrome && this.chrome.runtime !== this.runtime)
            return this.fail("browser_reconnected", "The browser reconnected to Chrome. Connecting again…");
        }
        this.afterInput(event);
      }
      if (this.releases) await this.releaseInput();
      this.releases = false;
    } finally {
      this.draining = false;
    }
    // Input that came while everything was let go of.
    if (this.queue.length && !this.stopped) void this.drain();
  }

  private async dispatch(event: TakeoverInput): Promise<void> {
    const page = this.page!;
    if (event.kind === "navigate") {
      const options = { waitUntil: "commit" as const, timeout: INPUT_TIMEOUT_MS };
      if (event.action === "back") await page.goBack(options);
      else if (event.action === "forward") await page.goForward(options);
      else await page.reload(options);
      // Another document: a notice about the last one goes.
      if (this.blocked) this.scheduleDeliveryCheck();
      return;
    }
    // While the tab shows a passkey prompt, Chrome drops its clicks, keys and
    // wheel turns but not inserted text: until the prompt is done, only
    // releases go on, so that nothing stays held.
    if (this.runtime?.passkeyPrompt(this.tabId) && !((event.kind === "mouse" || event.kind === "key") && event.type === "up")) return;
    if (event.kind === "text") return await page.keyboard.insertText(event.text);
    await this.holdModifiers(event.modifiers);
    if (event.kind === "wheel") {
      await page.mouse.move(event.x, event.y);
      return await page.mouse.wheel(event.deltaX, event.deltaY);
    }
    if (event.kind === "mouse") {
      await page.mouse.move(event.x, event.y);
      if (event.type === "move") return;
      const button = event.button === "none" ? "left" : event.button;
      const clickCount = Math.max(1, event.clickCount);
      if (event.type === "down") {
        this.buttons.add(button);
        await page.mouse.down({ button, clickCount });
        return this.notePress({ x: event.x, y: event.y });
      }
      // One that this tab doesn't hold went down in another window.
      if (!this.buttons.delete(button)) return;
      return await page.mouse.up({ button, clickCount });
    }
    if (event.type === "up") {
      this.keys.delete(event.key);
      return await page.keyboard.up(event.key);
    }
    try {
      await page.keyboard.down(event.key);
      this.keys.add(event.key);
      this.notePress(null);
    } catch (error) {
      // A key Playwright's layout does not know: a character is typed as text.
      if ([...event.key].length !== 1 || !/Unknown key/i.test(message(error))) throw error;
      await page.keyboard.insertText(event.key);
    }
  }

  /** Presses or releases modifier keys so the page holds exactly the event's. */
  private async holdModifiers(mask: number): Promise<void> {
    for (const [name, bit] of Object.entries(TAKEOVER_MODIFIER) as [keyof typeof TAKEOVER_MODIFIER, number][]) {
      const wanted = (mask & bit) !== 0;
      if (wanted === ((this.modifiers & bit) !== 0)) continue;
      if (wanted) await this.page!.keyboard.down(name);
      else await this.page!.keyboard.up(name);
      this.modifiers = wanted ? this.modifiers | bit : this.modifiers & ~bit;
    }
  }

  /** Lets go of whatever this stream held down, so a viewer gone mid-drag or
   * mid-shortcut leaves nothing pressed in the page. */
  private async releaseInput(): Promise<void> {
    const page = this.page;
    if (!page) return;
    try {
      for (const button of this.buttons) await withTimeout(page.mouse.up({ button }), 1_000);
      for (const key of this.keys) await withTimeout(page.keyboard.up(key), 1_000);
      for (const [name, bit] of Object.entries(TAKEOVER_MODIFIER)) if (this.modifiers & bit) await withTimeout(page.keyboard.up(name), 1_000);
    } catch {
      // The page does not answer; it holds nothing a later input cannot release.
    }
    this.buttons.clear();
    this.keys.clear();
    this.modifiers = 0;
  }

  private afterInput(event: TakeoverInput): void {
    // A captured tab shows the input's effect soon.
    this.idleCaptures = 0;
    if (this.capturing) setTimeout(() => this.wakeCapture?.(), 60);
    if ((event.kind === "mouse" && event.type === "up") || (event.kind === "key" && event.type === "up" && (event.key === "Tab" || event.key === "Enter")) || event.kind === "navigate")
      this.scheduleEditableCheck(150);
  }

  private scheduleEditableCheck(ms: number): void {
    clearTimeout(this.editableTimer);
    this.editableTimer = setTimeout(() => void this.checkEditable(), ms);
  }

  /** A click or key press reached Chrome: checked once the presses pause. */
  private notePress(point: Point | null): void {
    // One that ends while the counts are read may be in them already: not judged.
    if (this.pressBaseline && !this.checkingDelivery) this.pressesSinceCheck++;
    this.lastPress = point;
    this.scheduleDeliveryCheck();
  }

  private scheduleDeliveryCheck(): void {
    clearTimeout(this.deliveryTimer);
    this.deliveryTimer = setTimeout(() => void this.checkDelivery(), DELIVERY_CHECK_MS);
  }

  /** Whether the presses since the last check reached the page. Chrome takes
   * a click or key press to the page at once; when its own dialog covers the
   * tab, it drops them all while the page itself answers. Presses into a frame
   * (its document counts them), a page that does not answer and a JavaScript
   * dialog give no verdict. Another document (a click that navigated, back or
   * reload) leaves nothing to compare: the notice goes until presses there
   * are lost again. */
  private async checkDelivery(): Promise<void> {
    const cdp = this.cdp;
    if (this.stopped || !cdp || this.checkingDelivery) return;
    const baseline = this.pressBaseline;
    const judged = this.pressesSinceCheck;
    const point = this.lastPress;
    this.checkingDelivery = true;
    let counts: PressCounts | null = null;
    try {
      const result = await withTimeout(cdp.send("Runtime.evaluate", { expression: pressCountsExpression(point), returnByValue: true }), 1_000).catch(() => null);
      const value = result?.result?.value as PressCounts | undefined;
      counts = value && typeof value.presses === "number" && typeof value.document === "number" ? value : null;
    } finally {
      this.checkingDelivery = false;
    }
    if (this.stopped) return;
    this.pressesSinceCheck = 0;
    this.pressBaseline = counts ? { document: counts.document, presses: counts.presses } : null;
    if (!counts || !baseline) return;
    if (counts.document !== baseline.document) return this.setBlocked(false);
    if (judged === 0) return;
    if (counts.presses > baseline.presses) return this.setBlocked(false);
    if (counts.frame || this.dialogOpen || this.passkeyOpen || this.httpAuthOpen) return;
    this.missedPresses += judged;
    if (this.missedPresses >= MISSED_PRESSES_BLOCKED) this.setBlocked(true);
  }

  private setBlocked(blocked: boolean): void {
    if (!blocked) this.missedPresses = 0;
    if (blocked === this.blocked) return;
    this.blocked = blocked;
    this.host.log(
      blocked
        ? "A takeover's clicks and keys no longer reach the page: Chrome may show a dialog of its own over the tab."
        : "A takeover's clicks and keys reach the page again.",
    );
    void this.reportState();
  }

  private async checkEditable(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || this.stopped) return;
    const result = await withTimeout(cdp.send("Runtime.evaluate", { expression: EDITABLE_EXPRESSION, returnByValue: true }), 1_500).catch(() => null);
    const editable = result?.result?.value === true;
    if (editable === this.editable) return;
    this.editable = editable;
    void this.reportState();
  }

  /** The viewer answered a dialog: a JavaScript dialog, a passkey prompt's
   * cancel, or an HTTP sign-in with what the user typed, which is
   * passed on and dropped, never kept or logged. */
  async dialog(input: { dialogId: string; decision: "accept" | "dismiss"; promptText?: string; username?: string; password?: string }): Promise<void> {
    if (this.stopped || !this.runtime) return;
    const { dialogId, decision, promptText, username, password } = input;
    const answered = await withTimeout(
      this.runtime.takeoverDialog(this.tabId, { dialogId, decision, ...(promptText !== undefined ? { promptText } : {}), ...(username !== undefined && password !== undefined ? { username, password } : {}) }),
      10_000,
    ).catch(() => undefined);
    if ((answered as { code?: unknown } | undefined)?.code === "browser_http_auth_unavailable")
      this.host.log(`A takeover's HTTP sign-in was not sent: Playwright's protocol logging (the DEBUG environment variable) would print the password. Restart ${BROWSER_COMMAND} without DEBUG.`);
    await this.reportState();
    this.scheduleEditableCheck(150);
  }

  private async state(): Promise<TakeoverTabState | null> {
    const current = await this.runtime!.takeoverState(this.tabId).catch(() => undefined);
    if (current === null) {
      this.fail("browser_tab_closed", "The tab was closed.");
      return null;
    }
    if (!current) return null;
    this.dialogOpen = !!current.dialog;
    this.httpAuthOpen = current.httpAuth?.dialogId ?? null;
    const passkey = current.passkey ? current.passkey.dialogId : null;
    if (passkey !== this.passkeyOpen) {
      // The presses Chrome dropped meanwhile were the prompt's doing, not another dialog's.
      this.passkeyOpen = passkey;
      this.missedPresses = 0;
      this.blocked = false;
    }
    return {
      title: current.title.slice(0, 2_000),
      url: current.url.slice(0, 8_000),
      dialog: current.dialog
        ? {
            dialogId: current.dialog.dialogId.slice(0, 100),
            type: current.dialog.type.slice(0, 40),
            message: current.dialog.message.slice(0, 10_000),
            ...(current.dialog.defaultValue !== undefined ? { defaultValue: current.dialog.defaultValue.slice(0, 10_000) } : {}),
          }
        : null,
      passkey: current.passkey ? { dialogId: current.passkey.dialogId.slice(0, 100), request: current.passkey.request } : null,
      httpAuth: current.httpAuth
        ? {
            dialogId: current.httpAuth.dialogId.slice(0, 100),
            origin: current.httpAuth.origin.slice(0, 300),
            realm: current.httpAuth.realm.slice(0, 200),
            scheme: current.httpAuth.scheme,
            attempt: Math.min(10_000, current.httpAuth.attempt),
          }
        : null,
      editable: this.editable,
      blocked: this.blocked,
    };
  }

  private async reportState(): Promise<void> {
    if (this.stopped || this.stating) return;
    // A recovery replaced the connection this stream's page belonged to.
    if (this.chrome && (this.chrome.runtime !== this.runtime || this.chrome.closing))
      return this.fail("browser_reconnected", "The browser reconnected to Chrome. Connecting again…");
    this.stating = true;
    try {
      const state = await this.state();
      if (!state || this.stopped) return;
      this.current = state;
      this.host.told(this);
    } finally {
      this.stating = false;
    }
  }

  /** Ends it: the tab gets its own size back, and nothing stays pressed in it. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.stateTimer);
    clearTimeout(this.firstFrameTimer);
    clearTimeout(this.stallTimer);
    clearTimeout(this.editableTimer);
    clearTimeout(this.deliveryTimer);
    this.stopCapturing();
    this.queue = [];
    const cdp = this.cdp;
    if (cdp) {
      this.releaseHeld();
      if (this.casting) quietly(() => cdp.send("Page.stopScreencast"));
      // Playwright's detach waits on the renderer first; nothing waits for it.
      quietly(() => cdp.detach());
    }
    void this.releaseInput();
    try {
      this.page?.off("close", this.closed);
    } catch {
      /* A replaced connection's page: its listeners went with it. */
    }
    if (this.applied && this.runtime) this.host.linger(this.tabId, this.runtime, this.applied);
    if (this.registered) {
      this.registered = false;
      this.runtime?.takeoverEnded(this.tabId);
    }
  }

  private fail(code: string, text: string): void {
    if (this.stopped) return;
    this.stop();
    this.host.ended(this, code, text);
  }
}

/** A window that opened a moment ago, before its state is read. */
const opening = ({ title, url }: { title: string; url: string }): TakeoverTabState => ({ title, url, dialog: null, passkey: null, httpAuth: null, editable: false, blocked: false });

/**
 * What one viewer has taken over: a tab, and for a viewer that shows them
 * (`windows`) the windows it opens. One of them is in the picture and gets the
 * viewer's input. The others stay as they are, at the viewer's size too, and
 * send no pictures.
 */
class TakeoverStream {
  private readonly flow = new TakeoverFlow();
  private readonly host: TabHost;
  /** The tabs that have been in the picture and are open. */
  private readonly taken = new Map<string, TakenTab>();
  private shown?: TakenTab;
  /** The tabs that were shown, the last one last: where the picture goes when one closes. The tab itself comes first,
   * also for a viewer that comes back to one of its windows. */
  private order: string[];
  /** Tabs that ended when they were to be shown: the picture doesn't go there again by itself. */
  private readonly failed = new Set<string>();
  private windows?: OpenedWindows;
  private configuration!: TakeoverConfiguration;
  private pressedAt = 0;
  private paused = false;
  private stopped = false;
  /** What the viewer was told last. */
  private told?: TakeoverTabState;
  /** Set while nothing is left to show but a window that is on its way: how the takeover ends without it. */
  private awaits?: { end(): void; timer: ReturnType<typeof setTimeout> };

  constructor(
    readonly streamId: string,
    readonly tabId: string,
    private readonly link: StreamLink,
    private readonly chromeOfTab: (tabId: string) => SessionChrome | undefined,
    /** The viewer shows the windows the tab opens, and showed this one before; null: only the tab, as ever. */
    private readonly follows: { shown: string | null } | null,
  ) {
    this.order = [tabId];
    this.host = {
      flow: this.flow,
      linger: link.linger,
      reclaim: link.reclaim,
      log: link.log,
      picture: (tab, size, image) => {
        if (tab !== this.shown) return false;
        const header = { streamId, frame: this.flow.next, ...size, ...(follows ? { window: tab.tabId } : {}) };
        if (!link.binary(encodeTakeoverFrame(header, image))) return false;
        this.flow.advance();
        return true;
      },
      told: () => this.report(),
      ended: (tab, code, text) => this.ended(tab, code, text),
    };
  }

  get shownTabId(): string | undefined {
    return this.shown?.tabId;
  }

  async start(configuration: TakeoverConfiguration): Promise<void> {
    this.configuration = configuration;
    if (this.follows) await this.follow().catch((error) => this.link.log(`A takeover starts without knowing the windows its tab opened: ${message(error)}`));
    if (this.stopped) return;
    const before = this.follows?.shown;
    this.show(before && before !== this.tabId && this.windows?.adopt(before) ? before : this.tabId);
  }

  /** Finds the windows the tab has opened, and hears of those that it opens from now on. */
  private async follow(): Promise<void> {
    const runtime = this.chromeOfTab(this.tabId)?.runtime, target = runtime?.targetOfTab(this.tabId);
    if (!runtime || !target) return;
    const windows = new OpenedWindows(runtime, this.tabId, target, {
      opened: (tabId) => this.show(tabId),
      went: (tabId) => {
        if (Date.now() - this.pressedAt < ANSWERS_WITHIN_MS) this.show(tabId);
      },
      changed: () => {
        // The window that was awaited closed without a page, as a download's does.
        if (this.awaits && !windows.coming) this.awaits.end();
        else this.report();
      },
    });
    this.windows = windows;
    await withTimeout(windows.start(), WINDOWS_WAIT_MS);
  }

  private show(tabId: string): void {
    if (this.stopped || this.shown?.tabId === tabId) return;
    this.link.shows(this, tabId);
    clearTimeout(this.awaits?.timer);
    this.awaits = undefined;
    this.shown?.hide();
    this.order = [...this.order.filter((id) => id !== tabId), tabId];
    const known = this.taken.get(tabId);
    const window = this.windows?.list(tabId).find((entry) => entry.tabId === tabId);
    const tab = known ?? new TakenTab(tabId, this.host, this.chromeOfTab, tabId !== this.tabId && window ? opening(window) : null);
    this.shown = tab;
    if (known) {
      tab.configure(this.configuration);
      if (!this.paused) tab.resume();
    } else {
      this.taken.set(tabId, tab);
      if (this.paused) tab.pause();
      void tab.start(this.configuration);
    }
    this.report();
  }

  /** The tab in the picture, or one behind it, ended by itself. */
  private ended(tab: TakenTab, code: string, text: string): void {
    if (this.stopped) return;
    this.taken.delete(tab.tabId);
    // Everything on a connection to Chrome ends with it.
    if (code === "browser_reconnected") return this.stop(code, text);
    if (tab !== this.shown) return this.report();
    this.failed.add(tab.tabId);
    const open = this.windows?.list(tab.tabId).map(({ tabId }) => tabId).filter((tabId) => !this.failed.has(tabId)) ?? [];
    const next = this.order.filter((tabId) => open.includes(tabId)).at(-1) ?? open.at(-1);
    this.shown = undefined;
    if (next) this.show(next);
    else this.waitForWindow(() => this.stop(code, text));
  }
  /** Nothing is open to show. A tab may close right after it opened a window: that one is shown as soon as it has a page.
   * Until then the last picture stays, with the news that a window opens. */
  private waitForWindow(end: () => void): void {
    if (!this.windows?.coming) return end();
    this.awaits = { end, timer: setTimeout(end, COMES_WITHIN_MS) };
    const { told } = this;
    if (told?.windows) this.tell({ ...told, dialog: null, passkey: null, httpAuth: null, editable: false, windows: { ...told.windows, opening: true } });
  }

  /** Tells the viewer what is shown, once it is known and whenever it changed. */
  private report(): void {
    const { shown, windows } = this, state = shown?.current;
    if (this.stopped || !shown || !state) return;
    // Chrome says of a window it lists when it goes elsewhere, not when its title changes: those shown once are read.
    const open = windows?.list(shown.tabId).map((window) => {
      const read = this.taken.get(window.tabId)?.current;
      return read ? { ...window, title: read.title.slice(0, 300), url: read.url.slice(0, 2_000) } : window;
    });
    // A dialog, or a site's sign-in, holds up every page of its site: one of a window behind is told all the same.
    const behind = [...this.taken.values()].flatMap(({ current }) => (current && current !== state ? [current] : []));
    this.tell({
      ...state,
      dialog: state.dialog ?? behind.find(({ dialog }) => dialog)?.dialog ?? null,
      httpAuth: state.httpAuth ?? behind.find(({ httpAuth }) => httpAuth)?.httpAuth ?? null,
      ...(windows && open ? { windows: { shown: shown.tabId, open, opening: windows.opening } } : {}),
    });
  }
  private tell(state: TakeoverTabState): void {
    if (this.told && JSON.stringify(state) === JSON.stringify(this.told)) return;
    this.link.text({ type: this.told ? "state" : "started", streamId: this.streamId, state });
    this.told = state;
  }

  configure(configuration: TakeoverConfiguration): void {
    this.configuration = configuration;
    this.shown?.configure(configuration);
  }
  pause(): void {
    this.paused = true;
    this.shown?.pause();
  }
  resume(): void {
    this.paused = false;
    this.shown?.resume();
  }
  ack(frame: number): void {
    this.flow.acknowledge(frame);
    this.shown?.acknowledged();
  }
  /** `window`: the one the user saw. By the time their click arrives, another may be shown. */
  input(event: TakeoverInput, window?: string): void {
    if ((event.kind === "mouse" || event.kind === "key") && event.type !== "move") this.pressedAt = Date.now();
    (window === undefined ? this.shown : this.taken.get(window))?.input(event);
  }
  dialog(answer: Parameters<TakenTab["dialog"]>[0]): void {
    const { dialogId } = answer;
    const asks = [...this.taken.values()].find(({ current }) => [current?.dialog, current?.passkey, current?.httpAuth].some((open) => open?.dialogId === dialogId));
    void (asks ?? this.shown)?.dialog(answer);
  }
  /** The user chose a window, or closes one. The tab itself stays: an agent may need it. */
  window(tabId: string, action: "show" | "close"): void {
    if (!this.windows?.has(tabId)) return;
    if (action === "show") {
      this.failed.delete(tabId);
      return this.show(tabId);
    }
    if (tabId !== this.tabId) void this.chromeOfTab(tabId)?.runtime.closeWindow(tabId).catch((error) => this.link.log(`A takeover could not close a window: ${message(error)}`));
  }

  /** Ends the stream. `text` tells the viewer, for an end the browser decided. */
  stop(reason: string, text?: string): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.awaits?.timer);
    this.windows?.stop();
    for (const tab of this.taken.values()) tab.stop();
    if (text !== undefined) this.link.text({ type: "stopped", streamId: this.streamId, code: reason, message: text.slice(0, 1_000) });
    this.link.ended(this);
  }
}

/** The takeover channel: one socket to the web runtime for every tab taken over. */
export function startBrowserTakeoverChannel(options: BrowserTakeoverOptions) {
  const log = options.log ?? ((line: string) => process.stdout.write(`${BROWSER_LOG} ${line}\n`));
  let stopped = false;
  const streams = new Map<string, TakeoverStream>();
  const lingering = new Map<string, { runtime: BrowserRuntime; viewport: TakeoverViewport; timer: ReturnType<typeof setTimeout> }>();
  /** Layouts on their way back that the stop waits for. */
  const returning: Promise<unknown>[] = [];
  const restore = (tabId: string, runtime: BrowserRuntime) => {
    const within = stopped ? VIEWPORT_RETURN_ON_STOP_MS : VIEWPORT_RETURN_MS;
    const returned = withTimeout(runtime.takeoverViewport(tabId, null, within), within).catch(() => undefined);
    if (stopped) returning.push(returned);
  };
  const channel = startTakeoverChannel({
    url: options.url,
    credential: options.credential,
    version: options.version,
    capabilities: [BROWSER_TAKEOVER_CAPABILITY, BROWSER_TAKEOVER_WINDOWS_CAPABILITY],
    handle,
    // The viewers' sockets ended with this one: so do their streams.
    lost() {
      for (const stream of [...streams.values()]) stream.stop("server_disconnected");
    },
    log,
    announcement: "Remote takeover is available: open a tab link in the app to see and use a tab from any device.",
    connect: options.connect,
    backoffMs: options.backoffMs,
  });

  const link: StreamLink = {
    text: (frame) => channel.text(frame),
    binary: (bytes) => channel.binary(bytes),
    ended(stream) {
      if (streams.get(stream.streamId) === stream) streams.delete(stream.streamId);
    },
    shows(stream, tabId) {
      // A window of this takeover that has a takeover of its own as well: the newest one has it.
      for (const other of [...streams.values()]) if (other !== stream && other.shownTabId === tabId) other.stop("replaced", TAKEN_ELSEWHERE);
    },
    linger(tabId, runtime, viewport) {
      clearTimeout(lingering.get(tabId)?.timer);
      lingering.delete(tabId);
      if (stopped) return restore(tabId, runtime);
      lingering.set(tabId, {
        runtime,
        viewport,
        timer: setTimeout(() => {
          lingering.delete(tabId);
          restore(tabId, runtime);
        }, VIEWPORT_LINGER_MS),
      });
    },
    reclaim(tabId, runtime) {
      const entry = lingering.get(tabId);
      if (!entry) return null;
      clearTimeout(entry.timer);
      lingering.delete(tabId);
      // A replaced connection's override went with it.
      return entry.runtime === runtime ? entry.viewport : null;
    },
    log,
  };

  function handle(received: unknown) {
    const frame = ServerToBrowserTakeoverFrame.safeParse(received);
    if (!frame.success) return;
    const event = frame.data;
    if (event.type === "hello" || event.type === "ping") return;
    if (event.type === "start") {
      if (streams.has(event.streamId)) return;
      // One viewer per tab; the server ends the other first, this is the backstop.
      for (const other of [...streams.values()]) if (other.tabId === event.tabId) other.stop("replaced");
      if (streams.size >= TAKEOVER_MAX_STREAMS)
        return link.text({
          type: "stopped",
          streamId: event.streamId,
          code: "takeover_limit",
          message: `This browser streams at most ${TAKEOVER_MAX_STREAMS} tabs at once. End another takeover first.`,
        });
      const stream = new TakeoverStream(event.streamId, event.tabId, link, options.chromeOfTab, event.windows ?? null);
      streams.set(event.streamId, stream);
      void stream.start(event.configuration);
      return;
    }
    const stream = streams.get(event.streamId);
    if (!stream) return;
    switch (event.type) {
      case "configure":
        return stream.configure(event.configuration);
      case "pause":
        return stream.pause();
      case "resume":
        return stream.resume();
      case "ack":
        return stream.ack(event.frame);
      case "input":
        return stream.input(event.event, event.window);
      case "window":
        return stream.window(event.tabId, event.action);
      case "dialog":
        return stream.dialog(event);
      case "stop":
        return stream.stop(event.reason);
    }
  }

  return {
    /** Tabs taken over now, each as its link names it. */
    tabs: () => [...streams.values()].map((stream) => stream.tabId),
    async close() {
      stopped = true;
      // Fitted layouts go back now, not after their linger: those of the tabs taken over as their streams stop.
      for (const stream of [...streams.values()]) stream.stop("browser_stopping");
      for (const [tabId, entry] of [...lingering]) {
        clearTimeout(entry.timer);
        lingering.delete(tabId);
        restore(tabId, entry.runtime);
      }
      // Before the connection to Chrome ends: a call it left open would hold this process until its time is over.
      await Promise.all(returning);
      channel.close("browser stopping");
    },
  };
}
