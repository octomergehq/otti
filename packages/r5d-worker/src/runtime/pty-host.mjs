// node-pty's Unix FD integration needs Node, not Bun. This helper belongs to the
// keeper lifetime, never the adapter. Its IPC is inherited anonymous pipes only.
// On Windows node-pty runs the terminal in a pseudo console (ConPTY), whose
// terminal has no fd: input goes through its write(), and a hang-up closes
// the pseudo console. The keeper starts this helper there through the
// terminal's job host, hidden, in the terminal's job.
import process from "node:process";
import { Buffer } from "node:buffer";
import { write, writeSync, constants, openSync, closeSync, lstatSync, fstatSync, fchmodSync, readSync, realpathSync, existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import readline from "node:readline";

/** `<code>: <what to fix>`, the one line a refused helper prints and the keeper logs. */
const refusal = (code, detail) => new Error(`${code}: ${detail}`);

/** The node-pty releases this helper is proven with: 1.2.0-beta.18 in the
 * published worker (prebuilt binaries for macOS and for Linux with glibc
 * 2.28 or newer, on x64 and arm64, and for Windows), and 1.1.0 for runs from
 * source and the host runtime. Their UnixTerminal both expose `fd`. */
const NODE_PTY_VERSIONS = ["1.2.0-beta.18", "1.1.0"];
const windows = process.platform === "win32";
/** Windows: how long input waits after a resize of the pseudo console (`settleResize`). */
const WINDOWS_RESIZE_SETTLE_MS = 50;

/** node-pty 1.1.0 ships Darwin's spawn-helper without executable permission;
 * 1.2.0-beta.18's tarball has it executable, so for it this only verifies (and
 * repairs a copy whose mode a package manager dropped). The worker already
 * executes from the package tree that holds the helper, so like its CLI
 * entrypoint checks this refuses foreign owners and world-writable modes, not
 * group write: Homebrew creates /opt/homebrew/lib group-writable for the admin
 * group, and npm installs group-writable files under a 0002 umask. */
export function ensureDarwinSpawnHelperPermissions({ platform = process.platform, arch = process.arch, currentUid = process.getuid?.(), requirePty = createRequire(import.meta.url) } = {}) {
  if (platform !== "darwin") return false;
  if (!["x64", "arm64"].includes(arch) || !Number.isSafeInteger(currentUid)) throw refusal("pty_native_helper_unsupported", `darwin-${arch} is not a supported platform`);
  const manifest = requirePty("node-pty/package.json");
  const packageRoot = path.dirname(requirePty.resolve("node-pty/package.json"));
  if (manifest.name !== "node-pty" || !NODE_PTY_VERSIONS.includes(manifest.version)) throw refusal("pty_native_helper_version", `${packageRoot} is ${manifest.name}@${manifest.version}; node-pty ${NODE_PTY_VERSIONS.join(" or ")} is required`);
  const library = path.dirname(requirePty.resolve("node-pty/lib/unixTerminal.js"));
  const selected = requirePty("node-pty/lib/utils.js").loadNativeModule("pty");
  const directory = path.resolve(library, selected.dir);
  const allowed = ["build/Release", "build/Debug", `prebuilds/darwin-${arch}`].flatMap(relative => [path.join(packageRoot, relative), path.join(packageRoot, "lib", relative)]);
  if (!allowed.includes(directory)) throw refusal("pty_native_helper_path", `node-pty loaded its native module from ${directory}`);
  const filename = path.join(directory, "spawn-helper");
  let ancestor = path.parse(filename).root;
  for (const segment of path.dirname(filename).slice(ancestor.length).split(path.sep).filter(Boolean)) {
    ancestor = path.join(ancestor, segment);
    const info = lstatSync(ancestor);
    const unsafe = info.isSymbolicLink() ? "a symbolic link" : !info.isDirectory() ? "not a directory" : ![0, currentUid].includes(info.uid) ? `owned by uid ${info.uid}` : (info.mode & 0o002) && !(info.mode & 0o1000) ? "writable by every user" : undefined;
    if (unsafe) throw refusal("pty_native_helper_unsafe", `${ancestor} is ${unsafe}`);
  }
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    const unsafe = !before.isFile() ? "not a regular file" : before.nlink !== 1 ? "hard-linked" : ![0, currentUid].includes(before.uid) ? `owned by uid ${before.uid}` : before.mode & 0o7000 ? "setuid, setgid or sticky" : before.mode & 0o002 ? "writable by every user" : before.size < 1 || before.size > 1024 * 1024 ? `${before.size} bytes` : undefined;
    if (unsafe) throw refusal("pty_native_helper_unsafe", `${filename} is ${unsafe}`);
    const target = before.mode | ((before.mode & 0o444) >> 2);
    if (!(target & 0o111)) throw refusal("pty_native_helper_not_executable", `${filename} is not readable`);
    if (target === before.mode) return false;
    if (before.uid !== currentUid) throw refusal("pty_native_helper_not_owned", `${filename} is not executable and belongs to root`);
    const bytes = Buffer.alloc(before.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw refusal("pty_native_helper_changed", `${filename} changed while it was checked`);
    const named = lstatSync(filename);
    if (named.dev !== before.dev || named.ino !== before.ino || named.isSymbolicLink()) throw refusal("pty_native_helper_changed", `${filename} changed while it was checked`);
    fchmodSync(fd, target & 0o777);
    const after = fstatSync(fd), sameName = lstatSync(filename), sameBytes = Buffer.alloc(before.size);
    if (after.dev !== before.dev || after.ino !== before.ino || after.uid !== before.uid || after.nlink !== 1 || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.mode !== target || sameName.dev !== before.dev || sameName.ino !== before.ino || readSync(fd, sameBytes, 0, sameBytes.length, 0) !== sameBytes.length || !bytes.equals(sameBytes)) throw refusal("pty_native_helper_changed", `${filename} changed while it was made executable`);
    return true;
  } finally { closeSync(fd); }
}

/** node-pty's prebuilt Linux binaries are built for glibc. On musl one loads,
 * since musl ignores symbol versions, and then crashes at the first spawn,
 * so only a source build of node-pty (`build/Release`) is used there. */
export function refuseMuslPrebuild({ platform = process.platform, requirePty = createRequire(import.meta.url), musl = () => readdirSync("/lib").some((name) => name.startsWith("ld-musl-")) } = {}) {
  if (platform !== "linux") return;
  let onMusl = false;
  try { onMusl = musl(); } catch { /* No /lib to read: not musl as far as this tells. */ }
  if (!onMusl) return;
  const packageRoot = path.dirname(requirePty.resolve("node-pty/package.json"));
  if (["build/Release/pty.node", "build/Debug/pty.node"].some((file) => existsSync(path.join(packageRoot, file)))) return;
  throw refusal("pty_native_helper_unavailable", "this machine uses musl libc, and node-pty's prebuilt Linux binaries need glibc 2.28 or newer");
}

/** Windows: node-pty loads its pseudo console module only when it opens the
 * first terminal, so the preflight loads it, and the console-list module a
 * hang-up uses, here (the prebuilt `prebuilds/win32-<arch>`, which needs no
 * install script). */
export function loadWindowsConpty({ platform = process.platform, requirePty = createRequire(import.meta.url) } = {}) {
  if (platform !== "win32") return;
  const { loadNativeModule } = requirePty("node-pty/lib/utils.js");
  for (const name of ["conpty", "conpty_console_list"]) loadNativeModule(name);
}

async function startPtyHost() {
let pty;
try {
  ensureDarwinSpawnHelperPermissions();
  refuseMuslPrebuild();
  loadWindowsConpty();
  // After the helper check, so a native module that cannot load is reported the same way.
  pty = (await import("node-pty")).default;
} catch (error) {
  const reason = String(error?.message ?? error).replace(/\s+/g, " ").trim().slice(0, 500);
  // Synchronous: a pipe write on macOS may not flush before exit.
  writeSync(2, `${reason.startsWith("pty_native_helper_") ? reason : `pty_native_helper_unavailable: ${reason}`}\n`);
  process.exit(78);
}
if (process.argv[2] === "--preflight") { process.stdout.write("pty-preflight-ok\n"); return; }

let terminal;
let initialized = false;
let terminalExited = false;
/** Windows: when the last resize happened (`writeTerminal`), and whether the
 * pseudo console asked for win32-input-mode (`CSI ? 9001 h`), in which it
 * takes key events as `CSI Vk;Sc;Uc;Kd;Cs;Rc _`. The end of its output is
 * kept to find that request across two pieces of output. */
let resizedAt = 0;
let win32InputMode = false;
let outputTail = "";
/** The keeper asked for no more output for now (`PtySession.pause`). node-pty
 * drops what is still unread 200 ms after the shell exited, so a shell that
 * exits meanwhile ends the pause (`exitWatch`). */
let paused = false;
let exitWatch;
function setPaused(value) {
  paused = value;
  clearInterval(exitWatch);
  if (!paused) {
    terminal.resume();
    return;
  }
  terminal.pause();
  exitWatch = setInterval(() => {
    try {
      process.kill(terminal.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") setPaused(false);
    }
  }, 50);
}
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const input = readline.createInterface({ input: process.stdin });
let serial = Promise.resolve();
input.on("line", (line) => {
  serial = serial.then(async () => {
    try {
      const message = JSON.parse(line);
      if (!initialized) {
        if (message.method !== "start") throw new Error("Expected initialization");
        initialized = true;
        // `verbatim` (Windows, cmd): argv[1] is the rest of the program's
        // command line as it is written, which node-pty passes on as it is.
        terminal = pty.spawn(message.argv[0], windows && message.verbatim === true ? message.argv.slice(1).join(" ") : message.argv.slice(1), {
          cwd: message.cwd,
          // A pseudo console sets no TERM, as a POSIX terminal's `name` does:
          // Git Bash's programs (vim, less) read it.
          env: windows && !Object.keys(message.env).some((name) => name.toUpperCase() === "TERM") ? { ...message.env, TERM: "xterm-256color" } : message.env,
          name: "xterm-256color",
          cols: message.cols,
          rows: message.rows,
          ...(windows ? {} : { encoding: null }),
        });
        // node-pty's UnixTerminal exposes fd (1.1.x and 1.2.0-beta.18). Fail closed if this pinned native
        // contract changes; its public write() only enqueues and cannot ACK delivery. Windows' terminal
        // has none: there write() is all there is.
        if (!windows && (!Number.isSafeInteger(terminal.fd) || terminal.fd < 0)) throw new Error("PTY descriptor unavailable");
        send({ event: "ready", pid: terminal.pid });
        terminal.onData((data) => {
          // Windows' terminal emits text (node-pty decodes the pseudo
          // console's UTF-8 itself); the stream carries bytes.
          if (windows && typeof data === "string") {
            const seen = outputTail + data;
            const asked = Math.max(seen.lastIndexOf("\x1b[?9001h"), seen.lastIndexOf("\x1b[?9001l"));
            if (asked >= 0) win32InputMode = seen[asked + 7] === "h";
            outputTail = seen.slice(-7);
            data = Buffer.from(data, "utf8");
          }
          if (!Buffer.isBuffer(data)) {
            shutdown();
            return;
          }
          if (!send({ event: "data", data: data.toString("base64") })) terminal.pause();
        });
        process.stdout.on("drain", () => {
          if (!terminalExited && !paused) terminal.resume();
        });
        terminal.onExit(({ exitCode, signal }) => {
          terminalExited = true;
          input.close();
          process.stdin.destroy();
          // Flush all queued output and the final event before process exit.
          // A Windows exit code is 32 bits (node-pty reports it unsigned):
          // signed, as receipts keep every Windows exit code.
          process.stdout.end(JSON.stringify({ event: "exit", exitCode: windows ? exitCode | 0 : exitCode, signal }) + "\n", () => process.exit(0));
        });
        return;
      }
      if (terminalExited) return;
      if (message.method === "hangup") {
        hangUp();
        return;
      }
      if (message.method === "pause" || message.method === "resume") {
        setPaused(message.method === "pause");
        return;
      }
      try {
        if (message.method === "write") await writeTerminal(message.data);
        else if (message.method === "resize") {
          terminal.resize(message.cols, message.rows);
          if (windows) settleResize();
        } else throw new Error("Unknown method");
        if (!terminalExited) send({ event: "ack", id: message.id });
      } catch {
        if (!terminalExited) send({ event: "action-error", id: message.id });
      }
    } catch {
      shutdown();
    }
  });
});
/** Windows: Git Bash's runtime (MSYS2, as Cygwin) sometimes loses the first
 * key that reaches it after its pseudo console was resized
 * (msys2/msys2-runtime#409; measured: `stty size` typed after a resize ran
 * as `tty size` after 4 of 8 resizes). A key event it skips, a Shift press
 * and release, goes first, and what is typed waits
 * WINDOWS_RESIZE_SETTLE_MS: then 32 of 32 resizes kept every key. Only a
 * pseudo console that takes win32-input-mode gets it; another would read it
 * as text. */
function settleResize() {
  if (win32InputMode) terminal.write("\x1b[16;42;0;1;16;1_\x1b[16;42;0;0;0;1_");
  resizedAt = Date.now();
}
async function writeTerminal(data) {
  if (windows) {
    const wait = resizedAt + WINDOWS_RESIZE_SETTLE_MS - Date.now();
    if (wait > 0) await delay(wait);
    if (terminalExited) throw new Error("Unknown input outcome");
    terminal.write(data);
    return;
  }
  const buffer = Buffer.from(data, "utf8");
  let offset = 0;
  const deadline = Date.now() + 1500;
  while (offset < buffer.length) {
    if (terminalExited || Date.now() > deadline) throw new Error("Unknown input outcome");
    try {
      offset += await new Promise((resolve, reject) =>
        write(terminal.fd, buffer, offset, buffer.length - offset, (error, count) => (error ? reject(error) : resolve(count))),
      );
    } catch (error) {
      if (error.code !== "EAGAIN" && error.code !== "EINTR") throw error;
      await delay(5);
    }
  }
}
function shutdown() {
  if (terminal && !terminalExited) {
    if (windows) {
      try {
        terminal.kill();
      } catch {
        /* Already gone. */
      }
    } else {
      try {
        process.kill(-terminal.pid, "SIGKILL");
      } catch {
        /* Already gone. */
      }
      try {
        terminal.kill("SIGKILL");
      } catch {
        /* Already gone. */
      }
    }
  }
  process.exit(1);
}
/** Windows: the hang-up the keeper asks for (`PtySession.hangup`), as closing
 * a console window is: node-pty closes the pseudo console, and its programs
 * get CTRL_CLOSE_EVENT. The shell's exit then ends this helper as any exit
 * does; what outlasts it, the keeper ends with the terminal's job. */
function hangUp() {
  try {
    terminal.kill();
  } catch {
    shutdown();
  }
}
input.on("close", () => {
  if (!terminalExited) shutdown();
});
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// Windows: Ctrl+Break to the job host's process group, which this helper is
// in, as the keeper sends it to a run it holds no helper channel for.
if (windows) process.on("SIGBREAK", shutdown);
process.stdout.on("error", shutdown);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) startPtyHost();
