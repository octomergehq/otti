/**
 * Isolated browser sessions. An r5d-browser runs one Chrome per named
 * session, each with its own profile, so an agent can be signed in to the same
 * site as several accounts at once. The default session is the browser's own
 * profile, as before sessions; a session made with `create_session` starts
 * empty and lasts until an agent or the user ends it.
 *
 * Each running session has its own Chrome, connection and BrowserRuntime. An
 * action goes to the session it names (`open_tab`) or to the session of its
 * tab: tab IDs are random UUIDs, so at most one session knows a tab. Downloads,
 * upload staging, recordings and wake events are shared by all sessions.
 *
 * State under the client's root (the default session keeps its own paths):
 *   sessions.json                       the sessions, and recently ended ones
 *   sessions/<id>/chrome-profile/       the session's Chrome profile
 *   sessions/<id>/run.lock              its run lock
 *   sessions/<id>/chrome-session.json   its running Chrome, for reconnecting
 *   sessions/<id>/chrome.log            its Chrome's own messages, since it last started
 *   sessions/<id>/tabs.json             its tabs' IDs, ownership and viewports
 *
 * A session's Chrome starts in the background when a tab is first opened in
 * it, stops after BROWSER_SESSION_IDLE_STOP_MS without tabs, and starts again,
 * still signed in, when a tab is next opened. Ending a session closes its
 * Chrome and only then deletes its directory. The default session's Chrome
 * opens at the client's start and the client stops when it quits, unless the
 * client was told to open it when it is needed (`OpenedWhenNeeded`): then it
 * comes and goes like the others'.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Browser, BrowserContext } from "playwright-core";
import { BrowserRuntime, type BrowserAction, type BrowserExecutionContext, type ChromeRestart, type TabInfo } from "./browser-runtime";
import { BrowserTabState } from "./browser-tab-state";
import { BrowserDispatchRefusal } from "./browser-refusal";
import { BrowserFailure } from "./browser-failure";
import { BrowserActionTimeout, fencedBrowserObject, outsideBrowserActions } from "./browser-action-deadline";
import { assertChromeProfileAvailable, connectRetainedChrome, prepareStableChrome, runningChromeRecord, type PreparedStableChrome, type StableChromeSession } from "./chrome-launcher";
import { markInDock } from "./dock-icon";
import { sessionLook } from "./window-theme";
import { ChromeInstallWatch, type ReplacedChrome } from "./chrome-install";
import { readChromeSession, writePrivateJson } from "./chrome-session-state";
import { diagnosticText } from "./diagnostic-redaction";
import type { GateFailure, GateListener } from "./unresponsive-tab-gate";
import { assertPrivatePath, readPrivateFile } from "./runtime/private-paths";
import type { BrowserProfiler } from "./browser-profiling";
import type { BrowserWakeEvents } from "./browser-wake-events";
import { DEFAULT_BROWSER_SESSION, MAX_BROWSER_SESSIONS, browserSessionNameProblem, isBrowserSessionAction, isBrowserSessionId } from "./browser-session-input";
import { browserNamed } from "./log-prefix";
import { tabInResult } from "./page-address";

/** A session whose Chrome has had no tabs this long is stopped to save memory.
 * It starts again, still signed in, when a tab is next opened in it. */
export const BROWSER_SESSION_IDLE_STOP_MS = 10 * 60_000;
/** Ended sessions are remembered this long, at most this many, with their tab
 * IDs: a chat's next action on one of their tabs is refused as ended. */
const ENDED_SESSIONS_KEPT = 20;
const ENDED_SESSION_TAB_IDS_KEPT = 50;
const ENDED_SESSION_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** An action on a tab no running session knows waits this long for sessions
 * still reconnecting after a restart. */
const RECONNECTING_WAIT_MS = 15_000;
/** One session's tab listing; a Chrome that does not answer in time keeps its
 * last tabs and does not hold up the other sessions. */
const SESSION_TABS_TIMEOUT_MS = 15_000;
/** Last-used times are written at most this often, and with every change of the sessions. */
const USAGE_WRITE_INTERVAL_MS = 30_000;
/** Between actions, each running Chrome's install is checked at most this
 * often, so the terminal says soon when one was replaced on disk. */
const INSTALL_CHECK_INTERVAL_MS = 15_000;
/** How long a lost connection waits before it reconnects: a Chrome that quit
 * closes its connection too, and its exit is usually noticed within this time
 * (`launch.exited`), so it is not reconnected to. */
const EXIT_NOTICE_MS = 500;
/** How long a reconnection that failed waits for Chrome's exit before the
 * terminal hears of it: a Chrome that quits closes its DevTools endpoint
 * before its process ends, and then its exit is what the terminal says. */
const QUIT_NOTICE_MS = 3_000;
/** After a Chrome's first download, when its icon in the Dock gets the mark
 * again: once Chrome drew its own there, and once more for a Mac that was busy. */
const MARK_AFTER_DOWNLOAD_MS = [2_000, 15_000];
/** Window colors that tell sessions' Chromes apart, as `#rrggbb`
 * (window-theme.ts). The purple comes last: it is the closest to the default
 * session's dark violet. */
const SESSION_COLORS = ["#188038", "#e37400", "#e52592", "#007b83", "#d93025", "#795548", "#1a73e8", "#9334e6"];

