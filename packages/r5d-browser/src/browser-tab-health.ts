import type { CDPSession, Page } from "playwright-core";
import { BrowserActionTimeout, outsideBrowserActions } from "./browser-action-deadline";

/** A tab whose renderer leaves a liveness probe unanswered this long is unresponsive. */
export const UNRESPONSIVE_AFTER_MS = 8_000;
/** A probe answered more recently than this still vouches for the renderer. */
const PROBE_INTERVAL_MS = 2_000;
/** Actions that finish sooner never probe while they run. */
const WATCH_AFTER_MS = 1_000;
const WATCH_TICK_MS = 250;

/** A main-frame navigation waiting for its response. From the start of
 * a navigation of a tab's main frame until it commits, fails or turns into a
 * download, Chrome holds everything sent to the page, a probe included, and
 * it decides only once it has the response: the headers and about 1 KB of the
 * body, or all of it. A slow server, such as one that generates a report
 * before sending it, keeps a page that is fine from answering anything. `url`
 * is redacted like the navigation and download events'. */
export type NavigationWait = { url: string; since: number };
/** A tab's main-frame navigation that waits for its response, if any, and
 * when the last one stopped waiting. */
export type NavigationState = { wait?: NavigationWait; settledAt: number };

type Probe = { sentAt: number; answeredAt?: number; answered: Promise<void> };
/** `navigation` is set when the page did not answer because a navigation of
 * its main frame waits for its response, not because the page is stuck. */
export type WatchOutcome<T> = { settled: true; value: T } | { settled: false; navigation?: NavigationWait };
export type TabCheck = { state: "responsive" } | { state: "unresponsive" } | { state: "navigating"; navigation: NavigationWait };
export type WatchOptions = {
  /** Withholds the verdict while a JavaScript dialog legitimately blocks the page. */
  paused?: () => boolean;
  /** How long the work may be held by a navigation waiting for its response
   * before it ends with that navigation; default UNRESPONSIVE_AFTER_MS. Work
   * bounded by its own wait for the navigation passes Infinity. */
  navigationLimitMs?: number;
};

/** Renderer liveness of each tab. A page stuck in a script, or that
 * otherwise blocks its main thread, cannot answer anything that needs its
 * renderer, while the browser process still lists and closes the tab.
 *
 * A probe is `Runtime.evaluate("0")` on the tab's own events session. It has no
 * effect on the page, and any reply, an error included, proves the renderer
 * answers. A tab has at most one outstanding probe, so a frozen tab never
 * accumulates them, and the late reply of a tab that recovers clears its mark.
 * Tabs are probed only before and while an action runs on them: listing tabs
 * never touches a page.
 *
 * Silence while the tab's main frame waits for a navigation's response is not
 * the page's: Chrome holds the probe until the navigation finishes. It
 * counts again from the response on, when Chrome commits the navigation or
 * starts a download and answers the probe at once. */
export class TabResponsiveness {
  private readonly probes = new WeakMap<Page, Probe>();
  constructor(
    private readonly session: (page: Page) => Promise<CDPSession | undefined>,
    private readonly navigation: (page: Page) => NavigationState,
  ) {}

  private probe(page: Page): Probe | undefined {
    const current = this.probes.get(page);
    // An answer vouches for the renderer a while, but not for a navigation
    // that started since: Chrome holds what is sent to the page meanwhile.
    const wait = this.navigation(page).wait;
    const vouches = (answeredAt: number) => Date.now() - answeredAt < PROBE_INTERVAL_MS && !(wait && wait.since >= answeredAt);
    if (current && (current.answeredAt === undefined || vouches(current.answeredAt))) return current;
    const probe = { sentAt: Date.now() } as Probe;
    // A liveness read serves every action: a fenced action must not cut it short.
    probe.answered = outsideBrowserActions(async () => {
      const cdp = await this.session(page);
      if (cdp) await cdp.send("Runtime.evaluate", { expression: "0", returnByValue: true, silent: true });
    }).then(
      () => { probe.answeredAt = Date.now(); },
      (error) => {
        // A replaced connection's fence proves nothing about the renderer.
        if (error instanceof BrowserActionTimeout) {
          if (this.probes.get(page) === probe) this.probes.delete(page);
        } else probe.answeredAt = Date.now();
      },
    );
    this.probes.set(page, probe);
    return probe;
  }

  /** How long this tab's outstanding probe has gone unanswered, counted from
   * `since`, whatever held it. */
  private heldFor(page: Page, since = 0): number {
    const probe = this.probes.get(page);
    return probe && probe.answeredAt === undefined ? Math.max(0, Date.now() - Math.max(probe.sentAt, since)) : 0;
  }

