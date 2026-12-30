import path from "node:path";
import { Worker } from "node:worker_threads";

/**
 * A directory's changes on Windows, with everything beneath it, from
 * `ReadDirectoryChangesExW` called through `bun:ffi`. Bun's own recursive
 * `fs.watch` reads them into a buffer of 4 KB on the event loop, which a burst
 * overflows at once: with another process writing, it named 51 of 200 new
 * files, and 622 of 5,000. Read here, all of them are named.
 *
 * - **A reader thread** per watch (`node:worker_threads`) holds the directory
 *   open and asks for its changes again right after each answer, so nothing
 *   waits for a busy event loop. Between two answers Windows keeps the changes
 *   in a buffer of the size asked for (1 MB); one that runs over loses them
 *   and says so (`onOverflow`).
 * - Events travel to the event loop as Windows wrote them, a few milliseconds'
 *   worth in one message, and are parsed there.
 * - **What is asked for**: names created, deleted and renamed, sizes and write
 *   times. A write to an entry changes its directory's write time as well, which
 *   Windows reports for the directory: those say nothing new and are dropped
 *   (`directory`, from the attributes the extended events carry).
 * - **ReFS**, as a Dev Drive is one, has no extended events. There the thread
 *   asks with `ReadDirectoryChangesW`, whose events name a path alone, and looks
 *   itself whether one whose write time changed is a directory.
 * - The directory is opened for everyone to rename and delete, so a watch holds
 *   nothing up but the deletion of the watched directory itself.
 * - **Closing** sets a shared flag that the thread looks at every 250 ms; it
 *   then takes its request back and closes the directory.
 */

const ACTION = { added: 1, removed: 2, modified: 3, renamedFrom: 4, renamedTo: 5 } as const;
const DIRECTORY_ATTRIBUTE = 0x10;
/** In the place of an event's action: it says nothing new. */
const DROPPED = 0;

/** One change: `path` as Windows names it from the watched directory, with `/`. */
export type WindowsWatchEvent = { path: string; action: number };

export type WindowsWatchOptions = {
  /** Changes in Windows' order, in batches. */
  onEvents: (events: WindowsWatchEvent[]) => void;
  /** Changes were lost: more came than the buffer holds. */
  onOverflow: () => void;
  /** The watch ended by itself: no further change arrives. */
  onError: (error: Error) => void;
};