const SessionEntry = z
  .object({
    id: z.string().refine(isBrowserSessionId, "Not a browser session ID"),
    name: z.string().min(1).max(40),
    color: z.string().regex(/^#[0-9a-f]{6}$/),
    createdAt: z.string(),
    createdBySessionId: z.string().optional(),
    lastUsedAt: z.string().optional(),
    lastUsedBySessionId: z.string().optional(),
  })
  .strict();
type SessionEntry = z.infer<typeof SessionEntry>;
const EndedSession = z
  .object({ id: z.string(), name: z.string(), endedAt: z.string(), endedBySessionId: z.string().optional(), tabIds: z.array(z.string()) })
  .strict();
type EndedSession = z.infer<typeof EndedSession>;
const Registry = z
  .object({
    version: z.literal(1),
    defaultSession: z.object({ lastUsedAt: z.string().optional(), lastUsedBySessionId: z.string().optional() }).strict(),
    sessions: z.array(SessionEntry),
    ended: z.array(EndedSession),
  })
  .strict();
type Registry = z.infer<typeof Registry>;

/** A session as agents and Settings see it. `createdAt` is null for the default. */
export type BrowserSessionView = {
  id: string;
  name: string;
  default?: true;
  color?: string;
  running: boolean;
  tabCount: number;
  createdAt: string | null;
  createdBySessionId: string | null;
  lastUsedAt: string | null;
  lastUsedBySessionId: string | null;
};

/** Where one Chrome keeps its session record and tab state. */
export type ChromePaths = { record: string; tabs: string };

/** The default session's Chrome when it opens once it is needed, rather than
 * at the client's start. */
export type OpenedWhenNeeded = {
  paths: ChromePaths;
  /** The start that is prepared: Chrome can run here, and its profile is this
   * client's. None while its Chrome runs. */
  prepared?: PreparedStableChrome;
  /** Prepares the next start, once that Chrome quit. */
  prepare: () => PreparedStableChrome;
  /** Hears of a Chrome it opened. */
  opened: (launch: StableChromeSession) => void;
};

/** What every session's Chrome shares with the others. */
export type SessionResources = {
  root: string;
  downloads: string;
  uploads: string;
  playwrightDownloads: string;
  wakeEvents: BrowserWakeEvents;
  profiler: BrowserProfiler;
  /** The client is stopping: a reconnection or start in progress is dropped. */
  stopping: () => boolean;
  /** A line for the terminal. */
  log: (line: string) => void;
  /** False with `r5d-browser start --no-passkey-detection`: pages get no
   * passkey script, and passkey prompts are not reported. */
  passkeyDetection?: boolean;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Waits for `work` at most `ms`, with the timer cleared either way: a
 * pending one would keep a stopping client running until it fired. */
const settleWithin = (work: Promise<unknown>, ms: number) => withTimeout(work, ms).then(() => undefined, () => undefined);

/** The versions of a Chrome replaced on disk, for the terminal. */
function installedSentence(replaced: ReplacedChrome): string {
  return replaced.installedVersion
    ? `it runs ${replaced.runningVersion}, and ${replaced.appPath} now holds ${replaced.installedVersion}`
    : `it runs ${replaced.runningVersion}, and its files are gone from ${replaced.appPath}`;
}

/** A message Playwright could not handle, named without its params, which
 * can hold page data: its ID, session and method, and what was thrown. */
function describeGateFailure(failure: GateFailure): string {
  const what =
    failure.id !== undefined ? `the answer ${failure.id}${failure.method ? ` to ${failure.method}` : ""}` : `the event ${failure.method ?? "without a method"}`;
  const where = failure.sessionId ? ` on session ${failure.sessionId}` : " on the browser connection";
  const thrown =
    failure.error instanceof Error ? `${failure.error.name}: ${diagnosticText(failure.error.message)}` : diagnosticText(String(failure.error));
  return `${what}${where} (${thrown.slice(0, 300)})`;
}
function withTimeout<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The running Chrome of one browser session: its connection and the runtime
 * that acts on its tabs. After an action outlives its deadline, Playwright
 * could not handle a message from Chrome, or the connection was lost
 * while Chrome still runs (Windows closes it when the computer sleeps),
 * it reconnects to the same Chrome, revoking the old
 * connection's objects first. */
export class SessionChrome {
  generation = 0;
  available = true;
  /** Closed on purpose: idle, ended or the client stopping. */
  closing = false;
  /** Its process ended (`launch.exited`): a lost connection is not reconnected. */
  private quit = false;
  /** A lost connection is being reconnected: the terminal hears how it went. */
  private lost = false;
  /** The terminal heard that reconnecting after a lost connection failed. */
  private lostReported = false;
  /** Its tabs at the last listing, labelled with the session. */
  tabs: TabInfo[] = [];
  /** Since when it has had no tabs. */
  emptySince?: number;
  connection: Browser;
  runtime: BrowserRuntime;
  /** Whether this Chrome can still start processes. */
  readonly install: ChromeInstallWatch;
  private recovering?: Promise<void>;
  /** It downloaded something since this client connected to it. */
  private downloaded = false;

  constructor(
    readonly id: string,
    readonly launch: StableChromeSession,
    private readonly paths: ChromePaths,
    private readonly shared: SessionResources,
    /** The session's name, for messages. */
    readonly name: string,
    /** Opens in the background and comes and goes: a session's, and the
     * default's when it opens once it is needed. Otherwise the client stops
     * when this Chrome quits. */
    private readonly inBackground: boolean = id !== DEFAULT_BROWSER_SESSION,
  ) {
    this.connection = launch.browser;
    this.install = new ChromeInstallWatch(launch.chromePath, launch.chromeVersion, (replaced) => this.installChanged(replaced));
    this.runtime = this.makeRuntime(launch.context);
    this.mark();
    launch.listen(this.connectionListener());
    void launch.exited.then(() => {
      this.quit = true;
    });
    this.watch(launch.browser);
  }

  /** Reconnects when this connection is lost while Chrome still runs. One
   * this client closed itself (a recovery, a release, the client stopping)
   * is not reconnected, nor is one of a Chrome that quit: `launch.exited` ends
   * its session, and the default session's ends the client. The terminal
   * hears once it is reconnected, or that it could not be while Chrome still
   * runs (`recover`). The wait never keeps the process running: a client that
   * stops closes this connection too, and exits as soon as it disconnected. */
  private watch(connection: Browser): void {
    const own = this.generation;
    const lost = () => {
      setTimeout(() => {
        if (own !== this.generation || this.closing || this.quit || this.shared.stopping()) return;
        this.lost = true;
        this.recover();
      }, EXIT_NOTICE_MS).unref();
    };
    if (connection.isConnected()) connection.once("disconnected", lost);
    else lost();
  }

  /** Puts the mark on this Chrome's icon in the Dock (dock-icon.ts). It stays
   * for as long as Chrome runs, also without this client. */
  private mark(): void {
    void markInDock(this.connection, this.launch.chromePath).catch(() => undefined);
  }

  /** Chrome's first download puts Chrome's own icon back, with the download's
   * progress; a mark that comes after it stays. */
  private downloadStarted(): void {
    if (this.downloaded) return;
    this.downloaded = true;
    for (const ms of MARK_AFTER_DOWNLOAD_MS)
      setTimeout(() => {
        if (!this.closing && this.connection.isConnected()) this.mark();
      }, ms).unref();
  }

  /** How the terminal names this session's Chrome after a lost connection. */
  private lostConnection(): string {
    return this.id === DEFAULT_BROWSER_SESSION
      ? "Lost the connection to Chrome, which still runs"
      : `Browser session "${this.name}": lost the connection to its Chrome, which still runs`;
  }

  private makeRuntime(context: BrowserContext): BrowserRuntime {
    const own = this.generation;
    return new BrowserRuntime(
      fencedBrowserObject(context, () => own === this.generation),
      this.shared.downloads,
      this.shared.uploads,
      this.shared.wakeEvents,
      this.shared.profiler,
      // Only a default session's Chrome that opens at the client's start opens its first window in front.
      {
        tabStatePath: this.paths.tabs,
        backgroundWindows: this.inBackground,
        downloadStarted: () => this.downloadStarted(),
        chromeRestart: () => this.restartRequired(),
        passkeyDetection: this.shared.passkeyDetection,
      },
    );
  }

  /** What the current connection's gate reports. A message Playwright
   * could not handle leaves its state unknown, so the connection is replaced,
   * as after an action deadline, and the action in progress fails. A renderer
   * that crashed may mean Chrome was replaced on disk. */
  private connectionListener(): GateListener {
    const own = this.generation;
    return {
      failed: (failure) => {
        if (own !== this.generation || this.closing) return;
        this.shared.log(`${this.subject()} sent a message that could not be handled: ${describeGateFailure(failure)}. Reconnecting to it.`);
        this.recover();
      },
      crashed: () => {
        if (own === this.generation && !this.closing) this.install.check();
      },
    };
  }

  /** This Chrome as the terminal names it. */
  private subject(): string {
    return this.id === DEFAULT_BROWSER_SESSION ? "Chrome" : `Browser session "${this.name}": its Chrome`;
  }

  /** The terminal hears once when this Chrome was replaced on disk, and when
   * it can start pages again, for example once the files are back. */
  private installChanged(replaced: ReplacedChrome | undefined): void {
    if (!replaced) {
      this.shared.log(`${this.subject()} can start pages again; browser actions in it are no longer refused.`);
      return;
    }
    const quit =
      this.id === DEFAULT_BROWSER_SESSION
        ? this.inBackground
          ? "Quit this Chrome: it opens again on the new version, still signed in, when an agent next needs it; its tabs close."
          : "Quit this Chrome (r5d-browser stops with it), then run r5d-browser start again: Chrome reopens its tabs."
        : `Quit that Chrome: bring one of its windows to the front with a tab link and press ⌘Q, or run kill ${this.launch.chromePid}. It starts again on the new version, still signed in, when a tab is next opened in the session; its tabs close.`;
    this.shared.log(
      `${this.subject()} was replaced on disk while it ran: ${installedSentence(replaced)}. It can no longer start pages, so browser actions in it that need one are refused until it restarts. ${quit}`,
    );
  }

  /** Why actions that need a page must wait for this Chrome to restart, while
   * it cannot start processes. Checked for each such action. */
  private restartRequired(): ChromeRestart | undefined {
    const replaced = this.install.check();
    if (!replaced) return undefined;
    const pid = this.launch.chromePid;
    const chrome = { runningVersion: replaced.runningVersion, installedVersion: replaced.installedVersion, appPath: replaced.appPath, pid };
    const what = replaced.installedVersion
      ? `it runs Chrome ${replaced.runningVersion}, but ${replaced.appPath} was replaced with ${replaced.installedVersion} while it ran, for example by a managed update`
      : `it runs Chrome ${replaced.runningVersion}, but its files were removed from ${replaced.appPath} while it ran, for example by a managed update`;
    if (this.id === DEFAULT_BROWSER_SESSION)
      return {
        reason: `This browser's Chrome can no longer start pages: ${what}.`,
        details: {
          chrome,
          browserSession: { id: this.id, name: this.name },
          recovery: browserNamed(
            this.inBackground
              ? "This Chrome must be quit. Until then every browser action in it that needs a page is refused, so do not retry: tell the user that r5d-browser's Chrome must be quit. The next browser_open_tab opens it again on the new version, still signed in; its tabs are gone, so list tabs again afterwards. Listing, closing and bringing tabs to the front still work."
              : "This Chrome must be quit and started again. Until then every browser action in it that needs a page is refused, so do not retry: tell the user that r5d-browser's Chrome must be restarted. They quit that Chrome (r5d-browser stops with it) and run r5d-browser start again; Chrome reopens its tabs with new tab IDs, so list tabs again afterwards. Listing, closing and bringing tabs to the front still work."),
        },
      };
    const session = `browser session "${this.name}"`;
    const quit = this.tabs.length
      ? `link one of its tabs so that they can bring its window to the front and quit it (⌘Q), or have them run kill ${pid}`
      : `have them run kill ${pid}; without tabs it also quits by itself ${BROWSER_SESSION_IDLE_STOP_MS / 60_000} minutes after its last use`;
    return {
      reason: `The Chrome of ${session} can no longer start pages: ${what}.`,
      details: {
        chrome,
        browserSession: { id: this.id, name: this.name },
        recovery: `That Chrome must be quit. Until then every browser action in ${session} that needs a page is refused, so do not retry: tell the user that the Chrome of ${session} must be quit, and ${quit}. The session's next browser_open_tab starts it again on the new version, still signed in; its tabs are gone, so list tabs again afterwards. Other sessions keep working unless they report this too.`,
      },
    };
  }

  /** An action on this Chrome; one whose connection is being replaced times out.
   * An action restarts the idle time: the tab it opened is listed only at the
   * next listing, after the idle check that follows it. One refused because
   * this Chrome can no longer start pages did not use it. */
  async execute(action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext): Promise<unknown> {
    if (!this.available) throw new BrowserActionTimeout();
    const idleSince = this.emptySince;
    this.emptySince = undefined;
    let used = true;
    try {
      return await this.runtime.execute(action, input, execution);
    } catch (error) {
      if (error instanceof BrowserDispatchRefusal && error.code === "chrome_restart_required") used = false;
      throw error;
    } finally {
      this.emptySince = used ? undefined : idleSince;
    }
  }

  /** Revokes this connection's objects and reconnects to the same Chrome, in
   * the background and bounded; a tab stuck in a script cannot hold it. */
  recover(): void {
    this.available = false;
    if (this.recovering || this.closing) return;
    this.runtime.suspendForRecovery();
    this.generation++; // Revoke all objects before attempting any asynchronous recovery.
    void this.connection.close().catch(() => undefined); // CDP disconnect, never Browser.close.
    this.recovering = (async () => {
      const record = readChromeSession(this.paths.record);
      if (!record) throw new Error("Retained Chrome identity unavailable");
      const next = await connectRetainedChrome(record.webSocketDebuggerUrl, {
        timeout: 10_000,
        artifactsDir: this.shared.playwrightDownloads,
        listener: this.connectionListener(),
      });
      if (this.shared.stopping() || this.closing) {
        await next.close();
        return;
      }
      const context = next.contexts()[0];
      if (!context) {
        await next.close();
        throw new Error("Chrome context unavailable");
      }
      this.connection = next;
      this.runtime = this.makeRuntime(context);
      this.mark();
      this.available = true;
      this.watch(next);
      if (this.lost) {
        this.shared.log(
          this.lostReported
            ? this.id === DEFAULT_BROWSER_SESSION
              ? "Reconnected to Chrome."
              : `Browser session "${this.name}": reconnected to its Chrome.`
            : `${this.lostConnection()}; reconnected to it.`,
        );
        this.lost = this.lostReported = false;
      }
      this.install.check();
    })()
      .catch(async (error) => {
        if (!this.lost || this.lostReported) return;
        // A Chrome that quits closes its endpoint before its process ends: then its exit is what the terminal says.
        const quit = await Promise.race([
          this.launch.exited.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), QUIT_NOTICE_MS).unref()),
        ]);
        if (quit || this.closing || this.shared.stopping()) return;
        this.lostReported = true;
        const reason = message(error).split("\n")[0]!.slice(0, 200);
        this.shared.log(`${this.lostConnection()}, and could not reconnect to it yet (${reason}); trying again.`);
      })
      .finally(() => {
        this.recovering = undefined;
      });
  }

  /** Stops using this Chrome before it closes or the client lets go of it:
   * its objects are revoked, its upload staging closed and its recordings
   * interrupted. Its tabs' records stay for the next start. */
  release(): void {
    if (this.closing) return;
    this.closing = true;
    this.available = false;
    this.runtime.closeUploads();
    this.shared.profiler.interruptOwner(this.runtime);
    this.generation++;
  }

  /** Closes a replacement connection a recovery made; the launch's own is closed by the launch. */
  async disconnect(): Promise<void> {
    if (this.connection !== this.launch.browser) await this.connection.close().catch(() => undefined);
  }
}

