import { execFile, execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import os from "node:os";
import { windowsBootId, windowsNativeLoaded, windowsProcess } from "@ricsam/r5d-api/windows-native";

const DEFAULT_TERMINATION_GRACE_MS = 2_000;
const DEFAULT_FORCE_KILL_WAIT_MS = 2_000;
const PROCESS_GROUP_POLL_INTERVAL_MS = 25;
/** Between two listings of a session while its processes shut down. */
const SESSION_POLL_INTERVAL_MS = 100;
/** Leftover processes a receipt names (it counts all of them), and the
 * characters of each one's command line. */
const LEFTOVER_SAMPLE = 10;
const LEFTOVER_COMMAND_CHARS = 200;

export type KillableSubprocess = {
  readonly pid: number;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
};

type TerminateProcessTreeOptions = {
  /** The signal that asks the group to shut down before SIGKILL. SIGTERM by
   * default; a terminal's shell ignores it and is ended with SIGHUP. */
  signal?: NodeJS.Signals;
  graceMs?: number;
  forceKillWaitMs?: number;
  /** Called just before SIGKILL, on macOS and Linux. */
  onForceKill?: () => void;
};

const processTerminations = new WeakMap<KillableSubprocess, Promise<void>>();

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPosixProcessGroupRunning(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") {
      return false;
    }
    // Not ours to signal, or refused by a security policy (AppArmor answers
    // EACCES): either way the group exists.
    if (errorCode(error) === "EPERM" || errorCode(error) === "EACCES") {
      return true;
    }
    throw error;
  }
}

function signalPosixProcessGroup(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch (error) {
    if (errorCode(error) !== "ESRCH") {
      throw error;
    }
  }
}

/** Signals a group of a session being ended, whose members may be exiting:
 * macOS answers EPERM for a group whose processes are zombies (not reaped
 * yet), Linux ESRCH for one that is gone. Neither is a failure here; the next
 * listing of the session tells what still runs. */
function signalSessionGroup(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

async function waitForPosixProcessGroupExit(processGroupId: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (isPosixProcessGroupRunning(processGroupId)) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return false;
    }
    await delay(Math.min(PROCESS_GROUP_POLL_INTERVAL_MS, remainingMs));
  }
  return true;
}

async function runWindowsTaskkill(pid: number): Promise<void> {
  const taskkill = Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([
    taskkill.exited,
    taskkill.stderr ? new Response(taskkill.stderr).text() : Promise.resolve(""),
  ]);
  if (exitCode !== 0 && !/not found|no running instance/i.test(stderr)) {
    throw new Error(`Failed to terminate process tree ${pid}: ${stderr.trim() || `taskkill exited ${exitCode}`}`);
  }
}

async function terminateProcessTreeOnce(subprocess: KillableSubprocess, options: TerminateProcessTreeOptions): Promise<void> {
  if (!Number.isSafeInteger(subprocess.pid) || subprocess.pid <= 0) {
    throw new Error(`Cannot terminate invalid subprocess PID: ${subprocess.pid}`);
  }

  if (process.platform === "win32") {
    await runWindowsTaskkill(subprocess.pid);
    return;
  }

  const graceMs = options.graceMs ?? DEFAULT_TERMINATION_GRACE_MS;
  const forceKillWaitMs = options.forceKillWaitMs ?? DEFAULT_FORCE_KILL_WAIT_MS;
  signalPosixProcessGroup(subprocess.pid, options.signal ?? "SIGTERM");
  if (await waitForPosixProcessGroupExit(subprocess.pid, graceMs)) {
    return;
  }

  options.onForceKill?.();
  signalPosixProcessGroup(subprocess.pid, "SIGKILL");
  if (!(await waitForPosixProcessGroupExit(subprocess.pid, forceKillWaitMs))) {
    throw new Error(`Process group ${subprocess.pid} remained active after SIGKILL`);
  }
}

/**
 * Terminates a subprocess spawned with `detached: true` and every descendant
 * that remains in its process group: the polite signal first, then SIGKILL for
 * whatever is still running after the grace period. The polite signal is sent
 * before this returns. Concurrent termination requests share one cleanup
 * attempt.
 */
