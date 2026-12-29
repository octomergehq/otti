import { openSync, readSync } from "node:fs";
import os from "node:os";
import { windowsMemoryStatus, windowsNativeLoaded } from "@ricsam/r5d-api/windows-native";

/**
 * The memory of the machine a worker runs on, or of its container when that
 * has a limit: what the worker reports (`personal/host-load.ts`) and what its
 * keeper watches (`runtime/memory-guard.ts`).
 */
export type HostMemory = {
  totalBytes: number;
  /** What new work can get without anything being swapped out, as the system
   * reports it (`systemMemory`). */
  availableBytes: number;
  /** Swap: all of it, and what is free. Null where it can't be read, and on
   * macOS and Windows, which add swap as they need it, so that its size never
   * says that it is running out. */
  swap: { totalBytes: number; freeBytes: number } | null;
  /** How long some program has waited for memory, in milliseconds since the
   * system started (Linux's pressure stall information, `some total`): how
   * much it grows in a second tells how busy the machine is swapping. Its
   * averages follow only after seconds. Null where the system does not say. */
  stalledMs: number | null;
  /** How long all programs that had something to do waited for it at once
   * (`full total`): it stays low while one busy program goes on, and while
   * only a container runs into a limit of its own. Null like `stalledMs`. */
  stoppedMs: number | null;
  /** The system's own word that memory is critically low (macOS' pressure
   * level). Null where it gives none. */
  critical: boolean | null;
};

const number = (pattern: RegExp, text: string | null): number | null => {
  const match = text === null ? undefined : pattern.exec(text)?.[1];
  return match === undefined ? null : Number(match);
};
const CGROUP = "/sys/fs/cgroup";

/** The kernel's files this module reads, kept open: opening one takes memory
 * in the kernel, which waits where there is none. Null for one that is not
 * there. */
const files = new Map<string, number | null>();
const buffer = Buffer.allocUnsafeSlow(16 * 1024);
function kernelFile(path: string): string | null {
  try {
    let file = files.get(path);
    if (file === undefined) {
      files.set(path, null);
      files.set(path, (file = openSync(path, "r")));
    }
    return file === null ? null : buffer.toString("latin1", 0, readSync(file, buffer, 0, buffer.length, 0));
  } catch {
    return null;
  }
}

/** What a pressure file says; null where the kernel has none. */
function pressure(path: string): Pick<HostMemory, "stalledMs" | "stoppedMs"> {
  const text = kernelFile(path), ms = (micros: number | null) => (micros === null ? null : micros / 1000);
  return { stalledMs: ms(number(/^some .*\btotal=(\d+)$/m, text)), stoppedMs: ms(number(/^full .*\btotal=(\d+)$/m, text)) };
}