/** The reader thread (evaluated in a `node:worker_threads` worker). */
const READER = `
const { parentPort, workerData } = require("node:worker_threads");
const { directory, stop } = workerData;
const SIZE = 1 << 20;
const FILTER = 0x1 | 0x2 | 0x8 | 0x10; // file names, directory names, sizes, write times
const WAIT_TIMEOUT = 258, ERROR_IO_PENDING = 997, ERROR_NOTIFY_ENUM_DIR = 1022, EXTENDED = 2;
// ERROR_INVALID_FUNCTION (ReFS), ERROR_NOT_SUPPORTED, ERROR_INVALID_LEVEL: a file system without extended events.
const NOT_EXTENDED = [1, 50, 124];
const MODIFIED = 3, NO_ATTRIBUTES = 0xffffffff;
let call = null, handle = -1n, event = null, extended = true;
try {
  const { dlopen, ptr } = require("bun:ffi");
  call = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
    CreateEventW: { args: ["ptr", "i32", "i32", "ptr"], returns: "ptr" },
    ReadDirectoryChangesExW: { args: ["i64", "ptr", "u32", "i32", "u32", "ptr", "ptr", "ptr", "i32"], returns: "i32" },
    ReadDirectoryChangesW: { args: ["i64", "ptr", "u32", "i32", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    GetFileAttributesW: { args: ["ptr"], returns: "u32" },
    WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
    GetOverlappedResult: { args: ["i64", "ptr", "ptr", "i32"], returns: "i32" },
    CancelIoEx: { args: ["i64", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
  }).symbols;
  const failed = (what, code) => { throw new Error(what + " failed (Windows error " + code + ")"); };
  const flag = new Int32Array(stop);
  const name = Buffer.from(directory + "\\0", "utf16le");
  // FILE_LIST_DIRECTORY; every way of sharing; OPEN_EXISTING; FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED.
  handle = call.CreateFileW(name, 0x1, 0x7, null, 3, 0x02000000 | 0x40000000, null);
  if (handle === -1n) failed("Opening the directory", call.GetLastError());
  event = call.CreateEventW(null, 1, 0, null);
  if (!event) failed("CreateEvent", call.GetLastError());
  // Windows writes to these while the thread does something else: each on memory of its own that stays where it is.
  const buffer = new Uint8Array(new ArrayBuffer(SIZE));
  const overlapped = new Uint8Array(new ArrayBuffer(32));
  const read = new Uint32Array(new ArrayBuffer(4));
  // OVERLAPPED: { ULONG_PTR Internal, InternalHigh; DWORD Offset, OffsetHigh; HANDLE hEvent; }, the event at 24.
  const ask = () => {
    overlapped.fill(0);
    new DataView(overlapped.buffer).setBigUint64(24, BigInt(event), true);
    if (extended ? call.ReadDirectoryChangesExW(handle, ptr(buffer), SIZE, 1, FILTER, null, ptr(overlapped), null, EXTENDED)
      : call.ReadDirectoryChangesW(handle, ptr(buffer), SIZE, 1, FILTER, null, ptr(overlapped), null)) return;
    const code = call.GetLastError();
    if (code === ERROR_NOTIFY_ENUM_DIR) { parentPort.postMessage({ type: "overflow" }); return ask(); }
    if (extended && NOT_EXTENDED.includes(code)) { extended = false; return ask(); }
    if (code !== ERROR_IO_PENDING) failed(extended ? "ReadDirectoryChangesEx" : "ReadDirectoryChanges", code);
  };
  // FILE_NOTIFY_INFORMATION: { DWORD NextEntryOffset, Action, FileNameLength; WCHAR FileName[]; }.
  const dropDirectories = (part, length) => {
    const view = new DataView(part.buffer);
    for (let at = 8; at < 8 + length; ) {
      const next = view.getUint32(at, true);
      if (view.getUint32(at + 4, true) === MODIFIED) {
        const changed = Buffer.concat([Buffer.from(directory + "\\\\", "utf16le"), part.subarray(at + 12, at + 12 + view.getUint32(at + 8, true)), Buffer.alloc(2)]);
        const attributes = call.GetFileAttributesW(changed);
        if (attributes !== NO_ATTRIBUTES && attributes & 0x10) view.setUint32(at + 4, 0, true);
      }
      if (!next) return;
      at += next;
    }
  };
  // Windows completes a request that it answers at once as well as one that waits.
  ask();
  parentPort.postMessage({ type: "ready" });
  let pending = [], size = 0;
  const send = () => {
    if (!size) return;
    const message = new Uint8Array(size);
    let at = 0;
    for (const part of pending) { message.set(part, at); at += part.length; }
    pending = []; size = 0;
    parentPort.postMessage(message.buffer, [message.buffer]);
  };
  for (;;) {
    // What came gathers for a moment, so that a burst travels in few messages.
    const waited = call.WaitForSingleObject(event, size ? 5 : 250);
    if (Atomics.load(flag, 0)) break;
    if (waited === WAIT_TIMEOUT) { send(); continue; }
    if (waited !== 0) failed("WaitForSingleObject", call.GetLastError());
    if (!call.GetOverlappedResult(handle, ptr(overlapped), ptr(read), 0)) {
      const code = call.GetLastError();
      if (code !== ERROR_NOTIFY_ENUM_DIR) failed("Reading the directory's changes", code);
      read[0] = 0;
    }
    const bytes = read[0];
    let part = null;
    if (bytes) {
      // Each part starts with its length and the kind of its events, 8 bytes, so that what follows stays aligned.
      part = new Uint8Array(8 + Math.ceil(bytes / 8) * 8);
      new DataView(part.buffer).setUint32(0, bytes, true);
      new DataView(part.buffer).setUint32(4, extended ? 1 : 0, true);
      part.set(buffer.subarray(0, bytes), 8);
      pending.push(part); size += part.length;
    } else { send(); parentPort.postMessage({ type: "overflow" }); }
    ask();
    // The next request is out already: Windows gathers what comes while the thread looks.
    if (part && !extended) dropDirectories(part, bytes);
    if (size >= 4 * SIZE) send();
  }
  call.CancelIoEx(handle, null);
  // Windows is done with the buffers only once the request ended.
  call.GetOverlappedResult(handle, ptr(overlapped), ptr(read), 1);
} catch (error) {
  parentPort.postMessage({ type: "error", message: String((error && error.message) || error) });
} finally {
  if (call && handle !== -1n) call.CloseHandle(handle);
  if (call && event) call.CloseHandle(event);
  parentPort.postMessage({ type: "closed" });
}
`;

