import { assertBrowserActionLive, BrowserActionTimeout, fencedBrowserWork, outsideBrowserActions } from "./browser-action-deadline";
import { isReadOnlyBrowserAction } from "@ricsam/r5d-api/browser-action-policy";
import { BrowserDispatchRefusal } from "./browser-refusal";
import { screenshotPoint, type ScreenshotTransform } from "./screenshot-coordinates";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { BrowserContext, CDPSession, Download, ElementHandle, Frame, Locator, Page } from "playwright-core";
import { preflightBrowserInput, parseViewportInput, type BrowserViewport } from "./browser-input";
import { BrowserUploadStore } from "./upload-store";
import { parseUploadTarget } from "@ricsam/r5d-api/browser-upload";
import { passwordSafeAriaSnapshot } from "./password-safe-snapshot";
import { parseSnapshotInput, snapshotSelector } from "./snapshot-input";
import { renderSnapshot } from "./snapshot-outline";
import { openBackgroundTab } from "./open-tab";
import { desktopHidden, whileScreencast } from "./keep-drawing";
import { parseNavigationExpectation, parseWaitInput } from "./browser-wait-input";
import { waitForBrowserCondition } from "./browser-waits";
import { observeNavigation } from "./navigation-observer";
import { pageAddress, pageTitle, tabInResult } from "./page-address";
import { BROWSER_RECOVERY, MEDIA_FEATURES, observedActions, parseMediaEmulationInput, parseObservation, type MediaEmulation } from "./browser-control-input";
import { BrowserPageEvents, HTTP_AUTH_RECOVERY, type CredentialsReveal, type HttpAuthPrompt, type PageWakeEvent, type PasskeyPrompt } from "./browser-events";
import { HTTP_AUTH_DIALOG } from "@ricsam/r5d-api/browser-http-auth-input";
import type { BrowserWakeEvents } from "./browser-wake-events";
import { PASSKEY_PROMPT_RECOVERY } from "./passkey-guard";
import { BrowserWebMCP } from "./browser-webmcp";
import { clipboard, drag, exportDocument, inspectElement, present, selectText } from "./browser-controls";
import { BrowserTabState, type TabState } from "./browser-tab-state";
import { TabResponsiveness, UNRESPONSIVE_AFTER_MS, type NavigationWait, type TabCheck, type WatchOutcome } from "./browser-tab-health";
import { BrowserProfiler } from "./browser-profiling";
import { fillSecret, type SecretReveal } from "./browser-secret-fill";
import { isBrowserSessionAction, type BrowserSessionAction } from "./browser-session-input";
import { BrowserFailure } from "./browser-failure";
import { opensContextMenu, withoutChromeContextMenu } from "./context-menu-guard";
import {
  countElements,
  describeElement,
  focusedElementInPage,
  focusWithin,
  inputKind,
  NAME_CHARS,
  pointerProblem,
  probePointer,
  standInState,
  standInWords,
  type FocusedElement,
  type InputKind,
  type Point,
  type PointerProbe,
} from "./browser-target";
import { compareDownloads, DOWNLOAD_RETENTION, GENERATED_DOWNLOAD_PREFIX, matchesDownloadFilter, pageDownloads, parseDownloadListInput, type DownloadListEntry } from "./browser-download-input";
import { EMBEDDED_PDF_NOTE, isPdfTab, PDF_LOADING_NOTE, PDF_TAB_NOTE, tabPdfViewer } from "./browser-pdf";

import { ARTIFACT_TRANSFER_CHUNK_BYTES, ARTIFACT_TRANSFER_FAST_CHUNK_BYTES } from "@ricsam/r5d-api/artifact-transfer";
import { BROWSER_COMMAND, BROWSER_LOG } from "./log-prefix";
const MAX_DOWNLOAD_CHUNK_BYTES = ARTIFACT_TRANSFER_FAST_CHUNK_BYTES;
const MAX_RUN_JS_RESULT_BYTES = 1024 * 1024;
const MAX_RUN_JS_ARTIFACT_BYTES = 4 * 1024 * 1024;
const MAX_RUN_JS_ARTIFACT_COUNT = 32;
const MAX_RUN_JS_ERROR_CHARS = 2_000;
/** Longest wait for Chrome's error page after a navigation failed. */
const ERROR_PAGE_WAIT_MS = 1_000;
const REF_ACTION_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 20_000;
const READ_PAGE_TIMEOUT_MS = 10_000;
const MAX_FULL_PAGE_HEIGHT = 4_000;
const MAX_FULL_PAGE_WIDTH = 4_096;
const MAX_TYPED_KEYS_CHARS = 500;
const MAX_TYPED_KEYS_TOTAL_MS = 20_000;
/** Browser-process calls never wait on a page's renderer; this only bounds a stalled browser. */
const BROWSER_CALL_TIMEOUT_MS = 10_000;
const WINDOW_CALL_TIMEOUT_MS = 2_000;
/** Inventory reuses a tab's window ID this long; an explicit list_tabs always refreshes it. */
const WINDOW_ID_TTL_MS = 5_000;
/** An action waits at most this long for a just-reported tab to be identified. */
const TAB_IDENTIFY_WAIT_MS = 5_000;
const VIEWPORT_RESTORE_WAIT_MS = 5_000;
const VIEWPORT_RESTORE_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
const INTERRUPT_TIMEOUT_MS = 2_000;
/** A PDF tab's export: how long Chrome may take to start downloading
 * the PDF again, and to finish it, within the action's deadline. */
const PDF_DOWNLOAD_START_MS = 10_000;
const PDF_DOWNLOAD_SAVE_MS = 40_000;
/** How long a read of a PDF tab waits for its viewer to load. */
const PDF_VIEWER_WAIT_MS = 3_000;
const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

/** Actions that only use the browser process or this client's own records, so
 * they work while the tab's renderer is stuck. Profiling uses a CDP
 * session of its own with bounded calls: a trace can record a page that
 * stops answering. */
const browserLevelActions = new Set(["close_tab", "present", "tab_lifecycle", "events", "diagnostics", "handle_dialog", "cancel_transfer", "profile"]);
/** Of those, the ones that need no Page at all: they work on a tab whose page
 * never reached automation. */
const pageOptionalActions = new Set(["close_tab", "present", "tab_lifecycle"]);
/** Renderer actions that can replace an unresponsive tab's document. */
const recoveringActions = new Set(["navigate", "history"]);
/** Actions that send the tab mouse, keyboard or wheel input, which Chrome
 * drops while it shows a passkey prompt for the tab: they are refused
 * before anything is sent, instead of reporting input that never arrived.
 * Reading, scripts, navigation, ref scrolling, text selection, secret fills
 * and uploads keep working. */
const passkeyHeldActions = new Set(["mouse_click", "move_mouse", "hover", "drag", "keyboard", "keyboard_type", "form_input", "edit_text"]);
const passkeyHeld = (action: BrowserAction, input: Record<string, unknown>) => passkeyHeldActions.has(action) || (action === "scroll" && input.ref === undefined);
/** Renderer actions that need no answer from a page whose main-frame
 * navigation waits for its response: a navigation or history step
 * replaces that navigation, and a wait waits for it. Each is bounded by its
 * own wait for the navigation, not by the probe. */
const navigationActions = new Set(["navigate", "history", "wait_for"]);
/** Actions that need no page: they use only the browser process, this
 * client's records or its files, so they still work in a Chrome that can no
 * longer start processes, and let the user and the agent recover from that. */
const pagelessActions = new Set<string>([
  "list_tabs", "list_downloads", "get_download", "delete_download", "close_tab", "present", "tab_lifecycle", "events", "diagnostics",
  "handle_dialog", "cancel_transfer", "upload_chunk", "upload_status", "upload_abort",
]);

/** Whether an action needs a page, so that a Chrome that can no longer start
 * processes refuses it. A recording's status and stop read what was
 * recorded; starting one attaches to the page. */
export function actionNeedsPage(action: BrowserAction, input: Record<string, unknown>): boolean {
  if (action === "profile") return input.mode !== "status" && input.mode !== "stop";
  return !pagelessActions.has(action);
}

/** Why actions in this Chrome must wait for it to restart: `reason`
 * says what happened, `details` (with `recovery`) go into each result. */
export type ChromeRestart = { reason: string; details: Record<string, unknown> };

export const UNRESPONSIVE_TAB_RECOVERY =
  "Other tabs remain usable. This tab's page is not responding, for example because a script is stuck in a loop. Close it with browser_close_tab, navigate it elsewhere with browser_navigate, or ask the user to close it in Chrome. Do not repeat the action on this tab while browser_list_tabs marks it unresponsive.";

/** What to do about a close Chrome accepted and did not carry out in time.
 * On macOS, Chrome puts off closing any of
 * its tabs while one of its own menus runs its event loop: the context menu a
 * right-click on a page without a menu of its own opens, or a `<select>`'s
 * list. Agents can neither see nor close those menus; Escape sent to the page
 * does not reach them. The close goes through by itself once the menu closes. */
export const CLOSE_PENDING_RECOVERY =
  process.platform === "darwin"
    ? "Chrome accepted the close but has not closed the tab yet. On a Mac, Chrome puts off closing every one of its tabs while one of its own menus is open: the context menu a right-click opens on a page that has no menu of its own, or a <select>'s list. Browser tools can neither see nor close those menus, and Escape sent to the page does not reach them. Ask the user to press Esc in that Chrome, or to click anywhere in it: Chrome then closes this tab, and every other tab whose close it put off, by itself. Other actions keep working meanwhile. List tabs to check before you close it again."
    : "Chrome accepted the close but has not closed the tab yet. List tabs to check whether it is still open before you close it again, and if it stays open, ask the user to close it in Chrome.";

/** Why a tab whose main-frame navigation waits for its response answers
 * nothing. Chrome holds everything sent to the page until the
 * navigation finishes, and decides whether it is a download only once it has
 * the response's first KB, or all of it. */
const NAVIGATION_WAITS =
  "The tab is not stuck: its server has not sent the response yet, or Chrome is still deciding whether the response is a download, which it does once about 1 KB of it, or all of it, has arrived.";
/** How to wait for such a navigation, and why the tab stays open:
 * closing or navigating it cancels the navigation, and with it the download.
 * A download that has started goes on. */
const WAIT_FOR_NAVIGATION =
  'Wait for it with browser_events, kind "download" or "navigation" and a timeoutMs: a download it starts is listed there, with the downloadId browser_get_download takes once it completes, and a completed download also wakes you from wait. browser_wait_for waits for a url or loadState. Do not close this tab or navigate it elsewhere meanwhile: that cancels the navigation and the download it may start.';
export const NAVIGATING_TAB_RECOVERY = `${NAVIGATION_WAITS} ${WAIT_FOR_NAVIGATION} Then repeat the action if it is still needed.`;

/** Whether the main frame's navigation that a JavaScript dialog held was
 * cancelled, or still waits for its response, once the dialog was answered. */
type HeldNavigation = { cancelled?: true; pendingNavigation?: NavigationWait };
/** How a navigation of open_tab or navigate ended, unless its page came:
 * `failed` says why Chrome could not open it. */
type NavigationEnd = { pendingNavigation?: NavigationWait; download?: true; failed?: string };

const duration = (ms: number) => {
  const seconds = Math.round(ms / 100) / 10;
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
};

/** A navigation waiting for its response as results report it. */
const pendingNavigation = (wait: NavigationWait) => ({ url: wait.url, waitingMs: Math.max(0, Date.now() - wait.since) });

/** A Playwright error's message without the colors Playwright gives its call
 * log when stdout is a terminal, as it is where `r5d-browser start` runs. */
