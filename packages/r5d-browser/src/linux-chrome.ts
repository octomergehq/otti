/**
 * Google Chrome on Linux: where it is installed, the
 * display it needs, how it runs without a desktop's keyring, and what /proc
 * tells about a process. A container restarted with its volume reuses PIDs,
 * so on Linux a PID is never taken as proof that a Chrome still runs: its
 * arguments must show it.
 */
import fs from "node:fs";
import path from "node:path";

/** Google Chrome as Google's .deb and .rpm packages install it: the wrapper
 * that starts /opt/google/chrome/chrome with Chrome's own environment (its
 * channel and libraries), as the desktop's launcher does. Chrome then names
 * itself by this path in its command line, which the launch verifies. */
export const LINUX_CHROME_PATH = "/usr/bin/google-chrome-stable";

export const LINUX_CHROME_REQUIREMENT =
  "Install Google Chrome for Linux (the google-chrome-stable package, from https://www.google.com/chrome/ or Google's apt or rpm repository) or pass --chrome-path (or OTTI_BROWSER_CHROME_PATH).";

/** The user data directory the user's own Chrome uses on Linux, as Chrome
 * finds it: `$CHROME_CONFIG_HOME/google-chrome`, else
 * `$XDG_CONFIG_HOME/google-chrome`, else `~/.config/google-chrome`. */
export function linuxDailyDriverProfiles(homeDirectory: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [env.CHROME_CONFIG_HOME, env.XDG_CONFIG_HOME, path.join(homeDirectory, ".config")].filter(
    (root): root is string => !!root && path.isAbsolute(root),
  );
  return [...new Set(roots.map((root) => path.join(root, "google-chrome")))];
}

/** Why Chrome has no display here, or undefined when it has one. Chrome on
 * Linux draws its windows on an X server (DISPLAY) or a Wayland compositor
 * (WAYLAND_DISPLAY); a server has neither until one is started, such as the
 * Xvfb of otti-browser's container. Checked before the browser registers. */
export function linuxDisplayProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return undefined;
  return "Google Chrome needs a display on Linux, and neither DISPLAY nor WAYLAND_DISPLAY is set. On a server, start r5d-browser on a virtual display (for example xvfb-run -a r5d-browser start …), or run it in its Docker image, which starts one.";
}

/** Chrome's flags on Linux, beside the ones every platform gets.
 * `--password-store=basic`: Chrome keeps passwords and cookies encrypted with
 * its own fixed key instead of asking the desktop's keyring (GNOME Keyring,
 * KWallet). A keyring needs a desktop session and can ask to be unlocked in a
 * window no one sees on a server, which holds Chrome's start; the profile's
 * directory, private to this user, protects them instead, the same on a
 * desktop and in a container, so a profile moves between them intact.
 * `--disable-dev-shm-usage` when /dev/shm is small, as in a Docker container
 * started without --shm-size (64 MiB): Chrome then keeps its shared memory in
 * /tmp instead of crashing pages that need more. */
export function linuxChromeArgs(options: { smallSharedMemory: boolean }): string[] {
  return ["--password-store=basic", ...(options.smallSharedMemory ? ["--disable-dev-shm-usage"] : [])];
}

/** Below this, /dev/shm is too small for Chrome's pages. */
export const SMALL_SHARED_MEMORY_BYTES = 512 * 1024 * 1024;

/** The size of /dev/shm in bytes, or undefined where it cannot be read. */
export function sharedMemoryBytes(): number | undefined {
  try {
    const stats = fs.statfsSync("/dev/shm");
    return stats.blocks * stats.bsize;
  } catch {
    return undefined;
  }
}

/** Whether /dev/shm is too small for Chrome (only Linux has one to check). */
export function sharedMemoryIsSmall(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "linux") return false;
  const bytes = sharedMemoryBytes();
  return bytes !== undefined && bytes < SMALL_SHARED_MEMORY_BYTES;
}

/** The terminal's line about a small /dev/shm, or undefined. */
export function sharedMemoryNote(platform: NodeJS.Platform = process.platform): string | undefined {
  if (!sharedMemoryIsSmall(platform)) return undefined;
  const mebibytes = Math.round((sharedMemoryBytes() ?? 0) / (1024 * 1024));
  return `/dev/shm holds only ${mebibytes} MiB, too little for Chrome's pages, so Chrome keeps its shared memory in /tmp instead, which is slower. In Docker, start the container with --shm-size=2g.`;
}

