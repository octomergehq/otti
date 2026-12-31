import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type ConnectOverCDPOptions, type ConnectOverCDPTransport, type Page } from "playwright-core";
import WebSocket from "ws";
import { currentLockProcess, lockProcessRunning, type LockProcess } from "@ricsam/r5d-api/client-update";
import { windowsNativeLoaded, windowsNativeProblem, windowsProcess, windowsProcessIds } from "@ricsam/r5d-api/windows-native";
import { chromeAppPath } from "./chrome-install";
import { readChromeSession, writePrivateJson, type ChromeSessionRecord } from "./chrome-session-state";
import { UnresponsiveTabGate, type GatedTab, type GateListener } from "./unresponsive-tab-gate";
import { jsonObject, readPreferences, writePreferences } from "./profile-preferences";
import { installWindowTheme, placeMark, prepareWindowTheme, type WindowTheme } from "./window-theme";
import { BROWSER_LOG } from "./log-prefix";
import {
  LINUX_CHROME_PATH,
  LINUX_CHROME_REQUIREMENT,
  chromeStartupHint,
  linuxChromeArgs,
  linuxDailyDriverProfiles,
  linuxDisplayProblem,
  linuxProcessArguments,
  linuxProcessExecutable,
  linuxProcessTitle,
  sharedMemoryIsSmall,
  startsBinary,
} from "./linux-chrome";
import { sameWindowsPath, windowsChromeCandidates, windowsDailyDriverProfiles, windowsProcessArguments, windowsProfileLock } from "./windows-chrome";

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const MAX_LAUNCH_ATTEMPTS = 3;
const GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;
/** How long a retained Chrome whose default profile was already unloaded may
 * take to finish tearing down after `Browser.close`. macOS can take more than
 * 5 s to wind down an unloaded Chrome process. */
const UNLOADED_CHROME_CLOSE_TIMEOUT_MS = 20_000;
const TERMINATE_TIMEOUT_MS = 3_000;
/** How long a Chrome that a stopped start was opening may take until it
 * answers, so that it can be closed in order, and then to close. Chrome misses
 * a SIGTERM that comes before it has opened its windows, and one that is
 * killed while it reopens the last session's tabs can lose them. */
const STOPPED_START_TIMEOUT_MS = 10_000;
/** How long a Chrome left over from an earlier window server
 * (`chromePredatesWindowServers`) may take to quit: after `Browser.close`, as
 * long as an unloaded Chrome; after SIGTERM, which Chrome 154 and later on
 * macOS take as the end of the login session, saving its state within 10 s
 * (`chrome::SessionEnding`); and after SIGKILL. */
const LEFTOVER_CLOSE_TIMEOUT_MS = UNLOADED_CHROME_CLOSE_TIMEOUT_MS;
const LEFTOVER_TERMINATE_TIMEOUT_MS = 15_000;
const LEFTOVER_KILL_TIMEOUT_MS = 5_000;
/** How long the windows a restarted session Chrome reopened may take to
 * appear before they are minimized. */
const REOPENED_WINDOWS_TIMEOUT_MS = 5_000;
/** A client the update launcher started more than this long after the
 * launcher itself started is an update's restart (`startedByUpdateRestart`).
 * The launcher starts its first client within seconds of the user's command,
 * so two minutes leave room for a Mac that is busy right after a login. In
 * seconds, as `ps` reports starts. */
const UPDATE_RESTART_LAUNCHER_AGE_S = 120;
const CDP_REQUEST_TIMEOUT_MS = 2_000;
/** `SystemInfo.getProcessInfo` answers at once, but a Chrome that just
 * started may still be busy. */
const PROCESS_INFO_TIMEOUT_MS = 10_000;
/** How long a new Chrome's GPU process may take to start. It runs
 * within a second as a rule. macOS checks a Chrome it has not run before
 * first, which held the process for 6 to 8 s in a VM, and it holds it for as
 * long as nobody answers its question whether to open an app downloaded from
 * the Internet. */
const GPU_PROCESS_TIMEOUT_MS = 30_000;
/** A start that still waits for the GPU process after this long says why. */
const GPU_PROCESS_NOTICE_MS = 3_000;
const GPU_PROCESS_POLL_MS = 250;
/** For macOS's `ps` and `xattr`, which answer at once. */
const SYSTEM_TOOL_TIMEOUT_MS = 5_000;
const MAX_DIAGNOSTIC_BYTES = 32 * 1024;
/** The raw connection's own request IDs, apart from Playwright's, which count
 * from 1 on the same socket, and below the gate's. */
const FIRST_RAW_ID = 1_000_000_000;

const SYSTEM_CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export type ChromeExit = { code: number | null; signal: NodeJS.Signals | null };

export type LaunchStableChromeOptions = {
  chromePath?: string;
  profilePath: string;
  playwrightDownloadsPath: string;
  /** The run lock, in the state directory of the browser or of its session
   * whose profile this is: one Chrome start at a time per profile. */
  lockPath: string;
  /** Private launch identity permits reconnecting only to Chrome we launched. */
  sessionPath?: string;
  /** Start without a window and verify in a background window, so that
   * starting this Chrome never brings a window in front of the user: a
   * browser session's Chrome, which an agent starts. The window is
   * minimized, except on Windows (backgroundPage). */
  background?: boolean;
  /** The look of this Chrome's windows, for a profile that still has Chrome's
   * own (window-theme.ts). A Chrome it reconnects to keeps the look it has
   * until it starts again. */
  theme?: WindowTheme;
  /** Where a Chrome launched for reconnecting (`sessionPath`) writes its own
   * messages, its stderr: emptied at each launch, private to this user, and
   * read for the message of a Chrome that fails to start, such as one whose
   * sandbox cannot start in a container. */
  logPath?: string;
  startupTimeoutMs?: number;
  onLaunchAttemptFailed?: (attempt: number, attempts: number, error: unknown) => void;
  /** Says why a start takes longer than usual: while macOS has not started
   * Chrome's GPU process. Linux has no such wait, so it never hears.
   * Also what a start does about a Chrome it would have reconnected to: one
   * without windows whose profile was unloaded, or one left over from an
   * earlier window server (`chromePredatesWindowServers`). */
  onNotice?: (message: string) => void;
  /** Whether this start may replace a Chrome left over from an earlier window
   * server (`chromePredatesWindowServers`), whose windows cannot appear on any
   * screen, instead of reconnecting to it (`closeLeftoverChrome`): the
   * client's start, for the default session's Chrome and for the sessions'
   * Chromes it reconnects to then (`BrowserSessions.resumeRunning`), never an
   * agent's action that starts a session's Chrome. Chrome brings the windows
   * it reopens to the front (a `background` Chrome's are minimized once the
   * client is connected), so only a start the user made replaces one: an
   * update's restart reconnects to it as before (`launchedByUpdater`,
   * `startedByUpdateRestart`). */
  restartLeftover?: boolean;
  /** Whether the client runs as the update launcher's child
   * (`runUpdatingClient`'s `launched`): then its start may be an update's
   * restart, which `startedByUpdateRestart` tells by the launcher's age. */
  launchedByUpdater?: boolean;
  /** Called right before Chrome's process starts. From here on the client has
   * to hear a stop itself, and abort `stop`: a signal that ended the client
   * now would leave that Chrome open. Not called for a Chrome it reconnects
   * to, which stays open whatever becomes of the client. */
  onLaunching?: () => void;
  /** Calls the start off: the Chrome it launched is closed as soon as it
   * answers, and `launch` fails with ChromeStartStopped. */
  stop?: AbortSignal;
};

/** A start that was stopped before Chrome was ready (`stop`), which left no
 * Chrome behind. */
export class ChromeStartStopped extends Error {
  constructor() {
    super("The start was stopped before Chrome was ready.");
  }
}

/** `work`, which has `ms` more to end once `stop` aborts: then this fails with
 * ChromeStartStopped, and what becomes of `work` is dropped. */
async function unlessStopped<T>(work: Promise<T>, stop: AbortSignal | undefined, ms: number): Promise<T> {
  if (!stop) return await work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onStop = () => {
      timer = setTimeout(() => reject(new ChromeStartStopped()), ms);
    };
  });
  if (stop.aborted) onStop();
  else stop.addEventListener("abort", onStop, { once: true });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, stopped]);
  } finally {
    stop.removeEventListener("abort", onStop);
    clearTimeout(timer);
  }
}

export type StableChromeSession = {
  browser: Browser;
  context: BrowserContext;
  chromeVersion: string;
  /** The executable this Chrome runs, for checking whether it was replaced on disk. */
  chromePath: string;
  chromePid: number;
  debuggingPort: number;
  profilePath: string;
  sessionId?: string;
  resumed: boolean;
  /** Whether this start replaced a Chrome left over from an earlier window
   * server, whose windows could not appear on any screen
   * (`chromePredatesWindowServers`). */
  restartedLeftover: boolean;
  /** Whether the user's own Chrome (the default profile in
   * `~/Library/Application Support/Google/Chrome`) was not running when this
   * start launched Chrome. Then macOS sends a click on Chrome in the Dock, in
   * Applications or in Spotlight to this Chrome, not to a Chrome of the
   * user's. Always false for a reconnect: that Chrome was launched earlier. */
  userChromeNotRunning: boolean;
  exited: Promise<ChromeExit>;
  /** Open tabs whose page did not answer while the client connected: Playwright
   * reports each one once it answers. */
  unresponsiveTabs(): GatedTab[];
  /** Hears what the connection's gate reports: messages Playwright could not
   * handle and renderer crashes, including those before this call. */
  listen(listener: GateListener): void;
  close(): Promise<void>;
  /** Disconnect the client, leaving a resumable Chrome process and its windows alive. */
  detach(): Promise<void>;
};

/** The run lock names its client as a lock file of the updater does
 * (`LockProcess`): on Linux also the process's start time, boot and PID
 * namespace, since a container restarted with its volume gives its new
 * client the PID its predecessor recorded. */
type ChromeLockRecord = LockProcess & {
  profilePath: string;
  token: string;
  createdAt: string;
};

export type ChromeRunLock = {
  lockPath: string;
  token: string;
  release(): void;
};

type DebuggerVersion = {
  Browser?: unknown;
  webSocketDebuggerUrl?: unknown;
};

type ChromeTerminationTimeouts = {
  gracefulCloseMs: number;
  terminateMs: number;
};

class DebuggerPortCollisionError extends Error {}

class ChromeExitedDuringStartupError extends Error {}

function describeChromeRequirement(platform: NodeJS.Platform = process.platform): string {
  if (platform === "linux") return LINUX_CHROME_REQUIREMENT;
  return "Install stable Google Chrome from https://www.google.com/chrome/ or pass --chrome-path (or OTTI_BROWSER_CHROME_PATH).";
}

const PLATFORM_NAMES: Partial<Record<NodeJS.Platform, string>> = { win32: "Windows", freebsd: "FreeBSD", openbsd: "OpenBSD", aix: "AIX", sunos: "SunOS" };

/** r5d-browser drives Google Chrome on macOS, on Linux and on Windows. A start
 * checks this first, before it reads, creates or sends anything. On
 * Windows it needs the Windows API through Bun's FFI, which the client loads
 * before (windows-native.ts). */
export function assertSupportedPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32")
    throw new Error(`r5d-browser supports macOS, Linux and Windows; this machine runs ${PLATFORM_NAMES[platform] ?? platform}.`);
  if (platform === "win32" && process.platform === "win32" && !windowsNativeLoaded())
    throw new Error(`r5d-browser needs the Windows API on Windows, and ${windowsNativeProblem()}. Run it with Bun 1.4 or newer.`);
}

/** Chrome on Linux needs a display (X11's or Wayland's); a server has none
 * until one starts, such as the Xvfb of the browser's container. Checked with
 * Chrome's other requirements, before the browser registers. */
export function assertDisplayAvailable(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): void {
  if (platform !== "linux") return;
  const problem = linuxDisplayProblem(env);
  if (problem) throw new Error(problem);
}