/** Stands in for the default session's Chrome while that isn't open: no page,
 * and nothing it could tell. */
const NO_CHROME = { pages: () => [], on: () => undefined, browser: () => null } as unknown as BrowserContext;

/** The client's browser sessions: the default session's Chrome, which the
 * client launches at start or once it is needed, and the sessions' Chromes,
 * started on demand. */
export class BrowserSessions {
  private registry: Registry;
  private readonly running = new Map<string, SessionChrome>();
  /** Sessions whose Chrome is starting or reconnecting. */
  private readonly starting = new Map<string, Promise<SessionChrome>>();
  private usageWrittenAt = 0;
  private usageChanged = false;
  private filesOnly?: BrowserRuntime;

  constructor(
    /** `launchedByUpdater`: the update launcher started this client, so its
     * start may be an update's restart (personal-main.ts). */
    private readonly options: SessionResources & { chromePath?: string; launchedByUpdater?: boolean },
    /** The default session's Chrome that runs at the client's start: always,
     * unless it opens once it is needed; then only one that the last run left
     * open. */
    defaultChrome: SessionChrome | undefined,
    private readonly whenNeeded?: OpenedWhenNeeded,
  ) {
    this.registry = readRegistry(this.registryPath());
    if (!defaultChrome) return;
    this.running.set(DEFAULT_BROWSER_SESSION, defaultChrome);
    if (whenNeeded) void defaultChrome.launch.exited.then(() => this.exited(defaultChrome));
  }