// eslint-disable-next-line no-control-regex
const plainMessage = (error: Error) => error.message.replace(/\u001b\[[0-9;]*m/g, "");
/** Playwright's click was made: its call log goes on to its wait for the
 * navigations the click started. */
const clickMade = (error: unknown) => error instanceof Error && /^\s*- click action done\s*$/m.test(plainMessage(error));
/** Playwright's click or hover sent its mouse events, which may not have
 * returned yet: the page holds them while a script, a JavaScript dialog or a
 * navigation keeps it busy. */
const performed = (error: unknown, action: "click" | "hover") =>
  error instanceof Error && new RegExp(`^\\s*- performing ${action} action\\s*$`, "m").test(plainMessage(error));

/** A URL's origin, or "" for one that has none (about:blank, a data: URL). */
function urlOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function withTimeout<T>(operation: Promise<T>, ms: number, message = "Timed out"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export type BrowserAction =
  | "list_tabs"
  | "list_downloads"
  | "get_download"
  | "delete_download"
  | "open_tab"
  | "close_tab"
  | "navigate"
  | "set_viewport"
  | "emulate_media"
  | "read_page"
  | "screenshot"
  | "move_mouse"
  | "mouse_click"
  | "scroll"
  | "wait_for"
  | "form_input"
  | "fill_secret"
  | "keyboard"
  | "keyboard_type"
  | "run_js"
  | "upload_begin"
  | "upload_chunk"
  | "upload_attach"
  | "upload_abort"
  | "upload_status"
  | "capabilities"
  | "batch"
  | "inspect"
  | "hover"
  | "drag"
  | "select_text"
  | "edit_text"
  | "events"
  | "handle_dialog"
  | "diagnostics"
  | "history"
  | "present"
  | "tab_lifecycle"
  | "clipboard"
  | "cancel_transfer"
  | "export_page"
  | "webmcp_list"
  | "webmcp_call"
  | "profile"
  /** Handled by the client's sessions, never by one session's runtime. */
  | BrowserSessionAction;

/** `revealSecret` releases the secret of the fill_secret action being executed,
 * for this one action, and `revealCredentials` the username and
 * password of the handle_dialog action that signs in to a site. Only
 * the personal relay client provides them. */
export type BrowserExecutionContext = { sessionId?: string; operationId?: string; revealSecret?: SecretReveal; revealCredentials?: CredentialsReveal };

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function requireRef(value: unknown): string {
  if (typeof value !== "string" || !/^(f\d+)?e\d+$/.test(value)) {
    throw new Error('ref must look like "e12" or "f1e3", exactly as printed by browser_read_page ([ref=e12]).');
  }
  return value;
}

// Playwright errors carry "Call log:" sections and eval/UtilityScript stack frames that
// mean nothing outside this process; keep only the human-readable part.
function stripCallLog(message: string): string {
  const withoutCallLog = message.split(/\n\s*Call log:/)[0] ?? message;
  return withoutCallLog
    .split("\n")
    .filter((line) => !/^\s+at\s/.test(line))
    .join("\n")
    .trim();
}

/** Why Chrome could not open a page, in its own word for it, such as
 * `net::ERR_NAME_NOT_RESOLVED`: never Playwright's message, which holds the
 * whole address. Undefined for any other failure. */
function unopened(error: unknown): string | undefined {
  if (!(error instanceof Error) || playwrightTimeout(error)) return undefined;
  const code = /net::ERR_[A-Z0-9_]+/.exec(error.message)?.[0];
  if (code === "net::ERR_CACHE_MISS") return `${code} (the page was the answer to a form, which Chrome does not send again by itself)`;
  return code ?? (/Cannot navigate to invalid URL/.test(error.message) ? "it is not a valid address" : undefined);
}

function isDestroyedContext(message: string): boolean {
  return /Execution context was destroyed|because of a navigation|Cannot find context with specified id|Target closed/i.test(message);
}

function refActionError(error: unknown, ref: string, verb: string): Error {
  const message = stripCallLog(error instanceof Error ? error.message : String(error));
  return new Error(
    `${message}\nRef ${ref} comes from the most recent browser_read_page snapshot of this tab. ` +
      `The ${verb} outcome may be uncertain. ` +
      BROWSER_RECOVERY,
    { cause: error },
  );
}

/** Playwright's own wait for an element ran out, as opposed to the action's
 * deadline, which ends the whole action. */
const playwrightTimeout = (error: unknown) => error instanceof Error && error.name === "TimeoutError" && !(error instanceof BrowserActionTimeout);

/** What a form field holds, as form_input and edit_text set it (runs in the
 * page): a select's selected option values, a text field's value, an
 * editable element's text. */
function fieldValue(element: Element): string | string[] | null {
  if (element instanceof HTMLSelectElement) return [...element.selectedOptions].map((option) => option.value);
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value;
  return element instanceof HTMLElement && element.isContentEditable ? element.innerText : null;
}

/** A ref the page no longer has. Waiting cannot bring it back. */
const staleRef = (ref: string, verb: string) =>
  new BrowserDispatchRefusal(
    "browser_ref_stale",
    `Ref ${ref} is no longer in the page: it was removed or re-rendered, or the page navigated, after the browser_read_page that printed it. Nothing was ${verb}. Read the page again and use a current ref.`,
    { ref },
  );

const TYPE_LIKE_A_PERSON = (ref: string) =>
  `Do what a person would: click it (browser_mouse_click with ref ${ref}) to put the caret in it, press ControlOrMeta+A (browser_keyboard with keys ["a"] and modifiers ["ControlOrMeta"]) to select what you replace, then type with browser_keyboard_type.`;
const EDITOR_TYPING_RULES =
  "A code editor applies its own typing rules to typed text, such as indenting new lines and closing brackets and quotes, so check the result with a screenshot.";

/** form_input and edit_text replace set a field's whole value; these targets
 * take typed text instead, or no text at all. Nothing was changed. */
function notAFormField(ref: string, info: InputKind, action: "form_input" | "edit_text replace", standIn = false): BrowserDispatchRefusal {
  const what = standIn
    ? `a ${info.tag} that its widget draws over, as a code editor does with its text input: setting its value would not set the text the widget shows`
    : info.kind === "editcontext"
      ? `a code editor's text input (a ${info.tag} with an EditContext, as Monaco uses): it takes typed text and holds no value to set`
      : info.kind === "custom_textbox"
        ? `a custom ${info.role} (a ${info.tag}, neither a form field nor contenteditable): it takes typed text and holds no value to set`
        : `a ${info.tag}, which is not a form field: ${action} sets inputs, textareas${action === "form_input" ? ", selects, checkboxes, radios" : ""} and contenteditable elements`;
  const next =
    info.kind === "other" && !standIn
      ? "To enter text in a custom widget, click it with browser_mouse_click and type with browser_keyboard_type; for a custom menu or list, click the option."
      : `${TYPE_LIKE_A_PERSON(ref)} ${EDITOR_TYPING_RULES}`;
  return new BrowserDispatchRefusal("browser_not_a_form_field", `Ref ${ref} is ${what}. Nothing was changed. ${next}`, { ref, kind: standIn ? "stand_in" : info.kind });
}

/** What a result says about where typed text went. */
function typingNote(focused: FocusedElement | null | undefined): string | undefined {
  if (focused === undefined) return undefined;
  if (focused === null)
    return "Nothing that takes text had focus, so the keys went to the page itself. Click the field first (browser_mouse_click with its ref), then type.";
  if (!focused.takesText)
    return `The focused element, ${describeElement(focused)}, does not take text. Click the field first (browser_mouse_click with its ref), then type.`;
  return focused.editor ? EDITOR_TYPING_RULES : undefined;
}

const roundPoint = (point: Point): Point => ({ x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 });

/** What an upload attaches its files to: the input it resolved when it began
 * and, for a file chooser, the page document the chooser opened in. */
type UploadTarget = { element: ElementHandle; chooser?: { document: number } };
/** Why an upload's target cannot take its files. */
type UploadTargetProblem = "navigated" | "gone" | "not_file_input" | "directory" | "single_file" | "removed" | "other_document";

const openChooserAgain = (oneFile = false) =>
  `Click the page's file-picker button again, then call browser_upload_files with the new chooserId from browser_events${oneFile ? " and one file" : ""}.`;

/** An upload's target check failed before anything reached the page. */
function uploadTargetRefusal(phase: "begin" | "attach", problem: UploadTargetProblem, chooser: boolean, count: number) {
  const found: Record<UploadTargetProblem, string> = {
    navigated: "The page navigated after the file chooser opened.",
    gone: `The ${chooser ? "file chooser's" : "file input's"} page navigated or closed.`,
    not_file_input: `The target is ${phase === "attach" ? "no longer" : "not"} a file input (<input type=file>).`,
    directory: "The target selects a directory (webkitdirectory), which browser_upload_files does not support.",
    single_file: `The target accepts one file${phase === "attach" ? " now" : ""}, and ${count} were given.`,
    removed: "The file input is no longer in the page: it was removed or re-rendered.",
    other_document: "The file chooser's input moved to another document.",
  };
  const invalid = phase === "begin" && (problem === "not_file_input" || problem === "directory" || problem === "single_file");
  const next =
    problem === "directory"
      ? "Use another file input or file-picker button of the page, if it has one."
      : chooser
        ? `The file chooser is used up. ${openChooserAgain(problem === "single_file")}`
        : !invalid
          ? "Read the page again, then call browser_upload_files with the current file input."
          : problem === "single_file"
            ? "Upload one file, or target an input that accepts several (multiple)."
            : "Target an <input type=file>: pass its ref from browser_read_page, or click the page's file-picker button and pass the chooserId from browser_events.";
  return new BrowserDispatchRefusal(
    invalid ? "browser_upload_target_invalid" : "browser_upload_target_changed",
    `${found[problem]} Nothing was attached. ${next}`,
  );
}

export type TabInfo = {
  tabId: string;
  windowId: string;
  title: string;
  url: string;
  ownerSessionId?: string;
  retention?: TabState["retention"];
  viewport?: TabState["viewport"];
  /** The page is not answering. Only set when true. */
  unresponsive?: true;
  /** The browser session whose Chrome has the tab, set by the client's sessions. */
  browserSession?: { id: string; name: string };
};

/** A tab as Chrome's browser process describes it. `openerId` is the target of the tab that opened it: a script, a frame or
 * a link of its page. It is absent once that tab closed, and for a tab nothing in a page opened. */
export type OpenTarget = { targetId: string; title: string; url: string; openerId?: string };

/** A tab named in an unresponsive-tab result or a timeout. */
export type UnresponsiveTab = { tabId: string; url: string; title?: string };

/** A tab an action addresses. `page` is absent while the browser lists the tab
 * but its page never reached automation, for example because it froze first. */
type Tab = { tabId: string; targetId: string; page?: Page };

export class BrowserRuntime {
  private readonly screenshots = new Map<string, ScreenshotTransform>();
  /** Durable tab ID of each identified page. A page has one once the browser
   * process names its CDP target, which never waits on its renderer. */
  private readonly tabIds = new WeakMap<Page, string>();
  private readonly pages = new Map<string, Page>();
  private readonly targetIds = new WeakMap<Page, string>();
  private readonly targetPages = new Map<string, Page>();
  /** Last known main-frame URL of each page, readable without touching the page. */
  private readonly urls = new WeakMap<Page, string>();
  /** Page targets the browser lists without a Page in this connection: when
   * first seen, and what they showed. */
  private readonly unidentified = new Map<string, { since: number; url: string; title: string }>();
  private readonly windowIds = new Map<string, { windowId: string; at: number }>();
  private readonly cursor = new Map<string, { x: number; y: number }>();
  private readonly viewportSessions = new Map<string, CDPSession>();
  private readonly uploads: BrowserUploadStore<UploadTarget>;
  private readonly events = new WeakMap<Page, BrowserPageEvents>();
  private readonly webmcp = new WeakMap<Page, BrowserWebMCP>();
  /** Each open page's identification. It never waits on another page. */
  private readonly identification = new Map<Page, Promise<void>>();
  /** Reapplies a retained viewport override after reconnecting. */
  private readonly restoring = new WeakMap<Page, Promise<void>>();
  private readonly tabState: BrowserTabState;
  private readonly health: TabResponsiveness;
  private readonly observations = new Map<string, { text: string; url: string }>();
  private readonly savingDownloads = new Set<Promise<void>>();
  /** Each download's save into the downloads folder, for the action that
   * started it. */
  private readonly savedDownloads = new WeakMap<Download, Promise<{ downloadId: string }>>();
  private browserSession?: Promise<CDPSession>;
  private readonly profiler: BrowserProfiler;
  /** Open a Chrome's first window in the background (open-tab.ts). */
  private readonly backgroundWindows: boolean;
  /** Set while this Chrome cannot start processes, for example after it was
   * replaced on disk. */
  private readonly chromeRestart?: () => ChromeRestart | undefined;
  /** Whether pages get the passkey script, which reports Chrome's passkey
   * prompts; `r5d-browser start --no-passkey-detection` turns it off. */
  private readonly passkeyDetection: boolean;
  /** Tabs taken over now, by how many streams: r5d answers their HTTP sign-ins. */
  private readonly takenOver = new Map<string, number>();
  /** When the user last brought each tab to the front on the Mac with a tab
   * link: Chrome's own prompt answers its HTTP sign-ins then. */
  private readonly userFronted = new Map<string, number>();

  constructor(
    private readonly context: BrowserContext,
    private readonly downloadsPath: string,
    uploadsPath = `${downloadsPath}.uploads`,
    /** Where this runtime reports the tab events that can wake a waiting agent. */
    private readonly wakeEvents?: BrowserWakeEvents,
    /** Recordings and their results; shared by the runtimes of reconnects. */
    profiler?: BrowserProfiler,
    /** A browser session's own tab state: its runtime shares the
     * downloads folder with the other sessions' runtimes, not their tabs.
     * `chromeRestart` says whether this Chrome must restart first, and
     * `downloadStarted` hears of each download. */
    private readonly options: {
      tabStatePath?: string;
      backgroundWindows?: boolean;
      chromeRestart?: () => ChromeRestart | undefined;
      passkeyDetection?: boolean;
      downloadStarted?: () => void;
    } = {},
  ) {
    this.uploads = new BrowserUploadStore<UploadTarget>(uploadsPath, (target) => {
      void target.element.dispose().catch(() => undefined);
    });
    fs.mkdirSync(downloadsPath, { recursive: true });
    this.profiler = profiler ?? new BrowserProfiler(downloadsPath);
    this.tabState = new BrowserTabState(options.tabStatePath ?? `${downloadsPath}.tabs.json`);
    this.backgroundWindows = options.backgroundWindows === true;
    this.chromeRestart = options.chromeRestart;
    this.passkeyDetection = options.passkeyDetection !== false;
    this.health = new TabResponsiveness(
      (page) => this.events.get(page)?.session ?? Promise.resolve(undefined),
      (page) => this.events.get(page)?.navigationState() ?? { settledAt: 0 },
    );
    for (const page of context.pages()) this.track(page);
    context.on("page", (page) => this.track(page));
    // One listener for every tab's uncaught errors. Page-scoped `pageerror`
    // lacks the throw site, and a context listener per tab would pile up.
    context.on("weberror", (webError) => {
      const page = webError.page();
      if (page) this.events.get(page)?.pageError(webError);
    });
  }

  private track(page: Page): void {
    if (this.events.has(page)) return;
    const events = new BrowserPageEvents(
      page,
      this.wakeEvents ? (event) => this.recordWakeEvent(page, event) : undefined,
      this.passkeyDetection,
      () => this.answersHttpAuth(page),
    );
    this.events.set(page, events);
    page.on("framenavigated", (frame) => {
      const tabId = this.tabIds.get(page);
      if (tabId) this.screenshots.delete(tabId);
      if (frame !== page.mainFrame()) {
        this.emulateMediaInFrame(page, frame);
        return;
      }
      this.health.reset(page);
      this.urls.set(page, frame.url());
    });
    this.webmcp.set(page, new BrowserWebMCP(this.context, page));
    // Identification belongs to no action: an action's deadline must not leave
    // the page without its durable ID.
    this.identification.set(
      page,
      outsideBrowserActions(() =>
        events.targetId.then((targetId) => {
          if (!targetId || page.isClosed()) return;
          const state = this.tabState.forTarget(targetId);
          this.targetIds.set(page, targetId);
          this.targetPages.set(targetId, page);
          this.unidentified.delete(targetId);
          this.tabIds.set(page, state.tabId);
          this.pages.set(state.tabId, page);
          this.urls.set(page, page.url());
          // A reconnect's new connection: the tab's overrides went with the old one.
          const restores = [
            ...(state.viewport ? [this.restoreViewport(page, state.tabId, state.viewport)] : []),
            ...(state.media ? [this.restoreMedia(page, state.media)] : []),
          ];
          if (restores.length) this.restoring.set(page, Promise.all(restores).then(() => undefined));
        }),
      ).catch(() => {
        /* Closed targets are removed by the close event. */
      }),
    );
    page.on("download", (download) => {
      this.options.downloadStarted?.();
      const finish = this.events.get(page)!.startDownload(download);
      const saved = Promise.resolve().then(() => this.persistDownload(download));
      this.savedDownloads.set(download, saved);
      const saving = saved
        .then((result) => finish({ state: "completed", ...result }))
        .catch((error) => {
          finish({ state: "failed", code: "download_failed" });
          process.stderr.write(`${BROWSER_LOG} failed to save download\n`);
        })
        .finally(() => this.savingDownloads.delete(saving));
      this.savingDownloads.add(saving);
    });
    page.once("close", () => {
      const tabId = this.tabIds.get(page),
        targetId = this.targetIds.get(page);
      this.identification.delete(page);
      if (tabId) {
        this.uploads.closeTab(tabId);
        this.pages.delete(tabId);
        this.cursor.delete(tabId);
        this.observations.delete(tabId);
        this.screenshots.delete(tabId);
        this.viewportSessions.delete(tabId); // Chrome detaches target sessions when the page closes.
        this.profiler.tabClosed(tabId);
        this.userFronted.delete(tabId);
      }
      if (!targetId) return;
      this.targetPages.delete(targetId);
      this.windowIds.delete(targetId);
      // Playwright also reports a lost connection's pages closed (Windows closes
      // the connection when the computer sleeps), and
      // before the browser says it is disconnected: the tab is forgotten only if
      // the connection still stands once those events are delivered, so a tab
      // keeps its ID across a reconnection. Like its identification, this
      // belongs to no action.
      outsideBrowserActions(() =>
        setTimeout(() => {
          try {
            this.tabState.closed(targetId, !!this.context.browser()?.isConnected());
          } catch {
            // A replaced connection retains the mapping: a client disconnect is not tab closure.
          }
        }, 0),
      );
    });
  }

  /** Settles with the page reported for a target, once it is identified. */
  private async pageForTarget(targetId: string, timeoutMs: number): Promise<Page> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const page = this.targetPages.get(targetId);
      if (page) return page;
      if (Date.now() >= deadline) throw new Error("The created tab was not reported to automation in time. Inspect tabs before retrying.");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Whether r5d answers the HTTP sign-ins servers ask for in this tab,
   * instead of Chrome's own prompt, which only a person at the Mac
   * can answer: while an agent acts in it or just did, while it is taken
   * over, and in a tab an agent opened (and kept), unless the user brought
   * it to the front on the Mac since an agent last acted in it. The user's
   * own tabs keep Chrome's prompt. */
  private answersHttpAuth(page: Page): boolean {
    const activity = this.events.get(page)?.agentActivity();
    if (activity?.acting) return true;
    const tabId = this.tabIds.get(page);
    if (tabId && this.takenOver.has(tabId)) return true;
    const targetId = this.targetIds.get(page);
    const state = targetId ? this.tabState.peek(targetId) : undefined;
    if (!state?.ownerSessionId || state.retention === "user") return false;
    const fronted = tabId ? this.userFronted.get(tabId) : undefined;
    return fronted === undefined || fronted < (activity?.startedAt ?? 0);
  }

  /** Reported under the tab's durable id, known once the tab is initialized. */
  private recordWakeEvent(page: Page, event: PageWakeEvent) {
    const at = Date.now();
    const open = event.kind === "dialog" || event.kind === "chooser" ? () => !!this.events.get(page)?.awaitsHandling(event.eventId) : undefined;
    void Promise.resolve(this.identification.get(page)).then(() => {
      const tabId = this.tabIds.get(page);
      if (tabId) this.wakeEvents?.record({ ...event, tabId }, at, open);
    });
  }

  private safeDownloadFilename(suggestedFilename: string): string {
    // A leading dot would hide a download among the client's own files:
    // never listed, deleted or cleaned up.
    const basename = path
      .basename(suggestedFilename)
      .replace(/[\\/\0]/g, "-")
      .trim()
      .replace(/^\.+/, "");
    if (!basename) return "download";
    const extension = path.extname(basename).slice(0, 30);
    let stem = basename.slice(0, basename.length - path.extname(basename).length) || "download";
    while (Buffer.byteLength(`${stem}${extension}`) > 200) stem = stem.slice(0, -1);
    return `${stem || "download"}${extension}`;
  }

  private availableDownloadPath(suggestedFilename: string): string {
    const filename = this.safeDownloadFilename(suggestedFilename);
    const extension = path.extname(filename);
    const stem = filename.slice(0, filename.length - extension.length) || "download";
    for (let suffix = 1; ; suffix += 1) {
      const candidate = suffix === 1 ? filename : `${stem}-${suffix}${extension}`;
      const candidatePath = path.join(this.downloadsPath, candidate);
      if (!fs.existsSync(candidatePath)) return candidatePath;
    }
  }

  private async persistDownload(download: Download): Promise<{ downloadId: string }> {
    const failure = await download.failure();
    if (failure) throw new Error(failure);
    const temporary = path.join(this.downloadsPath, `.${crypto.randomUUID()}.download`);
    let targetPath: string;
    try {
      await download.saveAs(temporary);
      targetPath = this.availableDownloadPath(download.suggestedFilename());
      fs.renameSync(temporary, targetPath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    // Playwright deletes its own copy only when the browser context is closed,
    // which a client that detaches from Chrome never does: a deleted
    // download, a credential included, must leave no copy behind.
    await download.delete().catch(() => undefined);
    // The full path: Chrome lists a download under Playwright's UUID name and
    // drops it once that copy is deleted, so a person who downloaded the file
    // by hand in this Chrome finds it here.
    process.stdout.write(`${BROWSER_LOG} downloaded ${path.resolve(targetPath)}\n`);
    return { downloadId: this.downloadId(path.basename(targetPath)) };
  }

  private downloadId(filename: string): string {
    return Buffer.from(filename, "utf8").toString("base64url");
  }

  /** A file the server copies into a chat's artifacts in the same call: a
   * screenshot, a run_js artifact or a page export. Hidden, so it is never
   * listed, and deleted a day later (browser-downloads-cleanup.ts). */
  private saveGeneratedDownload(bytes: Buffer, filename: string, mimeType: string) {
    assertBrowserActionLive();
    const safe = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "artifact";
    const stored = `${GENERATED_DOWNLOAD_PREFIX}${crypto.randomUUID()}-${safe}`;
    fs.writeFileSync(path.join(this.downloadsPath, stored), bytes, { flag: "wx", mode: 0o600 });
    return { downloadId: this.downloadId(stored), filename: safe, size: bytes.length, mimeType };
  }

  /** The file a browser download handle names: a name in the downloads folder. */
  private downloadFilename(downloadId: unknown): string {
    if (typeof downloadId !== "string" || !downloadId) throw new Error("downloadId is required.");
    const filename = Buffer.from(downloadId, "base64url").toString("utf8");
    if (this.downloadId(filename) !== downloadId || filename !== path.basename(filename) || filename.includes("\0")) {
      throw new Error("Invalid downloadId.");
    }
    return filename;
  }

  private resolveDownload(downloadId: unknown): { filename: string; filePath: string; stats: fs.Stats } {
    const filename = this.downloadFilename(downloadId);
    const filePath = path.join(this.downloadsPath, filename);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(filePath);
    } catch {
      throw new Error(`Browser download ${downloadId} no longer exists.`);
    }
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("Browser download is not a regular file.");
    return { filename, filePath, stats };
  }

  /** One page of the folder's files, newest first. Hidden names are
   * the client's own files (staging, recordings). */
  private listDownloads(input: Record<string, unknown>) {
    const request = parseDownloadListInput(input);
    const files = fs.readdirSync(this.downloadsPath, { withFileTypes: true }).flatMap((entry): DownloadListEntry[] => {
      if (!entry.isFile() || entry.name.startsWith(".") || !matchesDownloadFilter(entry.name, request.filename)) return [];
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(path.join(this.downloadsPath, entry.name));
      } catch {
        return []; // Deleted since the directory was read.
      }
      if (!stats.isFile()) return [];
      return [{ downloadId: this.downloadId(entry.name), filename: entry.name, size: stats.size, modifiedAt: stats.mtime.toISOString() }];
    });
    return pageDownloads(files.sort(compareDownloads), request);
  }

  /** Deletes one listed download. The client's own hidden files are
   * refused: it deletes them itself. Every refusal deleted nothing. */
  private deleteDownload(input: Record<string, unknown>) {
    let filename: string;
    try {
      filename = this.downloadFilename(input.downloadId);
    } catch {
      throw new BrowserDispatchRefusal("browser_download_invalid", "This is not a download handle. Nothing was deleted. Use the exact downloadId browser_list_downloads lists.");
    }
    if (filename.startsWith("."))
      throw new BrowserDispatchRefusal(
        "browser_download_not_deletable",
        "This file is the browser client's own (a screenshot, export or recording kept for a copy), which it deletes by itself. Nothing was deleted. Only files browser_list_downloads lists can be deleted.",
      );
    const filePath = path.join(this.downloadsPath, filename);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(filePath);
    } catch {
      throw new BrowserDispatchRefusal(
        "browser_download_not_found",
        `This download is no longer in the browser's downloads folder: it was already deleted, or deleted ${DOWNLOAD_RETENTION.downloadsMs / 86_400_000} days after it was downloaded. Nothing was deleted.`,
      );
    }
    if (!stats.isFile())
      throw new BrowserDispatchRefusal("browser_download_not_deletable", "This is not a file browser_list_downloads lists. Nothing was deleted.");
    fs.unlinkSync(filePath);
    process.stdout.write(`${BROWSER_LOG} deleted download ${filename}\n`);
    return { deleted: true, downloadId: this.downloadId(filename), filename, size: stats.size };
  }

  /** The PDF a tab shows in Chrome's PDF viewer, as its page export.
   * Chrome downloads it again from the tab's address, with the tab's cookies,
   * as a link with a download attribute in the PDF's own document would; the
   * download is saved like any other, and the export is that file. A print
   * of the tab would show the viewer's toolbar, and the viewer's text and
   * HTML hold none of the document. */
  private async exportPdf(page: Page, tabId: string, format: string): Promise<Record<string, unknown>> {
    if (format !== "pdf")
      return {
        tabId,
        exported: false,
        format,
        code: "pdf_tab_export_unavailable",
        recovery: `This tab shows a PDF in Chrome's PDF viewer: a ${format} export would hold the viewer's page, not the document. Export it with format pdf to save the PDF itself, then read its text on a worker, for example with pdftotext.`,
      };
    const address = page.url();
    // The page's next download: the PDF document runs no script that could
    // start another, and its address may redirect.
    const started = page.waitForEvent("download", { timeout: PDF_DOWNLOAD_START_MS });
    started.catch(() => undefined);
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.href = location.href;
      link.download = "";
      link.hidden = true;
      (document.body ?? document.documentElement).append(link);
      link.click();
      link.remove();
    });
    const failed = (code: string, recovery: string) => ({ tabId, exported: false, format, code, recovery });
    let download: Download;
    try {
      download = await started;
    } catch (error) {
      if (error instanceof BrowserActionTimeout) throw error;
      return failed(
        "pdf_download_not_started",
        `Chrome did not start downloading the PDF from the tab's address within ${PDF_DOWNLOAD_START_MS / 1000} seconds. Save it with the viewer's Download button (browser_read_page lists it), then browser_events with kind "download" and browser_get_download, or read its pages with browser_screenshot.`,
      );
    }
    let saved: { downloadId: string };
    try {
      saved = await withTimeout(this.savedDownloads.get(download) ?? Promise.reject(new Error("Download not saved")), PDF_DOWNLOAD_SAVE_MS, "pending");
    } catch (error) {
      if (error instanceof BrowserActionTimeout) throw error;
      if (error instanceof Error && error.message === "pending")
        return failed(
          "pdf_download_pending",
          `Chrome is still downloading the PDF after ${PDF_DOWNLOAD_SAVE_MS / 1000} seconds, and goes on. Wait for it with browser_events, kind "download" and a timeoutMs; copy it with browser_get_download and the downloadId of its completed download. Do not export again meanwhile.`,
        );
      return failed(
        "pdf_download_failed",
        "Chrome could not download the PDF again from the tab's address: it no longer serves it, for example a blob: address the page has since revoked or a link that works once. Read its pages with browser_screenshot, or open it again from the website.",
      );
    }
    const { filename, filePath, stats } = this.resolveDownload(saved.downloadId);
    const magic = Buffer.alloc(5);
    const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      fs.readSync(descriptor, magic, 0, magic.length, 0);
    } finally {
      fs.closeSync(descriptor);
    }
    if (magic.toString("latin1") !== "%PDF-")
      return failed(
        "pdf_download_not_pdf",
        `Downloading the tab's address (${pageAddress(address)}) again gave a file that is not a PDF, for example a sign-in or error page: the website serves this PDF only once, or only to the request that opened it. Chrome saved what it got in the browser's downloads folder as ${filename}. Save the PDF with the viewer's Download button (browser_read_page lists it), then browser_events with kind "download" and browser_get_download, or read its pages with browser_screenshot.`,
      );
    if (stats.size > MAX_EXPORT_BYTES)
      return failed(
        "export_too_large",
        `The PDF (${stats.size} bytes) is larger than an export's ${MAX_EXPORT_BYTES / 1024 / 1024} MiB. Chrome saved it in the browser's downloads folder as ${filename}: copy it with browser_get_download and the downloadId of its completed download in browser_events (kind "download").`,
      );
    return {
      tabId,
      exported: true,
      format,
      exports: [{ downloadId: saved.downloadId, filename: /\.pdf$/i.test(filename) ? filename : `${filename}.pdf`, size: stats.size, mimeType: "application/pdf" }],
      note: "This is the PDF the tab shows, downloaded again by Chrome from the tab's address. It is also in the browser's downloads folder.",
    };
  }

  private async getDownloadChunk(input: Record<string, unknown>): Promise<
    DownloadListEntry & {
      offset: number;
      nextOffset: number;
      eof: boolean;
      base64: string;
      sha256: string;
    }
  > {
    const { filename, filePath, stats } = this.resolveDownload(input.downloadId);
    const offset = input.offset === undefined ? 0 : Number(input.offset);
    const requestedBytes = input.maxBytes === undefined ? ARTIFACT_TRANSFER_CHUNK_BYTES : Number(input.maxBytes);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > stats.size) throw new Error("Invalid download offset.");
    if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 1 || requestedBytes > MAX_DOWNLOAD_CHUNK_BYTES) throw new Error("Invalid download chunk size.");
    if (input.metadataOnly !== undefined && typeof input.metadataOnly !== "boolean") throw new Error("Invalid metadataOnly.");
    const metadataOnly = input.metadataOnly === true;
    const digest = createHash("sha256");
    const chunkSize = metadataOnly ? MAX_DOWNLOAD_CHUNK_BYTES : Math.min(requestedBytes, MAX_DOWNLOAD_CHUNK_BYTES, stats.size - offset);
    const bytes = Buffer.alloc(chunkSize);
    const handle = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let bytesRead = 0;
    try {
      const openedStats = fs.fstatSync(handle);
      if (!openedStats.isFile() || openedStats.dev !== stats.dev || openedStats.ino !== stats.ino) {
        throw new Error("Browser download changed before it could be read.");
      }
      if (metadataOnly) {
        let position = 0;
        while (position < stats.size) {
          const count = fs.readSync(handle, bytes, 0, Math.min(bytes.length, stats.size - position), position);
          if (!count) throw new Error("Browser download ended unexpectedly.");
          digest.update(bytes.subarray(0, count));
          position += count;
          // Let connection heartbeats progress during multi-gigabyte streaming hashes.
          if (position % (32 * 1024 * 1024) === 0) await new Promise<void>(resolve => setImmediate(resolve));
        }
      } else {
        bytesRead = fs.readSync(handle, bytes, 0, chunkSize, offset);
        digest.update(bytes.subarray(0, bytesRead));
      }
      const completedStats = fs.fstatSync(handle);
      if (completedStats.size !== stats.size || completedStats.mtimeMs !== stats.mtimeMs || completedStats.ctimeMs !== stats.ctimeMs) {
        throw new Error("Browser download changed while it was being read.");
      }
    } finally {
      fs.closeSync(handle);
    }
    const nextOffset = offset + bytesRead;
    return {
      downloadId: this.downloadId(filename),
      filename,
      size: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      offset,
      nextOffset,
      eof: nextOffset === stats.size,
      base64: bytes.subarray(0, bytesRead).toString("base64"),
      sha256: digest.digest("hex"),
    };
  }

  private refLocator(page: Page, ref: string) {
    return page.locator(`aria-ref=${ref}`);
  }

  /** The element a ref names. A ref the page no longer has is refused at
   * once: waiting for it would only end in a timeout. */
  private async liveRef(page: Page, ref: string, verb: string) {
    const locator = this.refLocator(page, ref);
    if (!(await countElements(locator))) throw staleRef(ref, verb);
    return locator;
  }

  /** A click or hover on a ref, made where a person would make it.
   *
   * An element that a pointer reaches at its position, or one that is
   * covered, hidden or disabled for now, goes through Playwright's own
   * checks, which wait for it. A stand-in, an input its own widget draws
   * over (a code editor's text input, a styled checkbox's native input), is
   * never reached itself: the pointer goes to the widget drawn at its
   * position, as a person's would. A stand-in that something else covers is
   * waited for and then refused before any input. A wait that runs out says
   * why, in r5d's own words. */
  private async pointAtRef(page: Page, tabId: string, ref: string, action: "click" | "hover", input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const verb = action === "click" ? "clicked" : "hovered";
    const locator = await this.liveRef(page, ref, verb);
    const deadline = Date.now() + REF_ACTION_TIMEOUT_MS;
    const remaining = () => Math.max(1, deadline - Date.now());
    const button = input.button === "middle" || input.button === "right" ? input.button : "left";
    const clickCount = input.clickCount === 2 ? 2 : 1;
    const modifiers = Array.isArray(input.modifiers) ? (input.modifiers as ("Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift")[]) : [];
    let handle: ElementHandle;
    try {
      handle = await locator.elementHandle({ timeout: REF_ACTION_TIMEOUT_MS });
    } catch (error) {
      if (playwrightTimeout(error)) throw staleRef(ref, verb);
      throw error;
    }
    // A locator click can scroll, navigate or remove its target: the old
    // cursor no longer stands.
    this.cursor.delete(tabId);
    try {
      let scrolled = false;
      let previous: PointerProbe | undefined;
      for (;;) {
        assertBrowserActionLive();
        const probe = await probePointer(handle);
        if (probe.kind === "detached") throw staleRef(ref, verb);
        const standIn = "standIn" in probe ? probe.standIn : undefined;
        if (probe.kind === "outside_viewport" && !scrolled) {
          scrolled = true;
          await handle.scrollIntoViewIfNeeded({ timeout: Math.min(remaining(), 2_000) }).catch((error) => {
            // The next look says what keeps it out of view.
            if (error instanceof BrowserActionTimeout) throw error;
          });
          continue;
        }
        if (probe.kind === "stand_in") {
          // Its position held still between two looks: not mid-animation.
          if (previous?.kind === "stand_in" && Math.abs(previous.point.x - probe.point.x) < 1 && Math.abs(previous.point.y - probe.point.y) < 1) {
            const point = roundPoint(await this.pagePoint(handle, probe));
            if (action === "click") await page.mouse.click(point.x, point.y, { button, clickCount });
            else {
              for (const modifier of modifiers) await page.keyboard.down(modifier);
              try {
                await page.mouse.move(point.x, point.y);
              } finally {
                for (const modifier of modifiers.toReversed()) await page.keyboard.up(modifier);
              }
            }
            this.cursor.set(tabId, point);
            // Optional: a click that navigates must not hold the receipt.
            const focused = action === "click" ? await withTimeout(focusWithin(handle), 1_000).catch(() => undefined) : undefined;
            // A widget can take focus into another of its elements, as Monaco
            // does from its hidden textarea to its EditContext: say which.
            const elsewhere = focused === false ? await withTimeout(page.evaluate(focusedElementInPage, NAME_CHARS), 1_000).catch(() => undefined) : undefined;
            const widget = probe.widget.role || probe.widget.name ? ` (${describeElement(probe.widget)})` : "";
            return {
              ...point,
              cursorKnown: true,
              standIn: { reason: probe.standIn, widget: probe.widget },
              ...(focused === undefined ? {} : { focused }),
              ...(elsewhere ? { focusedElement: { tag: elsewhere.tag, role: elsewhere.role, name: elsewhere.name } } : {}),
              note:
                `Ref ${ref} ${standInWords(probe.standIn)}, so the ${action} went to the widget${widget} at (${point.x}, ${point.y}), where a person would ${action}.` +
                (focused
                  ? ` Focus is now in ref ${ref}.`
                  : elsewhere
                    ? ` Focus is now in ${describeElement(elsewhere)}${elsewhere.takesText ? ", which takes typing" : ""}.`
                    : ""),
            };
          }
        } else if (!standIn || probe.kind === "element") {
          const clicking = Date.now();
          try {
            if (action === "click") await locator.click({ button, clickCount, timeout: remaining() });
            else await locator.hover({ timeout: remaining(), modifiers });
          } catch (error) {
            // Playwright's click waits for the navigation it starts, and Chrome
            // holds what it sends to the page meanwhile. A click it made, or
            // whose mouse events a navigation started since answered, has not
            // failed when that wait runs out.
            if (action === "click" && playwrightTimeout(error) && (clickMade(error) || (performed(error, "click") && this.navigatingSince(page, clicking))))
              return { cursorKnown: false, ...this.clickedIntoNavigation(page) };
            // A JavaScript dialog that the click or hover opened holds it
            // until the dialog is answered, which may come long after its
            // timeout ran out: the dialog shows it was made.
            const events = this.events.get(page);
            if (playwrightTimeout(error) && performed(error, action) && events?.dialogOpenedSince(clicking)) {
              await events.afterDialogs(() => handle.evaluate(() => 0));
              // Playwright's hover lets go of its modifiers once it is done.
              if (action === "hover")
                for (const modifier of modifiers.toReversed())
                  await page.keyboard.up(modifier).catch((failure) => {
                    if (failure instanceof BrowserActionTimeout) throw failure;
                  });
              return { cursorKnown: false };
            }
            throw await this.pointerFailure(page, error, handle, ref, verb, action);
          }
          return { cursorKnown: false };
        }
        // A stand-in that something other than its widget covers, or that
        // cannot be scrolled into view, for now. Nothing has been dispatched.
        if (Date.now() >= deadline) {
          const { reason, problem, next } = pointerProblem(probe);
          throw new BrowserDispatchRefusal(
            "browser_target_not_actionable",
            `Ref ${ref} was not ${verb}: ${standIn ? `it ${standInState(standIn)}, and ` : ""}${problem}. Nothing was ${verb}. ${next}`,
            { ref, reason, ...(probe.kind === "covered" ? { cover: probe.cover, ...(probe.layer ? { layer: probe.layer } : {}) } : {}) },
          );
        }
        previous = probe;
        await new Promise((resolve) => setTimeout(resolve, probe.kind === "stand_in" ? 50 : 150));
      }
    } finally {
      void handle.dispose().catch(() => undefined);
    }
  }

  /** A probe's point, in its frame's viewport, in the page's viewport: the
   * element's box in the frame and in the page map it across, transforms of
   * the frame included. */
  private async pagePoint(handle: ElementHandle, probe: Extract<PointerProbe, { point: Point }>): Promise<Point> {
    const frame = await handle.ownerFrame();
    if (!frame?.parentFrame()) return probe.point;
    const box = await handle.boundingBox();
    if (!box) return probe.point;
    const width = probe.box.right - probe.box.left,
      height = probe.box.bottom - probe.box.top;
    return {
      x: box.x + (probe.point.x - probe.box.left) * (width > 0 ? box.width / width : 1),
      y: box.y + (probe.point.y - probe.box.top) * (height > 0 ? box.height / height : 1),
    };
  }

  /** Whether the tab's main frame is navigating, waiting for the response, by
   * a navigation that started at or after `since`. */
  private navigatingSince(page: Page, since: number): boolean {
    const wait = this.events.get(page)?.navigationState().wait;
    return !!wait && wait.since >= since;
  }

  /** What a click Playwright made says when its wait for the navigation the
   * click started ran out. A navigation still waiting for its response
   * holds the page until it finishes, and may become a download. */
  private clickedIntoNavigation(page: Page): Record<string, unknown> {
    const wait = this.events.get(page)?.navigationState().wait;
    if (!wait)
      return {
        note: `The click was made, but the tab had not finished the navigation it started within ${REF_ACTION_TIMEOUT_MS / 1000} seconds. Read the page to see where it is before acting again.`,
      };
    return {
      pendingNavigation: pendingNavigation(wait),
      note: `The click was made, and the tab is navigating to ${wait.url}, which has waited ${duration(Date.now() - wait.since)} for the server's response so far; the page cannot be read until the navigation finishes. ${NAVIGATION_WAITS} ${WAIT_FOR_NAVIGATION}`,
    };
  }

  /** An action on a ref whose wait ran out says why, in r5d's own words: a
   * Playwright message can hold page data and never reaches the result,
   * so without this the agent saw only `browser_timeout`. */
  private async pointerFailure(page: Page, error: unknown, target: ElementHandle | Locator, ref: string, verb: string, action: string): Promise<Error> {
    if (!playwrightTimeout(error)) return refActionError(error, ref, action);
    // A handle's evaluation takes no timeout, and a navigation waiting for its
    // response holds it: the look is bounded, and skipped then.
    const probe = this.events.get(page)?.navigationState().wait
      ? ({ kind: "detached" } as PointerProbe)
      : await withTimeout(probePointer(target, 2_000), 2_000).catch((): PointerProbe => ({ kind: "detached" }));
    const { problem, next } = pointerProblem(probe);
    return new BrowserFailure(
      "browser_target_not_actionable",
      `Ref ${ref} was not ${verb} within ${REF_ACTION_TIMEOUT_MS / 1000} seconds: ${problem}. It was probably not ${verb}, but check the page before repeating it. ${next}`,
      { cause: error },
    );
  }

  /** An input its own widget draws over, such as a code editor's text input:
   * setting its value would not set the text the widget shows. */
  private async coveredStandIn(target: Locator): Promise<boolean> {
    const probe = await probePointer(target, REF_ACTION_TIMEOUT_MS);
    return "standIn" in probe && !!probe.standIn && probe.kind !== "element";
  }

  /** form_input's checked: a checkbox or radio whose native input is
   * a stand-in under the box its page draws is clicked where that box is,
   * as a person would, and its state checked afterwards. */
  private async setCheckedAtRef(page: Page, tabId: string, locator: Locator, ref: string, checked: boolean): Promise<void> {
    const state = () =>
      locator.evaluate((element) => ({ checked: (element as HTMLInputElement).checked, radio: (element as HTMLInputElement).type === "radio" }), undefined, {
        timeout: REF_ACTION_TIMEOUT_MS,
      });
    const before = await state();
    if (before.checked === checked) return;
    if (before.radio && !checked)
      throw new BrowserDispatchRefusal(
        "invalid_browser_input",
        `Ref ${ref} is a radio button: it is unchecked by checking another radio button of its group. Nothing was changed.`,
        { ref },
      );
    if (await this.coveredStandIn(locator)) {
      await this.pointAtRef(page, tabId, ref, "click", {});
      if ((await state()).checked !== checked)
        throw new BrowserFailure(
          "browser_check_state_unchanged",
          `Clicking the widget of ref ${ref} where it is drawn did not ${checked ? "check" : "uncheck"} it. Take a screenshot to see its state before trying again.`,
        );
      return;
    }
    this.cursor.delete(tabId); // setChecked dispatches a locator click.
    const clicking = Date.now();
    try {
      await locator.setChecked(checked, { timeout: REF_ACTION_TIMEOUT_MS });
    } catch (error) {
      // A JavaScript dialog that the click opened held it past its timeout:
      // once the dialog is answered, the box shows whether it took.
      const events = this.events.get(page);
      if (playwrightTimeout(error) && performed(error, "click") && events?.dialogOpenedSince(clicking)) {
        const after = await events.afterDialogs(() =>
          locator.evaluate((element) => (element as HTMLInputElement).checked, undefined, { timeout: 0 }),
        );
        if (after === checked) return;
        if (after !== undefined)
          throw new BrowserFailure(
            "browser_check_state_unchanged",
            `Clicking ref ${ref} opened a dialog, and once it was answered the page had left it ${checked ? "unchecked" : "checked"}. Take a screenshot to see its state before trying again.`,
          );
      }
      throw await this.pointerFailure(page, error, locator, ref, checked ? "checked" : "unchecked", "form_input");
    }
  }

  /** The input an upload begins with. Resolving it has no effect on the page. */
  private async resolveUploadTarget(page: Page, target: { ref?: string; selector?: string; chooserId?: string }): Promise<UploadTarget> {
    if (target.chooserId) {
      const chooser = this.events.get(page)!.claimChooser(target.chooserId);
      if (!chooser)
        throw new BrowserDispatchRefusal(
          "browser_upload_chooser_expired",
          `File chooser ${target.chooserId} is no longer open: it was used or cancelled, or the page navigated. Nothing was attached. ${openChooserAgain()}`,
        );
      return { element: chooser.element, chooser: { document: chooser.document } };
    }
    const locator = target.ref ? this.refLocator(page, target.ref) : page.locator(target.selector!);
    try {
      return { element: await locator.elementHandle({ timeout: REF_ACTION_TIMEOUT_MS }) };
    } catch (error) {
      if (error instanceof BrowserActionTimeout) throw error;
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new BrowserDispatchRefusal(
        "browser_upload_target_not_found",
        `${target.ref ? `Ref ${target.ref}` : `Selector ${JSON.stringify(target.selector)}`} ` +
          (timedOut
            ? `matched no element within ${REF_ACTION_TIMEOUT_MS / 1000} seconds.`
            : `could not be resolved: ${stripCallLog(error instanceof Error ? error.message : String(error))}`) +
          " Nothing was attached. Read the page again, then pass the file input's current ref, or a selector that matches exactly one element.",
      );
    }
  }

  /** Why an upload's target cannot take `count` files now, if it cannot. This
   * only reads the input's state; nothing reaches the page.
   *
   * A chooser's input may be outside the document: file-picker buttons often
   * create it in script and click it without adding it. It must still
   * be the chooser's own file input, in the document its page had when the
   * chooser opened. Any other input must still be in the page, so that a
   * re-rendered input is never used. */
  private async uploadTargetProblem(page: Page, target: UploadTarget, count: number): Promise<UploadTargetProblem | undefined> {
    if (target.chooser && this.events.get(page)?.document !== target.chooser.document) return "navigated";
    let state: UploadTargetProblem | "ok";
    try {
      state = await target.element.evaluate(
        (el, { chooser, count }): UploadTargetProblem | "ok" => {
          if (!(el instanceof HTMLInputElement) || el.type !== "file") return "not_file_input";
          if (el.hasAttribute("webkitdirectory")) return "directory";
          if (count > 1 && !el.multiple) return "single_file";
          if (chooser) return el.ownerDocument === document ? "ok" : "other_document";
          return el.isConnected ? "ok" : "removed";
        },
        { chooser: !!target.chooser, count },
      );
    } catch (error) {
      if (error instanceof BrowserActionTimeout) throw error;
      // The input's execution context is gone: its frame navigated or closed.
      return "gone";
    }
    return state === "ok" ? undefined : state;
  }

  /** Navigates as page.goto does, waiting for the document. A navigation the
   * server has not answered by NAVIGATION_TIMEOUT_MS goes on and is returned,
   * and an address that is a download says so: the tab keeps its
   * document, and the download goes on. One that Chrome could not open says
   * why. */
  private async gotoSettled(page: Page, url: string): Promise<NavigationEnd> {
    const started = Date.now(),
      document = this.events.get(page)?.document ?? 0;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const waiting = playwrightTimeout(error) ? this.events.get(page)?.navigationState().wait : undefined;
      if (waiting) return { pendingNavigation: waiting };
      const held = playwrightTimeout(error) ? await this.navigationAfterDialogs(page, started, document) : undefined;
      if (held) return held.pendingNavigation ? { pendingNavigation: held.pendingNavigation } : {};
      if (/Download is starting/i.test(message)) return { download: true };
      // A sign-in Chrome answers itself: a proxy's, another scheme's, or one
      // in a tab r5d does not answer for. Chrome shows its prompt over a blank page.
      if (/ERR_INVALID_AUTH_CREDENTIALS/.test(message))
        return {
          failed: `${unopened(error)}: the server, or a proxy, asked for a sign-in that Chrome answers itself, so Chrome shows its own sign-in prompt over a blank page, which only a person at that computer can answer. Link the tab so that the user signs in there`,
        };
      // Chromium reports ERR_ABORTED when the site immediately replaces the tracked
      // navigation (client-side redirect). The tab itself is fine — settle on the new navigation.
      if (!/ERR_ABORTED|interrupted by another navigation/i.test(message)) {
        const failed = await this.unopenedPage(page, error);
        if (failed) return { failed };
        throw new Error(stripCallLog(message));
      }
      // A Chrome replaced on disk aborts every navigation that needs a new
      // renderer: no other navigation took its place.
      if (/ERR_ABORTED/i.test(message) && this.chromeRestart?.()) throw new Error(stripCallLog(message));
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
    }
    return {};
  }

  /** Goes back or forward, and waits for the document as page.goBack does for
   * domcontentloaded. A Chrome that an earlier release started shows the page
   * it kept (buildChromeLaunchArgs): Playwright then hears of the navigation
   * and of nothing else, so the page itself says whether it is there. */
  private async traverseHistory(page: Page, direction: "back" | "forward") {
    const deadline = Date.now() + NAVIGATION_TIMEOUT_MS,
      options = { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: "commit" as const };
    const response = await (direction === "back" ? page.goBack(options) : page.goForward(options));
    await page.waitForFunction(
      () => document.readyState === "complete" || ((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.domContentLoadedEventEnd ?? 0) > 0,
      undefined,
      { polling: 50, timeout: Math.max(1, deadline - Date.now()) },
    );
    return response;
  }

  /** Why Chrome could not open the page a navigation went to (`unopened`), once
   * the tab shows Chrome's error page, which comes a moment after the error:
   * the result then names the tab as it is. */
  private async unopenedPage(page: Page, error: unknown): Promise<string | undefined> {
    const failed = unopened(error);
    if (failed?.startsWith("net::")) await page.waitForURL(/^chrome-error:/, { timeout: ERROR_PAGE_WAIT_MS, waitUntil: "commit" }).catch(() => undefined);
    return failed;
  }

  /** A navigation that a JavaScript dialog held past its own wait: a
   * beforeunload prompt, or a dialog its new page opened while it loaded.
   * Once the dialogs are answered, however long that takes, a dismissed
   * beforeunload prompt has cancelled it, and its pending action says so;
   * otherwise it goes on, and this waits for its document as page.goto does.
   * Undefined when no dialog opened since `since`. The action's result went
   * out as blocked when the dialog opened: this settles the outcome that
   * browser_handle_dialog and browser_events report. */
  private async navigationAfterDialogs(page: Page, since: number, document: number): Promise<HeldNavigation | undefined> {
    const events = this.events.get(page);
    if (!events?.dialogOpenedSince(since)) return undefined;
    await events.afterDialogs(() => page.evaluate(() => 0));
    if (events.dismissedBeforeunloadSince(since)) {
      events.cancelPendingNavigation();
      return { cancelled: true };
    }
    const deadline = Date.now() + NAVIGATION_TIMEOUT_MS;
    if (await events.documentAfter(document, NAVIGATION_TIMEOUT_MS))
      await page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) }).catch((error) => {
        if (error instanceof BrowserActionTimeout) throw error;
      });
    const wait = events.navigationState().wait;
    return wait ? { pendingNavigation: wait } : {};
  }

  /** After form_input's or edit_text's Playwright call ran out its timeout:
   * whether a JavaScript dialog that the change opened held it, and
   * the field, once the dialog is answered, holds `expected`. */
  private async changedPastDialogs(page: Page, since: number, target: Locator, expected: string | string[]): Promise<boolean> {
    const events = this.events.get(page);
    if (!events?.dialogOpenedSince(since)) return false;
    const value = await events.afterDialogs(() => target.evaluate(fieldValue, undefined, { timeout: 0 }));
    return Array.isArray(expected)
      ? Array.isArray(value) && value.length === new Set(expected).size && expected.every((entry) => value.includes(entry))
      : value === expected;
  }

  /** What navigate, open_tab and history report beside the tab when the
   * navigation still waits for its response, was a download, or failed. */
  private navigationOutcome(outcome: NavigationEnd): Record<string, unknown> {
    if (outcome.failed)
      return {
        status: "Error",
        code: "browser_navigation_failed",
        error: `Chrome could not open the page: ${outcome.failed}.`,
        outcomeVerified: false,
        retrySafe: false,
        recovery: "Nothing of the page was loaded; the tab stays open. Check the address, or try again later if the site may be away for a moment.",
      };
    if (outcome.pendingNavigation)
      return {
        pendingNavigation: pendingNavigation(outcome.pendingNavigation),
        note: `The navigation has waited ${duration(Date.now() - outcome.pendingNavigation.since)} for the server's response and goes on; the page cannot be read until it finishes. ${NAVIGATION_WAITS} ${WAIT_FOR_NAVIGATION}`,
      };
    if (outcome.download)
      return {
        download: { started: true },
        note: 'The address is a download, not a page: the tab keeps the document it had, and the file goes to the browser\'s downloads folder. browser_events with kind "download" lists the download, with the downloadId browser_get_download takes once it completes, and a completed download also wakes you from wait.',
      };
    return {};
  }

  /** The browser-level session. Chrome answers it without any page's
   * renderer, so inventory, window lookups and closing keep working while a
   * page is stuck in a script. */
  private browser(): Promise<CDPSession> {
    if (!this.browserSession) {
      const session = outsideBrowserActions(async () => {
        const browser = this.context.browser();
        if (!browser) throw new Error("This browser connection has no browser-level session.");
        return await browser.newBrowserCDPSession();
      });
      this.browserSession = session;
      session.catch(() => {
        if (this.browserSession === session) this.browserSession = undefined;
      });
    }
    return this.browserSession;
  }

  private async browserCall<T>(call: (cdp: CDPSession) => Promise<T>, timeoutMs = BROWSER_CALL_TIMEOUT_MS): Promise<T> {
    const session = this.browser();
    try {
      return await withTimeout(
        session.then((cdp) => call(cdp)),
        timeoutMs,
        "The browser process did not answer in time.",
      );
    } catch (error) {
      // A stalled or closed session is replaced; protocol errors leave it usable.
      if (error instanceof Error && /did not answer in time|closed|detached/i.test(error.message) && this.browserSession === session) this.browserSession = undefined;
      throw error;
    }
  }

  private async pageTargets() {
    const { targetInfos } = await this.browserCall((cdp) => cdp.send("Target.getTargets"));
    // Prerendered pages are not tabs.
    return targetInfos.filter((target) => target.type === "page" && target.subtype !== "prerender");
  }

  private async windowId(targetId: string, fresh: boolean): Promise<string> {
    const cached = this.windowIds.get(targetId);
    if (!fresh && cached && Date.now() - cached.at < WINDOW_ID_TTL_MS) return cached.windowId;
    try {
      const { windowId } = await this.browserCall((cdp) => cdp.send("Browser.getWindowForTarget", { targetId }), WINDOW_CALL_TIMEOUT_MS);
      this.windowIds.set(targetId, { windowId: String(windowId), at: Date.now() });
      return String(windowId);
    } catch {
      return cached?.windowId ?? "unknown"; // Window grouping stays best effort.
    }
  }

  /** Runs `work` on a tab so that Chrome draws the tab meanwhile. On Windows
   * a minimized window's tab draws nothing, so a screenshot of it never comes
   * and a hover waits seconds, and while the session is locked a tab on the
   * screen often draws nothing either: while the
   * session is locked, or the tab's window is minimized, a small screencast
   * runs there for the action (`whileScreencast`). Elsewhere, and in a window
   * that is not minimized in a session someone sees, `work` runs as it is. */
  private async drawn<T>(page: Page, targetId: string, work: () => Promise<T>): Promise<T> {
    if (process.platform !== "win32") return await work();
    if (desktopHidden()) return await whileScreencast(this.context, page, work);
    let minimized = false;
    try {
      const { bounds } = await this.browserCall((cdp) => cdp.send("Browser.getWindowForTarget", { targetId }), WINDOW_CALL_TIMEOUT_MS);
      minimized = bounds.windowState === "minimized";
    } catch {
      // Unknown: the action runs as it is.
    }
    return minimized ? await whileScreencast(this.context, page, work) : await work();
  }

  private async targetInfo(targetId: string) {
    try {
      return (await this.browserCall((cdp) => cdp.send("Target.getTargetInfo", { targetId }))).targetInfo;
    } catch (error) {
      if (error instanceof Error && /no target/i.test(error.message)) return undefined;
      throw error;
    }
  }

  private async targetExists(targetId: string): Promise<boolean> {
    return !!(await this.targetInfo(targetId));
  }

  /** Known from earlier probes; never touches the page. An open JavaScript
   * dialog blocks the page by design and is reported as a dialog instead, and
   * a navigation waiting for its response is not the page's silence. */
  private knownUnresponsive(page: Page): boolean {
    return this.health.unresponsive(page) && !this.events.get(page)?.activeDialog();
  }

  /** Listed by the browser without reaching automation for longer than a
   * responsive page takes: Playwright reports a page only once its renderer
   * answers. A tab Chrome lists without an address is still opening its first
   * page, and Chrome holds what is sent to it until that navigation
   * finishes: it is not stuck. */
  private stuckUnidentified(targetId: string): boolean {
    const entry = this.unidentified.get(targetId);
    return !!entry && entry.url !== "" && Date.now() - entry.since >= UNRESPONSIVE_AFTER_MS;
  }

  /** Tab inventory from the browser process, with whole addresses. It never
   * waits on a page's renderer: a tab stuck in a script is listed, and marked
   * once known, instead of holding up every other tab. `fresh` refreshes
   * cached window IDs. */
  async listTabs({ fresh = true }: { fresh?: boolean } = {}): Promise<TabInfo[]> {
    const targets = await this.pageTargets();
    const now = Date.now(),
      listed = new Set(targets.map((target) => target.targetId));
    // A target listed without a Page has no page close event to release its
    // stored state when it closes.
    for (const targetId of this.unidentified.keys()) {
      if (listed.has(targetId)) continue;
      this.unidentified.delete(targetId);
      this.tabState.closed(targetId, true);
    }
    for (const targetId of this.windowIds.keys()) if (!listed.has(targetId)) this.windowIds.delete(targetId);
    return await Promise.all(
      targets.map(async (target): Promise<TabInfo> => {
        const page = this.targetPages.get(target.targetId);
        if (page) {
          if (target.url) this.urls.set(page, target.url);
        } else {
          // A tab's time to reach automation counts from when it has an address.
          const seen = this.unidentified.get(target.targetId);
          const since = seen && (seen.url !== "" || target.url === "") ? seen.since : now;
          this.unidentified.set(target.targetId, { since, url: target.url, title: target.title });
        }
        const unresponsive = page ? !page.isClosed() && this.knownUnresponsive(page) : this.stuckUnidentified(target.targetId);
        return {
          ...this.tabState.forTarget(target.targetId),
          windowId: await this.windowId(target.targetId, fresh),
          title: target.title,
          url: target.url,
          ...(unresponsive ? { unresponsive: true as const } : {}),
        };
      }),
    );
  }

  /** Tabs known not to answer, for timeout results. It reads only this
   * client's records, so it works on a runtime whose connection was replaced. */
  unresponsiveTabs(): UnresponsiveTab[] {
    const tabs: UnresponsiveTab[] = [];
    for (const [tabId, page] of this.pages)
      if (this.knownUnresponsive(page)) tabs.push({ tabId, url: this.urls.get(page) ?? "unknown" });
    for (const [targetId, entry] of this.unidentified) {
      const tabId = this.tabState.peek(targetId)?.tabId;
      if (tabId && this.stuckUnidentified(targetId)) tabs.push({ tabId, url: entry.url, title: entry.title });
    }
    return tabs.map(tabInResult);
  }

  /** A tab's URL and title, for results that name it. */
  private async describeTab(tab: Tab): Promise<UnresponsiveTab> {
    return tabInResult(await this.shownTab(tab));
  }

  /** A tab's whole URL and its title, from the browser process. Chrome
   * reports no URL for some tabs while a navigation is pending: then the last
   * one known. */
  private async shownTab(tab: Tab): Promise<UnresponsiveTab> {
    const known = () => (tab.page && this.urls.get(tab.page)) || this.unidentified.get(tab.targetId)?.url || "unknown";
    try {
      const { targetInfo } = await this.browserCall((cdp) => cdp.send("Target.getTargetInfo", { targetId: tab.targetId }), WINDOW_CALL_TIMEOUT_MS);
      return { tabId: tab.tabId, url: targetInfo.url || known(), title: targetInfo.title };
    } catch {
      return { tabId: tab.tabId, url: known() };
    }
  }

  private async tabInfo(page: Page): Promise<TabInfo> {
    await withTimeout(this.identification.get(page) ?? Promise.resolve(), TAB_IDENTIFY_WAIT_MS).catch(() => undefined);
    const tabId = this.tabIds.get(page),
      targetId = this.targetIds.get(page);
    if (!tabId || !targetId) throw new Error("This tab could not be identified. List tabs before retrying.");
    const { title } = await this.describeTab({ tabId, targetId, page });
    return tabInResult({ ...this.tabState.forTarget(targetId), tabId, windowId: await this.windowId(targetId, true), title: title ?? "", url: page.url() });
  }

  /** Lets pages reported during an action receive their tab IDs. Bounded, and
   * identification never waits on a renderer. */
  private async settleIdentification(): Promise<void> {
    const pending = [...this.identification].filter(([page]) => !this.tabIds.has(page)).map(([, identified]) => identified);
    if (pending.length) await withTimeout(Promise.all(pending), TAB_IDENTIFY_WAIT_MS).catch(() => undefined);
  }

  /** The addressed tab. It waits at most for its own page to be identified,
   * never for another tab's renderer, and refuses a closed tab. */
  private async resolveTab(tabId: string, needsPage: boolean): Promise<Tab> {
    let page = this.pages.get(tabId);
    if (!page) {
      await this.settleIdentification();
      page = this.pages.get(tabId);
    }
    if (page && !page.isClosed()) return { tabId, targetId: this.targetIds.get(page)!, page };
    const targetId = this.tabState.targetOf(tabId);
    const target = targetId ? await this.targetInfo(targetId) : undefined;
    if (!targetId || !target || target.type !== "page") throw new BrowserDispatchRefusal();
    // Listed by the browser, not yet reported by Playwright, which reports a
    // page once its renderer answers. Wait as long as a responsive page needs.
    const seen = this.unidentified.get(targetId) ?? { since: Date.now(), url: target.url, title: target.title };
    this.unidentified.set(targetId, seen);
    if (!needsPage) return { tabId, targetId };
    page = await this.pageForTarget(targetId, Math.max(0, seen.since + UNRESPONSIVE_AFTER_MS - Date.now())).catch(() => undefined);
    return page && !page.isClosed() ? { tabId, targetId, page } : { tabId, targetId };
  }

  private async refuseUnresponsive(tab: Tab, reason: string): Promise<never> {
    const described = await this.describeTab(tab);
    throw new BrowserDispatchRefusal("browser_tab_unresponsive", `Tab ${tab.tabId} (${described.url}) ${reason} The action was not sent.`, {
      tabId: tab.tabId,
      tab: described,
      recovery: UNRESPONSIVE_TAB_RECOVERY,
    });
  }

  private async unresponsiveResult(tab: Tab, action: BrowserAction, input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const described = await this.describeTab(tab),
      readOnly = isReadOnlyBrowserAction(action, input);
    return {
      status: "Error",
      code: "browser_tab_unresponsive",
      error: `Tab ${tab.tabId} (${described.url}) stopped responding while this action ran: its page did not answer for ${UNRESPONSIVE_AFTER_MS / 1000} seconds.`,
      tabId: tab.tabId,
      tab: described,
      ...extra,
      dispatch: { status: "unknown", code: "browser_tab_unresponsive" },
      outcomeVerified: false,
      retrySafe: readOnly,
      recovery: readOnly
        ? UNRESPONSIVE_TAB_RECOVERY
        : `${UNRESPONSIVE_TAB_RECOVERY} The action may have partly happened: once the tab responds, inspect it before repeating anything.`,
    };
  }

  /** A tab Chrome lists without an address has not committed its first
   * page: a link that opens a new tab, a download's included, leaves it so
   * until the server answers, and Playwright reports its page only then.
   * Refused before dispatch: nothing reached the tab. */
  private refuseOpening(tab: Tab, target: { title?: string; openerId?: string }): never {
    const opener = target.openerId ? this.targetPages.get(target.openerId) : undefined;
    const openerTabId = opener ? this.tabIds.get(opener) : undefined;
    throw new BrowserDispatchRefusal(
      "browser_tab_navigating",
      `Tab ${tab.tabId} has not reached browser automation: it is still opening its first page${openerTabId ? `, which tab ${openerTabId} opened` : ""}. Its navigation waits for the server's response, and Chrome holds everything sent to the tab until it finishes. The action was not sent.`,
      {
        tabId: tab.tabId,
        tab: { tabId: tab.tabId, url: "", title: pageTitle(target.title ?? "") },
        ...(openerTabId ? { openerTabId } : {}),
        recovery: `${NAVIGATION_WAITS} A download it starts is reported on the tab that opened it: browser_events there, with kind "download" and a timeoutMs, lists it, with the downloadId browser_get_download takes once it completes, and a completed download also wakes you from wait; Chrome then closes this tab. browser_list_tabs shows this tab's address once its page has opened. Do not close this tab meanwhile: that cancels the navigation and the download it may start. Then repeat the action if it is still needed.`,
      },
    );
  }

  /** Input to a tab that shows a passkey prompt, which Chrome would drop and
   * report as sent. Refused before dispatch: nothing reached the page. */
  private refusePasskey(tab: Tab, prompt: PasskeyPrompt): never {
    throw new BrowserDispatchRefusal(
      "browser_passkey_prompt_open",
      `Tab ${tab.tabId} shows a passkey prompt: ${prompt.origin} asked ${prompt.request === "create" ? "to create a passkey" : "to sign in with a passkey"}, and Chrome ignores mouse, keyboard and scroll input to the tab until the prompt is completed or cancelled. The action was not sent.`,
      { tabId: tab.tabId, passkeyPrompt: prompt, recovery: PASSKEY_PROMPT_RECOVERY },
    );
  }

  /** A tab whose main-frame navigation waits for its response answers
   * nothing until it finishes. Refused before dispatch: nothing reached
   * the page. */
  private async refuseNavigating(tab: Tab, navigation: NavigationWait): Promise<never> {
    const described = await this.describeTab(tab);
    throw new BrowserDispatchRefusal(
      "browser_tab_navigating",
      `Tab ${tab.tabId} (${described.url}) is navigating to ${navigation.url}, which has waited ${duration(Date.now() - navigation.since)} for the server's response, and its page answers nothing until the navigation finishes. The action was not sent.`,
      { tabId: tab.tabId, tab: described, pendingNavigation: pendingNavigation(navigation), recovery: NAVIGATING_TAB_RECOVERY },
    );
  }

  /** An action that a navigation of the tab's main frame, waiting for its
   * response, held until it ended it. The action may have started that
   * navigation itself. */
  private async navigatingResult(tab: Tab, action: BrowserAction, input: Record<string, unknown>, navigation: NavigationWait, extra: Record<string, unknown> = {}) {
    const described = await this.describeTab(tab),
      readOnly = isReadOnlyBrowserAction(action, input);
    return {
      status: "Error",
      code: "browser_tab_navigating",
      error: `Tab ${tab.tabId} (${described.url}) is navigating to ${navigation.url}, which has waited ${duration(Date.now() - navigation.since)} for the server's response. Its page answers nothing until the navigation finishes, so this action could not finish.`,
      tabId: tab.tabId,
      tab: described,
      pendingNavigation: pendingNavigation(navigation),
      ...extra,
      dispatch: { status: "unknown", code: "browser_tab_navigating" },
      outcomeVerified: false,
      retrySafe: readOnly,
      recovery: readOnly
        ? NAVIGATING_TAB_RECOVERY
        : `${NAVIGATION_WAITS} ${WAIT_FOR_NAVIGATION} The action may have partly happened, or started this navigation itself: once the navigation finishes, inspect the tab before repeating anything.`,
    };
  }

  /** Renderer work on a tab, watched for its page to stop answering.
   * Then the work is fenced, so no further Playwright call comes from it, and
   * the caller reports the tab instead of waiting for the action deadline.
   * The same happens, with the navigation, when a navigation of the tab's main
   * frame waiting for its response holds the work for `navigationLimitMs`;
   * work bounded by its own wait for that navigation passes Infinity. */
  private async watchTab<T>(page: Page, work: () => Promise<T>, navigationLimitMs?: number): Promise<WatchOutcome<T>> {
    const events = this.events.get(page);
    const { result, fence } = fencedBrowserWork(work);
    const outcome = await this.health.watch(page, result, { paused: () => !!events?.activeDialog(), navigationLimitMs });
    if (!outcome.settled) {
      fence();
      void result.catch(() => undefined);
    }
    return outcome;
  }

  /** Stop the script that keeps an unresponsive tab busy, so a navigation can
   * replace its document. Chrome delivers this on the session's IO
   * thread, and it reaches a running loop only through a session attached
   * before the loop began: the tab's events session. Best effort. */
  private async interruptScript(page: Page): Promise<boolean> {
    const cdp = await this.events.get(page)?.session;
    if (!cdp) return false;
    try {
      await withTimeout(cdp.send("Runtime.terminateExecution"), INTERRUPT_TIMEOUT_MS);
      return true;
    } catch {
      return false;
    }
  }

  /** Close through the browser process. Chrome closes a tab whose page
   * is stuck after a short unload grace period, and needs no Page for a tab
   * that never reached automation. False when Chrome accepted the close but
   * the tab is still open after CLOSE_TIMEOUT_MS: Chrome can put a close off,
   * on macOS while one of its own menus is open. */
  private async closeTab(tab: Tab): Promise<boolean> {
    const page = tab.page && !tab.page.isClosed() ? tab.page : undefined;
    const closed = page ? new Promise<void>((resolve) => page.once("close", () => resolve())) : undefined;
    try {
      await this.browserCall((cdp) => cdp.send("Target.closeTarget", { targetId: tab.targetId }));
    } catch (error) {
      if (await this.targetExists(tab.targetId)) throw error;
    }
    if (closed && !page!.isClosed()) {
      if (await withTimeout(closed, CLOSE_TIMEOUT_MS).then(() => true, () => false)) return true;
      // Playwright may not have reported a close the browser process made.
      if (await this.targetExists(tab.targetId).catch(() => true)) return false;
      this.tabState.closed(tab.targetId, true);
      return true;
    }
    const deadline = Date.now() + CLOSE_TIMEOUT_MS;
    while (await this.targetExists(tab.targetId)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    this.unidentified.delete(tab.targetId);
    this.tabState.closed(tab.targetId, true);
    return true;
  }

  /** A close Chrome accepted and has not carried out. Repeating it is
   * safe: a tab that closed since is refused as no longer open. */
  private async closePendingResult(tab: Tab) {
    const described = await this.describeTab(tab);
    return {
      status: "Error",
      code: "browser_tab_close_pending",
      error: `Tab ${tab.tabId} (${described.url}) is still open: Chrome did not close it within ${duration(CLOSE_TIMEOUT_MS)}.`,
      tabId: tab.tabId,
      tab: described,
      closed: false,
      dispatch: { status: "unknown", code: "browser_tab_close_pending" },
      outcomeVerified: false,
      retrySafe: true,
      recovery: CLOSE_PENDING_RECOVERY,
    };
  }

  /** Downloads Chrome is still delivering or the client still saving: what drainDownloads waits for. */
  get downloadsInProgress(): number {
    return this.savingDownloads.size;
  }

  async drainDownloads(): Promise<void> {
    await Promise.all(this.savingDownloads);
  }

  /** After a reconnect, reapply a tab's retained viewport override. Bounded: a
   * page that does not answer must not hold anything. */
  private restoreViewport(page: Page, tabId: string, viewport: BrowserViewport): Promise<void> {
    return withTimeout(this.setViewport(page, tabId, viewport), VIEWPORT_RESTORE_TIMEOUT_MS).then(
      () => undefined,
      () => undefined,
    );
  }

  /** Emulates `media` in the tab, in every frame of the page that has a
   * session of its own, or ends the emulation (null). The features it does
   * not name are not overridden: the page sees the user's own settings for
   * them, as it does with no emulation (Playwright would emulate light mode
   * and no preference for a feature left out, so each is passed). Chrome
   * keeps the emulation while the session that set it stays attached:
   * through navigations, until the client's connection ends. */
  private async emulateMedia(page: Page, media: MediaEmulation | null): Promise<void> {
    await page.emulateMedia({
      colorScheme: media?.colorScheme ?? null,
      reducedMotion: media?.reducedMotion ?? null,
      contrast: media?.contrast ?? null,
      forcedColors: media?.forcedColors ?? null,
    });
  }

  /** After a reconnect, reapply a tab's emulate_media, bounded like the viewport's. */
  private restoreMedia(page: Page, media: MediaEmulation): Promise<void> {
    return withTimeout(this.emulateMedia(page, media), VIEWPORT_RESTORE_TIMEOUT_MS).then(
      () => undefined,
      () => undefined,
    );
  }

  /** A cross-site iframe runs in a process and session of its own. Connected
   * without Playwright's defaults, Playwright gives an iframe that attaches
   * after emulateMedia no emulation, so an emulating tab's frame that
   * navigates to another origin gets the tab's emulation again; a same-origin
   * or local frame shares its parent's process and already has it. */
  private emulateMediaInFrame(page: Page, frame: Frame): void {
    const targetId = this.targetIds.get(page);
    const media = targetId === undefined ? undefined : this.tabState.peek(targetId)?.media;
    if (!media || page.isClosed()) return;
    let origin: string;
    try {
      const url = new URL(frame.url());
      if (url.protocol !== "https:" && url.protocol !== "http:") return;
      origin = url.origin;
    } catch {
      return;
    }
    if (origin === urlOrigin(page.mainFrame().url())) return;
    void outsideBrowserActions(() => withTimeout(this.emulateMedia(page, media), VIEWPORT_RESTORE_TIMEOUT_MS)).catch(() => undefined);
  }

  /** What the page's own matchMedia reports for the emulated features: the
   * tab's emulation, and the user's settings for the features it leaves out. */
  private mediaSeen(page: Page) {
    return page.evaluate(() => {
      const matches = (query: string) => window.matchMedia(query).matches;
      return {
        colorScheme: matches("(prefers-color-scheme: dark)") ? "dark" : "light",
        reducedMotion: matches("(prefers-reduced-motion: reduce)") ? "reduce" : "no-preference",
        contrast: matches("(prefers-contrast: more)") ? "more" : matches("(prefers-contrast: less)") ? "less" : matches("(prefers-contrast: custom)") ? "custom" : "no-preference",
        forcedColors: matches("(forced-colors: active)") ? "active" : "none",
      };
    });
  }

  private async setViewport(page: Page, tabId: string, viewport: BrowserViewport | null) {
    await this.overrideViewport(page, tabId, viewport);
    if (viewport) {
      const ready = await page.waitForFunction(
        ({ width, height }) => window.innerWidth === width && window.innerHeight === height,
        viewport,
        { timeout: 5_000 },
      );
      await ready.dispose();
    }
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    return { tabId, ...actual, reset: viewport === null };
  }

  /** Sets or clears the tab's target-scoped layout override, without waiting
   * for the page to lay itself out again. */
  private async overrideViewport(page: Page, tabId: string, viewport: BrowserViewport | null): Promise<void> {
    const existing = this.viewportSessions.get(tabId);
    if (viewport) {
      const cdp = existing ?? (await this.context.newCDPSession(page));
      try {
        // Own a target-scoped override, not the OS window. page.setViewportSize()
        // also resizes the shared window and cannot restore its natural viewport.
        // Keep this session attached until reset/close: detaching clears the override.
        await cdp.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 0, mobile: false });
        this.viewportSessions.set(tabId, cdp);
      } catch (error) {
        // Playwright's detach waits on the renderer first; never hold the action on it.
        if (!existing) void cdp.detach().catch(() => undefined);
        throw error;
      }
    } else if (existing) {
      await existing.send("Emulation.clearDeviceMetricsOverride");
      this.viewportSessions.delete(tabId);
      void existing.detach().catch(() => undefined);
    }
    this.cursor.delete(tabId);
  }

  hasPendingInteraction(): boolean {
    return [...this.pages.values()].some((page) => !!this.events.get(page)?.activeDialog() || !!this.events.get(page)?.pendingAction());
  }

  /** Remote takeover: the page the user watches
   * and drives from another device, while this runtime has it open. It is the
   * user's own action, outside any chat: no tab lock, and neither an agent's
   * pending action nor a dialog holds it. */
  takeoverPage(tabId: string): { page: Page; context: BrowserContext } | null {
    const page = this.pages.get(tabId);
    return page && !page.isClosed() ? { page, context: this.context } : null;
  }

  /** The target of an open tab that automation has, for a takeover to follow the windows it opens. */
  targetOfTab(tabId: string): string | undefined {
    const page = this.pages.get(tabId);
    return page && !page.isClosed() ? this.targetIds.get(page) : undefined;
  }
  /** The tab of a target, once automation has its page: from then on a takeover can show it. */
  tabOfTarget(targetId: string): string | undefined {
    const page = this.targetPages.get(targetId);
    return page && !page.isClosed() ? this.tabIds.get(page) : undefined;
  }

  /** Hears of every tab of this Chrome as it opens, changes its address or
   * title and closes, from the browser process: at once, also of one whose
   * first page hasn't arrived, which Playwright reports only then. The tabs
   * that are open come first, before this resolves. Returns what ends it. */
  async watchTabs(listener: { seen(target: OpenTarget): void; gone(targetId: string): void }): Promise<() => void> {
    const browser = this.context.browser();
    if (!browser) throw new Error("This browser connection has no browser-level session.");
    // A session of its own: what it turns on ends with it, and no other listener hears of it.
    const cdp = await browser.newBrowserCDPSession();
    const seen = ({ targetInfo }: { targetInfo: OpenTarget & { type: string; subtype?: string } }) => {
      if (targetInfo.type === "page" && targetInfo.subtype !== "prerender") listener.seen(targetInfo);
    };
    cdp.on("Target.targetCreated", seen);
    cdp.on("Target.targetInfoChanged", seen);
    cdp.on("Target.targetDestroyed", ({ targetId }) => listener.gone(targetId));
    const end = () => {
      try {
        void cdp.detach().catch(() => undefined);
      } catch {
        // The connection to Chrome ended, and with it what this listened to.
      }
    };
    try {
      await cdp.send("Target.setDiscoverTargets", { discover: true });
    } catch (error) {
      end();
      throw error;
    }
    return end;
  }

  /** Closes a window at the user's request in a takeover, as its own close
   * button does: a page that asks before it is left shows its dialog first. */
  async closeWindow(tabId: string): Promise<void> {
    const page = this.pages.get(tabId);
    if (page && !page.isClosed()) await page.close({ runBeforeUnload: true });
  }

  /** The tab around a takeover's picture: its title and whole address from
   * the browser process, and its open JavaScript dialog, passkey prompt and
   * HTTP sign-in from this client's records, so a dialog that blocks the page
   * does not hold this. Null once the tab is gone. */
  async takeoverState(tabId: string): Promise<{
    title: string;
    url: string;
    dialog: { dialogId: string; type: string; message: string; defaultValue?: string } | null;
    passkey: PasskeyPrompt | null;
    httpAuth: HttpAuthPrompt | null;
  } | null> {
    const page = this.pages.get(tabId);
    if (!page || page.isClosed()) return null;
    const targetId = this.targetIds.get(page);
    const described = targetId ? await this.shownTab({ tabId, targetId, page }) : { tabId, url: this.urls.get(page) ?? page.url() };
    const open = this.events.get(page)?.javascriptDialog() as (Record<string, unknown> & { dialogId: string }) | null | undefined;
    return {
      title: described.title ?? "",
      url: described.url,
      dialog: open
        ? {
            dialogId: open.dialogId,
            type: String(open.type ?? "alert"),
            message: String(open.message ?? ""),
            ...(typeof open.defaultValue === "string" ? { defaultValue: open.defaultValue } : {}),
          }
        : null,
      passkey: this.events.get(page)?.passkeyPrompt(true) ?? null,
      httpAuth: this.events.get(page)?.httpAuthPrompt() ?? null,
    };
  }

  /** The passkey prompt Chrome shows for this tab, from this client's
   * records: Chrome drops the tab's mouse, keyboard and wheel input meanwhile. */
  passkeyPrompt(tabId: string): PasskeyPrompt | null {
    const page = this.pages.get(tabId);
    return page && !page.isClosed() ? (this.events.get(page)?.passkeyPrompt() ?? null) : null;
  }

  /** The HTTP sign-in r5d holds in this tab, from this client's
   * records: Chrome holds what DevTools sends the page until its navigation
   * goes on, so a takeover must not wait for the page meanwhile. */
  httpAuthPrompt(tabId: string): HttpAuthPrompt | null {
    const page = this.pages.get(tabId);
    return page && !page.isClosed() ? (this.events.get(page)?.httpAuthPrompt() ?? null) : null;
  }

  /** The user answers the tab's JavaScript dialog in a takeover, cancels its
   * passkey prompt, or answers its HTTP sign-in with the username and
   * password they typed: Chrome draws all of them outside the page, so
   * the viewer shows them instead. */
  async takeoverDialog(tabId: string, input: { dialogId: string; decision: "accept" | "dismiss"; promptText?: string; username?: string; password?: string }) {
    const page = this.pages.get(tabId);
    if (!page || page.isClosed()) return { handled: false, code: "browser_tab_not_found" };
    const { username, password, ...answer } = input;
    return await this.events.get(page)!.handleDialog({ ...answer }, "user", username !== undefined && password !== undefined ? { typed: { username, password } } : {});
  }

  /** A takeover of this tab started or ended: while one runs, r5d
   * answers the tab's HTTP sign-ins, and the viewer shows them. */
  takeoverStarted(tabId: string): void {
    this.takenOver.set(tabId, (this.takenOver.get(tabId) ?? 0) + 1);
  }
  takeoverEnded(tabId: string): void {
    const streams = (this.takenOver.get(tabId) ?? 0) - 1;
    if (streams > 0) this.takenOver.set(tabId, streams);
    else this.takenOver.delete(tabId);
  }

  /** Lays the tab out at the takeover viewer's screen size, or with null at
   * its own size again: an agent's set_viewport override (kept in the tab's
   * state, which this never changes) or its window's. It holds the same
   * target-scoped override set_viewport does, so the two never fight. It does
   * not wait for the page to lay itself out: a tab Chrome does not show may run
   * no animation frame, and the pictures report their own size. `withinMs`: how
   * long each of its two waits for Chrome may take. */
  async takeoverViewport(tabId: string, viewport: BrowserViewport | null, withinMs = VIEWPORT_RESTORE_TIMEOUT_MS): Promise<void> {
    const page = this.pages.get(tabId);
    if (!page || page.isClosed()) return;
    const targetId = this.targetIds.get(page);
    const own = (targetId && this.tabState.peek(targetId)?.viewport) || null;
    await withTimeout(this.restoring.get(page) ?? Promise.resolve(), Math.min(withinMs, VIEWPORT_RESTORE_WAIT_MS)).catch(() => undefined);
    await withTimeout(this.overrideViewport(page, tabId, viewport ?? own), withinMs);
  }

  /** The user moved this tab's pointer in a takeover: an agent's last cursor
   * position no longer stands. */
  forgetCursor(tabId: string): void {
    this.cursor.delete(tabId);
  }

  /** Whether this tab ID is one of this runtime's Chrome's tabs, open or
   * remembered: tab IDs are random UUIDs, so at most one session's runtime
   * knows it. Reads only this client's records. */
  knowsTab(tabId: string): boolean {
    return this.pages.has(tabId) || this.tabState.targetOf(tabId) !== undefined;
  }

  /** Every tab ID this runtime knows, for a session that is ended. */
  knownTabIds(): string[] {
    return [...new Set([...this.pages.keys(), ...this.tabState.tabIds()])];
  }

  suspendForRecovery(): void {
    this.tabState.suspend();
    this.uploads.suspendForRecovery();
    // Chrome stops the recordings of this connection's sessions with it.
    this.profiler.interruptOwner(this);
  }

  closeUploads(): void {
    this.tabState.suspend();
    this.uploads.close();
  }

  async execute(action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext = {}): Promise<unknown> {
    assertBrowserActionLive();
    if (isBrowserSessionAction(action)) throw new Error(`Browser sessions are run by the personal ${BROWSER_COMMAND} client.`);
    input = preflightBrowserInput(action, input);
    const needsPage = actionNeedsPage(action, input);
    // A Chrome that can no longer start processes refuses every action that
    // needs a page until it restarts, whatever the action's tab.
    const restart = needsPage ? this.chromeRestart?.() : undefined;
    if (restart) throw new BrowserDispatchRefusal("chrome_restart_required", `${restart.reason} The action was not sent.`, restart.details);
    try {
      return await this.executeAdmitted(action, input, execution);
    } catch (error) {
      if (!needsPage || error instanceof BrowserDispatchRefusal || error instanceof BrowserActionTimeout) throw error;
      // Its Chrome could no longer start processes by the time the action failed,
      // for example a new tab's renderer that did not launch.
      const replaced = this.chromeRestart?.();
      if (!replaced) throw error;
      return {
        status: "Error",
        code: "chrome_restart_required",
        error: `${replaced.reason} The action failed while it ran, and may have partly happened.`,
        ...replaced.details,
        dispatch: { status: "unknown", code: "chrome_restart_required" },
        outcomeVerified: false,
        retrySafe: false,
      };
    }
  }

  /** An action this Chrome can take now. */
  private async executeAdmitted(action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext): Promise<unknown> {
    if (["upload_abort", "upload_status", "upload_chunk"].includes(action)) return await this.dispatch(action, input, execution);
    // Only this initial lookup proves the entire invocation has not started.
    // dispatch()/post-observation lookups remain ordinary errors, and batch()
    // catches failures of later steps without promoting them to whole-batch proof.
    // An action waits only for its own tab, never for every tab.
    const tab = typeof input.tabId === "string" ? await this.resolveTab(input.tabId, !pageOptionalActions.has(action)) : undefined;
    assertBrowserActionLive();
    if (!tab) return await this.dispatch(action, input, execution);
    // The user's tab link acts on the tab's window, never on its page:
    // an open dialog, an agent's pending action in the tab or a page that
    // stopped answering does not hold it.
    if (action === "present" && input.mode === "front") return await this.dispatch(action, input, execution, tab);
    const page = tab.page;
    if (!page) {
      // The browser lists this tab, but its page never reached automation:
      // Playwright reports a page only once its renderer answers.
      if (pageOptionalActions.has(action)) return await this.dispatch(action, input, execution, tab);
      const target = await this.targetInfo(tab.targetId).catch(() => undefined);
      if (target?.url === "") this.refuseOpening(tab, target);
      return await this.refuseUnresponsive(tab, "has not reached browser automation: its page is not responding, or is still opening.");
    }
    // Each step is checked like a separate action; a first step refused before
    // dispatch refuses the whole batch.
    if (action === "batch") return await this.batch(input, execution);
    const events = this.events.get(page)!;
    await events.ready;
    assertBrowserActionLive();
    const dialogBlocking = () => events.activeDialog() && !["events", "diagnostics", "handle_dialog", "cancel_transfer", "profile"].includes(action);
    const blockedByDialog = () => {
      const dialog = events.activeDialog();
      // An HTTP sign-in holds the tab's navigation until it is answered.
      const httpAuth = dialog?.type === HTTP_AUTH_DIALOG ? events.httpAuthPrompt() : null;
      return {
        tabId: input.tabId,
        dispatch: { status: "not_dispatched", code: "dialog_blocking" },
        dialog,
        ...(httpAuth ? { httpAuth } : {}),
        recovery: httpAuth ? HTTP_AUTH_RECOVERY : "Handle this dialog explicitly within the user's authorized task.",
      };
    };
    if (dialogBlocking()) return blockedByDialog();
    // Chrome drops the tab's mouse, keyboard and wheel input while it shows a
    // passkey prompt for it, and reports success: such input is refused.
    const passkey = passkeyHeld(action, input) ? events.passkeyPrompt() : null;
    if (passkey) this.refusePasskey(tab, passkey);
    // Renderer actions first check that the page answers. A known
    // unresponsive tab is refused at once; an unknown one gets one probe. A
    // navigation can replace a stuck document, after stopping its script. A
    // page whose main-frame navigation waits for its response answers nothing
    // either, although it is fine: only actions that need no answer
    // from it go on, and the others are refused with how to wait for it.
    const renderer =
      !browserLevelActions.has(action) ||
      (action === "tab_lifecycle" && input.mode === "handoff" && input.preserveViewport !== true && this.viewportSessions.has(tab.tabId));
    let interruptedScript = false;
    if (renderer) {
      // An action that needs no answer from the page goes on at once while its
      // main-frame navigation waits.
      const waiting = navigationActions.has(action) ? events.navigationState().wait : undefined;
      const check: TabCheck = this.knownUnresponsive(page)
        ? { state: "unresponsive" }
        : waiting
          ? { state: "navigating", navigation: waiting }
          : await this.health.check(page);
      if (check.state !== "responsive") {
        assertBrowserActionLive();
        if (dialogBlocking()) return blockedByDialog();
        if (check.state === "navigating") {
          if (!navigationActions.has(action)) return await this.refuseNavigating(tab, check.navigation);
        } else {
          if (!recoveringActions.has(action))
            return await this.refuseUnresponsive(
              tab,
              `is not responding: its page did not answer for ${UNRESPONSIVE_AFTER_MS / 1000} seconds, for example because a script is stuck in a loop.`,
            );
          interruptedScript = await this.interruptScript(page);
        }
      }
    }
    if (renderer) await withTimeout(this.restoring.get(page) ?? Promise.resolve(), VIEWPORT_RESTORE_WAIT_MS).catch(() => undefined);
    assertBrowserActionLive();
    const observation = parseObservation(input.observe);
    const previous = this.observations.get(tab.tabId);
    const previousTabs = new Set(this.pages.keys());
    const operationId = execution.operationId ?? crypto.randomUUID();
    const invoke = () => this.dispatch(action, input, execution, tab);
    // close_tab is not held by a pending action: closing ends it.
    const guarded =
      (observedActions.has(action) || ["run_js", "upload_attach", "clipboard", "present", "fill_secret"].includes(action)) && action !== "handle_dialog";
    const run = () => (guarded ? events.run(operationId, invoke, action === "navigate" || action === "history") : invoke());
    // Actions bounded by their own wait for a navigation may wait out a slow one.
    const waitsForNavigation =
      navigationActions.has(action) || ((action === "mouse_click" || action === "keyboard") && input.expectNavigation != null);
    let result: Record<string, unknown>;
    if (renderer) {
      const watched = await this.watchTab(page, run, waitsForNavigation ? Infinity : undefined);
      if (!watched.settled) {
        const extra = interruptedScript ? { interruptedScript } : {};
        if (watched.navigation) {
          events.abandon(operationId, "browser_tab_navigating");
          return await this.navigatingResult(tab, action, input, watched.navigation, extra);
        }
        events.abandon(operationId);
        return await this.unresponsiveResult(tab, action, input, extra);
      }
      result = watched.value as Record<string, unknown>;
    } else result = (await run()) as Record<string, unknown>;
    // The tab's earlier script was stopped so that this navigation could replace it.
    if (interruptedScript) result = { ...result, interruptedScript };
    // An action that opened a passkey prompt, such as a click on "Sign in with
    // a passkey", says so at once, unless Chrome rejected the request without
    // showing one; so does any other result while one is open, and the first
    // also says what to do about it.
    if (action !== "events" && !page.isClosed()) {
      const prompt = await events.settledPasskeyPrompt(passkeyHeld(action, input));
      if (prompt && result && typeof result === "object" && !("passkeyPrompt" in result))
        result = { ...result, passkeyPrompt: prompt, ...(events.explainPasskey() ? { passkeyRecovery: PASSKEY_PROMPT_RECOVERY } : {}) };
    }
    if (!observation || page.isClosed()) return result;
    const notDispatched = result.invoked === false || result.dispatched === false || result.selected === false || result.handled === false;
    const uncertain = result.status === "unknown";
    const dispatch = result.dispatch ?? { status: uncertain ? "unknown" : notDispatched ? "not_dispatched" : "completed" };
    const succeeded = !notDispatched && !uncertain && result.status !== "Error" && result.status !== "Canceled";
    if (events.activeDialog() || events.pendingAction())
      return { ...result, observation: { available: false, dialog: events.activeDialog(), pendingAction: events.pendingAction() } };
    // The action left the tab navigating: its page cannot be read before the navigation finishes.
    if (result.pendingNavigation)
      return {
        ...result,
        dispatch,
        expected: input.expect ? { matched: false, code: "browser_tab_navigating" } : undefined,
        outcomeVerified: false,
        observation: { available: false, code: "browser_tab_navigating", pendingNavigation: result.pendingNavigation },
      };
    const observed = await this.watchTab(page, async () => {
      let expected: unknown;
      if (input.expect) {
        try {
          expected = await waitForBrowserCondition(page, parseWaitInput(input.expect as Record<string, unknown>));
        } catch {
          expected = { matched: false, code: "observation_unavailable" };
        }
      }
      try {
        const snapshot = (await this.dispatch("read_page", { tabId: input.tabId, maxChars: observation.maxChars }, execution, tab)) as Record<string, any>;
        return { expected, snapshot };
      } catch {
        return { expected };
      }
    });
    if (!observed.settled) {
      // A navigation waiting for its response holds the observation, not a stuck page.
      const code = observed.navigation ? "browser_tab_navigating" : "browser_tab_unresponsive";
      return {
        ...result,
        dispatch,
        expected: input.expect ? { matched: false, code } : undefined,
        outcomeVerified: false,
        observation: {
          available: false,
          code,
          tab: await this.describeTab(tab),
          ...(observed.navigation ? { pendingNavigation: pendingNavigation(observed.navigation) } : {}),
        },
        recovery: observed.navigation ? `${NAVIGATION_WAITS} ${WAIT_FOR_NAVIGATION} Then read the page to check the action's outcome.` : UNRESPONSIVE_TAB_RECOVERY,
      };
    }
    const { expected, snapshot } = observed.value as { expected: unknown; snapshot?: Record<string, any> };
    if (!snapshot)
      return {
        ...result,
        dispatch,
        expected,
        outcomeVerified: succeeded && (expected as any)?.matched === true,
        observation: { available: false, code: "observation_unavailable" },
        recovery: BROWSER_RECOVERY,
      };
    const lines = String(snapshot.text ?? "").split("\n"),
      before = new Set(previous?.text.split("\n") ?? []);
    const after = new Set(lines);
    const changed = lines
      .filter((line) => !before.has(line))
      .join("\n")
      .slice(0, observation.maxChars);
    const text = observation.mode === "full" || !previous ? String(snapshot.text ?? "") : changed;
    await this.settleIdentification();
    return {
      ...result,
      dispatch,
      expected,
      outcomeVerified: succeeded && (expected as any)?.matched === true,
      observation: {
        ...snapshot,
        available: !snapshot.code,
        text,
        mode: observation.mode,
        baselineAvailable: !!previous,
        removed: [...before]
          .filter((line) => !after.has(line))
          .join("\n")
          .slice(0, Math.max(0, observation.maxChars - text.length)),
        newTabIds: [...this.pages.keys()].filter((id) => !previousTabs.has(id)),
        untrusted: true,
      },
    };
  }

  private async batch(input: Record<string, unknown>, execution: BrowserExecutionContext) {
    const steps = input.steps as { action: BrowserAction; input: Record<string, unknown> }[],
      results: unknown[] = [];
    const deadline = Date.now() + Number(input.budgetMs ?? 30000);
    for (const [index, step] of steps.entries()) {
      assertBrowserActionLive();
      if (Date.now() >= deadline) return { results, stoppedAt: index, code: "batch_budget_exhausted", remaining: steps.length - index };
      try {
        const remaining = Math.max(500, deadline - Date.now());
        const args = {
          ...step.input,
          tabId: input.tabId,
          ...(step.action === "wait_for" ? { timeoutMs: Math.min(remaining, Number(step.input.timeoutMs ?? 10000)) } : {}),
        };
        const result = (await this.execute(step.action, args, {
          ...execution,
          operationId: `${execution.operationId ?? "batch"}:${index}`,
        })) as any;
        results.push({ index, action: step.action, result });
        // A step that left the tab navigating stops the batch too: the next
        // steps would wait for the navigation.
        if (
          result?.matched === false ||
          result?.expected?.matched === false ||
          (result?.dispatch && result.dispatch.status !== "completed") ||
          result?.code ||
          result?.observation?.available === false ||
          result?.pendingNavigation
        )
          return { results, stoppedAt: index, remaining: steps.length - index - 1, code: "batch_step_stopped", retrySafe: false };
      } catch (error) {
        // A step refused before dispatch, for example because its tab stopped
        // responding. Before the first step nothing ran at all.
        if (error instanceof BrowserDispatchRefusal) {
          if (index === 0) throw error;
          return {
            results: [
              ...results,
              { index, action: step.action, result: { status: "Error", code: error.code, error: error.message, ...error.details, dispatch: { status: "not_dispatched", code: error.code } } },
            ],
            stoppedAt: index,
            remaining: steps.length - index - 1,
            code: "batch_step_stopped",
            retrySafe: false,
          };
        }
        return {
          results: [...results, { index, action: step.action, status: "unknown", retrySafe: false }],
          stoppedAt: index,
          remaining: steps.length - index - 1,
          code: "batch_outcome_uncertain",
          recovery: BROWSER_RECOVERY,
        };
      }
    }
    return { results, completed: true, outcomeVerified: false };
  }

  private async dispatch(action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext, tab?: Tab): Promise<unknown> {
    assertBrowserActionLive();
    if (isBrowserSessionAction(action)) throw new Error(`Browser sessions are run by the personal ${BROWSER_COMMAND} client.`);
    if (action === "upload_abort") {
      this.uploads.abort(input.uploadId as string, input.tabId as string, execution.sessionId);
      return { aborted: true };
    }
    if (action === "upload_chunk") {
      this.uploads.append(input.uploadId, input.tabId as string, input.index, input.offset, input.base64, execution.sessionId);
      return { tabId: input.tabId, uploadId: input.uploadId, ...this.uploads.status(input.uploadId, input.tabId as string, execution.sessionId) };
    }
    if (action === "upload_status") return this.uploads.status(input.uploadId, input.tabId as string, execution.sessionId);
    if (action === "list_tabs") return { tabs: (await this.listTabs()).map(tabInResult) };
    if (action === "list_downloads") return this.listDownloads(input);
    if (action === "get_download") return await this.getDownloadChunk(input);
    if (action === "delete_download") return this.deleteDownload(input);
    if (action === "open_tab") {
      const page = await openBackgroundTab(this.context, () => this.browser(), input.disposition === "window", (targetId, ms) =>
        this.pageForTarget(targetId, ms),
      10_000, { backgroundFirstWindow: this.backgroundWindows });
      this.track(page);
      await withTimeout(this.identification.get(page) ?? Promise.resolve(), TAB_IDENTIFY_WAIT_MS).catch(() => undefined);
      const tabId = this.tabIds.get(page),
        targetId = this.targetIds.get(page);
      if (!tabId || !targetId) throw new Error("open_tab could not identify the tab it created. Inspect tabs before retrying.");
      this.tabState.update(targetId, {
        ownerSessionId: execution.sessionId,
        retention: input.retention === "temporary" ? "temporary" : "retained",
      });
      const url = typeof input.url === "string" ? input.url : "about:blank";
      if (url !== "about:blank") {
        const events = this.events.get(page)!;
        await events.ready;
        const operationId = execution.operationId ?? crypto.randomUUID();
        // A page can stop answering while it loads. The tab exists either
        // way: report it, so it can be closed. A slow server holds its page
        // until the navigation's own wait runs out.
        const watched = await this.watchTab(
          page,
          () =>
            events.run(operationId, async () => {
              const outcome = await this.gotoSettled(page, url);
              return { tab: await this.tabInfo(page), ...this.navigationOutcome(outcome) };
            }),
          Infinity,
        );
        if (!watched.settled) {
          const opened = { tabId, targetId, page };
          if (watched.navigation) {
            events.abandon(operationId, "browser_tab_navigating");
            return await this.navigatingResult(opened, action, input, watched.navigation, { opened: true });
          }
          events.abandon(operationId);
          return await this.unresponsiveResult(opened, action, input, { opened: true });
        }
        return { tab: await this.tabInfo(page), ...(watched.value as Record<string, unknown>) };
      }
      return { tab: await this.tabInfo(page) };
    }
    if (!tab) throw new Error("tabId is required.");
    const { tabId, targetId } = tab;
    // Browser-level tab actions need no Page.
    switch (action) {
      case "close_tab":
        if (!(await this.closeTab(tab))) return await this.closePendingResult(tab);
        return { closed: true, tabId };
      case "present":
        // The user's tab link: they act at the Mac now, where Chrome
        // shows its own prompt for an HTTP sign-in the tab waits for.
        if (input.mode === "front") {
          this.userFronted.set(tabId, Date.now());
          if (tab.page && !tab.page.isClosed()) await this.events.get(tab.page)?.handHttpAuthToChrome().catch(() => undefined);
        }
        return { tabId, ...(await present(() => this.browser(), tab.page, targetId, String(input.mode))) };
      case "tab_lifecycle": {
        const state = this.tabState.forTarget(targetId);
        if (!execution.sessionId || state.ownerSessionId !== execution.sessionId || state.retention === "user")
          return { tabId, changed: false, code: "not_session_created_tab" };
        if (input.mode === "cleanup") {
          if (state.retention !== "temporary") return { tabId, closed: false, code: "retained_tab" };
          if (!(await this.closeTab(tab))) return await this.closePendingResult(tab);
          return { tabId, closed: true };
        }
        if (input.mode === "handoff" && input.preserveViewport !== true && tab.page && this.viewportSessions.has(tabId))
          await this.setViewport(tab.page, tabId, null);
        // The user cannot end an emulation themselves: a handoff ends it, as it
        // resets the viewport, unless the agent hands the tab over to show it.
        const endsMedia = input.mode === "handoff" && input.preserveMedia !== true && !!state.media;
        if (endsMedia && tab.page && !tab.page.isClosed()) await withTimeout(this.emulateMedia(tab.page, null), VIEWPORT_RESTORE_WAIT_MS).catch(() => undefined);
        const next = this.tabState.update(targetId, {
          retention: input.mode === "handoff" ? "user" : input.mode === "temporary" ? "temporary" : "retained",
          ...(input.mode === "handoff"
            ? { ownerSessionId: undefined, ...(input.preserveViewport === true ? {} : { viewport: undefined }), ...(endsMedia ? { media: undefined } : {}) }
            : {}),
        });
        return { changed: true, ...next };
      }
    }
    const page = tab.page;
    if (!page || page.isClosed()) throw new Error(`Browser tab ${tabId} is no longer open.`);
    if (input.screenshotId !== undefined) throw new Error("Resolve screenshotId through the product browser tool before native dispatch");
    if (input.screenshot !== undefined) {
      const request = input.screenshot as { id: string; width: number; height: number };
      const transform = this.screenshots.get(tabId);
      if (!transform || transform.id !== request.id)
        throw new BrowserDispatchRefusal(
          "browser_screenshot_stale",
          "The screenshot is stale or belongs to another tab: a newer screenshot, an action or a navigation replaced it. Nothing was sent. Take a new screenshot.",
        );
      const current = await page.evaluate(() => ({ url: location.href, scrollX, scrollY, width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
      const map = (point: any) => screenshotPoint(transform, current, request, point);
      input = { ...input, ...(input.from ? { from: map(input.from), to: map(input.to) } : map({ x: Number(input.x), y: Number(input.y) })) };
      delete input.screenshot;
    }
    if (!["screenshot", "read_page", "inspect", "events", "diagnostics", "capabilities", "profile"].includes(action)) this.screenshots.delete(tabId);

    if (action === "mouse_click" || action === "keyboard") {
      const expectation = parseNavigationExpectation(input.expectNavigation);
      if (expectation) {
        const { expectNavigation: _expectation, ...dispatchInput } = input;
        const observation = observeNavigation(page, expectation);
        try {
          const dispatched = (await this.dispatch(action, dispatchInput, execution, tab)) as Record<string, unknown>;
          const navigation = await observation.result;
          // The navigation a click left waiting for its response has since come.
          if (navigation.matched && dispatched.pendingNavigation) {
            const { pendingNavigation: _pending, note: _note, ...clicked } = dispatched;
            return { ...clicked, navigation };
          }
          return { ...dispatched, navigation };
        } finally {
          observation.dispose();
        }
      }
    }
    switch (action) {
      case "capabilities": {
        const webmcp = await this.webmcp.get(page)!.list();
        return {
          tabId,
          observation: true,
          batch: { maxSteps: 8, maxBudgetMs: 30000, adaptive: false },
          diagnostics: true,
          dialogs: true,
          interaction: ["hover", "drag", "select_text", "edit_text"],
          navigation: ["back", "forward", "reload"],
          presentation: {
            modes: ["focus", "show", "hide"],
            requires: "Chrome window support; hide/show affect all tabs in the window",
            unsupportedReportedAtInvocation: true,
          },
          clipboard: {
            formats: ["text/plain"],
            scope: "system",
            requires: "Origin permission and browser focus; permissions are never auto-granted",
          },
          export: {
            formats: ["text", "html", "pdf", "assets"],
            pdf: "Requires Chrome printToPDF",
            assets: "Only already observed, uncompressed image/font/CSS responses with a bounded Content-Length",
          },
          webmcp: webmcp.supported,
          profiling: BrowserProfiler.capabilities(),
          secretFill: true,
          httpAuth: true,
          // emulate_media: the features and the values each takes.
          mediaEmulation: MEDIA_FEATURES,
        };
      }
      case "events":
        return {
          tabId,
          ...(await this.events.get(page)!.waitQuery(input)),
          dialog: this.events.get(page)!.activeDialog(),
          passkeyPrompt: this.events.get(page)!.passkeyPrompt(),
          httpAuth: this.events.get(page)!.httpAuthPrompt(),
          pendingAction: this.events.get(page)!.pendingAction(),
        };
      case "diagnostics":
        return { tabId, ...this.events.get(page)!.query(input, true) };
      case "profile": {
        const recordingId = typeof input.recordingId === "string" ? input.recordingId : undefined;
        if (input.mode === "status") return { tabId, ...this.profiler.status(tabId, execution.sessionId, recordingId) };
        if (input.mode === "stop") return { tabId, ...(await this.profiler.stop(tabId, execution.sessionId, recordingId)) };
        const recorded = page;
        return {
          tabId,
          ...(await this.profiler.start(
            {
              tabId,
              sessionId: execution.sessionId,
              type: input.type === "trace" ? "trace" : "cpu",
              samplingIntervalUs: typeof input.samplingIntervalUs === "number" ? input.samplingIntervalUs : undefined,
              maxDurationMs: typeof input.maxDurationMs === "number" ? input.maxDurationMs : undefined,
            },
            () => this.context.newCDPSession(recorded),
            this,
          )),
        };
      }
      case "handle_dialog":
        return { tabId, ...(await this.events.get(page)!.handleDialog(input, "agent", { reveal: execution.revealCredentials })) };
      case "cancel_transfer":
        return { tabId, ...(await this.events.get(page)!.cancelTransfer(String(input.eventId))) };
      case "inspect":
        return { tabId, ...(await inspectElement(page, input)) };
      case "hover": {
        const ref = requireRef(input.ref);
        return { tabId, ref, dispatched: true, ...(await this.drawn(page, targetId, () => this.pointAtRef(page, tabId, ref, "hover", input))) };
      }
      case "drag":
        for (const ref of [input.sourceRef, input.targetRef]) if (ref !== undefined) await this.liveRef(page, requireRef(ref), "dragged");
        this.cursor.delete(tabId);
        return { tabId, ...(await this.drawn(page, targetId, () => drag(page, input))) };
      case "select_text":
        return { tabId, ...(await selectText(await this.liveRef(page, requireRef(input.ref), "selected"), input)) };
      case "edit_text": {
        const ref = requireRef(input.ref);
        const target = await this.liveRef(page, ref, "edited");
        const text = String(input.text);
        let info: InputKind;
        try {
          info = await inputKind(target, REF_ACTION_TIMEOUT_MS);
        } catch (error) {
          throw await this.pointerFailure(page, error, target, ref, "edited", "edit_text");
        }
        if (input.mode === "replace") {
          if (info.kind !== "text" && info.kind !== "contenteditable") throw notAFormField(ref, info, "edit_text replace");
          if (await this.coveredStandIn(target)) throw notAFormField(ref, info, "edit_text replace", true);
          const replacing = Date.now();
          try {
            await target.fill(text, { timeout: REF_ACTION_TIMEOUT_MS });
          } catch (error) {
            if (!(playwrightTimeout(error) && (await this.changedPastDialogs(page, replacing, target, text))))
              throw await this.pointerFailure(page, error, target, ref, "edited", "edit_text");
          }
          return { tabId, mode: input.mode, characters: text.length, dispatched: true };
        }
        // An EditContext (Monaco's input) takes typing although Playwright
        // does not count it as editable.
        const editable =
          info.kind === "editcontext"
            ? (await target.getAttribute("aria-readonly", { timeout: REF_ACTION_TIMEOUT_MS })) !== "true"
            : await target.isEditable({ timeout: REF_ACTION_TIMEOUT_MS }).catch((error) => {
                if (error instanceof BrowserActionTimeout) throw error;
                return false;
              });
        if (!editable)
          return {
            tabId,
            dispatched: false,
            code: "target_not_editable",
            recovery: `Ref ${ref} does not take text. Use the textbox that does, as browser_read_page shows it, or click this element and type with browser_keyboard_type if the page takes typing there.`,
          };
        await target.focus({ timeout: REF_ACTION_TIMEOUT_MS });
        const focused = await withTimeout(page.evaluate(focusedElementInPage, NAME_CHARS), 1_000).catch(() => undefined);
        if (input.mode === "type") await page.keyboard.type(text, { delay: 20 });
        else await page.keyboard.insertText(text);
        return { tabId, mode: input.mode, characters: text.length, dispatched: true, ...(focused?.editor ? { note: EDITOR_TYPING_RULES } : {}) };
      }
      case "history": {
        const before = page.url();
        const started = Date.now(),
          document = this.events.get(page)?.document ?? 0;
        let response: Awaited<ReturnType<Page["reload"]>> = null,
          held: HeldNavigation | undefined,
          failed: string | undefined;
        try {
          response = await (input.direction === "back" || input.direction === "forward"
            ? this.traverseHistory(page, input.direction)
            : page.reload({ timeout: NAVIGATION_TIMEOUT_MS, waitUntil: "domcontentloaded" }));
        } catch (error) {
          failed = await this.unopenedPage(page, error);
          if (!failed) {
            if (!playwrightTimeout(error)) throw error;
            // The page is loaded again, so a slow server holds it as it holds navigate.
            const wait = this.events.get(page)?.navigationState().wait;
            held = wait ? { pendingNavigation: wait } : await this.navigationAfterDialogs(page, started, document);
            if (!held) throw error;
          }
        }
        return {
          tab: await this.tabInfo(page),
          navigation: {
            direction: input.direction,
            before: pageAddress(before),
            url: pageAddress(page.url()),
            urlChanged: before !== page.url(),
            responseStatus: response?.status() ?? null,
          },
          outcomeVerified: false,
          ...this.navigationOutcome({ pendingNavigation: held?.pendingNavigation, failed }),
        };
      }
      case "clipboard":
        return { tabId, ...(await clipboard(page, input)), scope: "system" };
      case "export_page": {
        const events = this.events.get(page)!;
        if (input.format === "assets" && !input.assetIds) return { tabId, assets: events.listAssets(), observedOnly: true };
        // A PDF tab's document is Chrome's PDF viewer: a print of it
        // prints the viewer, and its text and HTML are the viewer's.
        if (input.format !== "assets" && (tabPdfViewer(page) || (await isPdfTab(page)))) return await this.exportPdf(page, tabId, String(input.format));
        const files: { filename: string; bytes: Buffer; mimeType: string }[] = [];
        if (input.format === "assets") {
          for (const id of input.assetIds as string[]) files.push({ filename: `asset-${id}`, ...(await events.assetBytes(id)) });
        } else {
          try {
            files.push(await exportDocument(page, String(input.format)));
          } catch {
            return {
              tabId,
              exported: false,
              supported: false,
              format: input.format,
              code: "document_export_unavailable",
              recovery:
                "This document could not be exported within the size limit in this format. Try text/HTML or the site's own export UI. PDF requires Chrome printToPDF support.",
            };
          }
        }
        if (files.reduce((n, f) => n + f.bytes.length, 0) > 20 * 1024 * 1024) return { tabId, exported: false, code: "export_too_large" };
        const exports = files.map((file) => ({ ...this.saveGeneratedDownload(file.bytes, file.filename, file.mimeType), filename: file.filename }));
        return { tabId, exported: true, format: input.format, exports };
      }
      case "webmcp_list":
        return { tabId, ...(await this.webmcp.get(page)!.list()) };
      case "webmcp_call":
        return { tabId, ...(await this.webmcp.get(page)!.invoke(input)) };
      case "batch":
        throw new Error("Batches must enter through execute.");
      case "navigate": {
        const outcome = await this.gotoSettled(page, String(input.url));
        return { tab: await this.tabInfo(page), ...this.navigationOutcome(outcome) };
      }
      case "set_viewport": {
        const viewport = parseViewportInput(input);
        const result = await this.setViewport(page, tabId, viewport);
        this.tabState.update(targetId, { viewport: viewport ?? undefined });
        return result;
      }
      case "emulate_media": {
        // A call replaces the tab's emulation; reset ends it.
        const media = parseMediaEmulationInput(input);
        await this.emulateMedia(page, media);
        this.tabState.update(targetId, { media: media ?? undefined });
        const pageSees = await withTimeout(this.mediaSeen(page), VIEWPORT_RESTORE_WAIT_MS).catch(() => undefined);
        return { tabId, emulated: media ?? {}, ...(media === null ? { reset: true } : {}), ...(pageSees ? { pageSees } : {}) };
      }
      case "read_page": {
        const request = parseSnapshotInput(input);
        const capture = () =>
          passwordSafeAriaSnapshot(page, {
            mode: "ai",
            boxes: true,
            timeout: READ_PAGE_TIMEOUT_MS,
            scope: snapshotSelector(page, request.scope),
            query: snapshotSelector(page, request.query),
            frames: request.frames,
            scopeName: request.scope?.role ? undefined : request.scope?.name,
            scopeExact: request.scope?.exact ?? true,
            queryName: request.query?.role ? undefined : request.query?.name,
            exact: request.query?.exact ?? true,
          });
        let snapshot: Awaited<ReturnType<typeof passwordSafeAriaSnapshot>>;
        try {
          try {
            snapshot = await capture();
          } catch (error) {
            if (!isDestroyedContext(error instanceof Error ? error.message : String(error))) throw error;
            // Snapshots are read-only, so one retry after navigation is safe.
            await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
            snapshot = await capture();
          }
          // A PDF's viewer loads after its document's navigation has
          // finished: until then the PDF's outline has no line, and then the
          // viewer shows a progress bar and few of its controls. A read that
          // fails meanwhile, for example because the page navigated, keeps
          // the outline read before it.
          for (const deadline = Date.now() + PDF_VIEWER_WAIT_MS; snapshot.pdfViewersLoading && Date.now() < deadline; ) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            assertBrowserActionLive();
            try {
              snapshot = await capture();
            } catch (error) {
              if (error instanceof BrowserActionTimeout) throw error;
              break;
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/Timeout/i.test(message)) {
            throw new Error(
              `read_page timed out after ${READ_PAGE_TIMEOUT_MS}ms building the outline. Retry after the page settles. Depth only limits rendered output.`,
            );
          }
          // Selector errors can contain unmasked DOM previews. Return safe
          // recovery guidance without treating this read as a lost effect.
          return {
            tabId,
            url: pageAddress(page.url()),
            text: "",
            complete: false,
            truncated: false,
            code: "snapshot_capture_failed",
            error: /unavailable|synchronous/i.test(message)
              ? `Password-safe snapshot APIs are unavailable. Update ${BROWSER_COMMAND} before retrying.`
              : "Cannot capture this target. Check scope/query selectors and ensure each frames selector identifies exactly one loaded iframe; refresh the page observation if it changed.",
          };
        }
        const rendered = renderSnapshot(snapshot, request);
        // Chrome's PDF viewer shows its controls, not the document's text.
        const pdfNote = snapshot.pdfViewersLoading
          ? PDF_LOADING_NOTE
          : snapshot.pdfViewers
            ? tabPdfViewer(page)
              ? PDF_TAB_NOTE
              : EMBEDDED_PDF_NOTE
            : undefined;
        const outlineNote = "note" in rendered ? rendered.note : undefined;
        const result = {
          tabId,
          url: pageAddress(page.url()),
          title: pageTitle(await page.title().catch(() => "")),
          ...rendered,
          ...(pdfNote ? { note: outlineNote ? `${outlineNote} ${pdfNote}` : pdfNote } : {}),
        };
        this.observations.set(tabId, { text: result.text.slice(0, 30000), url: result.url });
        if (this.observations.size > 64) this.observations.delete(this.observations.keys().next().value!);
        return result;
      }
      case "screenshot": {
        const state = await page.evaluate(() => ({ url: location.href, scrollX, scrollY, width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
        const record = (width: number, height: number, originX: number, originY: number) => {
          const transform = { id: crypto.randomUUID(), state, width, height, originX, originY };
          this.screenshots.set(tabId, transform);
          return { screenshotId: transform.id, screenshotTransform: { ...transform, state: { ...state, url: pageAddress(state.url) } }, coordinateSpace: "original screenshot pixels are CSS pixels; origin is document CSS; actions without screenshotId use viewport CSS" };
        };
        if (input.crop) {
          const crop = input.crop as { x: number; y: number; width: number; height: number };
          if (crop.x + crop.width > state.width || crop.y + crop.height > state.height)
            throw new BrowserDispatchRefusal(
              "invalid_browser_input",
              `The crop must fit the current viewport (${state.width}x${state.height} CSS pixels). Nothing was captured.`,
            );
          const bytes = await this.drawn(page, targetId, () => page.screenshot({ type: "png", scale: "css", clip: crop }));
          return { ...this.saveGeneratedDownload(bytes, "screenshot.png", "image/png"), width: crop.width, height: crop.height, ...record(bytes.readUInt32BE(16), bytes.readUInt32BE(20), crop.x + state.scrollX, crop.y + state.scrollY) };
        }
        if (input.fullPage === true) {
          const metrics = await page.evaluate(() => ({
            // Match Playwright's full-page bounds, which exclude scrollbar gutters.
            docWidth: Math.max(
              document.documentElement.scrollWidth,
              document.documentElement.offsetWidth,
              document.documentElement.clientWidth,
              document.body?.scrollWidth ?? 0,
              document.body?.offsetWidth ?? 0,
              document.body?.clientWidth ?? 0,
            ),
            docHeight: Math.max(
              document.documentElement.scrollHeight,
              document.documentElement.offsetHeight,
              document.documentElement.clientHeight,
              document.body?.scrollHeight ?? 0,
              document.body?.offsetHeight ?? 0,
              document.body?.clientHeight ?? 0,
            ),
          }));
          const width = Math.min(metrics.docWidth, MAX_FULL_PAGE_WIDTH);
          const height = Math.min(metrics.docHeight, MAX_FULL_PAGE_HEIGHT);
          const truncated = metrics.docHeight > MAX_FULL_PAGE_HEIGHT || metrics.docWidth > MAX_FULL_PAGE_WIDTH;
          const bytes = await this.drawn(page, targetId, () =>
            truncated
              ? page.screenshot({ type: "png", scale: "css", timeout: 15_000, fullPage: true, clip: { x: 0, y: 0, width, height } })
              : page.screenshot({ type: "png", scale: "css", timeout: 15_000, fullPage: true }),
          );
          return { ...this.saveGeneratedDownload(bytes, "screenshot.png", "image/png"), width, height, fullPage: true, pageHeight: metrics.docHeight, truncated, ...record(bytes.readUInt32BE(16), bytes.readUInt32BE(20), 0, 0) };
        }
        const bytes = await this.drawn(page, targetId, () => page.screenshot({ type: "png", scale: "css" }));
        const viewport = page.viewportSize();
        const cursor = this.cursor.get(tabId);
        return {
          ...this.saveGeneratedDownload(bytes, "screenshot.png", "image/png"),
          width: viewport?.width ?? Number(await page.evaluate(() => window.innerWidth)),
          height: viewport?.height ?? Number(await page.evaluate(() => window.innerHeight)),
          ...record(bytes.readUInt32BE(16), bytes.readUInt32BE(20), state.scrollX, state.scrollY),
          cursorX: cursor?.x,
          cursorY: cursor?.y,
          cursorKnown: cursor !== undefined,
        };
      }
      case "move_mouse": {
        const x = Number(input.x);
        const y = Number(input.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("move_mouse requires numeric x and y coordinates.");
        this.cursor.delete(tabId);
        await page.mouse.move(x, y);
        this.cursor.set(tabId, { x, y });
        return { tabId, x, y };
      }
      case "mouse_click": {
        const button = input.button === "middle" || input.button === "right" ? input.button : "left";
        const clickCount = input.clickCount === 2 ? 2 : 1;
        const click = async (): Promise<Record<string, unknown>> => {
          if (input.ref !== undefined) {
            if (input.x !== undefined || input.y !== undefined) throw new Error("mouse_click accepts ref or x/y, not both.");
            const ref = requireRef(input.ref);
            return { tabId, ref, button, clickCount, ...(await this.pointAtRef(page, tabId, ref, "click", input)) };
          }
          if (input.x !== undefined || input.y !== undefined) {
            const x = Number(input.x);
            const y = Number(input.y);
            if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("mouse_click by coordinates requires numeric x and y.");
            this.cursor.delete(tabId);
            await page.mouse.move(x, y);
            this.cursor.set(tabId, { x, y });
            await page.mouse.click(x, y, { button, clickCount });
            return { tabId, x, y, button, clickCount };
          }
          const cursor = this.cursor.get(tabId);
          if (!cursor)
            throw new BrowserDispatchRefusal(
              "browser_pointer_unknown",
              "This tab has no known pointer position to click at. Nothing was clicked. Pass a ref, or x/y: a [box] center from browser_read_page, or a point in a screenshot with its screenshotId.",
            );
          await page.mouse.click(cursor.x, cursor.y, { button, clickCount });
          return { tabId, ...cursor, button };
        };
        // A right-click opens the page's own menu, never Chrome's.
        return button === "right" ? await withoutChromeContextMenu(page, click) : await click();
      }
      case "scroll": {
        if (input.ref !== undefined) {
          if (["direction", "amount", "x", "y"].some((key) => input[key] !== undefined))
            throw new Error("scroll accepts ref or wheel/pointer parameters, not both.");
          const ref = requireRef(input.ref);
          const locator = await this.liveRef(page, ref, "scrolled into view");
          try {
            await locator.scrollIntoViewIfNeeded({ timeout: REF_ACTION_TIMEOUT_MS });
          } catch (error) {
            throw await this.pointerFailure(page, error, locator, ref, "scrolled into view", "scroll");
          }
          // Scrolling moves content beneath the stationary synthetic mouse.
          // Keep its actual viewport coordinates; there was no mouse movement.
          return { tabId, ref };
        }
        const direction = input.direction;
        if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
          throw new Error('scroll requires ref, or direction "up", "down", "left", or "right".');
        }
        const amount = clampInt(input.amount, 1, 20_000, 600);
        let pointer: { x: number; y: number };
        if (input.x !== undefined || input.y !== undefined) {
          const x = Number(input.x);
          const y = Number(input.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("scroll requires numeric x and y when provided.");
          pointer = { x, y };
        } else {
          pointer =
            this.cursor.get(tabId) ??
            (await page.evaluate(() => ({ x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) })));
        }
        this.cursor.delete(tabId);
        await page.mouse.move(pointer.x, pointer.y);
        this.cursor.set(tabId, pointer);
        const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
        const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
        await page.mouse.wheel(deltaX, deltaY);
        return { tabId, direction, amount, ...pointer };
      }
      case "wait_for": {
        const waited = await waitForBrowserCondition(page, parseWaitInput(input));
        // A navigation still waiting for its response kept the page from answering.
        const wait = waited.matched ? undefined : this.events.get(page)?.navigationState().wait;
        return {
          tabId,
          ...waited,
          ...(wait
            ? {
                pendingNavigation: pendingNavigation(wait),
                note: `The tab is navigating to ${wait.url}, which has waited ${duration(Date.now() - wait.since)} for the server's response; its page answers nothing until the navigation finishes. ${NAVIGATION_WAITS} ${WAIT_FOR_NAVIGATION}`,
              }
            : {}),
        };
      }
      case "fill_secret":
        return await fillSecret(page, input as { ref: string; envName: string; expectedOrigin: string }, tabId, execution.revealSecret);
      case "upload_begin": {
        const target = parseUploadTarget(input);
        const targetKey = JSON.stringify(target);
        if (this.uploads.resume(input.uploadId as string, tabId, input.files, execution.sessionId, targetKey))
          return { tabId, uploadId: input.uploadId, ...this.uploads.status(input.uploadId, tabId, execution.sessionId) };
        const resolved = await this.resolveUploadTarget(page, target);
        try {
          const count = Array.isArray(input.files) ? input.files.length : 0;
          const problem = await this.uploadTargetProblem(page, resolved, count);
          if (problem) throw uploadTargetRefusal("begin", problem, !!resolved.chooser, count);
          assertBrowserActionLive();
          this.uploads.begin(input.uploadId as string, tabId, input.files, resolved, execution.sessionId, targetKey);
          return { tabId, uploadId: input.uploadId, ...this.uploads.status(input.uploadId, tabId, execution.sessionId) };
        } catch (error) {
          await resolved.element.dispose().catch(() => undefined);
          throw error;
        }
      }
      case "upload_attach": {
        const upload = await this.uploads.ready(input.uploadId, tabId, input.hashes, execution.sessionId);
        assertBrowserActionLive();
        this.uploads.assertLiveTarget(input.uploadId, tabId, upload.target, execution.sessionId);
        // Retain the original DOM node so a navigation/re-render cannot retarget this upload.
        const problem = await this.uploadTargetProblem(page, upload.target, upload.files.length);
        if (problem) {
          // Nothing reached the page, and this target can never take the files.
          this.uploads.abort(input.uploadId as string, tabId, execution.sessionId);
          throw uploadTargetRefusal("attach", problem, !!upload.target.chooser, upload.files.length);
        }
        this.uploads.assertLiveTarget(input.uploadId, tabId, upload.target, execution.sessionId);
        const attaching = Date.now();
        try {
          await upload.target.element.setInputFiles(upload.paths, { timeout: REF_ACTION_TIMEOUT_MS });
        } catch (error) {
          // A JavaScript dialog that the input's change handler opened held it
          // past its timeout: once the dialog is answered, the input
          // shows whether it holds the files.
          const events = this.events.get(page);
          const held =
            playwrightTimeout(error) && events?.dialogOpenedSince(attaching)
              ? await events.afterDialogs(() =>
                  upload.target.element.evaluate((element) => [...((element as HTMLInputElement).files ?? [])].map((file) => file.name)),
                )
              : undefined;
          if (held?.join("/") !== upload.files.map((file) => file.filename).join("/")) throw error;
        }
        assertBrowserActionLive();
        this.uploads.attached(input.uploadId as string, tabId, execution.sessionId);
        return { tabId, files: upload.files };
      }
      case "form_input": {
        const ref = requireRef(input.ref);
        const provided = (["value", "values", "checked"] as const).filter((key) => input[key] !== undefined);
        if (provided.length !== 1)
          throw new BrowserDispatchRefusal("invalid_browser_input", "form_input requires exactly one of value, values, or checked. Nothing was changed.");
        const locator = await this.liveRef(page, ref, "changed");
        let info: InputKind;
        try {
          info = await inputKind(locator, REF_ACTION_TIMEOUT_MS);
        } catch (error) {
          throw await this.pointerFailure(page, error, locator, ref, "changed", "form_input");
        }
        const kind = info.kind === "select" && info.multiple ? "multiselect" : info.kind;
        // Each check below runs before anything reaches the page.
        const expectField = (field: "value" | "values" | "checked") => {
          if (provided[0] !== field)
            throw new BrowserDispatchRefusal("invalid_browser_input", `Ref ${ref} is a ${kind} (${info.tag}); pass ${field}, not ${provided[0]}. Nothing was changed.`, { ref, kind });
        };
        const matchOption = (options: { value: string; label: string }[], entry: string): string => {
          const match = options.find((option) => option.value === entry) ?? options.find((option) => option.label === entry.trim());
          if (!match) {
            const available = options
              .slice(0, 20)
              .map((option) => `${JSON.stringify(option.label)} (value ${JSON.stringify(option.value)})`)
              .join(", ");
            throw new BrowserDispatchRefusal("browser_option_not_found", `No option of ref ${ref} matches ${JSON.stringify(entry)}. Nothing was changed. Available: ${available}`, { ref });
          }
          return match.value;
        };
        // What the field holds once the change took, and when it was sent.
        let set: { value: string | string[]; at: number } | undefined;
        try {
          switch (info.kind) {
            case "select": {
              if (!info.multiple) {
                expectField("value");
                const value = matchOption(info.options, input.value as string);
                set = { value: [value], at: Date.now() };
                await locator.selectOption(value, { timeout: REF_ACTION_TIMEOUT_MS });
                break;
              }
              expectField("values");
              const entries = input.values;
              if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string"))
                throw new BrowserDispatchRefusal("invalid_browser_input", "form_input values must be an array of strings. Nothing was changed.");
              const options = info.options;
              const values = entries.map((entry) => matchOption(options, entry as string));
              set = { value: values, at: Date.now() };
              await locator.selectOption(values, { timeout: REF_ACTION_TIMEOUT_MS });
              break;
            }
            case "checkable":
              expectField("checked");
              await this.setCheckedAtRef(page, tabId, locator, ref, input.checked === true);
              break;
            case "text":
            case "contenteditable":
              expectField("value");
              if (await this.coveredStandIn(locator)) throw notAFormField(ref, info, "form_input", true);
              set = { value: input.value as string, at: Date.now() };
              await locator.fill(input.value as string, { timeout: REF_ACTION_TIMEOUT_MS });
              break;
            default:
              throw notAFormField(ref, info, "form_input");
          }
        } catch (error) {
          if (error instanceof BrowserDispatchRefusal || error instanceof BrowserFailure || error instanceof BrowserActionTimeout) throw error;
          // A JavaScript dialog that the change opened held it past its
          // timeout: once the dialog is answered, the field shows
          // whether it took.
          if (!(set && playwrightTimeout(error) && (await this.changedPastDialogs(page, set.at, locator, set.value))))
            throw await this.pointerFailure(page, error, locator, ref, "changed", "form_input");
        }
        return { tabId, ref, kind };
      }
      case "keyboard": {
        const keys = Array.isArray(input.keys) ? input.keys : [];
        const modifiers = Array.isArray(input.modifiers)
          ? input.modifiers.filter((value): value is string => typeof value === "string")
          : [];
        const press = async (): Promise<Record<string, unknown>> => {
          for (const modifier of modifiers) await page.keyboard.down(modifier);
          try {
            for (const key of keys) {
              if (typeof key !== "string") throw new Error("keyboard keys must all be strings.");
              await page.keyboard.press(key);
            }
          } finally {
            for (const modifier of modifiers.toReversed()) await page.keyboard.up(modifier);
          }
          return { tabId, keys, modifiers };
        };
        // The ContextMenu key and Shift+F10 open the page's own menu, never Chrome's.
        return opensContextMenu(keys, modifiers) ? await withoutChromeContextMenu(page, press) : await press();
      }
      case "keyboard_type": {
        if (typeof input.text !== "string") throw new Error("keyboard_type requires text.");
        if (input.mode === "keys") {
          if (input.text.length > MAX_TYPED_KEYS_CHARS) {
            throw new BrowserDispatchRefusal(
              "invalid_browser_input",
              `keyboard_type mode "keys" is limited to ${MAX_TYPED_KEYS_CHARS} characters per call; split the text or use the default insert mode. Nothing was typed.`,
            );
          }
          const delay = clampInt(input.delayMs, 0, 100, 20);
          if (input.text.length * delay > MAX_TYPED_KEYS_TOTAL_MS) {
            throw new BrowserDispatchRefusal(
              "invalid_browser_input",
              `text.length x delayMs must stay at or below ${MAX_TYPED_KEYS_TOTAL_MS}ms; lower delayMs or split the text. Nothing was typed.`,
            );
          }
        }
        // Where the text goes, as a person sees the caret. Optional:
        // it never holds the typing.
        const focused = await withTimeout(page.evaluate(focusedElementInPage, NAME_CHARS), 1_000).catch(() => undefined);
        if (input.mode === "keys") await page.keyboard.type(input.text, { delay: clampInt(input.delayMs, 0, 100, 20) });
        else await page.keyboard.insertText(input.text);
        const note = typingNote(focused);
        return {
          tabId,
          characters: input.text.length,
          ...(input.mode === "keys" ? { mode: "keys" } : {}),
          ...(focused === undefined ? {} : { focused: focused && { tag: focused.tag, role: focused.role, name: focused.name } }),
          ...(note ? { note } : {}),
        };
      }
      case "run_js": {
        if (typeof input.code !== "string") throw new Error("run_js requires code.");
        // The words of what a script threw are for the agent alone: they can hold page data, so nothing reports or logs them.
        const failed = (error: string, code = "browser_script_failed") => ({
          status: "Error",
          code,
          error,
          tabId,
          untrusted: true,
          outcomeVerified: false,
          retrySafe: false,
          recovery: "What the script did before it failed stands. Check the page before you run it again.",
        });
        let evaluated: { result?: unknown; artifacts: { filename: string; content: string }[]; failure?: string };
        try {
          evaluated = (await page.evaluate(
            async ({ code, maxBytes, maxCount, maxErrorChars }) => {
              const artifacts: { filename: string; content: string }[] = [];
              let totalBytes = 0;
              // Passed into the wrapper below as an argument rather than assigned to window, so
              // page scripts can neither detect nor call it.
              const ottiCreateArtifact = (filename: unknown, content: unknown): string => {
                if (typeof filename !== "string" || !filename.trim()) {
                  throw new TypeError("ottiCreateArtifact(filename, content): filename must be a non-empty string.");
                }
                if (typeof content !== "string") {
                  throw new TypeError(
                    `ottiCreateArtifact(${JSON.stringify(filename)}, content): content must be a string. Use JSON.stringify(value) for objects.`,
                  );
                }
                if (artifacts.length >= maxCount) {
                  throw new RangeError(`ottiCreateArtifact: at most ${maxCount} artifacts can be created in one browser_run_js call.`);
                }
                totalBytes += new TextEncoder().encode(content).length;
                if (totalBytes > maxBytes) {
                  throw new RangeError(
                    `ottiCreateArtifact: artifact content exceeded the ${maxBytes} byte budget for one browser_run_js call.`,
                  );
                }
                artifacts.push({ filename, content });
                return filename;
              };
              try {
                const invoke = new Function("ottiCreateArtifact", `"use strict"; return (async () => {\n${code}\n})()`);
                return { result: await invoke(ottiCreateArtifact), artifacts };
              } catch (error) {
                // Whatever was captured before the throw is kept.
                let text: string, line: number | undefined;
                try {
                  const thrown = error as { name?: unknown; message?: unknown; stack?: unknown };
                  text = typeof thrown?.message === "string" ? `${typeof thrown.name === "string" ? thrown.name : "Error"}: ${thrown.message}` : (JSON.stringify(error) ?? String(error));
                  // Three lines of the wrapper stand before the script's first. A script that cannot be read has no line of its own in the stack.
                  const at = thrown?.name === "SyntaxError" ? null : /\(eval at [^\n]*, <anonymous>:(\d+):\d+\)/.exec(typeof thrown?.stack === "string" ? thrown.stack : "");
                  if (at && Number(at[1]) > 3 && Number(at[1]) - 3 <= code.split("\n").length) line = Number(at[1]) - 3;
                } catch {
                  text = "something that cannot be shown";
                }
                return { artifacts, failure: `${text.slice(0, maxErrorChars)}${text.length > maxErrorChars ? "…" : ""}${line ? ` (line ${line} of the script)` : ""}` };
              }
            },
            { code: input.code, maxBytes: MAX_RUN_JS_ARTIFACT_BYTES, maxCount: MAX_RUN_JS_ARTIFACT_COUNT, maxErrorChars: MAX_RUN_JS_ERROR_CHARS },
          )) as { result?: unknown; artifacts: { filename: string; content: string }[]; failure?: string };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isDestroyedContext(message)) {
            return failed(
              "The page navigated or reloaded while the script was running, destroying its JavaScript context. " +
                "The script was NOT retried because it may have side effects — if part of it ran (clicks, submits), " +
                "verify the page state with browser_read_page before repeating anything. Wait out navigations with " +
                "browser_wait_for, or restructure the script so navigation-triggering actions come last.",
              "browser_navigation_interrupted",
            );
          }
          throw new Error(stripCallLog(message));
        }
        if (evaluated.failure !== undefined && !evaluated.artifacts.length) return failed(`The script threw ${evaluated.failure}`);
        let serialized: string | undefined;
        try {
          serialized = JSON.stringify(evaluated.result);
        } catch {
          return failed("The script ran, but its result cannot be turned into JSON, for example because it refers to itself or holds a BigInt. Return plain values.");
        }
        if (serialized && Buffer.byteLength(serialized) > MAX_RUN_JS_RESULT_BYTES)
          return failed("The script ran, but its result exceeded the 1 MiB limit. Return less, or save text with ottiCreateArtifact(filename, content).");
        return {
          tabId,
          result: evaluated.result,
          artifacts: evaluated.artifacts.map(({ filename, content }) => this.saveGeneratedDownload(Buffer.from(content), filename, "text/plain")),
          failure: evaluated.failure,
          execution: "javascript_escape_hatch",
          intent: input.intent,
          reason: input.reason,
          untrusted: true,
          outcomeVerified: false,
        };
      }
      default:
        throw new Error(`Unsupported browser operation: ${action satisfies never}`);
    }
  }
}
