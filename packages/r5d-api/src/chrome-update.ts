/**
 * A connected browser whose Google Chrome is out of date.
 *
 * On Linux, Chrome has no updater of its own: a package manager updates it on
 * a desktop, and in otti-browser's Docker image it stays the version the image
 * installed. The client reads the newest stable once a day and reports it
 * beside the Chrome it runs, so that whatever lists browsers can say that an
 * update is available, and what to do. A Chrome that updates itself, on macOS
 * and Windows, reports none.
 */

/** Chrome versions in order: a negative number when `left` is older. */
export function compareChromeVersions(left: string, right: string): number {
  const a = left.split(".").map(Number),
    b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** A browser as the account's browser list has it. */
type ListedBrowser = { identity?: { chromiumVersion?: string | null } | null; hostInfo: Record<string, unknown> | null };
const VERSION = /^\d+(?:\.\d+){1,3}$/;
const version = (value: unknown) => (typeof value === "string" && VERSION.test(value) ? value : null);

/** The version of the Chrome a browser runs, or null until it reports one. */
export const chromeVersion = (browser: ListedBrowser): string | null => version(browser.identity?.chromiumVersion ?? browser.hostInfo?.chromiumVersion);

/** `running` is older than `newest`, the newest Chrome stable. `container`:
 * whether the browser runs in its Docker image; null from a release that
 * doesn't say. */
export type ChromeUpdate = { running: string; newest: string; container: boolean | null };

/** The Chrome update a browser could take, or null: its Chrome is the newest,
 * updates itself, or hasn't been compared yet. */
export function chromeUpdate(browser: ListedBrowser): ChromeUpdate | null {
  const running = chromeVersion(browser);
  const newest = version(browser.hostInfo?.chromiumStableVersion);
  if (!running || !newest || compareChromeVersions(running, newest) >= 0) return null;
  const container = browser.hostInfo?.container;
  return { running, newest, container: typeof container === "boolean" ? container : null };
}

/** What to do about it. */
export function chromeUpdateSteps({ container }: ChromeUpdate): string {
  const image = "image again, then start a new container with the same volume and hostname: the sign-ins stay.";
  const withPackage = "pdate the google-chrome-stable package on its computer, then stop the browser and start it again.";
  if (container === null) return `If it runs in Docker, pull the browser's ${image} Otherwise u${withPackage}`;
  return container ? `Pull the browser's Docker ${image}` : `U${withPackage}`;
}
