import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { BrowserKeeper, type BrowserAdapterPrincipal } from "./keeper";
import { BrowserKeeperError, type BrowserKeeperMessage } from "./protocol";

export type BrowserKeeperIpcOptions = {
  keeper: BrowserKeeper;
  socketPath: string;
  /** Authentication must bind installation + user + owner; an unverified hello is NOT authority. */
  authenticate: (token: string) => BrowserAdapterPrincipal | null;
  maxFrameBytes?: number;
  maxConnections?: number;
};
export type BrowserKeeperIpc = { close(): Promise<void> };

/** One bounded JSON request/reply per private Unix connection. No raw requests/errors are logged. */
export async function serveBrowserKeeper(options: BrowserKeeperIpcOptions): Promise<BrowserKeeperIpc> {
  const { keeper, socketPath, authenticate } = options;
  const directory = fs.lstatSync(path.dirname(socketPath));
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) {
    throw new BrowserKeeperError("unsafe_socket_directory");
  }
  // Do not unlink someone else's listener, or silently recover from an unproven stale socket.
  // Maintenance can remove a stale socket after acquiring the exclusive ledger lock.
  const maxFrameBytes = options.maxFrameBytes ?? 3 * 1024 * 1024;
  const maxConnections = options.maxConnections ?? 64;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    if (sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    socket.setTimeout(60_000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let handled = false;
    const reply = (data: unknown) => {
      if (!socket.destroyed) socket.end(`${JSON.stringify(data)}\n`);
    };
    socket.on("data", (chunk: Buffer) => {
      if (handled) {
        socket.destroy();
        return;
      }
      if (buffer.byteLength + chunk.byteLength > maxFrameBytes) {
        socket.destroy();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end === -1) return;
      handled = true;
      if (end !== buffer.byteLength - 1) {
        socket.destroy();
        return;
      }
      let principal: BrowserAdapterPrincipal | null;
      let message: unknown;
      try {
        const value = JSON.parse(buffer.subarray(0, end).toString("utf8"));
        buffer = Buffer.alloc(0);
        if (
          !value ||
          typeof value !== "object" ||
          Object.keys(value).sort().join(",") !== "message,token" ||
          typeof value.token !== "string" ||
          value.token.length < 16 ||
          value.token.length > 4096
        )
          throw new Error();
        principal = authenticate(value.token);
        message = value.message;
      } catch {
        reply({ ok: false, code: "invalid_request" });
        return;
      }
      if (!principal) {
        reply({ ok: false, code: "unauthorized_peer" });
        return;
      }
      // This promise intentionally has no socket-abort signal, and may outlive its requesting adapter.
      void keeper.handle(message, principal).then(
        (result) => reply({ ok: true, result }),
        (error) => reply({ ok: false, code: error instanceof BrowserKeeperError ? error.code : "keeper_error" }),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o600);
        resolve();
      } catch (error) {
        server.close();
        reject(error);
      }
    });
  });
  return {
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

/** No automatic retries: caller resubmits the SAME operation ID to reconcile a lost response. */
export function callBrowserKeeper(options: {
  socketPath: string;
  token: string;
  message: BrowserKeeperMessage;
  timeoutMs?: number;
  maxReplyBytes?: number;
}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(options.socketPath);
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (error: Error | null, result?: unknown) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };
    socket.setTimeout(options.timeoutMs ?? 60_000, () => finish(new BrowserKeeperError("response_lost")));
    socket.once("error", () => finish(new BrowserKeeperError("transport_unavailable")));
    socket.once("close", () => finish(new BrowserKeeperError("response_lost")));
    socket.once("connect", () => socket.write(`${JSON.stringify({ token: options.token, message: options.message })}\n`));
    socket.on("data", (chunk: Buffer) => {
      if (buffer.byteLength + chunk.byteLength > (options.maxReplyBytes ?? 17 * 1024 * 1024)) {
        finish(new BrowserKeeperError("reply_too_large"));
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end === -1) return;
      try {
        const reply = JSON.parse(buffer.subarray(0, end).toString("utf8"));
        if (reply.ok === true) finish(null, reply.result);
        else finish(new BrowserKeeperError(typeof reply.code === "string" ? reply.code : "invalid_reply"));
      } catch {
        finish(new BrowserKeeperError("invalid_reply"));
      }
    });
  });
}
