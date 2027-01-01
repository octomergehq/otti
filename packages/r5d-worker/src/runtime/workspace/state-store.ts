import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { z } from "zod";
import { privateAccessProblem } from "@ricsam/r5d-api/private-access";
import { canonicalJson, RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { WorkspaceError, type WorkspaceRun, type WorkspaceState } from "./contracts";
import { GitOid } from "./storage-wire";
import { Lane, type RunReceipt } from "../protocol";
import { compactSqliteStore, type SqliteCompaction, type SqliteCompactionLimits } from "../sqlite-compaction";
import { StoreLog } from "../store-log";
import { refusedByDisk } from "../store-problem";

/** The workspace authority's durable metadata and run records live in one
 * worker-local SQLite database, `<root>/state/workspace.sqlite`. It is owned
 * by the worker: local recovery never depends on the server or the network. */
export const WORKSPACE_STATE_DATABASE = "workspace.sqlite";
const SCHEMA_VERSION = 3;

export const RUN_STATES = ["accepted", "running", "completed", "cancelled", "unknown", "rejected_capacity", "rejected_reconciliation"] as const;
/** A settled run's outcome is final: its state never changes again. Every
 * other state is live or unresolved and keeps the run in receipt refresh. */
export const SETTLED_RUN_STATES: readonly string[] = ["completed", "cancelled", "rejected_capacity", "rejected_reconciliation"];
const SETTLED_SQL = SETTLED_RUN_STATES.map((state) => `'${state}'`).join(", ");

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const Timestamp = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), "Invalid timestamp");
/** Storage operations, product actions and executor actions all identify
 * receipts this way; only their shape is checked, never their meaning. */
const ReceiptId = z.string().min(1).max(512);
const Code = z.string().min(1).max(200);
const Message = z.string().max(65536);

export const WorkspaceStateRecord = z
  .object({
    initialized: z.boolean(),
    head: GitOid.nullable(),
    publishedMetadata: z.object({ head: GitOid, indexHash: Sha256Hex }).strict().optional(),
    blocked: z.object({ code: Code, message: Message, operationId: ReceiptId.optional(), commit: GitOid.optional() }).strict().nullable(),
    mirroredHead: GitOid.nullable().optional(),
    mirrorAdoption: z.object({ from: GitOid, to: GitOid }).strict().optional(),
  })
  .strict();
export const WorkspaceRunRecord = z
  .object({
    artifactEnvironment: z.boolean().optional(),
    sessionId: RuntimeId.optional(),
    payloadHash: Sha256Hex,
    mutating: z.boolean(),
    state: z.enum(RUN_STATES),
    argv: z.array(z.string()).optional(),
    cwd: z.string().optional(),
    startedAt: Timestamp.optional(),
    updatedAt: Timestamp.optional(),
    completedAt: Timestamp.optional(),
  })
  .strict();

/** What a conversion from the former JSON files proved before the database
 * became authoritative for that state. Kept for as long as the database.
 * A root's `state/outer.json` was converted the same way (`outer`) by the
 * releases that kept the old engine's state. */
export type ConversionEvidence = {
  /** Root-relative path of the converted JSON file. */
  source: string;
  kind: "workbench" | "outer";
  workbenchId: string | null;
  sourceSha256: string;
  sourceBytes: number;
  manifestSource: string | null;
  manifestSha256: string | null;
  runs: number;
  /** SHA-256 of the canonical JSON of the original, equal to that of the rows read back. */
  contentSha256: string;
  /** Root-relative paths where the unchanged originals are retained. */
  retainedAs: string;
  manifestRetainedAs: string | null;
  convertedAt: string;
};

const RetainedProcessReceipt = z.object({
  operationId: RuntimeId, userId: RuntimeId, sessionId: RuntimeId.nullable(), payloadHash: z.string(),
  state: z.enum(["completed", "cancelled"]), pid: z.number().int().nullable(), pty: z.boolean(), lane: Lane,
  stdoutBytes: z.number().int().nonnegative(), stderrBytes: z.number().int().nonnegative(), stdinClosed: z.boolean(),
  exitCode: z.number().int().nullable(), signal: z.string().nullable(), reason: z.string().nullable(),
  outputTruncated: z.boolean().optional(), cleanupError: z.string().max(500).optional(),
  // Attempts to stop it that could not confirm its processes stopped,
  // kept once it settled or was released.
  cleanupFailures: z.number().int().nonnegative().optional(),
  // What a command left running when it exited, stopped with it, and the
  // output its log budget dropped.
  leftoverProcesses: z.object({
    count: z.number().int().nonnegative(),
    processes: z.array(z.object({ pid: z.number().int(), command: z.string().max(1000) }).strict()).max(100),
  }).strict().optional(),
  stdoutDroppedBytes: z.number().int().nonnegative().optional(), stderrDroppedBytes: z.number().int().nonnegative().optional(),
  cleanupScope: z.literal("process_group").optional(),
}).strict();

