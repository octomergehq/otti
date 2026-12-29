import os from "node:os";
import { Worker } from "node:worker_threads";

/**
 * Linux's inotify, called through `bun:ffi`. Bun's `fs.watch` keeps
 * about 1.8 KB of memory per watched directory (measured with Bun 1.4.5 on
 * a Linux x64 server: 100,000 non-recursive watches took 175 MB and 1 s, and
 * closing them 1.5 s); a watch made here costs inotify's own kernel memory
 * and a few hundred bytes of the watcher's bookkeeping (100,000 in 0.4 s,
 * closed in 60 ms), so a worker can watch as many directories as the user's
 * `fs.inotify.max_user_watches` allows.
 *
 * - **One descriptor** (`inotify_init1`, non-blocking): watches are added and
 *   removed on the JavaScript thread (`inotify_add_watch`, `inotify_rm_watch`),
 *   and a failure answers its `errno` name (`ENOSPC`, `ENOENT`, …).
 * - **A reader thread** drains the descriptor: a `node:worker_threads` worker
 *   polls it (`poll`, 250 ms at a time, to notice a close) and reads every
 *   event the kernel holds into one message, 5 ms after the first arrives, so
 *   a burst travels in few messages. The kernel's queue
 *   (`fs.inotify.max_queued_events`, 16,384 by default) then overflows only
 *   while that thread cannot run, never because the event loop is busy (30,000
 *   files written while the event loop was blocked: 90,000 events, none lost).
 *   Messages queue without bound until the event loop takes them.
 * - **Closing** sets a shared flag: the reader closes the descriptor when it
 *   sees it (within 250 ms), which drops every watch at once; nothing is added
 *   or removed after `close()`, so no other descriptor of that number is ever
 *   touched.
 * - glibc (`libc.so.6`) and musl have every function used; x64 and arm64
 *   only, whose `struct inotify_event` and `struct pollfd` layouts and errno
 *   values are those written here.
 */

export const IN = {
  MODIFY: 0x2,
  ATTRIB: 0x4,
  CLOSE_WRITE: 0x8,
  MOVED_FROM: 0x40,
  MOVED_TO: 0x80,
  CREATE: 0x100,
  DELETE: 0x200,
  DELETE_SELF: 0x400,
  MOVE_SELF: 0x800,
  UNMOUNT: 0x2000,
  Q_OVERFLOW: 0x4000,
  IGNORED: 0x8000,
  ONLYDIR: 0x01000000,
  DONT_FOLLOW: 0x02000000,
  EXCL_UNLINK: 0x04000000,
  ISDIR: 0x40000000,
} as const;

/** One event as the kernel reports it: `name` (bytes, without its padding) for an entry of the watched directory, null for the directory itself. `wd` -1 with `IN.Q_OVERFLOW`: events were lost. */
export type InotifyEvent = { wd: number; mask: number; cookie: number; name: Uint8Array | null };

export type InotifyOptions = {
  /** Events in the kernel's order, in batches. */
  onEvents: (events: InotifyEvent[]) => void;
  /** The reader thread failed or ended by itself: no further event arrives. */
  onError: (error: Error) => void;
};

/** What inotify does not do on this host, and why (`Inotify.open` throws it). */
export class InotifyUnavailableError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "InotifyUnavailableError";
  }
}

/** Hints for the failures that mean a limit was reached. */
export const INOTIFY_LIMIT_HINTS: Record<string, string> = {
  ENOSPC: "the user's inotify watch limit (fs.inotify.max_user_watches) is reached",
  EMFILE: "the user's inotify instance limit (fs.inotify.max_user_instances) or the open file limit is reached",
  ENFILE: "the system's open file limit is reached",
  ENOMEM: "the kernel has no memory for more inotify watches",
};

const IN_NONBLOCK = 0o4000;
const IN_CLOEXEC = 0o2000000;
const EVENT_HEADER = 16;
const ERRNO_NAMES = new Map(Object.entries(os.constants.errno).map(([name, value]) => [value as number, name]));
const errnoName = (value: number) => ERRNO_NAMES.get(value) ?? `errno ${value}`;
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Libc = {
  name: string;
  init(flags: number): number;
  add(fd: number, path: Uint8Array, mask: number): number;
  remove(fd: number, wd: number): number;
  close(fd: number): number;
  errno(): number;
};