  /** The default session's Chrome, while it is open. */
  get defaultChrome(): SessionChrome | undefined {
    return this.running.get(DEFAULT_BROWSER_SESSION);
  }

  /** What acts for the default session: its Chrome, or without one its files
   * alone. Such a runtime has no tab, so it lists, copies and deletes
   * downloads, and refuses an action on a tab as one on a tab that is gone. */
  private forDefault(): { id: string; execute: SessionChrome["execute"] } {
    if (this.defaultChrome) return this.defaultChrome;
    this.filesOnly ??= new BrowserRuntime(NO_CHROME, this.options.downloads, this.options.uploads, this.options.wakeEvents, this.options.profiler, {
      tabStatePath: path.join(this.options.root, "no-chrome.tabs.json"),
    });
    const runtime = this.filesOnly;
    return { id: DEFAULT_BROWSER_SESSION, execute: (action, input, execution) => runtime.execute(action, input, execution) };
  }

  private registryPath() {
    return path.join(this.options.root, "sessions.json");
  }

  private save() {
    writePrivateJson(this.registryPath(), this.registry);
    this.usageWrittenAt = Date.now();
    this.usageChanged = false;
  }

  /** The sessions' last-used times, written at most every USAGE_WRITE_INTERVAL_MS. */
  flush() {
    if (!this.usageChanged) return;
    try {
      this.save();
    } catch {
      // Last-used times are informational: the next write carries them.
    }
  }

  /** A session by its name (without case) or ID; the default when omitted. */
  private resolve(reference: unknown): { id: string; name: string; entry?: SessionEntry } {
    const wanted = reference === undefined ? DEFAULT_BROWSER_SESSION : String(reference);
    if (wanted.toLowerCase() === DEFAULT_BROWSER_SESSION) return { id: DEFAULT_BROWSER_SESSION, name: DEFAULT_BROWSER_SESSION };
    const entry =
      this.registry.sessions.find((session) => session.id === wanted) ?? this.registry.sessions.find((session) => session.name.toLowerCase() === wanted.toLowerCase());
    if (entry) return { id: entry.id, name: entry.name, entry };
    const ended = this.registry.ended.find((session) => session.id === wanted || session.name.toLowerCase() === wanted.toLowerCase());
    if (ended)
      throw new BrowserDispatchRefusal(
        "browser_session_ended",
        `Browser session "${ended.name}" was ended at ${ended.endedAt}: its Chrome was closed and its sign-ins and site data deleted. Create a new session with browser_create_session, or use one that browser_list_sessions lists.`,
        { browserSession: { id: ended.id, name: ended.name } },
      );
    throw new BrowserDispatchRefusal(
      "browser_session_not_found",
      `This browser has no session named ${JSON.stringify(wanted)} or with that ID. browser_list_sessions lists its sessions; browser_create_session creates one.`,
    );
  }

  /** A session's ID and name, for labels; an ended one keeps its ID as its name. */
  private label(id: string): { id: string; name: string } {
    if (id === DEFAULT_BROWSER_SESSION) return { id, name: DEFAULT_BROWSER_SESSION };
    return { id, name: this.registry.sessions.find((session) => session.id === id)?.name ?? id };
  }