const RECEIPT_SCHEMA = `
CREATE TABLE process_receipts (
  workbench_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (workbench_id, operation_id),
  FOREIGN KEY (workbench_id, operation_id) REFERENCES runs (workbench_id, operation_id) ON DELETE CASCADE
) STRICT;
`;

const RUN_TABLE_SCHEMA = `
CREATE TABLE runs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workbench_id TEXT NOT NULL REFERENCES workbenches (id),
  operation_id TEXT NOT NULL,
  -- NULL for a record from before runs carried their session: it belongs to the workbench's session.
  session_id TEXT,
  state TEXT NOT NULL CHECK (state IN (${RUN_STATES.map((state) => `'${state}'`).join(", ")})),
  payload_hash TEXT NOT NULL,
  mutating INTEGER NOT NULL CHECK (mutating IN (0, 1)),
  artifact_environment INTEGER CHECK (artifact_environment IN (0, 1)),
  argv TEXT,
  cwd TEXT,
  started_at TEXT,
  updated_at TEXT,
  completed_at TEXT,
  UNIQUE (workbench_id, operation_id)
) STRICT;
`;
const RUN_INDEXES = `
CREATE INDEX runs_by_session ON runs (workbench_id, session_id, seq);
CREATE INDEX runs_unsettled ON runs (workbench_id, seq) WHERE state NOT IN (${SETTLED_SQL});
CREATE INDEX runs_history ON runs (workbench_id, session_id, seq DESC) WHERE state IN ('completed', 'cancelled');
`;
const SCHEMA = `
CREATE TABLE store (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  installation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- The authority whose writes are admitted. Every write transaction checks it.
  lock_id TEXT,
  claimed_at TEXT
) STRICT;
CREATE TABLE workbenches (
  id TEXT PRIMARY KEY,
  -- The approved descriptor of a dynamic workbench; NULL for a configured one.
  manifest TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
${RUN_TABLE_SCHEMA}
${RUN_INDEXES}
-- The old engine's state (its outer repository). No current release reads or
-- writes it; a database an earlier release used keeps that release's row.
CREATE TABLE outer_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  user_id TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE conversions (
  source TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('workbench', 'outer')),
  workbench_id TEXT,
  source_sha256 TEXT NOT NULL,
  source_bytes INTEGER NOT NULL,
  manifest_source TEXT,
  manifest_sha256 TEXT,
  runs INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  retained_as TEXT NOT NULL,
  manifest_retained_as TEXT,
  converted_at TEXT NOT NULL
) STRICT;
`;

type RunRow = {
  operation_id: string;
  session_id: string | null;
  state: string;
  payload_hash: string;
  mutating: number;
  artifact_environment: number | null;
  argv: string | null;
  cwd: string | null;
  started_at: string | null;
  updated_at: string | null;
  completed_at: string | null;
};
const RUN_COLUMNS = "operation_id, session_id, state, payload_hash, mutating, artifact_environment, argv, cwd, started_at, updated_at, completed_at";
/** A settled run's record in the order the ends of runs were recorded
 * (`endedRunsAfter`, `endedRunsBefore`): its record's sequence number and its
 * workbench. */
export type EndedRunRecord = { seq: number; workbenchId: string; operationId: string; run: WorkspaceRun };
/** Where a run stands in that order: its `updated_at`, which a settled record
 * keeps from when its end was recorded (null for a record from before times
 * were), and its sequence number. */
export type EndedRunPosition = { at: string | null; seq: number };

function invalid(message: string): never {
  throw new WorkspaceError("invalid_state", message);
}
function decode<T>(schema: z.ZodType<T>, json: string, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    invalid(`Invalid durable ${what}; maintenance required`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) invalid(`Invalid durable ${what}; maintenance required`);
  return parsed.data;
}
/** Canonical, validated JSON: a write can never store a state a later load
 * would refuse. An in-memory key holding `undefined` is an absent key. */
function encode<T>(schema: z.ZodType<T>, value: T, what: string): string {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WorkspaceError("invalid_state", `Refusing to persist an invalid ${what}`);
  return canonicalJson(JSON.parse(JSON.stringify(parsed.data)));
}
/** Same key order as the records `start` has always written. */
function runFromRow(row: RunRow): WorkspaceRun {
  return {
    ...(row.artifact_environment === null ? {} : { artifactEnvironment: row.artifact_environment === 1 }),
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    payloadHash: row.payload_hash,
    mutating: row.mutating === 1,
    state: row.state,
    ...(row.argv === null ? {} : { argv: JSON.parse(row.argv) as string[] }),
    ...(row.cwd === null ? {} : { cwd: row.cwd }),
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.updated_at === null ? {} : { updatedAt: row.updated_at }),
    ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
  };
}

