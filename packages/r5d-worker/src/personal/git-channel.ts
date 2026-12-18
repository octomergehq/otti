/**
 * The worker's local Git channel: how a checkout's Git commands reach
 * storage. A checkout's `otti` remote is `git://storage.otti.invalid/<project>`,
 * and `core.gitProxy` runs `<worker root>/bin/otti-git-proxy` for it
 * (`git-proxy-main.ts`). The proxy speaks Git protocol v2 with Git and sends
 * each request here, over this private socket; this worker process forwards
 * it to storage through the relay (the `history` scope) and streams the
 * response back. Git commands of the platform, of agents and of people
 * therefore fetch history the same way, from any process of the worker's
 * user, with the worker's credentials never leaving this process.
 *
 * Wire (one request per connection): the proxy writes one JSON line
 * `{"repositoryId", "request": <base64 pkt-lines, empty for the capability
 * advertisement>}`; this side answers one JSON line `{"ok":true,"size":N}`
 * followed by exactly N response bytes, or `{"ok":false,"code","message"}`.
 */
import net from "node:net";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { StorageId } from "../runtime/workspace/storage-wire";
import { WorkspaceError } from "../runtime/workspace/contracts";
import { SHORT_PLATFORM_FAILURES, shortFailureRetryDelay } from "../runtime/workspace/storage-refusals";
import type { WorkspaceStorageClient } from "../runtime/workspace/storage-client";
import { recordHistoryChannelFailure } from "../runtime/workspace/history-channel-failures";

export const GIT_CHANNEL_SOCKET = "git.sock";
const HEADER_BYTES = 2 * 1024 * 1024;
/** Requests forwarded at once; storage's own Git read budget is four. */
const CONCURRENCY = 4;
/** Storage refuses a fetch while its Git read budget is spent, and the relay
 * or storage may not answer for a moment (a database connection the web
 * process could not get in time, or storage the web process could not
 * reach): an interactive Git
 * command waits a little rather than failing. Every request here is a read,
 * safe to send again: one refused for a short failure inside the platform
 * (`SHORT_PLATFORM_FAILURES`) is sent again for up to 20 s
 * (`shortFailureRetryDelay`). */
const RETRIED_CODES = SHORT_PLATFORM_FAILURES;
/** A refusal is logged at most this often per code. */
const REFUSAL_LOG_MS = 60_000;
/** Git's protocol v2 capability advertisement, the first exchange of every
 * Git fetch, names no refs: it is the same for every repository storage
 * serves. One copy is kept this long, saving each fetch a round trip. */
const ADVERTISEMENT_MAX_AGE_MS = 10 * 60_000;
const ADVERTISEMENT_MAX_BYTES = 64 * 1024;

