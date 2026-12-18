/** Tab events that can wake a waiting agent, reported to the server in
 * the relay poll metadata as `wakeEvents`. The server keeps only events of tabs
 * a waiting session owns.
 *
 * Only ids, kinds, a download filename, a main-frame URL and the origin an
 * HTTP sign-in is for leave the browser: never dialog text, page content,
 * headers or bodies. The buffer is bounded by
 * count and age like `browser_events`, and navigations, which are frequent,
 * have their own caps so they never crowd out a dialog, chooser or download.
 * Events live in memory: a browser restart loses the undelivered ones, and a
 * waiting agent then wakes on its timer as before. */

export type BrowserWakeEvent =
  // `origin`: the server an HTTP sign-in (dialogType http_auth) is for.
  | { kind: "dialog"; tabId: string; eventId: string; dialogType: string; origin?: string }
  | { kind: "chooser"; tabId: string; eventId: string; multiple: boolean }
  | { kind: "download"; tabId: string; eventId: string; state: "completed" | "failed"; filename: string; downloadId?: string }
  | { kind: "navigation"; tabId: string; eventId: string; url: string };
/** An event as reported: its age, not a browser timestamp, so browser clock skew does not matter. */
export type ReportedBrowserWakeEvent = BrowserWakeEvent & { ageMs: number };

export const BROWSER_WAKE_EVENT_LIMITS = { maxAgeMs: 10 * 60_000, events: 32, navigations: 24, navigationsPerTab: 4, urlChars: 2000 };

/** A navigation URL as the server matches it: http(s) only, credentials and
 * fragment removed. Undefined for other schemes and oversized URLs. */
export function wakeEventUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.href.length <= BROWSER_WAKE_EVENT_LIMITS.urlChars ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export class BrowserWakeEvents {
  private entries: Array<{ event: BrowserWakeEvent; at: number; open?: () => boolean }> = [];
  constructor(private readonly now: () => number = Date.now) {}

  /** `at` is this process's clock when the event happened (it may be recorded
   * later, once the tab id is known). `open` reports whether a dialog or file
   * chooser still awaits handling: one already handled is no reason to wake. */
  record(event: BrowserWakeEvent, at = this.now(), open?: () => boolean) {
    this.entries.push({ event, at, open });
    this.entries.sort((a, b) => a.at - b.at);
    this.prune();
  }

  /** Newest events within the caps, oldest first, with their age now. */
  snapshot(): ReportedBrowserWakeEvent[] {
    this.prune();
    const now = this.now();
    return this.entries.filter((entry) => entry.open?.() ?? true).map(({ event, at }) => ({ ...event, ageMs: Math.max(0, now - at) }));
  }

  private prune() {
    const limits = BROWSER_WAKE_EVENT_LIMITS, cutoff = this.now() - limits.maxAgeMs;
    const perTab = new Map<string, number>();
    let navigations = 0, others = 0;
    const kept: typeof this.entries = [];
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]!;
      if (entry.at < cutoff) break;
      if (entry.event.kind === "navigation") {
        const tab = perTab.get(entry.event.tabId) ?? 0;
        if (tab >= limits.navigationsPerTab || navigations >= limits.navigations) continue;
        perTab.set(entry.event.tabId, tab + 1);
        navigations++;
      } else if (others++ >= limits.events) continue;
      kept.push(entry);
    }
    this.entries = kept.reverse();
  }
}