/** SQLite copies the main file's mode to its journal, WAL and shared-memory
 * files (and, run as root, their owner): create it private before the first
 * open, then refuse anything else. */
function privateDatabaseFiles(file: string, create: boolean, owner = process.getuid?.()) {
  if (create) {
    try {
      closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  for (const candidate of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) {
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    // Modes and owners say nothing on Windows: its access lists do.
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform === "win32" ? privateAccessProblem(candidate, stat, "file") : stat.uid !== owner || stat.mode & 0o077))
      throw new WorkspaceError("unsafe_file", "Workspace state database files must be private single-link regular files");
  }
}

/** Writes admitted inside one `WorkspaceStateStore.transaction`. */
export class WorkspaceStateTransaction {
  logicalBytes = 0;
  constructor(private readonly db: Database) {}
  insertWorkbench(id: string, manifest: unknown, state: WorkspaceState) {
    const now = new Date().toISOString();
    this.db
      .query("INSERT INTO workbenches (id, manifest, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, manifest === null ? null : canonicalJson(manifest), encode(WorkspaceStateRecord, state, "workspace state"), now, now);
    this.logicalBytes += Buffer.byteLength(JSON.stringify({ id, manifest, state }));
  }
  saveWorkbench(id: string, state: WorkspaceState) {
    const { changes } = this.db
      .query("UPDATE workbenches SET state = ?, updated_at = ? WHERE id = ?")
      .run(encode(WorkspaceStateRecord, state, "workspace state"), new Date().toISOString(), id);
    if (changes !== 1) invalid("Workbench is not registered in the workspace state database");
    this.logicalBytes += Buffer.byteLength(JSON.stringify(state));
  }
  /** A dynamic workbench's manifest after its checkout moved to the slug layout. */
  updateWorkbenchManifest(id: string, manifest: unknown) {
    const { changes } = this.db
      .query("UPDATE workbenches SET manifest = ?, updated_at = ? WHERE id = ? AND manifest IS NOT NULL")
      .run(canonicalJson(manifest), new Date().toISOString(), id);
    if (changes !== 1) invalid("Workbench is not a registered dynamic workbench");
    this.logicalBytes += Buffer.byteLength(JSON.stringify(manifest));
  }
  /** One run record, admitted under its operation ID exactly once. */
  insertRun(workbenchId: string, operationId: string, input: WorkspaceRun) {
    RuntimeId.parse(operationId);
    const parsed = WorkspaceRunRecord.safeParse(input);
    if (!parsed.success) throw new WorkspaceError("invalid_state", "Refusing to persist an invalid run record");
    const run = parsed.data;
    this.db
      .query(`INSERT INTO runs (workbench_id, ${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        workbenchId,
        operationId,
        run.sessionId ?? null,
        run.state,
        run.payloadHash,
        run.mutating ? 1 : 0,
        run.artifactEnvironment === undefined ? null : run.artifactEnvironment ? 1 : 0,
        run.argv === undefined ? null : JSON.stringify(run.argv),
        run.cwd ?? null,
        run.startedAt ?? null,
        run.updatedAt ?? null,
        run.completedAt ?? null,
      );
    this.logicalBytes += Buffer.byteLength(JSON.stringify({ workbenchId, operationId, ...run }));
  }
  /** Records an observed state. A settled outcome is final: a stale or
   * reordered observation can never rewrite it or its timestamps:
   * `completed_at`, when the run ended, and `updated_at`, when that was
   * recorded, which is later for a run that ended while its worker was away.
   * Returns whether the record changed. */
  setRunState(workbenchId: string, operationId: string, state: string, stamp?: { updatedAt: string; completedAt?: string }) {
    if (!(RUN_STATES as readonly string[]).includes(state)) invalid(`Unknown run state ${state}`);
    const guard = `workbench_id = ? AND operation_id = ? AND state <> ? AND state NOT IN (${SETTLED_SQL})`;
    const { changes } = stamp
      ? this.db
          .query(`UPDATE runs SET state = ?, updated_at = ?, completed_at = COALESCE(completed_at, ?) WHERE ${guard}`)
          .run(state, stamp.updatedAt, stamp.completedAt ?? null, workbenchId, operationId, state)
      : this.db.query(`UPDATE runs SET state = ? WHERE ${guard}`).run(state, workbenchId, operationId, state);
    if (changes) this.logicalBytes += Buffer.byteLength(JSON.stringify({ state, ...(stamp ?? {}) }));
    return changes === 1;
  }
  /** The first final receipt wins, just like the executor's immutable outcome. */
  retainReceipt(workbenchId: string, receipt: RunReceipt) {
    if (!["completed", "cancelled"].includes(receipt.state)) return;
    const json = encode(RetainedProcessReceipt, receipt as z.infer<typeof RetainedProcessReceipt>, "terminal process receipt");
    const { changes } = this.db.query(`INSERT OR IGNORE INTO process_receipts (workbench_id, operation_id, receipt)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE workbench_id = ? AND operation_id = ? AND state = ?)`)
      .run(workbenchId, receipt.operationId, json, workbenchId, receipt.operationId, receipt.state);
    if (changes) this.logicalBytes += Buffer.byteLength(json);
  }
  deleteRun(workbenchId: string, operationId: string) {
    this.db.query("DELETE FROM runs WHERE workbench_id = ? AND operation_id = ?").run(workbenchId, operationId);
  }
  /** Deletes a settled run's record with the receipt retained beside it,
   * once its output is with the server and the keeper forgot it
   * (`personal/command-output.ts`). A live or unresolved record stays.
   * Answers whether it deleted one. */
  forgetRun(workbenchId: string, operationId: string) {
    const { changes } = this.db
      .query("DELETE FROM runs WHERE workbench_id = ? AND operation_id = ? AND state IN ('completed', 'cancelled')")
      .run(workbenchId, operationId);
    // The retained receipt goes with it (its foreign key cascades).
    if (changes) this.db.query("DELETE FROM process_receipts WHERE workbench_id = ? AND operation_id = ?").run(workbenchId, operationId);
    return changes === 1;
  }
  recordConversion(evidence: ConversionEvidence) {
    this.db
      .query(
        `INSERT INTO conversions (source, kind, workbench_id, source_sha256, source_bytes, manifest_source, manifest_sha256, runs,
          content_sha256, retained_as, manifest_retained_as, converted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evidence.source,
        evidence.kind,
        evidence.workbenchId,
        evidence.sourceSha256,
        evidence.sourceBytes,
        evidence.manifestSource,
        evidence.manifestSha256,
        evidence.runs,
        evidence.contentSha256,
        evidence.retainedAs,
        evidence.manifestRetainedAs,
        evidence.convertedAt,
      );
    this.logicalBytes += Buffer.byteLength(JSON.stringify(evidence));
  }
}

/** One writer connection in WAL mode with FULL synchronous commits: a
 * transaction survives process and power loss, and an interrupted one leaves no
 * trace. Whoever writes says who waits for the disk: the worker's one thread
 * (`transaction`), the caller alone (`commit`), or nobody (`unwaited`), whose
 * write a power failure can take for about a second (`StoreLog`). Run records
 * are individual rows, so a state transition touches only its own record and a
 * query reads only what it selects. Reads are synchronous and see every
 * committed write. */
export class WorkspaceStateStore {
  private lockId: string | null = null;
  private closed = false;
  private readonly writes = { transactions: 0, changedRows: 0, logicalBytes: 0 };
  /** Bounded counters, reset at worker startup; rows distinguish no-op reads from writes. */
  diagnostics() { return { ...this.writes }; }
  private readonly writer: WorkspaceStateTransaction;
  private readonly begin: { immediate: (fn: () => unknown) => unknown };
  private readonly log: StoreLog;
  private constructor(
    readonly file: string,
    private readonly handle: Database,
    readonly readOnly: boolean,
    log: (line: string) => void = () => {},
  ) {
    this.writer = new WorkspaceStateTransaction(handle);
    this.begin = handle.transaction((fn: () => unknown) => fn());
    this.log = new StoreLog(handle, file, refusedByDisk(WORKSPACE_STATE_DATABASE, log));
  }
  /** Opens the database, creating it private and empty when absent. `log`: the
   * worker's, for a disk that refuses what was written. */
  static open(file: string, installationId: string, log?: (line: string) => void) {
    privateDatabaseFiles(file, true);
    const db = new Database(file);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
      const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version > SCHEMA_VERSION)
        throw new WorkspaceError("invalid_state", `Workspace state database schema ${version} belongs to a newer release; run that release`);
      if (version === 0)
        db.transaction(() => {
          db.exec(SCHEMA);
          db.query("INSERT INTO store (id, installation_id, created_at) VALUES (1, ?, ?)").run(installationId, new Date().toISOString());
          db.exec(RECEIPT_SCHEMA);
          db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        }).immediate();
      const store = db.query("SELECT installation_id FROM store WHERE id = 1").get() as { installation_id: string } | null;
      if (store?.installation_id !== installationId)
        throw new WorkspaceError("wrong_binding", "Workspace state database belongs to another installation");
      if (version === 1 || version === 2) {
        // SQLite cannot widen a CHECK constraint in place. Rebuild the parent
        // without cascading away its retained receipts, and preserve the
        // sequence high-water mark even if the newest runs were deleted.
        db.exec("PRAGMA foreign_keys = OFF");
        try {
          db.transaction(() => {
            if (version === 1) db.exec(RECEIPT_SCHEMA);
            const sequence = (db.query("SELECT seq FROM sqlite_sequence WHERE name = 'runs'").get() as { seq: number } | null)?.seq ?? 0;
            db.exec(RUN_TABLE_SCHEMA.replace("CREATE TABLE runs (", "CREATE TABLE runs_next ("));
            db.exec("INSERT INTO runs_next SELECT * FROM runs; DROP TABLE runs; ALTER TABLE runs_next RENAME TO runs;");
            db.query("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'runs'").run(sequence);
            db.query("INSERT INTO sqlite_sequence(name, seq) SELECT 'runs', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'runs')").run(sequence);
            db.exec(RUN_INDEXES);
            if (db.query("PRAGMA foreign_key_check").all().length)
              invalid("Workspace state database references changed during schema upgrade");
            db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
          }).immediate();
        } finally {
          db.exec("PRAGMA foreign_keys = ON");
        }
      }
      // The state report's runs (`currentProcessRuns`): the live ones, and
      // those whose end was recorded last. `runs_current_history` ordered
      // them by admission and `runs_current_ended` by when they ended, which
      // an older release recreates if it runs here again.
      db.exec(`CREATE INDEX IF NOT EXISTS runs_current_active ON runs(seq DESC) WHERE state NOT IN (${SETTLED_SQL});
        CREATE INDEX IF NOT EXISTS runs_ends_recorded ON runs(updated_at DESC, seq DESC) WHERE state IN ('completed','cancelled');
        DROP INDEX IF EXISTS runs_current_history;
        DROP INDEX IF EXISTS runs_current_ended;`);
      return new WorkspaceStateStore(file, db, false, log);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  /** Inspection only, alongside a running authority (WAL readers never block
   * it). A privileged reader names the owner the files must belong to. */
  static openReadOnly(file: string, expected: { ownerUid?: number; installationId?: string } = {}) {
    privateDatabaseFiles(file, false, expected.ownerUid ?? process.getuid?.());
    const db = new Database(file, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      // A reader inspects the database of a live authority that may run an
      // older release (a foundation upgrade's preflight reads the one it is
      // about to replace). Every schema since 2 has the tables a reader uses;
      // 3 only widened a check constraint. A newer schema is refused.
      if (version < 2 || version > SCHEMA_VERSION) invalid(`Unsupported workspace state database schema ${version}`);
      if (expected.installationId !== undefined) {
        const store = db.query("SELECT installation_id FROM store WHERE id = 1").get() as { installation_id: string } | null;
        if (store?.installation_id !== expected.installationId)
          throw new WorkspaceError("wrong_binding", "Workspace state database belongs to another installation");
      }
      return new WorkspaceStateStore(file, db, true);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  private get db() {
    if (this.closed) throw new WorkspaceError("authority_closed", "Workspace state database is closed", true);
    return this.handle;
  }
  /** Takes write ownership for `lockId`. From then on every transaction of a
   * previous owner fails with `authority_lost` before it writes anything. */
  claim(lockId: string) {
    if (this.readOnly) throw new WorkspaceError("read_only", "Workspace state database is open for inspection only");
    const db = this.db;
    db.transaction(() => {
      db.query("UPDATE store SET lock_id = ?, claimed_at = ? WHERE id = 1").run(lockId, new Date().toISOString());
    }).immediate();
    this.lockId = lockId;
  }
  /** Runs `fn` in one immediate transaction, fenced by the claimed owner. It
   * commits entirely or, if anything throws, not at all. `fn` is synchronous:
   * no other work can interleave with it. */
  transaction<T>(fn: (tx: WorkspaceStateTransaction) => T): T {
    if (this.readOnly) throw new WorkspaceError("read_only", "Workspace state database is open for inspection only");
    const db = this.db, lockId = this.lockId;
    const before = (db.query("SELECT total_changes() AS count").get() as { count: number }).count;
    const bytesBefore = this.writer.logicalBytes;
    const result = this.begin.immediate(() => {
      const owner = db.query("SELECT lock_id FROM store WHERE id = 1").get() as { lock_id: string | null } | null;
      if (!lockId || owner?.lock_id !== lockId) throw new WorkspaceError("authority_lost", "Workspace authority lock changed");
      const result = fn(this.writer);
      if (result instanceof Promise) throw new Error("Workspace state transactions must be synchronous");
      return result;
    }) as T;
    this.writes.transactions++;
    this.writes.logicalBytes += this.writer.logicalBytes - bytesBefore;
    this.writes.changedRows += (db.query("SELECT total_changes() AS count").get() as { count: number }).count - before;
    return result;
  }
  /** As `transaction`, and on the disk once the answer is there: only the
   * caller waits for that. The write itself is made at the call, and seen by
   * every reader from then on. For what has to outlast a power failure before
   * something happens that names it. */
  async commit<T>(fn: (tx: WorkspaceStateTransaction) => T): Promise<T> {
    const result = this.unwaited(fn);
    await this.durable();
    return result;
  }
  /** Resolves once the disk has everything that was committed so far. */
  durable(): Promise<void> {
    return this.log.durable();
  }
  /** As `transaction`, and nobody waits for the disk, which has it about a
   * second later. For what the keeper knows as well: how a run goes on. */
  unwaited<T>(fn: (tx: WorkspaceStateTransaction) => T): T {
    return this.log.unwaited(() => this.transaction(fn));
  }
  workbench(id: string): { manifest: unknown; state: WorkspaceState } | null {
    const row = this.db.query("SELECT manifest, state FROM workbenches WHERE id = ?").get(id) as { manifest: string | null; state: string } | null;
    if (!row) return null;
    return {
      manifest: row.manifest === null ? null : (JSON.parse(row.manifest) as unknown),
      state: decode(WorkspaceStateRecord, row.state, "workspace state"),
    };
  }
  /** Registered dynamic workbenches with their approved descriptors. */
  dynamicWorkbenches(): Array<{ id: string; manifest: unknown }> {
    return (this.db.query("SELECT id, manifest FROM workbenches WHERE manifest IS NOT NULL ORDER BY id").all() as { id: string; manifest: string }[]).map(
      (row) => ({ id: row.id, manifest: JSON.parse(row.manifest) as unknown }),
    );
  }
  workbenchIds(): string[] {
    return (this.db.query("SELECT id FROM workbenches ORDER BY id").all() as { id: string }[]).map((row) => row.id);
  }
  run(workbenchId: string, operationId: string): WorkspaceRun | null {
    const row = this.db.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE workbench_id = ? AND operation_id = ?`).get(workbenchId, operationId) as RunRow | null;
    return row ? runFromRow(row) : null;
  }
  /** Every record of the workbench in admission order. Only conversion
   * verification and inspection need the complete history. */
  runs(workbenchId: string): Record<string, WorkspaceRun> {
    const rows = this.db.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE workbench_id = ? ORDER BY seq`).all(workbenchId) as RunRow[];
    return Object.fromEntries(rows.map((row) => [row.operation_id, runFromRow(row)]));
  }
  /** One session's records, in admission order. `unattributed` includes the
   * records that predate per-run sessions, which belong to the workbench's own session. */
  sessionRuns(workbenchId: string, sessionId: string, unattributed: boolean): Array<[string, WorkspaceRun]> {
    const rows = (
      unattributed
        ? this.db
            .query(
              `SELECT seq, ${RUN_COLUMNS} FROM runs WHERE workbench_id = ?1 AND session_id = ?2
               UNION ALL SELECT seq, ${RUN_COLUMNS} FROM runs WHERE workbench_id = ?1 AND session_id IS NULL ORDER BY seq`,
            )
            .all(workbenchId, sessionId)
        : this.db.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE workbench_id = ? AND session_id = ? ORDER BY seq`).all(workbenchId, sessionId)
    ) as RunRow[];
    return rows.map((row) => [row.operation_id, runFromRow(row)]);
  }
  /** Every active/unresolved record plus a bounded page of terminal history.
   * A cursor is the last terminal operation ID from the previous page. */
  processRuns(workbenchId: string, sessionId: string, unattributed: boolean, options: { historyLimit: number; before?: string; operationId?: string }): Array<[string, WorkspaceRun]> {
    const owner = "workbench_id = ?1 AND (session_id = ?2 OR (?3 = 1 AND session_id IS NULL))";
    if (options.operationId) {
      const rows = this.db.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE ${owner} AND operation_id = ?4 AND state NOT IN ('rejected_capacity', 'rejected_reconciliation')`)
        .all(workbenchId, sessionId, unattributed ? 1 : 0, options.operationId) as RunRow[];
      return rows.map(row => [row.operation_id, runFromRow(row)]);
    }
    const active = this.db.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE ${owner} AND state NOT IN (${SETTLED_SQL}) ORDER BY seq DESC`)
      .all(workbenchId, sessionId, unattributed ? 1 : 0) as RunRow[];
    const history = this.db.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE ${owner} AND state IN ('completed', 'cancelled')
      AND (?4 IS NULL OR seq < (SELECT seq FROM runs WHERE workbench_id = ?1 AND operation_id = ?4)) ORDER BY seq DESC LIMIT ?5`)
      .all(workbenchId, sessionId, unattributed ? 1 : 0, options.before ?? null, options.historyLimit) as RunRow[];
    return [...active, ...history].map(row => [row.operation_id, runFromRow(row)]);
  }
  /** Account-wide current inventory, independent of the number of historical
   * sessions: the active rows, and the 200 runs whose end was recorded last. A
   * long command that just ended is among them however many shorter ones were
   * started after it: the 200 most recently admitted ones left out the
   * commands a worker's stop cancelled on a busy worker, so no state report
   * ever showed how they ended. So is one that ended long ago, while its
   * worker was away, once the worker learns of it. A record from before
   * `updated_at` comes after every one that has it. */
  currentProcessRuns(): Array<{ workbenchId: string; operationId: string; run: WorkspaceRun }> {
    const active = this.db.query(`SELECT workbench_id, ${RUN_COLUMNS} FROM runs WHERE state NOT IN (${SETTLED_SQL}) ORDER BY seq DESC LIMIT 10001`).all() as (RunRow & {workbench_id:string})[];
    if (active.length > 10000) throw new WorkspaceError("inventory_too_large", "Current process inventory exceeds snapshot capacity");
    // Where somebody set this computer's clock back, the ends recorded before lie later than now: they come beside the last ones up to now, which they would else push out.
    const now = new Date().toISOString();
    const ended = (when: string) => this.db.query(`SELECT workbench_id, ${RUN_COLUMNS} FROM runs WHERE state IN ('completed','cancelled') AND ${when} ORDER BY updated_at DESC, seq DESC LIMIT 200`).all(now) as (RunRow & {workbench_id:string})[];
    return [...active,...ended("(updated_at IS NULL OR updated_at <= ?1)"),...ended("updated_at > ?1")].map(row => ({workbenchId:row.workbench_id,operationId:row.operation_id,run:runFromRow(row)}));
  }
  retainedReceipt(workbenchId: string, operationId: string): RunReceipt | null {
    const row = this.db.query("SELECT receipt FROM process_receipts WHERE workbench_id = ? AND operation_id = ?").get(workbenchId, operationId) as { receipt: string } | null;
    if (!row) return null;
    const receipt = decode(RetainedProcessReceipt, row.receipt, "terminal process receipt");
    if (receipt.operationId !== operationId) invalid("Terminal process receipt identity differs from its run");
    return receipt;
  }
  /**
   * Settled runs (completed or cancelled), every workbench's, in the order
   * their ends were recorded (`updated_at`, then `seq`): those after `after`,
   * up to `through` (included) when it is given. The upload of command output
   * reads the runs that end from a cursor (`personal/command-output.ts`),
   * which one that ended long before it was recorded comes after too. The
   * `runs_ends_recorded` index serves it.
   */
  endedRunsAfter(after: { at: string; seq: number }, limit: number, through?: { at: string; seq: number }): EndedRunRecord[] {
    const rows = (
      through
        ? this.db
            .query(`SELECT seq, workbench_id, ${RUN_COLUMNS} FROM runs WHERE state IN ('completed','cancelled') AND (updated_at, seq) > (?1, ?2) AND (updated_at, seq) <= (?3, ?4) ORDER BY updated_at, seq LIMIT ?5`)
            .all(after.at, after.seq, through.at, through.seq, limit)
        : this.db
            .query(`SELECT seq, workbench_id, ${RUN_COLUMNS} FROM runs WHERE state IN ('completed','cancelled') AND (updated_at, seq) > (?1, ?2) ORDER BY updated_at, seq LIMIT ?3`)
            .all(after.at, after.seq, limit)
    ) as Array<RunRow & { seq: number; workbench_id: string }>;
    return rows.map((row) => ({ seq: row.seq, workbenchId: row.workbench_id, operationId: row.operation_id, run: runFromRow(row) }));
  }
  /** Settled runs whose end was recorded before `before`, the latest first.
   * Records without that time (from before it was kept) come after every
   * other, by `seq`: `before.at` null walks those. */
  endedRunsBefore(before: EndedRunPosition, limit: number): EndedRunRecord[] {
    const rows = (
      before.at !== null
        ? this.db
            .query(`SELECT seq, workbench_id, ${RUN_COLUMNS} FROM runs WHERE state IN ('completed','cancelled') AND (updated_at, seq) < (?1, ?2) ORDER BY updated_at DESC, seq DESC LIMIT ?3`)
            .all(before.at, before.seq, limit)
        : []
    ) as Array<RunRow & { seq: number; workbench_id: string }>;
    if (rows.length < limit)
      rows.push(
        ...(this.db
          .query(`SELECT seq, workbench_id, ${RUN_COLUMNS} FROM runs WHERE state IN ('completed','cancelled') AND updated_at IS NULL AND seq < ?1 ORDER BY seq DESC LIMIT ?2`)
          .all(before.at === null ? before.seq : Number.MAX_SAFE_INTEGER, limit - rows.length) as Array<RunRow & { seq: number; workbench_id: string }>),
      );
    return rows.map((row) => ({ seq: row.seq, workbenchId: row.workbench_id, operationId: row.operation_id, run: runFromRow(row) }));
  }
  /** Returns the database's free pages to the file system once enough of it
   * is free (`compactSqliteStore`): after the upload of command output
   * deleted many run records. Synchronous, so between transactions. */
  compact(limits: SqliteCompactionLimits): SqliteCompaction {
    if (this.readOnly) throw new WorkspaceError("read_only", "Workspace state database is open for inspection only");
    return compactSqliteStore(this.db, this.file, limits);
  }
  /** One run's record with its sequence number, as `endedRunsAfter` gives
   * it, settled or not. */
  endedRun(workbenchId: string, operationId: string): EndedRunRecord | null {
    const row = this.db
      .query(`SELECT seq, workbench_id, ${RUN_COLUMNS} FROM runs WHERE workbench_id = ? AND operation_id = ?`)
      .get(workbenchId, operationId) as (RunRow & { seq: number; workbench_id: string }) | null;
    return row ? { seq: row.seq, workbenchId: row.workbench_id, operationId: row.operation_id, run: runFromRow(row) } : null;
  }
  /** Records whose outcome is not settled: live and unresolved runs. */
  unsettledRuns(workbenchId: string): Array<[string, WorkspaceRun]> {
    const rows = this.db
      .query(`SELECT ${RUN_COLUMNS} FROM runs WHERE workbench_id = ? AND state NOT IN (${SETTLED_SQL}) ORDER BY seq`)
      .all(workbenchId) as RunRow[];
    return rows.map((row) => [row.operation_id, runFromRow(row)]);
  }
  /** When the last run of each workbench started (epoch milliseconds), or now
   * while one isn't settled. */
  lastStarts(): Map<string, number> {
    const starts = new Map<string, number>();
    const rows = this.db.query("SELECT workbench_id, started_at FROM runs WHERE seq IN (SELECT MAX(seq) FROM runs GROUP BY workbench_id)").all() as Array<{ workbench_id: string; started_at: string | null }>;
    for (const row of rows) starts.set(row.workbench_id, Date.parse(row.started_at ?? "") || 0);
    for (const row of this.db.query(`SELECT DISTINCT workbench_id FROM runs WHERE state NOT IN (${SETTLED_SQL})`).all() as Array<{ workbench_id: string }>) starts.set(row.workbench_id, Date.now());
    return starts;
  }
  hasUnsettledRun(workbenchId: string) {
    return this.db.query(`SELECT 1 FROM runs WHERE workbench_id = ? AND state NOT IN (${SETTLED_SQL}) LIMIT 1`).get(workbenchId) !== null;
  }
  hasRun(workbenchId: string) {
    return this.db.query("SELECT 1 FROM runs WHERE workbench_id = ? LIMIT 1").get(workbenchId) !== null;
  }
  runCount(workbenchId: string) {
    return (this.db.query("SELECT COUNT(*) AS count FROM runs WHERE workbench_id = ?").get(workbenchId) as { count: number }).count;
  }
  conversion(source: string): ConversionEvidence | null {
    const row = this.db.query("SELECT * FROM conversions WHERE source = ?").get(source) as Record<string, string | number | null> | null;
    if (!row) return null;
    return {
      source: row.source as string,
      kind: row.kind as ConversionEvidence["kind"],
      workbenchId: row.workbench_id as string | null,
      sourceSha256: row.source_sha256 as string,
      sourceBytes: row.source_bytes as number,
      manifestSource: row.manifest_source as string | null,
      manifestSha256: row.manifest_sha256 as string | null,
      runs: row.runs as number,
      contentSha256: row.content_sha256 as string,
      retainedAs: row.retained_as as string,
      manifestRetainedAs: row.manifest_retained_as as string | null,
      convertedAt: row.converted_at as string,
    };
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.log.close();
    this.handle.close();
  }
}
