import net from "node:net";
import path from "node:path";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { Database, SQLiteError } from "bun:sqlite";
import { z } from "zod";
import { privateAccessProblem } from "@ricsam/r5d-api/private-access";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import {
  FORWARD_FRAME_MAX_BYTES,
  FORWARD_HTTP_READ_MAX_BYTES,
  FORWARD_HTTP_WRITE_MAX_BYTES,
  FORWARD_LEGACY_OPERATION_BYTES,
  FORWARD_READ_WINDOW_MAX_BYTES,
} from "@ricsam/r5d-api/forward-stream-protocol";
import { privateDirectory } from "../runtime/storage";
import { neverWaits } from "../runtime/store-log";
import { unrecordedProblem, unrecordedRequestMessage } from "../runtime/store-problem";

export const TCP_CONNECT_WINDOW_MS = 120_000;
/** How far the clock of the browser's computer may be ahead of this one's. */
const CLOCKS_APART_MS = 30_000;
const MAX_RETAINED_STREAMS = 1024;
const MAX_OPEN_SOCKETS = 64;
/** Flow control of browser port forwards: the worker stops
 * reading a local socket while its browser has not taken this much of what it
 * read, or while all connections together hold TOTAL_BUFFERED_BYTES, and reads
 * on once the connection is down to LOW_WATER_BYTES. */
const HIGH_WATER_BYTES = 8 * 1024 * 1024;
const LOW_WATER_BYTES = 4 * 1024 * 1024;
const TOTAL_BUFFERED_BYTES = 64 * 1024 * 1024;
/** No byte in either direction for this long closes a connection. */
const IDLE_MS = 5 * 60 * 1000;
/** A connection whose socket closed stays while its browser takes its bytes;
 * its retirement moves on at most this often. */
const RETIRE_EXTENSION_INTERVAL_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** How soon what the store did not take is written again. */
const STORE_RETRY_MS = 5_000;
const Cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Command = z.discriminatedUnion("method", [
  z
    .object({ method: z.literal("connect"), streamId: RuntimeId, id: RuntimeId.optional(), port: z.number().int().min(1).max(65535), createdAt: Cursor })
    .strict(),
  z
    .object({
      method: z.literal("write"),
      streamId: RuntimeId,
      id: RuntimeId.optional(),
      offset: Cursor,
      base64: z.string().max(Math.ceil(FORWARD_HTTP_WRITE_MAX_BYTES / 3) * 4),
      end: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("read"),
      streamId: RuntimeId,
      id: RuntimeId.optional(),
      after: Cursor,
      maxBytes: z.number().int().min(1).max(FORWARD_HTTP_READ_MAX_BYTES).optional(),
    })
    .strict(),
  z.object({ method: z.literal("close"), streamId: RuntimeId, id: RuntimeId.optional() }).strict(),
]);
/** A refusal. `detail` is the platform's own wording (a connection's failure,
 * such as `ECONNRESET`), which the worker passes on as the refusal's message. */
export class PersonalTcpError extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(code);
  }
}
type Row = { id: string; session: string; port: number; state: string; created_at: number; retire_at: number };
/** Where the live channel sends a connection's downstream bytes and its end. */
export type PersonalTcpSink = {
  data(streamId: string, offset: number, bytes: Uint8Array): void;
  eof(streamId: string, offset: number): void;
  reset(streamId: string, code: string, detail?: string): void;
};
type Subscription = { sink: PersonalTcpSink; sent: number; window: number; ended: boolean };
/** Why a local socket ended early: `tcp_stream_reset` (it failed, which the
 * browser reports as the forward's last error) or `tcp_stream_idle` (no byte
 * for IDLE_MS, which closes a connection without being a failure).
 * `afterEnd`: the local server had ended its side before, so every byte it
 * sent is there and its side ends cleanly (a write the browser sent after the
 * server closed, refused by the kernel, fails only the other direction). */
type Failure = { code: "tcp_stream_reset" | "tcp_stream_idle"; detail: string; afterEnd?: boolean };
type Connection = {
  id: string;
  session: string;
  port: number;
  createdAt: number;
  socket: net.Socket | null;
  /** Settles once the socket connected (or failed to). */
  connecting: Promise<void> | null;
  open: boolean;
  downstream: ByteQueue;
  /** The local server ended its side. */
  ended: boolean;
  failure: Failure | null;
  paused: boolean;
  writeOffset: number;
  /** This side was ended after the browser's last byte. */
  upstreamEnded: boolean;
  writes: Promise<unknown>;
  subscription: Subscription | null;
  activityAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  retireExtendedAt: number;
};

