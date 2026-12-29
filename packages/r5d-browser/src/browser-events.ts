import type { CDPSession, Dialog, Download, ElementHandle, Page, Request, Response, WebError } from "playwright-core";
import { BrowserActionTimeout } from "./browser-action-deadline";
import { HTTP_AUTH_DIALOG, hasHttpAuthCredentials, httpAuthSecretNames } from "@ricsam/r5d-api/browser-http-auth-input";
import { BrowserDispatchRefusal } from "./browser-refusal";
import { parseSecretOrigin } from "@ricsam/r5d-api/browser-secret-input";
import type { NavigationState, NavigationWait } from "./browser-tab-health";
import { wakeEventUrl, type BrowserWakeEvent } from "./browser-wake-events";
import { diagnosticText, diagnosticUrl } from "./diagnostic-redaction";
import { boundStacks, consoleDiagnostic, pageErrorDiagnostic } from "./diagnostic-stacks";
import { pageAddress } from "./page-address";
import { MAX_PASSKEY_REQUESTS, parsePasskeyReport, PASSKEY_PROMPT_RECOVERY, passkeyGuardSource, type PasskeyRequest } from "./passkey-guard";
import { BROWSER_COMMAND } from "./log-prefix";

const CAPACITY = 200,
  RETENTION_MS = 10 * 60_000;
/** A passkey prompt counts as shown once its request stayed pending this long:
 * Chrome rejects some requests at once, without a prompt. */
const PASSKEY_ANNOUNCE_MS = 300;
/** Longest wait for a cancelled passkey request to settle. */
const PASSKEY_CANCEL_MS = 2_000;
/** Longest wait, after an input action, for the page's passkey reports to arrive. */
const PASSKEY_FLUSH_MS = 250;
/** The isolated world passkey requests are cancelled from, so page scripts cannot intercept the cancellation. */
const PASSKEY_WORLD = "__r5d_passkey__";
/** Longest wait for Chrome to acknowledge the document interception that
 * reports HTTP sign-ins. It runs in the browser process. */
const HTTP_AUTH_ENABLE_MS = 1_500;
/** Longest wait, after an HTTP sign-in was answered, for the server's answer:
 * the page's response, or the same challenge again for rejected credentials. */
const HTTP_AUTH_OUTCOME_MS = 5_000;
/** The longest realm an HTTP sign-in reports: the server's own text. */
const MAX_HTTP_AUTH_REALM = 200;
/** Longest wait, after Playwright reports a JavaScript dialog, for the page's
 * events session to say which frame opened it (Page.javascriptDialogOpening),
 * and so its origin: Playwright's Dialog does not say, and Chrome tells that
 * session just after Playwright's own. */
const DIALOG_ORIGIN_WAIT_MS = 1_000;
/** Longest wait, after the dialogs that held an action were answered, for the
 * page to finish the script that opened them, as Playwright's own ref actions
 * wait for a busy page. */
const DIALOG_SCRIPT_WAIT_MS = 5_000;
/** How to answer an open HTTP sign-in. */
export const HTTP_AUTH_RECOVERY =
  'Answer it with browser_handle_dialog and its dialogId: decision "accept" with usernameEnvName and passwordEnvName (the names of the project or account secrets that hold the username and the password, never the values) and expectedOrigin (the exact origin the user authorized them for) signs in; "dismiss" cancels the sign-in, and the tab shows the site\'s 401 response. Without such secrets, link the tab so that the user signs in: in a remote takeover, the app shows the sign-in. Other actions on this tab are refused until the sign-in is answered.';
const HTTP_AUTH_REJECTED_RECOVERY =
  "The site rejected these credentials and asks again: check that the secrets hold this site's username and password, or ask the user which secrets to use. Answer the new sign-in (its dialogId is in httpAuth) or dismiss it; do not repeat the same credentials.";
type Event = { sequence: number; eventId: string; timestamp: string; kind: string; actionId?: string; [key: string]: unknown };
/** A wake event of this page, before its tab id is known. */
export type PageWakeEvent = DistributiveOmit<BrowserWakeEvent, "tabId">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Pending = { actionId: string; result: Promise<Record<string, unknown>>; settled: boolean; cancel: () => void; release: () => void };
/** The passkey prompt Chrome shows for a tab: its pending requests by
 * `<executionContextId>:<id>`, the dialog event that stands for them, and
 * whether it stayed open PASSKEY_ANNOUNCE_MS. */
type PasskeyState = {
  event: Event;
  request: PasskeyRequest;
  origin: string;
  openedAt: number;
  requests: Map<string, PasskeyRequest>;
  announced: boolean;
  /** A result told the agent what the prompt means; later ones only name it. */
  explained?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  cancelledBy?: "agent" | "user";
};
/** The passkey prompt Chrome shows for a tab, as results and events report it.
 * Its dialogId is the browser_events dialog event's. */
export type PasskeyPrompt = { dialogId: string; type: "passkey"; request: PasskeyRequest; origin: string; state: "open"; openedAt: string };

/** The authentication schemes whose sign-ins r5d answers: the ones
 * Chrome's own prompt asks a username and password for. */
export type HttpAuthScheme = "basic" | "digest";
/** An HTTP sign-in a server asks for, as results and events report
 * it: Chrome holds the page's navigation until it is answered. Its dialogId
 * is the browser_events dialog event's. `origin` is the server that asks, the
 * one its credentials go to; `realm` is that server's own text. */
export type HttpAuthPrompt = {
  dialogId: string;
  type: typeof HTTP_AUTH_DIALOG;
  origin: string;
  realm: string;
  scheme: HttpAuthScheme;
  url: string;
  frame: "main" | "iframe";
  attempt: number;
  state: "open";
  openedAt: string;
};
/** The username and password of one admitted sign-in, released by the
 * server. Used for one CDP call; never kept, logged or returned. */
export type CredentialsRelease = { username: string; password: string } | { refused: { code: string; detail?: string } };
/** Asks the server for the secrets of the handle_dialog action being executed:
 * it releases them once, to this browser, for a sign-in at this origin. */
export type CredentialsReveal = (request: { expectedOrigin: string }) => Promise<CredentialsRelease>;
/** One HTTP sign-in whose request Chrome holds: the Fetch interception that
 * paused it, its frame, and the dialog event that stands for it. */
type HttpAuthState = {
  event: Event;
  requestId: string;
  frameId: string;
  main: boolean;
  /** The request's whole address, only to recognize its outcome: never reported. */
  url: string;
  origin: string;
  realm: string;
  scheme: HttpAuthScheme;
  attempt: number;
  /** Its secrets are being released: a second answer waits for the first. */
  answering?: boolean;
};
/** What became of an answered sign-in's request. */
type HttpAuthOutcome = { kind: "rejected"; next: HttpAuthState } | { kind: "answered"; status: number } | { kind: "failed" } | { kind: "pending" };

const PLAYWRIGHT_PROTOCOL_LOG = () => /\*|pw:protocol/.test(process.env.DEBUG ?? "");
/** A sign-in's answer refused before anything reached Chrome. */
const signInRefusal = (code: string, message: string, details: Record<string, unknown> = {}) =>
  new BrowserDispatchRefusal(code, `${message} Nothing was sent to the site.`, details);

/** Whether a request loads a new document into the page's main frame. */
function mainFrameNavigation(page: Page, request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame() === page.mainFrame();
  } catch {
    return false; // A service worker's request has no frame.
  }
}

/** Page-only diagnostics. Never collects headers, request bodies or response bodies.
 * Download/chooser handles stay local and are addressed by opaque event ids. */
