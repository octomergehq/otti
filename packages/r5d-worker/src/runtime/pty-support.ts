import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The platforms node-pty, which the worker opens terminals with, ships
 * binaries for (1.2.0-beta.18); its Linux binaries need glibc 2.28 or
 * newer, and on Windows it opens terminals in a pseudo console (ConPTY,
 * Windows 10 1809 or newer). */
const PREBUILT = new Set(["darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]);
const MINIMUM_GLIBC = [2, 28];

/** The C library of a Linux machine: musl when its loader is installed, else
 * glibc with the version the runtime reports (null when it reports none). */
function linuxLibc(): { family: "musl" } | { family: "glibc"; version: string | null } {
  try {
    if (readdirSync("/lib").some((name) => name.startsWith("ld-musl-"))) return { family: "musl" };
  } catch {
    // No /lib to read: not a musl system as far as this tells.
  }
  const report = (process as { report?: { getReport?: () => { header?: { glibcVersionRuntime?: unknown } } } }).report?.getReport?.();
  const version = report?.header?.glibcVersionRuntime;
  return { family: "glibc", version: typeof version === "string" ? version : null };
}

function olderGlibc(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major < MINIMUM_GLIBC[0]! || (major === MINIMUM_GLIBC[0] && minor < MINIMUM_GLIBC[1]!);
}

/** node-pty's prebuilt Linux binaries are built for glibc. On musl one even
 * loads, since musl ignores symbol versions, and then crashes the first
 * terminal it opens: there only a source build of node-pty
 * (`build/Release`) serves, so without one the keeper does not load node-pty. */
export function nativePtyBlockedOnMusl(resolve: (specifier: string) => string = createRequire(import.meta.url).resolve): boolean {
  if (process.platform !== "linux" || linuxLibc().family !== "musl") return false;
  let root: string;
  try {
    root = path.dirname(resolve("node-pty/package.json"));
  } catch {
    return false; // No node-pty at all: its import fails and says so.
  }
  return !["build/Release/pty.node", "build/Debug/pty.node"].some((file) => existsSync(path.join(root, file)));
}

/** The PTY helper's own `pty_native_helper_*` line, as the keeper sees it
 * (hidden on Windows, where the keeper has no console). */
function helperReason(): string {
  const node = Bun.which("node") ?? "node";
  const result = spawnSync(node, [fileURLToPath(new URL("./pty-host.mjs", import.meta.url)), "--preflight"], { encoding: "utf8", timeout: process.platform === "win32" ? 15_000 : 5000, windowsHide: true });
  const line = typeof result.stderr === "string" ? result.stderr.split("\n").find((text) => text.startsWith("pty_native_helper_")) : undefined;
  if (line) return line.slice(0, 300);
  if (result.error) return `Node.js could not run the terminal helper (${(result.error as NodeJS.ErrnoException).code ?? result.error.message})`;
  return result.status === 0 ? "the terminal helper loads now; restart the worker" : `the terminal helper exited with code ${result.status}`;
}

let reason: string | undefined;
/** Why this worker opens no terminals, in words for the person running it and
 * for a refused terminal. Agent commands and file tools never need one. */
export function terminalsUnavailableReason(): string {
  if (reason) return reason;
  const platform = `${process.platform}-${process.arch}`;
  const libc = process.platform === "linux" ? linuxLibc() : null;
  const why =
    libc?.family === "musl"
      ? "this machine uses musl libc (as Alpine Linux does), and node-pty, which opens them, ships Linux binaries for glibc 2.28 or newer only"
      : libc?.family === "glibc" && libc.version && olderGlibc(libc.version)
        ? `this machine has glibc ${libc.version}, and node-pty, which opens them, needs glibc 2.28 or newer`
        : !PREBUILT.has(platform)
          ? `node-pty, which opens them, has no binary for ${platform}`
          : `node-pty, which opens them, did not load: ${helperReason()}`;
  const machine = process.platform === "win32" ? "remote" : "worker";
  reason = `Terminals are unavailable on this ${machine}: ${why}. Agent commands and file tools still run. Terminals need Node.js and macOS, Linux with glibc 2.28 or newer, or Windows 10 1809 or newer, on x64 or arm64.`;
  return reason;
}