/** How long `open` waits for the reader thread to start. */
const READER_START_MS = 10_000;

/** One watched directory and its reader thread; see the module comment. */
export class WindowsWatch {
  private closed = false;
  private ended = false;
  private constructor(
    private readonly stop: Int32Array,
    private readonly worker: Worker,
  ) {}

  /** Watches `directory` (absolute) and everything beneath it. Changes made after this resolves are reported. */
  static async open(directory: string, options: WindowsWatchOptions): Promise<WindowsWatch> {
    const stop = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(READER, { eval: true, workerData: { directory: path.win32.toNamespacedPath(directory), stop: stop.buffer } });
    worker.unref();
    const watch = new WindowsWatch(stop, worker);
    await new Promise<void>((resolve, reject) => {
      let started = false;
      const timer = setTimeout(() => {
        watch.close();
        reject(new Error("the watcher's reader thread did not start within 10 s"));
      }, READER_START_MS);
      const end = (error: Error) => {
        clearTimeout(timer);
        if (watch.ended) return;
        watch.ended = true;
        const closing = watch.closed;
        watch.closed = true;
        if (!started) reject(error);
        else if (!closing) options.onError(error);
      };
      worker.on("message", (message: unknown) => {
        if (message instanceof ArrayBuffer) {
          if (!watch.closed) options.onEvents(parseWindowsEvents(message));
          return;
        }
        const { type, message: detail } = (message ?? {}) as { type?: unknown; message?: unknown };
        if (type === "ready") {
          started = true;
          clearTimeout(timer);
          resolve();
        } else if (type === "overflow") {
          if (!watch.closed) options.onOverflow();
        } else if (type === "error") end(new Error(String(detail ?? "unknown").slice(0, 300)));
      });
      worker.on("error", (error) => end(error instanceof Error ? error : new Error(String(error))));
      worker.on("exit", () => end(new Error("the watcher's reader thread exited")));
    });
    return watch;
  }

  /** Stops the watch and its reader thread. Repeatable. */
  close(): void {
    this.closed = true;
    Atomics.store(this.stop, 0, 1);
  }
}

const names = new TextDecoder("utf-16le");

/** The events of a reader's message: parts of `FILE_NOTIFY_EXTENDED_INFORMATION` or `FILE_NOTIFY_INFORMATION` records,
 * each after its length and which of the two it is. A directory whose own write time changed is left out: what changed
 * in it is an event of its own. */
export function parseWindowsEvents(message: ArrayBuffer): WindowsWatchEvent[] {
  const view = new DataView(message);
  const events: WindowsWatchEvent[] = [];
  for (let part = 0; part + 8 <= message.byteLength; ) {
    const length = view.getUint32(part, true), extended = view.getUint32(part + 4, true) === 1, start = part + 8;
    for (let at = start; at < start + length; ) {
      const next = view.getUint32(at, true);
      const action = view.getUint32(at + 4, true);
      const directory = extended && (view.getUint32(at + 56, true) & DIRECTORY_ATTRIBUTE) !== 0;
      const name = extended ? new Uint8Array(message, at + 84, view.getUint32(at + 80, true)) : new Uint8Array(message, at + 12, view.getUint32(at + 8, true));
      if (action !== DROPPED && !(directory && action === ACTION.modified)) events.push({ path: names.decode(name).replaceAll("\\", "/"), action });
      if (!next) break;
      at += next;
    }
    part = start + Math.ceil(length / 8) * 8;
  }
  return events;
}