let loaded: Promise<Libc | string> | undefined;
/** The C library's inotify functions, loaded once per process; a string says why they cannot be. */
function loadLibc(): Promise<Libc | string> {
  loaded ??= (async () => {
    if (process.platform !== "linux") return `inotify is Linux's, not ${process.platform}'s`;
    if (os.endianness() !== "LE" || (process.arch !== "x64" && process.arch !== "arm64")) return `inotify's event layout is not known for ${process.arch}`;
    let ffi: typeof import("bun:ffi");
    try {
      ffi = await import("bun:ffi");
    } catch (error) {
      return `bun:ffi is unavailable (${describe(error).slice(0, 200)})`;
    }
    const { dlopen, FFIType, read } = ffi;
    const symbols = {
      inotify_init1: { args: [FFIType.i32], returns: FFIType.i32 },
      inotify_add_watch: { args: [FFIType.i32, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
      inotify_rm_watch: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
      __errno_location: { args: [], returns: FFIType.ptr },
    } as const;
    for (const name of libcNames()) {
      try {
        const library = dlopen(name, symbols);
        const { symbols: call } = library;
        return {
          name,
          init: (flags) => call.inotify_init1(flags),
          add: (fd, file, mask) => call.inotify_add_watch(fd, file, mask),
          remove: (fd, wd) => call.inotify_rm_watch(fd, wd),
          close: (fd) => call.close(fd),
          // Read right after the failing call, on the same thread.
          errno: () => {
            const location = call.__errno_location();
            return location ? read.i32(location, 0) : 0;
          },
        } satisfies Libc;
      } catch {
        // Not this C library: the next one.
      }
    }
    return "no C library with inotify was found";
  })();
  return loaded;
}

/** The names of Linux's C libraries: glibc's, then musl's. */
export function libcNames(): string[] {
  const arch = process.arch === "x64" ? "x86_64" : "aarch64";
  return ["libc.so.6", `libc.musl-${arch}.so.1`];
}

/** The reader thread (evaluated in a `node:worker_threads` worker). */
const READER = `
const { parentPort, workerData } = require("node:worker_threads");
const { fd, stop, libc } = workerData;
let library = null;
try {
  const { dlopen, FFIType, ptr } = require("bun:ffi");
  library = dlopen(libc, {
    poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
    read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  });
  const flag = new Int32Array(stop);
  // struct pollfd { int fd; short events; short revents; }
  const pollfd = new Int16Array(4);
  new Int32Array(pollfd.buffer, 0, 1)[0] = fd;
  pollfd[2] = 1; // POLLIN
  const SIZE = 1 << 20, ROOM = 65536;
  const buffer = new Uint8Array(SIZE);
  parentPort.postMessage({ type: "ready" });
  while (!Atomics.load(flag, 0)) {
    pollfd[3] = 0;
    const ready = library.symbols.poll(ptr(pollfd), 1, 250);
    if (ready < 0) { Bun.sleepSync(10); continue; } // EINTR
    if (ready === 0) continue;
    if (pollfd[3] & (8 | 32)) throw new Error("poll reported an error on the inotify descriptor (revents " + pollfd[3] + ")");
    // A burst gathers into one message.
    Bun.sleepSync(5);
    let used = 0;
    while (SIZE - used >= ROOM) {
      const read = Number(library.symbols.read(fd, ptr(buffer, used), SIZE - used));
      if (read <= 0) break; // EAGAIN: nothing more for now
      used += read;
    }
    if (used) {
      const message = buffer.buffer.slice(0, used);
      parentPort.postMessage(message, [message]);
    }
  }
} catch (error) {
  parentPort.postMessage({ type: "error", message: String((error && error.message) || error) });
} finally {
  if (library) library.symbols.close(fd);
  parentPort.postMessage({ type: "closed" });
}
`;

/** How long `open` waits for the reader thread to start. */
const READER_START_MS = 10_000;

/** One inotify instance and its reader thread; see the module comment. */
export class Inotify {
  private closed = false;
  private ended = false;
  private constructor(
    private readonly libc: Libc,
    private readonly fd: number,
    private readonly stop: Int32Array,
    private readonly worker: Worker,
  ) {}

  /** Opens an instance with its reader thread. Throws `InotifyUnavailableError` with the reason when inotify cannot be used. */
  static async open(options: InotifyOptions): Promise<Inotify> {
    const libc = await loadLibc();
    if (typeof libc === "string") throw new InotifyUnavailableError(libc);
    const fd = libc.init(IN_NONBLOCK | IN_CLOEXEC);
    if (fd < 0) {
      const code = errnoName(libc.errno());
      throw new InotifyUnavailableError(`inotify_init1 failed: ${code}${INOTIFY_LIMIT_HINTS[code] ? `, ${INOTIFY_LIMIT_HINTS[code]}` : ""}`, code);
    }
    const stop = new Int32Array(new SharedArrayBuffer(4));
    let worker: Worker;
    try {
      worker = new Worker(READER, { eval: true, workerData: { fd, stop: stop.buffer, libc: libc.name } });
    } catch (error) {
      libc.close(fd);
      throw new InotifyUnavailableError(`the inotify reader thread did not start: ${describe(error).slice(0, 300)}`);
    }
    worker.unref();
    const inotify = new Inotify(libc, fd, stop, worker);
    await new Promise<void>((resolve, reject) => {
      let started = false;
      const timer = setTimeout(() => {
        inotify.close();
        reject(new InotifyUnavailableError("the inotify reader thread did not start within 10 s"));
      }, READER_START_MS);
      worker.on("message", (message: unknown) => {
        if (!started && isMessage(message, "ready")) {
          started = true;
          clearTimeout(timer);
          resolve();
          return;
        }
        inotify.onMessage(message, options, started, (error) => {
          clearTimeout(timer);
          reject(new InotifyUnavailableError(`the inotify reader thread did not start: ${error.message.slice(0, 300)}`));
        });
      });
      worker.on("error", (error) => inotify.end(error instanceof Error ? error : new Error(String(error)), options, started, reject));
      worker.on("exit", () => inotify.end(new Error("the inotify reader thread exited"), options, started, reject));
    });
    return inotify;
  }

  /** Watches `path` (absolute) with `mask`: its watch descriptor (the one it already has when the inode is watched), or the `errno` name of the failure (`ENOSPC`, `ENOENT`, `ENOTDIR`, …). */
  add(path: string, mask: number): number | string {
    if (this.closed) return "EBADF";
    const wd = this.libc.add(this.fd, Buffer.from(`${path}\0`), mask);
    return wd >= 0 ? wd : errnoName(this.libc.errno());
  }

  /** Stops one watch; the kernel then reports `IN.IGNORED` for it. */
  remove(wd: number): void {
    if (!this.closed) this.libc.remove(this.fd, wd);
  }

  /** Stops every watch and the reader thread. Repeatable. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    Atomics.store(this.stop, 0, 1);
  }

  private onMessage(message: unknown, options: InotifyOptions, started: boolean, failStart: (error: Error) => void) {
    if (message instanceof ArrayBuffer) {
      if (!this.closed) options.onEvents(parseEvents(message));
      return;
    }
    if (isMessage(message, "error")) {
      const error = new Error(`the inotify reader thread failed: ${String((message as { message?: unknown }).message ?? "unknown")}`);
      if (!started) failStart(error);
      else this.end(error, options, true);
    }
  }

  /** The reader thread ended (it closed the descriptor where it got to). */
  private end(error: Error, options: InotifyOptions, started: boolean, reject?: (error: Error) => void) {
    if (this.ended) return;
    this.ended = true;
    const closing = this.closed;
    this.closed = true;
    if (!started) reject?.(new InotifyUnavailableError(`the inotify reader thread did not start: ${error.message.slice(0, 300)}`));
    else if (!closing) options.onError(error);
  }
}

function isMessage(message: unknown, type: string) {
  return !!message && typeof message === "object" && (message as { type?: unknown }).type === type;
}

/** `struct inotify_event` records: wd, mask, cookie, len, then `len` bytes of the NUL-padded name. */
export function parseEvents(buffer: ArrayBuffer): InotifyEvent[] {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const events: InotifyEvent[] = [];
  for (let offset = 0; offset + EVENT_HEADER <= buffer.byteLength; ) {
    const wd = view.getInt32(offset, true);
    const mask = view.getUint32(offset + 4, true);
    const cookie = view.getUint32(offset + 8, true);
    const length = view.getUint32(offset + 12, true);
    const start = offset + EVENT_HEADER;
    const limit = Math.min(start + length, buffer.byteLength);
    let end = start;
    while (end < limit && bytes[end] !== 0) end++;
    events.push({ wd, mask, cookie, name: end > start ? bytes.subarray(start, end) : null });
    offset = start + length;
  }
  return events;
}