  private view(id: string): BrowserSessionView {
    const chrome = this.running.get(id);
    const running = !!chrome && !chrome.closing;
    if (id === DEFAULT_BROWSER_SESSION) {
      const usage = this.registry.defaultSession;
      return {
        id, name: DEFAULT_BROWSER_SESSION, default: true, running, tabCount: chrome?.tabs.length ?? 0,
        createdAt: null, createdBySessionId: null, lastUsedAt: usage.lastUsedAt ?? null, lastUsedBySessionId: usage.lastUsedBySessionId ?? null,
      };
    }
    const entry = this.registry.sessions.find((session) => session.id === id)!;
    return {
      id, name: entry.name, color: entry.color, running, tabCount: running ? chrome.tabs.length : 0,
      createdAt: entry.createdAt, createdBySessionId: entry.createdBySessionId ?? null,
      lastUsedAt: entry.lastUsedAt ?? null, lastUsedBySessionId: entry.lastUsedBySessionId ?? null,
    };
  }

  /** Every session, the default first. */
  list(): BrowserSessionView[] {
    return [this.view(DEFAULT_BROWSER_SESSION), ...this.registry.sessions.map((session) => this.view(session.id))];
  }

  /** What the browser reports to r5d: its sessions, for Settings, and the
   * tab IDs of recently ended ones, so that r5d refuses an action on one of
   * their tabs as ended before it is queued. */
  metadata() {
    const cutoff = Date.now() - ENDED_SESSION_RETENTION_MS;
    return {
      browserSessions: this.list(),
      endedBrowserSessions: this.registry.ended
        .filter((session) => Date.parse(session.endedAt) >= cutoff)
        .map(({ id, name, endedAt, tabIds }) => ({ id, name, endedAt, tabIds })),
    };
  }

  /** The running Chrome an action addresses, if any: the one to reconnect
   * when the action outlives its deadline. */
  addressed(action: BrowserAction, input: Record<string, unknown>): SessionChrome | undefined {
    if (isBrowserSessionAction(action) || action === "list_tabs") return undefined;
    if (action === "open_tab") {
      try {
        return this.running.get(this.resolve(input.session).id);
      } catch {
        return undefined;
      }
    }
    if (typeof input.tabId === "string") for (const chrome of this.running.values()) if (chrome.runtime.knowsTab(input.tabId)) return chrome;
    return this.defaultChrome;
  }

  hasPendingInteraction(): boolean {
    return [...this.running.values()].some((chrome) => chrome.runtime.hasPendingInteraction());
  }

  /** The running session whose Chrome has this tab now, for a remote
   * takeover: none while that Chrome reconnects. */
  takeoverChrome(tabId: string): SessionChrome | undefined {
    for (const chrome of this.running.values()) if (!chrome.closing && chrome.available && chrome.runtime.knowsTab(tabId)) return chrome;
    return undefined;
  }

  async execute(action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext): Promise<unknown> {
    switch (action) {
      case "create_session":
        return this.create(input, execution);
      case "list_sessions":
        return { sessions: this.list() };
      case "end_session":
        return await this.end(input, execution);
      case "list_tabs":
        return { tabs: (await this.collectTabs(true)).map(tabInResult) };
      case "list_downloads":
      case "get_download":
      case "delete_download":
        // One downloads folder for every session.
        return await this.forDefault().execute(action, input, execution);
      case "open_tab": {
        const session = this.resolve(input.session);
        const { session: _session, ...tabInput } = input;
        const chrome = await this.ensureRunning(session);
        this.used(session.id, execution);
        return labelled(session, await chrome.execute(action, tabInput, execution));
      }
      default: {
        const chrome = typeof input.tabId === "string" ? await this.chromeOfTab(input.tabId) : this.forDefault();
        this.used(chrome.id, execution);
        return labelled(this.label(chrome.id), await chrome.execute(action, input, execution));
      }
    }
  }

  /** Every running session's tabs. Each Chrome answers on its own: one that
   * does not answer, or is reconnecting, keeps its last tabs and does not hold
   * up the others. `fresh` refreshes window IDs. */
  async collectTabs(fresh = false): Promise<TabInfo[]> {
    const lists = await Promise.all(
      [...this.running.values()].map(async (chrome) => {
        if (chrome.closing) return [];
        if (!chrome.available) {
          chrome.recover();
          return chrome.tabs;
        }
        const browserSession = this.label(chrome.id);
        try {
          chrome.tabs = (await withTimeout(chrome.runtime.listTabs({ fresh }), SESSION_TABS_TIMEOUT_MS)).map((tab) => ({ ...tab, browserSession }));
        } catch {
          // Its last tabs stand until it answers again.
        }
        return chrome.tabs;
      }),
    );
    return lists.flat();
  }

  /** The running session whose Chrome has this tab. A tab of an ended session
   * is refused as ended; one no session knows goes to the default session,
   * whose runtime refuses it as before sessions. */
  private async chromeOfTab(tabId: string): Promise<{ id: string; execute: SessionChrome["execute"] }> {
    for (let waited = false; ; waited = true) {
      for (const chrome of this.running.values()) if (!chrome.closing && chrome.runtime.knowsTab(tabId)) return chrome;
      const ended = this.registry.ended.find((session) => session.tabIds.includes(tabId));
      if (ended)
        throw new BrowserDispatchRefusal(
          "browser_session_ended",
          `Tab ${tabId} was in browser session "${ended.name}", which was ended at ${ended.endedAt}: its Chrome was closed and its sign-ins and site data deleted, so the tab is gone. The action was not sent.`,
          { tabId, browserSession: { id: ended.id, name: ended.name } },
        );
      if (waited || !this.starting.size) return this.forDefault();
      // A session reconnecting after a restart knows its tabs once connected.
      await settleWithin(Promise.allSettled([...this.starting.values()]), RECONNECTING_WAIT_MS);
    }
  }

  private used(id: string, execution: BrowserExecutionContext) {
    if (!execution.sessionId) return;
    const target = id === DEFAULT_BROWSER_SESSION ? this.registry.defaultSession : this.registry.sessions.find((session) => session.id === id);
    if (!target) return;
    target.lastUsedAt = new Date().toISOString();
    target.lastUsedBySessionId = execution.sessionId;
    this.usageChanged = true;
    if (Date.now() - this.usageWrittenAt >= USAGE_WRITE_INTERVAL_MS) this.flush();
  }

