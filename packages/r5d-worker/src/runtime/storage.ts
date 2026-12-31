import { Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  promises as fsp,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { makePrivateDirectories, privateAccessProblem, sameFile } from "@ricsam/r5d-api/private-access";
import { ExecutorError, type OutputOrder, type RunReceipt, type StreamRead } from "./protocol";
import { StoreLog, timedSync } from "./store-log";

const windows = process.platform === "win32";

/** A private directory of this user, made when missing: mode 0700 and owned by
 * this user on macOS and Linux; on Windows, whose modes and owners say nothing,
 * owned by this account (or SYSTEM or Administrators) with an access list that
 * lets nobody else in (`privateAccessProblem`). */
export function privateDirectory(path: string): void {
  makePrivateDirectories(path);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ExecutorError("insecure_directory");
  if (windows) {
    const problem = privateAccessProblem(path, stat, "directory");
    if (problem) throw new ExecutorError("insecure_directory", `${path} is not private: ${problem}`);
    return;
  }
  if (stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new ExecutorError("insecure_directory");
}

/** Opens a private regular file of this user for reading, without following a
 * link: owned by this user and inaccessible to others (on Windows,
 * `privateAccessProblem`), at most `maxBytes`, and with one link when
 * `singleLink`. Windows has no O_NOFOLLOW (it is undefined there and ORs in as
 * nothing), so there the file is checked not to be a link first, and the
 * opened file to be the one checked (`sameFile`). Throws `code` otherwise,
 * and the file system's own error (ENOENT) for a missing file. */
export function openPrivateFile(path: string, code: string, maxBytes: number, options: { singleLink?: boolean } = {}): number {
  const named = windows ? lstatSync(path) : null;
  if (named && (named.isSymbolicLink() || !named.isFile())) throw new ExecutorError(code);
  const fd = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (options.singleLink && stat.nlink !== 1)) throw new ExecutorError(code);
    if (named) {
      if (!sameFile(named, stat)) throw new ExecutorError(code);
      const problem = privateAccessProblem(path, stat, "file");
      if (problem) throw new ExecutorError(code, `${path} is not private: ${problem}`);
    } else if (stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new ExecutorError(code);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
export function readPrivateJson(path: string): unknown {
  const fd = openPrivateFile(path, "insecure_config", 1024 * 1024);
  try {
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

/** `renameSync`, tried again for a moment on Windows while another program
 * (an antivirus scanner, the indexer) holds the target open without letting
 * it be replaced (EPERM, EBUSY, EACCES). */
export function renamePatiently(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!windows || attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw error;
      Bun.sleepSync(50);
    }
  }
}

/** Deletes a file, or a directory with everything in it; one that is gone
 * needs nothing. On Windows entry by entry: there a recursive `rmSync` of
 * Bun's fails with EFAULT on a ReFS drive (a Dev Drive), and never returns
 * while a deleted file is still open somewhere. */
export function removeEntries(path: string): void {
  if (!windows) return rmSync(path, { force: true, recursive: true });
  try {
    if (!lstatSync(path).isDirectory()) return unlinkSync(path);
    for (const name of readdirSync(path)) removeEntries(join(path, name));
    rmdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Deletes a file, or a directory with everything in it (`recursive`);
 * one that is gone needs nothing. Tried again for a moment on Windows while
 * another program holds a file open without letting it be deleted (EPERM,
 * EBUSY, EACCES), as `renamePatiently`. */
export function removePatiently(path: string, options: { recursive?: boolean } = {}): void {
  for (let attempt = 0; ; attempt++) {
    try {
      if (options.recursive) removeEntries(path);
      else rmSync(path, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!windows || attempt >= 20 || !["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(code)) throw error;
      Bun.sleepSync(50);
    }
  }
}

function privateDatabase(path: string): Database {
  // SQLite copies the main file's mode when creating its journal/WAL/SHM.
  // Provision it before opening: chmod after schema writes leaves public
  // companions behind under the ordinary 022 umask.
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (windows ? 0 : constants.O_NOFOLLOW), 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  for (const file of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new ExecutorError("insecure_store_file");
      if (windows) {
        const problem = privateAccessProblem(file, stat, "file");
        if (problem) throw new ExecutorError("insecure_store_file", `${file} is not private: ${problem}`);
      } else if (stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new ExecutorError("insecure_store_file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return new Database(path);
}

/** Format of the executor store (`receipts.sqlite`), recorded in its `identity`
 * row. A keeper reports it, so the worker and the server know which store
 * format an adopted keeper writes. The `run_hosts` and `output_rotation`
 * tables, `output_order` (`host-output-order-v1`) and `run_ends`
 * (`host-end-time-v1`) are additions an earlier keeper never reads. */
export const EXECUTOR_STORE_FORMAT = 1;
/** In the place of the start of a run's leader (`run_hosts`) as long as nothing
 * of the run was started: its first record waits for the disk. An earlier
 * release's keeper had nothing there until the leader's start was known. */
const NOT_STARTED = -1;
/** How long a statement of the store waits for a lock another process holds
 * on it, as the worker's other databases wait, instead of failing at once
 * (`SQLITE_BUSY`). The keeper is the store's only writer, but a process that
 * only reads it can lock it too: one that opened it with Bun and ends without
 * closing it checkpoints the write-ahead log as it exits, under the write
 * lock. That lasts as long as its disk syncs, and about 1.5 s on Windows,
 * where SQLite repeats the write that a read-only handle refuses. Without the
 * wait, one such read while a command printed ended that command
 * (`output_persistence_failed`) and left the keeper refusing every start. */
const STORE_BUSY_TIMEOUT_MS = 5_000;
/** SQLite's primary result code for a lock another connection holds; its
 * extended codes keep it in their low byte. */
const SQLITE_BUSY = 5;
/** Whether a statement failed because another process still held its lock on
 * the store after `STORE_BUSY_TIMEOUT_MS`. */
export const storeBusy = (error: unknown): boolean => error instanceof SQLiteError && (error.errno & 0xff) === SQLITE_BUSY;
/** What a write the store did not take failed with: the file system's code
 * (`ENOSPC`, `EACCES`) or SQLite's (`SQLITE_FULL`), or the store's own. */
export function storeFailureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "unknown";
}
/** SQLite's reason for a failed statement of the store, such as
 * `SQLITE_FULL: database or disk is full`; null for any other error. One
 * line of at most 160 characters: with its code it fits the worker's report
 * of a keeper that doesn't renew (`WorkerExecutionReport`), which takes 200
 * and is ignored when it is longer. */
export const storeFailure = (error: unknown): string | null =>
  error instanceof SQLiteError ? `${error.code ?? "SQLITE_ERROR"}: ${error.message.replace(/\s+/g, " ")}`.slice(0, 160) : null;

type Stream = "stdout" | "stderr";
/** Where a stream's bytes are: the current file holds logical offsets from
 * `base`, and after a rotation the previous file holds `[prevBase, base)`. */
type Rotation = { prevBase: number | null; base: number };
/** Output a run's pipes or terminal delivered, in the order it arrived. */
export type OutputChunk = { stream: Stream; data: Buffer };
/** What a `writeOutput` changed on disk, for the background sync
 * (`syncOutputFiles`): the files it wrote or renamed, and whether the output
 * directory's entries changed (a file created or rotated). */
export type OutputWrite = { files: string[]; directory: boolean };
/** What `writeOutput` changes of a receipt, to set it back when what it wrote
 * was not recorded. */
export type OutputCounts = Pick<RunReceipt, "stdoutBytes" | "stderrBytes" | "stdoutDroppedBytes" | "stderrDroppedBytes">;
export const outputCounts = ({ stdoutBytes, stderrBytes, stdoutDroppedBytes, stderrDroppedBytes }: RunReceipt): OutputCounts => ({ stdoutBytes, stderrBytes, stdoutDroppedBytes, stderrDroppedBytes });
/** The most bytes `writeOutput` writes to a file at once: consecutive chunks
 * of one stream are joined up to it. */
const OUTPUT_WRITE_MAX_BYTES = 1024 * 1024;
/** A stream as the order records it. */
type StreamCode = 0 | 1;
const STREAMS: readonly [Stream, Stream] = ["stdout", "stderr"];
const streamCode = (stream: Stream): StreamCode => (stream === "stdout" ? 0 : 1);
/** One row of a run's output order: `length` bytes of one stream from its
 * byte `start`, which arrived after every row with a lower `seq`. */
type OrderRow = { seq: number; stream: StreamCode; start: number; length: number };
/** The most order rows a run keeps (a row per change of stream). Past it the
 * oldest go, and the bytes they covered read as written before every row
 * left: a run that switches streams a million times keeps the order of its
 * latest 200 000 switches. */
export const OUTPUT_ORDER_MAX_ROWS = 200_000;
/** Rows an ordered read takes from the store at a time. */
const ORDER_PAGE = 1024;
/** What `ExecutorStore.probe` writes: a disk that takes less than this is full. */
const PROBE_BYTES = 64 * 1024;
/** How long it waits for a lock another process holds on the store. */
const PROBE_BUSY_TIMEOUT_MS = 100;
/** An ordered read (`orderedRead`): each stream's bytes, as `read` answers
 * them, and the order they were written in. */
export type OrderedRead = { stdout: StreamRead; stderr: StreamRead; order: OutputOrder };

/** Single host authority: a separate rollback-mode SQLite exclusive lock survives no process death. */
export class ExecutorStore {
  readonly db!: Database;
  private readonly log!: StoreLog;
  private readonly lock: Database;
  /**
   * `epoch` is what the host's processes share until it restarts
   * (`hostProcessEpoch`). A run recorded under another epoch ended with the
   * host: it is settled `cancelled` with reason `host_restarted` instead of
   * becoming unknown. `unsaved` is told when the disk refused what was
   * committed without waiting for it (`unwaited`).
   */
  constructor(
    readonly root: string,
    installationId: string,
    workerId: string,
    private readonly epoch: string | null = null,
    unsaved?: (error: unknown) => void,
  ) {
    privateDirectory(root);
    this.lock = privateDatabase(join(root, "authority.lock.sqlite"));
    try {
      this.lock.exec(
        "PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS keeper_lock (id INTEGER)",
      );
    } catch {
      this.lock.close();
      throw new ExecutorError("executor_already_running");
    }
    try {
      this.db = privateDatabase(join(root, "receipts.sqlite"));
      this.db.exec(`PRAGMA busy_timeout=${STORE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK (id=1), installation TEXT NOT NULL, worker TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS authority (id INTEGER PRIMARY KEY CHECK (id=1), fence TEXT NOT NULL, valid_until INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, receipt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS actions (run_id TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, hash TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(run_id,id));
        CREATE TABLE IF NOT EXISTS run_hosts (run_id TEXT PRIMARY KEY, epoch TEXT, start_ticks INTEGER);
        CREATE TABLE IF NOT EXISTS run_ends (run_id TEXT PRIMARY KEY, ended_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS output_rotation (run_id TEXT NOT NULL, stream TEXT NOT NULL, prev_base INTEGER, base INTEGER NOT NULL, PRIMARY KEY(run_id,stream));
        CREATE TABLE IF NOT EXISTS output_order (run_id TEXT NOT NULL, seq INTEGER NOT NULL, stream INTEGER NOT NULL, start INTEGER NOT NULL, length INTEGER NOT NULL, PRIMARY KEY(run_id,seq)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS output_order_stream ON output_order(run_id,stream,start);
        CREATE INDEX IF NOT EXISTS runs_unknown ON runs(id) WHERE json_extract(receipt,'$.state')='unknown';`);
      this.log = new StoreLog(this.db, join(root, "receipts.sqlite"), unsaved);
      // `runs_unknown` serves `unresolved()`, which every status and start
      // reads: without it each read scans every receipt the store ever kept
      // (half a second for 400 000 of them).
      const identity = this.db.query("SELECT * FROM identity WHERE id=1").get() as {
        installation: string;
        worker: string;
        version: number;
      } | null;
      if (identity && (identity.installation !== installationId || identity.worker !== workerId || identity.version !== EXECUTOR_STORE_FORMAT))
        throw new ExecutorError("wrong_store_identity");
      if (!identity) this.db.query("INSERT INTO identity VALUES (1,?,?,?)").run(installationId, workerId, EXECUTOR_STORE_FORMAT);
      privateDirectory(join(root, "output"));
      privateDirectory(join(root, "secrets"));
      // Admission is never replayed. No guessing about PIDs following a daemon
      // crash/reboot: a run is settled only when its host restarted since (its
      // processes are gone), or when its keeper ended before it started
      // anything of it; the executor checks the rest (reconcileOrphans).
      // That holds for a run a previous keeper had left unresolved too.
      for (const receipt of this.all()) {
        if (receipt.state === "accepted" || receipt.state === "running" || receipt.state === "unknown") {
          const host = this.host(receipt.operationId), restarted = !!epoch && !!host?.epoch && host.epoch !== epoch;
          if (restarted || host?.started === false) {
            receipt.state = "cancelled";
            receipt.reason = restarted ? "host_restarted" : "executor_restarted";
            receipt.stdinClosed = true;
            // A crash of the host can take the last moments of output its
            // files had not made durable yet (`writeOutput`).
            this.clampToFiles(receipt);
          } else if (receipt.state !== "unknown") {
            receipt.state = "unknown";
            receipt.reason = "executor_restarted_reconciliation_required";
          } else continue;
          this.put(receipt);
        }
      }
      this.db.exec("UPDATE actions SET state='unknown' WHERE state='accepted'; UPDATE authority SET valid_until=0; DELETE FROM actions WHERE run_id IN (SELECT id FROM runs WHERE json_extract(receipt,'$.state') IN ('completed','cancelled'));");
      // Only this locked, private daemon-owned directory; never arbitrary credential paths.
      removeEntries(join(root, "secrets"));
      privateDirectory(join(root, "secrets"));
    } catch (error) {
      this.log?.close();
      this.db?.close();
      this.lock.close();
      throw error;
    }
  }
  all(): RunReceipt[] {
    return (this.db.query("SELECT receipt FROM runs").all() as { receipt: string }[]).map((row) => JSON.parse(row.receipt));
  }
  /** How many receipts the store holds, settled or not. */
  count(): number {
    return (this.db.query("SELECT COUNT(*) AS count FROM runs").get() as { count: number }).count;
  }
  /** The runs whose outcome is unknown: their processes could not be
   * confirmed stopped, or their keeper restarted. Each holds its slot. */
  unresolved(): RunReceipt[] {
    return (this.db.query("SELECT receipt FROM runs WHERE json_extract(receipt,'$.state')='unknown'").all() as { receipt: string }[]).map((row) => JSON.parse(row.receipt));
  }
  get(id: string): RunReceipt | null {
    const row = this.db.query("SELECT receipt FROM runs WHERE id=?").get(id) as { receipt: string } | null;
    return row ? JSON.parse(row.receipt) : null;
  }
  /** Records a run's receipt and, with its final one, when the run ended
   * (`endedAt`), where its keeper saw that. Without it the run ended when it
   * was last known to run (`noteRunning`). */
  put(receipt: RunReceipt, endedAt?: string): void {
    const write=()=>this.db.query("INSERT INTO runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET receipt=excluded.receipt").run(receipt.operationId,JSON.stringify(receipt));
    if(receipt.state!=="completed" && receipt.state!=="cancelled") { write(); return; }
    // A durable final process state refuses every future input/resize and
    // makes cancellation a no-op. It owns retirement of its control ledger;
    // the state and deletion commit together, including after a lost ACK.
    this.db.transaction(()=>{
      write();
      if (endedAt) this.recordEnd(receipt.operationId,endedAt);
      this.db.query("DELETE FROM actions WHERE run_id=?").run(receipt.operationId);
    }).immediate();
    // Not yet when it is part of a write that may still fail (`writeOutput`).
    if (!this.db.inTransaction) this.forgetWritten(receipt.operationId);
  }
  /** A run that settled, or whose output is deleted, is written no more. */
  private forgetWritten(id: string): void {
    for (const stream of STREAMS) this.written.delete(`${stream}:${id}`);
  }
  /**
   * Throws unless the store takes writes now: a file in the output directory
   * (PROBE_BYTES, which a full disk has no room for), a directory where a run's
   * private files go, and a commit that reaches the disk; and unless what a
   * start asks of it first can be read. It leaves nothing behind. For a store
   * that failed (`HostExecutor.recoverStore`), never for one that works. A lock
   * another process still holds on it fails the probe soon: the keeper's thread
   * does not wait for it again and again.
   */
  probe(): void {
    const file = join(this.root, "output", ".probe"), directory = join(this.root, "secrets", ".probe");
    this.db.exec(`PRAGMA busy_timeout=${PROBE_BUSY_TIMEOUT_MS}`);
    try {
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (windows ? 0 : constants.O_NOFOLLOW), 0o600);
      try {
        const bytes = Buffer.alloc(PROBE_BYTES);
        for (let offset = 0; offset < bytes.length; ) offset += writeSync(fd, bytes, offset);
      } finally {
        closeSync(fd);
      }
      privateDirectory(directory);
      this.db.transaction(() => {
        this.db.query("INSERT INTO run_hosts VALUES ('.probe',NULL,NULL) ON CONFLICT(run_id) DO NOTHING").run();
        this.db.query("DELETE FROM run_hosts WHERE run_id='.probe'").run();
      }).immediate();
      this.unresolved();
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${STORE_BUSY_TIMEOUT_MS}`);
      rmSync(file, { force: true });
      removeEntries(directory);
    }
  }
  /** Deletes the record of a start that began nothing. */
  withdraw(id: string): void {
    this.forgetWritten(id);
    this.db.transaction(() => {
      this.db.query("DELETE FROM run_ends WHERE run_id=?").run(id);
      this.db.query("DELETE FROM run_hosts WHERE run_id=?").run(id);
      this.db.query("DELETE FROM runs WHERE id=?").run(id);
    }).immediate();
  }
  /** Records a run whose processes started (`put`), with the leader's start
   * (`processStartTicks`), in one commit. */
  started(receipt: RunReceipt, startTicks: number | undefined): void {
    this.db.transaction(() => {
      this.recordHost(receipt.operationId, this.epoch, startTicks);
      this.put(receipt);
    }).immediate();
  }
  /** Marks a recorded run whose processes start now (`begin`): from here on
   * some may exist, whatever else is known of it. */
  starts(id: string): void {
    this.recordHost(id, this.epoch, undefined);
  }
  /** The host a run's processes start on: its epoch, and once they started
   * the leader's start. */
  recordHost(id: string, epoch: string | null, startTicks: number | undefined): void {
    this.db.query("INSERT INTO run_hosts VALUES (?,?,?) ON CONFLICT(run_id) DO UPDATE SET epoch=excluded.epoch,start_ticks=excluded.start_ticks")
      .run(id, epoch, startTicks ?? null);
  }
  /** `started`: whether processes of the run may have started. */
  host(id: string): { epoch: string | null; startTicks: number | null; started: boolean } | null {
    const row = this.db.query("SELECT epoch,start_ticks FROM run_hosts WHERE run_id=?").get(id) as { epoch: string | null; start_ticks: number | null } | null;
    if (!row) return null;
    const started = row.start_ticks !== NOT_STARTED;
    return { epoch: row.epoch, startTicks: started ? row.start_ticks : null, started };
  }
  private recordEnd(id: string, at: string): void {
    this.db.query("INSERT INTO run_ends VALUES (?,?) ON CONFLICT(run_id) DO UPDATE SET ended_at=excluded.ended_at").run(id, at);
  }
  /** Notes when each of these runs was last known to run, in the place of its
   * end. So a run that goes down with its keeper or its machine has one: the
   * next keeper settles it without saying when it ended (`put`). It never
   * waits for the disk (`relaxed`), so a crash of the host may lose the notes
   * of its last half minute, as long as the system keeps a write in memory. */
  noteRunning(runs: ReadonlyArray<readonly [id: string, at: string]>): void {
    this.relaxed(() =>
      this.db.transaction(() => {
        for (const [id, at] of runs) this.recordEnd(id, at);
      }).immediate(),
    );
  }
  /** When a settled run ended, as the keeper that saw it recorded it, or when
   * it was last known to run if none did; null for one that an earlier
   * release's keeper ran. */
  endedAt(id: string): string | null {
    return (this.db.query("SELECT ended_at FROM run_ends WHERE run_id=?").get(id) as { ended_at: string } | null)?.ended_at ?? null;
  }
  /** A run's output file. A run's ID may hold `:` (an agent's
   * `shell:agent:…`), which names an alternate data stream on NTFS, and
   * differ from another only in case, which NTFS does not tell apart: on
   * Windows the file is named after the ID's SHA-256 instead. */
  outputPath(id: string, stream: Stream): string {
    return join(this.root, "output", `${windows ? createHash("sha256").update(id).digest("hex") : id}.${stream}`);
  }
  private previousPath(id: string, stream: Stream): string {
    return `${this.outputPath(id, stream)}.prev`;
  }
  /** Where the bytes of the streams of each run that started since this store
   * opened are (`begin`): its files as they are, and the byte after the last
   * one written (`end`). They are ahead of the rows after a write whose
   * transaction did not commit (the disk was full, say): reads go by the
   * files, and the next write of the stream finds there what the last one left
   * (`append`). `torn`: a write failed part way. A run's go with its final
   * receipt. */
  private readonly written = new Map<string, Rotation & { end: number; torn?: boolean }>();
  /** Records a run that starts now (`put`), with the host's epoch, that nothing
   * of it was started yet (`starts`), and that it is known to run
   * (`noteRunning`). Nothing of it starts before the disk has this
   * (`durable`). So whatever a power failure takes of the run's later records,
   * the next keeper finds it and knows that it went down with its host. From
   * here on its output is read without asking the database, which may fail
   * while the run goes on. */
  begin(receipt: RunReceipt): void {
    this.db.transaction(() => {
      this.put(receipt);
      this.recordHost(receipt.operationId, this.epoch, NOT_STARTED);
      this.recordEnd(receipt.operationId, new Date().toISOString());
    }).immediate();
    for (const stream of STREAMS) this.written.set(`${stream}:${receipt.operationId}`, { prevBase: null, base: 0, end: 0 });
  }
  private rotation(id: string, stream: Stream): Rotation {
    return this.written.get(`${stream}:${id}`) ?? this.recordedRotation(id, stream);
  }
  private recordedRotation(id: string, stream: Stream): Rotation {
    const row = this.db.query("SELECT prev_base,base FROM output_rotation WHERE run_id=? AND stream=?").get(id, stream) as { prev_base: number | null; base: number } | null;
    return row ? { prevBase: row.prev_base, base: row.base } : { prevBase: null, base: 0 };
  }
  /** The oldest byte of a stream still kept: output beyond the budget drops
   * its oldest bytes. */
  droppedBytes(id: string, stream: Stream): number {
    const rotation = this.rotation(id, stream);
    return rotation.prevBase ?? rotation.base;
  }
  /** Runs `write` (statements or a transaction) without making its commit wait
   * for the disk, which has it about a second later (`StoreLog`): the keeper's
   * one thread answers everybody, and a disk that another program fills can
   * take half a minute. For all that a power failure may take of a run that
   * the store knows (`begin`): that its processes started, input to them. The
   * processes went down with the host, and the next keeper says so. How a run
   * ended is written so too, and told once the disk has it
   * (`HostExecutor.settleFinishedRun`). A crash of the keeper takes nothing. */
  unwaited<T>(write: () => T): T {
    return this.log.unwaited(write);
  }
  /** Resolves once the disk has everything the store took so far. */
  durable(): Promise<void> {
    return this.log.durable();
  }
  /** As `unwaited`, and left to the next write that has to reach the disk, or
   * to the system: for what is written all the time and what nobody misses
   * after a crash of the host. That is output progress, which the files
   * themselves bound then (`clampToFiles`), and the authority's lease, which
   * every start of the store expires anyway. */
  relaxed<T>(write: () => T): T {
    return this.log.unwaited(write, { flush: false });
  }
  /**
   * Appends output whose first byte has logical offset `total`. A stream keeps
   * at most two files of `segmentBytes`: once the current one would grow
   * past it, it becomes the previous one (replacing the oldest) and a new one
   * starts, so a run that prints forever keeps its latest output instead of
   * ending at the budget. Answers the oldest byte still kept, the files it
   * wrote or renamed and whether the directory's entries changed.
   *
   * Nothing here waits for the disk: the bytes are in the file (the page
   * cache) when it returns, which is all a reader and a restarted keeper
   * need. The keeper makes them durable in the background
   * (`syncOutputFiles`): an fsync for every write held a keeper on the
   * file system's journal, behind every other writer of the disk.
   *
   * A write that failed, or whose transaction did not commit, is made again
   * with the same bytes at the same offsets: what of them reached the files
   * then is not written twice, and a rotation is not made twice, only
   * recorded.
   *
   * When someone deleted or emptied the stream's file meanwhile (to free its
   * disk, say), what it kept is dropped, and the stream goes on in a new one.
   */
  private append(id: string, stream: Stream, data: Buffer, total: number, segmentBytes: number): { kept: number; files: string[]; directory: boolean } {
    const key = `${stream}:${id}`, recorded = this.recordedRotation(id, stream);
    const at = this.written.get(key) ?? { ...recorded, end: total };
    this.written.set(key, at);
    const rest = data.subarray(Math.min(data.length, Math.max(0, at.end - total)));
    const files = [this.outputPath(id, stream)];
    // A file's first bytes create it.
    let directory = at.end === at.base;
    if (rest.length && at.end > at.base && this.fileSize(files[0]!) < at.end - at.base) {
      removePatiently(files[0]!);
      at.prevBase = null;
      at.base = at.end;
      directory = true;
    } else if (rest.length && at.end > at.base && at.end - at.base + rest.length > segmentBytes) {
      // The rename replaces the oldest segment atomically; the row follows.
      renamePatiently(this.outputPath(id, stream), this.previousPath(id, stream));
      at.prevBase = at.base;
      at.base = at.end;
      files.push(this.previousPath(id, stream));
      directory = true;
    }
    const { prevBase, base } = at, kept = prevBase ?? base;
    if (prevBase !== recorded.prevBase || base !== recorded.base)
      this.db.transaction(() => {
        this.db.query("INSERT INTO output_rotation VALUES (?,?,?,?) ON CONFLICT(run_id,stream) DO UPDATE SET prev_base=excluded.prev_base,base=excluded.base")
          .run(id, stream, prevBase, base);
        // The order of the bytes dropped goes with them: the stream's rows
        // that end at or before the oldest byte kept.
        this.db.query("DELETE FROM output_order WHERE run_id=? AND stream=? AND start<? AND start+length<=?").run(id, streamCode(stream), kept, kept);
      })();
    if (rest.length) {
      // A write that failed part way may have left more than it said.
      if (at.torn) this.cutFile(files[0]!, at.end - at.base);
      at.torn = true;
      const fd = openSync(files[0]!, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (windows ? 0 : constants.O_NOFOLLOW), 0o600);
      try {
        for (let offset = 0; offset < rest.length; ) {
          const count = writeSync(fd, rest, offset);
          offset += count;
          at.end += count;
        }
      } finally {
        closeSync(fd);
      }
      at.torn = false;
    }
    return { kept, files, directory };
  }
  /** A file's size; 0 for one that is missing. */
  private fileSize(path: string): number {
    try {
      return lstatSync(path).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return 0;
    }
  }
  /** Cuts a file that is longer than `size` to it. */
  private cutFile(path: string, size: number): void {
    if (this.fileSize(path) > size) truncateSync(path, size);
  }
  /**
   * Writes the output a run delivered since its last write, `chunks` in the
   * order they arrived, and publishes it in one transaction: the receipt's
   * byte counts (`receipt` is updated in place), the oldest byte each stream
   * still keeps and, for a pipe run, the order of its streams
   * (`host-output-order-v1`). The receipt never counts a byte its file or its
   * order lacks, so a reader that reads up to its counts never meets a torn
   * tail. Consecutive chunks of one stream are written together. Commits
   * without waiting for the disk (`relaxed`), inside the caller's transaction
   * when there is one, as a savepoint: a failure rolls back this run's rows
   * alone. It leaves the receipt's counts to the caller (`outputCounts`), who
   * may write the same chunks again (`append`).
   */
  writeOutput(receipt: RunReceipt, chunks: readonly OutputChunk[], segmentBytes: number): OutputWrite {
    const id = receipt.operationId, files = new Set<string>();
    let directory = false;
    this.relaxed(() => this.db.transaction(() => {
      for (let index = 0; index < chunks.length; ) {
        const stream = chunks[index]!.stream, parts: Buffer[] = [];
        let length = 0;
        while (index < chunks.length && chunks[index]!.stream === stream && (length === 0 || length + chunks[index]!.data.length <= OUTPUT_WRITE_MAX_BYTES)) {
          parts.push(chunks[index]!.data);
          length += chunks[index]!.data.length;
          index++;
        }
        if (!length) continue;
        const data = parts.length === 1 ? parts[0]! : Buffer.concat(parts, length);
        const bytes = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
        const start = receipt[bytes];
        const written = this.append(id, stream, data, start, segmentBytes);
        for (const file of written.files) files.add(file);
        directory ||= written.directory;
        receipt[bytes] += length;
        if (written.kept > 0) receipt[stream === "stdout" ? "stdoutDroppedBytes" : "stderrDroppedBytes"] = written.kept;
        // A PTY has stdout alone and records no order.
        if (!receipt.pty) this.recordOrder(id, stream, start, length);
      }
      this.put(receipt);
    })());
    return { files: [...files], directory };
  }
  /**
   * Makes the files `writeOutput` wrote durable: an fsync of each, and of the
   * output directory when its entries changed. Asynchronous file system
   * calls, which run on other threads, so the keeper answers its
   * worker meanwhile however long the disk takes. A file that is gone (a
   * later rotation replaced it) needs nothing. Windows opens no directory for
   * an fsync (EPERM), and NTFS journals its directories (`syncDirectory` in
   * private-access.ts). An fsync of a file there (`FlushFileBuffers`) needs a
   * handle that may write: on a read-only one it fails (EPERM), so there each
   * file is opened for writing, without creating, truncating or appending.
   * How long they take tells the store how quick the disk is (`timedSync`):
   * while commands only print, nothing else asks it.
   */
  async syncOutputFiles(files: Iterable<string>, directory: boolean): Promise<void> {
    const sync = async (path: string) => {
      let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
      try {
        const file = (handle = await fsp.open(path, windows ? constants.O_WRONLY : constants.O_RDONLY | constants.O_NOFOLLOW));
        await timedSync(() => file.sync());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      } finally {
        await handle?.close();
      }
    };
    for (const file of files) await sync(file);
    if (directory && !windows) await sync(join(this.root, "output"));
  }
  /** A run's byte counts cut back to what its files hold: after a crash of
   * the host, bytes the keeper had published before they reached the disk may
   * be gone (`writeOutput`). A read never meets a count its file cannot
   * answer then. */
  private clampToFiles(receipt: RunReceipt): void {
    for (const stream of STREAMS) {
      const bytes = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
      const { base } = this.rotation(receipt.operationId, stream);
      let size = 0;
      try {
        size = statSync(this.outputPath(receipt.operationId, stream)).size;
      } catch {
        // No file: nothing of the current segment reached the disk.
      }
      if (receipt[bytes] > base + size) receipt[bytes] = Math.max(base, base + size);
    }
  }
  /** Bytes of a stream from `offset` up to `end` (at most `max`). A read
   * from before the oldest byte still kept starts at that byte and says so
   * (`offset`); one that starts in the previous file goes on in the current
   * one, so a read comes up short only at `end`. Bytes a file lacks, since
   * someone deleted or emptied it, are dropped ones too: a read ends before
   * them, and one from there on starts after them. */
  read(id: string, stream: Stream, offset: number, end: number, max: number): StreamRead {
    const { bytes, start } = this.readBytes(id, stream, offset, end, max);
    return { base64: bytes.toString("base64"), nextOffset: start + bytes.length, ...(start === offset ? {} : { offset: start }) };
  }
  /** `read`'s bytes, and the byte of the stream they start at. */
  private readBytes(id: string, stream: Stream, offset: number, end: number, max: number): { bytes: Buffer; start: number } {
    if (offset > end) throw new ExecutorError("invalid_offset");
    const { prevBase, base } = this.rotation(id, stream);
    let start = Math.max(offset, prevBase ?? base), n = 0;
    const buffer = Buffer.alloc(Math.max(0, Math.min(end - start, max)));
    // The previous file holds [prevBase, base), the current one from base.
    for (const file of [{ path: this.previousPath(id, stream), from: prevBase ?? base, to: Math.min(base, end) }, { path: this.outputPath(id, stream), from: base, to: end }]) {
      const at = start + n, wanted = Math.min(buffer.length - n, file.to - at);
      if (wanted <= 0) continue;
      const read = this.readFile(file.path, at - file.from, buffer, n, wanted);
      n += read;
      if (read === wanted) continue;
      if (n) break;
      start = file.to;
    }
    return { bytes: buffer.subarray(0, n), start };
  }
  /** Fills `length` bytes of `buffer` from `at` with the file's bytes from
   * `position`; answers how many it holds (none when it is missing). */
  private readFile(path: string, position: number, buffer: Buffer, at: number, length: number): number {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return 0;
    }
    try {
      let n = 0;
      while (n < length) {
        const read = readSync(fd, buffer, at + n, length - n, position + n);
        if (!read) break;
        n += read;
      }
      return n;
    } finally {
      closeSync(fd);
    }
  }
  /**
   * Records that `length` bytes of a pipe run's `stream`, from its byte
   * `start`, arrived after everything recorded of the run before them
   * (`host-output-order-v1`), within `writeOutput`'s transaction: the receipt
   * it writes never counts a byte its order lacks. A row grows while the same
   * stream goes on writing; a change of stream starts the next one. Past
   * OUTPUT_ORDER_MAX_ROWS rows the oldest go. A PTY has stdout alone and
   * records no order.
   */
  private recordOrder(id: string, stream: Stream, start: number, length: number): void {
    if (length <= 0) return;
    const code = streamCode(stream);
    const last = this.db.query("SELECT seq,stream,start,length FROM output_order WHERE run_id=? ORDER BY seq DESC LIMIT 1").get(id) as OrderRow | null;
    if (last && last.stream === code && last.start + last.length === start)
      this.db.query("UPDATE output_order SET length=length+? WHERE run_id=? AND seq=?").run(length, id, last.seq);
    else {
      const seq = last ? last.seq + 1 : 0;
      this.db.query("INSERT INTO output_order VALUES (?,?,?,?,?)").run(id, seq, code, start, length);
      if (seq >= OUTPUT_ORDER_MAX_ROWS) this.db.query("DELETE FROM output_order WHERE run_id=? AND seq<=?").run(id, seq - OUTPUT_ORDER_MAX_ROWS);
    }
  }
  /** Whether the keeper recorded the order of a run's output: a pipe run
   * that wrote something, started by a keeper with `host-output-order-v1`. */
  private hasOrder(id: string): boolean {
    return this.db.query("SELECT 1 FROM output_order WHERE run_id=? LIMIT 1").get(id) !== null;
  }
  /** Where a stream's rows begin and end (the start of its first row, the
   * end of its last), or null when it has none. */
  private orderSpan(id: string, code: StreamCode): { first: number; last: number } | null {
    const first = this.db.query("SELECT start FROM output_order WHERE run_id=? AND stream=? ORDER BY start LIMIT 1").get(id, code) as { start: number } | null;
    if (!first) return null;
    const last = this.db.query("SELECT start+length AS end FROM output_order WHERE run_id=? AND stream=? ORDER BY start DESC LIMIT 1").get(id, code) as { end: number };
    return { first: first.start, last: last.end };
  }
  /** The `seq` of a stream's first row that ends after its byte `position`,
   * or null when none does. A stream's rows follow each other without gaps,
   * so it is the row holding that byte, or the first row when the byte is
   * before it. */
  private orderRowAfter(id: string, code: StreamCode, position: number): number | null {
    const holding = this.db.query("SELECT seq,start,length FROM output_order WHERE run_id=? AND stream=? AND start<=? ORDER BY start DESC LIMIT 1").get(id, code, position) as OrderRow | null;
    if (holding && holding.start + holding.length > position) return holding.seq;
    const next = this.db.query("SELECT seq FROM output_order WHERE run_id=? AND stream=? AND start>? ORDER BY start LIMIT 1").get(id, code, position) as { seq: number } | null;
    return next?.seq ?? null;
  }
  /**
   * Reads a run's output from `offsets` (stdout's, stderr's) in the order it
   * was written, up to `max` bytes of both streams together
   * (`host-output-order-v1`); `ends` are the receipt's byte counts. Null for a
   * run whose order was not recorded (`hasOrder`), or whose files lack some of
   * it: read it with `read`.
   *
   * The order is the run's rows by `seq`, each stream read on from where it
   * stands, so a stream's bytes before its first row (their rows went past
   * OUTPUT_ORDER_MAX_ROWS) read with that row. A stream without any row reads
   * before every row, and bytes the receipt counts beyond a stream's last row
   * after all of them. The read stops at the first row the budget or the
   * receipt's count cuts, so it ends at a consistent cut: every byte written
   * before its last byte is returned, or was before `offsets`. Each stream's
   * bytes are then read as `read` reads them, from the oldest byte kept at
   * the earliest.
   */
  orderedRead(id: string, offsets: readonly [number, number], ends: readonly [number, number], max: number): OrderedRead | null {
    if (offsets[0] > ends[0] || offsets[1] > ends[1]) throw new ExecutorError("invalid_offset");
    if (!this.hasOrder(id)) return null;
    const from: [number, number] = [Math.max(offsets[0], this.droppedBytes(id, "stdout")), Math.max(offsets[1], this.droppedBytes(id, "stderr"))];
    const { order, to } = this.walkOrder(id, from, ends, max);
    const read = (s: StreamCode): StreamRead | null => {
      const { bytes } = this.readBytes(id, STREAMS[s], from[s], to[s], to[s] - from[s]);
      if (bytes.length < to[s] - from[s]) return null;
      return { base64: bytes.toString("base64"), nextOffset: to[s], ...(from[s] === offsets[s] ? {} : { offset: from[s] }) };
    };
    const stdout = read(0), stderr = read(1);
    return stdout && stderr ? { stdout, stderr, order } : null;
  }
  /** The order of a read from `from` within `max` bytes, as `orderedRead`
   * describes it, and where each stream's bytes in it end. */
  private walkOrder(id: string, from: readonly [number, number], ends: readonly [number, number], max: number): { order: OutputOrder; to: [number, number] } {
    const at: [number, number] = [from[0], from[1]], order: OutputOrder = [];
    let budget = max;
    /** Takes stream `s` on up to its byte `until`; false when the budget or
     * the receipt's count stopped it short of that. */
    const take = (s: StreamCode, until: number): boolean => {
      const n = Math.max(0, Math.min(Math.min(until, ends[s]) - at[s], budget));
      if (n > 0) {
        const last = order.at(-1);
        if (last && last[0] === s) last[1] += n;
        else order.push([s, n]);
        at[s] += n;
        budget -= n;
      }
      return at[s] >= until;
    };
    const spans = [this.orderSpan(id, 0), this.orderSpan(id, 1)] as const;
    for (const s of [0, 1] as const) if (!spans[s] && !take(s, ends[s])) return { order, to: at };
    const firsts = ([0, 1] as const).flatMap((s) => {
      const seq = spans[s] ? this.orderRowAfter(id, s, at[s]) : null;
      return seq === null ? [] : [seq];
    });
    if (firsts.length) {
      for (let after = Math.min(...firsts) - 1; ; ) {
        const rows = this.db.query("SELECT seq,stream,start,length FROM output_order WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?").all(id, after, ORDER_PAGE) as OrderRow[];
        for (const row of rows) {
          const end = row.start + row.length;
          if (end > at[row.stream] && !take(row.stream, end)) return { order, to: at };
        }
        if (rows.length < ORDER_PAGE) break;
        after = rows.at(-1)!.seq;
      }
    }
    for (const s of [0, 1] as const) if (spans[s] && !take(s, ends[s])) return { order, to: at };
    return { order, to: at };
  }
  /**
   * Where a read of the last `max` bytes of a run's output, in the order it
   * was written, starts: per stream, the first byte to return, for
   * `orderedRead`. It walks `orderedRead`'s order from its end, the first row
   * of each stream reaching down to the stream's oldest byte kept; a row the
   * budget ends in is cut inside. Null for a run whose order was not recorded.
   */
  tailCut(id: string, ends: readonly [number, number], max: number): [number, number] | null {
    if (!this.hasOrder(id)) return null;
    const kept = [this.droppedBytes(id, "stdout"), this.droppedBytes(id, "stderr")] as const;
    const cut: [number, number] = [ends[0], ends[1]];
    let budget = max;
    /** Takes stream `s` back to its byte `lower` from where it stands, or
     * from `upper` when that is earlier; false once the budget is spent. */
    const take = (s: StreamCode, lower: number, upper = cut[s]): boolean => {
      cut[s] = Math.min(cut[s], upper);
      const n = Math.max(0, Math.min(cut[s] - Math.max(lower, kept[s]), budget));
      cut[s] -= n;
      budget -= n;
      return budget > 0;
    };
    const spans = [this.orderSpan(id, 0), this.orderSpan(id, 1)] as const;
    // From the end: bytes beyond a stream's last row, the rows, then the
    // streams without any row (each the mirror of `walkOrder`).
    for (const s of [1, 0] as const) {
      const span = spans[s];
      if (span && !take(s, span.last)) return cut;
    }
    for (let before = Number.MAX_SAFE_INTEGER; ; ) {
      const rows = this.db.query("SELECT seq,stream,start,length FROM output_order WHERE run_id=? AND seq<? ORDER BY seq DESC LIMIT ?").all(id, before, ORDER_PAGE) as OrderRow[];
      for (const row of rows) {
        const first = row.start === spans[row.stream]?.first;
        if (!take(row.stream, first ? kept[row.stream] : row.start, row.start + row.length)) return cut;
      }
      if (rows.length < ORDER_PAGE) break;
      before = rows.at(-1)!.seq;
    }
    for (const s of [1, 0] as const) if (!spans[s] && !take(s, kept[s])) return cut;
    return cut;
  }
  close(): void {
    this.log.close();
    this.db.close();
    this.lock.close();
  }
  /** Deletes settled runs' output files, the current and the previous one of
   * each stream (one that is gone needs nothing): the first half of a discard
   * (`HostExecutor.discard`). From then on their reads answer no output, at
   * the end, whether or not `discardOutput` follows. */
  deleteOutputFiles(receipts: readonly RunReceipt[]): void {
    for (const receipt of receipts) {
      this.forgetWritten(receipt.operationId);
      for (const stream of STREAMS) {
        removePatiently(this.outputPath(receipt.operationId, stream));
        removePatiently(this.previousPath(receipt.operationId, stream));
      }
    }
  }
  /**
   * The second half, in one transaction for the runs whose files
   * `deleteOutputFiles` deleted: their order, rotation, host and action rows
   * and, with `forget`, their receipts and when they ended. Without `forget`
   * both stay, the receipt with every byte dropped (`stdoutDroppedBytes` at
   * its count) and a rotation row that says so. A discard interrupted between
   * the halves is finished by asking again. The caller checks that the runs
   * are settled; `receipts` are updated in place.
   */
  discardOutput(receipts: readonly RunReceipt[], forget: boolean): void {
    this.db.transaction(() => {
      for (const receipt of receipts) {
        const id = receipt.operationId;
        this.db.query("DELETE FROM output_order WHERE run_id=?").run(id);
        this.db.query("DELETE FROM output_rotation WHERE run_id=?").run(id);
        this.db.query("DELETE FROM run_hosts WHERE run_id=?").run(id);
        // Before the receipt, which they reference.
        this.db.query("DELETE FROM actions WHERE run_id=?").run(id);
        if (forget) {
          this.db.query("DELETE FROM run_ends WHERE run_id=?").run(id);
          this.db.query("DELETE FROM runs WHERE id=?").run(id);
          continue;
        }
        for (const stream of STREAMS) {
          const bytes = receipt[stream === "stdout" ? "stdoutBytes" : "stderrBytes"];
          if (bytes <= 0) continue;
          // Every byte is before the oldest one kept: a read starts at the end.
          this.db.query("INSERT INTO output_rotation VALUES (?,?,NULL,?)").run(id, stream, bytes);
          receipt[stream === "stdout" ? "stdoutDroppedBytes" : "stderrDroppedBytes"] = bytes;
        }
        this.db.query("UPDATE runs SET receipt=? WHERE id=?").run(JSON.stringify(receipt), id);
      }
    }).immediate();
  }
}
