import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";

/** When a store returns its free pages to the file system. SQLite keeps
 * the pages of deleted rows in the file for reuse and, without auto-vacuum,
 * never shrinks it: a store that once held a peak keeps that size. */
export type SqliteCompactionLimits = {
  /** Fewer free bytes than this stay in the file, for new rows to reuse. */
  minFreeBytes: number;
  /** `VACUUM` copies every live page while it holds the event loop (about
   * 11 ms per MiB on a Linux x64 server, WAL with `synchronous=FULL`). A store
   * holding more than this keeps its free pages until deleted rows bring it
   * below. */
  maxLiveBytes: number;
};

/** A store's pages, the free ones among them and its main file's size on disk. */
export type SqliteStoreSize = { pageSize: number; pages: number; freePages: number; fileBytes: number };

export type SqliteCompaction =
  /** Nothing returned: too few free pages to be worth a `VACUUM`, or more
   * live pages than one may copy (`live`). */
  | { state: "kept"; reason: "few_free_pages" | "live"; size: SqliteStoreSize }
  /** `VACUUM` ran (`vacuumed`), or only a checkpoint, for a file still holding
   * the pages of an earlier `VACUUM` (a stop came between the two). A
   * checkpoint that another connection kept from completing
   * (`checkpointed: false`) leaves the file at its size until the next one. */
  | { state: "compacted"; vacuumed: boolean; checkpointed: boolean; before: SqliteStoreSize; after: SqliteStoreSize; durationMs: number };

const pragma = (db: Database, name: string) => Number(Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, unknown>)[0]);

export function sqliteStoreSize(db: Database, file: string): SqliteStoreSize {
  return { pageSize: pragma(db, "page_size"), pages: pragma(db, "page_count"), freePages: pragma(db, "freelist_count"), fileBytes: statSync(file).size };
}

/**
 * Returns a store's free pages to the file system once at least half of it,
 * and `minFreeBytes`, are free: `VACUUM` rewrites the live pages into a new
 * file, and a `TRUNCATE` checkpoint then copies them back from the
 * write-ahead log, truncates the file to them and empties the log. Its cost
 * follows the live pages (`maxLiveBytes`), not the free ones: a store of 26 GB
 * with four live pages compacts in milliseconds plus its truncation.
 *
 * `VACUUM` is one transaction: a crash or a stop during it leaves the store as
 * it was or compacted, with every row. It refuses inside a transaction or while
 * a statement of the connection is still stepping, and throws then, as for a
 * full disk; the store is unchanged. Run it on a connection that no other part
 * of the process uses concurrently: bun:sqlite runs it synchronously.
 */
export function compactSqliteStore(db: Database, file: string, limits: SqliteCompactionLimits): SqliteCompaction {
  const before = sqliteStoreSize(db, file);
  const livePages = before.pages - before.freePages;
  const worthIt = before.freePages * before.pageSize >= limits.minFreeBytes && before.freePages >= livePages;
  const vacuum = worthIt && livePages * before.pageSize <= limits.maxLiveBytes;
  // In WAL mode a shrink reaches the file only at a checkpoint that copies the
  // whole log back; until then the file holds pages the store gave up.
  const unfinished = before.fileBytes > before.pages * before.pageSize;
  if (!vacuum && !unfinished) return { state: "kept", reason: worthIt ? "live" : "few_free_pages", size: before };
  const started = performance.now();
  if (vacuum) db.exec("VACUUM");
  const checkpoint = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: unknown } | null;
  return { state: "compacted", vacuumed: vacuum, checkpointed: checkpoint?.busy === 0, before, after: sqliteStoreSize(db, file), durationMs: performance.now() - started };
}
