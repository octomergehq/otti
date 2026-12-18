import os from "node:os";
import type { Library } from "bun:ffi";

/**
 * The life vest's way back from a stop. A stopped process runs no code,
 * so it cannot notice its own stop, and every process that could resume it
 * may be stopped too: `kill(-1, SIGSTOP)` from any process of the user stops
 * all of the user's processes but the sender (procps' `kill -STOP -PGID`,
 * misread as `kill -STOP -1`, does that). The
 * kernel's timers still run. A POSIX timer (`timer_create`) whose signal is
 * SIGCONT resumes its process each time it fires, and a running process
 * discards it: SIGCONT's default action continues the process, and the life
 * vest installs no handler for it, so no call is interrupted.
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

async function arm(intervalMs: number): Promise<SelfResume> {
  if (process.platform !== "linux") return { armed: false, reason: `${process.platform === "darwin" ? "macOS" : process.platform} has no timer_create` };
  if (os.endianness() !== "LE" || process.arch.endsWith("32") || process.arch === "ia32" || process.arch === "arm")
    return { armed: false, reason: `the timer's layout is not known for ${process.arch}` };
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
    if (library.symbols.timer_settime(timer[0]!, 0, ptr(spec), null) !== 0) return { armed: false, reason: "timer_settime failed" };
    // The kernel holds the timer from here on; nothing above needs to stay alive.
    return { armed: true, intervalMs };
  } catch (error) {
    return { armed: false, reason: `bun:ffi is unavailable (${error instanceof Error ? error.message.slice(0, 200) : String(error)})` };
  }
}
