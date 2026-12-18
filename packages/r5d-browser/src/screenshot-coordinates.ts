import { BrowserDispatchRefusal } from "./browser-refusal";

export type ScreenshotState = { url: string; scrollX: number; scrollY: number; width: number; height: number; dpr: number };
export type ScreenshotTransform = { id: string; state: ScreenshotState; width: number; height: number; originX: number; originY: number };

/** Screenshots use Playwright scale:css, so original image pixels equal CSS pixels,
 * independently of devicePixelRatio. Origins are in document CSS coordinates.
 * A point that cannot be mapped is refused before any input, so the
 * agent reads why instead of an unexplained execution_error. */
export function screenshotPoint(
  transform: ScreenshotTransform,
  current: ScreenshotState,
  delivered: { width: number; height: number },
  point: { x: number; y: number },
) {
  if (JSON.stringify(transform.state) !== JSON.stringify(current))
    throw new BrowserDispatchRefusal(
      "browser_screenshot_stale",
      "The screenshot is stale: the tab navigated, scrolled or changed size since it was taken. Nothing was sent. Take a new screenshot or use a semantic ref.",
    );
  if (![delivered.width, delivered.height].every((n) => Number.isInteger(n) && n > 0 && n <= 2000))
    throw new BrowserDispatchRefusal("invalid_browser_input", "Invalid delivered screenshot dimensions. Nothing was sent.");
  if (![point.x, point.y].every(Number.isFinite) || point.x < 0 || point.y < 0 || point.x >= delivered.width || point.y >= delivered.height)
    throw new BrowserDispatchRefusal("invalid_browser_input", "The point is outside the delivered screenshot. Nothing was sent.");
  const x = transform.originX + (point.x * transform.width) / delivered.width - current.scrollX;
  const y = transform.originY + (point.y * transform.height) / delivered.height - current.scrollY;
  if (x < 0 || y < 0 || x >= current.width || y >= current.height)
    throw new BrowserDispatchRefusal(
      "invalid_browser_input",
      "The screenshot point is outside the viewport. Nothing was sent. Scroll to it and take a new screenshot, or use a semantic ref.",
    );
  return { x, y };
}
