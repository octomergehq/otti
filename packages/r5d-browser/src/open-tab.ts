import type { BrowserContext, CDPSession, Page } from "playwright-core";

/** Create the target through the browser-level session and correlate its Page
 * by CDP target identity, never by event ordering or URL. No page-scoped
 * session is attached to an existing tab, so a tab whose renderer is stuck in a
 * script cannot delay a new one. With `backgroundFirstWindow`, a Chrome
 * without windows, such as a browser session's, opens its first one in
 * the background, so no window comes in front of the user.
 *
 * A new window opens minimized, except on Windows: there a minimized
 * window's tab stops drawing, so screenshots of it never come, and agents'
 * windows are ordinary windows on the screen, which the user may use as
 * well. It opens behind the window in front. */
export async function openBackgroundTab(
  context: BrowserContext,
  browser: () => Promise<CDPSession>,
  newWindow: boolean,
  pageForTarget: (targetId: string, timeoutMs: number) => Promise<Page>,
  timeoutMs = 10_000,
  options: { backgroundFirstWindow?: boolean } = {},
): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  const bounded = async <T>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("open_tab timed out identifying its created target. Inspect tabs before retrying.")),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  // Playwright's newPage already correlates its own target. This also creates
  // the initial window when a context has no open pages.
  if (!context.pages().some((page) => !page.isClosed())) {
    if (!options.backgroundFirstWindow) return await bounded(context.newPage());
    newWindow = true;
  }
  // Without a browserContextId the tab opens in the default (persistent) profile.
  const created = await bounded(
    (await bounded(browser())).send("Target.createTarget", {
      url: "about:blank",
      background: true,
      newWindow,
      ...(newWindow && process.platform !== "win32" ? { windowState: "minimized" as const } : {}),
    }),
  );
  return await bounded(pageForTarget(created.targetId, Math.max(0, deadline - Date.now())));
}
