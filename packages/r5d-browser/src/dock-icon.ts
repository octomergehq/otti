/**
 * The agents' Chrome in the Dock. On macOS it is the same app as the user's
 * own Chrome, so both have the same icon there, and someone who never opened
 * a second Chrome wonders what it is. Chrome changes its own icon in the Dock
 * when it is asked to (`Browser.setDockTile`), so the agents' Chrome wears
 * the mark on its icon. The app's name stays Google Chrome, and so does the
 * small icon on a minimized window. Other systems have no Dock, and Chrome
 * ignores the command there.
 */
import { execFile } from "node:child_process";
import type { Browser } from "playwright-core";
import { chromeAppPath } from "./chrome-install";
import { DOCK_BADGE } from "./mark-images";

const OSASCRIPT = "/usr/bin/osascript";
/** Drawing takes a third of a second; a busy Mac may need longer. */
const DRAW_TIMEOUT_MS = 20_000;

/** Draws an app's icon as this Mac shows it, with the badge over it, and
 * prints it as a PNG in base64. macOS draws it, since only macOS knows the
 * icon: it depends on the system's icon style, and on an icon the user gave
 * the app. */
const DRAW = `
ObjC.import("AppKit");
function run([app, badge]) {
  const size = 512, all = $.NSMakeRect(0, 0, size, size);
  const over = $.NSImage.alloc.initWithData($.NSData.alloc.initWithBase64EncodedStringOptions(badge, 0));
  const picture = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(picture));
  for (const image of [$.NSWorkspace.sharedWorkspace.iconForFile(app), over]) image.drawInRectFromRectOperationFraction(all, $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
  return picture.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).base64EncodedStringWithOptions(0).js;
}`;

/** Each app's icon with the badge, drawn once. */
const drawn = new Map<string, Promise<string>>();

function iconWithBadge(app: string): Promise<string> {
  let icon = drawn.get(app);
  if (!icon) {
    icon = new Promise<string>((resolve, reject) => {
      execFile(OSASCRIPT, ["-l", "JavaScript", "-e", DRAW, app, DOCK_BADGE], { timeout: DRAW_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        const png = stdout.trim();
        if (error) reject(error);
        else if (!png.startsWith("iVBOR")) reject(new Error("macOS drew no icon."));
        else resolve(png);
      });
    });
    drawn.set(app, icon);
    // One that could not be drawn is drawn again the next time.
    icon.catch(() => drawn.delete(app));
  }
  return icon;
}

/** Puts the mark on this Chrome's icon in the Dock. Best effort: a Chrome
 * whose icon cannot be changed keeps its own. */
export async function markInDock(browser: Browser, chromePath: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== "darwin") return;
  const app = chromeAppPath(chromePath);
  if (!app) return;
  const image = await iconWithBadge(app);
  const cdp = await browser.newBrowserCDPSession();
  try {
    await cdp.send("Browser.setDockTile", { image });
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
