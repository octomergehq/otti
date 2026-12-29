import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { windowsProcessMemory } from "@ricsam/r5d-api/windows-native";
import { parseLinuxProcStat, procPids } from "../process-tree";
import { runJobProcesses, type RunJob } from "./windows-jobs";

/**
 * How much memory the commands a keeper runs hold, in memory or swapped out:
 * a command is every process of its session, or of its job on Windows. Read
 * without starting a process and without touching the memory of the processes
 * asked about, since the machine may have none left (`memory-guard.ts`).
 */
export type RunMemory = {
  bytes: number;
  /** The process groups of its session, which a signal ends (empty on Windows). */
  groups: number[];
};
/** A command as the keeper knows it: its session's leader, or its job on Windows. */
export type MeasuredRun = { id: string; pid: number; job?: RunJob };
export type RunsMemory = {
  /** What each command holds, by its ID. */
  runs: Map<string, RunMemory>;
  /** What the largest command of another keeper on this machine holds, 0
   * without one; null where that is not known. */
  other: number | null;
};

type ProcessMemory = {
  session: number;
  group: number;
  /** What only this process holds. */
  own: number;
  /** Memory it shares with others, such as a database's buffers: counted once per command. */
  shared: number;
};

/**
 * Linux's `/proc/<pid>/status` of the commands' processes, each kept open.
 * Opening a file takes memory in the kernel, which waits once there is none:
 * looking through a hundred processes took 4 s then. Reading one that is open
 * does not wait, and reading that of a process that is gone fails, whoever
 * has its number now.
 */
class LinuxProcesses {
  private readonly open = new Map<number, { session: number; group: number; file: number }>();
  /** The sessions whose processes were looked for. */
  private looked: ReadonlySet<number> = new Set();
  /** The sessions of other keepers' commands and terminals, as the last look
   * found them: started by a program of this one's name that is not this one,
   * nor process 1, which in a container may be the worker and gets everyone's
   * orphans. Another program's may still be among them; a guard then only
   * waits a little. */
  private others: ReadonlySet<number> = new Set();
  private readonly buffer = Buffer.allocUnsafeSlow(8 * 1024);

  /** What the processes of `sessions` and of other keepers' commands hold.
   * `look`: looks for new processes too, and always does for a session it has
   * not looked at. */
  read(sessions: ReadonlySet<number>, look: boolean): ProcessMemory[] {
    if (look || [...sessions].some((session) => !this.looked.has(session))) this.find(sessions);
    const found: ProcessMemory[] = [];
    for (const [pid, process] of this.open) {
      try {
        if (!sessions.has(process.session) && !this.others.has(process.session)) throw new Error("Its command is no longer asked about");
        const status = this.buffer.toString("latin1", 0, readSync(process.file, this.buffer, 0, this.buffer.length, 0));
        const bytes = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? 0) * 1024;
        found.push({ session: process.session, group: process.group, own: bytes("RssAnon") + bytes("VmSwap"), shared: bytes("RssShmem") });
      } catch {
        this.open.delete(pid);
        closeSync(process.file);
      }
    }
    return found;
  }

  private find(sessions: ReadonlySet<number>): void {
    this.looked = new Set(sessions);
    const all = new Map<number, NonNullable<ReturnType<typeof parseLinuxProcStat>>>();
    for (const pid of procPids()) {
      try {
        const fields = parseLinuxProcStat(readFileSync(`/proc/${pid}/stat`, "latin1"));
        if (fields && fields.state !== "Z" && fields.state !== "X") all.set(pid, fields);
      } catch {
        // Gone since the directory was read.
      }
    }
    // `bun`, whatever its installation calls it: npm's is `bun.exe`.
    const program = (pid: number) => all.get(pid)?.command.split(/[.-]/)[0], own = program(process.pid);
    this.others = new Set([...all].filter(([pid, { session, parent }]) => pid === session && pid !== process.pid && parent !== process.pid && parent !== 1 && program(parent) === own).map(([pid]) => pid));
    for (const [pid, { session, pgid }] of all) {
      if (!sessions.has(session) && !this.others.has(session)) continue;
      try {
        const known = this.open.get(pid);
        this.open.set(pid, { session, group: pgid, file: openSync(`/proc/${pid}/status`, "r") });
        if (known) closeSync(known.file);
      } catch {
        // Gone since it was listed.
      }
    }
  }
}

