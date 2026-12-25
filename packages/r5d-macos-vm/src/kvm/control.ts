// The control socket of a running VM's runner (RuntimeControlServer in the
// native app): one JSON request, then one JSON answer. Only the VM's user can
// open it (mode 0600 in a private directory). The KVM sends its requests
// there: the runner drives the VM's screen, keyboard and pointer itself.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** The cache and runtime folder name the native app uses (its bundle ID). */
const RUNTIME_DIRECTORY_NAME = "dev.octomerge.macos-vm";

export type ScreenSize = { width: number; height: number };

/** One input event for the runner, in the screen's pixels: the pointer (buttons 1 left, 2 right, 4 middle), a key
 * (a macOS virtual key code) going down or up, a scroll in pixels or in lines of a mouse wheel (10 points each), or a
 * wait. A scroll's positive distances show what is below and to the right. */
export type InputEvent =
  | { type: "pointer"; x: number; y: number; buttons: number }
  | { type: "key"; code: number; down: boolean }
  | { type: "scroll"; pixelsX: number; pixelsY: number }
  | { type: "scroll"; deltaX: number; deltaY: number }
  | { type: "wait"; milliseconds: number };

/** A part of the screen, in its pixels from the top left. */
export type ScreenRegion = { x?: number; y?: number; width?: number; height?: number };

/** What text to read: `languages` are English by default, and with an empty list the runner tells the language. */
export type TextRequest = ScreenRegion & { languages?: string[] };

/** How long the screen has to have shown the same, and how long to wait for that (at most 30 seconds). */
export type Settle = { quietMilliseconds: number; timeoutMilliseconds: number };

/** How long reading text may take: macOS compiles its text recognition's models the first time, which takes half a
 * minute on a fast Mac. */
export const TEXT_TIMEOUT_MS = 290_000;

/** A line of text the runner read on the screen (with Vision, on the Mac), and its box in the screen's pixels. */
export type TextLine = { text: string; x: number; y: number; width: number; height: number; confidence: number };

export type RuntimeRequest = {
  command: string;
  /** Done in this order: `settle` waits until the screen has shown the same for `quietMilliseconds`, and the screenshot
   * and the text are of one picture. */
  kvm?: { input?: InputEvent[]; settle?: Settle; screenshot?: { path: string; maxWidth?: number; maxHeight?: number }; text?: TextRequest };
  /** `stop` and `stop-notice`: how long the command that asked goes on shutting macOS down; 0 when it has given up. */
  seconds?: number;
};

export type RuntimeResponse = {
  ok: boolean;
  state?: string;
  pid?: number;
  message?: string;
  kvm?: boolean;
  screen?: ScreenSize;
  image?: { path: string; width: number; height: number };
  text?: TextLine[];
};

/** The per-user temporary directory macOS gives every process ($TMPDIR, else confstr's DARWIN_USER_TEMP_DIR), where the
 * native app keeps its locks and control sockets: the same one the app finds with NSTemporaryDirectory(). */
export function darwinUserTemporaryDirectory(): string {
  const fromEnvironment = process.env.TMPDIR;
  if (fromEnvironment) return fromEnvironment;
  try {
    const value = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
    if (value) return value;
  } catch {
    // Not macOS, or getconf failed: fall back below.
  }
  return os.tmpdir();
}

/** Where the runner of VM `name` listens: `<runtime root>/<first 12 bytes of SHA-256(name), hex>.sock`, the runtime root
 * being `<state root>/.runtime` for `--state-root`, else `dev.octomerge.macos-vm` in the user's temporary directory
 * (VMPaths in the native app). */
export function controlSocketPath(name: string, stateRoot?: string): string {
  const runtimeRoot = stateRoot
    ? path.join(path.resolve(stateRoot), ".runtime")
    : path.join(darwinUserTemporaryDirectory(), RUNTIME_DIRECTORY_NAME);
  const runtimeName = createHash("sha256").update(name, "utf8").digest("hex").slice(0, 24);
  return path.join(runtimeRoot, `${runtimeName}.sock`);
}

export class VmNotRunningError extends Error {
  override name = "VmNotRunningError";
}

/** Sends `request` to the runner whose socket is `socketPath` and returns its answer. */
export function requestRuntime(socketPath: string, request: RuntimeRequest, timeoutMs = 10_000): Promise<RuntimeResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (error: Error | null, value?: RuntimeResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(
      () => finish(new Error(`The VM's runner didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`)),
      timeoutMs,
    );
    socket.once("connect", () => {
      socket.end(JSON.stringify(request));
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") finish(new VmNotRunningError(error.code));
      else finish(error);
    });
    socket.once("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        finish(new Error("The VM's runner closed its control socket without an answer."));
        return;
      }
      try {
        finish(null, JSON.parse(text) as RuntimeResponse);
      } catch {
        finish(new Error("The VM's runner answered with something other than JSON."));
      }
    });
  });
}