function validateExecutable(candidate: string, source: string): string {
  const resolved = path.resolve(candidate);
  try {
    const stats = fs.statSync(resolved);
    if (!stats.isFile()) throw new Error("not a regular file");
    fs.accessSync(resolved, fs.constants.X_OK);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Google Chrome from ${source} is not an executable regular file: ${resolved} (${detail}). ${describeChromeRequirement()}`,
    );
  }
  return resolved;
}

export function resolveChromeExecutable(
  options: {
    chromePath?: string;
    env?: NodeJS.ProcessEnv;
    homeDirectory?: string;
    systemChromePath?: string;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const env = options.env ?? process.env;
  const homeDirectory = options.homeDirectory ?? os.homedir();
  const platform = options.platform ?? process.platform;
  if (options.chromePath !== undefined) return validateExecutable(options.chromePath, "--chrome-path");
  if (env.OTTI_BROWSER_CHROME_PATH !== undefined) {
    return validateExecutable(env.OTTI_BROWSER_CHROME_PATH, "OTTI_BROWSER_CHROME_PATH");
  }

  // On Linux, Google's package's own command, which starts Chrome with its
  // environment; it stays the path Chrome's command line names. On Windows,
  // the folders Chrome's installer uses.
  const candidates =
    platform === "linux"
      ? [options.systemChromePath ?? LINUX_CHROME_PATH]
      : platform === "win32"
        ? options.systemChromePath
          ? [options.systemChromePath]
          : windowsChromeCandidates(env, homeDirectory)
        : [options.systemChromePath ?? SYSTEM_CHROME_PATH, path.join(homeDirectory, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome")];
  for (const candidate of candidates) {
    try {
      return validateExecutable(candidate, "the standard installation location");
    } catch {
      // Report one actionable error after checking every standard location.
    }
  }
  throw new Error(`Stable Google Chrome could not be found at ${candidates.join(" or ")}. ${describeChromeRequirement(platform)}`);
}

function canonicalizePotentialPath(candidate: string): string {
  const resolved = path.resolve(candidate);
  let existing = resolved;
  const missingSegments: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return resolved;
    missingSegments.unshift(path.basename(existing));
    existing = parent;
  }
  try {
    return path.join(fs.realpathSync.native(existing), ...missingSegments);
  } catch {
    return resolved;
  }
}

/** Where the user's own Chrome keeps its profiles: macOS's Application
 * Support folder, Linux's `~/.config/google-chrome` (or where
 * CHROME_CONFIG_HOME or XDG_CONFIG_HOME move it), or Windows'
 * `%LOCALAPPDATA%\Google\Chrome\User Data`. */
function dailyDriverRoots(homeDirectory: string, platform: NodeJS.Platform): string[] {
  if (platform === "linux") return linuxDailyDriverProfiles(homeDirectory);
  if (platform === "win32") return windowsDailyDriverProfiles(process.env, homeDirectory);
  return [path.join(homeDirectory, "Library", "Application Support", "Google", "Chrome")];
}

export function validateChromeProfilePath(profilePath: string, homeDirectory = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  const canonicalProfile = canonicalizePotentialPath(profilePath);
  // Windows' paths are the same whatever their case.
  const comparable = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
  for (const root of dailyDriverRoots(homeDirectory, platform)) {
    const dailyDriverRoot = canonicalizePotentialPath(root);
    if (comparable(canonicalProfile) === comparable(dailyDriverRoot) || comparable(canonicalProfile).startsWith(comparable(`${dailyDriverRoot}${path.sep}`))) {
      throw new Error(
        `Refusing to control Chrome's daily-driver profile at ${path.resolve(profilePath)}. Use the dedicated r5d-browser profile or another separate directory.`,
      );
    }
  }
  return canonicalProfile;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32" && windowsNativeLoaded()) {
    try {
      return !!windowsProcess(pid)?.running;
    } catch {
      // Another user's process has that PID.
      return true;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLockRecord(lockPath: string): { raw: string; record: ChromeLockRecord; stats: fs.Stats } {
  const stats = fs.lstatSync(lockPath);
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error(`Browser run lock is not a regular file: ${lockPath}`);
  const raw = fs.readFileSync(lockPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<ChromeLockRecord>;
  const optionalText = (value: unknown) => value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 200);
  if (
    !Number.isSafeInteger(parsed.pid) ||
    Number(parsed.pid) <= 0 ||
    typeof parsed.profilePath !== "string" ||
    typeof parsed.token !== "string" ||
    !parsed.token ||
    typeof parsed.createdAt !== "string" ||
    !optionalText(parsed.startTime) ||
    !optionalText(parsed.bootId) ||
    !optionalText(parsed.pidNamespace)
  ) {
    throw new Error(`Browser run lock has invalid contents: ${lockPath}`);
  }
  return { raw, record: parsed as ChromeLockRecord, stats };
}

/** The process a run lock names, for `lockProcessRunning`. */
const lockOwner = (record: ChromeLockRecord): LockProcess => ({
  pid: record.pid,
  ...(record.startTime ? { startTime: record.startTime } : {}),
  ...(record.bootId ? { bootId: record.bootId } : {}),
  ...(record.pidNamespace ? { pidNamespace: record.pidNamespace } : {}),
});

export function acquireChromeRunLock(lockPath: string, profilePath: string, ownerPid = process.pid): ChromeRunLock {
  const resolvedLockPath = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(resolvedLockPath), { recursive: true, mode: 0o700 });
  // This client as its lock names it: with what tells it from a later process
  // with its PID, such as the next run of a restarted container.
  const owner: LockProcess = ownerPid === process.pid ? currentLockProcess() : { pid: ownerPid };

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const token = crypto.randomUUID();
    const record: ChromeLockRecord = {
      ...owner,
      profilePath: path.resolve(profilePath),
      token,
      createdAt: new Date().toISOString(),
    };
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(resolvedLockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8");
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      let released = false;
      return {
        lockPath: resolvedLockPath,
        token,
        release: () => {
          if (released) return;
          released = true;
          try {
            const current = readLockRecord(resolvedLockPath);
            if (current.record.token === token) fs.unlinkSync(resolvedLockPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              process.stderr.write(`${BROWSER_LOG} could not release run lock: ${error instanceof Error ? error.message : String(error)}\n`);
            }
          }
        },
      };
    } catch (error) {
      if (descriptor !== undefined) {
        try {
          fs.closeSync(descriptor);
        } catch {
          // Preserve the original failure.
        }
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        try {
          const current = readLockRecord(resolvedLockPath);
          if (current.record.token === token) fs.unlinkSync(resolvedLockPath);
        } catch {
          // The original lock creation/write failure is more useful.
        }
        throw error;
      }

      let existing: ReturnType<typeof readLockRecord>;
      try {
        existing = readLockRecord(resolvedLockPath);
      } catch (readError) {
        throw new Error(
          `Cannot safely inspect the existing browser run lock at ${resolvedLockPath}: ${readError instanceof Error ? readError.message : String(readError)}`,
        );
      }
      if (lockProcessRunning(lockOwner(existing.record))) {
        throw new Error(
          `r5d-browser is already running (PID ${existing.record.pid}, profile ${existing.record.profilePath}). Only one client may use this browser state at a time: stop it first, or start another browser with a different --root.`,
        );
      }

      // Only unlink the stale pathname if it still names the file we inspected.
      try {
        const currentStats = fs.lstatSync(resolvedLockPath);
        const currentRaw = fs.readFileSync(resolvedLockPath, "utf8");
        if (currentStats.dev !== existing.stats.dev || currentStats.ino !== existing.stats.ino || currentRaw !== existing.raw) continue;
        fs.unlinkSync(resolvedLockPath);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
      }
    }
  }
  throw new Error(`Could not acquire browser run lock after repeated concurrent changes: ${resolvedLockPath}`);
}

/**
 * A process's command line as the system reports it. It is how the launcher
 * tells a Chrome it started from any other process, everywhere it must: the
 * DevTools endpoint's browser process at a launch and at a reconnect
 * (`verifyEndpointOwnership`), a saved Chrome after a restart
 * (`chromeRecordRunning`), the owner of a profile's SingletonLock on Linux
 * (`profileLock`), and a GPU process that macOS held and that outlived its
 * Chrome. A PID alone proves nothing: a container restarted with its
 * volume gives its processes the PIDs of its last run, and a Mac's restart
 * hands out old PIDs again.
 *
 * On Linux it comes from `/proc/<pid>/cmdline`, which needs no tool such as
 * `ps`: the exact arguments, unless Chrome rewrote its
 * title, to the real path of its binary and its arguments joined by spaces
 * (`linuxProcessTitle`). On macOS it is what `ps -ww -o command=` prints, the
 * arguments joined by spaces. In a joined line an argument counts only whole.
 * On Windows it is the command line the process was started with, read back
 * into its arguments, and its executable.
 * Not Chrome's own `SystemInfo.getInfo`, which answers only once Chrome's GPU
 * process has started.
 */
export type ProcessCommand = {
  /** The command as one line, for the check of automation flags. */
  readonly line: string;
  /** Whether it runs `executable`, the path a launch started. */
  runs(executable: string): boolean;
  /** Whether one of its arguments is exactly `argument`. */
  has(argument: string): boolean;
};

/** A process's exact arguments (Linux). */
function argumentsCommand(args: string[]): ProcessCommand {
  return { line: args.join(" "), runs: (executable) => args[0] === executable, has: (argument) => args.includes(argument) };
}

/** A Windows process's arguments and executable: it runs a path when its
 * executable or its first argument is that file, whatever the case. */
function windowsCommand(args: string[], image: string | undefined): ProcessCommand {
  return {
    line: args.join(" "),
    runs: (executable) => (!!image && sameWindowsPath(image, executable)) || (!!args[0] && sameWindowsPath(args[0], executable)),
    has: (argument) => args.includes(argument),
  };
}

/** A command line whose arguments are joined by spaces: macOS's `ps`, and
 * Chrome's own title on Linux, which names its binary (`runs`). */
function lineCommand(line: string, runs: (executable: string) => boolean = (executable) => line === executable || line.startsWith(`${executable} `)): ProcessCommand {
  return {
    line,
    runs,
    has: (argument) => line === argument || line.startsWith(`${argument} `) || line.endsWith(` ${argument}`) || line.includes(` ${argument} `),
  };
}

/** One field of process `pid` as macOS's `ps` reports it, or undefined when
 * no process has that PID: `command`, its executable and arguments joined by
 * spaces, `comm`, its executable's path, or `time`, the CPU time it used.
 * Throws when `ps` fails. It answers within milliseconds, so it runs
 * synchronously, as the checks before a start need. */
