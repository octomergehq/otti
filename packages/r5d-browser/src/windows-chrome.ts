/**
 * Google Chrome on Windows: where it is installed,
 * where the user's own profiles are, how a process's command line reads, and
 * how Chrome holds a profile. chrome-launcher.ts asks these on Windows only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { windowsProcess, windowsProcessIds } from "@ricsam/r5d-api/windows-native";

/** `%LOCALAPPDATA%`, the per-user application data Chrome installs into for one user. */
function localAppData(env: NodeJS.ProcessEnv, homeDirectory: string): string {
  return env.LOCALAPPDATA || path.win32.join(homeDirectory, "AppData", "Local");
}

/** Where Chrome's installer puts chrome.exe: for every user under Program
 * Files (64-bit, then the 32-bit folder of an older install), or for one
 * user under `%LOCALAPPDATA%`. */
export function windowsChromeCandidates(env: NodeJS.ProcessEnv = process.env, homeDirectory = os.homedir()): string[] {
  const application = ["Google", "Chrome", "Application", "chrome.exe"];
  return [
    path.win32.join(env.ProgramFiles || "C:\\Program Files", ...application),
    path.win32.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", ...application),
    path.win32.join(localAppData(env, homeDirectory), ...application),
  ];
}

/** Where the user's own Chrome keeps its profiles, which r5d-browser never controls. */
export function windowsDailyDriverProfiles(env: NodeJS.ProcessEnv = process.env, homeDirectory = os.homedir()): string[] {
  return [path.win32.join(localAppData(env, homeDirectory), "Google", "Chrome", "User Data")];
}

/**
 * The arguments of a Windows command line, as a program's C runtime reads
 * them (CommandLineToArgvW's rules): the program's name up to the first space,
 * or within its quotes; then arguments split at spaces and tabs outside
 * quotes, where `2n` backslashes before a quote are `n` and the quote opens or
 * closes, `2n+1` are `n` and a literal quote, other backslashes are
 * themselves, and `""` within quotes is a quote. It reads back exactly what
 * Node, Bun and libuv quote when they start a program.
 */
export function windowsCommandLineArguments(line: string): string[] {
  const args: string[] = [];
  let index = 0;
  if (line.startsWith('"')) {
    const end = line.indexOf('"', 1);
    args.push(line.slice(1, end < 0 ? undefined : end));
    index = end < 0 ? line.length : end + 1;
  } else {
    while (index < line.length && line[index] !== " " && line[index] !== "\t") index += 1;
    args.push(line.slice(0, index));
  }
  for (;;) {
    while (line[index] === " " || line[index] === "\t") index += 1;
    if (index >= line.length) return args;
    let arg = "";
    let quoted = false;
    while (index < line.length) {
      const character = line[index]!;
      if ((character === " " || character === "\t") && !quoted) break;
      if (character === "\\") {
        let end = index;
        while (line[end] === "\\") end += 1;
        const count = end - index;
        if (line[end] === '"') {
          arg += "\\".repeat(Math.floor(count / 2));
          if (count % 2) {
            arg += '"';
            index = end + 1;
          } else index = end;
        } else {
          arg += "\\".repeat(count);
          index = end;
        }
        continue;
      }
      if (character === '"') {
        if (quoted && line[index + 1] === '"') {
          arg += '"';
          index += 2;
        } else {
          quoted = !quoted;
          index += 1;
        }
        continue;
      }
      arg += character;
      index += 1;
    }
    args.push(arg);
  }
}

/** Whether two Windows paths name the same file: case does not count. */
export function sameWindowsPath(first: string, second: string): boolean {
  return path.win32.resolve(first).toLowerCase() === path.win32.resolve(second).toLowerCase();
}

/** The running process with `pid`: its arguments and its executable, or
 * undefined when no process runs with that PID. Throws when Windows can't
 * say, such as for another user's process. */
export function windowsProcessArguments(pid: number): { args: string[]; image?: string } | undefined {
  const found = windowsProcess(pid, { image: true, commandLine: true });
  if (!found?.running) return undefined;
  return { args: windowsCommandLineArguments(found.commandLine ?? ""), ...(found.image ? { image: found.image } : {}) };
}

/** The browser process of a Chrome on `profilePath`, by its command line
 * (`--user-data-dir=<profile>`, and no `--type=` of Chrome's other
 * processes); undefined when none can be found among this user's processes. */
function windowsProfileOwner(profilePath: string): number | undefined {
  let pids: number[];
  try {
    pids = windowsProcessIds();
  } catch {
    return undefined;
  }
  const marker = `--user-data-dir=${path.resolve(profilePath)}`.toLowerCase();
  for (const pid of pids) {
    try {
      const found = windowsProcessArguments(pid);
      if (found?.args.some((arg) => arg.toLowerCase() === marker) && !found.args.some((arg) => arg.startsWith("--type="))) return pid;
    } catch {
      // Another user's, or exited while listed.
    }
  }
  return undefined;
}

/**
 * Whether a Chrome holds `profilePath`. On Windows Chrome keeps `lockfile` in
 * the profile open for as long as it runs, for writing and sharing only reads
 * (chromium's process_singleton_win.cc), and Windows deletes it when Chrome
 * closes it, also when Chrome crashes. So the profile is in use exactly while
 * the file can't be opened for writing; a lock can't go stale, and there is
 * nothing to clear. `owner` names the Chrome's PID when it can be found.
 */
export function windowsProfileLock(profilePath: string): { state: "free" } | { state: "in_use"; owner: string } {
  const lockfile = path.join(profilePath, "lockfile");
  let fd: number;
  try {
    fd = fs.openSync(lockfile, "r+");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "free" };
    const pid = windowsProfileOwner(profilePath);
    return { state: "in_use", owner: pid ? `PID ${pid}` : code === "EBUSY" || code === "EPERM" || code === "EACCES" ? "another Chrome holds its lockfile" : lockfile };
  }
  fs.closeSync(fd);
  return { state: "free" };
}