  /** How long the page itself has left its outstanding probe unanswered,
   * counted from `since`: not while, nor before, its main frame waited for a
   * navigation's response. */
  private silentFor(page: Page, since = 0): number {
    const { wait, settledAt } = this.navigation(page);
    return wait ? 0 : Math.min(this.heldFor(page, since), this.heldFor(page, settledAt));
  }

  /** The navigation the tab's main frame waits for, if it has held the
   * outstanding probe, counted from `since`, for at least `limitMs`. */
  private heldByNavigation(page: Page, limitMs: number, since = 0): NavigationWait | undefined {
    const { wait } = this.navigation(page);
    return wait && this.heldFor(page, since) >= limitMs ? wait : undefined;
  }

  /** Known from earlier probes; never probes. */
  unresponsive(page: Page): boolean {
    return this.silentFor(page) >= UNRESPONSIVE_AFTER_MS;
  }

  /** Whether the renderer answers, waiting at most until its probe counts as
   * unanswered: unresponsive when the page itself left it unanswered for
   * UNRESPONSIVE_AFTER_MS, navigating when a navigation of its main frame
   * waiting for its response held it that long. */
  async check(page: Page): Promise<TabCheck> {
    const probe = this.probe(page);
    for (;;) {
      if (!probe || probe.answeredAt !== undefined || this.probes.get(page) !== probe) return { state: "responsive" };
      if (this.silentFor(page) >= UNRESPONSIVE_AFTER_MS) return { state: "unresponsive" };
      const navigation = this.heldByNavigation(page, UNRESPONSIVE_AFTER_MS);
      if (navigation) return { state: "navigating", navigation };
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([probe.answered, new Promise<void>((resolve) => (timer = setTimeout(resolve, WATCH_TICK_MS)))]);
      clearTimeout(timer);
    }
  }

  /** A committed main-frame navigation came from a live renderer. A probe sent
   * to the document it replaced proves nothing about the tab any more. */
  reset(page: Page): void {
    this.probes.delete(page);
  }

  /** The work's outcome, or `settled: false` once a probe sent while it ran has
   * gone unanswered for UNRESPONSIVE_AFTER_MS. A probe that was already
   * outstanding counts from the start of the work. Work that fails while such
   * a probe is outstanding, typically a Playwright timeout of its own, waits
   * for the verdict: a page that stopped answering is reported as that, not as
   * a generic timeout.
   *
   * A navigation of the tab's main frame waiting for its response holds the
   * probe and the work alike without the page being stuck. The work
   * then ends with that navigation once it held the probe for
   * `navigationLimitMs`, or at once if the work failed while it waited. */
  async watch<T>(page: Page, work: Promise<T>, options: WatchOptions = {}): Promise<WatchOutcome<T>> {
    const paused = options.paused ?? (() => false);
    const navigationLimit = options.navigationLimitMs ?? UNRESPONSIVE_AFTER_MS;
    const started = Date.now();
    const verdict = (): { settled: false; navigation?: NavigationWait } | undefined => {
      if (this.silentFor(page, started) >= UNRESPONSIVE_AFTER_MS) return { settled: false };
      const navigation = this.heldByNavigation(page, navigationLimit, started);
      return navigation ? { settled: false, navigation } : undefined;
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const stuck = new Promise<{ settled: false; navigation?: NavigationWait }>((resolve) => {
      timer = setInterval(() => {
        try {
          if (Date.now() - started < WATCH_AFTER_MS || paused() || page.isClosed()) return;
          this.probe(page);
          const outcome = verdict();
          if (outcome) resolve(outcome);
        } catch {
          // The action's deadline or a replaced connection fenced the page; that
          // outcome is reported where the fence was raised.
          clearInterval(timer);
        }
      }, WATCH_TICK_MS);
    });
    try {
      return await Promise.race([work.then((value) => ({ settled: true as const, value })), stuck]);
    } catch (error) {
      const probe = this.probes.get(page);
      if (!probe || probe.answeredAt !== undefined || paused()) throw error;
      // Chrome held what the work sent to the page for a navigation: that, not
      // the page, made it fail.
      const navigation = this.navigation(page).wait;
      if (navigation) return { settled: false, navigation };
      const remaining = UNRESPONSIVE_AFTER_MS - this.silentFor(page, started);
      let outcome: { settled: false; navigation?: NavigationWait } | undefined;
      if (remaining > 0) {
        let wait: ReturnType<typeof setTimeout> | undefined;
        outcome = await Promise.race([
          probe.answered.then(() => undefined),
          stuck,
          new Promise<undefined>((resolve) => (wait = setTimeout(() => resolve(undefined), remaining))),
        ]);
        clearTimeout(wait);
      }
      if (probe.answeredAt !== undefined || this.probes.get(page) !== probe) throw error;
      return outcome ?? { settled: false };
    } finally {
      clearInterval(timer);
    }
  }
}