function psField(pid: number, field: "command" | "comm" | "time"): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const result = spawnSync("/bin/ps", ["-ww", "-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", timeout: SYSTEM_TOOL_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const text = (result.stdout ?? "").trim();
  // ps exits with status 1, and prints nothing, when no process has the PID.
  if (result.status === 1 && !text) return undefined;
  if (result.error || result.status !== 0)
    throw new Error(`Could not read process ${pid} with ps: ${result.error?.message ?? (result.signal ? `ps ended by ${result.signal}` : `ps exited with status ${result.status}`)}`);
  return text || undefined;
}

/** The command line of process `pid`, or undefined when no process (of this
 * user's, on Linux) has that PID. Throws when it cannot be told, such as
 * without a procfs or when `ps` fails: a caller then decides nothing from it. */
function processCommand(pid: number, platform: NodeJS.Platform = process.platform): ProcessCommand | undefined {
  if (platform === "linux") {
    const args = linuxProcessArguments(pid);
    if (!args) return undefined;
    const binary = linuxProcessExecutable(pid);
    const title = linuxProcessTitle(args, binary);
    // Chrome's title names its binary, not the wrapper a launch started.
    if (title !== undefined && binary !== undefined) return lineCommand(title, (executable) => startsBinary(executable, binary));
    return argumentsCommand(args);
  }
  if (platform === "win32") {
    const found = windowsProcessArguments(pid);
    return found ? windowsCommand(found.args, found.image) : undefined;
  }
  const line = psField(pid, "command");
  return line ? lineCommand(line) : undefined;
}

/** Whether `command` is a Chrome that a launch started: it runs `chromePath`
 * and holds each of the launch's arguments, or of its identity arguments
 * (`chromeIdentityArgs`), whole. */
function isLaunchedChrome(command: ProcessCommand, chromePath: string, launchArgs: string[]): boolean {
  return command.runs(chromePath) && launchArgs.every((argument) => command.has(argument));
}

/** The owner Chrome wrote into a profile's `SingletonLock` link: its target
 * is `<host name>-<PID>`. */
function singletonLockOwner(profilePath: string): { description: string; pid?: number; host?: string } | undefined {
  const singletonLockPath = path.join(profilePath, "SingletonLock");
  let target: string;
  try {
    target = fs.readlinkSync(singletonLockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { description: singletonLockPath };
  }
  const match = /^(.*)-(\d+)$/.exec(target);
  const pid = match ? Number(match[2]) : undefined;
  return { description: target, pid: Number.isSafeInteger(pid) ? pid : undefined, host: match?.[1] || undefined };
}

/**
 * Whether a Chrome holds a profile, by the profile's SingletonLock. A lock
 * that cannot be read holds it. On macOS a lock holds it while any process
 * has its PID. On Linux a PID proves nothing: a
 * container restarted with its volume reuses PIDs, and the one a stale lock
 * names may even be another of this client's Chromes, which Chrome itself
 * would then signal. There a lock holds the profile only while the process
 * with its PID runs Chrome on this profile (its command line says so,
 * `processCommand`), and a lock written on another machine (another host
 * name) is `other_host`: Chrome would ask whether to unlock it, in a window
 * no one sees on a server. A command line that cannot be read keeps the lock.
 * Windows holds a profile by its open `lockfile` instead (windowsProfileLock).
 */
type ProfileLock = { state: "free" } | { state: "stale" } | { state: "in_use"; owner: string } | { state: "other_host"; host: string; pid?: number };

function profileLock(profilePath: string, platform: NodeJS.Platform = process.platform): ProfileLock {
  if (platform === "win32") return windowsProfileLock(profilePath);
  const owner = singletonLockOwner(profilePath);
  if (!owner) return { state: "free" };
  if (owner.pid === undefined) return { state: "in_use", owner: owner.description };
  if (platform === "linux" && owner.host !== undefined && owner.host !== os.hostname()) return { state: "other_host", host: owner.host, pid: owner.pid };
  if (!isProcessAlive(owner.pid)) return { state: "stale" };
  if (platform === "linux") {
    let command: ProcessCommand | undefined;
    try {
      command = processCommand(owner.pid, platform);
    } catch {
      return { state: "in_use", owner: `PID ${owner.pid}` };
    }
    if (!command?.has(`--user-data-dir=${path.resolve(profilePath)}`)) return { state: "stale" };
  }
  return { state: "in_use", owner: `PID ${owner.pid}` };
}

function profileLockError(profilePath: string, lock: ProfileLock): Error | undefined {
  if (lock.state === "in_use")
    return new Error(
      `The dedicated Google Chrome profile is already open (${lock.owner}). Quit that Chrome window before starting r5d-browser; it will not attach to or terminate an existing browser.`,
    );
  if (lock.state === "other_host")
    return new Error(
      `Chrome's profile ${profilePath} is locked by a Chrome on another machine, ${lock.host}${lock.pid ? ` (PID ${lock.pid})` : ""}; this machine is ${os.hostname()}. If no Chrome there uses it any more, for example because this browser's container started again under another host name, start the container with its earlier one (docker run --hostname ${lock.host}), or delete ${path.join(profilePath, "SingletonLock")} and start again.`,
    );
  return undefined;
}

/** On Linux, removes the SingletonLock of a profile no Chrome holds any more,
 * with its socket and cookie links, before Chrome starts on it: Chrome would
 * otherwise take a process that reused the lock's PID for its owner. The
 * caller holds the profile's run lock, so no other start races it. */
function clearStaleProfileLock(profilePath: string): void {
  if (process.platform !== "linux" || profileLock(profilePath).state !== "stale") return;
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try {
      fs.unlinkSync(path.join(profilePath, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** Whether the Chrome a saved session record names still runs: the process
 * with its PID must be that Chrome, its command line (`processCommand`)
 * running the record's executable with the record's identity arguments, the
 * launch marker `--r5d-browser-session=<id>` among them. Otherwise a start
 * would try to reconnect to a port nothing listens on, such as after a
 * container's restart, which reuses PIDs, and never start Chrome again. Where
 * the command line cannot be read, a process with the PID counts, and the
 * endpoint's own check decides (`verifyEndpointOwnership`). */
function chromeRecordRunning(record: ChromeSessionRecord, platform: NodeJS.Platform = process.platform): boolean {
  if (!isProcessAlive(record.chromePid)) return false;
  let command: ProcessCommand | undefined;
  try {
    command = processCommand(record.chromePid, platform);
  } catch {
    return true;
  }
  return !!command && isLaunchedChrome(command, record.chromePath, chromeIdentityArgs(record.profilePath, record.debuggingPort, record.sessionId));
}

/** The endpoint in a record that is written right before its Chrome starts.
 * Only Chrome knows its own, and says it once it listens; the start then
 * writes the record anew, with Chrome's PID too. A record that still names
 * this one is of a start that was ended by force. */
const startingEndpoint = (debuggingPort: number): string => `ws://127.0.0.1:${debuggingPort}/devtools/browser/starting`;

const startUnfinished = (record: ChromeSessionRecord): boolean => record.webSocketDebuggerUrl === startingEndpoint(record.debuggingPort);

/** The record of a saved Chrome that still runs, or undefined. Where the
 * record's start never finished, its Chrome is the process that has the
 * launch marker, which is random, among its arguments. */
export function runningChromeRecord(record: ChromeSessionRecord): ChromeSessionRecord | undefined {
  if (!startUnfinished(record)) return chromeRecordRunning(record) ? record : undefined;
  const chromePid = markedChromePid(sessionMarker(record.sessionId));
  return chromePid === undefined ? undefined : { ...record, chromePid };
}

/** The browser process that has `marker` among its arguments; Chrome's other
 * processes name their type. */
function markedChromePid(marker: string): number | undefined {
  const matches = (command: ProcessCommand | undefined) => !!command?.has(marker) && !command.line.includes(" --type=");
  if (process.platform === "darwin") {
    // One ps for all of them.
    const result = spawnSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", timeout: SYSTEM_TOOL_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    for (const line of (result.stdout ?? "").split("\n")) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (match && matches(lineCommand(match[2]!))) return Number(match[1]);
    }
    return undefined;
  }
  const pids = process.platform === "win32" ? windowsProcessIds() : fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number);
  return pids.find((pid) => {
    try {
      return matches(processCommand(pid));
    } catch {
      // Another user's process, or one that ended meanwhile.
      return false;
    }
  });
}

/** A process as one run of macOS's `ps` lists it (`macProcesses`): its start
 * in whole seconds since the epoch. */
export type MacProcess = { pid: number; uid: number; startedAt: number; name: string };

const PS_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Every process on this Mac, from one run of `ps`: its PID, its user's ID,
 * when it started and its name. `lstart` prints the start with `%c`, so `ps`
 * runs in the C locale and in UTC, where it reads `Tue Dec  9 01:01:52 2026`.
 * `ucomm` is the name the kernel keeps for a process, the file name of the
 * executable it started (at most 16 characters), which the process cannot
 * change. Throws when `ps` fails. */
export function macProcesses(): MacProcess[] {
  const result = spawnSync("/bin/ps", ["-ax", "-o", "pid=,uid=,lstart=,ucomm="], {
    encoding: "utf8",
    timeout: SYSTEM_TOOL_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
  });
  if (result.error || result.status !== 0)
    throw new Error(`Could not list processes with ps: ${result.error?.message ?? (result.signal ? `ps ended by ${result.signal}` : `ps exited with status ${result.status}`)}`);
  const processes: MacProcess[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})\s+(\S.*)$/.exec(line);
    const month = match ? PS_MONTHS.indexOf(match[3]!) : -1;
    if (!match || month < 0) continue;
    processes.push({
      pid: Number(match[1]),
      uid: Number(match[2]),
      startedAt: Date.UTC(Number(match[8]), month, Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7])) / 1000,
      name: match[9]!.trimEnd(),
    });
  }
  return processes;
}

/**
 * Whether the process `chromePid` started before every WindowServer that runs
 * now, so that its windows belonged to a window server that is gone.
 *
 * On a Mac, WindowServer draws every window, and each window belongs to the
 * WindowServer its app is connected to. When WindowServer ends, as when it
 * crashes, macOS ends the login session and launchd starts a new WindowServer.
 * A retained Chrome is launched detached so that it outlives its client
 * (launchPreparedChrome), and so it can outlive that login session too: after
 * WindowServer crashes, the next `otti-browser start` can reconnect to a
 * Chrome that still answers DevTools and lists its tabs, but draws nowhere:
 * no window on any screen, and every screenshot times out. A start the user
 * makes closes such a Chrome and starts it again instead
 * (`closeLeftoverChrome`).
 *
 * Start times, not windows: whether the process owns windows of the current
 * WindowServer (CGWindowListCopyWindowInfo) would need CoreGraphics through
 * FFI and a WindowServer connection of the client's own, which a client
 * started over SSH lacks, and could not tell a leftover from a session's
 * Chrome that has no window yet (`--no-startup-window`). The start times
 * need one `ps`, and windows that are minimized or on another Space do not
 * change them. A reconnect after the client restarts (an update's restart,
 * Ctrl+C and start again) finds the same WindowServer, older than its Chrome.
 * An ordinary logout keeps WindowServer running on current macOS, and Chrome
 * quits with the login session then, so that leaves no Chrome to tell.
 *
 * `ps` reports starts in whole seconds, so a WindowServer that started in the
 * same second as Chrome counts as older. A WindowServer is a process named
 * WindowServer of another user than the client's (macOS runs it as
 * _windowserver), so no process of the client's own user can pass for one.
 * Without a WindowServer, or without the process, nothing can be told: false.
 */
export function chromePredatesWindowServers(chromePid: number, processes: MacProcess[], ownUid = process.getuid?.()): boolean {
  const chrome = processes.find((entry) => entry.pid === chromePid);
  const windowServers = processes.filter((entry) => entry.name === "WindowServer" && entry.uid !== ownUid);
  return !!chrome && windowServers.length > 0 && windowServers.every((server) => server.startedAt > chrome.startedAt);
}

/**
 * Whether this client, which the update launcher started
 * (`launchedByUpdater`), is an update's restart: it started more than
 * UPDATE_RESTART_LAUNCHER_AGE_S after its launcher.
 *
 * The update launcher (`runUpdatingClient`) is the process `otti-browser
 * start` runs from the install on the user's PATH, and automatic updates never
 * replace it, only the clients it starts. It starts its first client within
 * seconds of its own start, and another only after a client exits for an
 * update (the browser has no life vest that restarts a client that crashed).
 * So the launcher's age tells an update's restart from the user's start
 * whatever release the launcher runs. A marker the launcher sets
 * (`R5D_CLIENT_UPDATE_RESTARTED`) could not: a launcher installed from an
 * older release sets none, so under such a launcher an update's restart would
 * count as the user's start, and could replace a leftover with nobody at the
 * Mac, or end the client when that failed.
 *
 * An update that lands within that time of the user's start counts as that
 * start, which the user has just made. The launcher is this process's parent,
 * since it starts every client itself; both start times come from the `ps`
 * run of the leftover check, in whole seconds. Without either of them nothing
 * can be told, and the client counts as an update's restart: it reconnects,
 * as before, rather than bring windows to the front unasked.
 */
export function startedByUpdateRestart(processes: MacProcess[], self = process.pid, launcher = process.ppid): boolean {
  const client = processes.find((entry) => entry.pid === self);
  const parent = processes.find((entry) => entry.pid === launcher);
  if (!client || !parent) return true;
  return client.startedAt - parent.startedAt > UPDATE_RESTART_LAUNCHER_AGE_S;
}

/** Whether this start replaces the retained Chrome a record names instead of
 * reconnecting to it: one left over from an earlier window server
 * (`chromePredatesWindowServers`), at a start the user made, not at an
 * update's restart (`startedByUpdateRestart`). Only macOS has WindowServer:
 * on Linux and Windows, and when `ps` fails, a retained Chrome is reconnected
 * as before. */
function replacesLeftover(record: ChromeSessionRecord, launchedByUpdater: boolean, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  let processes: MacProcess[];
  try {
    processes = macProcesses();
  } catch {
    return false;
  }
  if (!chromePredatesWindowServers(record.chromePid, processes)) return false;
  return !(launchedByUpdater && startedByUpdateRestart(processes));
}

/** Whether Chrome runs with the user's own profile on macOS. While it does,
 * Chrome holds a `SingletonLock` link in that profile's directory; a link left
 * by a Chrome that is gone names a dead process. A lock that cannot be read
 * counts as running: the tip this feeds should not be shown on a guess. */
export function userChromeIsRunning(homeDirectory = os.homedir()): boolean {
  const owner = singletonLockOwner(path.join(homeDirectory, "Library", "Application Support", "Google", "Chrome"));
  if (!owner) return false;
  return owner.pid === undefined || isProcessAlive(owner.pid);
}

/** What the terminal says when r5d-browser's Chrome starts while the user's
 * own is closed, on macOS: the Dock's Chrome is a single app there. */
export const USER_CHROME_DOCK_TIP =
  "Chrome's icon in the Dock, in Applications and in Spotlight now brings up r5d-browser's Chrome, not yours. To open your own Chrome, run: open -na \"Google Chrome\"";

export function assertChromeProfileAvailable(profilePath: string): void {
  const error = profileLockError(profilePath, profileLock(profilePath));
  if (error) throw error;
}

/** Chrome's password manager warns in a window of its own over the tab when a
 * password just used appears in a data breach. That window holds every click
 * and key for the tab, an agent's included, until someone answers it on the
 * Mac, and no remote takeover shows it. So the
 * profiles r5d-browser runs warn about none: `profile.password_manager_leak_detection`
 * is set off in each one's Preferences before Chrome starts. Chrome still
 * offers to save passwords. A Chrome already running keeps its setting until
 * it starts again, since it writes its preferences back. Best effort: a
 * Preferences file it cannot read or write is left as it is. */