/** macOS' list of processes with what each holds (`ri_phys_footprint`: what it
 * has in memory, compressed or swapped out); null until `prepareRunMemory` has
 * loaded it, and off macOS. */
let darwinProcesses: ((sessions: ReadonlySet<number>) => ProcessMemory[]) | null = null;
let prepared: Promise<void> | undefined;

/** Loads what a `RunMeter` calls through bun:ffi on macOS, once per process.
 * Never fails: without it, no command of a Mac is measured. (On Windows, the
 * caller loads `windows-native`.) */
export function prepareRunMemory(): Promise<void> {
  prepared ??= (async () => {
    if (process.platform !== "darwin") return;
    try {
      const { dlopen, FFIType, ptr } = await import("bun:ffi");
      const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
        // int proc_listallpids(void *buffer, int buffersize): how many it wrote.
        proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        // int proc_pid_rusage(int pid, int flavor, rusage_info_t *buffer)
        proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
        getsid: { args: [FFIType.i32], returns: FFIType.i32 },
        getpgid: { args: [FFIType.i32], returns: FFIType.i32 },
      });
      // Room for more than any Mac runs; the list is cut there, never past the buffer.
      const pids = new Int32Array(16_384), usage = new BigUint64Array(12);
      darwinProcesses = (sessions) => {
        const count = Math.min(pids.length, Math.max(0, symbols.proc_listallpids(ptr(pids), pids.byteLength)));
        const found: ProcessMemory[] = [];
        for (const pid of pids.subarray(0, count)) {
          if (pid <= 0) continue;
          const session = symbols.getsid(pid);
          // rusage_info_v0: a 16-byte UUID, then 64-bit counters; the footprint is at byte 72.
          if (!sessions.has(session) || symbols.proc_pid_rusage(pid, 0, ptr(usage)) !== 0) continue;
          found.push({ session, group: symbols.getpgid(pid), own: Number(usage[9]), shared: 0 });
        }
        return found;
      };
    } catch {
      // Not loadable: no command is measured.
    }
  })();
  return prepared;
}

/** Measures commands again and again. */
export class RunMeter {
  private readonly linux = new LinuxProcesses();

  /** What each of `runs` holds now; null where this machine cannot tell. A
   * command whose processes are gone, or can't be asked, holds nothing.
   * Without `look`, Linux counts what an earlier look found, which a machine
   * without memory can still answer at once. */
  measure(runs: readonly MeasuredRun[], look = true): RunsMemory | null {
    const measured = new Map<string, RunMemory>(runs.map((run) => [run.id, { bytes: 0, groups: [] }]));
    if (process.platform === "win32") {
      for (const run of runs) {
        if (!run.job) continue;
        for (const pid of runJobProcesses(run.job)) measured.get(run.id)!.bytes += windowsProcessMemory(pid) ?? 0;
      }
      return { runs: measured, other: null };
    }
    if (process.platform !== "linux" && !darwinProcesses) return null;
    const sessions = new Map(runs.map((run) => [run.pid, run.id] as const)), asked = new Set(sessions.keys());
    const shared = new Map<number, number>(), others = new Map<number, number>();
    for (const process of darwinProcesses?.(asked) ?? this.linux.read(asked, look)) {
      const { session } = process, id = sessions.get(session);
      shared.set(session, Math.max(shared.get(session) ?? 0, process.shared));
      if (id === undefined) {
        others.set(session, (others.get(session) ?? 0) + process.own);
        continue;
      }
      const run = measured.get(id)!;
      run.bytes += process.own;
      if (!run.groups.includes(process.group)) run.groups.push(process.group);
    }
    for (const [session, bytes] of shared) {
      const id = sessions.get(session);
      if (id === undefined) others.set(session, others.get(session)! + bytes);
      else measured.get(id)!.bytes += bytes;
    }
    return { runs: measured, other: darwinProcesses ? null : Math.max(0, ...others.values()) };
  }
}
