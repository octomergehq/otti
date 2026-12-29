import type { Frame, Page } from "playwright-core";
import type { NavigationExpectation } from "./browser-wait-input";
import { pageAddress } from "./page-address";

// URL globs for composed actions support * within a path segment and ** across
// segments. Other characters are literal, including query-string punctuation.
export function navigationUrlMatches(pattern: string | undefined, url: string): boolean {
  if (!pattern) return true;
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`).test(url);
}

/** Arm before dispatch, including for reloads and same-document navigation.
 * The observation never rejects: failure to observe is not failure to dispatch. */
export function observeNavigation(page: Page, input: NavigationExpectation) {
  const started = Date.now(),
    deadline = started + input.timeoutMs;
  let settled = false;
  let resolve!: (value: { matched: boolean; url: string; elapsedMs: number; waitUntil: string; code?: string; error?: string }) => void;
  const result = new Promise<Parameters<typeof resolve>[0]>((done) => {
    resolve = done;
  });
  const finish = (matched: boolean, code?: string, error?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    page.off("framenavigated", onNavigation);
    page.off("close", onClose);
    page.off("crash", onClose);
    resolve({ matched, url: pageAddress(page.url()), elapsedMs: Date.now() - started, waitUntil: input.waitUntil, ...(code ? { code, error } : {}) });
  };
  const onClose = () =>
    finish(false, "navigation_tab_closed", "The tab closed before navigation was observed. Inspect tabs before another action.");
  const onNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame() || !navigationUrlMatches(input.url, frame.url())) return;
    if (input.waitUntil === "commit") {
      finish(true);
      return;
    }
    void frame.waitForLoadState(input.waitUntil, { timeout: Math.max(1, deadline - Date.now()) }).then(
      () => {
        if (navigationUrlMatches(input.url, page.url())) finish(true);
      },
      () => undefined,
    );
  };
  const timer = setTimeout(
    () =>
      finish(
        false,
        "navigation_timeout",
        "Input was dispatched, but the expected navigation was not observed before the deadline. Inspect the page; do not repeat the action solely because this wait timed out.",
      ),
    input.timeoutMs,
  );
  page.on("framenavigated", onNavigation);
  page.on("close", onClose);
  page.on("crash", onClose);
  return { result, dispose: () => finish(false, "navigation_observation_cancelled", "Navigation observation ended.") };
}