export function turnOffPasswordLeakWarnings(profilePath: string): void {
  for (const name of profileDirectories(profilePath)) {
    try {
      turnOffPasswordLeakWarning(path.join(profilePath, name, "Preferences"));
    } catch {
      // Chrome starts with the file as it is.
    }
  }
}

/** Gives the profile its look before Chrome opens it (window-theme.ts). Best
 * effort, as what follows: a profile it cannot write keeps the look it has. */
function givesLook(profilePath: string, theme: WindowTheme, colorFirst: boolean): boolean {
  try {
    return prepareWindowTheme(profilePath, theme, { colorFirst });
  } catch {
    return false;
  }
}

/** The directories of a Chrome profile's profiles that have preferences:
 * `Default`, and `Profile <n>` for each one added in Chrome. */
function profileDirectories(profilePath: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(profilePath).filter((name) => /^Profile \d+$/.test(name) && fs.existsSync(path.join(profilePath, name, "Preferences")));
  } catch {
    names = [];
  }
  return ["Default", ...names];
}

function turnOffPasswordLeakWarning(file: string): void {
  // Chrome replaces a file it cannot read; nothing there to keep.
  const preferences = readPreferences(file);
  if (!preferences) return;
  const profile = jsonObject(preferences.profile) ?? {};
  if (profile.password_manager_leak_detection === false) return;
  preferences.profile = { ...profile, password_manager_leak_detection: false };
  writePreferences(file, preferences);
}

/**
 * Chrome reopens the last session with `--restore-last-session` only after an
 * exit it recorded as clean. After a crash it opens a new window and asks
 * "Restore pages?" instead, since a session that crashed Chrome could crash
 * it again (`IS_POST_CRASH_LAUNCH` in Chromium's
 * startup_browser_creator_impl.cc). It keeps that record in each profile's
 * Preferences as `profile.exit_type`: "Crashed" from its start until it
 * quits, then "Normal", or "SessionEnded" when it saved its state because
 * the login session ended (SIGTERM on macOS since Chrome 154). A Chrome left
 * over from an earlier window server that had to be killed, or that crashed
 * while it closed, leaves "Crashed" behind although that exit was this
 * client's doing and its session is intact. So only there, once that Chrome
 * is gone and under the run lock, "Crashed" becomes "SessionEnded"; nothing
 * else in the file changes, and a profile without that record is left alone.
 * Returns whether a profile still says "Crashed", one whose Preferences could
 * not be written: Chrome asks before it reopens that one's tabs.
 */
function recordLeftoverExitAsSessionEnd(profilePath: string): boolean {
  let stillCrashed = false;
  for (const name of profileDirectories(profilePath)) {
    const file = path.join(profilePath, name, "Preferences");
    let preferences: unknown;
    try {
      preferences = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // None, or one Chrome replaces: no crash is recorded there.
      continue;
    }
    if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) continue;
    const profile = (preferences as Record<string, unknown>).profile;
    if (!profile || typeof profile !== "object" || Array.isArray(profile) || (profile as Record<string, unknown>).exit_type !== "Crashed") continue;
    try {
      writePreferences(file, { ...(preferences as Record<string, unknown>), profile: { ...(profile as Record<string, unknown>), exit_type: "SessionEnded" } });
    } catch {
      stillCrashed = true;
    }
  }
  return stillCrashed;
}

/** Only identity-bearing arguments are required when reconnecting. Launch
 * feature defaults may change while the retained Chrome keeps running. */
function chromeIdentityArgs(profilePath: string, debuggingPort: number, sessionId?: string): string[] {
  if (!Number.isInteger(debuggingPort) || debuggingPort < 1 || debuggingPort > 65_535) {
    throw new Error(`Invalid Chrome debugging port: ${debuggingPort}`);
  }
  return [
    `--user-data-dir=${path.resolve(profilePath)}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${debuggingPort}`,
    ...(sessionId ? [sessionMarker(sessionId)] : []),
  ];
}

/** The launch marker, by which a Chrome that this client launched is told from any other. */
const sessionMarker = (sessionId: string): string => `--r5d-browser-session=${sessionId}`;

export function buildChromeLaunchArgs(
  profilePath: string,
  debuggingPort: number,
  sessionId?: string,
  options: { background?: boolean; platform?: NodeJS.Platform; smallSharedMemory?: boolean } = {},
): string[] {
  return [
    ...chromeIdentityArgs(profilePath, debuggingPort, sessionId),
    // chrome://flags/#enable-webmcp-testing maps to this feature. Unlike
    // --enable-automation or a zero debugging port, it does not mark webdriver.
    "--enable-features=WebMCPTesting",
    // PdfGetSaveDataInBlocks: the PDF viewer's Download then saves the PDF
    // through Chrome's downloads, which the client captures, never through a
    // save-file dialog that only a person at the Mac can answer.
    // DestroyProfileOnBrowserClose: on macOS, closing Chrome's last window
    // leaves the process running while unloading its default Profile, so
    // DevTools' GetDefaultBrowserContext() returns null, dropping the download
    // handler and making connecting fail on Browser.setDownloadBehavior.
    // MacAppCodeSignClone: on macOS, Chrome links its program file into a
    // temporary folder at each start, for updates while it runs. macOS takes
    // that for changing an app, and warns the user (App Management) in the name
    // of the app that this client runs in, such as a terminal.
    "--disable-features=PdfGetSaveDataInBlocks,DestroyProfileOnBrowserClose,MacAppCodeSignClone",
    // Back and forward load the page again. Playwright cannot work with a page
    // Chrome kept and shows again: it hears of no loading, so waits for the
    // page run out, and it finds none of the page's iframes. Playwright starts
    // its own browsers with this as well.
    "--disable-back-forward-cache",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    // Chrome's own session restore also covers the first upgrade from an older
    // CLI that closed Chrome on exit. Reconnects never execute this launch path.
    // It also keeps session cookies (no expiry) across a quit and restart.
    ...(sessionId ? ["--restore-last-session"] : ["--new-window", "about:blank"]),
    // No window at start, so none comes in front of the user. Tabs then
    // open in background windows (open-tab.ts); the session cookies stay.
    ...(options.background ? ["--no-startup-window"] : []),
    // Linux: no desktop keyring, and /tmp for a small /dev/shm (linux-chrome.ts).
    ...((options.platform ?? process.platform) === "linux" ? linuxChromeArgs({ smallSharedMemory: !!options.smallSharedMemory }) : []),
  ];
}

export function validateDebuggerWebSocketUrl(webSocketDebuggerUrl: string, debuggingPort: number): string {
  let parsed: URL;
  try {
    parsed = new URL(webSocketDebuggerUrl);
  } catch {
    throw new DebuggerPortCollisionError("Chrome returned an invalid DevTools WebSocket URL.");
  }
  if (
    parsed.protocol !== "ws:" ||
    parsed.hostname !== "127.0.0.1" ||
    Number(parsed.port) !== debuggingPort ||
    !/^\/devtools\/browser\/[^/]+$/.test(parsed.pathname) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new DebuggerPortCollisionError(`Refusing unexpected DevTools WebSocket endpoint: ${webSocketDebuggerUrl}`);
  }
  return parsed.toString();
}

async function allocateLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not allocate a loopback debugging port.");
  }
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

async function readDebuggerVersion(debuggingPort: number): Promise<DebuggerVersion | undefined> {
  return await new Promise<DebuggerVersion | undefined>((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port: debuggingPort, path: "/json/version", timeout: 500 }, (response) => {
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.byteLength;
        if (length > 1024 * 1024) {
          request.destroy(new DebuggerPortCollisionError("DevTools version response exceeded 1 MiB."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (response.statusCode !== 200) {
          reject(new DebuggerPortCollisionError(`Unexpected response on Chrome debugging port: HTTP ${response.statusCode ?? "unknown"}.`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as DebuggerVersion);
        } catch {
          reject(new DebuggerPortCollisionError("Unexpected non-JSON response on Chrome debugging port."));
        }
      });
    });
    request.once("timeout", () => request.destroy());
    request.once("error", (error: NodeJS.ErrnoException) => {
      if (
        error.code === "ECONNREFUSED" ||
        error.code === "ECONNRESET" ||
        error.code === "ETIMEDOUT" ||
        error.message === "socket hang up"
      ) {
        resolve(undefined);
      } else {
        reject(error);
      }
    });
  });
}

async function waitForDebuggerEndpoint(params: {
  debuggingPort: number;
  exited: Promise<ChromeExit>;
  startupTimeoutMs: number;
  stderr: () => string;
}): Promise<{ webSocketDebuggerUrl: string; version: DebuggerVersion }> {
  let exitResult: ChromeExit | undefined;
  params.exited.then((result) => {
    exitResult = result;
  });
  const startupExitError = () => {
    const detail = params.stderr().trim();
    // What to do about a sandbox or display Chrome could not start (Linux).
    const hint = detail ? chromeStartupHint(detail) : undefined;
    return new ChromeExitedDuringStartupError(
      `Google Chrome exited before its control endpoint became ready (${exitResult?.signal ? `signal ${exitResult.signal}` : `code ${exitResult?.code ?? "unknown"}`})${detail ? `: ${detail}` : "."}${hint ? ` ${hint}` : ""}`,
    );
  };
  const deadline = Date.now() + params.startupTimeoutMs;
  while (Date.now() < deadline) {
    if (exitResult) throw startupExitError();
    const version = await readDebuggerVersion(params.debuggingPort);
    if (version) {
      if (typeof version.webSocketDebuggerUrl !== "string") {
        throw new DebuggerPortCollisionError("Chrome debugging endpoint did not return a WebSocket URL.");
      }
      return {
        webSocketDebuggerUrl: validateDebuggerWebSocketUrl(version.webSocketDebuggerUrl, params.debuggingPort),
        version,
      };
    }
    await sleep(100);
  }
  if (exitResult) throw startupExitError();
  throw new DebuggerPortCollisionError(`Google Chrome control endpoint did not become ready within ${params.startupTimeoutMs} ms.`);
}

class RawCdpConnection implements ConnectOverCDPTransport {
  private nextId = FIRST_RAW_ID;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
  >();
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (data) => {
      let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
      try {
        message = JSON.parse(data.toString()) as typeof message;
      } catch {
        return;
      }
      // Chrome sends only objects; anything else is no CDP message.
      if (!message || typeof message !== "object") return;
      if (typeof message.id !== "number") {
        this.onmessage?.(message);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) {
        // A late answer to a request of its own that already failed: nothing
        // else sent it, so Playwright must never see it.
        if (message.id >= FIRST_RAW_ID && message.id < this.nextId) return;
        this.onmessage?.(message);
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error)
        pending.reject(new Error(typeof message.error.message === "string" ? message.error.message : "CDP request failed."));
      else pending.resolve(message.result);
    });
    const rejectPending = (error: Error) => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    };
    socket.on("error", (error) => rejectPending(error));
    socket.once("close", (_code, reason) => {
      rejectPending(new Error("Chrome DevTools connection closed."));
      this.onclose?.(reason.toString());
    });
  }

  static async connect(endpoint: string, timeoutMs = CDP_REQUEST_TIMEOUT_MS): Promise<RawCdpConnection> {
    const socket = new WebSocket(endpoint);
    // Bun's ws compatibility layer can emit a follow-up error after the
    // one-shot connection rejection has settled.
    socket.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error("Timed out connecting to Chrome DevTools."));
      }, timeoutMs);
      socket.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return new RawCdpConnection(socket);
  }

  send(message: object): void;
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  send(methodOrMessage: string | object, params: Record<string, unknown> = {}, timeoutMs = CDP_REQUEST_TIMEOUT_MS): void | Promise<unknown> {
    if (typeof methodOrMessage !== "string") {
      this.socket.send(JSON.stringify(methodOrMessage));
      return;
    }
    const method = methodOrMessage;
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error);
      });
    });
  }

  async sendBrowserClose(timeoutMs = CDP_REQUEST_TIMEOUT_MS): Promise<void> {
    await Promise.race([
      this.send("Browser.close", {}, timeoutMs).then(() => undefined),
      new Promise<void>((resolve) => this.socket.once("close", () => resolve())),
    ]);
  }

  close(): void {
    if (this.socket.readyState !== WebSocket.CLOSED) this.socket.terminate();
  }
}

/** Connecting timed out while open tabs did not answer. */
class BlockedChromeConnectionError extends Error {
  constructor(
    readonly tabs: GatedTab[],
    options?: ErrorOptions,
  ) {
    super(`Connecting to Chrome timed out. ${blockingTabsSentence(tabs)}`, options);
  }
}