  private create(input: Record<string, unknown>, execution: BrowserExecutionContext) {
    const problem = browserSessionNameProblem(input.name);
    if (problem) throw new BrowserDispatchRefusal("browser_session_name_invalid", problem);
    const name = input.name as string;
    const taken = this.registry.sessions.find((session) => session.name.toLowerCase() === name.toLowerCase());
    if (taken)
      throw new BrowserDispatchRefusal(
        "browser_session_exists",
        `This browser already has a session named "${taken.name}". Open tabs in it with browser_open_tab's session, or choose another name.`,
        { browserSession: this.view(taken.id) },
      );
    if (this.registry.sessions.length >= MAX_BROWSER_SESSIONS)
      throw new BrowserDispatchRefusal(
        "browser_session_limit",
        `This browser already holds ${MAX_BROWSER_SESSIONS} sessions besides the default, its limit. End one that is no longer needed with browser_end_session (browser_list_sessions lists them), then create this one.`,
      );
    const used = new Set(this.registry.sessions.map((session) => session.color));
    const entry: SessionEntry = {
      id: randomUUID(),
      name,
      color: SESSION_COLORS.find((color) => !used.has(color)) ?? SESSION_COLORS[this.registry.sessions.length % SESSION_COLORS.length]!,
      createdAt: new Date().toISOString(),
      ...(execution.sessionId ? { createdBySessionId: execution.sessionId } : {}),
    };
    createSessionDirectory(this.options.root, entry);
    this.registry.sessions.push(entry);
    try {
      this.save();
    } catch (error) {
      this.registry.sessions = this.registry.sessions.filter((session) => session.id !== entry.id);
      removeSessionDirectory(this.options.root, entry.id);
      throw error;
    }
    this.options.log(`Browser session "${name}" created; its Chrome starts in the background when a tab is opened in it.`);
    return { created: true, browserSession: this.view(entry.id) };
  }

  /** The session's Chrome, started or reconnected first when it is not running.
   * `restartLeftover` only at the client's start (`resumeRunning`): a Chrome
   * left over from an earlier window server is then restarted, reopening its
   * tabs in windows that come to the front once (closeLeftoverChrome), unless
   * the start is an update's restart (the launch tells it by the launcher's
   * age, `launchedByUpdater`). Otherwise, as when an agent's action starts it,
   * such a Chrome is reconnected as before: an action never brings a window to
   * the front. */
  private async ensureRunning(session: { id: string; entry?: SessionEntry }, restartLeftover = false): Promise<SessionChrome> {
    const { id, entry } = session;
    const running = this.running.get(id);
    // A default session's Chrome that opened at the client's start: when it quits, the client stops.
    if (running && (!running.closing || (!entry && !this.whenNeeded))) return running;
    let starting = this.starting.get(id);
    if (!starting) {
      // Outside the action's deadline: a start that outlives one action
      // still completes, and later actions use it.
      starting = outsideBrowserActions(() => (entry ? this.start(entry, restartLeftover) : this.startDefault())).finally(() => this.starting.delete(id));
      this.starting.set(id, starting);
    }
    return await starting;
  }

  /** Opens the default session's Chrome, in the background, once an agent
   * opens a tab in it. */
  private async startDefault(): Promise<SessionChrome> {
    const { whenNeeded } = this;
    if (!whenNeeded) throw new BrowserFailure("browser_session_start_failed", "Chrome is not open, and the browser client is stopping.");
    let launch: StableChromeSession;
    try {
      const prepared = whenNeeded.prepared ?? whenNeeded.prepare();
      whenNeeded.prepared = undefined;
      launch = await prepared.launch();
    } catch (error) {
      this.prepareDefault();
      throw new BrowserFailure("browser_session_start_failed", `Could not open Chrome: ${message(error)}`);
    }
    if (this.options.stopping()) {
      await launch.detach().catch(() => undefined);
      throw new BrowserFailure("browser_session_start_failed", "The browser client is stopping; Chrome was not opened.");
    }
    // It started afresh, without the tabs of its last run: their IDs are gone.
    if (!launch.resumed) fs.rmSync(whenNeeded.paths.tabs, { force: true });
    const chrome = new SessionChrome(DEFAULT_BROWSER_SESSION, launch, whenNeeded.paths, this.options, DEFAULT_BROWSER_SESSION, true);
    this.running.set(DEFAULT_BROWSER_SESSION, chrome);
    void launch.exited.then(() => this.exited(chrome));
    whenNeeded.opened(launch);
    return chrome;
  }

  /** Prepares the default session's next start, which holds its profile for
   * this client meanwhile. When it can't, the start itself says why. */
  private prepareDefault(): void {
    const { whenNeeded } = this;
    if (!whenNeeded || whenNeeded.prepared || this.options.stopping()) return;
    try {
      whenNeeded.prepared = whenNeeded.prepare();
    } catch {
      // Chrome was removed, or its profile is open elsewhere: the next start looks again.
    }
  }

  /** Starts the session's Chrome in the background, or reconnects to the one
   * an earlier start left running, after the same checks as the default's.
   * With `restartLeftover`, one left over from an earlier window server,
   * whose windows cannot appear on any screen, is closed and started again
   * (closeLeftoverChrome), except at an update's restart. */
  private async start(entry: SessionEntry, restartLeftover: boolean): Promise<SessionChrome> {
    const paths = sessionPaths(this.options.root, entry.id);
    let launch: StableChromeSession;
    try {
      const prepared = prepareStableChrome({
        profilePath: paths.profile,
        chromePath: this.options.chromePath,
        playwrightDownloadsPath: this.options.playwrightDownloads,
        lockPath: paths.lock,
        sessionPath: paths.record,
        logPath: paths.log,
        background: true,
        theme: { look: sessionLook(entry.color), directory: paths.theme },
        restartLeftover,
        launchedByUpdater: this.options.launchedByUpdater,
        onNotice: (notice) => this.options.log(`Browser session "${entry.name}": ${notice}`),
      });
      launch = await prepared.launch();
    } catch (error) {
      throw new BrowserFailure("browser_session_start_failed", `Could not start the Chrome of browser session "${entry.name}": ${message(error)}`);
    }
    if (this.options.stopping()) {
      await launch.detach().catch(() => undefined);
      throw new BrowserFailure("browser_session_start_failed", `The browser client is stopping; browser session "${entry.name}" was not started.`);
    }
    if (!this.registry.sessions.some((session) => session.id === entry.id)) {
      await launch.close().catch(() => undefined);
      throw new BrowserFailure("browser_session_start_failed", `Browser session "${entry.name}" was ended while its Chrome started.`);
    }
    // A Chrome that started afresh has no tabs, and one that reopened a
    // leftover's has new targets: the tab IDs of the last run are gone.
    if (!launch.resumed) fs.rmSync(paths.tabs, { force: true });
    const chrome = new SessionChrome(entry.id, launch, paths, this.options, entry.name);
    this.running.set(entry.id, chrome);
    // One that exited is cleaned up; a lost connection to one that still runs is reconnected (SessionChrome).
    void launch.exited.then(() => this.exited(chrome));
    const unresponsive = launch.unresponsiveTabs();
    this.options.log(
      `Browser session "${entry.name}": ${launch.resumed ? "reconnected to its Chrome" : launch.restartedLeftover ? "restarted its Chrome" : "started its Chrome in the background"}.` +
        (unresponsive.length ? ` Not responding yet: ${unresponsive.map((tab) => `"${tab.title || "Untitled"}" (${tab.url || "no address"})`).join(", ")}.` : ""),
    );
    // A Chrome left running at the last stop may have been replaced on disk since.
    chrome.install.check();
    return chrome;
  }

