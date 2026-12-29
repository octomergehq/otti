import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Whether a running Chrome can still start processes.
 *
 * On macOS Chrome starts every renderer, GPU and utility process from its
 * framework's directory for the version it runs,
 * `<app>/Contents/Frameworks/<name> Framework.framework/Versions/<version>`.
 * Chrome's own updater installs a new version beside the running one, which
 * keeps working until Chrome relaunches. An installer that replaces the whole
 * app bundle instead, such as Jamf App Installers, deletes that directory:
 * from then on the running Chrome cannot start a process, so a new tab's
 * renderer fails to launch at once and a cross-site navigation aborts. Only
 * quitting that Chrome and starting it again helps. A newer version installed
 * beside the running one is not this state.
 */
export type ChromeInstall =
  /** The running version's directory is there: Chrome can start processes. */
  | { state: "current" }
  /** The running version's directory is gone. */
  | ReplacedChrome
  /** The executable is not in a macOS app bundle whose layout this check knows. */
  | { state: "unknown" };

export type ReplacedChrome = {
  state: "replaced";
  runningVersion: string;
  /** The version the app holds now; null when it holds none, for example while it is removed. */
  installedVersion: string | null;
  /** The app bundle the running Chrome was started from. */
  appPath: string;
};

const VERSION = /^\d+(?:\.\d+){1,3}$/;
/** Frameworks whose version directories are named by the version Chrome
 * reports (`browser.version()`): Google Chrome's, in every channel, Chrome for
 * Testing's and Chromium's. Other Chromium-based browsers, such as Brave or
 * Edge, number theirs otherwise, so they are never checked. */
const CHROME_FRAMEWORKS = ["Google Chrome Framework.framework", "Google Chrome for Testing Framework.framework", "Chromium Framework.framework"];

/** The app bundle of an executable at `<app>.app/Contents/MacOS/<name>`. */
export function chromeAppPath(chromePath: string): string | undefined {
  let executable = path.resolve(chromePath);
  try {
    executable = fs.realpathSync.native(executable);
  } catch {
    // A removed app: the path as given still names it.
  }
  const macos = path.dirname(executable);
  const contents = path.dirname(macos);
  const app = path.dirname(contents);
  if (path.basename(macos) !== "MacOS" || path.basename(contents) !== "Contents" || !app.endsWith(".app")) return undefined;
  return app;
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number),
    b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

function versionEntries(directory: string): string[] {
  try {
    return fs.readdirSync(directory).filter((entry) => VERSION.test(entry));
  } catch {
    return [];
  }
}

/** The `Versions` directory of the app's Chrome framework, also when it holds
 * no version: its running version may be all that was moved away. */
function versionsDirectory(app: string): string | undefined {
  for (const name of CHROME_FRAMEWORKS) {
    const versions = path.join(app, "Contents", "Frameworks", name, "Versions");
    try {
      if (fs.statSync(versions).isDirectory()) return versions;
    } catch {
      // Not this framework.
    }
  }
  return undefined;
}

/** The version the app's framework holds now: the one `Versions/Current`
 * names, if that directory is there, else its newest; null when it holds none. */
function installedVersion(versions: string): string | null {
  try {
    const current = fs.readlinkSync(path.join(versions, "Current"));
    if (VERSION.test(current) && fs.existsSync(path.join(versions, current))) return current;
  } catch {
    // No Current link: the newest version present.
  }
  return versionEntries(versions).sort(compareVersions).at(-1) ?? null;
}

/** The version of the Chrome installed at this path, read without opening
 * it; null when it cannot be told. macOS and Windows keep each version in a
 * directory it names; on Linux Chrome's command prints it. */
export function installedChromeVersion(chromePath: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") {
    const app = chromeAppPath(chromePath);
    const versions = app && versionsDirectory(app);
    return versions ? installedVersion(versions) : null;
  }
  if (platform === "win32") return versionEntries(path.dirname(chromePath)).sort(compareVersions).at(-1) ?? null;
  const printed = spawnSync(chromePath, ["--version"], { encoding: "utf8", timeout: 5_000 }).stdout ?? "";
  return /\b\d+(?:\.\d+){3}\b/.exec(printed)?.[0] ?? null;
}

/** Whether the Chrome running `runningVersion` from `chromePath` can still start processes. */
export function chromeInstall(chromePath: string, runningVersion: string): ChromeInstall {
  if (!VERSION.test(runningVersion)) return { state: "unknown" };
  const appPath = chromeAppPath(chromePath);
  if (!appPath) return { state: "unknown" };
  // Removed, for example by an installer between its backup and its install.
  if (!fs.existsSync(appPath)) return { state: "replaced", runningVersion, installedVersion: null, appPath };
  const versions = versionsDirectory(appPath);
  // An app without a framework layout this check knows.
  if (!versions) return { state: "unknown" };
  if (fs.existsSync(path.join(versions, runningVersion))) return { state: "current" };
  return { state: "replaced", runningVersion, installedVersion: installedVersion(versions), appPath };
}

/** One running Chrome's install, checked whenever it matters: at start
 * and reconnect, before each action that needs a page, when one of its
 * renderers crashes, and now and then between actions. `changed` hears of
 * each change once, so the terminal says it once. The check is a few file
 * system reads. */
export class ChromeInstallWatch {
  private replaced: ReplacedChrome | undefined;
  private checkedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly chromePath: string,
    private readonly runningVersion: string,
    private readonly changed: (replaced: ReplacedChrome | undefined) => void,
  ) {}

  /** The replaced install, while this Chrome cannot start processes. */
  check(): ReplacedChrome | undefined {
    const install = chromeInstall(this.chromePath, this.runningVersion);
    this.checkedAt = Date.now();
    const replaced = install.state === "replaced" ? install : undefined;
    const before = this.replaced;
    this.replaced = replaced;
    if (replaced?.installedVersion !== before?.installedVersion || !!replaced !== !!before) {
      try {
        this.changed(replaced);
      } catch {
        // Reporting never decides what an action does.
      }
    }
    return replaced;
  }

  /** Checks at most once per `intervalMs`, for the checks between actions. */
  poll(intervalMs: number): void {
    if (Date.now() - this.checkedAt >= intervalMs) this.check();
  }
}