/** Names the tabs a connection waited for, so the user knows what to close. */
function blockingTabsSentence(tabs: GatedTab[]): string {
  const named = tabs.map((tab) => `"${tab.title || "Untitled"}" (${tab.url || "no address"})`).join(", ");
  return tabs.length === 1 ? `This tab did not answer: ${named}.` : `These tabs did not answer: ${named}.`;
}

function isConnectionTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || /Timeout.*exceeded|Timed out/.test(error.message));
}

/** Chrome returns this from `Browser.setDownloadBehavior` (without a
 * `browserContextId`), which the gate sends as the client connects and names
 * in its error, when all windows were closed on macOS and Chrome's
 * `DestroyProfileOnBrowserClose` unloaded the default profile so
 * `GetDefaultBrowserContext()` returns null. */
export function isUnloadedDefaultContextError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /Browser\.setDownloadBehavior/.test(error.message) &&
    /Browser context management is not supported/.test(error.message)
  );
}

/** Connects Playwright through an UnresponsiveTabGate, so that no open tab
 * holds the connection, whether it stopped answering before or while the
 * client connects, and no message from Chrome ends the client. A connection
 * that still times out names the tabs it was waiting for.
 *
 * Without Playwright's defaults (`noDefaults`): this is the user's own
 * Chrome, and they would emulate light mode, no motion or contrast
 * preference and no forced colors on every page while the client is
 * connected, whatever the user's appearance and accessibility settings say.
 * Pages, and what agents read and screenshot of them, follow those settings
 * instead. The gate applies the two defaults the client relies on: focus
 * emulation, so that a tab in the background takes focus and keys, and
 * downloads saved to Playwright's artifacts directory with their events,
 * which Playwright's download handling reads. */
async function connectThroughGate(
  transport: ConnectOverCDPTransport,
  options: ConnectOverCDPOptions & { artifactsDir: string },
  listener?: GateListener,
): Promise<{ browser: Browser; gate: UnresponsiveTabGate }> {
  const gate = new UnresponsiveTabGate(transport, { emulateFocus: true, downloadsPath: path.resolve(options.artifactsDir) });
  if (listener) gate.listen(listener);
  try {
    const browser = await chromium.connectOverCDP(gate, { ...options, noDefaults: true });
    await gate.downloadsReady;
    return { browser, gate };
  } catch (error) {
    const tabs = gate.blockingTabs();
    if (tabs.length && isConnectionTimeout(error)) throw new BlockedChromeConnectionError(tabs, { cause: error });
    throw error;
  } finally {
    gate.settle();
  }
}

/** Reconnect automation to the Chrome this client verified at startup, for
 * example after an action deadline. A tab stuck in a script or behind a
 * JavaScript dialog cannot hold the connection. `listener` hears
 * what the new connection's gate reports. If Chrome unloaded its
 * default profile after all windows were closed on macOS, a minimized
 * background target reloads the profile before retrying the connection. */
export async function connectRetainedChrome(
  webSocketDebuggerUrl: string,
  options: { timeout: number; artifactsDir: string; listener?: GateListener },
): Promise<Browser> {
  const { listener, ...connect } = options;
  const connectOnce = async (wakeProfile: boolean): Promise<Browser> => {
    const transport = await RawCdpConnection.connect(webSocketDebuggerUrl);
    try {
      if (wakeProfile) {
        await transport.send(
          "Target.createTarget",
          {
            url: "about:blank",
            newWindow: true,
            ...(process.platform === "win32" ? {} : { windowState: "minimized" }),
            background: true,
          },
          Math.min(options.timeout, PROCESS_INFO_TIMEOUT_MS),
        );
      }
      return (await connectThroughGate(transport, { ...connect, isLocal: true }, listener)).browser;
    } catch (error) {
      transport.close();
      throw error;
    }
  };
  try {
    return await connectOnce(false);
  } catch (error) {
    if (!isUnloadedDefaultContextError(error)) throw error;
    return await connectOnce(true);
  }
}

type ChromeProcessInfo = { type?: unknown; id?: unknown; cpuTime?: unknown };

export function validateEndpointOwnership(params: {
  chromePid: number;
  chromePath: string;
  launchArgs: string[];
  processInfo: ChromeProcessInfo[] | undefined;
  product: unknown;
  /** The command line of `chromePid` as the system reports it
   * (`processCommand`); undefined when no process has that PID. */
  command: ProcessCommand | undefined;
}): string {
  const browserProcess = params.processInfo?.find((processInfo) => processInfo.type === "browser");
  if (!browserProcess || Number(browserProcess.id) !== params.chromePid) {
    throw new DebuggerPortCollisionError("The DevTools endpoint belongs to a different browser process.");
  }
  if (typeof params.product !== "string" || !params.product) throw new Error("Chrome did not report its version.");
  if (!params.command) throw new DebuggerPortCollisionError(`Chrome's browser process (PID ${params.chromePid}) is gone.`);
  if (!isLaunchedChrome(params.command, params.chromePath, params.launchArgs)) {
    throw new DebuggerPortCollisionError("The DevTools process command line does not match the Chrome process launched by r5d-browser.");
  }
  for (const forbidden of ["--enable-automation", "--remote-debugging-pipe", "--remote-debugging-port=0", "AutomationControlled"]) {
    if (params.command.line.includes(forbidden)) throw new Error(`Chrome unexpectedly started with forbidden automation flag ${forbidden}.`);
  }
  return params.product;
}

/** Whether the DevTools endpoint is the Chrome this client launched: it must
 * report `chromePid` as its browser process, and that process's command line,
 * as the system reports it (`processCommand`), must be the launch's. Not the
 * command line of Chrome's SystemInfo.getInfo: Chrome answers that only once
 * its GPU process reported the GPU, which never happens while macOS holds
 * that process, and after 30 s of waiting Chrome crashes. */
async function verifyEndpointOwnership(params: {
  webSocketDebuggerUrl: string;
  chromePid: number;
  chromePath: string;
  launchArgs: string[];
}): Promise<{ chromeProduct: string; transport: RawCdpConnection }> {
  const cdp = await RawCdpConnection.connect(params.webSocketDebuggerUrl);
  try {
    const processResult = (await cdp.send("SystemInfo.getProcessInfo", {}, PROCESS_INFO_TIMEOUT_MS)) as { processInfo?: ChromeProcessInfo[] };
    const version = (await cdp.send("Browser.getVersion")) as { product?: unknown };
    const chromeProduct = validateEndpointOwnership({
      chromePid: params.chromePid,
      chromePath: params.chromePath,
      launchArgs: params.launchArgs,
      processInfo: processResult.processInfo,
      product: version.product,
      command: processCommand(params.chromePid),
    });
    return { chromeProduct, transport: cdp };
  } catch (error) {
    cdp.close();
    throw error;
  }
}

/** The mark macOS gives a file downloaded from the Internet, and Homebrew
 * Cask gives the apps it installs: its flags and who downloaded it. */
type Quarantine = { flags: number; agent?: string };

/** Set once someone allowed the app to open. */
const QUARANTINE_USER_APPROVED = 0x40;

/** Reads a `com.apple.quarantine` value, `<flags>;<time>;<agent>;<id>`, whose
 * agent escapes characters as `\xHH`. */
