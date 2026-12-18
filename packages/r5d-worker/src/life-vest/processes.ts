import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { windowsProcess, windowsProcessIds } from "@ricsam/r5d-api/windows-native";
import { procPids } from "../process-tree";

const run = promisify(execFile);

/** What the life vest needs to know of a process: `stopped` by a
 * signal (SIGSTOP, SIGTSTP, SIGTTIN, SIGTTOU), `traced` (stopped by a
 * debugger, which the life vest never resumes), `zombie` (exited, not yet
 * reaped) or `running` (running or waiting, on anything). */
export type ProcessState = "running" | "stopped" | "traced" | "zombie";
export type UserProcess = {
  pid: number;
  ppid: number;
  pgid: number;
  state: ProcessState;
  /** Tells the process from a later one with the same PID: clock ticks after
   * boot on Linux, the start date on macOS. */
  startTime: string;
};

/** Every process of this OS user, by PID: on Linux from /proc (owned by the
 * process's effective user; PID 1 only when it is this process, `procPids`),
 * on Windows every process this account may ask about (no process is ever
 * stopped there, and no process groups are listed),
 * elsewhere from `ps`. About a millisecond on Linux for a few hundred
 * processes. */
export async function listUserProcesses(): Promise<Map<number, UserProcess>> {
  if (process.platform === "win32") return fromWindows();
  return process.platform === "linux" ? fromProc() : fromPs();
}

function fromWindows(): Map<number, UserProcess> {
  const processes = new Map<number, UserProcess>();
  for (const pid of windowsProcessIds()) {
    try {
      const found = windowsProcess(pid);
      if (found) processes.set(pid, { pid, ppid: 0, pgid: 0, state: found.running ? "running" : "zombie", startTime: found.creationTime });
    } catch {
      // Another account's process, or a protected one.
    }
  }
  return processes;
}

function linuxState(code: string): ProcessState {
  if (code === "T") return "stopped";
  if (code === "t") return "traced";
  if (code === "Z" || code === "X") return "zombie";
  return "running";
}

/** `/proc/<pid>/stat`: the command, in parentheses, may itself hold ")" and
 * spaces, so the fields after it start at the last ")". */
export function parseProcStat(text: string): UserProcess | null {
  const close = text.lastIndexOf(")");
  const pid = Number(text.slice(0, text.indexOf(" ")));
  if (close < 0 || !Number.isSafeInteger(pid)) return null;
  const fields = text.slice(close + 2).split(" ");
  const ppid = Number(fields[1]), pgid = Number(fields[2]), startTime = fields[19];
  if (!fields[0] || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid) || !startTime || !/^\d+$/.test(startTime)) return null;
  return { pid, ppid, pgid, state: linuxState(fields[0]), startTime };
}

function fromProc(): Map<number, UserProcess> {
  const uid = process.getuid?.();
  const processes = new Map<number, UserProcess>();
  for (const pid of procPids()) {
    try {
      if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;
      const entry = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (entry) processes.set(entry.pid, entry);
    } catch {
      // Exited while being listed.
    }
  }
  return processes;
}

async function fromPs(): Promise<Map<number, UserProcess>> {
  const uid = process.getuid?.();
  const { stdout } = await run("/bin/ps", ["-A", "-o", "uid=,pid=,ppid=,pgid=,stat=,lstart="], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
  const processes = new Map<number, UserProcess>();
  for (const line of stdout.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 6 || Number(fields[0]) !== uid) continue;
    const pid = Number(fields[1]), ppid = Number(fields[2]), pgid = Number(fields[3]), stat = fields[4]!;
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid)) continue;
    // BSD ps shows a debugger's stop as T too: the life vest resumes only
    // what was running at its previous check, so a stop it did not see begin
    // is left alone.
    processes.set(pid, { pid, ppid, pgid, state: stat.startsWith("T") ? "stopped" : stat.startsWith("Z") ? "zombie" : "running", startTime: fields.slice(5).join(" ") });
  }
  return processes;
}

/** A process's command line, its arguments joined by spaces; null when it is
 * gone or cannot be read. */
export async function processCommandLine(pid: number): Promise<string | null> {
  try {
    if (process.platform === "linux") return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() || null;
    if (process.platform === "win32") return windowsProcess(pid, { commandLine: true })?.commandLine || null;
    const { stdout } = await run("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { timeout: 10_000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