/** Linux's memory and swap, from `/proc/meminfo`. */
function linuxMemory(): (Pick<HostMemory, "totalBytes" | "availableBytes" | "swap">) | null {
  const text = kernelFile("/proc/meminfo");
  const bytes = (name: string) => {
    const kilobytes = number(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m"), text);
    return kilobytes === null ? null : kilobytes * 1024;
  };
  const totalBytes = bytes("MemTotal"), availableBytes = bytes("MemAvailable"), swapTotal = bytes("SwapTotal"), swapFree = bytes("SwapFree");
  if (totalBytes === null || availableBytes === null) return null;
  return { totalBytes, availableBytes: Math.min(totalBytes, availableBytes), swap: swapTotal === null || swapFree === null ? null : { totalBytes: swapTotal, freeBytes: swapFree } };
}

/** A cgroup v2 root's memory limit and use: a container's own, which the
 * host's numbers would overstate. Null outside such a container, or when the
 * limit is no smaller than the host. */
function containerMemory(host: Pick<HostMemory, "totalBytes" | "swap">): HostMemory | null {
  const limit = number(/^(\d+)\s*$/, kernelFile(`${CGROUP}/memory.max`)), current = number(/^(\d+)\s*$/, kernelFile(`${CGROUP}/memory.current`));
  if (limit === null || limit >= host.totalBytes || current === null) return null;
  // What files hold is not in use, used lately (active) or not: the kernel
  // drops it for new work, and takes back some of its own memory, before the
  // limit counts. A host's MemAvailable counts both as available too. The
  // files a program maps are active at once: with only the inactive ones, a
  // container that read many seemed to have nothing left.
  const stat = kernelFile(`${CGROUP}/memory.stat`), held = (name: string) => number(new RegExp(`^${name} (\\d+)$`, "m"), stat) ?? 0;
  const reclaimable = held("inactive_file") + held("active_file") + held("slab_reclaimable");
  return {
    totalBytes: limit,
    availableBytes: Math.max(0, Math.min(limit, limit - (current - reclaimable))),
    swap: containerSwap(host.swap),
    ...pressure(`${CGROUP}/memory.pressure`),
    critical: null,
  };
}

/** The swap a container may use: its own limit, or the host's where that has
 * less. Docker allows a container as much as it has memory unless told
 * otherwise, also on a host without any. */
function containerSwap(host: HostMemory["swap"]): HostMemory["swap"] {
  const limit = number(/^(\d+)\s*$/, kernelFile(`${CGROUP}/memory.swap.max`)), used = number(/^(\d+)\s*$/, kernelFile(`${CGROUP}/memory.swap.current`));
  if (limit === null || used === null) return host;
  const totalBytes = Math.min(limit, host?.totalBytes ?? limit);
  return { totalBytes, freeBytes: Math.max(0, Math.min(totalBytes - used, host?.freeBytes ?? totalBytes)) };
}

/** The sysctls of macOS this module reads, by number; null until
 * `prepareHostMemory` has loaded them, and off macOS. */
let sysctl: ((name: string) => number | null) | null = null;
let prepared: Promise<void> | undefined;

/**
 * Loads what `readHostMemory` reads through bun:ffi, once per process: on
 * macOS, `sysctlbyname` for the memory macOS counts as available and for its
 * pressure level. Never fails: what cannot be loaded leaves its measurement
 * null. (On Windows, the caller loads `windows-native`.)
 */
export function prepareHostMemory(): Promise<void> {
  prepared ??= (async () => {
    if (process.platform !== "darwin") return;
    try {
      const { dlopen, FFIType, ptr } = await import("bun:ffi");
      const library = dlopen("/usr/lib/libSystem.B.dylib", {
        // int sysctlbyname(const char *name, void *oldp, size_t *oldlenp, void *newp, size_t newlen)
        sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
      });
      const names = new Map<string, Uint8Array>();
      sysctl = (name) => {
        const encoded = names.get(name) ?? new TextEncoder().encode(`${name}\0`);
        names.set(name, encoded);
        // An unsigned int; size_t has 64 bits on arm64 and x86-64 alike.
        const value = new Uint32Array(1), size = new BigUint64Array([4n]);
        return library.symbols.sysctlbyname(ptr(encoded), ptr(value), ptr(size), null, 0) === 0 && size[0] === 4n ? value[0]! : null;
      };
    } catch {
      // No bun:ffi or no sysctlbyname: the memory stays unknown.
    }
  })();
  return prepared;
}

/** macOS' pressure levels are 1 (normal), 2 (warning) and 4 (critical). */
const MACOS_CRITICAL = 4;

/**
 * The memory the system reports available: on Linux the kernel's
 * MemAvailable, on Windows its available memory. On macOS, `os.freemem()`
 * counts free pages only, so a healthy Mac read as nearly full (98% in use on
 * an 8 GiB Mac that `memory_pressure` found 83% free). There it is
 * `kern.memorystatus_level` instead: the percentage `memory_pressure` prints
 * as "System-wide memory free percentage", from which the kernel derives its
 * memory pressure levels. It counts every page that is neither wired nor held by the compressor (free,
 * speculative, active and inactive pages), since macOS drops or compresses
 * those in memory when new work needs them; what it leaves in use is wired
 * and compressed memory. Unknown (null) on macOS when it cannot be read.
 */
function systemMemory(): HostMemory | null {
  if (process.platform === "linux") {
    const host = linuxMemory();
    return host && (containerMemory(host) ?? { ...host, ...pressure("/proc/pressure/memory"), critical: null });
  }
  const totalBytes = os.totalmem();
  if (process.platform === "darwin") {
    const level = sysctl?.("kern.memorystatus_level") ?? null;
    if (level === null || level > 100) return null;
    const pressureLevel = sysctl?.("kern.memorystatus_vm_pressure_level") ?? null;
    return { totalBytes, availableBytes: Math.round((totalBytes * level) / 100), swap: null, stalledMs: null, stoppedMs: null, critical: pressureLevel === null ? null : pressureLevel === MACOS_CRITICAL };
  }
  if (process.platform === "win32" && windowsNativeLoaded()) {
    return { ...windowsMemoryStatus(), swap: null, stalledMs: null, stoppedMs: null, critical: null };
  }
  return { totalBytes, availableBytes: Math.min(totalBytes, os.freemem()), swap: null, stalledMs: null, stoppedMs: null, critical: null };
}

/** The memory of this machine, or of this container when it has a limit; null
 * when it cannot be read. Cheap: a few small reads or one system call. */
export function readHostMemory(): HostMemory | null {
  try {
    return systemMemory();
  } catch {
    return null;
  }
}
