import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PublicationEvidence } from "@ricsam/r5d-api/runtime-protocol";
import { WorkspaceError } from "../contracts";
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
 * mtime: a write in the same timestamp tick could leave the same stat data,
 * so the file is hashed again the next time it is looked at. */
export type StatRow = { path: string; size: number; mtime: string; ctime: string; ino: string; mode: FileMode; id: string; verified: boolean };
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

const Entry = z.object({ mode: z.enum(["100644", "100755", "120000", "40000"]), id: z.string().regex(OBJECT_ID) }).strict().nullable();
const json = <T>(schema: z.ZodType<T>, value: string | null): T => schema.parse(value === null ? null : JSON.parse(value));

/** The engine's durable state. One connection, WAL, `synchronous = FULL`;
 * every write is one immediate transaction. */
export class SyncState {
  private constructor(private readonly db: Database) {}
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
      const state = new SyncState(db);
      if (state.meta("userId") !== binding.userId || state.meta("installationId") !== binding.installationId)
        throw new WorkspaceError("wrong_binding", "The workspace sync state belongs to another account or installation");
      return state;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close() {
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
  hasStat(file: string): boolean {
    return this.db.query("SELECT 1 FROM stat WHERE path = ?").get(file) !== null;
  }
  /** Entries at or beneath `directory` (`""`: all). */
  statsUnder(directory: string): StatRow[] {
    const rows = directory
      ? (this.db.query("SELECT * FROM stat WHERE path = ? OR (path >= ? AND path < ?) ORDER BY path").all(directory, `${directory}/`, `${directory}0`) as RawStat[])
      : (this.db.query("SELECT * FROM stat ORDER BY path").all() as RawStat[]);
    return rows.map(statRow);
  }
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
  pending(): PendingRow | null {
    const row = this.db.query("SELECT expected, root, created_at FROM pending WHERE id = 1").get() as { expected: number; root: string; created_at: string } | null;
    return row ? { expected: row.expected, root: row.root, createdAt: row.created_at } : null;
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