const ChannelRequest = z.object({ repositoryId: StorageId, request: z.string().max(1_400_000) }).strict();
const ResponseChunk = z.object({
  transfer: z.string().uuid().nullable(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative(),
  data: z.string(),
});

export type GitChannel = { socketPath: string; close(): Promise<void>; served(): number };

/** A write to a Git proxy's connection that failed: the Git command, or the
 * proxy it started (`bin/otti-git-proxy`), closed it or stopped. */
class ProxyConnectionClosed extends Error {
  constructor(cause: Error) {
    super(`${(cause as NodeJS.ErrnoException).code ?? cause.name}: the Git command or its proxy (bin/otti-git-proxy) closed the connection`);
    this.name = "ProxyConnectionClosed";
  }
}

/** `storage` answers the client for a repository's requests (the `history`
 * scope of the account's projects), or null while the server or storage
 * cannot carry them over Git's protocol. */
export async function openGitChannel(options: {
  socketPath: string;
  storage: (repositoryId: string) => Promise<WorkspaceStorageClient | null>;
  log: (line: string) => void;
}): Promise<GitChannel> {
  // A worker process holds its root's lock, so a socket left here is its
  // predecessor's, which no longer listens.
  await fs.rm(options.socketPath, { force: true });
  let active = 0, served = 0;
  let advertisement: { bytes: Buffer; at: number } | null = null;
  const waiting: Array<() => void> = [];
  // A released slot passes straight to the next waiter.
  const slot = async () => {
    if (active >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  const sockets = new Set<net.Socket>();
  // The proxy keeps its side open until the answer is in, but a proxy of a
  // release before 2026-12 ended it once its request was written: this side
  // answers after that, so it must not end with it.
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    void serve(socket).catch(() => socket.destroy());
  });
  /** The request line. Read with listeners, not an async iterator: leaving
   * one early destroys the socket the response still has to go out on. */
  function header(socket: net.Socket) {
    return new Promise<string>((resolve, reject) => {
      let received = Buffer.alloc(0);
      const settle = (outcome: () => void) => {
        socket.off("data", data);
        socket.off("end", end);
        socket.off("error", failed);
        socket.pause();
        outcome();
      };
      const data = (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        const newline = received.indexOf(10);
        if (newline >= 0) settle(() => resolve(received.subarray(0, newline).toString("utf8")));
        else if (received.length > HEADER_BYTES) settle(() => reject(new WorkspaceError("invalid_request", "The Git proxy's request is too large")));
      };
      const end = () => settle(() => reject(new WorkspaceError("invalid_request", "The Git proxy sent no complete request")));
      const failed = (error: Error) => settle(() => reject(error));
      socket.on("data", data);
      socket.on("end", end);
      socket.on("error", failed);
    });
  }
  const write = (socket: net.Socket, bytes: Buffer | string) =>
    new Promise<void>((resolve, reject) => socket.write(bytes, (error) => (error ? reject(new ProxyConnectionClosed(error)) : resolve())));
  async function retried<T>(attempt: () => Promise<T>): Promise<T> {
    const started = Date.now();
    for (let index = 0; ; index++) {
      try {
        return await attempt();
      } catch (error) {
        if (!(error instanceof WorkspaceError) || !RETRIED_CODES.has(error.code)) throw error;
        const delay = shortFailureRetryDelay(index, Date.now() - started);
        if (delay === null) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  const read = (storage: WorkspaceStorageClient, request: Parameters<WorkspaceStorageClient["read"]>[0]) =>
    retried(async () => ResponseChunk.parse(await storage.read(request)));
  const loggedRefusals = new Map<string, number>();
  /** Logs `line` under `key` at most once a minute. */
  const logOnce = (key: string, line: string) => {
    if (Date.now() - (loggedRefusals.get(key) ?? 0) < REFUSAL_LOG_MS) return;
    loggedRefusals.set(key, Date.now());
    options.log(line);
  };
  async function serve(socket: net.Socket) {
    // The answer's size once its header went out, and how much of it
    // followed: past that point only a broken connection tells Git.
    let answerBytes = -1, sentBytes = 0;
    let repositoryId: string | undefined;
    try {
      const request = ChannelRequest.parse(JSON.parse(await header(socket)));
      repositoryId = request.repositoryId;
      if (!request.request && advertisement && Date.now() - advertisement.at < ADVERTISEMENT_MAX_AGE_MS) {
        const { bytes } = advertisement;
        await write(socket, `${JSON.stringify({ ok: true, size: bytes.length })}\n`);
        answerBytes = bytes.length;
        await write(socket, bytes);
        sentBytes = bytes.length;
        served++;
        socket.end();
        return;
      }
      await slot();
      try {
        const storage = await options.storage(request.repositoryId);
        if (!storage)
          throw new WorkspaceError("history_unavailable", "This worker cannot fetch history now: the server or its storage does not serve it yet, or the worker is still starting");
        const limit = await retried(() => storage.chunkBytes());
        let chunk = await read(storage, { method: "repository.uploadPack", repositoryId: request.repositoryId, request: request.request, limit });
        const { size, sha256, transfer } = chunk;
        const hash = createHash("sha256");
        const kept: Buffer[] | null = !request.request && size <= ADVERTISEMENT_MAX_BYTES ? [] : null;
        let offset = 0;
        await write(socket, `${JSON.stringify({ ok: true, size })}\n`);
        answerBytes = size;
        for (;;) {
          const bytes = Buffer.from(chunk.data, "base64");
          if (chunk.offset !== offset || chunk.nextOffset !== offset + bytes.length || chunk.size !== size || chunk.sha256 !== sha256 || (!bytes.length && offset < size))
            throw new WorkspaceError("invalid_response", "Storage's history response changed while it was read");
          hash.update(bytes);
          kept?.push(bytes);
          await write(socket, bytes);
          offset = sentBytes = chunk.nextOffset;
          if (offset >= size) break;
          if (!transfer) throw new WorkspaceError("invalid_response", "Storage's history response ended early");
          chunk = await read(storage, { method: "repository.uploadPackResponse", repositoryId: request.repositoryId, transfer, offset, limit });
        }
        if (hash.digest("hex") !== sha256) throw new WorkspaceError("invalid_response", "Storage's history response failed its checksum");
        if (kept) advertisement = { bytes: Buffer.concat(kept), at: Date.now() };
        served++;
        socket.end();
      } finally {
        release();
      }
    } catch (error) {
      // Once bytes went out, only a broken connection tells Git the response
      // is incomplete, and Git can say no more than that it ended early; nor
      // does a refusal reach Git over a connection its other side closed.
      // The worker's log says why then, and so does the refusal of the
      // platform's fetch that asked (history-channel-failures.ts), so such a
      // failure never goes unexplained. Storage's or the relay's failure is
      // named by its code and reason, the connection's by the system's code.
      const closed = error instanceof ProxyConnectionClosed;
      if (answerBytes >= 0 || closed) {
        const cause = error instanceof WorkspaceError
          ? `${error.code}${error.message && error.message !== error.code ? ` (${error.message.slice(0, 200)})` : ""}`
          : closed ? error.message : error instanceof Error ? error.name : "error";
        const what = answerBytes >= 0 ? `its answer broke off after ${sentBytes} of ${answerBytes} bytes` : "it could not answer";
        logOnce(`answer:${error instanceof WorkspaceError ? error.code : closed ? "closed" : "error"}`, `git channel: ${what}: ${cause}`);
        if (repositoryId) recordHistoryChannelFailure(repositoryId, `${what}: ${cause}`);
        socket.destroy();
        return;
      }
      const code = error instanceof WorkspaceError ? error.code : "history_unavailable";
      const message = error instanceof WorkspaceError && error.message !== error.code
        ? error.message
        : "The worker could not fetch history from storage";
      // Git prints the reason; the worker's log keeps each code once a minute.
      logOnce(code, `git channel request refused: ${code}${error instanceof WorkspaceError ? "" : ` (${error instanceof Error ? error.name : "error"})`}`);
      const delivered = await write(socket, `${JSON.stringify({ ok: false, code, message: `${message.slice(0, 460)} (${code})` })}\n`).then(() => true, () => false);
      if (!delivered && repositoryId) recordHistoryChannelFailure(repositoryId, `it refused the request (${code}), and the Git command or its proxy had closed the connection: ${message}`);
      socket.end();
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await fs.chmod(options.socketPath, 0o600);
  return {
    socketPath: options.socketPath,
    served: () => served,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // A fetch still streaming ends with a broken connection, which Git
      // reports as an incomplete response, rather than holding the stop.
      for (const socket of sockets) socket.destroy();
      // Removed before the stop completes: the next worker process listens
      // on the same path.
      await fs.rm(options.socketPath, { force: true }).catch(() => undefined);
      await closed;
    },
  };
}