  /** Its Chrome quit by itself, for example the user quit it: the session
   * stays, and its Chrome starts again when a tab is opened in it. So does the
   * default session, when its Chrome opens once it is needed. */
  private async exited(chrome: SessionChrome): Promise<void> {
    if (chrome.closing || this.running.get(chrome.id) !== chrome) return;
    this.running.delete(chrome.id);
    chrome.release();
    await chrome.disconnect();
    // Removes its Chrome session record and releases its run lock.
    await chrome.launch.close().catch(() => undefined);
    if (chrome.id === DEFAULT_BROWSER_SESSION) {
      this.prepareDefault();
      this.options.log("Chrome quit. It opens again, still signed in, when an agent opens a tab.");
      return;
    }
    const entry = this.registry.sessions.find((session) => session.id === chrome.id);
    if (entry) this.options.log(`Browser session "${entry.name}": its Chrome quit. It starts again, still signed in, when a tab is opened in it.`);
  }

  /** Closes a session's Chrome on purpose. A Chrome this client launched is
   * terminated if it does not quit; one it reconnected to that does not quit
   * throws, and is not marked as closed. */
  private async stop(chrome: SessionChrome): Promise<void> {
    if (this.running.get(chrome.id) === chrome) this.running.delete(chrome.id);
    chrome.release();
    await chrome.disconnect();
    await chrome.launch.close();
    if (chrome.id === DEFAULT_BROWSER_SESSION) this.prepareDefault();
  }

  /** Stops the Chrome of each session that has had no tabs, and downloaded
   * nothing, for BROWSER_SESSION_IDLE_STOP_MS: the default's only when it opens
   * once it is needed. Called between actions, after a listing. */
  async stopIdle(now = Date.now()): Promise<void> {
    for (const chrome of [...this.running.values()]) {
      if ((chrome.id === DEFAULT_BROWSER_SESSION && !this.whenNeeded) || chrome.closing) continue;
      if (chrome.tabs.length || !chrome.available || chrome.runtime.hasPendingInteraction() || chrome.runtime.downloadsInProgress) {
        chrome.emptySince = undefined;
        continue;
      }
      chrome.emptySince ??= now;
      if (now - chrome.emptySince < BROWSER_SESSION_IDLE_STOP_MS) continue;
      const { id, name } = this.label(chrome.id);
      const minutes = BROWSER_SESSION_IDLE_STOP_MS / 60_000;
      try {
        await this.stop(chrome);
        this.options.log(
          id === DEFAULT_BROWSER_SESSION
            ? `Closed Chrome after ${minutes} minutes without tabs. It opens again, still signed in, when an agent opens a tab.`
            : `Browser session "${name}": stopped its Chrome after ${minutes} minutes without tabs. It starts again, still signed in, when a tab is opened in it.`,
        );
      } catch (error) {
        const subject = id === DEFAULT_BROWSER_SESSION ? "Chrome" : `Browser session "${name}": its Chrome`;
        this.options.log(`${subject} did not quit when it was stopped for being idle (${message(error)}).`);
      }
    }
  }

  /** Checks, now and then, whether each running Chrome was replaced on disk,
   * so the terminal says so without waiting for an action. Called
   * between actions. */
  checkInstalls(): void {
    for (const chrome of this.running.values()) if (!chrome.closing) chrome.install.poll(INSTALL_CHECK_INTERVAL_MS);
  }

  /** Ends a session: closes its Chrome, then deletes its directory with its
   * profile (sign-ins, cookies, site data, history). Any agent may end any
   * session but the default, whichever chat holds its tabs. */
  private async end(input: Record<string, unknown>, execution: BrowserExecutionContext) {
    const session = this.resolve(input.session);
    if (!session.entry)
      throw new BrowserDispatchRefusal(
        "browser_session_default",
        "The default session is the browser's own profile, and cannot be ended. Only sessions made with browser_create_session can.",
      );
    const entry = session.entry;
    const failed = (reason: string) =>
      new BrowserFailure("browser_session_end_failed", `Browser session "${entry.name}" was not ended: ${reason} Nothing was deleted; ending it again is safe.`);
    // A start in progress finishes first, so that its Chrome closes too.
    await this.starting.get(entry.id)?.catch(() => undefined);
    const paths = sessionPaths(this.options.root, entry.id);
    let chrome = this.running.get(entry.id);
    // A Chrome of this session that runs without this client is reconnected to close it.
    if (!chrome && liveChromeRecord(paths.record)) {
      try {
        chrome = await this.ensureRunning(session);
      } catch (error) {
        throw failed(`its Chrome is still running, and this client could not reconnect to it to close it (${message(error)}). Quit that Chrome, then end the session again.`);
      }
    }
    const tabIds = new Set<string>(chrome ? [...chrome.runtime.knownTabIds(), ...chrome.tabs.map((tab) => tab.tabId)] : storedTabIds(paths.tabs));
    let closedTabs = chrome?.tabs.length ?? 0;
    if (chrome) {
      // Its tabs now, not at the last listing; a Chrome that does not answer keeps the last count.
      const open = await withTimeout(chrome.runtime.listTabs({ fresh: false }), 5_000).catch(() => undefined);
      if (open) {
        closedTabs = open.length;
        for (const tab of open) tabIds.add(tab.tabId);
      }
      try {
        await this.stop(chrome);
      } catch (error) {
        throw failed(`its Chrome did not quit (${message(error)}). Quit that Chrome, then end the session again.`);
      }
    }
    // Only once no Chrome uses its profile.
    if (liveChromeRecord(paths.record)) throw failed("its Chrome is still running. Quit that Chrome, then end the session again.");
    try {
      assertChromeProfileAvailable(paths.profile);
    } catch (error) {
      throw failed(message(error));
    }
    removeSessionDirectory(this.options.root, entry.id);
    const cutoff = Date.now() - ENDED_SESSION_RETENTION_MS;
    this.registry.sessions = this.registry.sessions.filter((other) => other.id !== entry.id);
    this.registry.ended = [
      {
        id: entry.id,
        name: entry.name,
        endedAt: new Date().toISOString(),
        ...(execution.sessionId ? { endedBySessionId: execution.sessionId } : {}),
        tabIds: [...tabIds].slice(-ENDED_SESSION_TAB_IDS_KEPT),
      },
      ...this.registry.ended.filter((other) => other.id !== entry.id && Date.parse(other.endedAt) >= cutoff),
    ].slice(0, ENDED_SESSIONS_KEPT);
    this.save();
    this.options.log(`Browser session "${entry.name}" ended: its Chrome closed and its profile deleted.`);
    return { ended: true, browserSession: { id: entry.id, name: entry.name }, closedTabs, profileDeleted: true };
  }