export function terminateProcessTree(subprocess: KillableSubprocess, options: TerminateProcessTreeOptions = {}): Promise<void> {
  const pending = processTerminations.get(subprocess);
  if (pending) {
    return pending;
  }

  const termination = terminateProcessTreeOnce(subprocess, options).finally(() => {
    processTerminations.delete(subprocess);
  });
  processTerminations.set(subprocess, termination);
  return termination;
}

/** A live process of a POSIX session (a zombie is not one). `startTicks`: its
 * start in clock ticks since boot, where the host reports it (Linux). */
export type SessionMember = { pid: number; pgid: number; command: string; startTicks?: number };
/** A process a command left running, as a receipt names it. */
export type LeftoverProcess = { pid: number; command: string };
type SessionLister = (sid: number) => Promise<SessionMember[]>;

/**
 * The processes a scan of every process reads on Linux: the PIDs in `/proc`,
 * without PID 1 unless it is this process. PID 1 is the init of this
 * PID namespace, and none of the scans needs it: nothing in the namespace can
 * stop it (the kernel drops a stop signal sent to it from inside, and
 * `kill(-1)` spares it), the life vest never signals it, and it never belongs
 * to the session of a command the worker started.
 *
 * Where a container shares its Pod's process namespace (Kubernetes'
 * `shareProcessNamespace`, as some throwaway workers' Pods do), PID 1 is
 * the Pod's pause process, which runs unconfined while the container's
 * processes run under the runtime's AppArmor profile. That profile lets them
 * read only processes under the same profile, so each read of the pause
 * process's `/proc/1/stat` made the kernel log a ptrace denial, every 2 s for
 * the life vest alone. Its `cmdline` is read without that check.
 */
export function procPids(): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    const first = entry.charCodeAt(0);
    if (first < 48 || first > 57) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || (pid === 1 && process.pid !== 1)) continue;
    pids.push(pid);
  }
  return pids;
}

/** The fields of `/proc/<pid>/stat` that session tracking reads. Field n of
 * proc(5) is `rest[n - 3]`: the command name is in parentheses and may hold
 * spaces or parentheses itself, so the fields after it are split from the last
 * closing parenthesis. */
export function parseLinuxProcStat(stat: string) {
  const open = stat.indexOf("("), close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const rest = stat.slice(close + 2).split(" ");
  const state = rest[0], parent = Number(rest[1]), pgid = Number(rest[2]), session = Number(rest[3]), startTicks = Number(rest[19]);
  if (!state || !Number.isSafeInteger(pgid) || !Number.isSafeInteger(session)) return null;
  return { command: stat.slice(open + 1, close), state, parent, pgid, session, ...(Number.isSafeInteger(startTicks) ? { startTicks } : {}) };
}

function linuxSessionMembers(sid: number): SessionMember[] {
  const members: SessionMember[] = [];
  for (const pid of procPids()) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    } catch {
      continue; // Gone since the directory was read.
    }
    const fields = parseLinuxProcStat(stat);
    if (!fields || fields.session !== sid || fields.state === "Z" || fields.state === "X") continue;
    members.push({ pid, pgid: fields.pgid, command: fields.command, ...(fields.startTicks === undefined ? {} : { startTicks: fields.startTicks }) });
  }
  return members;
}

/** macOS has no /proc and its `ps` shows a session pointer, not an id
 * (`sess`): getsid(2) names each listed process's session. */
