/**
 * The windows on a Mac's screen: which one takes what is typed, and what lies
 * under the pointer. macOS tells their places and owners to any program
 * (`CGWindowListCopyWindowInfo`), in about 5 ms; only their titles need a
 * permission.
 */
import { z } from "zod";
import type { ComputerPoint, ComputerScreen } from "@ricsam/r5d-api/computer";
import type { ComputerArea } from "@ricsam/r5d-api/computer-takeover-protocol";
import { MacScript } from "./mac-script";

const ANSWER_TIMEOUT_MS = 3_000;

/**
 * Answers each line of its input with a line of JSON: the app in front, by its process, the size of the display in
 * points, and the windows from the front one to the last.
 */
const LIST_WINDOWS = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["unsigned int", "unsigned int"]]);
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput, output = $.NSFileHandle.fileHandleWithStandardOutput;
  while (Number(input.availableData.length)) {
    // AppKit hears here which app came to the front since.
    $.NSRunLoop.currentRunLoop.runModeBeforeDate($.NSDefaultRunLoopMode, $.NSDate.dateWithTimeIntervalSinceNow(0.001));
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication, display = $.CGDisplayBounds($.CGMainDisplayID()).size, apps = {};
    const app = (pid) => {
      if (pid in apps) return apps[pid];
      const found = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      return (apps[pid] = found.isNil() ? {} : { app: ObjC.unwrap(found.bundleIdentifier), path: ObjC.unwrap(found.bundleURL.path) });
    };
    const windows = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0));
    const answer = {
      front: front.isNil() ? null : front.processIdentifier,
      display: { width: display.width, height: display.height },
      windows: windows.filter((window) => window.kCGWindowAlpha > 0).map((window) => {
        const { X: x, Y: y, Width: width, Height: height } = window.kCGWindowBounds;
        return { number: window.kCGWindowNumber, pid: window.kCGWindowOwnerPID, ...app(window.kCGWindowOwnerPID), layer: window.kCGWindowLayer, x, y, width, height };
      }),
    };
    output.writeData($(JSON.stringify(answer) + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  }
}`;

/** A window with its place in points, from the top left of the screen. `app` and `path`: its owner's bundle. */
const ScreenWindow = z.object({
  number: z.number(),
  pid: z.number(),
  app: z.string().nullish(),
  path: z.string().nullish(),
  layer: z.number(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type ScreenWindow = z.infer<typeof ScreenWindow>;
const Listed = z.object({ front: z.number().nullable(), display: z.object({ width: z.number().positive(), height: z.number().positive() }), windows: z.array(ScreenWindow) });

/** Levels of macOS's windows: palettes float over the others, menus and what else is over everything lies between the Dock
 * and the dialogs of macOS itself. */
const PALETTE = 3;
const DOCK = 20;
const SYSTEM_DIALOG = 1_000;
/** Spotlight takes what is typed without being the app in front. It has another app since macOS 27. */
const SPOTLIGHT = new Set(["com.apple.Spotlight", "com.apple.campo"]);
/** Their windows cover the whole screen, also where nothing of them is seen. */
const EVERYWHERE = new Set(["com.apple.dock", "com.apple.notificationcenterui"]);

/** The windows as they were at one moment, front to back. */
export class Windows {
  constructor(
    private readonly list: z.infer<typeof Listed>,
    /** The screen's pixels in a point. */
    readonly scale: number,
    private readonly screen: ComputerScreen,
  ) {}

  /** The one that takes what is typed: Spotlight, else the first one of the app in front, its sheets and dialogs before
   * the windows they belong to. Its menus and palettes aren't meant, unless it has nothing else. */
  typedInto(): ScreenWindow | null {
    const { front, windows } = this.list, spotlight = windows.find((window) => SPOTLIGHT.has(window.app ?? ""));
    if (spotlight) return spotlight;
    const own = windows.filter((window) => window.pid === front && window.layer >= 0 && (window.layer < DOCK || window.layer >= SYSTEM_DIALOG));
    return own.find((window) => window.layer !== PALETTE) ?? own[0] ?? null;
  }
  /** Whether a window has no place of its own yet: Spotlight's covers the screen for about a second whenever it opens and
   * closes and whenever other results change its size. */
  unsettled(window: ScreenWindow): boolean {
    return SPOTLIGHT.has(window.app ?? "") && window.width >= this.list.display.width;
  }
  /** The window at a point of the screen's pixels. */
  at(point: ComputerPoint): ScreenWindow | null {
    const x = point.x / this.scale, y = point.y / this.scale;
    return this.list.windows.find((window) => !EVERYWHERE.has(window.app ?? "") && x >= window.x && y >= window.y && x < window.x + window.width && y < window.y + window.height) ?? null;
  }
  of(app: string): ScreenWindow[] {
    return this.list.windows.filter((window) => window.app === app);
  }
  /** A part of the screen in its pixels, cut to it. */
  area(part: { x: number; y: number; width: number; height: number }): ComputerArea | null {
    const { width, height } = this.screen, pixel = (points: number, most: number) => Math.min(most, Math.max(0, Math.round(points * this.scale)));
    const x = pixel(part.x, width), y = pixel(part.y, height), right = pixel(part.x + part.width, width), bottom = pixel(part.y + part.height, height);
    return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
  }
}

/** Asks for the windows for as long as it isn't closed. */
export class WindowList {
  private readonly script: MacScript<z.infer<typeof Listed>>;

  constructor(log: (line: string) => void) {
    this.script = new MacScript(LIST_WINDOWS, Listed, ANSWER_TIMEOUT_MS, (why) => log(`computer: macOS didn't say where the windows are: ${why}`));
  }

  /** The windows on the screen now; null when they can't be told. */
  async now(screen: ComputerScreen): Promise<Windows | null> {
    const list = await this.script.ask();
    return list && new Windows(list, screen.width / list.display.width, screen);
  }
  close(): void {
    this.script.close();
  }
}
