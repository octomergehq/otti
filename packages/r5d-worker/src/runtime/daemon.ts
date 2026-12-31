import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { windowsAccessProblem } from "@ricsam/r5d-api/private-access";
import { loadWindowsNative, windowsNativeProblem, WindowsApiError } from "@ricsam/r5d-api/windows-native";
import { prepareHostMemory } from "../host-memory";
import { HostExecutor, type HostExecutorHooks } from "./executor";
import { answeredByDisk, DISK_ANSWER_MS, ExecutorConfig, ExecutorError, isStartNonAdmissionCode, MAX_FRAME_BYTES, type ExecutorConfig as Config, type StreamFrame, type StreamSink } from "./protocol";
import { preflightNativePty } from "./pty";
import { nativePtyBlockedOnMusl } from "./pty-support";
import { prepareRunMemory } from "./run-memory";
import { storeFailure } from "./storage";

const windows = process.platform === "win32";
/** The run controls. One that fails before anything was sent to its process
 * answers `invalid_request` whatever failed: every worker release reads that
 * as "nothing was sent" (`definiteControlRefusal`). */
const RUN_CONTROLS: readonly unknown[] = ["write", "resize", "cancel"];

/** Removes the socket file a previous keeper left. Its store lock (held by
 * the caller) already excludes a second live keeper; the file must be this
 * user's. On Windows `lstat` of an AF_UNIX socket file fails (EACCES: it is
 * a reparse point), so its owner and access list are read instead. */
