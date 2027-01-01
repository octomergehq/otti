import { Database } from "bun:sqlite";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PublicationEvidence } from "@ricsam/r5d-api/runtime-protocol";
import { pacedLog, timedSync } from "../../store-log";
import { WorkspaceError } from "../contracts";
import { syncPath } from "./durable";
import { vanished } from "./looks";
import { EMPTY_TREE_ID, OBJECT_ID, type FileMode, type TreeMode } from "./format";

/** `state.sqlite` beside the local object store (`<authority root>/workspace-sync/`). */
export const SYNC_STATE_DATABASE = "state.sqlite";
const SCHEMA_VERSION = 1;
const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE stat (
  path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime TEXT NOT NULL, ctime TEXT NOT NULL, ino TEXT NOT NULL,
  mode TEXT NOT NULL, id TEXT NOT NULL, verified INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE conflicts (path TEXT PRIMARY KEY, kind TEXT NOT NULL, base TEXT, ours TEXT, theirs TEXT, result TEXT, sequence INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE stop (
  id INTEGER PRIMARY KEY CHECK (id = 1), kind TEXT NOT NULL, code TEXT NOT NULL, message TEXT NOT NULL, evidence TEXT,
  paths TEXT NOT NULL, scopes TEXT NOT NULL, attempt_id TEXT NOT NULL, incident_id TEXT, since TEXT NOT NULL
);
CREATE TABLE checkouts (directory TEXT PRIMARY KEY, branch_id TEXT NOT NULL, project_id TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE pending (id INTEGER PRIMARY KEY CHECK (id = 1), expected INTEGER NOT NULL, root TEXT NOT NULL, created_at TEXT NOT NULL);
`;

/** What the stat cache records of a file or link on disk: its stat data and
 * blob. `verified` is false for an entry recorded within 2 s of the file's
 * mtime (sooner for the files of a folder made whole, `folders.ts`): a write
 * in the same timestamp tick could leave the same stat data, so the file is
 * hashed again the next time it is looked at. */
export type StatRow = { path: string; size: number; mtime: string; ctime: string; ino: string; mode: FileMode; id: string; verified: boolean };
/** Whether a file's stat data is what `row` says. */
export const asRecorded = (stat: BigIntStats, row: StatRow) => Number(stat.size) === row.size && String(stat.mtimeNs) === row.mtime && String(stat.ctimeNs) === row.ctime && String(stat.ino) === row.ino;
export type ConflictKind = string;
export type ConflictEntry = { mode: TreeMode; id: string } | null;
/** One conflicted path of a merge, kept until the stop it caused ends: the
 * remediation copies its base and theirs versions into its artifacts. */
export type ConflictRow = { path: string; kind: ConflictKind; base: ConflictEntry; ours: ConflictEntry; theirs: ConflictEntry; result: ConflictEntry; sequence: number };
/** The kinds of stop. */
export type StopKind = "sync_conflict" | "large_diff" | "unsafe_content";
/** The open problem that stops this worker's synchronization. `scopes` are
 * the scopes (checkout roots, `""` for the workspace root) that hold it: a
 * problem whose checkout the snapshot no longer lists is dropped. */
export type StopRow = { kind: StopKind; code: string; message: string; evidence: PublicationEvidence | null; paths: string[]; scopes: string[]; attemptId: string; incidentId: string | null; since: string };
export type CheckoutRow = { directory: string; branchId: string; projectId: string };
export type PendingRow = { expected: number; root: string; createdAt: string };
/** The base: the snapshot last integrated. `root` is the merge base tree;
 * `snapshotRoot` is the root storage stores for `sequence` (null for none,
 * as for an imported or empty base), the `have` of `workspace.missing`. */
export type BaseRow = { sequence: number; root: string; snapshotRoot: string | null };
/** The ctime of an entry whose file is still to be written, in a first copy or
 * again after a power failure: later than any, so whatever a power failure
 * leaves there is the worker's own, never somebody's change. */
export const STILL_TO_WRITE = String(2n ** 63n - 1n);
/** Folders whose files the disk may not hold for good yet (`""`: everything),
 * and the boot of the system they were written in (`hostBootId`): after
 * another boot, any of them can be missing, empty or half written. `stamp`:
 * what the file beside the state held that was written after they were moved
 * into place (`WorkspaceSync.lookAfterStart`). */
export type UnflushedRow = { boot: string | null; stamp: string; folders: string[] };
/** What an apply is about to do, noted right before it changes the first file
 * and gone with the save that records what it did. One that is there at the next
 * cycle was cut short (`WorkspaceSync.resumeApply`). `from`: the disk tree it
 * sets out from; `to`: what it leaves, with `from`'s entries where it leaves
 * paths alone; `theirs`: the snapshot it brings, without the masked
 * directories. `base`: the sequence of the base then, and `boot` the boot of
 * the system (`hostBootId`). `whole`: the folders the disk did not hold.
 * `apart`: where this worker took no part, which the trees lack.
 * `rulesWait`: ignore rules took files out of the snapshot that the base still
 * holds. The rest is what the reconciliation had done to the checkouts. */
export type ApplyingRow = z.infer<typeof Applying>;

const Entry = z.object({ mode: z.enum(["100644", "100755", "120000", "40000"]), id: z.string().regex(OBJECT_ID) }).strict().nullable();
const Unflushed = z.object({ boot: z.string().nullable(), stamp: z.string(), folders: z.array(z.string()) });
const Id = z.string().regex(OBJECT_ID);
const Move = z.object({ from: z.string(), to: z.string(), branchId: z.string(), projectId: z.string() });
const Applying = z.object({
  boot: z.string().nullable(), base: z.number(), sequence: z.number(), from: Id, to: Id, theirs: Id, conflicts: z.array(z.string()), whole: z.array(z.string()), apart: z.array(z.string()), rulesWait: z.boolean(),
  removed: z.array(z.string()),
  moved: z.array(Move),
  delivered: z.array(z.object({ directory: z.string(), branchId: z.string(), projectId: z.string() })),
});
const json = <T>(schema: z.ZodType<T>, value: string | null): T => schema.parse(value === null ? null : JSON.parse(value));

/** The engine's durable state. One connection, WAL; every write is an
 * immediate transaction, and SQLite waits for the disk with each
 * (`synchronous = FULL`), except in `putManyStats` and `commit`. */
export class SyncState {
  /** The write-ahead log, where the file system lets SQLite keep one. */
  private readonly log: string | null;
  private readonly pace: ReturnType<typeof pacedLog>;
  private readonly place: BigIntStats;
  private constructor(private readonly db: Database, private readonly file: string) {
    this.log = (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode === "wal" ? `${file}-wal` : null;
    this.pace = pacedLog(db);
    this.place = fs.statSync(file, { bigint: true });
  }
  /** Whether the open database still is the file at its path. Somebody can delete
   * it, or move it with the folder it is in, and it stays open. (A network's file
   * system can give a file another number, but not another time of birth.) */
  isInPlace(): Promise<boolean> {
    return fs.promises.stat(this.file, { bigint: true }).then((now) => now.ino === this.place.ino || now.birthtimeNs === this.place.birthtimeNs, (error: unknown) => !vanished(error));
  }
  static open(file: string, binding: { userId: string; installationId: string }) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const exists = fs.existsSync(file);
    if (!exists) fs.closeSync(fs.openSync(file, "wx", 0o600));
    const db = new Database(file);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version > SCHEMA_VERSION) throw new WorkspaceError("invalid_state", `Workspace sync state schema ${version} belongs to a newer release; run that release`);
      if (version === 0)
        db.transaction(() => {
          db.exec(SCHEMA);
          const insert = db.query("INSERT INTO meta (key, value) VALUES (?, ?)");
          insert.run("userId", binding.userId);
          insert.run("installationId", binding.installationId);
          db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        }).immediate();
      const state = new SyncState(db, file);
      if (state.meta("userId") !== binding.userId || state.meta("installationId") !== binding.installationId)
        throw new WorkspaceError("wrong_binding", "The workspace sync state belongs to another account or installation");
      return state;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close() {
    this.pace.release();
    this.db.close();
  }
  meta(key: string): string | null {
    return (this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value ?? null;
  }
  /** The base, or null before the first cycle (which starts a first copy from the empty tree). */
  base(): BaseRow | null {
    const sequence = this.meta("baseSequence"), root = this.meta("baseRoot");
    if (sequence === null || root === null) return null;
    return { sequence: Number(sequence), root, snapshotRoot: this.meta("snapshotRoot") || null };
  }
  /** Whether this worker has completed a cycle against the workspace store. */
  hydrated() {
    return this.meta("hydrated") === "true";
  }
  stat(file: string): StatRow | null {
    const row = this.db.query("SELECT * FROM stat WHERE path = ?").get(file) as RawStat | null;
    return row ? statRow(row) : null;
  }
  /** For `specialFile`: an index of the files recorded as executable or as links. */
  indexSpecialFiles() {
    this.db.exec("CREATE INDEX IF NOT EXISTS stat_special ON stat (ino) WHERE mode <> '100644'");
  }
  /** The file recorded as executable or as a link that has the identity `ino` on disk. */
  specialFile(ino: string): StatRow | null {
    const row = this.db.query("SELECT * FROM stat WHERE ino = ? AND mode <> '100644' LIMIT 1").get(ino) as RawStat | null;
    return row ? statRow(row) : null;
  }
  hasStat(file: string): boolean {
    return this.db.query("SELECT 1 FROM stat WHERE path = ?").get(file) !== null;
  }
  /** The entries beneath `directory` (`""`: all), some at a time, in path
   * order: for hundreds of thousands. A row changed or removed meanwhile is
   * met as it is then. */
  *statPages(directory: string, size = 1000): Generator<StatRow[]> {
    for (let after = directory ? `${directory}/` : ""; ; ) {
      const rows = directory
        ? (this.db.query("SELECT * FROM stat WHERE path > ? AND path < ? ORDER BY path LIMIT ?").all(after, `${directory}0`, size) as RawStat[])
        : (this.db.query("SELECT * FROM stat WHERE path > ? ORDER BY path LIMIT ?").all(after, size) as RawStat[]);
      if (rows.length) yield rows.map(statRow);
      if (rows.length < size) return;
      after = rows.at(-1)!.path;
    }
  }
  /** The files beneath `directories` recorded with one of these contents. It reads all that is recorded there, some at a
   * time, so that hundreds of thousands never hold the event loop up at once. */
  async statsHolding(ids: ReadonlySet<string>, directories: Iterable<string>, size = 2000): Promise<StatRow[]> {
    const wanted = JSON.stringify([...ids]), found: StatRow[] = [];
    for (const directory of directories)
      for (let after = `${directory}/`, last: string | undefined; ; after = last) {
        last = (this.db.query("SELECT path FROM stat WHERE path > ? AND path < ? ORDER BY path LIMIT 1 OFFSET ?").get(after, `${directory}0`, size - 1) as { path: string } | null)?.path;
        const rows = this.db.query(`SELECT * FROM stat WHERE path > ? AND path ${last === undefined ? "<" : "<="} ? AND id IN (SELECT value FROM json_each(?))`).all(after, last ?? `${directory}0`, wanted) as RawStat[];
        found.push(...rows.map(statRow));
        await new Promise((resolve) => setImmediate(resolve));
        if (last === undefined) break;
      }
    return found;
  }
  /** It reads the whole table, and the event loop waits: a workspace of a
   * million files has 300 MB of it, which a busy disk takes many seconds for. */
  statCount(): number {
    return (this.db.query("SELECT count(*) AS count FROM stat").get() as { count: number }).count;
  }
  conflicts(): ConflictRow[] {
    return (this.db.query("SELECT * FROM conflicts ORDER BY path").all() as RawConflict[]).map((row) => ({
      path: row.path, kind: row.kind, base: json(Entry, row.base), ours: json(Entry, row.ours), theirs: json(Entry, row.theirs), result: json(Entry, row.result), sequence: row.sequence,
    }));
  }
  stop(): StopRow | null {
    const row = this.db.query("SELECT * FROM stop WHERE id = 1").get() as RawStop | null;
    if (!row) return null;
    return {
      kind: row.kind as StopKind, code: row.code, message: row.message, evidence: row.evidence === null ? null : PublicationEvidence.parse(JSON.parse(row.evidence)),
      paths: z.array(z.string()).parse(JSON.parse(row.paths)), scopes: z.array(z.string()).parse(JSON.parse(row.scopes)),
      attemptId: row.attempt_id, incidentId: row.incident_id, since: row.since,
    };
  }
  checkouts(): CheckoutRow[] {
    return (this.db.query("SELECT directory, branch_id, project_id FROM checkouts ORDER BY directory").all() as Array<{ directory: string; branch_id: string; project_id: string }>)
      .map((row) => ({ directory: row.directory, branchId: row.branch_id, projectId: row.project_id }));
  }
  unflushed(): UnflushedRow | null {
    const value = this.meta("unflushed");
    return value === null ? null : Unflushed.parse(JSON.parse(value));
  }
  applying(): ApplyingRow | null {
    const value = this.meta("applying");
    return value === null ? null : Applying.parse(JSON.parse(value));
  }
  /** Checkouts held whose files are not all here yet: an apply that brought
   * them was cut short. */
  incomplete(): string[] {
    return z.array(z.string()).parse(JSON.parse(this.meta("incomplete") ?? "[]"));
  }
  /** Writes stat rows a part at a time, so that hundreds of thousands never
   * hold the event loop up at once. Durable with the next `commit`. */
  async putManyStats(parts: Iterable<readonly StatRow[]>): Promise<void> {
    for (const rows of parts)
      for (let at = 0; at < rows.length; at += 2000) {
        this.unwaited(() => this.transaction((tx) => {
          for (const row of rows.slice(at, at + 2000)) tx.putStat(row);
        }));
        await new Promise((resolve) => setImmediate(resolve));
      }
  }
  private unwaited<T>(fn: () => T): T {
    if (this.log === null) return fn();
    this.db.exec("PRAGMA synchronous = NORMAL");
    try {
      return fn();
    } finally {
      this.db.exec("PRAGMA synchronous = FULL");
    }
  }
  /** While the engine keeps the disk busy with files (`busy`), the
   * write-ahead log is not moved into the database: SQLite would wait for the
   * disk there, and the event loop with it. Otherwise it is at the pace of
   * the worker's other stores (`pacedLog`). */
  diskBusy(busy: boolean) {
    this.pace.hold(busy);
  }
  pending(): PendingRow | null {
    const row = this.db.query("SELECT expected, root, created_at FROM pending WHERE id = 1").get() as { expected: number; root: string; created_at: string } | null;
    return row ? { expected: row.expected, root: row.root, createdAt: row.created_at } : null;
  }
  /** As `transaction`, and durable once the answer is there: only the caller
   * waits for the disk, not the event loop. For seconds, on a slow disk that
   * still has a first copy to write. */
  async commit<T>(fn: (tx: SyncStateTransaction) => T): Promise<T> {
    const result = this.unwaited(() => this.transaction(fn));
    const { log } = this;
    if (log !== null) await timedSync(() => syncPath(log));
    return result;
  }
  /** One immediate transaction; `fn` is synchronous and commits entirely or not at all. */
  transaction<T>(fn: (tx: SyncStateTransaction) => T): T {
    return this.db.transaction(() => {
      const result = fn(new SyncStateTransaction(this.db));
      if (result instanceof Promise) throw new Error("Sync state transactions are synchronous");
      return result;
    }).immediate() as T;
  }
}

type RawStat = { path: string; size: number; mtime: string; ctime: string; ino: string; mode: string; id: string; verified: number };
type RawConflict = { path: string; kind: string; base: string | null; ours: string | null; theirs: string | null; result: string | null; sequence: number };
type RawStop = { kind: string; code: string; message: string; evidence: string | null; paths: string; scopes: string; attempt_id: string; incident_id: string | null; since: string };
const statRow = (row: RawStat): StatRow => ({ ...row, mode: row.mode as FileMode, verified: row.verified === 1 });

export class SyncStateTransaction {
  constructor(private readonly db: Database) {}
  setMeta(key: string, value: string | null) {
    if (value === null) this.db.query("DELETE FROM meta WHERE key = ?").run(key);
    else this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }
  setBase(base: BaseRow) {
    if (!Number.isSafeInteger(base.sequence) || base.sequence < 0 || !OBJECT_ID.test(base.root) || (base.snapshotRoot !== null && !OBJECT_ID.test(base.snapshotRoot)))
      throw new WorkspaceError("invalid_state", "Invalid workspace base");
    this.setMeta("baseSequence", String(base.sequence));
    this.setMeta("baseRoot", base.root);
    this.setMeta("snapshotRoot", base.snapshotRoot ?? "");
  }
  dropBase() {
    for (const key of ["baseSequence", "baseRoot", "snapshotRoot"]) this.setMeta(key, null);
  }
  putStat(row: StatRow) {
    this.db.query(`INSERT INTO stat (path, size, mtime, ctime, ino, mode, id, verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, ctime = excluded.ctime, ino = excluded.ino, mode = excluded.mode, id = excluded.id, verified = excluded.verified`)
      .run(row.path, row.size, row.mtime, row.ctime, row.ino, row.mode, row.id, row.verified ? 1 : 0);
  }
  deleteStat(file: string) {
    this.db.query("DELETE FROM stat WHERE path = ?").run(file);
  }
  /** Entries at or beneath `directory`; `""` clears the cache. */
  deleteStatsUnder(directory: string) {
    if (!directory) this.db.query("DELETE FROM stat").run();
    else this.db.query("DELETE FROM stat WHERE path = ? OR (path >= ? AND path < ?)").run(directory, `${directory}/`, `${directory}0`);
  }
  /** A directory moved: its entries move with it. */
  renameStats(from: string, to: string) {
    this.deleteStatsUnder(to);
    this.db.query("UPDATE stat SET path = ? || substr(path, ?) WHERE path = ? OR (path >= ? AND path < ?)").run(to, from.length + 1, from, `${from}/`, `${from}0`);
  }
  setUnflushed(row: UnflushedRow | null) {
    this.setMeta("unflushed", row ? JSON.stringify(row) : null);
  }
  setApplying(row: ApplyingRow | null) {
    this.setMeta("applying", row ? JSON.stringify(row) : null);
  }
  setIncomplete(directories: readonly string[]) {
    this.setMeta("incomplete", directories.length ? JSON.stringify(directories) : null);
  }
  setConflicts(rows: readonly ConflictRow[]) {
    this.db.query("DELETE FROM conflicts").run();
    const insert = this.db.query("INSERT INTO conflicts (path, kind, base, ours, theirs, result, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const row of rows) insert.run(row.path, row.kind, JSON.stringify(row.base), JSON.stringify(row.ours), JSON.stringify(row.theirs), JSON.stringify(row.result), row.sequence);
  }
  deleteConflictsUnder(directory: string) {
    if (!directory) this.db.query("DELETE FROM conflicts").run();
    else this.db.query("DELETE FROM conflicts WHERE path = ? OR (path >= ? AND path < ?)").run(directory, `${directory}/`, `${directory}0`);
  }
  setStop(row: StopRow | null) {
    this.db.query("DELETE FROM stop").run();
    if (row)
      this.db.query("INSERT INTO stop (id, kind, code, message, evidence, paths, scopes, attempt_id, incident_id, since) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.kind, row.code, row.message, row.evidence ? JSON.stringify(row.evidence) : null, JSON.stringify(row.paths), JSON.stringify(row.scopes), row.attemptId, row.incidentId, row.since);
  }
  setIncident(incidentId: string) {
    this.db.query("UPDATE stop SET incident_id = ? WHERE id = 1").run(incidentId);
  }
  putCheckout(row: CheckoutRow) {
    this.db.query("INSERT INTO checkouts (directory, branch_id, project_id) VALUES (?, ?, ?) ON CONFLICT (directory) DO UPDATE SET branch_id = excluded.branch_id, project_id = excluded.project_id")
      .run(row.directory, row.branchId, row.projectId);
  }
  deleteCheckout(directory: string) {
    this.db.query("DELETE FROM checkouts WHERE directory = ?").run(directory);
  }
  setPending(row: PendingRow | null) {
    this.db.query("DELETE FROM pending").run();
    if (row) {
      if (!OBJECT_ID.test(row.root)) throw new WorkspaceError("invalid_state", "Invalid pending publication");
      this.db.query("INSERT INTO pending (id, expected, root, created_at) VALUES (1, ?, ?, ?)").run(row.expected, row.root, row.createdAt);
    }
  }
}

export const EMPTY_BASE: BaseRow = { sequence: 0, root: EMPTY_TREE_ID, snapshotRoot: null };
