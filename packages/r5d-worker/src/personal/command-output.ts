/**
 * Agents' command output kept by the server (`@ricsam/r5d-api/command-output`):
 * the uploader of a worker with a workspace and of a remote.
 *
 * Once an agent's command ended, the worker uploads its whole output, with its
 * final receipt and what the lists show of it, to its conversation on the
 * server, in chunks; from then on the server answers every read of it. The
 * retention period after the server said it holds all of it
 * (COMMAND_OUTPUT_RETENTION_MS), and once it confirmed again that it still
 * does (a restore of its database may take an upload back: such a run is
 * uploaded again), the worker deletes its own copy: the keeper's output and
 * receipt (`discard`), its own record of the run, and its ledger row. A
 * person's own terminals (`terminal:` runs) are never uploaded: their output
 * is deleted TERMINAL_OUTPUT_RETENTION_MS after the worker recorded their end.
 * Nothing else is ever deleted: output the server refused stays.
 *
 * The uploader works only while the server's latest poll answer announced the
 * upload (`commandOutput`): a server that does not keep command output gets
 * nothing, and the worker deletes nothing.
 *
 * Its ledger, `<state root>/command-output.sqlite`, holds a row for each run
 * it took on and its cursors. It is a file of its own, so that the workspace
 * authority's database keeps its schema (an earlier release refuses a newer
 * one).
 */
import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import {
  COMMAND_OUTPUT_CHUNK_BYTES,
  COMMAND_OUTPUT_CHUNK_ORDER_RUNS,
  COMMAND_OUTPUT_CONFIRM_RUNS,
  COMMAND_OUTPUT_REQUEST_BYTES,
  COMMAND_OUTPUT_REQUEST_RUNS,
  COMMAND_OUTPUT_RUN_MAX_BYTES,
  CommandOutputRunUpload,
  CommandOutputUploadAnswer,
  isAgentCommandRunId,
  type CommandOutputChunk,
  type CommandOutputFacts,
  type CommandOutputReceipt,
  type CommandOutputRunAnswer,
} from "@ricsam/r5d-api/command-output";
import type { DiscardResult, OutputOrder, PollResult, RunReceipt } from "../runtime/protocol";
import { compactSqliteStore, describeSqliteCompaction, type SqliteCompaction, type SqliteCompactionLimits } from "../runtime/sqlite-compaction";
import { diskIsSlow, neverWaits } from "../runtime/store-log";
import { formatBytes, formatCount } from "../runtime/workspace/storage-refusals";

/** How long the worker keeps its copy of a command's output after the server
 * confirmed it holds all of it. */
export const COMMAND_OUTPUT_RETENTION_MS = 24 * 60 * 60_000;
/** How long the worker keeps the output of a person's own terminal (a
 * `terminal:` run, which is never uploaded) after it recorded its end: one
 * that ended while the worker was away stays as long after it is back. */
export const TERMINAL_OUTPUT_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Whether deleting the worker's copy of a run also deletes its receipt and
 * record. Without, only the output goes (`discard` without `forget`): the
 * keeper's receipt (with every byte dropped) and the run's record stay, and
 * the ledger keeps the run's row so that it is never taken on again. */
export const COMMAND_OUTPUT_DELETES_RECORDS = true;

/** The ledger, in the worker's state directory. */
export const COMMAND_OUTPUT_LEDGER = "command-output.sqlite";
const LEDGER_VERSION = 1;
/** How often the uploader looks for runs that ended, and goes on. */
const TICK_MS = 5_000;
/** How far back from its cursor each look reads the runs that ended again:
 * a run whose end was recorded under a clock that moved back is still taken
 * on. */
const REREAD_MS = 10 * 60_000;
/** Records one read of runs that ended takes, and pages a look takes. */
const PAGE_RUNS = 512;
const PAGES_PER_TICK = 8;
/** Backlog runs (ended before the uploader first started) waiting for their
 * upload: the backlog's walk goes on only while fewer wait. */
const BACKLOG_WAITING_MAX = 512;
/** The backlog is uploaded at most this fast, in bytes and in runs, so that
 * it never crowds out the worker's own traffic or the server's database: a
 * busy worker's backlog is mostly hundreds of thousands of small runs, each
 * a transaction of its own on the server. */
const BACKLOG_BYTES_PER_SECOND = 2 * 1024 * 1024;
const BACKLOG_RUNS_PER_SECOND = 32;
/** Every upload together, in runs: a worker that comes back after a long
 * time offline with many ended runs uploads them at this pace. */
const RUNS_PER_SECOND = 64;
/** The most bytes of one keeper read. */
const READ_BYTES = 64 * 1024;
/** How long one tick uploads, back to back, before it looks for runs again. */
const UPLOAD_SLICE_MS = 15_000;
/** One request's longest wait for the server: up to 4 MiB of output. */
const REQUEST_TIMEOUT_MS = 120_000;
/** The largest request body, with its facts and base64: well under the
 * relay's 20 MB. */
const REQUEST_BODY_MAX_BYTES = 12 * 1024 * 1024;
/** After a failed request, the next one waits this long (the last repeats). */
const REQUEST_FAILURE_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
/** A run whose read failed for a passing reason is tried again after this
 * long, doubled for each failure in a row, at most RUN_RETRY_MAX_MS. */
const RUN_RETRY_MS = 15_000;
const RUN_RETRY_MAX_MS = 30 * 60_000;
/** A run its keeper does not report settled is asked again after this long. */
const NOT_SETTLED_RETRY_MS = 10 * 60_000;
/** Runs one deletion asks the keepers about, and how many a tick deletes. */
const DELETE_BATCH_RUNS = 64;
const DELETE_RUNS_PER_TICK = 1024;
/** When a deletion is tried again: for a keeper that cannot delete yet (an
 * earlier release's, until it is replaced), and after another failure. */
const DISCARD_UNSUPPORTED_RETRY_MS = 60 * 60_000;
const DELETE_RETRY_MS = 5 * 60_000;
/** The ledger and the run records are compacted at most this often, after
 * deletions. */
const COMPACTION_INTERVAL_MS = 10 * 60_000;
const LEDGER_COMPACTION: SqliteCompactionLimits = { minFreeBytes: 16 * 1024 * 1024, maxLiveBytes: 16 * 1024 * 1024 };
/** The workspace authority's `workspace.sqlite` and a remote's
 * `runs.sqlite`, once deleted records free enough of them. */
