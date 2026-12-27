import type { ConnectOverCDPTransport } from "playwright-core";

/** How long connecting waits for an existing tab's renderer before leaving
 * that tab out until it answers. A request Playwright sends while it
 * initializes a tab may stay unanswered as long before the tab leaves. */
export const ATTACH_PROBE_MS = 2_000;
/** How often connecting checks for a tab that stopped answering Playwright. */
const STALL_CHECK_MS = 250;
/** The gate's own request IDs, far above Playwright's own counter. Chrome
 * parses request IDs as 32-bit integers. */
const FIRST_GATE_ID = 2_000_000_000;
const MAX_WITHHELD_MESSAGES = 200;
/** Playwright's requests still waiting for an answer, remembered so that a
 * message Playwright cannot handle names the request it answers. */
const MAX_TRACKED_REQUESTS = 10_000;
/** Requests answered last, for naming a second answer to one of them. */
const MAX_ANSWERED_REQUESTS = 1_000;
/** Reports made before anything listens to the gate. */
const MAX_EARLY_REPORTS = 20;
/** Sessions whose renderer crashed, remembered for their late answers. */
const MAX_CRASHED_SESSIONS = 1_000;

/** The parts of a CDP message the gate reads; Chrome's messages carry more. */
type TargetInfo = { targetId?: unknown; type?: unknown; title?: unknown; url?: unknown };
type Message = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: { [key: string]: unknown; sessionId?: unknown; targetInfo?: TargetInfo; waitingForDebugger?: unknown };
  error?: unknown;
};

/** A tab as Chrome described it when it attached, for messages naming it. */
export type GatedTab = { targetId: string; title: string; url: string };

/** A message from Chrome that Playwright threw on, named without its
 * params, which can hold page data. */
export type GateFailure = {
  /** An answer's request ID. */
  id?: number;
  sessionId?: string;
  /** An event's method, or the method of the request an answer is known to answer. */
  method?: string;
  /** What Playwright threw. */
  error: unknown;
};

/** What the gate reports about its connection. */
export type GateListener = {
  /** Playwright threw while handling a message from Chrome. Its state is
   * unknown from then on: the connection should be replaced. */
  failed?(failure: GateFailure): void;
  /** A renderer crashed or failed to launch. */
  crashed?(): void;
};

type Attachment = {
  message: Message;
  sessionId: string;
  tab: GatedTab;
  answered: boolean;
  /** Its probe went unanswered for ATTACH_PROBE_MS: Playwright does not know the tab. */
  withheld: boolean;
  /** Closed before Playwright heard of it. */
  gone: boolean;
  later: Message[];
};

/** A tab Playwright initializes while it connects, and when it sent each
 * request it is still waiting for. */
type Initializing = { sessionId: string; tab: GatedTab; waiting: Map<number, number> };

export type UnresponsiveTabGateOptions = {
  /** Apply Playwright's focus emulation to every page as it attaches, so that
   * a tab in the background takes focus and keys as one in front does. The
   * client connects with `noDefaults`, and Playwright then leaves it to the
   * gate. For a tab that was already open it comes before the probe. */
  emulateFocus?: boolean;
  /** Save downloads in this directory, with download events on Playwright's
   * own session (`Browser.setDownloadBehavior`, as Playwright does without
   * `noDefaults`): Playwright's artifacts directory, where it looks for a
   * download's file. Chrome sends download events only to the session that
   * turned them on, so it is the gate's, on Playwright's connection, and not
   * a CDP session of the client's own. */
  downloadsPath?: string;
};

function describeTab(targetInfo: TargetInfo | undefined): GatedTab {
  return {
    targetId: String(targetInfo?.targetId ?? ""),
    title: typeof targetInfo?.title === "string" ? targetInfo.title : "",
    url: typeof targetInfo?.url === "string" ? targetInfo.url : "",
  };
}

/** The session and tab of a top-level page attachment, if the message is one. */
function pageAttachment(message: Message): { sessionId: string; tab: GatedTab } | undefined {
  const sessionId = message.params?.sessionId, targetInfo = message.params?.targetInfo;
  if (message.sessionId || message.method !== "Target.attachedToTarget" || targetInfo?.type !== "page" || typeof sessionId !== "string") return undefined;
  return { sessionId, tab: describeTab(targetInfo) };
}