/** A Linux process's command line (`/proc/<pid>/cmdline`): its arguments, as
 * it was started with them, or undefined when no process of this user has
 * that PID: none at all, one that exited and waits to be reaped (its command
 * line is empty), or another user's that hidepid hides. A process that rewrote
 * its title, as Chrome does (`linuxProcessTitle`), has one "argument", that
 * title. Throws when it cannot be told, such as without a procfs: callers then
 * decide nothing from it. */
export function linuxProcessArguments(pid: number): string[] | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code === "ENOENT" || code === "ESRCH") && fs.existsSync("/proc/self/cmdline")) return undefined;
    throw new Error(`Could not read the arguments of process ${pid} from /proc: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Each argument ends with a NUL; a rewritten title may be followed by more.
  const trimmed = raw.replace(/\0+$/, "");
  return trimmed ? trimmed.split("\0") : undefined;
}

/** The file a Linux process runs (`/proc/<pid>/exe`), or undefined when it
 * cannot be read. */
export function linuxProcessExecutable(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    // A file deleted since, such as a Chrome its package replaced, reads with this suffix.
    return fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
  } catch {
    return undefined;
  }
}

/**
 * Chrome on Linux rewrites its process title as it starts
 * (`base::SetProcessTitleFromCommandLine`): `/proc/<pid>/cmdline` then holds
 * one string, the real path of the file it runs (`/proc/self/exe`,
 * `/opt/google/chrome/chrome` for Google's package) and its arguments joined
 * by spaces, not the arguments it was started with. Its child processes always
 * do; its browser process does on a desktop, but keeps its arguments where
 * Chrome had to add `DBUS_SESSION_BUS_ADDRESS` to its environment first, as in
 * the container image, which has no D-Bus session (measured with Chrome
 * 158). So on Linux an argument may have to
 * count whole in a joined line, as on macOS, whose `ps` joins them too, and a
 * title names the binary, not the wrapper that `exec`ed it. A title is told
 * apart by its form: one "argument" that starts with the process's executable
 * and a space.
 */
export function linuxProcessTitle(args: string[], executable: string | undefined): string | undefined {
  if (args.length !== 1 || !executable) return undefined;
  const [line] = args as [string];
  return line === executable || line.startsWith(`${executable} `) ? line : undefined;
}

/** Whether `executable`, the path a launch started, runs the binary `binary`:
 * the same file, or, for a wrapper such as Google's `google-chrome-stable`
 * (`exec -a "$0" "$HERE/chrome"`), a binary in the directory of the wrapper's
 * real path. */
export function startsBinary(executable: string, binary: string): boolean {
  let real = executable;
  try {
    real = fs.realpathSync(executable);
  } catch {
    // Compared as given.
  }
  return binary === executable || binary === real || path.dirname(binary) === path.dirname(real);
}

/** What to do about a Chrome that its own messages (`messages`, its stderr)
 * say could not start on Linux, or undefined. r5d-browser never starts
 * Chrome without its sandbox: it does not pass --no-sandbox. */
export function chromeStartupHint(messages: string): string | undefined {
  if (/No usable sandbox|SUID sandbox helper binary|Failed to move to new namespace|setuid_sandbox_host/i.test(messages))
    return "Chrome's sandbox could not start: it needs unprivileged user namespaces. In Docker, run the container with otti-browser's seccomp profile (docker run --security-opt seccomp=chrome-seccomp.json, from its Docker recipe), which allows them; Docker's default profile refuses them. Elsewhere, let unprivileged users create user namespaces (Ubuntu 23.10 and later restrict them with AppArmor). r5d-browser never starts Chrome without its sandbox.";
  if (/Missing X server|cannot open display|Failed to connect to Wayland display/i.test(messages))
    return "Chrome could not open its display: check that the X server that DISPLAY names, or the Wayland compositor that WAYLAND_DISPLAY names, runs, such as the container's Xvfb.";
  return undefined;
}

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

/** Google's apt repository, the source of the Chrome that the browser's
 * container image installs and of the google-chrome-stable package. */
const CHROME_APT_PACKAGES = (architecture: string) => `https://dl.google.com/linux/chrome/deb/dists/stable/main/binary-${architecture}/Packages`;

/** The newest Google Chrome stable for this machine's architecture, as
 * Google's apt repository lists it: what a rebuilt image or an updated
 * package would install. Undefined when it cannot be told. Its index is a few
 * kilobytes; the request carries nothing about this browser. */
export async function newestLinuxChromeStable(arch: string = process.arch, timeoutMs = 15_000): Promise<string | undefined> {
  const architecture = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (!architecture) return undefined;
  const response = await fetch(CHROME_APT_PACKAGES(architecture), { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) return undefined;
  const index = await response.text();
  for (const stanza of index.split(/\n\s*\n/)) {
    if (!/^Package: google-chrome-stable$/m.test(stanza)) continue;
    const version = /^Version: (\d+(?:\.\d+){3})-\d+$/m.exec(stanza)?.[1];
    if (version) return version;
  }
  return undefined;
}

/** Whether `chromePath` is Google Chrome stable as Google's package installs
 * it, whose version the newest stable is compared with: not another channel,
 * Chromium or a Chrome for Testing named with --chrome-path. */
export function isPackagedChromeStable(chromePath: string): boolean {
  if (path.resolve(chromePath) === LINUX_CHROME_PATH) return true;
  try {
    const real = fs.realpathSync(chromePath);
    return real === "/opt/google/chrome/google-chrome" || real === "/opt/google/chrome/chrome";
  } catch {
    return false;
  }
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * On Linux, Chrome has no updater of its own: a package manager updates it on
 * a desktop, and in a container it stays the version its image installed. So
 * the client compares the Chrome it runs with the newest stable in Google's
 * apt repository, at its start and once a day, and
 * the terminal hears once for each newer version what to do. Nothing refuses
 * an older Chrome. `newest` is reported beside Chrome's own version.
 */
export class LinuxChromeFreshness {
  /** The newest stable when last checked; undefined until a check succeeded. */
  newest: string | undefined;
  private checkedAt = Number.NEGATIVE_INFINITY;
  private told: string | undefined;
  private checking = false;

  constructor(
    private readonly chromePath: string,
    private readonly chromeVersion: string,
    private readonly log: (line: string) => void,
    private readonly options: { platform?: NodeJS.Platform; inContainer?: boolean; newestStable?: () => Promise<string | undefined> } = {},
  ) {}

  /** Starts a check when one is due. Never throws and never waits for it. */
  poll(now = Date.now()): void {
    if ((this.options.platform ?? process.platform) !== "linux" || this.checking || now - this.checkedAt < DAY_MS) return;
    if (!isPackagedChromeStable(this.chromePath)) return;
    this.checkedAt = now;
    this.checking = true;
    void (this.options.newestStable ?? newestLinuxChromeStable)()
      .then((newest) => {
        if (!newest) return;
        this.newest = newest;
        if (compareChromeVersions(this.chromeVersion, newest) >= 0 || this.told === newest) return;
        this.told = newest;
        this.log(this.behindMessage(newest));
      })
      .catch(() => undefined)
      .finally(() => {
        this.checking = false;
      });
  }

  private behindMessage(newest: string): string {
    const behind = `Chrome ${this.chromeVersion} is older than the newest Google Chrome stable, ${newest}, and misses its security fixes.`;
    // The browser's container image sets OTTI_BROWSER_CONTAINER=1; images built before set R5D_BROWSER_CONTAINER=1.
    if (this.options.inContainer ?? (process.env.OTTI_BROWSER_CONTAINER || process.env.R5D_BROWSER_CONTAINER) === "1")
      return `${behind} Chrome stays the version this container's image installed: pull the image's tag again (docker pull …; a published image gets the newest Chrome within a day) or rebuild it (docker build --pull …), then recreate the container on the same volume, which keeps its sign-ins and state.`;
    return `${behind} Update the google-chrome-stable package (for example with apt), then quit this Chrome and start r5d-browser again.`;
  }
}