export const RUN_RECORD_COMPACTION: SqliteCompactionLimits = { minFreeBytes: 64 * 1024 * 1024, maxLiveBytes: 32 * 1024 * 1024 };
/** The log sums up what the uploader did at most this often. */
const SUMMARY_INTERVAL_MS = 60_000;
/** A record without times (from before they were recorded) is uploaded as
 * the state report shows it. */
const EPOCH = "1970-01-01T00:00:00.000Z";

/** A settled run as its worker's own record holds it: its run ID (the
 * keeper's operation ID), where it stands in the order the worker recorded
 * the ends of runs (`recordedAt`, then `seq`, the record's sequence number),
 * its checkout (a worker with a workspace) and conversation (null when its
 * record names none and its checkout is unknown), and what the lists show of
 * it. `completedAt`, when it ended, is earlier than `recordedAt`, by any
 * time, for a run that ended while its worker was away: runs are never found
 * or ordered by it here. */
export type EndedRun = {
  runId: string;
  seq: number;
  workbenchId?: string;
  sessionId: string | null;
  argv: string[] | null;
  cwd: string | null;
  startedAt: string | null;
  recordedAt: string | null;
  completedAt: string | null;
};
/** A run as the uploader names it to its source. */
export type CommandOutputRun = { runId: string; sessionId: string; workbenchId?: string };
/**
 * What the uploader reads and deletes, from the worker's own records and
 * keeper: the workspace authority's (`WorkspaceAuthority`) or a remote's
 * (`remote.ts`).
 */
export type CommandOutputSource = {
  /** Settled runs (completed or cancelled) after `after` in the order their
   * ends were recorded, up to `through` (included) when it is given. */
  endedRunsAfter(after: { at: string; seq: number }, limit: number, through?: { at: string; seq: number }): EndedRun[];
  /** Settled runs whose end was recorded before `before`, the latest first;
   * records without that time come after every other, by `seq` (`at` null). */
  endedRunsBefore(before: { at: string | null; seq: number }, limit: number): EndedRun[];
  /** One run's record, for the facts of a run uploaded again; null once it
   * is gone. */
  endedRun(run: CommandOutputRun): EndedRun | null;
  /** A keeper `poll` of the run, without attaching a terminal. */
  read(run: CommandOutputRun, stdoutOffset: number, stderrOffset: number, maxBytes: number, ordered: boolean): Promise<PollResult>;
  /** The keepers' `discard` (every generation's). */
  discard(runs: CommandOutputRun[], forget: boolean): Promise<DiscardResult>;
  /** Deletes the runs' settled records. */
  forget(runs: CommandOutputRun[]): Promise<void>;
  /** Compacts the records' database once deleted records free enough of it;
   * null when it cannot now. */
  compact(): { name: string; result: SqliteCompaction; limits: SqliteCompactionLimits } | null;
};
export type CommandOutputUploader = {
  /** The latest poll answer's announcement: uploads and deletions happen
   * only while it is true. */
  observe(announced: boolean): void;
  /** Stops at once: an upload in flight is abandoned, and the next start
   * goes on from the ledger. */
  close(): void;
};

/** A ledger row: one run the uploader took on. `state`: `pending` (nothing
 * accepted yet), `uploading` (the server took some chunks), `stored` (the
 * server holds all of it), `discard` (the server answered that nobody can
 * read it any more), `refused` (the server refused it, or it cannot be
 * uploaded), `missing` (no keeper has its output), `terminal` (a person's
 * terminal, never uploaded) and `deleted` (its output is deleted and its
 * record kept, with COMMAND_OUTPUT_DELETES_RECORDS false). */
type LedgerRow = {
  run_id: string;
  session_id: string;
  workbench_id: string | null;
  kind: "agent" | "terminal";
  backlog: number;
  ended_at: string;
  record_seq: number;
  state: string;
  facts: string | null;
  ordered: number | null;
  next_seq: number;
  next_stdout: number | null;
  next_stderr: number | null;
  stored_at: string | null;
  delete_at: number | null;
  attempts: number;
  retry_at: number;
  error: string | null;
};
/** What the record gives the facts that go with a run's first chunk: all
 * but its receipt, which its keeper gives. */
type RecordFacts = Omit<CommandOutputFacts, "receipt">;
type Position = { at: string; seq: number };

const LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workbench_id TEXT,
  kind TEXT NOT NULL,
  backlog INTEGER NOT NULL,
  ended_at TEXT NOT NULL,
  record_seq INTEGER NOT NULL,
  state TEXT NOT NULL,
  facts TEXT,
  ordered INTEGER,
  next_seq INTEGER NOT NULL DEFAULT 0,
  next_stdout INTEGER,
  next_stderr INTEGER,
  stored_at TEXT,
  delete_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  error TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS cursors (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS runs_upload ON runs (backlog, ended_at, record_seq) WHERE state IN ('pending', 'uploading');
CREATE INDEX IF NOT EXISTS runs_delete ON runs (delete_at) WHERE delete_at IS NOT NULL;
`;

/** Opens the ledger, made private before SQLite first opens it (its WAL and
 * shared memory take its mode). Null for a ledger a later release wrote:
 * that release's uploader owns it. Its connection waits up to 5 s for a lock
 * another connection holds for a moment (a later release's start, or someone
 * reading the ledger), as the workspace state's does, rather than failing a
 * tick with SQLITE_BUSY. */
function openLedger(file: string): Database | null {
  try {
    closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
    throw new Error(`${file} is not a private file of this user`);
  const db = new Database(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version > LEDGER_VERSION) {
      db.close();
      return null;
    }
    db.transaction(() => {
      db.exec(LEDGER_SCHEMA);
      db.exec(`PRAGMA user_version = ${LEDGER_VERSION}`);
    }).immediate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(code) ? code : error instanceof Error && error.name !== "Error" ? error.name : "failed";
};
const errorStatus = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
};
/** A read of a run that no retry changes: the run is gone from every keeper
 * and record, or its offsets are not its own. */
const MISSING_CODES = new Set(["run_not_found"]);
const DEFINITE_READ_CODES = new Set(["invalid_offset", "forbidden", "wrong_resource", "output_truncated"]);
const minus = (at: string, ms: number) => new Date(Date.parse(at) - ms).toISOString();
const later = (left: string, right: string) => (left > right ? left : right);

/** Where a run's upload starts: its oldest bytes kept, or later when its
 * keeper kept more than the server takes of a run
 * (COMMAND_OUTPUT_RUN_MAX_BYTES): each stream's last bytes, a stream that
 * fits in half of it whole. */
function boundedStart(start: readonly [number, number], ends: readonly [number, number]): [number, number] {
  const kept = [ends[0] - start[0], ends[1] - start[1]] as const;
  const max = COMMAND_OUTPUT_RUN_MAX_BYTES, half = max / 2;
  if (kept[0] + kept[1] <= max) return [start[0], start[1]];
  const stdout = kept[0] <= half ? kept[0] : kept[1] <= half ? max - kept[1] : half;
  const stderr = Math.min(kept[1], max - stdout);
  return [ends[0] - stdout, ends[1] - stderr];
}

/** One chunk read from the keeper, ready to send, or why the run waits. */
type ReadChunk =
  | { chunk: CommandOutputChunk; bytes: number; receipt: RunReceipt; ordered: boolean }
  | { wait: string; delayMs: number }
  | { definite: string };

/**
 * Reads a run's next chunk from its keeper, from where its upload stands
 * (the ledger's next chunk and offsets; none yet: its oldest bytes kept).
 * A pipe run whose keeper recorded the order: `ordered` reads, concatenated
 * until the chunk holds COMMAND_OUTPUT_CHUNK_BYTES or
 * COMMAND_OUTPUT_CHUNK_ORDER_RUNS order runs (adjacent runs of one stream
 * merged). Each read ends at a consistent cut, so the chunk is a prefix of
 * the run's output in its order, the same however often it is read. Any
 * other run: each stream on its own, up to COMMAND_OUTPUT_CHUNK_BYTES of
 * each, without order.
 */
async function readChunk(source: CommandOutputSource, run: CommandOutputRun, row: LedgerRow): Promise<ReadChunk> {
  const asked: [number, number] = [row.next_stdout ?? 0, row.next_stderr ?? 0];
  const read = (offsets: readonly [number, number], maxBytes: number, ordered: boolean) => source.read(run, offsets[0], offsets[1], maxBytes, ordered);
  let answer = await read(asked, READ_BYTES, row.ordered !== 0);
  const receipt = answer.receipt;
  if (receipt.state !== "completed" && receipt.state !== "cancelled") return { wait: "run_not_settled", delayMs: NOT_SETTLED_RETRY_MS };
  const ends = [receipt.stdoutBytes, receipt.stderrBytes] as const;
  let start: [number, number] = [answer.stdout.offset ?? asked[0], answer.stderr.offset ?? asked[1]];
  if (row.next_seq === 0 && row.next_stdout === null && row.next_stderr === null) {
    const bounded = boundedStart(start, ends);
    if (bounded[0] !== start[0] || bounded[1] !== start[1]) {
      answer = await read(bounded, READ_BYTES, row.ordered !== 0);
      start = [answer.stdout.offset ?? bounded[0], answer.stderr.offset ?? bounded[1]];
    }
  }
  const ordered = answer.order !== undefined;
  if (row.ordered !== null && (row.ordered === 1) !== ordered) return { definite: "output_order_changed" };
  const parts: [Buffer[], Buffer[]] = [[], []], lengths: [number, number] = [0, 0];
  if (ordered) {
    let order: OutputOrder = [];
    const append = (result: PollResult) => {
      parts[0].push(Buffer.from(result.stdout.base64, "base64"));
      parts[1].push(Buffer.from(result.stderr.base64, "base64"));
      lengths[0] = result.stdout.nextOffset - start[0];
      lengths[1] = result.stderr.nextOffset - start[1];
      for (const [stream, bytes] of result.order ?? []) {
        const last = order.at(-1);
        if (last && last[0] === stream) last[1] += bytes;
        else order.push([stream, bytes]);
      }
    };
    append(answer);
    for (;;) {
      const total = lengths[0] + lengths[1];
      const at = [start[0] + lengths[0], start[1] + lengths[1]] as const;
      if (total >= COMMAND_OUTPUT_CHUNK_BYTES || order.length >= COMMAND_OUTPUT_CHUNK_ORDER_RUNS || (at[0] >= ends[0] && at[1] >= ends[1])) break;
      const next = await read(at, Math.min(READ_BYTES, COMMAND_OUTPUT_CHUNK_BYTES - total), true);
      // A read from where the last one ended starts there, in order.
      if (next.order === undefined || next.stdout.offset !== undefined || next.stderr.offset !== undefined) return { definite: "output_order_changed" };
      append(next);
      if (lengths[0] + lengths[1] === total) break;
    }
    // A chunk ends at its order's limit. A read may carry up to one order
    // run per byte (the streams alternating byte by byte), so the reads can
    // take the chunk past COMMAND_OUTPUT_CHUNK_ORDER_RUNS: it is then cut back
    // to its first that many runs, each stream's bytes to what those runs
    // cover. Adjacent runs are merged, so consecutive runs are of different
    // streams and the cut falls at the end of a whole run: a consistent cut,
    // where every byte written before the last one kept is in the chunk. The
    // chunk is thus the shorter of the run's ordered output's first
    // COMMAND_OUTPUT_CHUNK_BYTES and its first COMMAND_OUTPUT_CHUNK_ORDER_RUNS
    // runs from `start`, however often it is read; the next one starts where
    // it ends, reading again what this read past the cut.
    if (order.length > COMMAND_OUTPUT_CHUNK_ORDER_RUNS) {
      order = order.slice(0, COMMAND_OUTPUT_CHUNK_ORDER_RUNS);
      lengths[0] = lengths[1] = 0;
      for (const [stream, bytes] of order) lengths[stream] += bytes;
    }
    const bytes = [Buffer.concat(parts[0]).subarray(0, lengths[0]), Buffer.concat(parts[1]).subarray(0, lengths[1])] as const;
    return {
      chunk: { seq: row.next_seq, from: start, stdout: bytes[0].toString("base64"), stderr: bytes[1].toString("base64"), order, last: start[0] + lengths[0] >= ends[0] && start[1] + lengths[1] >= ends[1] },
      bytes: lengths[0] + lengths[1],
      receipt,
      ordered,
    };
  }
  // Each stream on its own: up to a chunk of each, stdout's then stderr's.
  const limit = [Math.min(COMMAND_OUTPUT_CHUNK_BYTES, ends[0] - start[0]), Math.min(COMMAND_OUTPUT_CHUNK_BYTES, ends[1] - start[1])] as const;
  const append = (result: PollResult) => {
    for (const stream of [0, 1] as const) {
      const bytes = Buffer.from((stream === 0 ? result.stdout : result.stderr).base64, "base64").subarray(0, Math.max(0, limit[stream] - lengths[stream]));
      parts[stream].push(bytes);
      lengths[stream] += bytes.length;
    }
  };
  append(answer);
  while (lengths[0] < limit[0] || lengths[1] < limit[1]) {
    const total = lengths[0] + lengths[1];
    const next = await read([start[0] + lengths[0], start[1] + lengths[1]], Math.min(READ_BYTES, Math.max(limit[0] - lengths[0], limit[1] - lengths[1])), false);
    if (next.stdout.offset !== undefined || next.stderr.offset !== undefined) return { definite: "output_truncated" };
    append(next);
    if (lengths[0] + lengths[1] === total) return { definite: "output_truncated" };
  }
  return {
    chunk: { seq: row.next_seq, from: start, stdout: Buffer.concat(parts[0]).toString("base64"), stderr: Buffer.concat(parts[1]).toString("base64"), last: start[0] + lengths[0] >= ends[0] && start[1] + lengths[1] >= ends[1] },
    bytes: lengths[0] + lengths[1],
    receipt,
    ordered,
  };
}

/** The receipt as the server takes it: settled, its free-form texts bounded. */
function receiptFacts(receipt: RunReceipt): CommandOutputReceipt {
  return {
    ...receipt,
    state: receipt.state as "completed" | "cancelled",
    sessionId: receipt.sessionId?.slice(0, 200) ?? null,
    signal: receipt.signal?.slice(0, 64) ?? null,
    reason: receipt.reason?.slice(0, 200) ?? null,
  };
}

/** What the lists show of a run, from its record: its command line bounded as
 * the state report bounds it (128 arguments of 4096 characters), its
 * directory, its checkout and its times. */
function recordFacts(run: EndedRun): RecordFacts {
  const argv = run.argv ?? ["[command metadata unavailable]"];
  const startedAt = run.startedAt ?? run.recordedAt ?? run.completedAt ?? EPOCH;
  return {
    argv: argv.slice(0, 128).map((value) => value.slice(0, 4096)),
    commandTruncated: !!run.argv && (run.argv.length > 128 || run.argv.some((value) => value.length > 4096)),
    cwd: (run.cwd ?? "").slice(0, 4096),
    ...(run.workbenchId ? { workbenchId: run.workbenchId } : {}),
    startedAt,
    ...(run.recordedAt ? { updatedAt: run.recordedAt } : {}),
    completedAt: run.completedAt ?? run.recordedAt ?? startedAt,
  };
}

/**
 * Starts the uploader on its ledger (`file`, COMMAND_OUTPUT_LEDGER in the
 * worker's state directory). `post` sends one request to the relay's `output`
 * route (runs to upload, runs to confirm) and answers its `result`; `log`
 * writes a line of the worker's log. Throws when the ledger cannot be
 * opened; answers null for a ledger a later release wrote (it is left to that
 * release).
 */
export function startCommandOutputUploader(options: {
  file: string;
  source: CommandOutputSource;
  post: (body: { runs: CommandOutputRunUpload[]; confirm?: string[] }, signal: AbortSignal, timeoutMs: number) => Promise<unknown>;
  log: (line: string) => void;
}): CommandOutputUploader | null {
  const { source, log } = options;
  const db = openLedger(options.file);
  if (!db) {
    log(`${COMMAND_OUTPUT_LEDGER} belongs to a later release of the worker, so this one uploads no command output and deletes none`);
    return null;
  }
  const ledger = db;
  // What a power failure takes of it is found out again: a run is looked for from the cursor of that time on, the server
  // says what it has of its output, and a keeper what it has deleted.
  const release = neverWaits(ledger);
  const abort = new AbortController();
  let closed = false, announced = false;
  /** One request at a time: after failed ones, not before this (ms). */
  let requestFailures = 0, requestRetryAt = 0;
  let failureLogged: { code: string; at: number } | null = null;
  /** After a request the server refused as a whole, the next carries one
   * run, so that a run it cannot take is found and set aside. */
  let isolate = false;
  /** When the next request may carry backlog (ms), for its pace, and when the
   * next request may go at all (`RUNS_PER_SECOND`). */
  let backlogAt = 0, paceAt = 0;
  let compactedAt = -Infinity, deletedSinceCompaction = 0;
  const compactionLog = { ledger: {} as { deferred?: boolean }, records: {} as { deferred?: boolean } };
  /** Codes this process logged already: one line each. */
  const logged = new Set<string>();
  const logOnce = (key: string, line: string) => {
    if (logged.has(key)) return;
    logged.add(key);
    log(line);
  };
  const summary = { at: performance.now(), uploaded: 0, uploadedBytes: 0, deleted: 0, discarded: 0, terminals: 0, again: 0 };

  const cursor = (name: string): string | null => (ledger.query("SELECT value FROM cursors WHERE name=?").get(name) as { value: string } | null)?.value ?? null;
  const setCursor = (name: string, value: string) => ledger.query("INSERT INTO cursors VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value").run(name, value);
  // The uploader's first start on this ledger: runs that ended since are
  // uploaded as they end, the ones before it are the backlog.
  let firstStart = cursor("first_start");
  if (!firstStart) {
    firstStart = new Date().toISOString();
    setCursor("first_start", firstStart);
  }
  const since = firstStart;

  /** Takes a run on once (`INSERT OR IGNORE`): an agent's command to upload,
   * a person's terminal to delete once its retention passed. A run without a
   * conversation, or of another kind, is left alone. */
  const insert = ledger.query(
    "INSERT OR IGNORE INTO runs (run_id, session_id, workbench_id, kind, backlog, ended_at, record_seq, state, facts, delete_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  function takeOn(run: EndedRun, backlog: boolean) {
    if (!run.sessionId) return;
    if (isAgentCommandRunId(run.runId))
      insert.run(run.runId, run.sessionId, run.workbenchId ?? null, "agent", backlog ? 1 : 0, run.completedAt ?? "", run.seq, "pending", JSON.stringify(recordFacts(run)), null);
    else if (run.runId.startsWith("terminal:")) {
      const recorded = Date.parse(run.recordedAt ?? run.completedAt ?? run.startedAt ?? "");
      const deleteAt = (Number.isFinite(recorded) ? recorded : Date.now()) + TERMINAL_OUTPUT_RETENTION_MS;
      insert.run(run.runId, run.sessionId, run.workbenchId ?? null, "terminal", backlog ? 1 : 0, run.completedAt ?? "", run.seq, "terminal", null, deleteAt);
    }
  }

  /**
   * Finds the runs that ended: those after the forward cursor (from the
   * first start on), page by page; the REREAD_MS before the cursor again,
   * and those before now while the clock is behind the cursor;
   * and, while few backlog runs wait, the next page of the backlog, which
   * walks back from the first start, the latest first.
   */
  function discover() {
    let forward: Position = JSON.parse(cursor("forward") ?? JSON.stringify({ at: since, seq: 0 }));
    for (let page = 0; page < PAGES_PER_TICK && !closed; page++) {
      const runs = source.endedRunsAfter(forward, PAGE_RUNS);
      const last = runs.at(-1);
      ledger.transaction(() => {
        for (const run of runs) takeOn(run, false);
        if (last?.recordedAt) setCursor("forward", JSON.stringify((forward = { at: last.recordedAt, seq: last.seq })));
      })();
      if (runs.length < PAGE_RUNS) break;
    }
    const windowStart = later(since, minus(forward.at, REREAD_MS));
    if (windowStart < forward.at) {
      const runs = source.endedRunsAfter({ at: windowStart, seq: 0 }, PAGE_RUNS * 4, forward);
      ledger.transaction(() => {
        for (const run of runs) takeOn(run, false);
      })();
    }
    // Somebody set this computer's clock back: until it has passed the cursor again, ends are recorded before it.
    const now = new Date().toISOString();
    if (now < forward.at) {
      const runs = source.endedRunsAfter({ at: minus(now, REREAD_MS), seq: 0 }, PAGE_RUNS * 4, { at: now, seq: Number.MAX_SAFE_INTEGER });
      ledger.transaction(() => {
        for (const run of runs) takeOn(run, false);
      })();
    }
    if (cursor("backlog_done")) return;
    const waiting = (ledger.query("SELECT COUNT(*) AS count FROM runs WHERE state IN ('pending', 'uploading') AND backlog = 1").get() as { count: number }).count;
    if (waiting >= BACKLOG_WAITING_MAX) return;
    const backlog: { at: string | null; seq: number } = JSON.parse(cursor("backlog") ?? JSON.stringify({ at: since, seq: 0 }));
    const runs = source.endedRunsBefore(backlog, PAGE_RUNS);
    const last = runs.at(-1);
    ledger.transaction(() => {
      for (const run of runs) takeOn(run, true);
      if (last) setCursor("backlog", JSON.stringify({ at: last.recordedAt, seq: last.seq }));
      if (runs.length < PAGE_RUNS) setCursor("backlog_done", new Date().toISOString());
    })();
  }

  const update = {
    progress: ledger.query("UPDATE runs SET state='uploading', next_seq=?, next_stdout=?, next_stderr=?, attempts=?, retry_at=?, error=? WHERE run_id=?"),
    stored: ledger.query("UPDATE runs SET state='stored', stored_at=?, delete_at=?, facts=NULL, attempts=0, retry_at=0, error=NULL WHERE run_id=?"),
    discard: ledger.query("UPDATE runs SET state='discard', delete_at=?, facts=NULL, attempts=0, retry_at=0, error=? WHERE run_id=?"),
    settle: ledger.query("UPDATE runs SET state=?, facts=NULL, retry_at=0, error=? WHERE run_id=?"),
    retry: ledger.query("UPDATE runs SET attempts=attempts+1, retry_at=?, error=? WHERE run_id=?"),
    ordered: ledger.query("UPDATE runs SET ordered=? WHERE run_id=?"),
    postpone: ledger.query("UPDATE runs SET delete_at=?, error=? WHERE run_id=?"),
    again: ledger.query("UPDATE runs SET state='pending', next_seq=0, next_stdout=NULL, next_stderr=NULL, stored_at=NULL, delete_at=NULL, attempts=0, retry_at=0, error=? WHERE run_id=?"),
  };
  /** A run that waits: tried again after `delayMs` (doubled for each failure
   * in a row when `backoff`). */
  function retryLater(row: LedgerRow, code: string, delayMs: number, backoff = false) {
    const delay = backoff ? Math.min(RUN_RETRY_MAX_MS, delayMs * 2 ** Math.min(row.attempts, 10)) : delayMs;
    update.retry.run(Date.now() + delay, code, row.run_id);
  }
  /** A run this worker cannot upload: kept, and never taken up again. */
  function setAside(row: LedgerRow, state: "refused" | "missing", code: string, detail?: string) {
    update.settle.run(state, code, row.run_id);
    logOnce(`${state}:${code}`, state === "missing"
      ? `the output of a command could not be uploaded (${code}): no keeper of this worker has it any more; its record stays`
      : `the output of a command was not uploaded (${code}${detail ? `: ${detail}` : ""}); it stays on this worker and is not sent again`);
  }

  const runOf = (row: LedgerRow): CommandOutputRun => ({ runId: row.run_id, sessionId: row.session_id, ...(row.workbench_id ? { workbenchId: row.workbench_id } : {}) });
  /** The next runs to upload: those that ended since the first start, the
   * oldest first, then (when `backlog`) the backlog, the latest first. */
  function candidates(limit: number, backlog: boolean): LedgerRow[] {
    const now = Date.now();
    const rows = ledger
      .query("SELECT * FROM runs WHERE state IN ('pending', 'uploading') AND backlog = 0 AND retry_at <= ? ORDER BY ended_at, record_seq LIMIT ?")
      .all(now, limit) as LedgerRow[];
    if (rows.length >= limit || !backlog) return rows;
    return [
      ...rows,
      ...(ledger
        .query("SELECT * FROM runs WHERE state IN ('pending', 'uploading') AND backlog = 1 AND retry_at <= ? ORDER BY ended_at DESC, record_seq DESC LIMIT ?")
        .all(now, limit - rows.length) as LedgerRow[]),
    ];
  }
  const backlogWaiting = () =>
    ledger.query("SELECT 1 FROM runs WHERE state IN ('pending', 'uploading') AND backlog = 1 AND retry_at <= ? LIMIT 1").get(Date.now()) !== null;

  type Prepared = { row: LedgerRow; upload: CommandOutputRunUpload; bytes: number };
  /** Reads a run's next chunk for a request, or settles why it cannot go now. */
  async function prepare(row: LedgerRow): Promise<Prepared | null> {
    let result: ReadChunk;
    try {
      result = await readChunk(source, runOf(row), row);
    } catch (error) {
      if (closed) return null;
      const code = errorCode(error);
      if (MISSING_CODES.has(code)) setAside(row, "missing", code);
      else if (DEFINITE_READ_CODES.has(code)) setAside(row, "refused", code);
      else retryLater(row, code, RUN_RETRY_MS, true);
      return null;
    }
    if (closed) return null;
    if ("wait" in result) {
      retryLater(row, result.wait, result.delayMs);
      return null;
    }
    if ("definite" in result) {
      setAside(row, "refused", result.definite);
      return null;
    }
    if (row.ordered === null) update.ordered.run(result.ordered ? 1 : 0, row.run_id);
    // The first chunk carries the facts: those the ledger kept, or the
    // record's again for a run that is uploaded again.
    let facts: CommandOutputFacts | undefined;
    if (result.chunk.seq === 0) {
      let record: RecordFacts | null;
      try {
        const run = row.facts ? null : source.endedRun(runOf(row));
        record = row.facts ? (JSON.parse(row.facts) as RecordFacts) : run ? recordFacts(run) : null;
      } catch (error) {
        retryLater(row, errorCode(error), RUN_RETRY_MS, true);
        return null;
      }
      if (!record) {
        setAside(row, "missing", "run_record_missing");
        return null;
      }
      facts = { ...record, receipt: receiptFacts(result.receipt) };
    }
    const parsed = CommandOutputRunUpload.safeParse({
      runId: row.run_id,
      sessionId: row.session_id,
      ...(facts ? { facts } : {}),
      chunk: result.chunk,
      ...(row.backlog ? { backlog: true } : {}),
    });
    if (!parsed.success) {
      setAside(row, "refused", "invalid_upload");
      return null;
    }
    return { row, upload: parsed.data, bytes: result.bytes };
  }

  /** What the server answered for one run. */
  function settle(item: Prepared, answer: CommandOutputRunAnswer | undefined) {
    const { row, upload } = item;
    const now = Date.now();
    if (!answer) {
      retryLater(row, "no_answer", RUN_RETRY_MS, true);
      return;
    }
    switch (answer.outcome) {
      case "stored":
        update.stored.run(new Date(now).toISOString(), now + COMMAND_OUTPUT_RETENTION_MS, row.run_id);
        summary.uploaded++;
        summary.uploadedBytes += item.bytes;
        return;
      case "continue": {
        const { next } = answer;
        // `next` names where the server stands. Chunk 0 there starts the run
        // over (the server has no record of it): from its oldest bytes kept,
        // with its facts. The same chunk again was not taken: it is sent
        // again later, so that a run the server keeps asking for again holds
        // up nothing.
        const restart = next.seq === 0;
        const taken = next.seq > upload.chunk.seq;
        const notTaken = next.seq === upload.chunk.seq && (restart || (next.from[0] === upload.chunk.from[0] && next.from[1] === upload.chunk.from[1]));
        if (taken) summary.uploadedBytes += item.bytes;
        const attempts = notTaken ? row.attempts + 1 : 0;
        update.progress.run(next.seq, restart ? null : next.from[0], restart ? null : next.from[1], attempts, notTaken ? now + Math.min(RUN_RETRY_MAX_MS, RUN_RETRY_MS * 2 ** Math.min(attempts - 1, 10)) : 0, notTaken ? "chunk_not_taken" : null, row.run_id);
        return;
      }
      case "discard":
        // Nobody can read it any more: the worker's copy goes now.
        update.discard.run(now, answer.code, row.run_id);
        return;
      case "refused":
        setAside(row, "refused", answer.code, answer.detail);
        return;
      case "deferred":
        update.retry.run(now + answer.retryAfterMs, answer.code, row.run_id);
        logOnce(`deferred:${answer.code}`, `the server defers the output of some commands (${answer.code}); they are sent again later`);
        return;
    }
  }

  /** A request that failed as a whole: every run in it is sent again, after
   * 5 s, 30 s, 2 min, 10 min and then every 30 min; a confirmation, too, and
   * nothing is deleted meanwhile. */
  function requestFailed(error: unknown, items: Prepared[]) {
    const code = errorCode(error), status = errorStatus(error);
    // The server refused an upload itself: a run in it that it cannot take
    // is found by sending one at a time, and set aside.
    if (items.length && status !== undefined && (status === 400 || status === 413 || status === 422)) {
      if (items.length === 1) {
        setAside(items[0]!.row, "refused", code);
        isolate = false;
      } else isolate = true;
      requestRetryAt = performance.now() + REQUEST_FAILURE_DELAYS_MS[0]!;
      return;
    }
    // A server without the route announced it all the same: nothing is sent
    // until a poll announces it again.
    if (code === "personal_route_not_found") announced = false;
    requestFailures++;
    const delay = REQUEST_FAILURE_DELAYS_MS[Math.min(requestFailures, REQUEST_FAILURE_DELAYS_MS.length) - 1]!;
    const now = performance.now();
    requestRetryAt = now + delay;
    if (!failureLogged || failureLogged.code !== code || now - failureLogged.at >= 30 * 60_000) {
      log(`uploading command output failed (${code}${status ? `, ${status}` : ""}); it is tried again in ${delay < 60_000 ? `${delay / 1000} s` : `${delay / 60_000} min`}${requestFailures > 1 ? ` (${requestFailures} failures in a row)` : ""}`);
      failureLogged = { code, at: now };
    }
  }

  /** A request the server answered: failures before it are over. */
  function requestSucceeded() {
    if (requestFailures) log(`uploading command output works again after ${requestFailures} failed attempt${requestFailures === 1 ? "" : "s"}`);
    requestFailures = 0;
    failureLogged = null;
  }

  /** Sends one request: the next runs' chunks, up to its limits. Answers
   * whether there was anything to do. */
  async function uploadOnce(): Promise<boolean> {
    const backlog = performance.now() >= backlogAt;
    const rows = candidates(isolate ? 1 : COMMAND_OUTPUT_REQUEST_RUNS, backlog);
    if (!rows.length) return false;
    const items: Prepared[] = [];
    let bytes = 0, body = 0;
    for (const row of rows) {
      // A chunk takes at most two streams' worth: the next one goes only
      // while it surely fits.
      if (items.length && COMMAND_OUTPUT_REQUEST_BYTES - bytes < 2 * COMMAND_OUTPUT_CHUNK_BYTES) break;
      const item = await prepare(row);
      if (closed) return false;
      if (!item) continue;
      const size = Buffer.byteLength(JSON.stringify(item.upload));
      if (items.length && body + size > REQUEST_BODY_MAX_BYTES) break;
      items.push(item);
      bytes += item.bytes;
      body += size;
    }
    if (!items.length) return true;
    let answers: CommandOutputRunAnswer[];
    try {
      const result = CommandOutputUploadAnswer.safeParse(await options.post({ runs: items.map((item) => item.upload) }, abort.signal, REQUEST_TIMEOUT_MS));
      if (closed) return false;
      if (!result.success) throw Object.assign(new Error("The server's answer to an upload of command output is invalid"), { code: "invalid_answer" });
      answers = result.data.runs;
    } catch (error) {
      if (closed) return false;
      requestFailed(error, items);
      return false;
    }
    requestSucceeded();
    if (items.length === 1) isolate = false;
    const byRun = new Map(answers.map((answer) => [answer.runId, answer]));
    ledger.transaction(() => {
      for (const item of items) settle(item, byRun.get(item.row.run_id));
    })();
    const backlogItems = items.filter((item) => item.row.backlog);
    const backlogBytes = backlogItems.reduce((sum, item) => sum + item.bytes, 0);
    if (backlogItems.length)
      backlogAt = Math.max(performance.now(), backlogAt) + Math.max(backlogBytes / BACKLOG_BYTES_PER_SECOND, backlogItems.length / BACKLOG_RUNS_PER_SECOND) * 1000;
    paceAt = performance.now() + (items.length / RUNS_PER_SECOND) * 1000;
    return true;
  }

  /**
   * Deletes the worker's copy of runs (`rows`): the keepers' first
   * (`discard`, with `forget` when COMMAND_OUTPUT_DELETES_RECORDS), then the
   * run's record, then its ledger row, so that an interrupted deletion is
   * finished by the next one. Runs the keepers cannot delete yet wait.
   * Answers whether the deletions may go on.
   */
  async function deleteCopies(rows: LedgerRow[]): Promise<boolean> {
    const postpone = (list: LedgerRow[], delayMs: number, code: string) => {
      const at = Date.now() + delayMs;
      ledger.transaction(() => {
        for (const row of list) update.postpone.run(at, code, row.run_id);
      })();
    };
    let result: DiscardResult;
    try {
      result = await source.discard(rows.map(runOf), COMMAND_OUTPUT_DELETES_RECORDS);
    } catch (error) {
      if (closed) return false;
      const code = errorCode(error);
      postpone(rows, code === "discard_unsupported" ? DISCARD_UNSUPPORTED_RETRY_MS : DELETE_RETRY_MS, code);
      logOnce(`delete:${code}`, code === "discard_unsupported"
        ? "this worker's keeper predates deleting a command's output, so the worker keeps the output the server holds until the keeper is replaced (it tries again every hour)"
        : `deleting the worker's copy of command output failed (${code}); it is tried again later`);
      return false;
    }
    if (closed) return false;
    const done = new Set([...result.discarded, ...result.missing]);
    let finished = rows.filter((row) => done.has(row.run_id));
    if (finished.length && COMMAND_OUTPUT_DELETES_RECORDS) {
      try {
        await source.forget(finished.map(runOf));
      } catch (error) {
        if (closed) return false;
        const code = errorCode(error);
        postpone(finished, DELETE_RETRY_MS, code);
        logOnce(`forget:${code}`, `deleting the records of commands whose output the server holds failed (${code}); it is tried again later`);
        finished = [];
      }
      if (closed) return false;
    }
    const byId = new Map(rows.map((row) => [row.run_id, row]));
    ledger.transaction(() => {
      for (const row of finished) {
        if (COMMAND_OUTPUT_DELETES_RECORDS) ledger.query("DELETE FROM runs WHERE run_id=?").run(row.run_id);
        else ledger.query("UPDATE runs SET state='deleted', delete_at=NULL, facts=NULL, error=NULL WHERE run_id=?").run(row.run_id);
        if (row.kind === "terminal") summary.terminals++;
        else if (row.state === "discard") summary.discarded++;
        else summary.deleted++;
      }
      for (const refusal of result.refused) {
        const row = byId.get(refusal.operationId);
        if (!row) continue;
        update.postpone.run(Date.now() + (refusal.code === "run_not_settled" ? NOT_SETTLED_RETRY_MS : DISCARD_UNSUPPORTED_RETRY_MS), refusal.code, row.run_id);
        logOnce(`delete:${refusal.code}`, refusal.code === "discard_unsupported"
          ? "an earlier keeper of this worker predates deleting a command's output, so the worker keeps the output of its commands that the server holds until it is replaced (it tries again every hour)"
          : `a keeper did not delete the output of a command (${refusal.code}); it is tried again later`);
      }
      for (const runId of result.unanswered ?? []) {
        const row = byId.get(runId);
        if (row) update.postpone.run(Date.now() + DELETE_RETRY_MS, "keeper_unavailable", row.run_id);
      }
    })();
    deletedSinceCompaction += finished.length;
    return true;
  }

  /** Asks the server which of `rows` it still holds whole (`confirm`,
   * `held`); null when the request failed, which deletes nothing and is
   * tried again like any failed request. */
  async function confirmHeld(rows: LedgerRow[]): Promise<Set<string> | null> {
    try {
      const result = CommandOutputUploadAnswer.safeParse(await options.post({ runs: [], confirm: rows.map((row) => row.run_id) }, abort.signal, REQUEST_TIMEOUT_MS));
      if (closed) return null;
      if (!result.success || !result.data.held) throw Object.assign(new Error("The server's answer to a confirmation of command output is invalid"), { code: "invalid_answer" });
      requestSucceeded();
      return new Set(result.data.held);
    } catch (error) {
      if (!closed) requestFailed(error, []);
      return null;
    }
  }

  /**
   * Deletes the worker's copy of the runs whose time came: the output nobody
   * can read any more (the server answered `discard`) at once, a person's
   * terminals TERMINAL_OUTPUT_RETENTION_MS after their end was recorded, and
   * the output the server holds a retention period after it said so, once it
   * confirmed again that it still holds it: a restore of the server's
   * database may have taken the upload back. A run it no longer holds is
   * uploaded again, from its first chunk.
   */
  async function deleteDue() {
    let budget = DELETE_RUNS_PER_TICK;
    while (budget > 0 && !closed && announced) {
      const rows = ledger
        .query("SELECT * FROM runs WHERE delete_at IS NOT NULL AND delete_at <= ? AND state IN ('discard', 'terminal') ORDER BY delete_at LIMIT ?")
        .all(Date.now(), Math.min(DELETE_BATCH_RUNS, budget)) as LedgerRow[];
      if (!rows.length) break;
      budget -= rows.length;
      if (!(await deleteCopies(rows))) return;
    }
    while (budget > 0 && !closed && announced && performance.now() >= requestRetryAt) {
      const rows = ledger
        .query("SELECT * FROM runs WHERE delete_at IS NOT NULL AND delete_at <= ? AND state = 'stored' ORDER BY delete_at LIMIT ?")
        .all(Date.now(), Math.min(COMMAND_OUTPUT_CONFIRM_RUNS, budget)) as LedgerRow[];
      if (!rows.length) return;
      budget -= rows.length;
      const held = await confirmHeld(rows);
      if (!held || closed) return;
      const again = rows.filter((row) => !held.has(row.run_id));
      if (again.length) {
        ledger.transaction(() => {
          for (const row of again) update.again.run("not_held", row.run_id);
        })();
        summary.again += again.length;
      }
      const confirmed = rows.filter((row) => held.has(row.run_id));
      for (let index = 0; index < confirmed.length; index += DELETE_BATCH_RUNS)
        if (!(await deleteCopies(confirmed.slice(index, index + DELETE_BATCH_RUNS)))) return;
    }
  }

  /** At most every COMPACTION_INTERVAL_MS, after deletions: the ledger and
   * the run records give their free pages back to the file system once
   * enough of them is free. */
  function compact() {
    if (!deletedSinceCompaction || performance.now() - compactedAt < COMPACTION_INTERVAL_MS || diskIsSlow()) return;
    compactedAt = performance.now();
    deletedSinceCompaction = 0;
    try {
      const line = describeSqliteCompaction(COMMAND_OUTPUT_LEDGER, compactSqliteStore(ledger, options.file, LEDGER_COMPACTION), LEDGER_COMPACTION, compactionLog.ledger);
      if (line) log(line);
    } catch (error) {
      log(`${COMMAND_OUTPUT_LEDGER} compaction failed (${errorCode(error)}); it is unchanged, and it is tried again after the next deletions`);
    }
    try {
      const records = source.compact();
      const line = records && describeSqliteCompaction(records.name, records.result, records.limits, compactionLog.records);
      if (line) log(line);
    } catch (error) {
      log(`compacting the run records failed (${errorCode(error)}); they are unchanged, and it is tried again after the next deletions`);
    }
  }

  /** At most once a minute, what the uploader did. */
  function summarize() {
    if (performance.now() - summary.at < SUMMARY_INTERVAL_MS) return;
    const parts: string[] = [];
    const commands = (count: number) => `${formatCount(count)} command${count === 1 ? "" : "s"}`;
    if (summary.uploaded || summary.uploadedBytes) parts.push(`uploaded the output of ${commands(summary.uploaded)} (${formatBytes(summary.uploadedBytes)}) to the server`);
    if (summary.deleted) parts.push(`deleted the copies of ${commands(summary.deleted)} the server holds`);
    if (summary.discarded) parts.push(`deleted the output of ${commands(summary.discarded)} of deleted conversations`);
    if (summary.terminals) parts.push(`deleted the output of ${formatCount(summary.terminals)} terminal${summary.terminals === 1 ? "" : "s"} that ended over ${TERMINAL_OUTPUT_RETENTION_MS / 86_400_000} days ago`);
    if (summary.again) parts.push(`${commands(summary.again)} the server no longer held ${summary.again === 1 ? "is" : "are"} uploaded again`);
    if (parts.length) log(`command output: ${parts.join("; ")}`);
    Object.assign(summary, { at: performance.now(), uploaded: 0, uploadedBytes: 0, deleted: 0, discarded: 0, terminals: 0, again: 0 });
  }

  /** Waits `ms`, or until the uploader stops. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (closed) return resolve();
      const done = () => {
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      abort.signal.addEventListener("abort", done, { once: true });
    });

  async function tick() {
    // A full disk takes no record of the runs that ended, but what is due is
    // deleted all the same: that makes room.
    let undiscovered: { error: unknown } | null = null;
    try {
      discover();
    } catch (error) {
      undiscovered = { error };
    }
    if (closed || !announced) return;
    await deleteDue();
    if (undiscovered) throw undiscovered.error;
    const until = performance.now() + UPLOAD_SLICE_MS;
    while (!closed && announced && performance.now() < until && performance.now() >= requestRetryAt) {
      if (performance.now() < paceAt) await pause(Math.min(paceAt, until) - performance.now());
      if (closed || !announced || performance.now() >= until) break;
      if (await uploadOnce()) continue;
      if (closed || performance.now() < requestRetryAt) break;
      // Only backlog is left, and its pace holds it back for a moment.
      if (performance.now() < backlogAt && backlogWaiting()) await pause(Math.min(backlogAt, until) - performance.now());
      else break;
    }
    if (closed) return;
    compact();
    summarize();
  }

  let timer: ReturnType<typeof setTimeout> | undefined, running = false;
  const schedule = (ms: number) => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(run, ms);
    timer.unref?.();
  };
  function run() {
    if (running || closed) return;
    running = true;
    void tick()
      .catch((error: unknown) => {
        if (!closed) logOnce(`tick:${errorCode(error)}`, `uploading command output stopped for a moment (${errorCode(error)}: ${error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 200) : String(error)}); it goes on in ${TICK_MS / 1000} s`);
      })
      .finally(() => {
        running = false;
        schedule(TICK_MS);
      });
  }
  schedule(0);
  return {
    observe(value) {
      const resumed = value && !announced;
      announced = value;
      if (resumed && !running) schedule(0);
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      abort.abort();
      // Nothing of the ledger runs now (its statements are synchronous); a
      // step that resumes later sees `closed` first.
      release();
      ledger.close();
    },
  };
}