function removeStaleSocket(socketPath: string): void {
  if (windows) {
    let problem: string | null;
    try {
      problem = windowsAccessProblem(socketPath, "file");
    } catch (error) {
      // 2, 3: no such file or directory.
      if (error instanceof WindowsApiError && (error.code === 2 || error.code === 3)) return;
      throw error;
    }
    if (problem) throw new ExecutorError("unsafe_socket_path", `${socketPath}: ${problem}`);
    unlinkSync(socketPath);
    return;
  }
  try {
    const stat = lstatSync(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new ExecutorError("unsafe_socket_path");
    unlinkSync(socketPath); // Store lock already excludes a second live keeper.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Start only from the process that owns the executor, the personal keeper
 * (`keeper-main.ts`), never from an adapter. `hooks` belong to that process. */
export async function startHostExecutor(input: Config, hooks: HostExecutorHooks = {}) {
  // A native Windows remote asks Windows itself for private paths, process
  // identities, its boot and its job objects.
  if (windows && !(await loadWindowsNative())) throw new ExecutorError("unsupported_platform", `The keeper needs the Windows API: ${windowsNativeProblem()}`);
  const config = ExecutorConfig.parse(input);
  // What the executor watches of the machine's memory (`memory-guard.ts`).
  await Promise.all([prepareHostMemory(), prepareRunMemory()]);
  let terminals = false;
  if (windows) {
    // On Windows the keeper (Bun) never loads node-pty itself: its helper,
    // under Node, opens every terminal in a pseudo console (ConPTY), so
    // terminals are offered when node-pty loads there.
    try {
      preflightNativePty();
      terminals = true;
    } catch {
      /* Capability absent; PTY admission fails closed. */
    }
  } else if (!nativePtyBlockedOnMusl()) {
    // On musl, node-pty's glibc binary would load and crash the first
    // terminal.
    let pty: typeof import("node-pty") | undefined;
    try {
      pty = await import("node-pty");
    } catch {
      /* Capability absent; PTY admission fails closed. */
    }
    if (pty) {
      preflightNativePty(); // Before executor creation or any admission receipt.
      terminals = true;
    }
  }
  const executor = new HostExecutor(config, terminals, hooks);
  const socketPath = config.socketPath ?? join(config.stateDir, "executor.sock");
  const sockets = new Set<Socket>();
  // Connections whose request is answered with one reply (not a subscription)
  // and has not closed yet: a draining close lets their replies arrive.
  const replying = new Set<Socket>();
  let closing: Promise<void> | undefined;
  let pending = 0;
  const server = createServer((socket) => {
    // Reserve transport headroom for authenticated authority renewal even when resource calls fill their queue.
    if (sockets.size >= 72) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      replying.delete(socket);
    });
    socket.on("error", () => {});
    socket.setTimeout(10000, () => socket.destroy());
    let bytes = Buffer.alloc(0);
    let received = false;
    socket.on("data", (chunk: Buffer) => {
      if (received) {
        socket.destroy();
        return;
      }
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      const newline = bytes.indexOf(10);
      if (newline < 0) return;
      received = true;
      if (newline !== bytes.length - 1) {
        socket.destroy();
        return;
      }
      let request: unknown;
      try {
        request = JSON.parse(bytes.subarray(0, newline).toString("utf8"));
      } catch {
        socket.end(JSON.stringify({ ok: false, error: { code: "invalid_request" } }) + "\n");
        return;
      }
      const method = (request as { command?: { method?: unknown } } | null)?.command?.method;
      const authorityHint = method === "authority";
      // The hint only selects queue headroom; executor.handle still validates and authenticates it.
      if (pending >= 72 || (pending >= 64 && !authorityHint)) {
        socket.end(JSON.stringify({ ok: false, error: { code: "ipc_busy" } }) + "\n");
        return;
      }
      pending++;
      let sink: StreamSink | undefined;
      let ready: (() => void) | undefined;
      if (method !== "subscribe") replying.add(socket);
      // The disk may take longer than the ten seconds of any other answer.
      if (answeredByDisk(method)) socket.setTimeout(DISK_ANSWER_MS);
      if (method === "subscribe") {
        // A subscription keeps its socket: frames follow the admission reply
        // for as long as the PTY lives, so the one-request idle timeout must
        // not cut it. Closing the socket, from either side, ends the subscription.
        socket.setTimeout(0);
        sink = {
          ready: new Promise<void>((resolve) => {
            ready = resolve;
          }),
          send: (frame: StreamFrame) =>
            new Promise<void>((resolve, reject) => {
              if (socket.destroyed || socket.writableEnded) return reject(new ExecutorError("stream_closed"));
              if (socket.write(JSON.stringify(frame) + "\n")) resolve();
              else socket.once("drain", resolve);
            }),
          end: () => socket.end(),
        };
        const bound = sink;
        socket.once("close", () => executor.unsubscribe(bound));
      }
      void executor
        .handle(request, sink)
        .then(
          (result) => {
            if (!sink) return socket.end(JSON.stringify({ ok: true, result }) + "\n");
            socket.write(JSON.stringify({ ok: true, result }) + "\n");
            ready!();
          },
          (error: unknown) => {
            // A request the store failed (a full disk, a lock that outlasted
            // the wait for it) is not an invalid one: it answers
            // `store_failed` with SQLite's reason, which the worker's log
            // repeats (`renewalFailure`).
            const failure = RUN_CONTROLS.includes(method) ? null : storeFailure(error);
            socket.end(
              JSON.stringify({
                ok: false,
                error: {
                  code: error instanceof ExecutorError ? error.code : failure ? "store_failed" : "invalid_request",
                  ...(failure ? { detail: failure } : {}),
                  ...((request as { command?: { method?: unknown } } | null)?.command?.method === "start" &&
                  error instanceof ExecutorError &&
                  error.rejectedBeforeAdmission &&
                  isStartNonAdmissionCode(error.code)
                    ? { rejectedBeforeAdmission: true }
                    : {}),
                },
              }) + "\n",
            );
          },
        )
        .finally(() => {
          pending--;
        });
    });
  });
  try {
    removeStaleSocket(socketPath);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    // On Windows the socket file takes the access list of its private
    // directory, as 0600 does on POSIX.
    if (!windows) chmodSync(socketPath, 0o600);
  } catch (error) {
    await executor.close();
    throw error;
  }
  const own = windows ? null : lstatSync(socketPath);
  /** Whether callers still find this server at its path. Whoever deletes the
   * worker's folder takes the socket away, and the next keeper there makes its
   * own. (Windows answers `lstat` of a socket with another error than that of a
   * missing file, and there the store stays, which keeps the next one out.) */
  function isReachable(): boolean {
    try {
      const now = lstatSync(socketPath);
      return !own || (now.ino === own.ino && now.dev === own.dev);
    } catch (error) {
      return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
    }
  }
  return {
    executor,
    socketPath,
    isReachable,
    /** `drainMs` stops accepting connections first and lets replies already
     * being answered reach their callers (up to that long) before the
     * remaining sockets are cut; the default cuts them at once. */
    close(options: { drainMs?: number } = {}): Promise<void> {
      return (closing ??= (async () => {
        // Closing the server deletes the file at its path. That can be the next
        // keeper's socket: then the listener ends with this process.
        const closed = isReachable() ? new Promise<void>((resolve) => server.close(() => resolve())) : Promise.resolve(void server.unref());
        const drainUntil = Date.now() + Math.max(0, options.drainMs ?? 0);
        while (replying.size && Date.now() < drainUntil) await new Promise((resolve) => setTimeout(resolve, 10));
        for (const socket of sockets) socket.destroy();
        await closed;
        await executor.close();
      })());
    },
  };
}