function parseQuarantine(value: string): Quarantine | undefined {
  const [flags, , agent] = value.trim().split(";");
  if (!flags || !/^[0-9a-f]{1,8}$/i.test(flags)) return undefined;
  const name = agent?.replace(/\\x([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).trim();
  return { flags: Number.parseInt(flags, 16), ...(name ? { agent: name } : {}) };
}

async function quarantineOf(file: string): Promise<Quarantine | undefined> {
  return await new Promise<Quarantine | undefined>((resolve) => {
    // xattr fails for a file without the attribute.
    execFile("/usr/bin/xattr", ["-p", "com.apple.quarantine", file], { timeout: SYSTEM_TOOL_TIMEOUT_MS }, (error, stdout) =>
      resolve(error ? undefined : parseQuarantine(String(stdout))),
    );
  });
}

/** `psField`, or undefined when `ps` fails: for what only informs a message
 * or a wait that goes on. */
function psFieldIfAny(pid: number, field: "comm" | "time"): string | undefined {
  try {
    return psField(pid, field);
  } catch {
    return undefined;
  }
}

/** Chrome's GPU process and whether it has run yet: one that macOS holds
 * before it starts has used no CPU time. Chrome counts the time of its
 * processes itself; `ps` counts it where Chrome reports none. */
function gpuProcessState(processInfo: ChromeProcessInfo[] | undefined): { pid: number; running: boolean } | undefined {
  const entries = (processInfo ?? []).filter((entry) => entry.type === "GPU" && Number.isSafeInteger(Number(entry.id)) && Number(entry.id) > 0);
  const reported = entries.find((entry) => typeof entry.cpuTime === "number" && entry.cpuTime > 0);
  if (reported) return { pid: Number(reported.id), running: true };
  for (const entry of entries) {
    const time = psFieldIfAny(Number(entry.id), "time");
    if (time && /[1-9]/.test(time)) return { pid: Number(entry.id), running: true };
  }
  return entries[0] ? { pid: Number(entries[0].id), running: false } : undefined;
}

/** The app whose GPU process macOS has not started, and its quarantine mark
 * while nobody has allowed it to open. macOS checks the GPU process's own
 * executable, a helper app inside Chrome's. */
type HeldApp = { name: string; quarantine?: Quarantine };

async function heldApp(gpuPid: number | undefined, chromePath: string): Promise<HeldApp> {
  const appPath = chromeAppPath(chromePath);
  const executable = (gpuPid === undefined ? undefined : psFieldIfAny(gpuPid, "comm")) ?? chromePath;
  const quarantine = await quarantineOf(executable);
  return {
    name: appPath ? path.basename(appPath, ".app") : "Google Chrome",
    ...(quarantine && !(quarantine.flags & QUARANTINE_USER_APPROVED) ? { quarantine } : {}),
  };
}

function gpuProcessNotice(app: HeldApp): string {
  const waiting = "Waiting for macOS to start Chrome's GPU process, which Chrome needs to draw pages.";
  if (!app.quarantine) return waiting;
  return `${waiting} If macOS asks whether to open “${app.name}”, an app downloaded from the Internet, click Open on this Mac's screen: macOS holds the process until someone answers.`;
}

function gpuProcessFailure(gpuPid: number | undefined, app: HeldApp): string {
  const seconds = GPU_PROCESS_TIMEOUT_MS / 1000;
  if (gpuPid === undefined)
    return `${app.name} did not start its GPU process within ${seconds} seconds, so it cannot draw pages or take screenshots. Try again; if it fails again, check that ${app.name} shows pages when you open it yourself.`;
  const held = `macOS did not start Chrome's GPU process (PID ${gpuPid}) within ${seconds} seconds, so Chrome cannot draw pages or take screenshots.`;
  if (!app.quarantine)
    return `${held} Look on this Mac's screen for a question from macOS about “${app.name}”, and check for security software that holds new processes, then try again.`;
  // Removing the quarantine attribute releases nothing once macOS asked: only an answer does.
  return `${held} “${app.name}” was downloaded from the Internet${app.quarantine.agent ? ` (by ${app.quarantine.agent})` : ""} and nobody has allowed it to open yet, so macOS holds the process until someone answers, on this Mac's screen, whether to open it. Click Open there (on a Mac you are not at, through Screen Sharing or the virtual machine's window), then try again.`;
}

/** Whether a start waits for Chrome's GPU process: only where the
 * system can hold that process before it runs, which macOS does (above). On
 * Linux nothing holds a process before its first instruction, and Chrome whose
 * GPU process fails falls back to drawing in software, or exits, which the
 * start reports. */
function gpuProcessCanBeHeld(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

/** Waits until the Chrome this start launched runs its GPU process, where
 * Chrome draws pages and takes screenshots. Started by another
 * program, as here, Chrome starts its GPU process as a program of its own in
 * macOS's eyes, so macOS checks it as it checks an app someone opens: one
 * from a Chrome downloaded from the Internet that nobody allowed to open yet
 * waits until someone answers, on the Mac's screen, whether to open it.
 * Chrome answers DevTools and runs pages' scripts meanwhile, but draws
 * nothing. */
async function waitForGpuProcess(
  cdp: RawCdpConnection,
  chromePath: string,
  onNotice?: (message: string) => void,
  onHeld?: (gpuPid: number | undefined) => void,
): Promise<void> {
  const started = Date.now();
  let noticed = false;
  for (;;) {
    const result = (await cdp.send("SystemInfo.getProcessInfo", {}, PROCESS_INFO_TIMEOUT_MS)) as { processInfo?: ChromeProcessInfo[] };
    const gpu = gpuProcessState(result.processInfo);
    onHeld?.(gpu?.running ? undefined : gpu?.pid);
    if (gpu?.running) return;
    const waited = Date.now() - started;
    if (waited >= GPU_PROCESS_TIMEOUT_MS) throw new Error(gpuProcessFailure(gpu?.pid, await heldApp(gpu?.pid, chromePath)));
    if (onNotice && !noticed && waited >= GPU_PROCESS_NOTICE_MS) {
      noticed = true;
      const notice = gpuProcessNotice(await heldApp(gpu?.pid, chromePath));
      try {
        onNotice(notice);
      } catch {
        // Reporting never decides a start.
      }
    }
    await sleep(GPU_PROCESS_POLL_MS);
  }
}

/** A GPU process that macOS held does not notice its Chrome quit, and would
 * stay behind: it is ended once its Chrome is gone, if its command
 * line (`processCommand`) still shows it as this profile's. */
function endLeftoverGpuProcess(pid: number, profilePath: string): void {
  let command: ProcessCommand | undefined;
  try {
    command = processCommand(pid);
  } catch {
    return;
  }
  if (!command?.has("--type=gpu-process") || !command.has(`--user-data-dir=${path.resolve(profilePath)}`)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended meanwhile.
  }
}

/** Chrome's own messages that say why it stopped, from the end of its log:
 * the D-Bus complaints of a machine without a desktop session (a container's)
 * are left out, since they say nothing about it. */
function chromeLogTail(logPath: string): string {
  try {
    const fd = fs.openSync(logPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, MAX_DIAGNOSTIC_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      return buffer
        .toString("utf8")
        .split("\n")
        .filter((line) => line.trim() && !/dbus\/(bus|object_proxy)\.cc/.test(line))
        .slice(-12)
        .join("\n");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** A launch's log: emptied, private, and appended to, so that it only ever
 * holds this Chrome's messages. Returns the descriptor Chrome inherits. */
function openChromeLog(logPath: string): number {
  const fd = fs.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  fs.fchmodSync(fd, 0o600);
  return fd;
}

function observeChild(child: ChildProcess, logPath?: string): { exited: Promise<ChromeExit>; stderr: () => string } {
  let diagnostics = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    diagnostics += chunk.toString();
    if (Buffer.byteLength(diagnostics) > MAX_DIAGNOSTIC_BYTES) diagnostics = diagnostics.slice(-MAX_DIAGNOSTIC_BYTES);
  });
  const exited = new Promise<ChromeExit>((resolve) => {
    let settled = false;
    const finish = (result: ChromeExit) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("exit", (code, signal) => finish({ code, signal }));
    child.once("error", (error) => {
      diagnostics += `${diagnostics ? "\n" : ""}${error.message}`;
      finish({ code: null, signal: null });
    });
  });
  // A detached Chrome writes to its log, not to a pipe (launchPreparedChrome).
  return { exited, stderr: () => [diagnostics.trim(), logPath ? chromeLogTail(logPath) : ""].filter(Boolean).join("\n") };
}

async function waitForExit(exited: Promise<ChromeExit>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(100);
  }
  return !isProcessAlive(pid);
}

/** The exit of a Chrome that an earlier start launched, which only its PID
 * tells. The watch never keeps the client running. */
function watchPidExit(pid: number): { exited: Promise<ChromeExit>; end(): void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  const exited = new Promise<ChromeExit>((resolve) => {
    timer = setInterval(() => {
      if (isProcessAlive(pid)) return;
      clearInterval(timer);
      resolve({ code: null, signal: null });
    }, 100);
    timer.unref();
  });
  return { exited, end: () => clearInterval(timer) };
}

export type CloseUnloadedRetainedChromeOutcome = "closed" | "has_pages" | "not_owned" | "did_not_exit";

/** @internal Exported only so unloaded-Chrome close recovery can be unit-tested. */
export function unloadedChromeRestartFailureMessage(
  chromePid: number,
  outcome: Exclude<CloseUnloadedRetainedChromeOutcome, "closed">,
  stillRunning: boolean,
): string {
  const detail =
    outcome === "has_pages"
      ? stillRunning
        ? "it still reported open pages, so it was left running"
        : "it reported open pages before exiting"
      : outcome === "not_owned"
        ? stillRunning
          ? "its debugging endpoint no longer matched the recorded process"
          : "it already exited, and its debugging endpoint no longer matched the recorded process"
        : stillRunning
          ? "it did not exit when asked to close"
          : "it did not exit in time, though it has exited since";
  const nextStep = stillRunning ? "Quit that Chrome and start r5d-browser again." : "Start r5d-browser again.";
  return `The retained Chrome (PID ${chromePid}) has no active browser context and could not be restarted (${detail}). ${nextStep}`;
}

/** Closes a retained Chrome whose default profile was unloaded after all its
 * windows were closed on macOS, only after confirming the endpoint belongs to
 * `chromePid` and holds no open page targets. Never sends a PID-only signal.
 * @internal Exported only so unloaded-Chrome close recovery can be unit-tested. */
export async function closeUnloadedRetainedChrome(
  webSocketDebuggerUrl: string,
  chromePid: number,
  timeoutMs = UNLOADED_CHROME_CLOSE_TIMEOUT_MS,
): Promise<CloseUnloadedRetainedChromeOutcome> {
  let cdp: RawCdpConnection;
  try {
    cdp = await RawCdpConnection.connect(webSocketDebuggerUrl, PROCESS_INFO_TIMEOUT_MS);
  } catch (error) {
    if (!isProcessAlive(chromePid)) return "closed";
    throw error;
  }
  let closeRequested = false;
  try {
    const processResult = (await cdp.send("SystemInfo.getProcessInfo", {}, PROCESS_INFO_TIMEOUT_MS)) as {
      processInfo?: Array<{ type?: unknown; id?: unknown }>;
    };
    const browserProcess = processResult.processInfo?.find((processInfo) => processInfo.type === "browser");
    if (!browserProcess || Number(browserProcess.id) !== chromePid) return "not_owned";
    const targets = (await cdp.send("Target.getTargets", {}, PROCESS_INFO_TIMEOUT_MS)) as {
      targetInfos?: Array<{ type?: unknown }>;
    };
    if (targets.targetInfos?.some((target) => target.type === "page" || target.type === "tab")) return "has_pages";
    closeRequested = true;
    await cdp.sendBrowserClose(PROCESS_INFO_TIMEOUT_MS).catch(() => undefined);
  } catch (error) {
    if (!isProcessAlive(chromePid)) return "closed";
    if (!closeRequested) throw error;
  } finally {
    cdp.close();
  }
  return (await waitForPidExit(chromePid, timeoutMs)) ? "closed" : "did_not_exit";
}

async function requestOwnedBrowserClose(webSocketDebuggerUrl: string, chromePid: number): Promise<boolean> {
  const cdp = await RawCdpConnection.connect(webSocketDebuggerUrl);
  try {
    const processResult = (await cdp.send("SystemInfo.getProcessInfo")) as { processInfo?: Array<{ type?: unknown; id?: unknown }> };
    const browserProcess = processResult.processInfo?.find((processInfo) => processInfo.type === "browser");
    if (!browserProcess || Number(browserProcess.id) !== chromePid) return false;
    await cdp.sendBrowserClose();
    return true;
  } finally {
    cdp.close();
  }
}

/** @internal Exported only so the bounded shutdown failure can be unit-tested. */
export async function terminateOwnedProcess(
  params: {
    child: ChildProcess;
    exited: Promise<ChromeExit>;
    chromePid: number;
    ownedWebSocketDebuggerUrl?: string;
    browser?: Browser;
    stderr?: () => string;
  },
  timeouts: ChromeTerminationTimeouts = {
    gracefulCloseMs: GRACEFUL_CLOSE_TIMEOUT_MS,
    terminateMs: TERMINATE_TIMEOUT_MS,
  },
): Promise<void> {
  if (params.child.exitCode !== null || params.child.signalCode !== null) return;
  if (params.browser?.isConnected()) {
    // Do not let an unresponsive CDP transport delay the bounded TERM/KILL fallback.
    void params.browser
      .newBrowserCDPSession()
      .then(async (cdp) => {
        await cdp.send("Browser.close");
      })
      .catch(() => undefined);
    if (await waitForExit(params.exited, timeouts.gracefulCloseMs)) return;
  } else if (params.ownedWebSocketDebuggerUrl) {
    const closeRequested = await requestOwnedBrowserClose(params.ownedWebSocketDebuggerUrl, params.chromePid).catch(() => false);
    if (closeRequested && (await waitForExit(params.exited, timeouts.gracefulCloseMs))) return;
  }
  if (params.child.exitCode === null && params.child.signalCode === null) params.child.kill("SIGTERM");
  if (await waitForExit(params.exited, timeouts.terminateMs)) return;
  if (params.child.exitCode === null && params.child.signalCode === null) params.child.kill("SIGKILL");
  if (await waitForExit(params.exited, timeouts.terminateMs)) return;

  const stderr = params.stderr?.().trim();
  throw new Error(
    `Google Chrome PID ${params.chromePid} did not exit within ${timeouts.terminateMs}ms after SIGKILL; the run lock was retained to protect its profile.${stderr ? ` Chrome stderr:\n${stderr}` : ""}`,
  );
}

function occupiedProfileError(profilePath: string): Error | undefined {
  return profileLockError(profilePath, profileLock(profilePath));
}

/** Whether the Chrome a record names may be signalled: "ours" while its PID
 * runs the record's executable with the record's identity arguments, its
 * random launch marker among them; "gone" once no process has the PID; and
 * "unknown" when the PID's command line cannot be read or is another
 * process's. Only "ours" is ever signalled. A Chrome that just exited can
 * show without its command line until it is reaped, so that is asked again
 * once. */
async function recordedChromeOwnership(record: ChromeSessionRecord): Promise<"ours" | "gone" | "unknown"> {
  const identity = chromeIdentityArgs(record.profilePath, record.debuggingPort, record.sessionId);
  for (let attempt = 0; ; attempt += 1) {
    if (!isProcessAlive(record.chromePid)) return "gone";
    let command: ProcessCommand | undefined;
    try {
      command = processCommand(record.chromePid);
    } catch {
      return "unknown";
    }
    if (!command) return "gone";
    if (isLaunchedChrome(command, record.chromePath, identity)) return "ours";
    if (attempt) return "unknown";
    await sleep(500);
  }
}

/** A Chrome left over from an earlier window server, seen over its DevTools
 * endpoint: the connection, once the endpoint reported the recorded PID as
 * its browser process, and its open tabs. Each request is bounded; a Chrome
 * that does not answer gives neither, and is terminated instead. */
async function inspectLeftoverChrome(record: ChromeSessionRecord): Promise<{ cdp?: RawCdpConnection; tabs?: number }> {
  let cdp: RawCdpConnection;
  try {
    cdp = await RawCdpConnection.connect(validateDebuggerWebSocketUrl(record.webSocketDebuggerUrl, record.debuggingPort), PROCESS_INFO_TIMEOUT_MS);
  } catch {
    return {};
  }
  try {
    const processResult = (await cdp.send("SystemInfo.getProcessInfo", {}, PROCESS_INFO_TIMEOUT_MS)) as { processInfo?: ChromeProcessInfo[] };
    const browserProcess = processResult.processInfo?.find((entry) => entry.type === "browser");
    if (!browserProcess || Number(browserProcess.id) !== record.chromePid) throw new DebuggerPortCollisionError("The DevTools endpoint belongs to a different browser process.");
    const targets = (await cdp.send("Target.getTargets", {}, PROCESS_INFO_TIMEOUT_MS).catch(() => undefined)) as { targetInfos?: Array<{ type?: unknown }> } | undefined;
    return { cdp, tabs: targets?.targetInfos?.filter((target) => target.type === "page").length };
  } catch {
    cdp.close();
    return {};
  }
}

/** How a leftover Chrome ended: it quit after `Browser.close`, or after SIGTERM, or SIGKILL ended it. */
type LeftoverEnd = "closed" | "terminated" | "killed";

/** Waits for a leftover Chrome to quit after `Browser.close`, then ends it:
 * SIGTERM, then SIGKILL, each sent only while its PID is proven to be that
 * Chrome (`recordedChromeOwnership`). Throws, naming the PID and where that
 * Chrome is from (`from`), when it cannot be proven, and when the PID still
 * runs after SIGKILL. */
async function endLeftoverChrome(record: ChromeSessionRecord, closeRequested: boolean, from = "an earlier window-server session"): Promise<LeftoverEnd> {
  const pid = record.chromePid;
  if (closeRequested && (await waitForPidExit(pid, LEFTOVER_CLOSE_TIMEOUT_MS))) return "closed";
  const steps = [
    { signal: "SIGTERM", waitMs: LEFTOVER_TERMINATE_TIMEOUT_MS, end: "terminated" },
    { signal: "SIGKILL", waitMs: LEFTOVER_KILL_TIMEOUT_MS, end: "killed" },
  ] as const;
  let ended: LeftoverEnd = "closed";
  for (const step of steps) {
    const ownership = await recordedChromeOwnership(record);
    if (ownership === "gone") return ended;
    if (ownership === "unknown")
      throw new Error(
        `The Chrome left over from ${from} (PID ${pid}) still runs, but PID ${pid} can no longer be shown to run the Chrome r5d-browser started, so it was not sent ${step.signal}. If it is that Chrome, end it with kill ${pid}, then start r5d-browser again.`,
      );
    try {
      process.kill(pid, step.signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return ended;
      throw error;
    }
    ended = step.end;
    if (await waitForPidExit(pid, step.waitMs)) return ended;
  }
  throw new Error(
    `The Chrome left over from ${from} (PID ${pid}) still runs after SIGKILL, so r5d-browser started no other Chrome on its profile. Check that process (ps -p ${pid}), then start r5d-browser again.`,
  );
}

/** The terminal line of a start that replaces a Chrome left over from an
 * earlier window server: why, and what becomes of its tabs. */
function leftoverNotice(tabs: number | undefined, background: boolean): string {
  const why =
    "Chrome was left over from an earlier window-server session (macOS's window server restarted after Chrome started, for example after it crashed), so its windows could not appear on this screen.";
  if (tabs === 0) return `${why} Restarting it${background ? " in the background" : ""}.`;
  const its = tabs === undefined ? "its tabs" : tabs === 1 ? "its tab" : `its ${tabs} tabs`;
  return `${why} Restarting it; Chrome reopens ${its}${background ? " in windows that come to the front once and are then minimized" : ""}.`;
}

/** Said when a leftover's exit stays recorded as a crash (`recordLeftoverExitAsSessionEnd`). */
const LEFTOVER_CRASH_NOTICE =
  'That Chrome\'s profile still records its end as a crash and could not be updated, so Chrome may not reopen its tabs by itself: if it asks "Restore pages?", choose Restore.';

/**
 * Closes a Chrome left over from an earlier window server
 * (`chromePredatesWindowServers`), so that the Chrome this start launches in
 * its place reopens its tabs where they can be seen (`--restore-last-session`,
 * the same profile). Returns whether that Chrome has tabs to reopen, or might:
 * a `background` Chrome (a session's) then starts with windows, since Chrome
 * reopens none under `--no-startup-window`, and they are minimized once the
 * client is connected.
 *
 * Gracefully first: `Browser.close` over its DevTools endpoint, which closes
 * its windows as a quit does, once the endpoint reports the recorded PID as
 * its browser process. Then SIGTERM, after which Chrome saves its state as at
 * the end of a login session, and last SIGKILL, each only while that PID
 * still runs the record's Chrome with its random launch marker: a process this
 * client cannot prove it started is never signalled. The start fails naming
 * the PID then, and when the PID still runs after SIGKILL. The record goes
 * once that Chrome is gone, and an exit Chrome recorded as a crash is recorded
 * as a session end, so that the restore happens
 * (`recordLeftoverExitAsSessionEnd`). The caller holds the run lock.
 */
async function closeLeftoverChrome(
  record: ChromeSessionRecord,
  options: LaunchStableChromeOptions & { sessionPath: string },
  chromePath: string,
  profilePath: string,
): Promise<boolean> {
  assertResumableSettings(record, chromePath, profilePath);
  const { cdp, tabs } = await inspectLeftoverChrome(record);
  try {
    options.onNotice?.(leftoverNotice(tabs, !!options.background));
  } catch {
    // Reporting never decides a start.
  }
  if (cdp) {
    try {
      await cdp.sendBrowserClose(PROCESS_INFO_TIMEOUT_MS).catch(() => undefined);
    } finally {
      cdp.close();
    }
  }
  await endLeftoverChrome(record, !!cdp);
  fs.rmSync(options.sessionPath, { force: true });
  if (recordLeftoverExitAsSessionEnd(profilePath) && tabs !== 0) {
    try {
      options.onNotice?.(LEFTOVER_CRASH_NOTICE);
    } catch {
      // Reporting never decides a start.
    }
  }
  return tabs !== 0;
}

/** Minimizes the windows a session's Chrome reopened in place of a
 * leftover's (`restartLeftover`), once they are there: Chrome brings them to
 * the front as it reopens them, and a session's windows stay out of the
 * user's way. Best effort: a window that cannot be minimized stays. */
async function minimizeReopenedWindows(browser: Browser): Promise<void> {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const deadline = Date.now() + REOPENED_WINDOWS_TIMEOUT_MS;
    let pages: string[];
    for (;;) {
      const { targetInfos } = await cdp.send("Target.getTargets");
      pages = targetInfos.filter((target) => target.type === "page").map((target) => target.targetId);
      if (pages.length || Date.now() >= deadline) break;
      await sleep(100);
    }
    const windowIds = new Set<number>();
    for (const targetId of pages) {
      const found = await cdp.send("Browser.getWindowForTarget", { targetId }).catch(() => undefined);
      if (found) windowIds.add(found.windowId);
    }
    for (const windowId of windowIds) await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } }).catch(() => undefined);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** A Chrome an earlier start left open is reconnected only with its own settings. */
function assertResumableSettings(record: ChromeSessionRecord, chromePath: string, profilePath: string): void {
  const differences = [
    ...(record.chromePath !== chromePath ? [`its Chrome executable is ${record.chromePath}, this start's is ${chromePath}`] : []),
    ...(record.profilePath !== profilePath ? [`its profile is ${record.profilePath}, this start's is ${profilePath}`] : []),
  ];
  if (differences.length)
    throw new Error(
      `Chrome is still open with different --chrome-path or --profile settings (PID ${record.chromePid}): ${differences.join("; ")}. Use the same settings to reconnect, or quit that Chrome first.`,
    );
}

/**
 * Goes on with a start that was ended by force before its Chrome was ready,
 * such as one whose client was killed: the record of that Chrome with the
 * endpoint it has said since, so that this start reconnects to it like to any
 * Chrome an earlier start left open, and what someone did in its windows
 * meanwhile stays. A Chrome that isn't ready within the time a start has for
 * it never will be: it is ended, as that start would have, and undefined says
 * to launch another. The caller holds the run lock.
 */
async function finishInterruptedStart(
  record: ChromeSessionRecord,
  options: LaunchStableChromeOptions & { sessionPath: string },
  startupTimeoutMs: number,
): Promise<ChromeSessionRecord | undefined> {
  const { exited, end: endWatch } = watchPidExit(record.chromePid);
  let webSocketDebuggerUrl: string;
  try {
    ({ webSocketDebuggerUrl } = await waitForDebuggerEndpoint({ debuggingPort: record.debuggingPort, exited, startupTimeoutMs, stderr: () => "" }));
    const { transport } = await verifyEndpointOwnership({
      webSocketDebuggerUrl,
      chromePid: record.chromePid,
      chromePath: record.chromePath,
      launchArgs: chromeIdentityArgs(record.profilePath, record.debuggingPort, record.sessionId),
    });
    try {
      if (gpuProcessCanBeHeld()) await waitForGpuProcess(transport, record.chromePath, options.onNotice);
    } finally {
      transport.close();
    }
  } catch {
    options.onNotice?.("The Chrome that an interrupted start left open does not answer; restarting it.");
    await endLeftoverChrome(record, false, "a start that was interrupted");
    fs.rmSync(options.sessionPath, { force: true });
    return undefined;
  } finally {
    endWatch();
  }
  const finished = { ...record, webSocketDebuggerUrl };
  writePrivateJson(options.sessionPath, finished);
  return finished;
}

async function resumeStableChrome(
  record: ChromeSessionRecord,
  options: LaunchStableChromeOptions,
  lock: ChromeRunLock,
  chromePath: string,
  profilePath: string,
): Promise<StableChromeSession> {
  assertResumableSettings(record, chromePath, profilePath);
  const endpoint = validateDebuggerWebSocketUrl(record.webSocketDebuggerUrl, record.debuggingPort);
  // The immutable browser endpoint, PID and random launch marker must all
  // agree. Never adopt another Chrome merely because its profile or port fits.
  const owned = await verifyEndpointOwnership({
    webSocketDebuggerUrl: endpoint,
    chromePid: record.chromePid,
    chromePath,
    launchArgs: chromeIdentityArgs(profilePath, record.debuggingPort, record.sessionId),
  });
  let browser: Browser | undefined;
  try {
    const connection = await connectThroughGate(owned.transport, {
      artifactsDir: path.resolve(options.playwrightDownloadsPath),
      isLocal: true,
      timeout: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
    });
    browser = connection.browser;
    const connected = browser;
    const context = connected.contexts()[0];
    if (!context) throw new Error("The retained Chrome did not expose its browser context.");
    const { exited, end: endWatch } = watchPidExit(record.chromePid);
    let finish: Promise<void> | undefined;
    return {
      browser: connected,
      context,
      chromeVersion: connected.version(),
      chromePath,
      chromePid: record.chromePid,
      debuggingPort: record.debuggingPort,
      profilePath,
      sessionId: record.sessionId,
      resumed: true,
      restartedLeftover: false,
      userChromeNotRunning: false,
      exited,
      unresponsiveTabs: () => connection.gate.withheldTabs(),
      listen: (listener) => connection.gate.listen(listener),
      detach() {
        return (finish ??= (async () => {
          try {
            await connected.close();
          } finally {
            // CDP close disconnects; it does not send Browser.close.
            endWatch();
            lock.release();
          }
        })());
      },
      close() {
        return (finish ??= (async () => {
          try {
            if (isProcessAlive(record.chromePid)) {
              const requested = await requestOwnedBrowserClose(endpoint, record.chromePid);
              if (!requested || !(await waitForExit(exited, GRACEFUL_CLOSE_TIMEOUT_MS)))
                throw new Error(
                  "Retained Chrome did not close. Quit its windows and start r5d-browser again; no PID-only termination was attempted.",
                );
            }
            fs.rmSync(options.sessionPath!, { force: true });
          } finally {
            await connected.close().catch(() => undefined);
            endWatch();
            lock.release();
          }
        })());
      },
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    owned.transport.close();
    if (error instanceof BlockedChromeConnectionError)
      throw new Error(
        `Could not reconnect to the retained Chrome in time. ${blockingTabsSentence(error.tabs)} Close ${error.tabs.length === 1 ? "it" : "them"} in Chrome, then start r5d-browser again. No dialog was accepted or dismissed automatically.`,
        { cause: error },
      );
    if (isConnectionTimeout(error))
      throw new Error("Could not reconnect to the retained Chrome in time. Check that Chrome responds, then start r5d-browser again. No dialog was accepted or dismissed automatically.", { cause: error });
    throw error;
  }
}

/** A page in a new window that opens in the background, so that it does not
 * come in front of the user: minimized, except on Windows, where a
 * minimized window's tab stops drawing and screenshots of it never come,
 * so it opens behind the window in front. Playwright
 * reports it once its renderer answers; nothing else opens a page in a Chrome
 * that just started. */
async function backgroundPage(browser: Browser, context: BrowserContext, timeoutMs: number): Promise<Page> {
  const known = new Set(context.pages());
  const cdp = await browser.newBrowserCDPSession();
  try {
    await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, ...(process.platform === "win32" ? {} : { windowState: "minimized" as const }), background: true });
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const page = context.pages().find((candidate) => !known.has(candidate));
    if (page) return page;
    if (Date.now() >= deadline) throw new Error("Google Chrome did not report the window it opened in time.");
    await sleep(25);
  }
}

export type PreparedStableChrome = {
  chromePath: string;
  profilePath: string;
  /** Whether a Chrome that an earlier start left open runs, which `launch` reconnects to. */
  running: boolean;
  /** Launches Chrome, or reconnects to the Chrome an earlier start left open.
   * The session owns the run lock from then on: a failed launch releases it,
   * unless Chrome could not be stopped. */
  launch(): Promise<StableChromeSession>;
  /** Releases the run lock of a start that ends before `launch`; once
   * `launch` was called it does nothing. */
  release(): void;
};

/** Everything on this machine that decides whether Chrome can start, without
 * starting it: the platform, the executable, the profile, the run lock and a
 * Chrome an earlier start left open. r5d-browser checks these before it
 * registers with the server, so a machine that cannot run it leaves no
 * browser registration behind. */
export function prepareStableChrome(options: LaunchStableChromeOptions): PreparedStableChrome {
  assertSupportedPlatform();
  assertDisplayAvailable();
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) throw new Error("startupTimeoutMs must be positive.");
  const chromePath = resolveChromeExecutable({ chromePath: options.chromePath });
  const profilePath = validateChromeProfilePath(options.profilePath);
  const lock = acquireChromeRunLock(options.lockPath, profilePath);
  let running = false;
  try {
    // Read-only: the launch decides again, under the same lock.
    const saved = options.sessionPath ? readChromeSession(options.sessionPath) : undefined;
    const previous = saved && runningChromeRecord(saved);
    running = !!previous;
    if (previous) assertResumableSettings(previous, chromePath, profilePath);
    else assertChromeProfileAvailable(profilePath);
  } catch (error) {
    lock.release();
    throw error;
  }
  let claimed = false;
  return {
    chromePath,
    profilePath,
    running,
    launch: () => {
      if (claimed) return Promise.reject(new Error("This prepared Chrome start was already used."));
      claimed = true;
      return launchPreparedChrome(options, lock, chromePath, profilePath, startupTimeoutMs);
    },
    release: () => {
      if (claimed) return;
      claimed = true;
      lock.release();
    },
  };
}