/** Playwright attaches to every open tab when it connects, and waits until
 * each one has initialized. A tab whose renderer is stuck in a script never
 * initializes, so connecting, and every reconnect after an action deadline,
 * would time out for as long as that tab stays open. This transport
 * sits between Playwright and Chrome.
 *
 * Before Playwright learns of a tab that was already open, the gate asks the
 * tab's renderer to evaluate `0` over the session Chrome attached for
 * Playwright. A tab that answers within ATTACH_PROBE_MS passes through in its
 * original order, as if nothing happened. One that does not is withheld:
 * Playwright never hears of it, so the connection completes, and the
 * browser-level tab inventory lists it as unresponsive. Once its renderer
 * answers, the tab is released, and Playwright reports it as a new page. Tabs
 * created later wait for the debugger before running any script; they pass
 * at once.
 *
 * Attaching can make a tab stop answering too: focus emulation gives the
 * page's focused element a `focus` event, and a handler may run for a long
 * time. With `emulateFocus` the gate applies that emulation before the
 * probe, so such a tab is withheld rather than stalling the connection. Any
 * other tab that stops answering while Playwright connects (a request on its
 * page session unanswered for ATTACH_PROBE_MS) leaves the connection: the gate
 * detaches its session, which Playwright takes as the tab closing, and
 * attaches to the tab again, so it is probed and withheld like any tab that
 * does not answer. `settle()` ends this watch once connecting has finished.
 *
 * Playwright connects without its defaults: it would emulate light mode, no
 * motion or contrast preference and no forced colors on every page of the
 * user's own Chrome. The gate applies the two defaults the client relies on
 * instead: focus emulation on every page (`emulateFocus`) and download
 * events (`downloadsPath`).
 *
 * No message from Chrome ends the client. Playwright handles each
 * message in an async function, so what it throws becomes a rejected promise,
 * and Bun ends the process on one nobody handles. The gate handles it. A late
 * answer to a request of a page whose renderer crashed is expected: Playwright
 * 1.62.1 forgets such a page's pending requests and then asserts on their late
 * answers, which later releases ignore (microsoft/playwright#42936); nothing
 * waits for them, so the gate ignores that too. Anything else Playwright
 * throws on goes to the listener, which replaces the connection. */
export class UnresponsiveTabGate implements ConnectOverCDPTransport {
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;
  private readonly queue: Array<{ message: Message; attachment?: Attachment }> = [];
  private readonly attachments = new Map<string, Attachment>();
  /** Answers to the gate's own requests, by request ID. */
  private readonly replies = new Map<number, (message: Message) => void>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Pages Playwright is initializing while it connects, by session. */
  private readonly initializing = new Map<string, Initializing>();
  /** Sessions detached because their tab stopped answering, and whether
   * Playwright has heard of that. */
  private readonly detached = new Map<string, { reported: boolean }>();
  /** The one page session Playwright holds or is offered for each tab, and
   * the tab of each such session. */
  private readonly targetSessions = new Map<string, string>();
  private readonly sessionTargets = new Map<string, string>();
  /** Second sessions for a tab, detached before Playwright heard of them. */
  private readonly duplicates = new Set<string>();
  private watching = true;
  private stallCheck: ReturnType<typeof setInterval> | undefined;
  private nextGateId = FIRST_GATE_ID;
  /** Playwright's unanswered requests: the method and session of each. */
  private readonly requests = new Map<number, { method: string; sessionId?: string }>();
  /** Playwright's requests answered last. */
  private readonly answered = new Map<number, { method: string; sessionId?: string }>();
  /** Sessions Playwright heard `Inspector.targetCrashed` on. */
  private readonly crashedSessions = new Set<string>();
  private listener: GateListener | undefined;
  private readonly earlyReports: Array<(listener: GateListener) => void> = [];
  /** Settles once Chrome answered the gate's download setup (`downloadsPath`). */
  readonly downloadsReady: Promise<void>;
  private downloadsClosed?: (error: Error) => void;