async function darwinSessionMembers(sid: number, getsid: (pid: number) => number): Promise<SessionMember[]> {
  const listing = await new Promise<string>((resolve, reject) => {
    execFile("/bin/ps", ["-A", "-o", "pid=,pgid=,stat=,args="], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
  const members: SessionMember[] = [];
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s?(.*)$/.exec(line);
    if (!match || match[3]!.startsWith("Z")) continue;
    const pid = Number(match[1]);
    if (getsid(pid) !== sid) continue;
    members.push({ pid, pgid: Number(match[2]), command: match[4]!.trim() });
  }
  return members;
}

let lister: Promise<SessionLister | null> | undefined;
/** How this host lists the live processes of a session, or null where it
 * cannot (sessions are then tracked by their leader's process group only). */
function sessionLister(): Promise<SessionLister | null> {
  lister ??= (async (): Promise<SessionLister | null> => {
    if (process.platform === "linux") return async (sid) => linuxSessionMembers(sid);
    if (process.platform !== "darwin") return null;
    try {
      const { dlopen, FFIType } = await import("bun:ffi");
      const library = dlopen("/usr/lib/libSystem.B.dylib", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } });
      return (sid) => darwinSessionMembers(sid, (pid) => library.symbols.getsid(pid) as number);
    } catch {
      return null;
    }
  })();
  return lister;
}

/** The live processes of session `sid`, or null where sessions cannot be
 * listed or the listing failed. */
export async function listSessionMembers(sid: number): Promise<SessionMember[] | null> {
  const list = await sessionLister();
  if (!list) return null;
  try {
    return await list(sid);
  } catch {
    return null;
  }
}

/** What a receipt says about processes a command left running: their number
 * and the first few, with a bounded command line (Linux reads it from
 * `/proc/<pid>/cmdline`; elsewhere the listing has it). */
export function describeLeftovers(members: readonly SessionMember[]): { count: number; processes: LeftoverProcess[] } {
  const processes = members.slice(0, LEFTOVER_SAMPLE).map(({ pid, command }) => {
    let line = command;
    if (process.platform === "linux") {
      try {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/, "").replaceAll("\0", " ");
        if (cmdline) line = cmdline;
      } catch {
        /* Gone by now: its name from the listing will do. */
      }
    }
    return { pid, command: line.length > LEFTOVER_COMMAND_CHARS ? `${line.slice(0, LEFTOVER_COMMAND_CHARS - 1)}…` : line };
  });
  return { count: members.length, processes };
}

/** How a session's processes were ended. `scope` is `process_group` where
 * this host cannot list sessions; `leftovers` describes the processes other
 * than its leader that were running when the termination began. */
export type SessionTermination = { scope: "session" | "process_group"; leftovers: { count: number; processes: LeftoverProcess[] } };

/**
 * Terminates every live process of the session a subprocess spawned with
 * `detached: true` leads (setsid): its own process group and every group a
 * descendant created inside the session, such as GNU `timeout`'s or a
 * subshell's. A process that started a session of its own
 * (`setsid`, a daemon) has left it and is not touched.
 *
 * Each group gets the polite signal and SIGCONT, so that a stopped process can
 * handle it; whatever still runs after the grace period gets SIGKILL, and the
 * session is listed again until it is empty.
 *
 * Once the leader has exited, the number it had is pinned only while members
 * of its session remain: a live process with that pid is therefore a new one,
 * and means that nothing of the session is left. That process is recognized
 * by its start (`leaderStartTicks`, where known) or, for a leader this process
 * reaped itself, by `leaderExited`. Where sessions cannot be listed, the
 * leader's process group is terminated instead (`terminateProcessTree`).
 */
