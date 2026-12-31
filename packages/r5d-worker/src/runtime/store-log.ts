import type { Database } from "bun:sqlite";
import { constants, promises as fsp } from "node:fs";

const windows = process.platform === "win32";
/** How long after a commit that did not wait the disk is asked for it (`StoreLog.unwaited`). */
const FLUSH_MS = 1_000;
/** A disk that needs longer than this for one fsync has much to do, */
const SLOW_SYNC_MS = 200;
/** and still does until this long after the last such one: between the bursts of a program that fills it, it is quick. */
const SLOW_FOR_MS = 60_000;
/** That an fsync was quick counts for this long. */
const QUICK_FOR_MS = 5_000;
/** How many pages (4 KiB) a log holds before SQLite moves them into the database, in the thread, which waits for the disk
 * there: as many as by itself while the disk is known to be quick, */
const CHECKPOINT_PAGES = 1_000;
/** and otherwise, so also while nobody has asked it lately. */
const LATE_CHECKPOINT_PAGES = 16_000;

/** The databases of this process with a log, whether the disk is slow, when it last was (monotonic), and whether it is
 * known to be quick: they lie beside each other, so what one finds out about the disk counts for all. */
const logged = new Set<Database>();
/** Those of them whose log isn't moved at all for now (`pacedLog`). */
const held = new Set<Database>();
let slow = false, slowAt = Number.NEGATIVE_INFINITY, quick = false;
let forgotten: ReturnType<typeof setTimeout> | undefined;
const pace = (db: Database) => db.exec(`PRAGMA wal_autocheckpoint=${held.has(db) ? 0 : quick ? CHECKPOINT_PAGES : LATE_CHECKPOINT_PAGES}`);
function track(db: Database): void {
  logged.add(db);
  pace(db);
}
function found(slowNow: boolean): void {
  if (slowNow) slowAt = performance.now();
  slow = slowNow || (slow && performance.now() - slowAt < SLOW_FOR_MS);
  clearTimeout(forgotten);
  if (!slow) {
    forgotten = setTimeout(() => knownQuick(false), QUICK_FOR_MS);
    forgotten.unref?.();
  }
  knownQuick(!slow);
}
function knownQuick(now: boolean): void {
  if (now === quick) return;
  quick = now;
  for (const db of logged)
    try {
      pace(db);
    } catch {
      // It is closed, or fails: its next write says so.
      logged.delete(db);
    }
}
/** Whether the disk is slow, as the last fsync found it: what waits for it in the thread and can come later is put off. */
export const diskIsSlow = (): boolean => slow;
/** Waits for an fsync of a store beside the thread, and learns from it how quick the disk is. */
export async function timedSync<T>(sync: () => Promise<T>): Promise<T> {
  const started = performance.now(), late = setTimeout(() => found(true), SLOW_SYNC_MS);
  try {
    const result = await sync();
    found(performance.now() - started >= SLOW_SYNC_MS);
    return result;
  } finally {
    clearTimeout(late);
  }
}
const hasLog = (db: Database) => (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode === "wal";

/** Makes no commit of a store wait for the disk: for what nobody relies on after a power failure, since it is found out
 * again then. (A crash of the process takes nothing.) The answer is to be called right before the database is closed. */
export function neverWaits(db: Database): () => void {
  // Where the file system lets SQLite keep no log, a commit that didn't wait could damage the database.
  if (!hasLog(db)) return () => {};
  db.exec("PRAGMA synchronous=NORMAL");
  track(db);
  return () => logged.delete(db);
}

/** For a store that sees to its commits itself: its log is moved into the database at the others' pace. `hold` keeps it
 * from that altogether for as long as the store asks. `release` is to be called right before the database is closed. */
export function pacedLog(db: Database): { hold(on: boolean): void; release(): void } {
  if (!hasLog(db)) return { hold: () => {}, release: () => {} };
  track(db);
  return {
    hold: (on) => {
      if (on) held.add(db);
      else held.delete(db);
      pace(db);
    },
    release: () => {
      logged.delete(db);
      held.delete(db);
    },
  };
}

/**
 * How a store of the worker or its keeper commits without holding up the thread.
 *
 * Their stores are SQLite databases with a write-ahead log and `synchronous=FULL`: each commit waits until the disk has
 * it, in the thread that makes it. The worker has one thread for all it does, and so has its keeper. On a disk with
 * little to do such a wait takes some milliseconds. On one that another program fills (a download, a build, a virtual
 * machine's disk) the file system writes that program's data first, and the wait takes as long as that does: half a
 * minute was seen. Nothing was polled, answered or read meanwhile, for anyone who used the computer.
 *
 * So a commit says what it needs:
 *
 * - `unwaited`: it is in the log when the call returns. Every reader of the store sees it, and a crash of the process
 *   leaves it there. It reaches the disk by itself within about a second (`FLUSH_MS`), or when the disk gets to it. Until
 *   then a power failure can take it, with what was committed after it: never a part of it, and nothing from before it.
 * - `durable`: resolves once everything committed so far is on the disk, as SQLite's own commit would have it there. That
 *   is an fsync of the log in the runtime's pool of threads (`WORKER_THREADS`, host-environment.ts), so only the caller
 *   waits. Those who ask while one is under way share the next. Whoever waits must hold nothing that others need.
 * - A transaction without either waits in the thread, as before: for what is written once in a while.
 *
 * SQLite moves the log into the database with the commit that brings it to a thousand pages, and waits for the disk then
 * too. While the disk is slow the log may grow instead (`SLOW_CHECKPOINT_PAGES`).
 */
export class StoreLog {
  /** Null where the file system lets SQLite keep no log: there every commit waits in the thread. */
  private readonly file: string | null;
  private nested = 0;
  /** How many commits did not wait, and up to which of them the disk surely has all. The first stands for what an earlier
   * process left in the log, which may not be on the disk either. */
  private committed = 1;
  private synced = 0;
  /** The fsync under way and up to which commit it reaches, and the one that begins once it ended. */
  private running: { covers: number; done: Promise<void> } | null = null;
  private next: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The log on the disk may have a hole: an fsync failed (`sync`). */
  private broken = false;
  /** `failed` was told, and the disk took nothing since. */
  private told = false;
  private closed = false;

  /** `file`: the database's own. `failed` is told each time the disk refused what was to reach it by itself, which is
   * tried again a moment later, and whether it was told so before. */
  constructor(
    private readonly db: Database,
    file: string,
    private readonly failed: (error: unknown, again: boolean) => void = () => {},
  ) {
    this.file = hasLog(db) ? `${file}-wal` : null;
    if (this.file !== null) track(db);
    else this.synced = this.committed;
  }

  /** Runs `write` (statements or a transaction) without making its commit wait for the disk. `flush: false` leaves it to
   * the next fsync of the log, whoever needs that one: for what is written all the time and matters to nobody after a
   * power failure. */
  unwaited<T>(write: () => T, options: { flush?: boolean } = {}): T {
    // SQLite changes the setting only outside a transaction, so what is written inside another one (a savepoint) commits
    // with that one, as that one is set. Reentrant: the outermost sets it.
    const set = this.file !== null && this.nested === 0 && !this.db.inTransaction;
    if (set) this.db.exec("PRAGMA synchronous=NORMAL");
    this.nested++;
    try {
      return write();
    } finally {
      this.nested--;
      if (set) {
        this.db.exec("PRAGMA synchronous=FULL");
        this.committed++;
        if (options.flush !== false) this.flushSoon();
      }
    }
  }

  /** Resolves once the disk has everything that was committed before this call, and rejects when it refuses. */
  durable(): Promise<void> {
    if (this.closed || this.synced >= this.committed) return Promise.resolve();
    if (!this.running) return this.begin();
    if (this.running.covers >= this.committed) return this.running.done;
    // One that is under way may have passed the newest commit already.
    const again = () => {
      this.next = null;
      return this.begin();
    };
    return (this.next ??= this.running.done.then(again, again));
  }

  /** To be called right before the database is closed, which moves the log into it and waits for the disk. */
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    logged.delete(this.db);
  }

  private begin(): Promise<void> {
    const covers = this.committed;
    const done = this.sync().then(() => {
      this.synced = Math.max(this.synced, covers);
    });
    const running = { covers, done }, ended = () => {
      if (this.running === running) this.running = null;
    };
    this.running = running;
    // First, before anybody who waits for it goes on.
    done.then(ended, ended);
    return done;
  }

  /** The disk is told once that it lost a write, and says yes to the next fsync, although the log has a hole then. SQLite
   * would stop at it after a power failure, and lose all that follows. The process still reads the log whole, so from a
   * failure on the way to the disk is SQLite's own: it moves the log into the database, waits for that in the thread, and
   * begins the log anew. So it goes too while the log's name is gone, since somebody deleted it; but on macOS, whose
   * SQLite refuses such a store every write from then on. */
  private async sync(): Promise<void> {
    if (this.closed) return;
    if (!this.broken) {
      try {
        await timedSync(async () => {
          // Windows flushes nothing through a handle that may only read.
          const log = await fsp.open(this.file!, windows ? constants.O_RDWR : constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            // On Linux this spares the file system a commit of its journal, unless the log grew.
            await (process.platform === "linux" ? log.datasync() : log.sync());
          } finally {
            await log.close();
          }
        });
        return;
      } catch (error) {
        // Closed meanwhile, the database holds it all.
        if (this.closed) return;
        this.broken = true;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const moved = this.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null;
    if (moved?.busy) throw new Error("The store's log could not be moved into its database");
    this.broken = false;
  }

  private flushSoon(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.durable().then(
        () => {
          this.told = false;
        },
        (error: unknown) => {
          this.failed(error, this.told);
          this.told = true;
          this.flushSoon();
        },
      );
    }, FLUSH_MS);
    this.timer.unref?.();
  }
}