  constructor(
    private readonly inner: ConnectOverCDPTransport,
    private readonly options: UnresponsiveTabGateOptions = {},
  ) {
    inner.onmessage = (message) => {
      try {
        this.receive(message as Message);
      } catch (error) {
        // The gate's own bookkeeping failed: the connection is as uncertain.
        this.failed(message as Message, error);
      }
    };
    inner.onclose = (reason) => {
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear();
      this.settle();
      this.downloadsClosed?.(new Error("The connection to Chrome closed before it set up downloads."));
      this.onclose?.(reason);
    };
    const downloadPath = options.downloadsPath;
    // Before any request of Playwright's: Chrome answers a session's requests
    // in order, so connecting has its answer before Playwright's.
    this.downloadsReady =
      downloadPath === undefined
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            this.downloadsClosed = reject;
            const sent = this.request({ method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath, eventsEnabled: true } }, (answer) => {
              this.downloadsClosed = undefined;
              // It names the request: a Chrome that unloaded its profile is recognized by that (isUnloadedDefaultContextError).
              if (answer.error) reject(new Error(`Chrome refused to save downloads in ${downloadPath} (Browser.setDownloadBehavior: ${JSON.stringify(answer.error).slice(0, 300)}).`));
              else resolve();
            });
            if (!sent) reject(new Error("The connection to Chrome closed before it set up downloads."));
          });
    // Awaited by whoever connects; a connection that fails first must not leave it unhandled.
    this.downloadsReady.catch(() => undefined);
  }

  send(message: object): void {
    const request = message as Message;
    if (typeof request.id === "number" && typeof request.method === "string") {
      this.requests.set(request.id, { method: request.method, ...(request.sessionId ? { sessionId: request.sessionId } : {}) });
      if (this.requests.size > MAX_TRACKED_REQUESTS) this.requests.delete(this.requests.keys().next().value!);
    }
    if (typeof request.id === "number" && request.sessionId) this.initializing.get(request.sessionId)?.waiting.set(request.id, Date.now());
    this.inner.send(message);
  }

  /** Who hears of this connection's failures and crashes; reports made before
   * anyone listened are passed on now. */
  listen(listener: GateListener): void {
    this.listener = listener;
    for (const report of this.earlyReports.splice(0)) this.report(report);
  }

  private report(report: (listener: GateListener) => void): void {
    if (!this.listener) {
      if (this.earlyReports.length < MAX_EARLY_REPORTS) this.earlyReports.push(report);
      return;
    }
    try {
      report(this.listener);
    } catch {
      // A listener's failure must not reach Chrome's message handling either.
    }
  }

  close(): void {
    this.settle();
    this.inner.close();
  }

  /** Connecting has finished or failed: a tab that stops answering from now on
   * holds nothing, so the gate stops watching Playwright's requests. */
  settle(): void {
    this.watching = false;
    this.initializing.clear();
    if (this.stallCheck) clearInterval(this.stallCheck);
    this.stallCheck = undefined;
  }

  /** Tabs Playwright does not know because their renderer has not answered. */
  withheldTabs(): GatedTab[] {
    return [...this.attachments.values()].filter((attachment) => attachment.withheld && !attachment.gone).map((attachment) => attachment.tab);
  }

  /** Tabs connecting is still waiting for: being probed, or initializing with
   * requests Playwright has not had an answer to. A connection that times out
   * names them, so the user knows which tab to close. */
  blockingTabs(): GatedTab[] {
    const probing = [...this.attachments.values()].filter((attachment) => !attachment.answered && !attachment.withheld && !attachment.gone);
    const stalled = [...this.initializing.values()].filter((page) => page.waiting.size > 0);
    return [...probing.map((attachment) => attachment.tab), ...stalled.map((page) => page.tab)];
  }

  private receive(message: Message): void {
    if (typeof message.id === "number") {
      const reply = this.replies.get(message.id);
      if (reply) {
        this.replies.delete(message.id);
        reply(message);
        return;
      }
      if (message.sessionId) this.initializing.get(message.sessionId)?.waiting.delete(message.id);
    }
    const attached = pageAttachment(message);
    if (attached) {
      const { sessionId, tab } = attached;
      const offered = this.targetSessions.get(tab.targetId);
      if (offered !== undefined && offered !== sessionId) {
        // Playwright must never hold two sessions for one tab.
        this.duplicates.add(sessionId);
        this.request({ method: "Target.detachFromTarget", params: { sessionId } });
        return;
      }
      this.targetSessions.set(tab.targetId, sessionId);
      this.sessionTargets.set(sessionId, tab.targetId);
      if (message.params?.waitingForDebugger === false) {
        this.hold(message, attached);
        return;
      }
      // A new tab waits for the debugger, so none of its scripts run yet. Its
      // focus emulation goes ahead of Playwright's requests, which Chrome
      // runs in order.
      if (this.options.emulateFocus) this.request({ sessionId, method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } });
    }
    const detachedSession = message.params?.sessionId;
    if (!message.sessionId && message.method === "Target.detachedFromTarget" && typeof detachedSession === "string") {
      const sessionId = detachedSession;
      // Playwright closes a page by its target ID: it must hear only of the
      // sessions it was offered.
      if (this.duplicates.delete(sessionId)) return;
      this.forget(sessionId);
      const attachment = this.attachments.get(sessionId);
      if (attachment) {
        // Playwright never heard of this tab: it hears nothing of its closing.
        attachment.gone = true;
        this.attachments.delete(attachment.sessionId);
        this.pump();
        return;
      }
      const detached = this.detached.get(sessionId);
      if (detached) {
        // Reported once: Playwright closes the page by its target ID, which
        // may by then belong to the tab's next session.
        if (detached.reported) return;
        detached.reported = true;
      }
    }
    this.queue.push({ message });
    this.pump();
  }

  /** A page session ended, or leaves Playwright. */
  private forget(sessionId: string): void {
    const targetId = this.sessionTargets.get(sessionId);
    this.sessionTargets.delete(sessionId);
    if (targetId !== undefined && this.targetSessions.get(targetId) === sessionId) this.targetSessions.delete(targetId);
    this.initializing.delete(sessionId);
  }

  /** Sends a request of the gate's own; Playwright never sees its answer.
   * False when the connection is closing and the request was not sent. */
  private request(message: Omit<Message, "id">, reply: (message: Message) => void = () => undefined): boolean {
    const id = this.nextGateId++;
    this.replies.set(id, reply);
    try {
      this.inner.send({ ...message, id });
      return true;
    } catch {
      this.replies.delete(id);
      return false;
    }
  }

  private hold(message: Message, { sessionId, tab }: { sessionId: string; tab: GatedTab }): void {
    const attachment: Attachment = { message, sessionId, tab, answered: false, withheld: false, gone: false, later: [] };
    this.attachments.set(sessionId, attachment);
    this.queue.push({ message, attachment });
    // Chrome runs a session's requests in order: the probe is answered only
    // after any focus handler the emulation starts has finished.
    const sent =
      (!this.options.emulateFocus || this.request({ sessionId, method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } })) &&
      this.request({ sessionId, method: "Runtime.evaluate", params: { expression: "0", returnByValue: true, silent: true } }, () => {
        attachment.answered = true;
        if (attachment.withheld) this.release(attachment);
        else this.pump();
      });
    if (!sent) {
      // A closing connection: let Playwright see the tab and fail as it would.
      attachment.answered = true;
      this.pump();
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (attachment.answered || attachment.gone) return;
      attachment.withheld = true;
      this.pump();
    }, ATTACH_PROBE_MS);
    this.timers.add(timer);
  }

  /** Delivers in arrival order; it stops at an attachment still being probed. */
  private pump(): void {
    while (this.queue.length) {
      const { message, attachment } = this.queue[0]!;
      if (attachment) {
        if (!attachment.answered && !attachment.withheld && !attachment.gone) return;
        this.queue.shift();
        if (attachment.answered && !attachment.withheld && !attachment.gone) {
          this.attachments.delete(attachment.sessionId);
          this.deliver(message);
        }
        continue;
      }
      this.queue.shift();
      const owner = message.sessionId ? this.attachments.get(message.sessionId) : undefined;
      if (owner?.withheld) {
        if (owner.later.length < MAX_WITHHELD_MESSAGES) owner.later.push(message);
      } else if (!owner?.gone) this.deliver(message);
    }
  }

  /** A withheld tab's renderer answered: Playwright now attaches to it. */
  private release(attachment: Attachment): void {
    if (attachment.gone || this.attachments.get(attachment.sessionId) !== attachment) return;
    this.attachments.delete(attachment.sessionId);
    this.deliver(attachment.message);
    for (const message of attachment.later) this.deliver(message);
  }

  private deliver(message: Message): void {
    const attached = this.watching ? pageAttachment(message) : undefined;
    if (attached) {
      this.initializing.set(attached.sessionId, { ...attached, waiting: new Map() });
      if (!this.stallCheck) {
        this.stallCheck = setInterval(() => this.checkStalls(), STALL_CHECK_MS);
        this.stallCheck.unref?.();
      }
    }
    let request: { method: string; sessionId?: string } | undefined;
    if (typeof message.id === "number") {
      request = this.requests.get(message.id);
      if (request) {
        this.requests.delete(message.id);
        this.answered.set(message.id, request);
        if (this.answered.size > MAX_ANSWERED_REQUESTS) this.answered.delete(this.answered.keys().next().value!);
      } else request = this.answered.get(message.id);
    }
    if (message.method === "Inspector.targetCrashed" || message.method === "Target.targetCrashed") {
      if (message.method === "Inspector.targetCrashed" && message.sessionId) {
        this.crashedSessions.add(message.sessionId);
        // Kept after the session detaches: a late answer may still be queued for it.
        if (this.crashedSessions.size > MAX_CRASHED_SESSIONS) this.crashedSessions.delete(this.crashedSessions.values().next().value!);
      }
      this.report((listener) => listener.crashed?.());
    }
    let handled: unknown;
    try {
      handled = (this.onmessage as ((message: object) => unknown) | undefined)?.(message);
    } catch (error) {
      this.failed(message, error, request);
      return;
    }
    // Playwright handles each message in an async function: what it throws
    // arrives as a rejection, which must not go unhandled.
    if (handled && typeof (handled as PromiseLike<unknown>).then === "function")
      Promise.resolve(handled).catch((error: unknown) => this.failed(message, error, request));
  }

  /** Playwright, or the gate itself, threw while handling a message. */
  private failed(message: Message, error: unknown, request?: { method: string; sessionId?: string }): void {
    const id = typeof message?.id === "number" ? message.id : undefined;
    const sessionId = typeof message?.sessionId === "string" && message.sessionId ? message.sessionId : undefined;
    // A late answer for a page whose renderer crashed: Playwright 1.62.1
    // rejected and forgot the request when the crash was reported, and asserts
    // on its answer (microsoft/playwright#42936). Chrome answers a crashed
    // page's requests late, some without an error. Nothing waits for it.
    if (id !== undefined && sessionId && this.crashedSessions.has(sessionId)) return;
    const method = request?.method ?? (typeof message?.method === "string" ? message.method : undefined);
    const failure: GateFailure = { ...(id !== undefined ? { id } : {}), ...(sessionId ? { sessionId } : {}), ...(method ? { method } : {}), error };
    this.report((listener) => listener.failed?.(failure));
  }

  private checkStalls(): void {
    const now = Date.now();
    for (const page of [...this.initializing.values()])
      if ([...page.waiting.values()].some((sentAt) => now - sentAt >= ATTACH_PROBE_MS)) this.leave(page);
  }

  /** A tab stopped answering while Playwright initializes it, and
   * connecting would wait for it. Its session is detached: Chrome reports
   * that to Playwright, which stops waiting for the tab as for one that
   * closed. Then the gate attaches to the tab again; the new session is
   * probed like any open tab, withheld until the renderer answers, and
   * Playwright reports the tab as a new page. */
  private leave(page: Initializing): void {
    this.initializing.delete(page.sessionId);
    const detached = { reported: false };
    this.detached.set(page.sessionId, detached);
    // A closing connection sends nothing; it fails the connection anyway.
    this.request({ method: "Target.detachFromTarget", params: { sessionId: page.sessionId } }, (answer) => {
      if (!detached.reported) {
        // Still attached: Playwright keeps the tab, and it must not get a
        // second session for it.
        if (answer.error) return;
        // Chrome reports a detached session before it answers. Should it
        // not, Playwright still hears of it, once.
        detached.reported = true;
        this.forget(page.sessionId);
        this.queue.push({ message: { method: "Target.detachedFromTarget", params: { sessionId: page.sessionId, targetId: page.tab.targetId } } });
        this.pump();
      }
      // A tab closed meanwhile cannot be attached again; nothing waits for it.
      this.request({ method: "Target.attachToTarget", params: { targetId: page.tab.targetId, flatten: true } });
    });
  }
}