  /** Reconnects to the Chromes that sessions left running at the client's last
   * stop, such as an update's restart. Each on its own: one whose tab does not
   * answer holds up neither the others nor the default session. At a
   * start the user made, a Chrome left over from an earlier window server is
   * restarted instead, reopening its tabs; at an update's restart it is
   * reconnected too (`restartLeftover`, `launchedByUpdater`). */
  resumeRunning(): Promise<void> {
    return Promise.all(
      this.registry.sessions
        .filter((entry) => liveChromeRecord(sessionPaths(this.options.root, entry.id).record))
        .map((entry) =>
          this.ensureRunning({ id: entry.id, entry }, true).then(
            () => undefined,
            (error) => this.options.log(`Browser session "${entry.name}": could not reconnect to its Chrome (${message(error)}). It is tried again when a tab is opened in it.`),
          ),
        ),
    ).then(() => undefined);
  }

  closeUploads(): void {
    for (const chrome of this.running.values()) chrome.runtime.closeUploads();
    this.filesOnly?.closeUploads();
  }

  /** Downloads in progress in every running session's Chrome, which a stop waits for (drainDownloads). */
  downloadsInProgress(): number {
    let count = 0;
    for (const chrome of this.running.values()) count += chrome.runtime.downloadsInProgress;
    return count;
  }

  async drainDownloads(): Promise<void> {
    await Promise.all([...this.running.values()].map((chrome) => chrome.runtime.drainDownloads()));
  }

  /** The client stops: sessions' Chromes stay open for the next start, or
   * close with --close-browser-on-exit. So does the default session's when it
   * opens once it is needed; otherwise it is the caller's. */
  async closeSessions(closeChrome: boolean): Promise<void> {
    await settleWithin(Promise.allSettled([...this.starting.values()]), 5_000);
    this.flush();
    this.whenNeeded?.prepared?.release();
    await Promise.all(
      [...this.running.values()]
        .filter((chrome) => chrome.id !== DEFAULT_BROWSER_SESSION || !!this.whenNeeded)
        .map(async (chrome) => {
          this.running.delete(chrome.id);
          chrome.release();
          await chrome.disconnect();
          if (closeChrome) await chrome.launch.close().catch(() => undefined);
          else await chrome.launch.detach().catch(() => undefined);
        }),
    );
  }
}

/** A result that names a tab names its session too. */
function labelled(session: { id: string; name: string }, result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const tab = (result as { tab?: unknown }).tab;
  if (!tab || typeof tab !== "object" || typeof (tab as { tabId?: unknown }).tabId !== "string") return result;
  return { ...result, tab: { ...tab, browserSession: { id: session.id, name: session.name } } };
}

function readRegistry(filename: string): Registry {
  if (!fs.existsSync(filename)) return { version: 1, defaultSession: {}, sessions: [], ended: [] };
  try {
    return Registry.parse(JSON.parse(readPrivateFile(filename, 1_000_000).toString()));
  } catch (error) {
    const reason = error instanceof z.ZodError ? "it does not hold browser sessions" : message(error);
    throw new Error(`Cannot read the browser sessions ${filename} (${reason}). Keep the file and the sessions directory beside it intact.`, { cause: error });
  }
}

const sessionsDirectory = (root: string) => path.join(root, "sessions");
function sessionDirectory(root: string, id: string): string {
  if (!isBrowserSessionId(id)) throw new Error(`Not a browser session ID: ${JSON.stringify(id)}`);
  return path.join(sessionsDirectory(root), id);
}
function sessionPaths(root: string, id: string) {
  const directory = sessionDirectory(root, id);
  return {
    profile: path.join(directory, "chrome-profile"),
    lock: path.join(directory, "run.lock"),
    record: path.join(directory, "chrome-session.json"),
    log: path.join(directory, "chrome.log"),
    tabs: path.join(directory, "tabs.json"),
    theme: path.join(directory, "theme"),
  };
}

/** A new session's directory and its Chrome profile, named after the session
 * before Chrome first starts. Its color, which tells its windows apart from
 * the others', comes with each start (window-theme.ts). */
function createSessionDirectory(root: string, entry: SessionEntry): void {
  const parent = sessionsDirectory(root);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertPrivatePath(parent, "directory");
  const directory = sessionDirectory(root, entry.id);
  fs.mkdirSync(directory, { mode: 0o700 });
  const profile = path.join(directory, "chrome-profile");
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true, mode: 0o700 });
  const seed = (filename: string, value: unknown) => fs.writeFileSync(filename, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  seed(path.join(profile, "Default", "Preferences"), { profile: { name: entry.name } });
  seed(path.join(profile, "Local State"), { profile: { info_cache: { Default: { name: entry.name, is_using_default_name: false } } } });
}

/** Deletes a session's directory: only one this client created under its
 * state root, never a --profile path, and only once its Chrome has exited. */
function removeSessionDirectory(root: string, id: string): void {
  const directory = sessionDirectory(root, id);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${directory} is not a browser session's directory.`);
  assertPrivatePath(sessionsDirectory(root), "directory");
  fs.rmSync(directory, { recursive: true, force: true });
}

/** Whether a session's Chrome session record names a Chrome that still runs
 * (on Linux, one that carries the record's launch marker: PIDs repeat in a
 * restarted container). */
function liveChromeRecord(filename: string): boolean {
  try {
    const record = readChromeSession(filename);
    return !!record && !!runningChromeRecord(record);
  } catch {
    return false;
  }
}

/** The tab IDs a stopped session's tab state remembers. */
function storedTabIds(filename: string): string[] {
  try {
    return fs.existsSync(filename) ? new BrowserTabState(filename).tabIds() : [];
  } catch {
    return [];
  }
}