/** A connection's downstream bytes, from the last one its browser confirmed. */
class ByteQueue {
  private chunks: Buffer[] = [];
  private head = 0;
  private tail = 0;
  /** The first byte not yet confirmed. */
  get start() {
    return this.head;
  }
  /** Past the last byte read from the local socket. */
  get end() {
    return this.tail;
  }
  get size() {
    return this.tail - this.head;
  }
  push(data: Buffer) {
    if (!data.length) return;
    this.chunks.push(data);
    this.tail += data.length;
  }
  /** Drops the bytes before `offset` (within [start, end]); returns how many. */
  drop(offset: number) {
    const target = Math.min(Math.max(offset, this.head), this.tail);
    const dropped = target - this.head;
    while (this.chunks.length && this.head + this.chunks[0]!.length <= target) {
      this.head += this.chunks[0]!.length;
      this.chunks.shift();
    }
    if (this.chunks.length && target > this.head) {
      this.chunks[0] = this.chunks[0]!.subarray(target - this.head);
      this.head = target;
    }
    return dropped;
  }
  /** At most `max` bytes from `from` (within [start, end]). */
  read(from: number, max: number): Buffer {
    const parts: Buffer[] = [];
    let position = this.head;
    let remaining = Math.max(0, Math.min(max, this.tail - from));
    for (const chunk of this.chunks) {
      if (!remaining) break;
      const chunkEnd = position + chunk.length;
      if (chunkEnd > from) {
        const begin = Math.max(0, from - position);
        const part = chunk.subarray(begin, begin + remaining);
        parts.push(part);
        remaining -= part.length;
      }
      position = chunkEnd;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }
  clear() {
    this.chunks = [];
    this.head = this.tail;
  }
}

/** The worker's loopback connections of browser port forwards. The SQLite
 * store keeps each connection's identity and admission; its bytes and cursors
 * live in this process, which owns its socket (a restarted worker marks every
 * connection it had `unknown`). Two transports reach a connection, the HTTP
 * operations (`dispatch`) and the live channel (`subscribe`, `ack`, `write`),
 * and both move the same cursors. */
export class PersonalTcpManager {
  private readonly db: Database;
  private readonly release: () => void;
  private readonly connections = new Map<string, Connection>();
  /** Downstream bytes all connections hold. */
  private buffered = 0;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  /** Changes of rows that the store did not take (its disk is full, say), in
   * order: `change`. */
  private readonly behind: Array<() => void> = [];
  private closing = false;
  /** No local socket is open. */
  get idle() {
    for (const connection of this.connections.values()) if (connection.socket) return false;
    return true;
  }
  constructor(private readonly directory: string, private readonly authorizeConnect?: (sessionId: string, port: number) => Promise<void>, private readonly now: () => number = Date.now) {
    privateDirectory(directory);
    const file = path.join(directory, "streams.sqlite");
    try {
      closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
      try {
        const stat = lstatSync(candidate);
        // Modes and owners say nothing on Windows: its access lists do.
        const open = process.platform === "win32" ? privateAccessProblem(candidate, stat, "file") : stat.uid !== process.getuid?.() || stat.mode & 0o077;
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || open) throw new PersonalTcpError("insecure_tcp_store");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    this.db = new Database(file);
    // Waits up to 5 s for a lock another process holds for a moment (someone
    // reading the store), as the worker's other databases do. The store is
    // written in the sockets' and timers' callbacks too, where a write that
    // failed at once with SQLITE_BUSY ended the worker process.
    //
    // Bytes and receipts lived in this store until November 2026 (chunks,
    // writes, reads); a connection's bytes never outlive its process.
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS streams(id TEXT PRIMARY KEY,session TEXT NOT NULL,port INTEGER NOT NULL,state TEXT NOT NULL,write_offset INTEGER NOT NULL DEFAULT 0,read_offset INTEGER NOT NULL DEFAULT 0,ack_offset INTEGER NOT NULL DEFAULT 0,eof INTEGER NOT NULL DEFAULT 0);
      DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS writes; DROP TABLE IF EXISTS reads;
      CREATE TABLE IF NOT EXISTS admission_clock(id INTEGER PRIMARY KEY CHECK(id=1),floor INTEGER NOT NULL);
      INSERT OR IGNORE INTO admission_clock VALUES(1,0);
      UPDATE streams SET state='unknown' WHERE state IN ('connecting','open');`);
    // A power failure ends every connection, whatever it takes of their rows.
    this.release = neverWaits(this.db);
    if (!(this.db.query("PRAGMA table_info(streams)").all() as { name: string }[]).some(row => row.name === "created_at"))
      this.db.exec("ALTER TABLE streams ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
    if (!(this.db.query("PRAGMA table_info(streams)").all() as { name: string }[]).some(row => row.name === "retire_at"))
      this.db.exec("ALTER TABLE streams ADD COLUMN retire_at INTEGER NOT NULL DEFAULT 0");
    // The connection owns its receipts. Older protocol connections cannot be
    // re-admitted because every new connect now requires its immutable deadline.
    this.expire();
  }
  /** Now, and never before what expired already: that can't open again. A floor far ahead is from before somebody set this
   * clock back, and doesn't count: every new connection would be refused until the clock has passed it. What expired by it
   * was created later than now and is refused as such; only when the clock comes to that time again could it open for two
   * minutes, if its browser still sent it. */
  private currentTime() {
    const now = this.now(), { floor } = this.db.query("SELECT floor FROM admission_clock WHERE id=1").get() as { floor: number };
    return floor > now + TCP_CONNECT_WINDOW_MS ? now : Math.max(now, floor);
  }
  /** Writes to the store in one transaction; false when the store does not
   * take it. Immediate: it takes the write lock before it reads, where SQLite
   * waits for another process's lock. It never waits when a transaction that
   * read first turns to writing. */
  private store(write: () => void): boolean {
    try {
      this.db.transaction(write).immediate();
      return true;
    } catch (error) {
      if (!(error instanceof SQLiteError)) throw error;
      return false;
    }
  }
  /** Changes the row of a connection that opened, failed or closed. The
   * sockets' and timers' callbacks do so, where a change the store does not
   * take must not end the worker process: the connection goes on without it,
   * and it is made again (`expire`). */
  private change(write: () => void) {
    this.behind.push(write);
    if (!this.catchUp()) this.expireIn(STORE_RETRY_MS);
  }
  private catchUp(): boolean {
    if (this.behind.length && !this.store(() => this.behind.forEach((write) => write()))) return false;
    this.behind.length = 0;
    return true;
  }
  private expireIn(ms: number) {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.expire(), Math.max(1, ms));
    this.expiryTimer.unref?.();
  }
  private expire() {
    clearTimeout(this.expiryTimer);
    if (this.closing) return;
    const now = this.currentTime();
    let expired: { id: string }[] = [];
    const taken = this.catchUp() && this.store(() => {
      // Closed before the clock was set back: they go as if they had closed now.
      this.db.query("UPDATE streams SET retire_at=?1+?2 WHERE state NOT IN ('open','connecting') AND retire_at>?1+?2+?3").run(now, TCP_CONNECT_WINDOW_MS, CLOCKS_APART_MS);
      expired = this.db.query("SELECT id FROM streams WHERE state NOT IN ('open','connecting') AND retire_at<=?").all(now) as { id: string }[];
      if (expired.length) this.db.query("UPDATE admission_clock SET floor=MAX(floor,?) WHERE id=1").run(now);
      for (const { id } of expired) this.db.query("DELETE FROM streams WHERE id=?").run(id);
    });
    if (!taken) return this.expireIn(STORE_RETRY_MS);
    for (const { id } of expired) {
      const connection = this.connections.get(id);
      if (connection) this.discard(connection);
    }
    const next = this.db.query("SELECT MIN(retire_at) AS deadline FROM streams WHERE state NOT IN ('open','connecting')").get() as { deadline: number | null };
    if (next.deadline !== null) this.expireIn(next.deadline - this.currentTime());
  }
  private row(sessionId: string, id: string) {
    const row = this.db.query("SELECT * FROM streams WHERE id=?").get(id) as Row | null;
    if (!row || row.session !== sessionId) throw new PersonalTcpError("tcp_stream_not_found");
    return row;
  }
  /** The live connection of a stream, for the live channel (no store read). */
  private connection(sessionId: string, id: string) {
    const connection = this.connections.get(id);
    if (!connection || connection.session !== sessionId) {
      // A retired row and a connection this process never had read alike.
      const row = this.db.query("SELECT session,state FROM streams WHERE id=?").get(id) as Pick<Row, "session" | "state"> | null;
      if (!row || row.session !== sessionId) throw new PersonalTcpError("tcp_stream_not_found");
      throw new PersonalTcpError("tcp_stream_reset", row.state === "unknown" ? "The worker restarted, which ended the connection" : "The connection is closed");
    }
    return connection;
  }

  async dispatch(sessionId: string, raw: unknown): Promise<Record<string, unknown>> {
    RuntimeId.parse(sessionId);
    const command = Command.parse(raw),
      id = command.streamId;
    if (command.method === "connect") return this.connect(sessionId, id, command.port, command.createdAt);
    if (command.method === "close") return this.closeStream(sessionId, id);
    if (command.method === "read") {
      this.row(sessionId, id);
      const connection = this.connection(sessionId, id);
      if (command.after < connection.downstream.start || command.after > connection.downstream.end) throw new PersonalTcpError("tcp_read_cursor_invalid");
      // A read means the browser carries this connection over HTTP now.
      connection.subscription = null;
      this.acknowledge(connection, command.after);
      const data = connection.downstream.read(command.after, Math.min(command.maxBytes ?? FORWARD_LEGACY_OPERATION_BYTES, FORWARD_HTTP_READ_MAX_BYTES));
      const nextOffset = command.after + data.length;
      const broken = downstreamFailure(connection);
      if (!data.length && broken) throw new PersonalTcpError(broken.code, broken.detail);
      this.keepWhileRead(connection);
      return { base64: data.toString("base64"), nextOffset, eof: connection.ended && !broken && nextOffset === connection.downstream.end };
    }
    const bytes = Buffer.from(command.base64, "base64");
    if (bytes.length > FORWARD_HTTP_WRITE_MAX_BYTES || bytes.toString("base64") !== command.base64 || (!bytes.length && !command.end))
      throw new PersonalTcpError("tcp_invalid_bytes");
    this.row(sessionId, id);
    return { nextOffset: await this.write(sessionId, id, command.offset, bytes, command.end === true) };
  }

  private async connect(sessionId: string, id: string, port: number, createdAt: number): Promise<Record<string, unknown>> {
    this.expire();
    const previous = this.db.query("SELECT * FROM streams WHERE id=?").get(id) as Row | null;
    if (previous) {
      if (previous.session !== sessionId || previous.port !== port || previous.created_at !== createdAt) throw new PersonalTcpError("tcp_stream_identity_changed");
      // The same connect over the other transport while the first one is
      // still connecting answers with its outcome. A connection whose local
      // socket closed but whose bytes the browser still takes is there too:
      // reads and subscriptions serve them, then its end.
      const pending = this.connections.get(id);
      if (previous.state === "connecting" && pending?.connecting) await pending.connecting.catch(() => undefined);
      const current = this.connections.get(id);
      if (!current || current.connecting) throw new PersonalTcpError("tcp_stream_unknown_or_closed", current?.failure?.detail);
      return { streamId: id, connected: true };
    }
    // The admission deadline is immutable across HTTP retries. Once a closed
    // connection's tombstone expires, that same request can never open again.
    if (createdAt > this.currentTime() + CLOCKS_APART_MS || createdAt + TCP_CONNECT_WINDOW_MS <= this.currentTime()) throw new PersonalTcpError("tcp_connect_expired");
    if ((this.db.query("SELECT count(*) AS count FROM streams").get() as { count: number }).count >= MAX_RETAINED_STREAMS)
      throw new PersonalTcpError("tcp_stream_capacity");
    if (this.openSockets() >= MAX_OPEN_SOCKETS) throw new PersonalTcpError("tcp_stream_capacity");
    await this.authorizeConnect?.(sessionId, port);
    // Authorization may await /proc inspection. Serialize the actual admission
    // by rechecking its durable identity immediately before reservation.
    if (this.db.query("SELECT id FROM streams WHERE id=?").get(id)) return this.connect(sessionId, id, port, createdAt);
    if (createdAt + TCP_CONNECT_WINDOW_MS <= this.currentTime()) throw new PersonalTcpError("tcp_connect_expired");
    if (this.openSockets() >= MAX_OPEN_SOCKETS || (this.db.query("SELECT count(*) AS count FROM streams").get() as { count: number }).count >= MAX_RETAINED_STREAMS)
      throw new PersonalTcpError("tcp_stream_capacity");
    try {
      this.db
        .query("INSERT INTO streams(id,session,port,state,created_at,retire_at) VALUES(?,?,?,'connecting',?,?)")
        .run(id, sessionId, port, createdAt, createdAt + TCP_CONNECT_WINDOW_MS);
    } catch (error) {
      const problem = unrecordedProblem(error, this.directory);
      throw problem ? new PersonalTcpError("tcp_connect_failed", unrecordedRequestMessage(problem)) : error;
    }
    const socket = new net.Socket({ allowHalfOpen: true });
    const connection: Connection = {
      id, session: sessionId, port, createdAt, socket, connecting: null, open: false, downstream: new ByteQueue(), ended: false, failure: null,
      paused: false, writeOffset: 0, upstreamEnded: false, writes: Promise.resolve(), subscription: null, activityAt: this.now(), idleTimer: null,
      retireExtendedAt: 0,
    };
    this.connections.set(id, connection);
    socket.on("data", (data: Buffer) => this.received(connection, data));
    socket.on("end", () => {
      connection.ended = true;
      this.pump(connection);
    });
    socket.on("error", (error) => this.fail(connection, socketFailure(error)));
    socket.on("close", () => this.socketClosed(connection));
    connection.connecting = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new PersonalTcpError("tcp_connect_timeout"));
      }, CONNECT_TIMEOUT_MS);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", () => {
        clearTimeout(timer);
        reject(new PersonalTcpError("tcp_connect_failed", `Nothing accepted a connection on port ${port} of the worker`));
      });
      // Node/Bun's family selection tries only the supplied loopback addresses.
      socket.connect({
        host: "localhost",
        port,
        autoSelectFamily: true,
        lookup: (_host, _options, callback) =>
          callback(null, [
            { address: "::1", family: 6 },
            { address: "127.0.0.1", family: 4 },
          ]),
      });
    });
    try {
      await connection.connecting;
      connection.connecting = null;
      if (!connection.socket || connection.failure) throw new PersonalTcpError("tcp_connect_failed", connection.failure?.detail);
      connection.open = true;
      this.change(() => this.db.query("UPDATE streams SET state='open' WHERE id=? AND state='connecting'").run(id));
      this.armIdle(connection);
      return { streamId: id, connected: true };
    } catch (error) {
      connection.connecting = null;
      const retireAt = this.currentTime() + TCP_CONNECT_WINDOW_MS;
      this.change(() => this.db.query("UPDATE streams SET state='unknown',retire_at=MAX(retire_at,?) WHERE id=?").run(retireAt, id));
      this.discard(connection);
      this.expire();
      throw error;
    }
  }

  private closeStream(sessionId: string, id: string) {
    this.row(sessionId, id);
    this.change(() => this.db.query("UPDATE streams SET state='closed',eof=1 WHERE id=?").run(id));
    const connection = this.connections.get(id);
    if (connection) this.discard(connection);
    return { closed: true };
  }

  /** Writes the browser's bytes at `offset` into the local socket, in order;
   * bytes below the connection's write cursor are ones it already has (the
   * bytes of a connection at an offset never change). Answers the new cursor. */
  write(sessionId: string, id: string, offset: number, bytes: Uint8Array, end: boolean): Promise<number> {
    let connection: Connection;
    try {
      connection = this.connection(sessionId, id);
    } catch (error) {
      return Promise.reject(error);
    }
    const run = async () => {
      if (offset > connection.writeOffset) throw new PersonalTcpError("tcp_write_cursor_invalid");
      const skip = connection.writeOffset - offset;
      const fresh = skip >= bytes.length ? undefined : bytes.subarray(skip);
      if (fresh?.length || (end && !connection.upstreamEnded)) {
        const socket = connection.socket;
        if (!connection.open || !socket || connection.failure) throw new PersonalTcpError("tcp_stream_unknown_or_closed", connection.failure?.detail);
        if (fresh?.length) {
          if (connection.upstreamEnded) throw new PersonalTcpError("tcp_write_cursor_invalid");
          await new Promise<void>((resolve, reject) => {
            socket.write(fresh, (error) => (error ? reject(new PersonalTcpError("tcp_write_unknown")) : resolve()));
          });
          connection.writeOffset += fresh.length;
          this.touch(connection);
        }
        if (end && !connection.upstreamEnded) {
          connection.upstreamEnded = true;
          socket.end();
        }
      }
      return connection.writeOffset;
    };
    const result = connection.writes.then(run, run);
    connection.writes = result.catch(() => undefined);
    return result;
  }

  /** The live channel pushes a connection's bytes from `after` to `sink`, at
   * most `window` past the last byte the browser confirmed. Confirms the bytes
   * before `after`, like a read. */
  subscribe(sessionId: string, id: string, after: number, window: number, sink: PersonalTcpSink) {
    const connection = this.connection(sessionId, id);
    if (after < connection.downstream.start || after > connection.downstream.end) throw new PersonalTcpError("tcp_read_cursor_invalid");
    this.acknowledge(connection, after);
    connection.subscription = { sink, sent: after, window: Math.max(1, Math.min(window, FORWARD_READ_WINDOW_MAX_BYTES)), ended: false };
    this.keepWhileRead(connection);
    this.pump(connection);
  }
  /** The browser took a subscribed connection's bytes up to `offset`. */
  ack(sessionId: string, id: string, offset: number) {
    const connection = this.connection(sessionId, id);
    const subscription = connection.subscription;
    if (!subscription) throw new PersonalTcpError("tcp_stream_not_subscribed");
    if (offset > subscription.sent) throw new PersonalTcpError("tcp_read_cursor_invalid");
    // An acknowledgement that a read overtook confirms nothing new.
    if (offset > connection.downstream.start) this.acknowledge(connection, offset);
    this.keepWhileRead(connection);
    this.pump(connection);
  }
  /** Stops pushing a connection to `sink`; the connection stays. */
  detach(id: string, sink: PersonalTcpSink) {
    const connection = this.connections.get(id);
    if (connection?.subscription?.sink === sink) connection.subscription = null;
  }
  /** A live socket closed: none of its subscriptions is served any more. */
  detachSink(sink: PersonalTcpSink) {
    for (const connection of this.connections.values()) if (connection.subscription?.sink === sink) connection.subscription = null;
  }

  private openSockets() {
    let count = 0;
    for (const connection of this.connections.values()) if (connection.socket) count++;
    return count;
  }
  private touch(connection: Connection) {
    connection.activityAt = this.now();
  }
  private armIdle(connection: Connection) {
    clearTimeout(connection.idleTimer ?? undefined);
    const check = () => {
      if (!connection.socket || this.connections.get(connection.id) !== connection) return;
      // Later than now where the clock was set back since: idle from now on.
      connection.activityAt = Math.min(connection.activityAt, this.now());
      const idleFor = this.now() - connection.activityAt;
      if (idleFor >= IDLE_MS) return this.fail(connection, { code: "tcp_stream_idle", detail: "No byte crossed the connection for 5 minutes" });
      connection.idleTimer = setTimeout(check, IDLE_MS - idleFor);
      connection.idleTimer.unref?.();
    };
    connection.idleTimer = setTimeout(check, IDLE_MS);
    connection.idleTimer.unref?.();
  }
  private received(connection: Connection, data: Buffer) {
    if (this.connections.get(connection.id) !== connection || !data.length) return;
    connection.downstream.push(data);
    this.buffered += data.length;
    this.touch(connection);
    if (!connection.paused && (connection.downstream.size >= HIGH_WATER_BYTES || this.buffered >= TOTAL_BUFFERED_BYTES)) {
      connection.paused = true;
      connection.socket?.pause();
    }
    this.pump(connection);
  }
  /** Confirms a connection's bytes before `offset`, and reads on where flow control allows. */
  private acknowledge(connection: Connection, offset: number) {
    const dropped = connection.downstream.drop(offset);
    if (!dropped) return;
    this.buffered -= dropped;
    this.touch(connection);
    if (this.buffered > TOTAL_BUFFERED_BYTES - HIGH_WATER_BYTES) return;
    for (const candidate of this.connections.values())
      if (candidate.paused && candidate.downstream.size <= LOW_WATER_BYTES) {
        candidate.paused = false;
        candidate.socket?.resume();
      }
  }
  /** Pushes what a subscription's window allows, then its end once every byte before it went. */
  private pump(connection: Connection) {
    const subscription = connection.subscription;
    if (!subscription || this.connections.get(connection.id) !== connection) return;
    const limit = Math.min(connection.downstream.end, connection.downstream.start + subscription.window);
    while (subscription.sent < limit) {
      const offset = subscription.sent;
      const bytes = connection.downstream.read(offset, Math.min(FORWARD_FRAME_MAX_BYTES, limit - offset));
      subscription.sent += bytes.length;
      try {
        subscription.sink.data(connection.id, offset, bytes);
      } catch {
        connection.subscription = null;
        return;
      }
      if (connection.subscription !== subscription) return;
    }
    if (subscription.ended || subscription.sent !== connection.downstream.end) return;
    const broken = downstreamFailure(connection);
    try {
      if (broken) {
        subscription.ended = true;
        subscription.sink.reset(connection.id, broken.code, broken.detail);
      } else if (connection.ended) {
        subscription.ended = true;
        subscription.sink.eof(connection.id, subscription.sent);
      }
    } catch {
      connection.subscription = null;
    }
  }
  /** A connection whose socket closed stays while the browser still takes bytes of it. */
  private keepWhileRead(connection: Connection) {
    if (connection.socket) return;
    const now = this.now();
    if (Math.abs(now - connection.retireExtendedAt) < RETIRE_EXTENSION_INTERVAL_MS) return;
    connection.retireExtendedAt = now;
    const retireAt = this.currentTime() + TCP_CONNECT_WINDOW_MS;
    this.change(() => this.db.query("UPDATE streams SET retire_at=MAX(retire_at,?) WHERE id=? AND state NOT IN ('open','connecting')").run(retireAt, connection.id));
    this.expire();
  }
  /** The local socket failed: the browser gets the bytes before the failure, then a reset. */
  private fail(connection: Connection, failure: Failure) {
    if (connection.failure || this.connections.get(connection.id) !== connection) return;
    connection.failure = { ...failure, afterEnd: connection.ended };
    const retireAt = this.currentTime() + TCP_CONNECT_WINDOW_MS;
    this.change(() => this.db.query("UPDATE streams SET state='unknown',retire_at=MAX(retire_at,?) WHERE id=? AND state<>'closed'").run(retireAt, connection.id));
    connection.socket?.destroy();
    this.pump(connection);
  }
  private socketClosed(connection: Connection) {
    connection.open = false;
    connection.socket = null;
    clearTimeout(connection.idleTimer ?? undefined);
    connection.idleTimer = null;
    // A peer may close immediately after its final output. Keep that output
    // for the browser to drain; an explicit close already discarded it.
    const retireAt = this.currentTime() + TCP_CONNECT_WINDOW_MS;
    this.change(() =>
      this.db
        .query("UPDATE streams SET retire_at=MAX(retire_at,CASE WHEN state='closed' THEN 0 ELSE ? END),state=CASE WHEN state='unknown' THEN state ELSE 'closed' END,eof=1 WHERE id=?")
        .run(retireAt, connection.id),
    );
    if (this.connections.get(connection.id) === connection) {
      // A socket that closed without ending its side cut its output short.
      if (!connection.ended && !connection.failure) connection.failure = { code: "tcp_stream_reset", detail: "The worker's connection closed before the local server ended it" };
      connection.retireExtendedAt = this.now();
      this.pump(connection);
    }
    this.expire();
  }
  /** Forgets a connection: its socket closes and its bytes go. */
  private discard(connection: Connection) {
    if (this.connections.get(connection.id) === connection) {
      this.connections.delete(connection.id);
      this.buffered -= connection.downstream.size;
    }
    connection.downstream.clear();
    connection.subscription = null;
    clearTimeout(connection.idleTimer ?? undefined);
    connection.idleTimer = null;
    connection.socket?.destroy();
  }

  async close() {
    this.closing = true;
    clearTimeout(this.expiryTimer);
    await Promise.all(
      [...this.connections.values()].map((connection) =>
        new Promise<void>((resolve) => {
          const socket = connection.socket;
          clearTimeout(connection.idleTimer ?? undefined);
          if (!socket) return resolve();
          socket.once("close", () => resolve());
          socket.destroy();
        }),
      ),
    );
    this.release();
    this.db.close();
  }
}

/** A failure that cut the local server's output short; one after its end leaves that output whole. */
function downstreamFailure(connection: Pick<Connection, "failure">) {
  return connection.failure && !connection.failure.afterEnd ? connection.failure : null;
}

/** A local socket's failure, as the browser's `lastError` names it. */
function socketFailure(error: unknown): Failure {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const known = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null;
  return { code: "tcp_stream_reset", detail: known ? `The local server's connection failed: ${known}` : "The local server's connection failed" };
}
