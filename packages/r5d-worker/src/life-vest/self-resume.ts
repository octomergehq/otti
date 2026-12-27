import fs from "node:fs";
import os from "node:os";
import type { Library } from "bun:ffi";

/**
 * The life vest's way back from a stop. A stopped process runs no code,
 * so it cannot notice its own stop, and every process that could resume it
 * may be stopped too: `kill(-1, SIGSTOP)` from any process of the user stops
 * all of the user's processes but the sender (procps' `kill -STOP -PGID`,
 * misread as `kill -STOP -1`, does that). The kernel's timers still run. A
 * POSIX timer (`timer_create`) whose signal is SIGCONT resumes its process
 * each time it fires: the kernel continues a stopped process as soon as
 * SIGCONT is generated for it, whatever the process does with the signal.
 *
 * The process catches SIGCONT, with a listener that does nothing. Since
 * Linux 6.13 the kernel parks a periodic timer whose signal is ignored when
 * it fires, and SIGCONT with its default action counts as ignored: such a
 * timer resumes its process at its first expiry and never again (measured on
 * Linux 7.0), so a later `kill -STOP -1` would keep the life vest stopped. A
 * caught signal is queued instead, and the timer is armed again as the signal
 * is delivered. The listener comes first: a handler installed later does not
 * revive a timer the kernel parked while SIGCONT had its default action.
 *
 * While the process runs, the timer is set again every half interval, so it
 * fires only once the process has stopped. In normal operation no SIGCONT is
 * delivered (Bun's handler restarts interrupted calls, SA_RESTART, but a
 * delivered signal still ends a wait such as epoll_wait, which an event loop
 * repeats), and a timer that was parked after all is set again once the
 * process runs. Not covered: a second stop in the instant between the
 * timer's signal being queued and delivered discards the signal, and the
 * timer stays parked while the process is stopped.
 *
 * Linux only, through `bun:ffi`: glibc has `timer_create` in libc.so.6 since
 * 2.34 and in librt.so.1 before, musl in its libc. macOS has no
 * `timer_create`, and nothing else there makes the kernel resume a process,
 * so a life vest on macOS stays stopped when every process of its user is
 * stopped at once (it still resumes the worker after any other stop).
 */
export const SELF_RESUME_INTERVAL_MS = 2_000;

export type SelfResume = { armed: true; intervalMs: number } | { armed: false; reason: string };

let armed: Promise<SelfResume> | undefined;

/** Arms the timer once per process; later calls answer the first outcome. */
export function armSelfResume(intervalMs = SELF_RESUME_INTERVAL_MS): Promise<SelfResume> {
  armed ??= arm(intervalMs);
  return armed;
}

/** Whether this process catches SIGCONT, as the kernel sees it (`SigCgt` in
 * /proc/self/status); null when that can't be read. */
function catchesSigcont(): boolean | null {
  try {
    const mask = /^SigCgt:\s*([0-9a-f]+)$/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1];
    return mask === undefined ? null : (BigInt(`0x${mask}`) & (1n << BigInt(os.constants.signals.SIGCONT - 1))) !== 0n;
  } catch {
    return null;
  }
}

async function arm(intervalMs: number): Promise<SelfResume> {
  if (process.platform !== "linux") return { armed: false, reason: `${process.platform === "darwin" ? "macOS" : process.platform} has no timer_create` };
  if (os.endianness() !== "LE" || process.arch.endsWith("32") || process.arch === "ia32" || process.arch === "arm")
    return { armed: false, reason: `the timer's layout is not known for ${process.arch}` };
  const ignore = () => {};
  let ready = false;
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi");
    const symbols = {
      timer_create: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      // timer_t is a pointer in glibc and musl: it travels as one 64-bit word.
      timer_settime: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    } as const;
    let library: Library<typeof symbols> | undefined;
    for (const name of ["libc.so.6", "librt.so.1", `libc.musl-${process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch}.so.1`]) {
      try {
        library = dlopen(name, symbols);
        break;
      } catch {
        // Not this libc, or not this symbol in it: the next one.
      }
    }
    if (!library) return { armed: false, reason: "no C library with timer_create was found" };
    // Caught before the timer exists (above).
    process.on("SIGCONT", ignore);
    if (catchesSigcont() === false) return { armed: false, reason: "SIGCONT could not be caught, which its timer needs to fire more than once on Linux 6.13 and later" };
    // struct sigevent (64 bytes on 64-bit Linux): sigev_value (8 bytes), then
    // sigev_signo and sigev_notify (SIGEV_SIGNAL = 0).
    const event = new Uint8Array(64);
    const view = new DataView(event.buffer);
    view.setInt32(8, os.constants.signals.SIGCONT, true);
    view.setInt32(12, 0, true);
    const timer = new BigUint64Array(1);
    const CLOCK_MONOTONIC = 1;
    if (library.symbols.timer_create(CLOCK_MONOTONIC, ptr(event), ptr(timer)) !== 0) return { armed: false, reason: "timer_create failed" };
    // struct itimerspec: it_interval, then it_value, each { tv_sec, tv_nsec }.
    const seconds = BigInt(Math.floor(intervalMs / 1000)), nanoseconds = BigInt((intervalMs % 1000) * 1_000_000);
    const spec = new BigInt64Array([seconds, nanoseconds, seconds, nanoseconds]);
    const set = () => library.symbols.timer_settime(timer[0]!, 0, ptr(spec), null);
    if (set() !== 0) return { armed: false, reason: "timer_settime failed" };
    // Set again while the process runs (above). A setting that fails leaves the
    // last one, which still fires; the interval never keeps the process alive.
    setInterval(set, Math.floor(intervalMs / 2)).unref();
    ready = true;
    return { armed: true, intervalMs };
  } catch (error) {
    return { armed: false, reason: `bun:ffi is unavailable (${error instanceof Error ? error.message.slice(0, 200) : String(error)})` };
  } finally {
    // A process without the timer keeps SIGCONT's default action.
    if (!ready) process.off("SIGCONT", ignore);
  }
}