export async function terminateProcessSession(
  subprocess: KillableSubprocess,
  options: TerminateProcessTreeOptions & {
    leaderExited: () => boolean;
    leaderStartTicks?: number;
    /** False leaves `leftovers` empty, without reading any command line. */
    describeLeftovers?: boolean;
  },
): Promise<SessionTermination> {
  const sid = subprocess.pid;
  if (!Number.isSafeInteger(sid) || sid <= 0) throw new Error(`Cannot terminate invalid subprocess PID: ${sid}`);
  const reused = (member: SessionMember) =>
    member.pid === sid &&
    (options.leaderStartTicks !== undefined && member.startTicks !== undefined ? member.startTicks !== options.leaderStartTicks : options.leaderExited());
  const scan = async () => {
    const members = await listSessionMembers(sid);
    if (!members) return null;
    return members.some(reused) ? [] : members;
  };
  let members = await scan();
  if (!members) {
    await terminateProcessTree(subprocess, options);
    return { scope: "process_group", leftovers: { count: 0, processes: [] } };
  }
  // Described before any signal: their command lines are gone afterwards.
  const leftovers = describeLeftovers(options.describeLeftovers === false ? [] : members.filter((member) => member.pid !== sid));
  const signalGroups = (signal: NodeJS.Signals) => {
    for (const pgid of new Set(members!.map((member) => member.pgid))) signalSessionGroup(pgid, signal);
  };
  if (members.length) {
    signalGroups(options.signal ?? "SIGTERM");
    signalGroups("SIGCONT");
  }
  const settle = async (timeoutMs: number, signal?: NodeJS.Signals) => {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (members!.length && Date.now() < deadline) {
      await delay(Math.min(SESSION_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
      members = (await scan()) ?? members;
      // A process the session started meanwhile gets the same signal.
      if (signal && members!.length) signalGroups(signal);
    }
  };
  await settle(options.graceMs ?? DEFAULT_TERMINATION_GRACE_MS);
  if (members.length) {
    signalGroups("SIGKILL");
    await settle(options.forceKillWaitMs ?? DEFAULT_FORCE_KILL_WAIT_MS, "SIGKILL");
    if (members.length) throw new Error(`Process session ${sid} remained active after SIGKILL (${members.length} processes)`);
  }
  return { scope: "session", leftovers };
}

/** Whether the session `sid` led still has live processes once its leader
 * exited, or null when that cannot be told. A live process with the leader's
 * pid is a new one (the number is pinned only while the session has members),
 * so the session is gone. */
export async function isProcessSessionRunning(sid: number): Promise<boolean | null> {
  const members = await listSessionMembers(sid);
  if (!members) return null;
  return members.length > 0 && !members.some((member) => member.pid === sid);
}

/** The start of a process in clock ticks since boot (Linux), to tell it from a
 * later process that reuses its pid; on Windows its creation time in
 * milliseconds since 1601 (`windowsProcess`). Undefined elsewhere or once it
 * is gone. */
export function processStartTicks(pid: number): number | undefined {
  if (process.platform === "win32") {
    try {
      const found = windowsNativeLoaded() ? windowsProcess(pid) : null;
      return found ? Number(BigInt(found.creationTime) / 10_000n) : undefined;
    } catch {
      return undefined;
    }
  }
  if (process.platform !== "linux") return undefined;
  try {
    return parseLinuxProcStat(readFileSync(`/proc/${pid}/stat`, "latin1"))?.startTicks;
  } catch {
    return undefined;
  }
}

let boot: string | null | undefined;
/** This boot of the system (Linux `boot_id`, macOS `kern.bootsessionuuid`,
 * Windows' boot counter): another one after a restart, a crash or a power
 * failure. Null where it cannot be read (on Windows, before
 * `loadWindowsNative`). */
export function hostBootId(): string | null {
  if (boot !== undefined) return boot;
  try {
    if (process.platform === "linux") boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    else if (process.platform === "darwin")
      boot = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 5000 }).trim() || null;
    else if (process.platform === "win32") {
      if (!windowsNativeLoaded()) return null;
      const counter = windowsBootId();
      boot = counter ? `windows-boot-${counter}` : null;
    } else boot = null;
  } catch {
    boot = null;
  }
  return boot;
}
/** When the system started, in nanoseconds of its clock as it is now: what a
 * disk kept of a file from before is older. */
export const hostStartedAt = () => BigInt(Math.round(Date.now() - os.uptime() * 1000)) * 1_000_000n;

let epoch: string | null | undefined;
/** What processes started now share with this process until the host
 * restarts: the boot (`hostBootId`) and, on Linux, the PID namespace (another
 * container sees none of them). Null where it cannot be read. */
export function hostProcessEpoch(): string | null {
  if (epoch !== undefined) return epoch;
  const id = hostBootId();
  if (id === null && process.platform === "win32") return null;
  try {
    epoch = id && process.platform === "linux" ? `${id}|${readlinkSync("/proc/self/ns/pid")}` : id;
  } catch {
    epoch = null;
  }
  return epoch;
}