async function launchPreparedChrome(
  options: LaunchStableChromeOptions,
  lock: ChromeRunLock,
  chromePath: string,
  profilePath: string,
  startupTimeoutMs: number,
): Promise<StableChromeSession> {
  const playwrightDownloadsPath = path.resolve(options.playwrightDownloadsPath);
  const unlessCalledOff = (): void => {
    if (options.stop?.aborted) throw new ChromeStartStopped();
  };
  let releaseLockOnError = true;

  try {
    fs.mkdirSync(profilePath, { recursive: true, mode: 0o700 });
    fs.mkdirSync(playwrightDownloadsPath, { recursive: true, mode: 0o700 });
    fs.chmodSync(profilePath, 0o700);
    fs.chmodSync(playwrightDownloadsPath, 0o700);
    /** This start replaces a Chrome left over from an earlier window server,
     * and whether that one had tabs for its replacement to reopen
     * (closeLeftoverChrome). */
    let restartedLeftover = false;
    let reopenLeftoverTabs = false;
    if (options.sessionPath) {
      const saved = readChromeSession(options.sessionPath);
      let previous = saved && runningChromeRecord(saved);
      if (previous && startUnfinished(previous)) {
        assertResumableSettings(previous, chromePath, profilePath);
        previous = await finishInterruptedStart(previous, { ...options, sessionPath: options.sessionPath }, startupTimeoutMs);
      }
      if (previous && options.restartLeftover && replacesLeftover(previous, !!options.launchedByUpdater)) {
        // Its windows cannot appear on any screen: reconnecting would list
        // tabs nobody sees and screenshots that never come. An update's
        // restart never gets here: it reconnects, as before.
        reopenLeftoverTabs = await closeLeftoverChrome(previous, { ...options, sessionPath: options.sessionPath }, chromePath, profilePath);
        restartedLeftover = true;
      } else if (previous) {
        try {
          return await resumeStableChrome(previous, options, lock, chromePath, profilePath);
        } catch (error) {
          if (!isUnloadedDefaultContextError(error)) throw error;
          const endpoint = validateDebuggerWebSocketUrl(previous.webSocketDebuggerUrl, previous.debuggingPort);
          const outcome = await closeUnloadedRetainedChrome(endpoint, previous.chromePid).catch(
            (): CloseUnloadedRetainedChromeOutcome => (!isProcessAlive(previous.chromePid) ? "closed" : "did_not_exit"),
          );
          if (outcome !== "closed") {
            const stillRunning = isProcessAlive(previous.chromePid);
            if (outcome !== "did_not_exit" || stillRunning) {
              throw new Error(unloadedChromeRestartFailureMessage(previous.chromePid, outcome, stillRunning), { cause: error });
            }
          }
          fs.rmSync(options.sessionPath, { force: true });
          options.onNotice?.("Chrome had no open windows left; restarting it.");
        }
      } else if (saved) {
        // A dead saved process gives no authority to connect to its old port or
        // terminate a replacement PID. Normal profile ownership checks still run.
        fs.rmSync(options.sessionPath, { force: true });
      }
    }
    assertChromeProfileAvailable(profilePath);
    // The Dock tip is macOS's: there one Chrome app answers the Dock.
    const userChromeNotRunning = process.platform === "darwin" && !userChromeIsRunning();
    const smallSharedMemory = sharedMemoryIsSmall();
    // No Chrome has this profile open now, and the run lock keeps it so.
    const { theme } = options;
    const newProfile = !fs.existsSync(path.join(profilePath, "Local State"));
    // Only a used profile's windows are there before the theme.
    const themed = !!theme && givesLook(profilePath, theme, newProfile || !!options.background);
    // Chrome tells of a new theme in a bar in the window in front. A new
    // profile has no window to reopen, so its first one opens after the theme.
    const windowAfterTheme = themed && newProfile && !options.background;
    turnOffPasswordLeakWarnings(profilePath);
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt += 1) {
      const debuggingPort = await allocateLoopbackPort();
      const sessionId = options.sessionPath ? crypto.randomUUID() : undefined;
      // A session's Chrome that reopens a leftover's tabs starts with windows:
      // Chrome restores none under --no-startup-window.
      const launchArgs = buildChromeLaunchArgs(profilePath, debuggingPort, sessionId, { background: (options.background || windowAfterTheme) && !reopenLeftoverTabs, smallSharedMemory });
      // A lock an earlier run of a container left (Linux) names a reused PID.
      clearStaleProfileLock(profilePath);
      // A resumable Chrome must survive terminal Ctrl+C and parent exit. Avoid
      // inherited pipes that would keep the old CLI alive or give Chrome SIGPIPE:
      // its messages go to its log file, if it has one.
      const writeRecord = (pid: number, webSocketDebuggerUrl: string): void => {
        if (!options.sessionPath) return;
        const record: ChromeSessionRecord = { version: 1, sessionId: sessionId!, chromePid: pid, chromePath, profilePath, debuggingPort, webSocketDebuggerUrl };
        writePrivateJson(options.sessionPath, record);
      };
      const logFd = options.sessionPath && options.logPath ? openChromeLog(options.logPath) : undefined;
      let child: ChildProcess;
      try {
        options.onLaunching?.();
        unlessCalledOff();
        // Before Chrome's process exists: whenever this client is ended by
        // force, the next start knows the Chrome that stays. The PID is this
        // client's until Chrome has one (runningChromeRecord).
        writeRecord(process.pid, startingEndpoint(debuggingPort));
        child = spawn(chromePath, launchArgs, {
          detached: !!options.sessionPath,
          stdio: ["ignore", "ignore", logFd ?? (options.sessionPath ? "ignore" : "pipe")],
        });
      } finally {
        if (logFd !== undefined) fs.closeSync(logFd);
      }
      const observed = observeChild(child, logFd !== undefined ? options.logPath : undefined);
      const chromePid = child.pid;
      if (chromePid === undefined) {
        await observed.exited;
        if (options.sessionPath) fs.rmSync(options.sessionPath, { force: true });
        throw new Error(`Could not start Google Chrome${observed.stderr().trim() ? `: ${observed.stderr().trim()}` : "."}`);
      }

      let ownedWebSocketDebuggerUrl: string | undefined;
      let heldGpuPid: number | undefined;
      const open = async (): Promise<StableChromeSession> => {
        const endpoint = await waitForDebuggerEndpoint({
          debuggingPort,
          exited: observed.exited,
          startupTimeoutMs,
          stderr: observed.stderr,
        });
        const ownedEndpoint = await verifyEndpointOwnership({
          webSocketDebuggerUrl: endpoint.webSocketDebuggerUrl,
          chromePid,
          chromePath,
          launchArgs,
        });
        ownedWebSocketDebuggerUrl = endpoint.webSocketDebuggerUrl;
        try {
          unlessCalledOff();
          // Chrome that cannot draw would connect, then hang on every screenshot:
          // macOS can hold its GPU process.
          if (gpuProcessCanBeHeld())
            await waitForGpuProcess(ownedEndpoint.transport, chromePath, options.onNotice, (gpuPid) => {
              heldGpuPid = gpuPid;
              unlessCalledOff();
            });
        } catch (error) {
          ownedEndpoint.transport.close();
          throw error;
        }

        // A session restore can reopen a tab that freezes again.
        const { browser, gate } = await connectThroughGate(ownedEndpoint.transport, {
          artifactsDir: playwrightDownloadsPath,
          isLocal: true,
          timeout: startupTimeoutMs,
        });
        unlessCalledOff();
        const context = browser.contexts()[0];
        if (!context) throw new Error("Google Chrome did not expose its default browser context.");
        const chromeVersion = browser.version();
        if (!/^\d+(?:\.\d+)+$/.test(chromeVersion)) throw new Error(`Google Chrome reported an invalid version: ${chromeVersion}`);
        // Refused, for example by a company's policy: the windows have its color without the mark.
        const marked = themed && (await installWindowTheme(browser, theme).then(() => true, () => false));
        // A session's windows that Chrome reopened in front go out of the way at once.
        const minimizeReopened = options.background && reopenLeftoverTabs;
        if (minimizeReopened) await minimizeReopenedWindows(browser).catch(() => undefined);
        const hadExistingPages = context.pages().length > 0;
        const verificationPage = options.background ? await backgroundPage(browser, context, startupTimeoutMs) : await context.newPage();
        try {
          await verificationPage.goto("about:blank");
          if ((await verificationPage.evaluate(() => navigator.webdriver)) !== false) {
            throw new Error("Google Chrome unexpectedly exposed navigator.webdriver; refusing an automation-marked session.");
          }
          if (marked) await placeMark(browser, verificationPage, theme).catch(() => undefined);
        } finally {
          if (hadExistingPages || options.background) await verificationPage.close().catch(() => undefined);
        }
        if (windowAfterTheme && !verificationPage.isClosed()) await verificationPage.goto("chrome://newtab/").catch(() => undefined);
        // And one that came up while the client connected.
        if (minimizeReopened) await minimizeReopenedWindows(browser).catch(() => undefined);

        unlessCalledOff();
        writeRecord(chromePid, endpoint.webSocketDebuggerUrl);
        let closePromise: Promise<void> | undefined;
        const close = (): Promise<void> => {
          closePromise ??= (async () => {
            let processExited = false;
            try {
              await terminateOwnedProcess({
                child,
                exited: observed.exited,
                chromePid,
                ownedWebSocketDebuggerUrl,
                browser,
                stderr: observed.stderr,
              });
              processExited = true;
              await browser.close().catch(() => undefined);
              if (options.sessionPath) fs.rmSync(options.sessionPath, { force: true });
            } finally {
              if (processExited) lock.release();
            }
          })();
          return closePromise;
        };

        return {
          browser,
          context,
          chromeVersion,
          chromePath,
          chromePid,
          debuggingPort,
          profilePath,
          sessionId,
          resumed: false,
          restartedLeftover,
          userChromeNotRunning,
          exited: observed.exited,
          unresponsiveTabs: () => gate.withheldTabs(),
          listen: (listener) => gate.listen(listener),
          close,
          detach: () => {
            if (!options.sessionPath) return Promise.reject(new Error("This Chrome session was not launched for reconnecting."));
            return (closePromise ??= (async () => {
              try {
                await browser.close();
              } finally {
                child.unref();
                lock.release();
              }
            })());
          },
        };
      };
      try {
        return await unlessStopped(open(), options.stop, STOPPED_START_TIMEOUT_MS);
      } catch (error) {
        lastError = error;
        const stopped = !!options.stop?.aborted;
        if (!stopped) options.onLaunchAttemptFailed?.(attempt, MAX_LAUNCH_ATTEMPTS, error);
        await terminateOwnedProcess(
          { child, exited: observed.exited, chromePid, ownedWebSocketDebuggerUrl, stderr: observed.stderr },
          { gracefulCloseMs: stopped ? STOPPED_START_TIMEOUT_MS : GRACEFUL_CLOSE_TIMEOUT_MS, terminateMs: TERMINATE_TIMEOUT_MS },
        ).catch((terminationError) => {
          releaseLockOnError = false;
          throw terminationError;
        });
        if (options.sessionPath) fs.rmSync(options.sessionPath, { force: true });
        if (heldGpuPid !== undefined) endLeftoverGpuProcess(heldGpuPid, profilePath);
        if (stopped) throw new ChromeStartStopped();
        const occupied = occupiedProfileError(profilePath);
        if (occupied) throw occupied;
        if (!(error instanceof DebuggerPortCollisionError)) throw error;
      }
    }
    throw new Error(
      `Could not launch Google Chrome after ${MAX_LAUNCH_ATTEMPTS} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  } catch (error) {
    if (releaseLockOnError) lock.release();
    throw error;
  }
}
