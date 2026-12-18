import type { BrowserContext, Page } from "playwright-core";
import { windowsNativeLoaded, windowsSessionHidden } from "@ricsam/r5d-api/windows-native";

/** How long to wait for the screencast's first frame: Chrome sends it within
 * about 30 ms (measured on Windows 11). */
const FIRST_FRAME_WAIT_MS = 1_000;

/**
 * Runs `work` while a small screencast of `page` runs, so that Chrome draws
 * the tab meanwhile.
 *
 * On Windows a tab in a minimized window draws nothing: a screenshot of it
 * waits for a frame that never comes (or returns an old picture), and a hover
 * waits about 3 seconds for its frames. While the session is locked, a tab
 * on the screen often draws nothing either. A screencast makes Chrome draw the
 * tab: with one running, captures equal those of the same tab on the screen,
 * and a hover takes milliseconds (measured). The
 * window stays as it is. The screencast runs on a CDP session of its own,
 * beside a remote takeover's, at 32 by 32 pixels and the lowest quality; its
 * frames are acknowledged and dropped.
 */
export async function whileScreencast<T>(context: BrowserContext, page: Page, work: () => Promise<T>): Promise<T> {
  const cdp = await context.newCDPSession(page);
  let drawn!: () => void;
  const firstFrame = new Promise<void>((resolve) => (drawn = resolve));
  cdp.on("Page.screencastFrame", (frame) => {
    drawn();
    void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 32, maxHeight: 32, everyNthFrame: 1 });
    await Promise.race([firstFrame, new Promise<void>((resolve) => (timer = setTimeout(resolve, FIRST_FRAME_WAIT_MS)))]);
    return await work();
  } finally {
    clearTimeout(timer);
    await cdp.send("Page.stopScreencast").catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
}

/** Whether nobody sees this Windows session's desktop, as while it is locked
 * (`windowsSessionHidden`): then Chrome's windows on the screen may draw
 * nothing. False elsewhere, and when Windows can't say. */
export function desktopHidden(): boolean {
  if (process.platform !== "win32" || !windowsNativeLoaded()) return false;
  try {
    return windowsSessionHidden();
  } catch {
    return false;
  }
}
