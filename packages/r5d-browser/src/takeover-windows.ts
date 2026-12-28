/**
 * The windows that a taken-over tab opens: a sign-in's pop-up, a link in a new
 * tab, and what those open in turn.
 *
 * Chrome's browser process names the tab that opened each new one, also when a
 * frame of its page did, or a link that keeps the two pages apart
 * (`noopener`). A tab that an agent opens, or that the user opens in Chrome
 * itself, has no opener, and neither has a link opened in the background
 * (Command-click): none of them ever belongs here. Chrome forgets an opener
 * once it closed, so what it said first is kept.
 */
import type { TakeoverWindows } from "@ricsam/r5d-api/browser-takeover-protocol";
import { TAKEOVER_MAX_WINDOWS } from "@ricsam/r5d-api/browser-takeover-protocol";
import type { BrowserRuntime, OpenTarget } from "./browser-runtime";

/** A window without a page this long after it opened is told to the viewer: its server takes its time. */
const OPENING_MS = 500;
/** A window that has an address is looked up this often until automation has its page, which takes some milliseconds
 * more; one whose page doesn't answer, less often. */
const LOOKUP_MS = 40;
const SLOW_LOOKUP_MS = 1_000;
/** A window that went nowhere for this long stood still: a page that comes up goes on from address to address. */
const STILL_MS = 2_000;

type Opened = {
  title: string;
  url: string;
  seenAt: number;
  /** When it last went to an address. */
  wentAt: number;
  /** It opened while the tab was taken over. */
  isNew: boolean;
  /** Known once automation has its page: from then on it can be shown. */
  tabId?: string;
};

export class OpenedWindows {
  /** Who opened each tab, by their targets. */
  private readonly openers = new Map<string, string>();
  /** Every tab of this Chrome, by its target: which of them belong here is asked when it matters. */
  private readonly open = new Map<string, Opened>();
  private stopWatching?: () => void;
  /** Hears of tabs that opened from now on. */
  private watching = false;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly runtime: BrowserRuntime,
    /** The taken-over tab, and its target. */
    private readonly tabId: string,
    private readonly root: string,
    private readonly listener: {
      /** A new window can be shown. */
      opened(tabId: string): void;
      /** A window that stood still goes somewhere: what a page does to open one it had opened before, by its name. */
      went(tabId: string): void;
      /** Another window can be shown, closed, or is on its way. */
      changed(): void;
    },
  ) {}

  async start(): Promise<void> {
    const stop = await this.runtime.watchTabs({ seen: (target) => this.seen(target), gone: (targetId) => this.gone(targetId) });
    if (this.stopped) return stop();
    this.stopWatching = stop;
    this.lookUp();
    this.watching = true;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.stopWatching?.();
  }

  /** The tab, while it is open, and its windows that can be shown, in the order they were opened. Of more than the
   * viewer is told, `shown` and the newest. */
  list(shown: string): TakeoverWindows["open"] {
    const own = this.open.get(this.root);
    const all = [
      ...(own ? [{ ...own, tabId: this.tabId }] : []),
      ...this.members().flatMap(([, { tabId, ...window }]) => (tabId ? [{ ...window, tabId }] : [])),
    ];
    const newest = new Set(all.slice(-(TAKEOVER_MAX_WINDOWS - 2)).map(({ tabId }) => tabId));
    return all
      .filter(({ tabId }, index) => all.length <= TAKEOVER_MAX_WINDOWS || index === 0 || tabId === shown || newest.has(tabId))
      .map(({ tabId, title, url }) => ({ tabId, title: title.slice(0, 300), url: url.slice(0, 2_000) }));
  }
  has(tabId: string): boolean {
    return this.members().some(([, window]) => window.tabId === tabId) || (tabId === this.tabId && this.open.has(this.root));
  }
  /** Whether a window is on its way: it opened, and has no page that could be shown. */
  get coming(): boolean {
    return this.onTheirWay().length > 0;
  }
  /** Whether one has been on its way for a while. */
  get opening(): boolean {
    return this.onTheirWay().some(({ seenAt }) => Date.now() - seenAt >= OPENING_MS);
  }
  private onTheirWay(): Opened[] {
    return this.members().flatMap(([, window]) => (window.isNew && !window.tabId ? [window] : []));
  }
  /** Counts an open tab as one of the windows: the viewer showed it before, and its opener closed meanwhile. */
  adopt(tabId: string): boolean {
    const target = this.runtime.targetOfTab(tabId);
    if (!target || !this.open.has(target)) return false;
    if (target !== this.root && !this.belongs(target)) this.openers.set(target, this.root);
    this.lookUp();
    return this.has(tabId);
  }

  private members(): [string, Opened][] {
    return [...this.open].filter(([targetId]) => this.belongs(targetId));
  }
  private belongs(targetId: string): boolean {
    const passed = new Set<string>();
    for (let opener = this.openers.get(targetId); opener && !passed.has(opener); opener = this.openers.get(opener)) {
      if (opener === this.root) return true;
      passed.add(opener);
    }
    return false;
  }

  private seen({ targetId, title, url, openerId }: OpenTarget): void {
    if (this.stopped) return;
    if (openerId && !this.openers.has(targetId)) this.openers.set(targetId, openerId);
    const known = this.open.get(targetId), now = Date.now();
    const stood = known && now - known.wentAt >= STILL_MS;
    if (known) Object.assign(known, { title, url, wentAt: now });
    else this.open.set(targetId, { title, url, seenAt: now, wentAt: now, isNew: this.watching });
    if (!this.watching || !this.belongs(targetId)) return;
    if (!known?.tabId) this.lookUp();
    else if (stood) this.listener.went(known.tabId);
  }
  private gone(targetId: string): void {
    if (this.stopped) return;
    const counted = targetId === this.root || this.belongs(targetId);
    if (this.open.delete(targetId) && counted) this.listener.changed();
  }

  /** Finds the pages of the windows that have none yet. A window has a page once it has an address: until its server
   * answered it has neither, and a download's never does. */
  private lookUp(): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const found: string[] = [];
    let again = Number.POSITIVE_INFINITY, told = false;
    for (const [targetId, window] of this.members()) {
      if (window.tabId) continue;
      window.tabId = window.url ? this.runtime.tabOfTarget(targetId) : undefined;
      if (window.tabId) {
        told = true;
        if (window.isNew) found.push(window.tabId);
        continue;
      }
      const since = Date.now() - window.seenAt;
      if (since >= OPENING_MS) told = true;
      again = Math.min(again, window.url ? (since < 5_000 ? LOOKUP_MS : SLOW_LOOKUP_MS) : since < OPENING_MS ? OPENING_MS - since : Number.POSITIVE_INFINITY);
    }
    if (Number.isFinite(again)) {
      this.timer = setTimeout(() => this.lookUp(), again);
      (this.timer as { unref?(): void }).unref?.();
    }
    for (const tabId of found) this.listener.opened(tabId);
    if (told && !this.stopped) this.listener.changed();
  }
}
