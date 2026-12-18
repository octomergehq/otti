/**
 * `core.gitProxy` of a checkout's `otti` remote: Git runs
 *
 *     <worker root>/bin/otti-git-proxy <host> <port>
 *
 * (a wrapper that execs `<bun> git-proxy-main <socket> <host> <port>`) for
 * `git://storage.otti.invalid/<project>`, and speaks Git's protocol over this
 * process's stdin and stdout. Only fetches are served, over protocol v2: the
 * capability advertisement, then one command request after another (each
 * ends with a flush packet), each forwarded to the worker's local Git channel
 * (`git-channel.ts`) and answered with storage's response. An empty request
 * or the end of input ends the session. A refusal reaches Git as an `ERR`
 * packet, which it prints as `fatal: remote error: <reason>`.
 *
 * Kept free of imports beyond node:net: Git starts it for every fetch,
 * including each on-demand fetch of an older file version.
 */
import net from "node:net";

const [socketPath, host] = process.argv.slice(2);

const chunks: Buffer[] = [];
let buffered = 0, ended = false;
let wake: (() => void) | null = null;
process.stdin.on("data", (chunk: Buffer) => {
  chunks.push(chunk);
  buffered += chunk.length;
  wake?.();
});
process.stdin.on("end", () => {
  ended = true;
  wake?.();
});
async function take(count: number): Promise<Buffer | null> {
  while (buffered < count) {
    if (ended) return null;
    await new Promise<void>((resolve) => (wake = resolve));
    wake = null;
  }
  const all = Buffer.concat(chunks);
  chunks.length = 0;
  chunks.push(all.subarray(count));
  buffered = all.length - count;
  return all.subarray(0, count);
}
/** One pkt-line with its header; null at the end of input. */
async function packet(): Promise<Buffer | null> {
  const header = await take(4);
  if (!header) return null;
  const length = Number.parseInt(header.toString("ascii"), 16);
  if (!Number.isInteger(length) || length < 0) throw new Error("malformed pkt-line");
  if (length < 4) return header;
  const body = await take(length - 4);
  if (!body) throw new Error("truncated pkt-line");
  return Buffer.concat([header, body]);
}
function write(bytes: Buffer | string) {
  return new Promise<void>((resolve, reject) => {
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
  });
}
/** Exits once everything written to Git has reached it: Git may close its
 * side of the connection as soon as it sent its last request, and an exit
 * with output still buffered would cut the response short. */
function finish(code: number): Promise<never> {
  return new Promise<never>(() => {
    process.stdout.once("error", () => process.exit(1));
    process.stdout.end(() => process.exit(code));
    // A pipe that never drains (Git died) must not keep the proxy alive.
    setTimeout(() => process.exit(1), 60_000).unref();
  });
}
const pkt = (text: string) => {
  const body = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0"), "ascii"), body]);
};
async function refuse(reason: string): Promise<never> {
  await write(pkt(`ERR ${reason}\n`)).catch(() => undefined);
  return finish(1);
}

/** Sends one request to the worker and copies its response to Git. Resolves
 * once the whole response was handed to Git. The request goes out with
 * `write`, never `end`: this side stays open until the answer is in, since
 * ending it once the request was written cost Bun 1.3 the answer, its
 * `end()` closing the socket's reading side too. The
 * worker ends the connection after its answer. */
function forward(repositoryId: string, request: Buffer) {
  return new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(socketPath!);
    // The answer's size once its header is in (-1 before), and how much of it came.
    let header = Buffer.alloc(0), size = -1, received = 0, failed = false;
    // The latest write to Git, which every earlier one precedes.
    let written: Promise<void> = Promise.resolve();
    const fail = (reason: string) => {
      if (failed) return;
      failed = true;
      socket.destroy();
      reject(new Error(reason));
    };
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ repositoryId, request: request.toString("base64") })}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      if (failed) return;
      if (size < 0) {
        header = Buffer.concat([header, chunk]);
        const end = header.indexOf(10);
        if (end < 0) {
          if (header.length > 64 * 1024) fail("the worker answered with an invalid header");
          return;
        }
        let answer: { ok?: unknown; size?: unknown; message?: unknown };
        try {
          answer = JSON.parse(header.subarray(0, end).toString("utf8"));
        } catch {
          return fail("the worker answered with an invalid header");
        }
        if (answer.ok !== true || typeof answer.size !== "number" || !Number.isSafeInteger(answer.size) || answer.size < 0)
          return fail(typeof answer.message === "string" ? answer.message : "the worker refused the request");
        size = answer.size;
        chunk = header.subarray(end + 1);
      }
      if (!chunk.length) return;
      received += chunk.length;
      if (received > size) return fail(`the worker's answer ran past its ${size} bytes`);
      socket.pause();
      written = new Promise<void>((done) => {
        process.stdout.write(chunk, (error) => {
          if (error) fail("Git closed the connection");
          else socket.resume();
          done();
        });
      });
    });
    socket.on("error", (error: NodeJS.ErrnoException) =>
      fail(error.code === "ENOENT" || error.code === "ECONNREFUSED"
        ? "the worker is not running on this machine; start it to fetch history from storage"
        : `the connection to the worker failed (${error.code ?? error.name})`));
    socket.on("close", () => {
      if (failed) return;
      // What ended early, and where to look: the worker logs why an answer
      // it began broke off (git-channel.ts).
      if (size < 0) return fail("the worker closed the connection before it answered; the worker's log says why");
      if (received !== size) return fail(`the worker's answer ended after ${received} of ${size} bytes; the worker's log says why`);
      void written.then(() => {
        if (!failed) resolve();
      });
    });
  });
}

async function main() {
  if (!socketPath || !host?.endsWith(".otti.invalid")) await refuse("this proxy serves only the remote otti");
  const first = await packet();
  if (!first) return;
  // git-upload-pack /<project>\0host=<host>\0\0version=2\0
  const line = first.subarray(4).toString("utf8");
  const [command, ...extra] = line.split("\0");
  const match = /^git-upload-pack \/([A-Za-z0-9][A-Za-z0-9_-]{0,99})$/.exec(command ?? "");
  if (!match) await refuse("this remote serves fetches only: commits reach storage when the worker publishes the checkout");
  if (!extra.includes("version=2")) await refuse("this remote serves Git protocol version 2 only (protocol.version=2)");
  const repositoryId = match![1]!;
  try {
    await forward(repositoryId, Buffer.alloc(0));
    for (;;) {
      const parts: Buffer[] = [];
      for (;;) {
        const next = await packet();
        if (!next) break;
        parts.push(next);
        if (next.length === 4 && next.toString("ascii") === "0000") break;
      }
      // The end of input, or an empty request, ends the session.
      if (!parts.length || (parts.length === 1 && parts[0]!.toString("ascii") === "0000")) return;
      await forward(repositoryId, Buffer.concat(parts));
    }
  } catch (error) {
    await refuse(error instanceof Error ? error.message : "fetching history from storage failed");
  }
}

main().then(
  () => finish(0),
  () => finish(1),
);