export class BrowserPageEvents {
  private sequence = 0;
  private entries: Event[] = [];
  private listeners = new Set<() => void>();
  private changes = new Set<() => void>();
  private requests = new WeakMap<Request, { started: number; url: string; actionId?: string; status?: number }>();
  private choosers = new Map<string, { element: ElementHandle; event: Event; document: number }>();
  private downloads = new Map<string, Download>();
  private assets = new Map<string, { response: Response; size: number; mimeType: string; url: string; document: number }>();
  private dialog?: { value: Dialog; event: Event; loading?: { frame: string; stoppedAt: number; wasLoading: boolean } };
  private dialogOrigin?: string;
  private dialogFrame?: string;
  private stoppedFrames = new Map<string, number>();
  private loadingFrames = new Set<string>();
  private dialogStoppedAt = 0;
  private dialogWasLoading = false;
  /** A JavaScript dialog Playwright reported before the events session said
   * where it opened: reported once it does, or after DIALOG_ORIGIN_WAIT_MS. */
  private dialogArriving?: { value: Dialog; timer: ReturnType<typeof setTimeout> };
  /** When Playwright reported the tab's latest JavaScript dialog, and that
   * dialog's event once it is reported: its type, and how it was answered. */
  private dialogOpenedAt = 0;
  private lastDialog?: Event;
  private closed = false;
  private cdp?: CDPSession;
  readonly ready: Promise<void>;
  /** This page's events session, attached when the page is tracked. Only a
   * session attached before a renderer froze can interrupt its script. */
  readonly session: Promise<CDPSession | undefined>;
  /** The page's CDP target ID. The browser process answers it, so a renderer
   * stuck in a script cannot delay it. Undefined once the page closed. */
  readonly targetId: Promise<string | undefined>;
  private pending?: Pending;
  private currentAction?: string;
  private recentAction?: { id: string; at: number };
  /** The main frame's navigation while it waits for its response. */
  private navigation?: NavigationWait & { request: Request };
  /** When the main frame's last navigation stopped waiting for its response. */
  private navigationSettledAt = 0;
  /** The passkey prompt Chrome shows for this tab, while its requests are pending. */
  private passkey?: PasskeyState;
  /** Frames of the page's main-world execution contexts, to cancel a context's
   * passkey requests from an isolated world in its frame. */
  private readonly contextFrames = new Map<number, string>();
  private readonly passkeyBinding = `__r5dPasskey${crypto.randomUUID().replaceAll("-", "")}`;
  private readonly passkeyCancel = `r5d-passkey-cancel-${crypto.randomUUID()}`;
  private consoleRelease?: ReturnType<typeof setTimeout>;
  /** The HTTP sign-ins servers asked for whose requests Chrome holds, by
   * Fetch interception ID. */
  private readonly httpAuth = new Map<string, HttpAuthState>();
  /** How often each request was challenged, for `attempt`. Bounded. */
  private readonly httpAuthAttempts = new Map<string, number>();
  /** Answered sign-ins whose server answer is awaited, by interception ID. */
  private readonly httpAuthWaits = new Map<string, { url: string; frameId: string; resolve: (outcome: HttpAuthOutcome) => void }>();
  /** The main frame's CDP ID: the page's target ID. */
  private mainFrameId?: string;
  /** When an agent's action last started in this tab. */
  private actionStartedAt = 0;
  document = 0;
  constructor(
    readonly page: Page,
    /** Receives the dialogs, file choosers, finished downloads and main-frame
     * navigations that can wake a waiting agent. */
    private readonly wake?: (event: PageWakeEvent) => void,
    /** False (`r5d-browser start --no-passkey-detection`): no passkey script in
     * the page, and no passkey prompt is ever reported. */
    private readonly passkeyDetection = true,
    /** Whether r5d answers a sign-in that a server asks for in this tab
     * now: otherwise Chrome shows its own prompt, as without r5d. Without
     * it, documents are not intercepted and Chrome always does. */
    private readonly holdHttpAuth?: () => boolean,
  ) {
    this.session = page
      .context()
      .newCDPSession(page)
      .catch(() => undefined);
    this.targetId = this.session
      .then(async (cdp) => (cdp ? (await cdp.send("Target.getTargetInfo")).targetInfo.targetId : undefined))
      .catch(() => undefined);
    // A page target's main frame has the target's ID.
    void this.targetId.then((targetId) => {
      this.mainFrameId = targetId;
    });
    this.ready = this.session
      .then(async (cdp) => {
        if (!cdp) return;
        this.cdp = cdp;
        cdp.on("Page.frameStartedLoading", ({ frameId }) => this.loadingFrames.add(frameId));
        cdp.on("Page.frameStoppedLoading", ({ frameId }) => {
          this.loadingFrames.delete(frameId);
          this.stoppedFrames.set(frameId, (this.stoppedFrames.get(frameId) ?? 0) + 1);
          for (const changed of this.changes) changed();
        });
        cdp.on("Page.frameDetached", ({ frameId }) => {
          this.stoppedFrames.delete(frameId);
          this.loadingFrames.delete(frameId);
          // A removed frame takes its navigation, and its sign-in, with it.
          this.closeHttpAuthOfFrame(frameId, "frame_removed");
        });
        // A new document in the main frame ends the passkey requests of the one
        // before (Chrome closes its prompt). Same-document navigations keep them.
        // A new document in a frame also ends the navigation its sign-in held.
        cdp.on("Page.frameNavigated", ({ frame }) => {
          if (!frame.parentId) this.closePasskey("navigated");
          this.closeHttpAuthOfFrame(frame.id, "navigated");
        });
        cdp.on("Page.javascriptDialogOpening", ({ url, frameId }) => {
          this.dialogFrame = frameId;
          this.dialogStoppedAt = this.stoppedFrames.get(frameId) ?? 0;
          this.dialogWasLoading = this.loadingFrames.has(frameId);
          this.dialogOrigin = this.origin(url);
          if (this.dialogArriving) this.reportArrivingDialog();
          // Reported without its origin: this came later than DIALOG_ORIGIN_WAIT_MS.
          else if (this.dialog) {
            this.dialog.event.origin = this.dialogOrigin;
            this.dialog.loading = frameId
              ? { frame: frameId, stoppedAt: this.dialogStoppedAt, wasLoading: this.dialogWasLoading }
              : undefined;
          }
        });
        cdp.on("Page.javascriptDialogClosed", (event) => {
          // One whose opening this session missed is reported, then closed.
          this.reportArrivingDialog();
          this.dialogOrigin = undefined;
          this.dialogFrame = undefined;
          this.dialogWasLoading = false;
          const current = this.dialog;
          if (!current) return;
          current.event.state = event.result ? "accepted" : "dismissed";
          this.record("dialog", {
            dialogId: current.event.eventId,
            state: current.event.state,
            handledBy: current.event.handledBy ?? "browser",
            actionId: current.event.actionId,
          });
          this.dialog = undefined;
          this.notify();
        });
        // A modal can itself delay Page.enable. Do not prevent the dialog tools
        // from connecting while waiting for its acknowledgement.
        void cdp.send("Page.enable").catch(() => undefined);
        if (this.passkeyDetection) this.watchPasskeys(cdp);
        // The browser process answers this one: the first navigation of a new
        // tab waits for it, so that its sign-in is reported too.
        if (this.holdHttpAuth) await this.watchHttpAuth(cdp);
      })
      .catch(() => undefined);
    page.on("console", (m) => this.record("console", consoleDiagnostic(m.type(), m.text(), m.location())));
    // Page errors arrive through pageError(): the context's `weberror` carries
    // the throw site beside the Error, and Page's `pageerror` drops it.
    page.on("request", (r) => {
      this.requests.set(r, { started: Date.now(), url: diagnosticUrl(r.url()), actionId: this.actionId() });
      // A redirect's next request, or another navigation, replaces the one before.
      if (mainFrameNavigation(page, r)) this.navigation = { request: r, url: pageAddress(r.url()), since: Date.now() };
    });
    page.on("requestfailed", (r) => {
      this.navigationAnswered(r);
      this.httpAuthRequestEnded(r, null);
      this.requestFinished(r, { failed: true, error: diagnosticText(r.failure()?.errorText ?? "request_failed") });
    });
    page.on("requestfinished", (r) => {
      this.navigationAnswered(r);
      const status = this.requests.get(r)?.status;
      this.requestFinished(r, { status, failed: (status ?? 0) >= 400 });
    });
    page.on("crash", () => {
      this.navigationAnswered();
      // The crashed renderer took its passkey requests, and Chrome its prompt, with it.
      this.closePasskey("crashed");
    });
    page.on("response", (response) => {
      this.navigationAnswered(response.request());
      this.httpAuthRequestEnded(response.request(), response.status());
      const request = this.requests.get(response.request());
      if (request) request.status = response.status();
      // Retain handles only. Explicit export is the sole place response bytes are read.
      const headers = response.headers(),
        size = Number(headers["content-length"]),
        mimeType = headers["content-type"] ?? "";
      if (
        !response.ok() ||
        (headers["content-encoding"] && headers["content-encoding"] !== "identity") ||
        !/^(image\/|font\/|text\/css)/i.test(mimeType) ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > 8 * 1024 * 1024
      )
        return;
      const id = crypto.randomUUID();
      this.assets.set(id, { response, size, mimeType, url: diagnosticUrl(response.url()), document: this.document });
      if (this.assets.size > 100) this.assets.delete(this.assets.keys().next().value!);
    });
    // Which frame opened a dialog, and so its origin, comes in the events
    // session's Page.javascriptDialogOpening, usually just after this event:
    // the dialog is reported once it came, so that results and events name it.
    page.on("dialog", (value) => {
      this.dialogOpenedAt = Date.now();
      this.reportArrivingDialog(); // one before it that was never placed
      // It came first, or there is no events session to wait for.
      if (this.dialogOrigin !== undefined || !this.cdp) return this.reportDialog(value);
      this.dialogArriving = { value, timer: setTimeout(() => this.reportArrivingDialog(), DIALOG_ORIGIN_WAIT_MS) };
      this.notify();
    });
    page.on("filechooser", (chooser) => {
      const event = this.record("chooser", { multiple: chooser.isMultiple(), state: "open", document: this.document });
      this.choosers.set(event.eventId, { element: chooser.element(), event, document: this.document });
      this.wake?.({ kind: "chooser", eventId: event.eventId, multiple: chooser.isMultiple() });
      if (this.choosers.size > 20) {
        const id = this.choosers.keys().next().value!;
        void this.choosers
          .get(id)!
          .element.dispose()
          .catch(() => undefined);
        this.choosers.delete(id);
      }
    });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      this.document++;
      this.assets.clear();
      this.clearChoosers();
      const event = this.record("navigation", { url: diagnosticUrl(frame.url()), document: this.document });
      const url = wakeEventUrl(frame.url());
      if (url) this.wake?.({ kind: "navigation", eventId: event.eventId, url });
    });
    page.once("close", () => {
      this.closed = true;
      this.clearChoosers();
      this.assets.clear();
      this.downloads.clear();
      clearTimeout(this.dialogArriving?.timer);
      this.dialogArriving = undefined;
      this.dialog = undefined;
      this.navigation = undefined;
      this.stoppedFrames.clear();
      this.loadingFrames.clear();
      this.closePasskey("closed");
      this.contextFrames.clear();
      // Closing the tab cancelled the navigations its sign-ins held.
      this.httpAuth.clear();
      for (const wait of this.httpAuthWaits.values()) wait.resolve({ kind: "failed" });
      this.httpAuthWaits.clear();
      this.notify();
    });
  }
  private origin(url: string) {
    try {
      return new URL(url).origin;
    } catch {
      return "null";
    }
  }
  /** Records a JavaScript dialog, wakes a waiting agent and tells the pending
   * action that the dialog blocks it. */
  private reportDialog(value: Dialog) {
    const event = this.record("dialog", {
      type: value.type(),
      message: value.message().slice(0, 10000),
      ...(value.type() === "prompt" ? { defaultValue: value.defaultValue().slice(0, 10000) } : {}),
      origin: this.dialogOrigin ?? "unknown",
      state: "open",
    });
    this.wake?.({ kind: "dialog", eventId: event.eventId, dialogType: value.type() });
    this.dialog = {
      value,
      event,
      loading: this.dialogFrame
        ? {
            frame: this.dialogFrame,
            stoppedAt: this.dialogStoppedAt,
            wasLoading: this.dialogWasLoading,
          }
        : undefined,
    };
    this.lastDialog = event;
    for (const listener of this.listeners) listener();
    this.notify();
  }
  /** Reports the dialog that waits for its origin, if one does. */
  private reportArrivingDialog() {
    const arriving = this.dialogArriving;
    if (!arriving) return;
    clearTimeout(arriving.timer);
    this.dialogArriving = undefined;
    this.reportDialog(arriving.value);
  }
  /** Follows this tab's passkey requests (passkey-guard.ts). Runtime is
   * enabled on this session for the binding to reach new documents; like
   * Page.enable, nothing here waits for a page that a modal dialog holds. */
  private watchPasskeys(cdp: CDPSession) {
    cdp.on("Runtime.executionContextCreated", ({ context }) => {
      const aux = context.auxData as { frameId?: unknown; isDefault?: unknown } | undefined;
      if (aux?.isDefault !== true || typeof aux.frameId !== "string") return;
      this.contextFrames.set(context.id, aux.frameId);
      if (this.contextFrames.size > 500) this.contextFrames.delete(this.contextFrames.keys().next().value!);
    });
    cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
      this.contextFrames.delete(executionContextId);
      // A removed or navigated frame takes its requests, and Chrome its prompt, with it.
      const current = this.passkey;
      if (!current) return;
      for (const key of [...current.requests.keys()]) if (key.startsWith(`${executionContextId}:`)) current.requests.delete(key);
      if (!current.requests.size) this.closePasskey("settled");
    });
    cdp.on("Runtime.executionContextsCleared", () => {
      this.contextFrames.clear();
      this.closePasskey("navigated");
    });
    cdp.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
      if (name === this.passkeyBinding) this.passkeyReport(executionContextId, payload);
    });
    // With Runtime on, this session hears every console message and uncaught
    // error too, the ones before it included, and Chrome keeps the objects
    // they carry for it until they are released: nothing here uses them.
    const release = () => {
      this.consoleRelease ??= setTimeout(() => {
        this.consoleRelease = undefined;
        if (!this.page.isClosed()) void cdp.send("Runtime.releaseObjectGroup", { objectGroup: "console" }).catch(() => undefined);
      }, 1_000);
    };
    cdp.on("Runtime.consoleAPICalled", release);
    cdp.on("Runtime.exceptionThrown", release);
    void cdp.send("Runtime.enable").catch(() => undefined);
    // The binding exists before the guard runs, in the current document (runImmediately) and in every new one.
    void cdp.send("Runtime.addBinding", { name: this.passkeyBinding }).catch(() => undefined);
    void cdp
      .send("Page.addScriptToEvaluateOnNewDocument", { source: passkeyGuardSource(this.passkeyBinding, this.passkeyCancel), runImmediately: true })
      .catch(() => undefined);
  }
  private passkeyReport(contextId: number, payload: string) {
    const report = parsePasskeyReport(payload);
    if (!report) return;
    const key = `${contextId}:${report.id}`;
    if (report.state === "closed") {
      const current = this.passkey;
      if (current?.requests.delete(key) && !current.requests.size) this.closePasskey(current.cancelledBy ? "cancelled" : "settled");
      return;
    }
    let current = this.passkey;
    if (!current) {
      const origin = this.origin(this.page.url());
      const event = this.record("dialog", { type: "passkey", request: report.request, origin, state: "open" });
      const opened: PasskeyState = { event, request: report.request, origin, openedAt: Date.now(), requests: new Map(), announced: false };
      opened.timer = setTimeout(() => {
        if (this.passkey !== opened) return;
        opened.announced = true;
        for (const changed of this.changes) changed();
      }, PASSKEY_ANNOUNCE_MS);
      current = this.passkey = opened;
    }
    if (current.requests.size < MAX_PASSKEY_REQUESTS) current.requests.set(key, report.request);
  }
  private closePasskey(reason: "settled" | "cancelled" | "navigated" | "crashed" | "closed") {
    const current = this.passkey;
    if (!current) return;
    this.passkey = undefined;
    clearTimeout(current.timer);
    current.event.state = reason === "cancelled" ? "dismissed" : "closed";
    if (current.cancelledBy) current.event.handledBy = current.cancelledBy;
    if (reason === "closed") for (const changed of this.changes) changed();
    else
      this.record("dialog", {
        dialogId: current.event.eventId,
        type: "passkey",
        state: current.event.state,
        reason,
        ...(current.cancelledBy ? { handledBy: current.cancelledBy } : {}),
      });
  }
  /** The passkey prompt Chrome shows for this tab: its requests are
   * pending, so Chrome drops mouse, keyboard and wheel input to the tab.
   * `shown`: only once it stayed open PASSKEY_ANNOUNCE_MS, for a person. */
  passkeyPrompt(shown = false): PasskeyPrompt | null {
    const current = this.passkey;
    return current && (!shown || current.announced)
      ? { dialogId: current.event.eventId, type: "passkey", request: current.request, origin: current.origin, state: "open", openedAt: current.event.timestamp }
      : null;
  }
  /** Whether a result should explain the open passkey prompt: only the first
   * one that reports it does, so that results read while the user completes
   * it stay short. */
  explainPasskey(): boolean {
    const current = this.passkey;
    if (!current || current.explained) return false;
    current.explained = true;
    return true;
  }
  /** The passkey prompt once its request stayed pending PASSKEY_ANNOUNCE_MS
   * (Chrome rejects some at once, without a prompt, such as `create` from a
   * background tab), or null; waits at most that long. With `afterInput`, it
   * first waits for the reports the page sent while it handled that input:
   * they come on this session, not with the input's acknowledgement. */
  async settledPasskeyPrompt(afterInput = false): Promise<PasskeyPrompt | null> {
    if (!this.passkeyDetection) return null;
    if (afterInput) await this.flushPasskeyReports();
    const current = this.passkey;
    if (current && !current.announced) {
      const remaining = PASSKEY_ANNOUNCE_MS - (Date.now() - current.openedAt);
      if (remaining > 0) await this.passkeyClosed(current, remaining + 10);
    }
    return this.passkeyPrompt();
  }
  /** A round trip to the page's script engine on the session the passkey
   * reports come on, so that every report the page sent before is in. At most
   * PASSKEY_FLUSH_MS, and skipped while a JavaScript dialog holds the page. */
  private async flushPasskeyReports() {
    const cdp = this.cdp;
    if (!cdp || this.dialog || this.page.isClosed()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      cdp.send("Runtime.evaluate", { expression: "0", silent: true }).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PASSKEY_FLUSH_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  /** Cancels the passkey prompt: its requests are aborted from an isolated
   * world in each frame that made one. True once it closed. */
  private async cancelPasskey(handledBy: "agent" | "user"): Promise<boolean> {
    const current = this.passkey,
      cdp = this.cdp;
    if (!current || !cdp) return !current;
    current.cancelledBy = handledBy;
    const frames = new Set<string>();
    for (const key of current.requests.keys()) {
      const frameId = this.contextFrames.get(Number(key.slice(0, key.indexOf(":"))));
      if (frameId) frames.add(frameId);
    }
    const expression = `dispatchEvent(new Event(${JSON.stringify(this.passkeyCancel)}))`;
    // Both calls run in the renderer: a page that stopped answering must not hold the caller.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(
        [...frames].map(async (frameId) => {
          try {
            const world = await cdp.send("Page.createIsolatedWorld", { frameId, worldName: PASSKEY_WORLD });
            await cdp.send("Runtime.evaluate", { contextId: world.executionContextId, expression, silent: true });
          } catch {
            /* The frame went away, and its request with it. */
          }
        }),
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PASSKEY_CANCEL_MS);
      }),
    ]);
    clearTimeout(timer);
    const closed = await this.passkeyClosed(current, PASSKEY_CANCEL_MS);
    if (!closed && this.passkey === current) current.cancelledBy = undefined;
    return closed;
  }
  private passkeyClosed(current: PasskeyState, ms: number): Promise<boolean> {
    if (this.passkey !== current) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.changes.delete(changed);
        resolve(this.passkey !== current);
      };
      const changed = () => {
        if (this.passkey !== current) finish();
      };
      const timer = setTimeout(finish, ms);
      this.changes.add(changed);
    });
  }

  /** Reports the HTTP sign-ins servers ask for. Chrome's own handling
   * cancels a main-frame navigation that gets a challenge, commits a blank
   * page (`net::ERR_INVALID_AUTH_CREDENTIALS`) and shows its prompt over it,
   * where only a person at the Mac can answer it. Instead, document requests
   * pause briefly at their start (each goes on at once, unchanged), which is
   * what lets Chrome hand this session their challenges (`Fetch.authRequired`
   * comes only for requests intercepted at the request stage). A challenge r5d
   * holds keeps its request waiting until it is answered; any other goes to
   * Chrome's own handling (`Default`). Subresources are not intercepted.
   * Closing this session (the client stopping) hands held ones to Chrome. */
  private async watchHttpAuth(cdp: CDPSession) {
    cdp.on("Fetch.requestPaused", ({ requestId }) => this.quietly(() => cdp.send("Fetch.continueRequest", { requestId })));
    cdp.on("Fetch.authRequired", (event) => this.httpAuthRequired(cdp, event));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      cdp
        .send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] })
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, HTTP_AUTH_ENABLE_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  private httpAuthRequired(
    cdp: CDPSession,
    { requestId, request, frameId, resourceType, authChallenge }: { requestId: string; request: { url: string }; frameId: string; resourceType: string; authChallenge: { source?: string; origin: string; scheme: string; realm: string } },
  ) {
    const scheme = String(authChallenge.scheme ?? "").toLowerCase();
    const attempt = (this.httpAuthAttempts.get(requestId) ?? 0) + 1;
    this.httpAuthAttempts.set(requestId, attempt);
    if (this.httpAuthAttempts.size > 200) this.httpAuthAttempts.delete(this.httpAuthAttempts.keys().next().value!);
    // A server's Basic or Digest challenge to a document, which Chrome's own
    // prompt would ask a person for. Proxies (the Mac's own) and other
    // schemes keep Chrome's handling. A request answered with credentials
    // that asks again stays r5d's: its answer waits to hear of it.
    const eligible = authChallenge.source === "Server" && (scheme === "basic" || scheme === "digest") && resourceType === "Document";
    if (!eligible || (attempt === 1 && this.holdHttpAuth?.() !== true)) {
      this.httpAuthWaits.delete(requestId);
      this.quietly(() => cdp.send("Fetch.continueWithAuth", { requestId, authChallengeResponse: { response: "Default" } }));
      return;
    }
    let origin: string;
    try {
      origin = new URL(authChallenge.origin).origin;
    } catch {
      origin = this.origin(request.url);
    }
    // The server's own text, shown as data: no control characters, bounded.
    // eslint-disable-next-line no-control-regex
    const realm = String(authChallenge.realm ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_HTTP_AUTH_REALM);
    const main = frameId === this.mainFrameId;
    // A frame navigates once at a time: a sign-in still open in it belongs to a navigation that was replaced.
    for (const other of [...this.httpAuth.values()]) if (other.frameId === frameId && other.requestId !== requestId) this.closeHttpAuth(other, "closed", "replaced");
    const event = this.record("dialog", { type: HTTP_AUTH_DIALOG, origin, realm, scheme, url: diagnosticUrl(request.url), frame: main ? "main" : "iframe", attempt, state: "open" });
    const state: HttpAuthState = { event, requestId, frameId, main, url: request.url, origin, realm, scheme: scheme as HttpAuthScheme, attempt };
    this.httpAuth.set(requestId, state);
    this.wake?.({ kind: "dialog", eventId: event.eventId, dialogType: HTTP_AUTH_DIALOG, origin });
    // The answer that sent rejected credentials hears of the new challenge.
    const waiting = this.httpAuthWaits.get(requestId);
    if (waiting) {
      this.httpAuthWaits.delete(requestId);
      waiting.resolve({ kind: "rejected", next: state });
    }
    // An action waiting for this navigation ends: the sign-in holds it.
    for (const listener of this.listeners) listener();
  }
  /** A CDP call an event handler makes: whatever it throws, at once or later,
   * is dropped, so that no event can end the client. */
  private quietly(call: () => Promise<unknown>) {
    try {
      void call().catch(() => undefined);
    } catch {
      /* A replaced connection's session: its requests went to Chrome's own handling. */
    }
  }
  /** Answers a held challenge. False when Chrome no longer has its request
   * (the navigation was replaced or stopped): nothing was answered. An
   * action's deadline still ends the action. */
  private async continueHttpAuth(
    cdp: CDPSession,
    requestId: string,
    authChallengeResponse: { response: "Default" | "CancelAuth" } | { response: "ProvideCredentials"; username: string; password: string },
  ): Promise<boolean> {
    try {
      await cdp.send("Fetch.continueWithAuth", { requestId, authChallengeResponse });
      return true;
    } catch (error) {
      if (error instanceof BrowserActionTimeout) throw error;
      return false;
    }
  }
  /** A sign-in is no longer open: answered, or its request is gone. Returns
   * the closing event it recorded. */
  private closeHttpAuth(state: HttpAuthState, outcome: "accepted" | "dismissed" | "closed", reason: string, handledBy?: "agent" | "user"): Event | undefined {
    if (this.httpAuth.get(state.requestId) !== state) return undefined;
    this.httpAuth.delete(state.requestId);
    state.event.state = outcome;
    if (handledBy) state.event.handledBy = handledBy;
    return this.record("dialog", { dialogId: state.event.eventId, type: HTTP_AUTH_DIALOG, state: outcome, reason, ...(handledBy ? { handledBy } : {}) });
  }
  private closeHttpAuthOfFrame(frameId: string, reason: string) {
    for (const state of [...this.httpAuth.values()]) if (state.frameId === frameId) this.closeHttpAuth(state, "closed", reason);
    for (const [requestId, wait] of [...this.httpAuthWaits])
      if (wait.frameId === frameId) {
        // The answered navigation committed its document: the server answered it.
        this.httpAuthWaits.delete(requestId);
        wait.resolve({ kind: "pending" });
      }
  }
  /** A navigation's request got its response or failed: an answered sign-in
   * learns its outcome, and one still held whose navigation was stopped or
   * replaced (`requestfailed`) closes. */
  private httpAuthRequestEnded(request: Request, status: number | null) {
    if ((!this.httpAuth.size && !this.httpAuthWaits.size) || !request.isNavigationRequest()) return;
    const url = request.url();
    for (const [requestId, wait] of this.httpAuthWaits)
      if (wait.url === url) {
        this.httpAuthWaits.delete(requestId);
        wait.resolve(status === null ? { kind: "failed" } : { kind: "answered", status });
        return;
      }
    if (status === null) for (const state of [...this.httpAuth.values()]) if (state.url === url) this.closeHttpAuth(state, "closed", "aborted");
  }
  /** The first sign-in still open in this tab, if any. */
  private openHttpAuth(): HttpAuthState | undefined {
    return this.httpAuth.values().next().value;
  }
  private httpAuthPromptOf(state: HttpAuthState): HttpAuthPrompt {
    return {
      dialogId: state.event.eventId,
      type: HTTP_AUTH_DIALOG,
      origin: state.origin,
      realm: state.realm,
      scheme: state.scheme,
      url: String(state.event.url),
      frame: state.main ? "main" : "iframe",
      attempt: state.attempt,
      state: "open",
      openedAt: state.event.timestamp,
    };
  }
  /** The HTTP sign-in this tab waits for: a server asked for a
   * username and password, and Chrome holds the navigation until it is
   * answered. Null when none is open. */
  httpAuthPrompt(): HttpAuthPrompt | null {
    const state = this.openHttpAuth();
    return state ? this.httpAuthPromptOf(state) : null;
  }
  /** What an action that a sign-in interrupted returns. */
  private httpAuthRequiredResult(state: HttpAuthState, actionId: string) {
    const realm = state.realm ? `, realm "${state.realm}"` : "";
    return {
      code: "http_auth_required",
      note: `${state.origin} asks for a username and password (HTTP ${state.scheme === "digest" ? "Digest" : "Basic"} sign-in${realm}${state.main ? "" : ", in an iframe"})${state.attempt > 1 ? ", again after rejected credentials" : ""}. Chrome holds the navigation until the sign-in is answered.`,
      dispatch: { status: "blocked", actionId, code: "http_auth_required" },
      httpAuth: this.httpAuthPromptOf(state),
      recovery: HTTP_AUTH_RECOVERY,
    };
  }
  /** Hands this tab's open sign-ins to Chrome, which shows its own prompt for
   * them: the user brought the tab to the front on the Mac. */
  async handHttpAuthToChrome(reason = "handed_to_chrome"): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    for (const state of [...this.httpAuth.values()]) {
      this.closeHttpAuth(state, "closed", reason);
      await this.continueHttpAuth(cdp, state.requestId, { response: "Default" });
    }
  }
  /** Whether an agent's action runs in this tab or started a moment ago, and
   * when one last started: r5d answers HTTP sign-ins for it. */
  agentActivity(): { acting: boolean; startedAt: number } {
    return { acting: !!this.actionId(), startedAt: this.actionStartedAt };
  }
  /** Answers an HTTP sign-in: `dismiss` cancels it (Chrome then shows
   * the server's 401 response), `accept` sends a username and password. An
   * agent's come from the secrets the action names, released by the server for
   * this one action after the checks here; a takeover's (`typed`) are what the
   * user typed. Either is used for one CDP call and then dropped: never kept,
   * logged or returned. */
  private async answerHttpAuth(
    state: HttpAuthState,
    input: Record<string, unknown>,
    handledBy: "agent" | "user",
    options: { reveal?: CredentialsReveal; typed?: { username: string; password: string } },
  ): Promise<Record<string, unknown>> {
    const cdp = this.cdp;
    const prompt = this.httpAuthPromptOf(state);
    if (!cdp || this.httpAuth.get(state.requestId) !== state) return { handled: false, code: "stale_dialog", dialog: this.activeDialog() };
    if (state.answering)
      return { handled: false, code: "http_auth_answer_pending", httpAuth: prompt, recovery: "This sign-in is being answered already. Read browser_events before answering it again." };
    if (input.promptText !== undefined) return { handled: false, code: "prompt_text_requires_accept_prompt", httpAuth: prompt };
    const accept = input.decision === "accept";
    let credentials: { username: string; password: string } | undefined;
    let names: { usernameEnvName: string; passwordEnvName: string } | undefined;
    if (accept) {
      const details = { httpAuth: prompt };
      if (handledBy === "user") {
        if (!options.typed) return { handled: false, code: "http_auth_credentials_required", httpAuth: prompt };
        // Playwright's protocol log would print what the user typed.
        if (PLAYWRIGHT_PROTOCOL_LOG()) return { handled: false, code: "browser_http_auth_unavailable", httpAuth: prompt };
        credentials = options.typed;
      } else {
        if (!hasHttpAuthCredentials(input))
          throw signInRefusal(
            "http_auth_credentials_required",
            `${state.origin} asks for a username and password. To sign in, accept with usernameEnvName and passwordEnvName, the names of the project or account secrets that hold them, and expectedOrigin, the origin the user authorized them for.`,
            { ...details, recovery: HTTP_AUTH_RECOVERY },
          );
        names = httpAuthSecretNames(input);
        const expectedOrigin = parseSecretOrigin(input.expectedOrigin);
        if (expectedOrigin !== state.origin)
          throw signInRefusal(
            "browser_secret_origin_mismatch",
            `This sign-in is for ${state.origin}, not ${expectedOrigin}. Secrets are sent only to the exact origin the user authorized; if the site redirected there, ask the user before signing in at ${state.origin}.`,
            { ...details, actualOrigin: state.origin },
          );
        // As browser_fill_secret fills only the top document or a same-origin
        // iframe: a page must not get another site signed in inside it.
        if (!state.main && this.origin(this.page.url()) !== state.origin)
          throw signInRefusal(
            "browser_http_auth_frame_refused",
            `This sign-in is in an iframe of ${this.origin(this.page.url())}, which embeds ${state.origin}. Secrets answer only a sign-in of the tab's own page or a same-origin iframe: dismiss it, or open ${state.origin} in a tab of its own if the user authorized that.`,
            details,
          );
        // Playwright's protocol log prints every CDP message, the credentials' too.
        if (PLAYWRIGHT_PROTOCOL_LOG())
          throw signInRefusal(
            "browser_http_auth_unavailable",
            `This ${BROWSER_COMMAND} runs with Playwright's protocol logging enabled (the DEBUG environment variable), which would print the password. Ask the user to restart it without DEBUG.`,
            details,
          );
        if (!options.reveal)
          throw signInRefusal("browser_http_auth_unavailable", `This browser runtime has no connection that can release secrets; only \`${BROWSER_COMMAND} start\` signs in with them.`, details);
        state.answering = true;
        let release: CredentialsRelease;
        try {
          release = await options.reveal({ expectedOrigin });
        } catch (error) {
          if (error instanceof BrowserActionTimeout) throw error;
          throw signInRefusal("browser_secret_release_failed", "The server could not be reached to release the secrets.", details);
        } finally {
          state.answering = false;
        }
        if ("refused" in release) throw signInRefusal(release.refused.code, release.refused.detail ?? "The server refused to release the secrets for this sign-in.", details);
        credentials = release;
        if (this.httpAuth.get(state.requestId) !== state)
          throw signInRefusal(
            "browser_http_auth_closed",
            "The sign-in closed while its secrets were being released: the page navigated, or the user answered it. Read browser_events and the page.",
            details,
          );
      }
      if (state.scheme === "basic" && credentials.username.includes(":")) {
        const message = "The username contains a colon, which HTTP Basic authentication cannot send: the server would read the username only up to it.";
        if (handledBy === "agent") throw signInRefusal("browser_http_auth_unsupported_username", message, details);
        return { handled: false, code: "browser_http_auth_unsupported_username", httpAuth: prompt };
      }
    }
    const pending = this.pending;
    let outcome: Promise<HttpAuthOutcome> | undefined;
    let stopWaiting = () => {};
    if (accept) {
      outcome = new Promise<HttpAuthOutcome>((resolve) => {
        const timer = setTimeout(() => {
          if (this.httpAuthWaits.get(state.requestId)?.resolve === finish) this.httpAuthWaits.delete(state.requestId);
          resolve({ kind: "pending" });
        }, HTTP_AUTH_OUTCOME_MS);
        const finish = (value: HttpAuthOutcome) => {
          clearTimeout(timer);
          resolve(value);
        };
        stopWaiting = () => finish({ kind: "pending" });
        this.httpAuthWaits.set(state.requestId, { url: state.url, frameId: state.frameId, resolve: finish });
      });
    }
    // Closed, with its closing event, before the answer: Chrome may challenge
    // again at once, and the new challenge's event comes after this one.
    const closing = this.closeHttpAuth(state, accept ? "accepted" : "dismissed", accept ? "credentials" : "cancelled", handledBy);
    const sent = await this.continueHttpAuth(
      cdp,
      state.requestId,
      credentials ? { response: "ProvideCredentials", username: credentials.username, password: credentials.password } : { response: "CancelAuth" },
    );
    credentials = undefined;
    if (!sent) {
      this.httpAuthWaits.delete(state.requestId);
      stopWaiting();
      // Nothing was answered: the sign-in's request was already gone.
      for (const event of [state.event, closing])
        if (event) {
          event.state = "closed";
          delete event.handledBy;
        }
      if (closing) closing.reason = "gone";
      return {
        handled: false,
        code: "stale_dialog",
        httpAuth: prompt,
        recovery: "Chrome no longer has this sign-in's request: the page navigated elsewhere, or its navigation was stopped. Nothing was sent. Read the page and browser_events.",
        dialog: this.activeDialog(),
      };
    }
    // `dialogType`, as wake events name it: a result's own `type` is the tool's (the chat renders it by that).
    const result: Record<string, unknown> = { handled: true, dialogId: input.dialogId, decision: input.decision, dialogType: HTTP_AUTH_DIALOG, origin: state.origin, ...(names ? { credentials: names } : {}) };
    if (outcome) {
      const settled = await outcome;
      if (settled.kind === "rejected")
        Object.assign(result, { signIn: "rejected", httpAuth: this.httpAuthPromptOf(settled.next), recovery: HTTP_AUTH_REJECTED_RECOVERY });
      else if (settled.kind === "answered") Object.assign(result, { signIn: "answered", responseStatus: settled.status });
      else if (settled.kind === "failed") Object.assign(result, { signIn: "failed", note: "The navigation failed after the credentials were sent: read the page and browser_diagnostics." });
      else Object.assign(result, { signIn: "sent", note: "The credentials were sent; the site's answer has not arrived yet. Read the page before going on." });
      // Chrome remembers credentials the server accepted for this site's realm
      // for as long as this browser session's Chrome runs, as after a person's sign-in.
      if (settled.kind === "answered") result.remembered = "Chrome sends these credentials to this site's realm again by itself until this browser session's Chrome quits.";
    }
    const original = pending ? await this.racePending(pending, 1000) : undefined;
    return { ...result, originalAction: original ?? this.pendingAction(), dialog: this.activeDialog() };
  }
  /** The main frame's navigation stopped waiting for its response: Chrome has
   * the response and commits it or starts a download, or the request failed
   * or the renderer crashed. Without a request, whatever it waited for. */
  private navigationAnswered(request?: Request) {
    if (!this.navigation || (request && this.navigation.request !== request)) return;
    this.navigation = undefined;
    this.navigationSettledAt = Date.now();
  }
  /** The main frame's navigation that waits for its response, and when the
   * last one stopped waiting. Chrome holds everything sent to the page
   * meanwhile. */
  navigationState(): NavigationState {
    const navigation = this.navigation;
    return { ...(navigation ? { wait: { url: navigation.url, since: navigation.since } } : {}), settledAt: this.navigationSettledAt };
  }
  /** An uncaught error or unhandled rejection in this page, from the
   * context's `weberror`. */
  pageError(webError: WebError) {
    this.record("page_error", pageErrorDiagnostic(webError.error(), webError.location()));
  }
  private actionId() {
    return this.currentAction ?? (this.recentAction && Date.now() - this.recentAction.at < 5000 ? this.recentAction.id : undefined);
  }
  private record(kind: string, data: Record<string, unknown>): Event {
    const event = {
      sequence: ++this.sequence,
      eventId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      kind,
      actionId: this.actionId(),
      ...data,
    };
    this.entries.push(event);
    this.prune();
    this.notify();
    return event;
  }
  private notify() {
    for (const changed of this.changes) changed();
  }
  /** Resolves once `holds()` is true, checked at each change of this tab's
   * events and dialogs, until `stop()`. */
  private until(holds: () => boolean): { reached: Promise<void>; stop: () => void } {
    let check = () => {};
    const reached = new Promise<void>((resolve) => {
      check = () => {
        if (!holds()) return;
        this.changes.delete(check);
        resolve();
      };
    });
    this.changes.add(check);
    check();
    return { reached, stop: () => this.changes.delete(check) };
  }
  private prune() {
    const cutoff = Date.now() - RETENTION_MS;
    this.entries = this.entries.filter((e) => Date.parse(e.timestamp) >= cutoff).slice(-CAPACITY);
  }
  private requestFinished(request: Request, data: Record<string, unknown>) {
    const info = this.requests.get(request);
    if (!info) return;
    this.record("request", {
      ...data,
      url: info.url,
      method: request.method(),
      resourceType: request.resourceType(),
      durationMs: Date.now() - info.started,
      timing: request.timing(),
      actionId: info.actionId,
      category: "page",
    });
    this.requests.delete(request);
  }
  query(input: Record<string, unknown>, diagnostics: boolean) {
    this.prune();
    const after = Number(input.after ?? 0),
      limit = Number(input.limit ?? 50),
      since = input.since ? Date.parse(String(input.since)) : -Infinity;
    const filtered = this.entries.filter(
      (e) =>
        e.sequence > after &&
        (diagnostics ? ["console", "page_error", "request"].includes(e.kind) : !["console", "page_error", "request"].includes(e.kind)) &&
        (!input.kind || e.kind === input.kind) &&
        (!input.level || e.level === input.level) &&
        (!input.failedOnly || e.failed === true || e.kind === "page_error") &&
        Date.parse(e.timestamp) >= since,
    );
    const selected = filtered.slice(0, limit);
    // Error stacks are bounded per response as well as per entry.
    const { entries, omitted } = diagnostics ? boundStacks(selected) : { entries: selected, omitted: 0 };
    return {
      entries,
      ...(omitted
        ? {
            stacksOmitted: omitted,
            stacksRecovery: "Stacks past this response's budget were omitted. Read those entries again with a smaller limit or an after cursor.",
          }
        : {}),
      next: entries.at(-1)?.sequence ?? after,
      more: filtered.length > entries.length,
      oldest: this.entries[0]?.sequence ?? this.sequence,
      latest: this.sequence,
      retention: { maxEntries: CAPACITY, maxAgeMs: RETENTION_MS },
      truncated: after > 0 && after < (this.entries[0]?.sequence ?? 1) - 1,
      untrusted: true,
      category: "page",
    };
  }
  async waitQuery(input: Record<string, unknown>) {
    const first = this.query(input, false);
    if (first.entries.length || !input.timeoutMs) return first;
    let timer: ReturnType<typeof setTimeout> | undefined, changed!: () => void;
    try {
      return await new Promise<ReturnType<BrowserPageEvents["query"]>>((resolve) => {
        changed = () => {
          const result = this.query(input, false);
          if (result.entries.length) resolve(result);
        };
        this.changes.add(changed);
        timer = setTimeout(() => resolve(this.query(input, false)), Number(input.timeoutMs));
        changed();
      });
    } finally {
      clearTimeout(timer);
      this.changes.delete(changed);
    }
  }
  /** Whether this dialog, file chooser or HTTP sign-in still awaits handling. */
  awaitsHandling(eventId: string) {
    if (this.dialog?.event.eventId === eventId) return true;
    for (const state of this.httpAuth.values()) if (state.event.eventId === eventId) return true;
    const chooser = this.choosers.get(eventId);
    return !!chooser && chooser.document === this.document && chooser.event.state === "open";
  }
  /** The dialog that holds the tab: a JavaScript dialog, or else an HTTP
   * sign-in a server asked for. */
  activeDialog(): (Event & { dialogId: string }) | null {
    if (this.dialog) return { ...this.dialog.event, dialogId: this.dialog.event.eventId };
    const auth = this.openHttpAuth();
    return auth ? { ...auth.event, dialogId: auth.event.eventId } : null;
  }
  /** The open JavaScript dialog only, for a takeover's dialog card. */
  javascriptDialog(): (Event & { dialogId: string }) | null {
    return this.dialog ? { ...this.dialog.event, dialogId: this.dialog.event.eventId } : null;
  }
  pendingAction() {
    return this.pending ? { actionId: this.pending.actionId, status: "pending" } : null;
  }
  /** Whether Playwright reported a JavaScript dialog in this tab at or after `since`. */
  dialogOpenedSince(since: number): boolean {
    return this.dialogOpenedAt >= since;
  }
  /** Waits for the JavaScript dialogs that hold this tab to be answered,
   * however long that takes: by the agent, by the user in a takeover
   * or in Chrome, or by the tab closing. A dialog holds what DevTools sends
   * its page, so `read`, sent at once, comes back once the page has finished
   * the script that opened the dialog; a dialog that script opens next holds
   * it as well, and is waited for in turn. Returns what `read` found, or
   * undefined when it failed (the page, its document or the connection to
   * Chrome is gone) or the page stayed busy for `busyMs` after the answer. */
  async afterDialogs<T>(read: () => Promise<T>, busyMs = DIALOG_SCRIPT_WAIT_MS): Promise<T | undefined> {
    const reading = Promise.resolve()
      .then(read)
      .then(
        (value) => ({ value }),
        () => ({ value: undefined }),
      );
    const open = () => !!this.dialog || !!this.dialogArriving;
    for (;;) {
      const answered = this.until(() => !open());
      const first = await Promise.race([answered.reached, reading]);
      answered.stop();
      // The read came back first: the page has finished, or is gone.
      if (first) return first.value;
      const opened = this.until(open);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = await Promise.race([
        reading,
        opened.reached.then(() => "dialog" as const),
        new Promise<"busy">((resolve) => (timer = setTimeout(() => resolve("busy"), busyMs))),
      ]);
      opened.stop();
      clearTimeout(timer);
      if (next === "busy") return undefined;
      if (next !== "dialog") return next.value;
    }
  }
  /** Whether the tab's latest JavaScript dialog opened at or after `since`
   * and was a beforeunload prompt that was dismissed, which cancels the
   * navigation it held. */
  dismissedBeforeunloadSince(since: number): boolean {
    return this.dialogOpenedAt >= since && this.lastDialog?.type === "beforeunload" && this.lastDialog.state === "dismissed";
  }
  /** The pending navigation was cancelled: the beforeunload prompt that held it
   * was dismissed after the navigation's own wait ran out. */
  cancelPendingNavigation() {
    this.pending?.cancel();
  }
  /** Whether the main frame has a document newer than `document` (a count of
   * this.document) within `ms`. */
  async documentAfter(document: number, ms: number): Promise<boolean> {
    const next = this.until(() => this.document > document || this.closed);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([next.reached, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
      return this.document > document;
    } finally {
      next.stop();
      clearTimeout(timer);
    }
  }
  /** `handledBy`: the agent's handle_dialog, or the user answering it in a
   * remote takeover. A passkey prompt's dialogId
   * can only be dismissed: that cancels the prompt. An HTTP sign-in's
   * accept takes an agent's secrets through `reveal`, or what the user typed
   * in a takeover (`typed`), and its dismiss cancels it. */
  async handleDialog(
    input: Record<string, unknown>,
    handledBy: "agent" | "user" = "agent",
    options: { reveal?: CredentialsReveal; typed?: { username: string; password: string } } = {},
  ) {
    for (const state of this.httpAuth.values()) if (state.event.eventId === input.dialogId) return await this.answerHttpAuth(state, input, handledBy, options);
    // Secrets answer only an HTTP sign-in.
    if (hasHttpAuthCredentials(input))
      return {
        handled: false,
        code: this.dialog?.event.eventId === input.dialogId || this.passkey?.event.eventId === input.dialogId ? "not_http_auth" : "stale_dialog",
        dialog: this.activeDialog(),
        recovery: "usernameEnvName, passwordEnvName and expectedOrigin answer only an HTTP sign-in (a dialog of type http_auth) that is still open. Read browser_events for the open dialog.",
      };
    const passkey = this.passkey;
    if (passkey && input.dialogId === passkey.event.eventId) {
      // Completing a passkey prompt needs the user at the browser's Mac.
      if (input.decision !== "dismiss" || input.promptText !== undefined)
        return {
          handled: false,
          code: "passkey_requires_user",
          passkeyPrompt: this.passkeyPrompt(),
          recovery: `Only the user can complete a passkey prompt; it can only be cancelled here, with decision "dismiss". ${PASSKEY_PROMPT_RECOVERY}`,
        };
      // A JavaScript dialog holds the page: the cancellation could not run in it until that is answered.
      if (this.dialog)
        return {
          handled: false,
          code: "dialog_blocking",
          dialog: this.activeDialog(),
          passkeyPrompt: this.passkeyPrompt(),
          recovery: "The page also shows a JavaScript dialog. Handle that dialog first, then cancel the passkey prompt.",
        };
      if (await this.cancelPasskey(handledBy)) return { handled: true, dialogId: input.dialogId, decision: "dismiss", dialogType: "passkey" };
      return {
        handled: false,
        code: "passkey_cancel_unconfirmed",
        passkeyPrompt: this.passkeyPrompt(),
        recovery: 'The passkey prompt did not close. Reload the tab with browser_history {direction: "reload"} to end it, or link the tab so that the user can complete or cancel it.',
      };
    }
    const current = this.dialog;
    if (!current || current.event.eventId !== input.dialogId) return { handled: false, code: "stale_dialog", dialog: this.activeDialog() };
    if (input.promptText !== undefined && (current.value.type() !== "prompt" || input.decision !== "accept"))
      return { handled: false, code: "prompt_text_requires_accept_prompt" };
    // Playwright can reject goto() before Chrome has finished cancelling the
    // navigation. A second Page.navigate during that window can bypass the
    // next beforeunload prompt. Observe Chrome's loading boundary, not merely
    // the dialog command ACK or the already-settled Playwright promise.
    const pending = this.pending;
    current.event.handledBy = handledBy;
    await (input.decision === "accept" ? current.value.accept(input.promptText as string | undefined) : current.value.dismiss());
    // Drain our independent CDP session after the modal closes. Its opening /
    // closed notifications must not arrive late and clear a subsequent dialog.
    // This command cannot run while a modal is open, so it belongs after ACK.
    if (current.value.type() === "beforeunload" && input.decision === "dismiss")
      await this.cdp?.send("Page.getFrameTree").catch(() => undefined);
    current.event.state = input.decision === "accept" ? "accepted" : "dismissed";
    if (this.dialog === current) this.dialog = undefined;
    this.notify();
    const loading = current.loading;
    if (current.value.type() === "beforeunload" && input.decision === "dismiss" && loading?.wasLoading) {
      await this.waitForStoppedFrame(loading.frame, loading.stoppedAt);
      // History/reload waiters can remain pending in Playwright even after
      // Chrome has cancelled them. Release only on the browser's terminal
      // boundary; the original command is never dispatched again.
      pending?.cancel();
    }
    // The original action continues exactly once. Surface its result when available.
    const outcome = pending ? await this.racePending(pending, 1000) : undefined;
    return {
      handled: true,
      dialogId: input.dialogId,
      decision: input.decision,
      originalAction: outcome ?? this.pendingAction(),
      dialog: this.activeDialog(),
    };
  }
  private async waitForStoppedFrame(frame: string, after: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let changed!: () => void;
    try {
      await new Promise<void>((resolve, reject) => {
        changed = () => {
          if ((this.stoppedFrames.get(frame) ?? 0) > after) resolve();
        };
        this.changes.add(changed);
        timer = setTimeout(
          () => reject(new Error("Beforeunload cancellation has not settled; inspect events before another navigation.")),
          5000,
        );
        changed();
      });
    } finally {
      clearTimeout(timer);
      this.changes.delete(changed);
    }
  }
  private async racePending(pending: Pending, ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending.result,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async run(actionId: string, dispatch: () => Promise<unknown>, navigationOnly = false): Promise<unknown> {
    // An open HTTP sign-in holds a navigation of the tab as a JavaScript dialog holds its page.
    const holding = this.dialog || this.httpAuth.size > 0;
    if (holding || this.pending)
      return {
        dispatch: { status: "not_dispatched", code: holding ? "dialog_blocking" : "previous_action_pending" },
        dialog: this.activeDialog(),
        pendingAction: this.pendingAction(),
      };
    this.currentAction = actionId;
    this.actionStartedAt = Date.now();
    let interruptedByDialog = false;
    let wake!: () => void;
    const interrupted = new Promise<Record<string, unknown>>((resolve) => {
      wake = () => {
        interruptedByDialog = true;
        // A sign-in the action's navigation got, unless a JavaScript dialog opened first.
        const auth = this.dialog ? undefined : this.openHttpAuth();
        resolve(auth ? this.httpAuthRequiredResult(auth, actionId) : { dispatch: { status: "blocked", actionId, code: "dialog_open" }, dialog: this.activeDialog() });
      };
      this.listeners.add(wake);
    });
    let cancel!: () => void;
    const cancelled = new Promise<Record<string, unknown>>((resolve) => {
      cancel = () => {
        if (pending.settled || !navigationOnly) return;
        // Decided: the navigation's own settlement, which may follow, records nothing.
        pending.settled = true;
        this.record("action", { actionId, status: "cancelled", code: "beforeunload_dismissed", outcomeVerified: false });
        resolve({ actionId, status: "cancelled", code: "beforeunload_dismissed" });
      };
    });
    const pending: Pending = { actionId, settled: false, result: Promise.resolve({}), cancel, release: () => this.listeners.delete(wake) };
    const work = Promise.resolve().then(dispatch);
    pending.result = Promise.race([
      cancelled,
      work.then(
        (result) => {
          if (interruptedByDialog && !pending.settled) this.record("action", { actionId, status: "completed", outcomeVerified: false });
          return { actionId, status: "completed", result };
        },
        () => {
          if (interruptedByDialog && !pending.settled)
            this.record("action", { actionId, status: "unknown", code: "executor_uncertain", retrySafe: false });
          return { actionId, status: "unknown", code: "executor_uncertain", retrySafe: false };
        },
      ),
    ]).finally(() => {
      pending.settled = true;
      if (this.pending === pending) this.pending = undefined;
      // An abandoned action may settle long after later actions began.
      if (this.currentAction === actionId) {
        this.recentAction = { id: actionId, at: Date.now() };
        this.currentAction = undefined;
      }
      pending.release();
    });
    this.pending = pending;
    // Preserve thrown failures for the keeper's durable unknown receipt.
    return await Promise.race([work, interrupted]);
  }
  /** Give up on this tab's pending action after its renderer stopped
   * answering, or while a navigation of its main frame waits for its
   * response: `code` says which. Its outcome stays unknown and is recorded so;
   * later actions are no longer refused as `previous_action_pending`, and a
   * late settlement records nothing. */
  abandon(actionId: string, code: "browser_tab_unresponsive" | "browser_tab_navigating" = "browser_tab_unresponsive") {
    const pending = this.pending;
    if (pending?.actionId !== actionId) return;
    pending.settled = true;
    pending.release();
    this.pending = undefined;
    if (this.currentAction === actionId) {
      this.recentAction = { id: actionId, at: Date.now() };
      this.currentAction = undefined;
    }
    this.record("action", { actionId, status: "unknown", code, outcomeVerified: false, retrySafe: false });
  }
  startDownload(download: Download) {
    const event = this.record("download", {
      state: "started",
      filename: download.suggestedFilename().slice(0, 255),
      url: diagnosticUrl(download.url()),
    });
    this.downloads.set(event.eventId, download);
    return (data: { state: "completed"; downloadId: string } | { state: "failed"; code: string }) => {
      const finished = this.record("download", { ...data, transferId: event.eventId, actionId: event.actionId, filename: event.filename });
      this.downloads.delete(event.eventId);
      this.wake?.({
        kind: "download",
        eventId: finished.eventId,
        state: data.state,
        filename: String(event.filename),
        ...(data.state === "completed" ? { downloadId: data.downloadId } : {}),
      });
    };
  }
  /** Claims an open file chooser for an upload: the input that opened it, and
   * the page document it opened in. Undefined once the chooser was
   * used, cancelled or expired. */
  claimChooser(id: string): { element: ElementHandle; document: number } | undefined {
    const value = this.choosers.get(id);
    if (!value || value.document !== this.document || value.event.state !== "open") return undefined;
    value.event.state = "claimed";
    this.choosers.delete(id);
    return { element: value.element, document: value.document };
  }
  private clearChoosers() {
    for (const c of this.choosers.values()) {
      c.event.state = "expired";
      void c.element.dispose().catch(() => undefined);
    }
    this.choosers.clear();
  }
  async cancelTransfer(id: string) {
    const download = this.downloads.get(id),
      chooser = this.choosers.get(id);
    if (download) {
      await download.cancel();
      return { cancelled: true, eventId: id };
    }
    if (chooser) {
      chooser.event.state = "cancelled";
      this.choosers.delete(id);
      // Releasing the handle needs the renderer; cancelling must not.
      void chooser.element.dispose().catch(() => undefined);
      return { cancelled: true, eventId: id };
    }
    return { cancelled: false, code: "transfer_not_active" };
  }
  listAssets() {
    return [...this.assets].map(([assetId, a]) => ({ assetId, url: a.url, size: a.size, mimeType: a.mimeType }));
  }
  async assetBytes(id: string) {
    const asset = this.assets.get(id);
    if (!asset || asset.document !== this.document) throw new Error("Asset is no longer in the current document's observed responses.");
    const body = await asset.response.body();
    if (body.length > 8 * 1024 * 1024 || body.length > asset.size) throw new Error("Asset exceeds declared size or 8 MiB.");
    return { bytes: body, mimeType: asset.mimeType };
  }
}
