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

/** `256 MiB`, `1.2 GiB`: a size in a compaction's log line. */
function size(bytes: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit ? `${Number.isInteger(value) ? value : value.toFixed(1)} ${units[unit]}` : `${bytes} bytes`;
}
const duration = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/**
 * What a compaction of the store `name` did, for its process's log, or null
 * when there is nothing to say: too few free pages, or a compaction that
 * returned nothing. A store of more live rows than one compaction copies is
 * said once per process (`logged.deferred`).
 */
export function describeSqliteCompaction(name: string, result: SqliteCompaction, limits: SqliteCompactionLimits, logged: { deferred?: boolean } = {}): string | null {
  if (result.state === "kept") {
    if (result.reason !== "live" || logged.deferred) return null;
    logged.deferred = true;
    const { size: store } = result;
    return `${name} compaction deferred: it holds ${size((store.pages - store.freePages) * store.pageSize)} of rows beside ${size(store.freePages * store.pageSize)} of free pages, and one compaction copies at most ${size(limits.maxLiveBytes)} of rows; it runs once deleted rows bring them below that`;
  }
  const { before, after } = result;
  if (!result.vacuumed && after.fileBytes >= before.fileBytes) return null;
  const took = `${name} compacted in ${duration(result.durationMs)}`;
  const free = ` (${before.freePages} of its ${before.pages} pages were free)`;
  return !result.checkpointed
    ? `${took} to ${size(after.pages * after.pageSize)}${free}; the file stays at ${size(after.fileBytes)} until a checkpoint completes, which another connection to it holds back`
    : `${took}: it went from ${size(before.fileBytes)} to ${size(after.fileBytes)}${result.vacuumed ? free : ", finishing an earlier compaction that no checkpoint had completed"}`;
}
