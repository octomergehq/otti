import { readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import type { WorkerLoadReport } from "@ricsam/r5d-api/worker-capacity";

type Memory = NonNullable<WorkerLoadReport["memory"]>;

/** A cgroup v2 root's memory limit and use: a container's own, which the
 * host's numbers would overstate. Null outside such a container, or when the
 * limit is no smaller than the host. */
function containerMemory(hostTotal: number): Memory | null {
  try {
    const limit = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    if (!/^\d+$/.test(limit) || Number(limit) >= hostTotal) return null;
    const current = Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim());
    // Page cache the kernel reclaims under pressure is not in use.
    const inactiveFile = Number(/^inactive_file (\d+)$/m.exec(readFileSync("/sys/fs/cgroup/memory.stat", "utf8"))?.[1] ?? 0);
    if (!Number.isFinite(current)) return null;
    const totalBytes = Number(limit);
    return { totalBytes, availableBytes: Math.max(0, Math.min(totalBytes, totalBytes - (current - inactiveFile))) };
  } catch {
    return null;
  }
}

/** Reads `kern.memorystatus_level` (see `systemMemory`); null until
 * `prepareHostLoad` has loaded it, and off macOS. */
let macosMemoryLevel: (() => number | null) | null = null;
let prepared: Promise<void> | undefined;

/**
 * Loads what `sampleHostLoad` reads through bun:ffi, once per process: on
 * macOS, `sysctlbyname` for the memory macOS counts as available. Never
 * fails: what cannot be loaded leaves its measurement null.
 */
export function prepareHostLoad(): Promise<void> {
  prepared ??= (async () => {
    if (process.platform !== "darwin") return;
    try {
      const { dlopen, FFIType, ptr } = await import("bun:ffi");
      const library = dlopen("/usr/lib/libSystem.B.dylib", {
        // int sysctlbyname(const char *name, void *oldp, size_t *oldlenp, void *newp, size_t newlen)
        sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
      });
      const name = new TextEncoder().encode("kern.memorystatus_level\0");
      macosMemoryLevel = () => {
        // An unsigned int; size_t has 64 bits on arm64 and x86-64 alike.
        const level = new Uint32Array(1), size = new BigUint64Array([4n]);
        if (library.symbols.sysctlbyname(ptr(name), ptr(level), ptr(size), null, 0) !== 0 || size[0] !== 4n) return null;
        return level[0]! <= 100 ? level[0]! : null;
      };
    } catch {
      // No bun:ffi or no sysctlbyname: the memory stays unknown.
    }
  })();
  return prepared;
}

/**
 * The memory the system reports available, outside a container. On Linux
 * `os.freemem()` is the kernel's MemAvailable. On macOS it counts free pages
 * only, so a healthy Mac read as nearly full (98% in use on an 8 GiB Mac that
 * `memory_pressure` found 83% free). There it is `kern.memorystatus_level`
 * instead: the percentage `memory_pressure` prints as "System-wide memory free
 * percentage", from which the kernel derives its memory pressure levels. It
 * counts every page that is neither wired nor held by the compressor (free,
 * speculative, active and inactive pages), since macOS drops or compresses
 * those in memory when new work needs them; what it leaves in use is wired
 * and compressed memory. Unknown (null) on macOS when it cannot be read.
 */
function systemMemory(totalBytes: number): Memory | null {
  if (process.platform !== "darwin") return { totalBytes, availableBytes: Math.min(totalBytes, os.freemem()) };
  const level = macosMemoryLevel?.() ?? null;
  return level === null ? null : { totalBytes, availableBytes: Math.round((totalBytes * level) / 100) };
}

/** The load of the worker's host, measured when the worker reports
 * its metadata: load averages and the CPUs this process may use, memory (a
 * container's limit when one applies; what the system reports available
 * otherwise, `systemMemory`) and the file system holding `root`. A
 * measurement that fails is null; none of them ever fails the report. Cheap:
 * a few small reads, a sysctl on macOS and one statfs. macOS's memory is
 * known from the first report after `prepareHostLoad` completes. */
export function sampleHostLoad(root: string): Pick<WorkerLoadReport, "cpu" | "memory" | "disk"> {
  void prepareHostLoad();
  let cpu: WorkerLoadReport["cpu"] = null, memory: WorkerLoadReport["memory"] = null, disk: WorkerLoadReport["disk"] = null;
  try {
    // Windows reports no load average (always zeros).
    if (process.platform !== "win32") {
      const [load1 = 0, load5 = 0, load15 = 0] = os.loadavg();
      const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
      if (cores > 0) cpu = { cores, load1: round(load1), load5: round(load5), load15: round(load15) };
    }
  } catch {}
  try {
    const totalBytes = os.totalmem();
    memory = containerMemory(totalBytes) ?? systemMemory(totalBytes);
  } catch {}
  try {
    const stat = statfsSync(root);
    disk = { totalBytes: Number(stat.blocks) * Number(stat.bsize), availableBytes: Number(stat.bavail) * Number(stat.bsize) };
    if (!Number.isFinite(disk.totalBytes) || !Number.isFinite(disk.availableBytes)) disk = null;
  } catch {}
  return { cpu, memory, disk };
}

const round = (value: number) => Math.round(value * 100) / 100;
