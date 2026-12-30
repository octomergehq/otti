import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPlatformRootEntry } from "./format";
import { IN, Inotify, INOTIFY_LIMIT_HINTS, type InotifyEvent } from "./inotify";
import { WindowsWatch, type WindowsWatchEvent } from "./windows-watch";

/**
 * Change events for the workspace root.
 *
 * - **Linux, mode `"directories"`.** One inotify watch per synchronized
 *   directory (`inotify.ts`: one descriptor, read by a thread of its own),
 *   never a recursive one: that would also watch every ignored directory and
 *   exceed the user's `fs.inotify.max_user_watches` (other programs' watchers
 *   then break too). `shouldWatch` decides which directories are synchronized.
 *   An inotify watch follows its inode, so a directory that is moved, deleted
 *   or replaced stops being watched under its path, with everything beneath
 *   it, and is watched again where it now is.
 * - **Its limit** (`maxDirectories`: `OTTI_WORKSPACE_WATCH_LIMIT`, else half of
 *   `fs.inotify.max_user_watches`, else 4,096): past it, or once inotify
 *   refuses a watch for want of watches (`ENOSPC`, `ENOMEM`: other programs
 *   of the user hold the rest), a directory it would watch stays **unwatched**
 *   with everything beneath it, while its parent stays watched (so the
 *   directory's own creation, deletion or move is still reported).
 *   `unwatchedRoots()` names those subtrees: the engine scans them instead (a
 *   watcher never gives up for its limit). Siblings are watched in the
 *   order of `rank`, highest first (the engine ranks checkouts by their last
 *   activity), so what goes unwatched is what changed least lately. `release`
 *   stops watching a subtree, which becomes an unwatched one; `adopt` watches
 *   an unwatched subtree again (releasing others `makeRoom` names when the
 *   limit is reached) and reports it once its watches are in place, as
 *   `adopted` (nothing is known to have changed there), so the engine scans
 *   it. Room that frees up (directories deleted) is given to unwatched
 *   subtrees by itself, highest rank first, at most every 30 s; one left
 *   unwatched by `ENOSPC` is tried again after 5 minutes, and while any stay
 *   unwatched the limit is read again every 5 minutes (a raised
 *   `fs.inotify.max_user_watches` is put to use).
 * - **macOS, mode `"recursive"`.** One recursive watch of the root (Bun's
 *   `fs.watch` over FSEvents: one stream, no per-directory cost), and one of
 *   the directory that holds the external directories. Events beneath
 *   directories `shouldWatch` refuses still arrive and are passed on; the
 *   root's platform directories are dropped here.
 * - **Windows, mode `"recursive"`.** One recursive watch of the root, and one
 *   of the directory that holds the external directories (`windows-watch.ts`),
 *   each read by a thread of its own. As on macOS, events of ignored
 *   directories arrive too. Windows may name an entry by its short name
 *   (`PROGRA~1`) when a program wrote to it by that: its directory is looked at
 *   instead. More changes than Windows' buffer holds ask for a scan.
 * - **Otherwise, or when watching fails, mode `"none"`:** the engine scans.
 *
 * An event names the entry it is about. For a directory it means the subtree
 * beneath may have changed without further events (created with content,
 * moved in or out, replaced, removed, or a "must scan" notice from FSEvents):
 * the engine stats the path and, when it is a directory, scans its subtree.
 * On Linux an event for a directory the watcher newly watches is delivered
 * once its watches are in place, so a change inside it is either reported or
 * found by that scan; events for an existing watched directory's own metadata
 * are not delivered, nor for an unwatched one's (the engine scans it). Events
 * may name entries the engine does not synchronize, and a directory moved
 * away may report a little longer under its old path.
 *
 * `onRescan(reason)` means events may have been lost (an overflowed inotify
 * queue, a failed or restarted watcher): the engine runs a full stat scan and
 * reads the checkouts' indexes and exclude files again. After it, `state()`
 * says whether watching still works (`mode` `"none"` with `error`).
 *
 * inotify specifics this relies on:
 * - the kernel's queue (`fs.inotify.max_queued_events`) overflows only while
 *   the reader thread cannot run; it then reports one `IN.Q_OVERFLOW`;
 * - a watch is the inode's: `inotify_add_watch` of a path whose directory is
 *   watched under another path answers that watch. Where the other path no
 *   longer holds it (it moved, its event not taken yet), the watch passes to
 *   the new path; where it still does (a bind mount), the new path stays an
 *   unwatched subtree, never adopted (nor given freed room) until the other
 *   path stops being watched;
 * - a watch's directory deleted, moved or unmounted reports `IN.DELETE_SELF`,
 *   `IN.MOVE_SELF` or `IN.UNMOUNT`, then `IN.IGNORED` once the kernel dropped
 *   the watch; a removed watch's late events name a descriptor no longer known
 *   and are dropped;
 * - every entry an event creates, deletes or moves is looked at again 10 ms
 *   later when it is or was a directory, for a change between the look and
 *   its watch.
 * - macOS: all watches of the process share one FSEvents stream, which Bun
 *   recreates "since now" whenever a watch is added or closed; events in
 *   between are lost. The watcher writes a probe file into a platform
 *   directory until its event arrives (at start, and after an external
 *   directory outside `externalHolder` came or went, followed by `onRescan`).
 */

/** One change: `path` is workspace-relative ("/"-separated, NFC on macOS);
 * `external` is an absolute path inside one of the external directories (or
 * the directory itself, when it was replaced: everything in it may have
 * changed). `adopted`: a subtree watched again after it was unwatched (Linux),
 * reported so that it is scanned; nothing is known to have changed there. */
export type WatchEvent = { path: string; adopted?: true } | { external: string };

export type WatcherMode = "directories" | "recursive" | "none";

/** Linux: why the watcher watches no more directories than it does. */
export type WatchLimit = {
  /** The most directories it watches now. */
  directories: number;
  /** `"setting"`: `OTTI_WORKSPACE_WATCH_LIMIT`; `"half"`: half of `fs.inotify.max_user_watches`; `"unknown"`: that could not be read (4,096); `"exhausted"`: inotify refused a watch for want of watches (`code`) when this many were watched. */
  source: "setting" | "half" | "unknown" | "exhausted";
  /** `fs.inotify.max_user_watches`, when it could be read. */
  maxUserWatches: number | null;
  /** The refusal, for `"exhausted"`. */
  code?: string;
};

/** For `r5dctl workspace status`. */
export type WatcherState = {
  mode: WatcherMode;
  /** Watched workspace directories: each on its own (Linux), 1 for the root's recursive watch (macOS, Windows), 0 in mode `"none"`. */
  directories: number;
  /** Watched external directories. */
  external: number;
  /** Whether `start()` has completed. */
  ready: boolean;
  /** Why watching stopped (mode `"none"`), or null. */
  error: string | null;
  /** When the current mode began, in milliseconds since the epoch. */
  since: number;
  /** Linux: the subtrees left unwatched for the limit (the engine scans them), with the limit; null when every synchronized directory is watched. */
  unwatched: { subtrees: number; limit: WatchLimit } | null;
};

export type WorkspaceWatcherOptions = {
  /** The workspace root, absolute. */
  root: string;
  /** Linux: whether the directory (workspace-relative, `""` the root) is synchronized. False for the root's platform
   * directories, ignored directories, a checkout's `.git` and submodules. A directory it refuses is never entered.
   * A rejection stops watching (mode `"none"`). */
  shouldWatch: (directory: string) => Promise<boolean>;
  /** Receives events in batches of at most 1,000. */
  onEvents: (events: WatchEvent[]) => void;
  /** Events may have been lost since `start()` resolved: run a full stat scan, and check `state()`. */
  onRescan: (reason: string) => void;
  /** Linux: the unwatched subtrees changed (some left unwatched for the limit, adopted, released or gone). */
  onUnwatched?: () => void;
  /** Absolute directories outside the root, watched without their subdirectories: each checkout's Git directory
   * (its `index`) and its repository's `info/` (`info/exclude`). Changed later with `setExternal`. */
  external?: readonly string[];
  /** Windows, macOS: an absolute directory that holds the external directories. One watch of it serves them all: a
   * watch of each would keep Windows from deleting or renaming it, and would restart macOS's stream whenever one comes
   * or goes. One outside it is watched on its own. */
  externalHolder?: string;
  /** Linux: watching more directories than this leaves the rest unwatched. Default: `OTTI_WORKSPACE_WATCH_LIMIT`, else
   * half of `fs.inotify.max_user_watches`, else 4,096. */
  maxDirectories?: number;
  /** Linux: siblings are watched highest rank first, so those the limit leaves unwatched rank lowest. Default: all equal. */
  rank?: (directory: string) => number;
  /** macOS: an absolute directory inside the root, never synchronized, for the stream's probe file. Default: the
   * root's `.artifact-cache`. */
  probeDirectory?: string;
  /** For tests: the platform's behavior to use. */
  platform?: NodeJS.Platform;
};

/** Linux: a watched workspace directory. Child sets are made when first needed: most directories have none. */
type DirectoryWatch = {
  wd: number;
  dev: number;
  ino: number;
  /** Watched child directories. */
  children: Set<string> | null;
  /** Child directories `shouldWatch` refused, so an event for one does not ask again. */
  refused: Set<string> | null;
  /** Child directories left unwatched for the limit (unwatched subtrees). */
  deferred: Set<string> | null;
};
/** An external directory's watch: an inotify watch on Linux, an `fs.watch` handle on macOS, neither on Windows (`windows`). */
type ExternalWatch = { wd: number | null; handle: fs.FSWatcher | null; dev: number; ino: number };
/** An adoption under way: the directory asked for, and who names a subtree to release when the limit is reached. */
type Adoption = { target: string; makeRoom?: (target: string) => string | null };

/** An entry a structural event named is looked at again after this long. */
const RECHECK_DELAY_MS = 10;
/** After an overflow notice, the watches are reconciled once none has arrived for this long. */
const OVERFLOW_SETTLE_MS = 50;
const MAX_BATCH = 1000;
/** Linux: the limit where `fs.inotify.max_user_watches` cannot be read. */
const UNKNOWN_LIMIT = 4096;
/** Room that freed up is given to unwatched subtrees at most this often. */
const ADOPT_INTERVAL_MS = 30_000;
/** After inotify refused a watch for want of watches, unwatched subtrees are tried again this long after. */
const EXHAUSTED_RETRY_MS = 5 * 60_000;
/** While subtrees stay unwatched, the limit is read again this often: a raised `fs.inotify.max_user_watches` (or
 * watches other programs gave back) is put to use. */
const LIMIT_RECHECK_MS = 5 * 60_000;
/** The enumeration yields to the event loop after this long. */
const SLICE_MS = 8;
const PROBE_INTERVAL_MS = 100;
const PROBE_TIMEOUT_MS = 10_000;
/** macOS, when no probe file can be written: how long to wait for the stream instead. */
const PROBE_FALLBACK_MS = 500;
/** Failures that mean the directory is gone or cannot be read: it is not watched, and the walk reports it. */
const SKIPPED_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);
/** Of these, the ones that say nothing about what is there: its own rights, or those of a directory above it. */
const UNREADABLE_CODES = new Set(["EACCES", "EPERM"]);
/** inotify failures that mean the user's watches ran out: the directory stays unwatched. */
const EXHAUSTED_CODES = new Set(["ENOSPC", "ENOMEM"]);
/** What a workspace directory's watch reports: its entries created, deleted, moved, written, closed after writing or
 * changed in their metadata, and its own deletion or move. Never through a symbolic link, never for entries already
 * unlinked (a deleted file still written). */
const DIRECTORY_MASK =
  IN.MODIFY | IN.ATTRIB | IN.CLOSE_WRITE | IN.MOVED_FROM | IN.MOVED_TO | IN.CREATE | IN.DELETE | IN.DELETE_SELF | IN.MOVE_SELF | IN.ONLYDIR | IN.DONT_FOLLOW | IN.EXCL_UNLINK;
/** An external directory's watch: the same, through a symbolic link as `fs.watch` did. */
const EXTERNAL_MASK = IN.MODIFY | IN.ATTRIB | IN.CLOSE_WRITE | IN.MOVED_FROM | IN.MOVED_TO | IN.CREATE | IN.DELETE | IN.DELETE_SELF | IN.MOVE_SELF | IN.ONLYDIR | IN.EXCL_UNLINK;
const STRUCTURE = IN.CREATE | IN.DELETE | IN.MOVED_FROM | IN.MOVED_TO;
/** A name as Windows shortens it for old programs: up to 6 characters, `~`, a number, and up to 3 of the extension. */
const SHORT_NAME = /^[^/]{1,6}~\d{1,6}(?:\.[^/.]{0,3})?$/;
const SELF = IN.DELETE_SELF | IN.MOVE_SELF | IN.UNMOUNT | IN.IGNORED;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const joinPath = (directory: string, name: string) => (directory ? `${directory}/${name}` : name);
const parentOf = (entry: string) => (entry.includes("/") ? entry.slice(0, entry.lastIndexOf("/")) : "");
/** Whether `entry` is `directory` or beneath it (`""`: everything). */
const within = (entry: string, directory: string) => !directory || entry === directory || entry.startsWith(`${directory}/`);
const display = (entry: string) => (entry ? `'${entry}'` : "the workspace root");
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
function lstatOrNull(file: string): fs.Stats | null {
  return look(file) ?? null;
}
/** Null: nothing is there. Undefined: a directory above it can't be entered, so nobody can say. */
function look(file: string): fs.Stats | null | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    return UNREADABLE_CODES.has(errorCode(error) ?? "") ? undefined : null;
  }
}
/** Whether it is the same directory with the same rights: more than its ctime, which two changes can share. */
const unchanged = (left: fs.Stats, right: fs.Stats) => (["dev", "ino", "mode", "uid", "gid", "ctimeMs"] as const).every((key) => left[key] === right[key]);
function drain<T>(set: Set<T>): T[] {
  const values = [...set];
  set.clear();
  return values;
}
/** A Dirent whose type the filesystem did not report (DT_UNKNOWN). */
const untyped = (entry: fs.Dirent) =>
  !entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink() && !entry.isFIFO() && !entry.isSocket() && !entry.isCharacterDevice() && !entry.isBlockDevice();

/** `fs.inotify.max_user_watches`, or null when it cannot be read. */
export function maxUserWatches(): number | null {
  try {
    const value = Number(fs.readFileSync("/proc/sys/fs/inotify/max_user_watches", "utf8").trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Linux: the default limit (see `maxDirectories`). */
export function defaultWatchLimit(): WatchLimit {
  const watches = maxUserWatches();
  const setting = Number(process.env.OTTI_WORKSPACE_WATCH_LIMIT);
  if (Number.isSafeInteger(setting) && setting > 0) return { directories: setting, source: "setting", maxUserWatches: watches };
  if (watches === null) return { directories: UNKNOWN_LIMIT, source: "unknown", maxUserWatches: null };
  return { directories: Math.max(1, Math.floor(watches / 2)), source: "half", maxUserWatches: watches };
}

/** Watches the workspace root and the external directories; see the module comment. */
export class WorkspaceWatcher {
  readonly root: string;
  private readonly platform: NodeJS.Platform;
  private mode: WatcherMode = "none";
  private error: string | null = null;
  private since = Date.now();
  private started = false;
  private ready = false;
  /** Set once `start()` resolved: from then on a failure asks the engine for a scan. */
  private live = false;
  private closed = false;
  /** The root's real basename: Bun names events about the root itself after it (macOS). */
  private rootName = "";
  private readonly ownClosed = new WeakSet<fs.FSWatcher>();
  // Linux
  private inotify: Inotify | null = null;
  private configuredLimit: WatchLimit;
  /** Set when inotify refused a watch for want of watches: the watches then, and when. */
  private exhausted: { count: number; code: string; at: number } | null = null;
  private readonly watches = new Map<string, DirectoryWatch>();
  /** Each workspace watch's directory, by its descriptor. */
  private readonly watchedAt = new Map<number, string>();
  /** The unwatched subtrees (each is in its parent watch's `deferred`). */
  private readonly unwatched = new Set<string>();
  /** Unwatched subtrees whose directory is watched under another path (a bind mount), with that path: adopting
   * them cannot work while that path keeps the watch, so they stay unwatched (the engine scans them). */
  private readonly duplicates = new Map<string, string>();
  /** Directories that this account may not watch, list or enter, as they were before that was refused: what is in one
   * is unknown, not gone. Looked at again once its rights change or something else takes its place. */
  private readonly unreadable = new Map<string, fs.Stats>();
  /** What `watch` and `recheck` were asked for while the watcher started. */
  private readonly asked = new Set<string>();
  private unwatchedNotice = false;
  /** Directories whose subtree is being watched; their event is delivered when that is done. */
  private readonly registering = new Map<string, Promise<void>>();
  private readonly checks = new Set<string>();
  private readonly selfChecks = new Set<string>();
  private readonly rechecks = new Set<string>();
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  private adoptTimer: ReturnType<typeof setTimeout> | null = null;
  /** When `adoptTimer` fires (engine clock). */
  private adoptDue = Infinity;
  private lastAdopt = -Infinity;
  /** Adoptions under way: the room their releases free is theirs, not `adoptRoom`'s. */
  private adopting = 0;
  private resyncing = false;
  private resyncReason: string | null = null;
  private lastOverflow = -Infinity;
  // macOS
  private recursive: fs.FSWatcher | null = null;
  private probe: { name: string; seen: () => void } | null = null;
  private probing = false;
  private reprobe = false;
  /** The watch of `externalHolder`. */
  private holder: { directory: string; handle: fs.FSWatcher } | null = null;
  // Windows
  /** The recursive watches, by their directory: the root's, and those that serve the external directories. */
  private readonly windows = new Map<string, WindowsWatch>();
  /** Windows, macOS: the external directories by their lower-case path: the system's own spelling may differ from the caller's. */
  private readonly externalKeys = new Map<string, string>();
  // External directories
  private readonly externalWanted = new Set<string>();
  private readonly externals = new Map<string, ExternalWatch>();
  /** Linux: each external watch's directories, by its descriptor (one inode may be reached by several paths). */
  private readonly externalsAt = new Map<number, Set<string>>();
  private readonly externalChecks = new Set<string>();
  private readonly externalRechecks = new Set<string>();
  // Delivery
  private readonly queued = new Set<string>();
  /** Subtrees watched again after they were unwatched, reported as `adopted` unless a change names them too. */
  private readonly queuedAdopted = new Set<string>();
  private readonly queuedExternal = new Set<string>();
  private flushScheduled = false;

  constructor(private readonly options: WorkspaceWatcherOptions) {
    this.root = path.resolve(options.root);
    this.platform = options.platform ?? process.platform;
    const fallback = this.platform === "linux" ? defaultWatchLimit() : { directories: UNKNOWN_LIMIT, source: "unknown" as const, maxUserWatches: null };
    this.configuredLimit = options.maxDirectories ? { directories: Math.max(1, Math.floor(options.maxDirectories)), source: "setting", maxUserWatches: fallback.maxUserWatches } : fallback;
    for (const directory of options.external ?? []) this.externalWanted.add(path.resolve(directory));
  }

  /** Starts watching. Resolves once the watcher is ready (Linux: every synchronized directory is watched or left
   * unwatched for the limit; macOS: the stream delivered its probe; Windows: it is asked for changes) or has switched
   * to mode `"none"`; never rejects.
   * Run the initial full stat scan after it: until then, a change may go unreported. */
  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    try {
      if (this.platform === "linux") await this.startDirectories();
      else if (this.platform === "darwin") await this.startRecursive();
      else if (this.platform === "win32") await this.startWindows();
      else this.fail(`fs.watch has no supported mode on ${this.platform}`);
    } catch (error) {
      this.fail(`the watcher failed to start: ${describe(error)}`);
    }
    this.ready = true;
    this.live = !this.closed;
    if (this.asked.size) await this.watch([...this.asked]);
    this.asked.clear();
    // External directories set while it started.
    if (this.mode !== "none") this.setExternal([...this.externalWanted]);
  }

  /** Replaces the external directories. On macOS one that comes or goes outside `externalHolder` restarts the FSEvents
   * stream, which is followed by `onRescan`; set them once per change of the checkouts. */
  setExternal(directories: readonly string[]): void {
    try {
      const wanted = new Set(directories.map((directory) => path.resolve(directory)));
      let changed = false;
      for (const directory of [...this.externalWanted]) {
        if (wanted.has(directory)) continue;
        this.externalWanted.delete(directory);
        if (this.unwatchExternal(directory)) changed = true;
      }
      for (const directory of wanted) this.externalWanted.add(directory);
      if (!this.ready || this.closed || this.mode === "none") return;
      for (const directory of wanted) if (!this.externals.has(directory)) changed = this.watchExternal(directory) || changed;
      if (changed && this.recursive) this.restartStream();
    } catch (error) {
      this.internalError(error);
    }
  }

  /** Linux: whether directories beneath `directory` are synchronized may have changed (a `.gitignore`, a checkout's
   * index or its `info/exclude` changed). Asks `shouldWatch` again for each, watches newly admitted directories
   * (reported as events) and stops watching refused ones. Elsewhere nothing to do. */
  async recheck(directory: string): Promise<void> {
    if (!this.ready) this.asked.add(directory);
    if (!this.ready || this.closed || this.mode !== "directories") return;
    let top = directory;
    while (top && !this.watches.has(top) && !this.watches.has(parentOf(top))) top = parentOf(top);
    const added: string[] = [];
    try {
      await this.reconcile(top, added);
    } catch (error) {
      this.internalError(error);
    }
    if (this.closed || this.mode !== "directories") return;
    for (const entry of added) this.queued.add(entry);
    this.scheduleFlush();
  }

  /** Linux: watches directories that `shouldWatch` refused until now, with everything beneath them, as far as the limit
   * allows. Resolves once their watches are in place. Nothing is reported for it: who asks looks at them after it.
   * While the watcher starts, which can have passed them already, it watches them at its end; who starts it looks at
   * everything then. Elsewhere nothing to do. */
  async watch(directories: readonly string[]): Promise<void> {
    if (!this.ready) for (const directory of directories) this.asked.add(directory);
    if (!this.ready || this.closed || this.mode !== "directories") return;
    try {
      for (const directory of directories) await this.reconcile(directory);
    } catch (error) {
      this.internalError(error);
    }
  }

  /** Linux: the subtrees left unwatched for the limit, each a synchronized directory whose parent is watched. */
  unwatchedRoots(): string[] {
    return this.mode === "directories" ? [...this.unwatched] : [];
  }

  /** Linux: whether `directory` is watched (its subtree may still hold unwatched subtrees). */
  isWatched(directory: string): boolean {
    return this.mode === "directories" && this.watches.has(directory);
  }

  /** Linux: stops watching `directory` and everything beneath it, which becomes one unwatched subtree. Not the root. */
  release(directory: string): boolean {
    if (!directory || this.closed || this.mode !== "directories") return false;
    const parent = this.watches.get(parentOf(directory));
    if (!parent || !this.watches.has(directory)) return false;
    this.unwatchTree(directory);
    this.defer(parent, directory);
    return true;
  }

  /** Linux: watches the unwatched subtrees at, beneath or above `directory` (an ancestor's only as far as the way down
   * to it, its siblings by rank), as far as the limit allows. When the limit is reached on the way to `directory` or
   * inside it, `makeRoom(directory)` may name a watched subtree to release for it (null: none). Each adopted subtree's
   * event is delivered once its watches are in place, so the engine scans it. Answers whether one was adopted. */
  async adopt(directory: string, makeRoom?: (target: string) => string | null): Promise<boolean> {
    if (!this.ready || this.closed || this.mode !== "directories") return false;
    const roots = [...this.unwatched].filter((root) => !this.duplicates.has(root) && (within(root, directory) || within(directory, root)));
    if (!roots.length) return false;
    // Room first: a subtree registered without any would only be left unwatched again, yet reported (and scanned).
    if (this.watches.size >= this.limit().directories) {
      const victim = makeRoom?.(directory) ?? null;
      if (!victim || within(victim, directory) || within(directory, victim) || !this.release(victim)) return false;
    }
    const adoption: Adoption = { target: directory, ...(makeRoom ? { makeRoom } : {}) };
    this.adopting++;
    try {
      for (const root of roots) {
        const parent = this.watches.get(parentOf(root));
        if (!parent?.deferred?.has(root)) continue;
        this.undefer(parent, root);
        this.register(root, adoption, true);
      }
      await Promise.all(roots.map((root) => this.registering.get(root)).filter(Boolean));
    } finally {
      this.adopting--;
    }
    return true;
  }

  state(): WatcherState {
    const directories = this.mode === "directories" ? this.watches.size : this.mode === "recursive" ? 1 : 0;
    const unwatched = this.mode === "directories" && this.unwatched.size ? { subtrees: this.unwatched.size, limit: this.limit() } : null;
    return { mode: this.mode, directories, external: this.externals.size, ready: this.ready, error: this.error, since: this.since, unwatched };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeAll();
    this.mode = "none";
    this.error = "closed";
    this.since = Date.now();
  }

  // ── Linux ──────────────────────────────────────────────────────────────────

  private async startDirectories() {
    const root = lstatOrNull(this.root);
    if (!root?.isDirectory()) return this.fail("the workspace root is not a directory");
    this.rootName = path.basename(fs.realpathSync(this.root));
    try {
      this.inotify = await Inotify.open({
        onEvents: (events) => this.onInotifyEvents(events),
        onError: (error) => this.fail(error.message),
      });
    } catch (error) {
      return this.fail(describe(error));
    }
    if (this.closed) return this.inotify.close();
    this.enter("directories");
    await this.reconcile("");
    if (this.mode !== "directories") return;
    if (!this.watches.has("")) return this.fail("the workspace root could not be watched");
    for (const directory of this.externalWanted) this.watchExternal(directory);
  }

  /** The limit now: the configured one, or the watches inotify held when it refused one for want of watches. */
  private limit(): WatchLimit {
    if (this.exhausted && this.exhausted.count < this.configuredLimit.directories)
      return { directories: Math.max(1, this.exhausted.count), source: "exhausted", maxUserWatches: this.configuredLimit.maxUserWatches, code: this.exhausted.code };
    return this.configuredLimit;
  }

  /**
   * Brings the watches beneath `top` in line with the disk and `shouldWatch`: watches each admitted directory that
   * is not watched (or is watched under another inode), as far as the limit allows, and stops watching directories
   * that are gone or refused. Never enters a refused or unwatched directory. Directories it starts watching are
   * added to `added`.
   */
  private async reconcile(top: string, added?: string[], adoption?: Adoption): Promise<void> {
    if (!top) this.unreadable.clear();
    const stack = [top];
    let slice = performance.now();
    while (stack.length) {
      if (this.closed || this.mode !== "directories") return;
      const directory = stack.pop()!;
      this.unreadable.delete(directory);
      const outcome = await this.watchDirectory(directory, adoption);
      if (outcome === "skip" || outcome === "deferred") continue;
      if (outcome === "added") added?.push(directory);
      const watch = this.watches.get(directory);
      if (!watch) continue;
      // Read the directory and compare in one step, so no event is processed in between.
      const children = this.read(directory, () => this.childDirectories(directory));
      if (!children) continue;
      if (watch.children) for (const child of [...watch.children]) if (!children.has(child)) this.unwatchTree(child);
      if (watch.refused) for (const child of [...watch.refused]) if (!children.has(child)) watch.refused.delete(child);
      if (watch.deferred) for (const child of [...watch.deferred]) if (!children.has(child)) this.undefer(watch, child);
      // Highest rank last on the stack: watched first.
      for (const child of this.ranked(children)) stack.push(child);
      if (performance.now() - slice > SLICE_MS) {
        await yieldToEventLoop();
        slice = performance.now();
      }
    }
  }

  /** What `attempt` reads in or of `directory`, or undefined where that is refused. The directory that refuses it is
   * noted then: the first one, going up, that can be looked at itself. Its stats are taken between two attempts, so a
   * change of its rights shows in the second one or in them. */
  private read<T>(directory: string, attempt: () => T | undefined): T | undefined {
    const first = attempt();
    if (first !== undefined) return first;
    let stats = look(this.absolute(directory));
    while (stats === undefined && directory) stats = look(this.absolute((directory = parentOf(directory))));
    const second = attempt();
    if (second !== undefined) return second;
    if (stats) this.unreadable.set(directory, stats);
    // No event says when a directory above the root can be entered again.
    else if (stats === undefined) this.fail("the workspace root cannot be reached");
    return undefined;
  }

  /** An entry's stats: null where nothing is there, undefined where nobody can say. */
  private lookAt(entry: string): fs.Stats | null | undefined {
    return entry ? this.read(parentOf(entry), () => look(this.absolute(entry))) : lstatOrNull(this.root);
  }

  /** Sibling directories, lowest rank first. */
  private ranked(children: Set<string>): Iterable<string> {
    const rank = this.options.rank;
    if (!rank || children.size < 2) return children;
    const ranks = new Map<string, number>();
    let first: number | undefined, differ = false;
    for (const child of children) {
      const value = rank(child);
      ranks.set(child, value);
      if (first === undefined) first = value;
      else if (value !== first) differ = true;
    }
    return differ ? [...children].sort((left, right) => ranks.get(left)! - ranks.get(right)!) : children;
  }

  private async watchDirectory(directory: string, adoption?: Adoption): Promise<"added" | "kept" | "skip" | "deferred"> {
    if (directory && !this.watches.has(parentOf(directory))) return "skip";
    if (directory && !directory.includes("/") && isPlatformRootEntry(directory)) return "skip";
    let admitted: boolean;
    try {
      admitted = await this.options.shouldWatch(directory);
    } catch (error) {
      this.fail(`shouldWatch failed for ${display(directory)}: ${describe(error)}`);
      return "skip";
    }
    if (this.closed || this.mode !== "directories") return "skip";
    const parent = directory ? this.watches.get(parentOf(directory)) : undefined;
    // The parent may have stopped being watched while shouldWatch ran.
    if (directory && !parent) return "skip";
    if (!admitted) {
      if (!parent) {
        this.fail("shouldWatch refused the workspace root");
        return "skip";
      }
      this.unwatchTree(directory);
      this.undefer(parent, directory);
      (parent.refused ??= new Set()).add(directory);
      return "skip";
    }
    parent?.refused?.delete(directory);
    const stats = this.lookAt(directory);
    // What is watched there stays so.
    if (stats === undefined) return "skip";
    if (!stats?.isDirectory()) {
      this.unwatchTree(directory);
      if (parent) this.undefer(parent, directory);
      return "skip";
    }
    const existing = this.watches.get(directory);
    if (existing && existing.dev === stats.dev && existing.ino === stats.ino) return "kept";
    // Replaced: the old watch, and those beneath it, follow the old inode.
    if (existing) this.unwatchTree(directory);
    const onAdoption = !!adoption && (within(directory, adoption.target) || within(adoption.target, directory));
    // An unwatched subtree stays one until it is adopted (or room frees up for it).
    if (parent?.deferred?.has(directory)) {
      if (!onAdoption) return "deferred";
      this.undefer(parent, directory);
    }
    // The limit: past it the directory stays unwatched (the engine scans it), unless an adoption releases a subtree
    // for one on its way.
    while (this.watches.size >= this.limit().directories) {
      const victim = parent && onAdoption ? (adoption!.makeRoom?.(adoption!.target) ?? null) : null;
      if (!victim || within(directory, victim) || within(adoption!.target, victim) || within(victim, adoption!.target) || !this.release(victim))
        return this.defer(parent, directory);
    }
    const wd = this.read(directory, () => {
      const answer = this.inotify!.add(this.absolute(directory), DIRECTORY_MASK);
      return typeof answer === "string" && UNREADABLE_CODES.has(answer) ? undefined : answer;
    });
    if (wd === undefined || typeof wd === "string") {
      if (wd === undefined || SKIPPED_CODES.has(wd)) {
        if (parent) this.undefer(parent, directory);
        return "skip";
      }
      if (EXHAUSTED_CODES.has(wd)) {
        this.exhausted = { count: this.watches.size, code: wd, at: performance.now() };
        return this.defer(parent, directory, `${wd}, ${INOTIFY_LIMIT_HINTS[wd]}`);
      }
      this.fail(`watching ${display(directory)} failed: ${wd}${INOTIFY_LIMIT_HINTS[wd] ? `, ${INOTIFY_LIMIT_HINTS[wd]}` : ""}`);
      return "skip";
    }
    const owner = this.watchedAt.get(wd);
    if (owner !== undefined && owner !== directory) {
      const other = this.watches.get(owner);
      const now = lstatOrNull(this.absolute(owner));
      // The same directory under another live path (a bind mount): that path keeps the watch.
      if (other && now?.isDirectory() && now.dev === other.dev && now.ino === other.ino) {
        this.duplicates.set(directory, owner);
        return this.defer(parent, directory);
      }
      // It moved here: the old path's records go, the watch stays.
      this.unwatchTree(owner, wd);
    }
    this.watches.set(directory, { wd, dev: stats.dev, ino: stats.ino, children: null, refused: null, deferred: null });
    this.watchedAt.set(wd, directory);
    if (parent) (parent.children ??= new Set()).add(directory);
    return "added";
  }

  /** Leaves `directory` unwatched for the limit (the root cannot be). */
  private defer(parent: DirectoryWatch | undefined, directory: string, why?: string): "deferred" | "skip" {
    if (!parent) {
      this.fail(`the workspace root could not be watched${why ? `: ${why}` : ""}`);
      return "skip";
    }
    (parent.deferred ??= new Set()).add(directory);
    if (!this.unwatched.has(directory)) {
      this.unwatched.add(directory);
      this.unwatchedChanged();
    }
    // Watches inotify refused for want of watches are tried again later, and the limit is read again.
    this.scheduleAdopt(this.exhausted ? 0 : LIMIT_RECHECK_MS);
    return "deferred";
  }

  private undefer(parent: DirectoryWatch, directory: string) {
    if (!parent.deferred?.delete(directory)) return;
    if (!parent.deferred.size) parent.deferred = null;
    this.duplicates.delete(directory);
    if (this.unwatched.delete(directory)) this.unwatchedChanged();
  }

  /** How many unwatched subtrees adopting could watch (not duplicates). */
  private adoptable(): number {
    return this.unwatched.size - this.duplicates.size;
  }

  /** The child directories of a watched directory (never symbolic links): undefined where this account may not read
   * it, null where it fails otherwise (it is gone). */
  private childDirectories(directory: string): Set<string> | null | undefined {
    const absolute = this.absolute(directory);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch (error) {
      return UNREADABLE_CODES.has(errorCode(error) ?? "") ? undefined : null;
    }
    const children = new Set<string>();
    for (const entry of entries) {
      const name = entry.name;
      // Bun decodes a name that is not UTF-8 with U+FFFD; such a directory has no workspace path (the walk refuses it).
      if (untyped(entry) || (entry.isDirectory() && name.includes("\uFFFD"))) {
        const stats = look(path.join(absolute, name));
        if (stats === undefined) return undefined;
        if (!stats?.isDirectory()) continue;
      } else if (!entry.isDirectory()) continue;
      if (!directory && isPlatformRootEntry(name)) continue;
      children.add(joinPath(directory, name));
    }
    return children;
  }

  private onInotifyEvents(events: InotifyEvent[]) {
    try {
      if (this.closed || this.mode !== "directories") return;
      for (const event of events) {
        if (event.wd === -1) {
          if (event.mask & IN.Q_OVERFLOW) this.overflowed();
          continue;
        }
        const directory = this.watchedAt.get(event.wd);
        if (directory === undefined) {
          const external = this.externalsAt.get(event.wd);
          if (external) this.onExternalInotify(external, event);
          // Else a watch removed meanwhile: its late events say nothing.
          continue;
        }
        // The watched directory itself was deleted, moved or unmounted, or its watch dropped.
        if (event.mask & SELF) {
          this.selfChecks.add(directory);
          continue;
        }
        if (!event.name) {
          // Its own metadata.
          if (this.unreadable.has(directory)) this.checks.add(directory);
          continue;
        }
        let name: string;
        try {
          name = utf8.decode(event.name);
        } catch {
          // Not UTF-8: no workspace path names it. The engine's scan of its directory reports it.
          if (directory) this.queued.add(directory);
          else this.rescan("an entry in the workspace root has a name that is not UTF-8");
          continue;
        }
        if (!directory && isPlatformRootEntry(name)) continue;
        const entry = joinPath(directory, name);
        // Created, deleted or moved: `inspect` knows whether it names a directory to watch.
        if (event.mask & STRUCTURE) this.checks.add(entry);
        // A child directory's own metadata: a watched one reports its content itself, an unwatched one is scanned. One
        // that couldn't be read may be readable now.
        else if (event.mask & IN.ISDIR) {
          if (this.unreadable.has(entry)) this.checks.add(entry);
        } else this.queued.add(entry);
      }
      this.scheduleFlush();
    } catch (error) {
      this.internalError(error);
    }
  }

  /**
   * Looks at an entry an event named, updates the watches and queues its event: a directory that appeared is
   * watched with its subtree (its event is delivered once that is done), one that is gone or replaced stops being
   * watched. `"event"`: an event created, deleted or moved it (an unchanged watched directory is not reported).
   * `"self"`: the directory's own watch reported its deletion, move or end. `"recheck"`: only a disagreement between
   * the disk and the watches is acted on and reported.
   */
  private inspect(entry: string, mode: "event" | "self" | "recheck") {
    // Its registration reads the disk, delivers its event and rechecks it. A watch that ended meanwhile is none any
    // more: a directory made anew in its place can have its inode, and would count as watched.
    if (this.registering.has(entry)) {
      if (mode === "self") this.unwatchTree(entry);
      return;
    }
    const watch = this.watches.get(entry);
    const stats = this.lookAt(entry);
    if (stats === undefined) {
      // The engine's look at it says why. A watch that ended is none any more, else what is watched there stays so.
      if (mode === "self") this.unwatchTree(entry);
      if (mode !== "recheck") this.queued.add(entry);
      return;
    }
    const isDirectory = !!stats?.isDirectory();
    const same = !!watch && isDirectory && stats!.dev === watch.dev && stats!.ino === watch.ino;
    const unreadable = this.unreadable.get(entry);
    if (!entry) {
      // The root's own watch reported its deletion or move, or the root is not the directory watched.
      if (!same || mode === "self") this.fail("the workspace root was removed or replaced");
      else if (unreadable && !unchanged(stats!, unreadable)) this.resync("the rights of the workspace root changed");
      return;
    }
    if (mode !== "recheck" && (isDirectory || watch)) this.recheckLater(entry);
    if (unreadable && mode !== "self") {
      // Its event was delivered when it was found so.
      if (isDirectory && unchanged(stats!, unreadable)) return;
      this.unreadable.delete(entry);
      // Watched with all that is in it, and its event delivered then.
      if (same) return this.register(entry);
    }
    // Unchanged; its content is reported by its own watch. Its own watch's end means it is watched no more, even
    // where its inode matches (a directory deleted and its inode reused at once, as ext4 does): it is watched again,
    // and its event makes the engine scan it.
    if (same && mode !== "self") return;
    if (watch) {
      this.unwatchTree(entry);
      this.queued.add(entry);
    }
    const parent = this.watches.get(parentOf(entry));
    if (isDirectory && parent && !parent.refused?.has(entry)) {
      // An unwatched subtree stays one: its event makes the engine scan it.
      if (parent.deferred?.has(entry)) {
        if (mode === "event") this.queued.add(entry);
        return;
      }
      return this.register(entry);
    }
    if (!isDirectory && parent) this.undefer(parent, entry);
    if (mode === "event") this.queued.add(entry);
  }

  /** Watches a directory that appeared (or was replaced, or is adopted) with its subtree, then delivers its event
   * (`adopted`: as an adopted subtree's). */
  private register(directory: string, adoption?: Adoption, adopted = false) {
    if (this.registering.has(directory)) return;
    this.queued.delete(directory);
    const done = this.reconcile(directory, undefined, adoption)
      .catch((error) => this.internalError(error))
      .finally(() => {
        this.registering.delete(directory);
        if (this.closed || this.mode !== "directories") return;
        // An adopted subtree left unwatched again (the limit reached meanwhile, inotify out of watches) stays one:
        // the engine's scans of the unwatched subtrees cover it, as before.
        if (!adopted || !this.watches.get(parentOf(directory))?.deferred?.has(directory)) (adopted ? this.queuedAdopted : this.queued).add(directory);
        this.recheckLater(directory);
        this.scheduleFlush();
      });
    this.registering.set(directory, done);
  }

  /** Stops watching `directory` and everything beneath it (an inotify watch `keep` excepted: it moved to another
   * path), and forgets the unwatched subtrees beneath it. */
  private unwatchTree(directory: string, keep?: number) {
    for (const entry of this.unreadable.keys()) if (within(entry, directory)) this.unreadable.delete(entry);
    if (!this.watches.has(directory)) return;
    let unwatchedGone = false;
    const stack = [directory];
    while (stack.length) {
      const current = stack.pop()!;
      const watch = this.watches.get(current);
      if (!watch) continue;
      this.watches.delete(current);
      if (this.watchedAt.get(watch.wd) === current) this.watchedAt.delete(watch.wd);
      if (watch.wd !== keep) this.inotify?.remove(watch.wd);
      if (watch.children) for (const child of watch.children) stack.push(child);
      if (watch.deferred)
        for (const child of watch.deferred) {
          this.duplicates.delete(child);
          unwatchedGone = this.unwatched.delete(child) || unwatchedGone;
        }
      // A duplicate of this directory can be watched now, under its own path.
      if (this.duplicates.size) for (const [duplicate, owner] of this.duplicates) if (owner === current) this.duplicates.delete(duplicate);
    }
    if (directory) this.watches.get(parentOf(directory))?.children?.delete(directory);
    if (unwatchedGone) this.unwatchedChanged();
    // Room may have freed up for unwatched subtrees.
    if (this.adoptable()) this.scheduleAdopt();
  }

  /** The unwatched subtrees changed: the engine hears of it once per turn of the event loop. */
  private unwatchedChanged() {
    if (this.unwatchedNotice || !this.live || this.closed) return;
    this.unwatchedNotice = true;
    setImmediate(() => {
      this.unwatchedNotice = false;
      if (this.closed) return;
      try {
        this.options.onUnwatched?.();
      } catch {}
    });
  }

  /** Gives room that freed up to unwatched subtrees, highest rank first, at most every 30 s (5 minutes after inotify
   * refused a watch for want of watches), and while some stay unwatched reads the limit again every 5 minutes. */
  private scheduleAdopt(after = 0) {
    if (this.closed || this.mode !== "directories" || !this.adoptable()) return;
    const now = performance.now();
    const due = now + Math.max(after, this.lastAdopt + ADOPT_INTERVAL_MS - now, this.exhausted ? this.exhausted.at + EXHAUSTED_RETRY_MS - now : 0, 0);
    if (this.adoptTimer && this.adoptDue <= due) return;
    if (this.adoptTimer) clearTimeout(this.adoptTimer);
    this.adoptDue = due;
    this.adoptTimer = setTimeout(() => {
      this.adoptTimer = null;
      this.adoptDue = Infinity;
      void this.adoptRoom().catch((error) => this.internalError(error));
    }, due - now);
    this.adoptTimer.unref?.();
  }

  private async adoptRoom() {
    if (this.closed || this.mode !== "directories" || !this.adoptable()) return;
    this.lastAdopt = performance.now();
    // An adoption under way uses the room it made: the next turn.
    if (this.adopting) return this.scheduleAdopt();
    this.refreshLimit();
    if (this.exhausted && performance.now() - this.exhausted.at >= EXHAUSTED_RETRY_MS) this.exhausted = null;
    const rank = this.options.rank;
    const roots = this.watches.size < this.limit().directories ? [...this.unwatched].filter((root) => !this.duplicates.has(root)) : [];
    if (rank) roots.sort((left, right) => rank(right) - rank(left));
    for (const root of roots) {
      if (this.closed || this.mode !== "directories" || this.watches.size >= this.limit().directories) break;
      const parent = this.watches.get(parentOf(root));
      if (!parent?.deferred?.has(root)) continue;
      this.undefer(parent, root);
      this.register(root, undefined, true);
      await this.registering.get(root);
    }
    if (this.closed || this.mode !== "directories") return;
    // Still room and more to watch (a subtree gone meanwhile): the next turn. Else the limit is read again later.
    this.scheduleAdopt(this.adoptable() && this.watches.size < this.limit().directories ? 0 : LIMIT_RECHECK_MS);
  }

  /** Reads the default limit again (not one set by `maxDirectories` or `OTTI_WORKSPACE_WATCH_LIMIT`). */
  private refreshLimit() {
    if (this.options.maxDirectories || this.configuredLimit.source === "setting" || this.platform !== "linux") return;
    const next = defaultWatchLimit();
    if (next.directories === this.configuredLimit.directories && next.maxUserWatches === this.configuredLimit.maxUserWatches) return;
    this.configuredLimit = next;
    this.unwatchedChanged();
  }

  private recheckLater(entry: string) {
    this.rechecks.add(entry);
    this.recheckTimer ??= setTimeout(() => this.recheckNow(), RECHECK_DELAY_MS);
  }

  private recheckNow() {
    this.recheckTimer = null;
    try {
      if (this.closed || this.mode !== "directories") return;
      for (const entry of drain(this.rechecks)) this.inspect(entry, "recheck");
      for (const directory of drain(this.externalRechecks)) this.inspectExternal(directory, true);
      this.scheduleFlush();
    } catch (error) {
      this.internalError(error);
    }
  }

  private overflowed() {
    this.lastOverflow = performance.now();
    this.resync("the inotify event queue overflowed and events were lost");
  }

  /** Watches everything again from the root, then asks the engine for a full scan. */
  private resync(reason: string) {
    this.resyncReason ??= reason;
    if (this.resyncing) return;
    this.resyncing = true;
    void (async () => {
      while (this.resyncReason && !this.closed && this.mode === "directories") {
        while (performance.now() - this.lastOverflow < OVERFLOW_SETTLE_MS) await sleep(OVERFLOW_SETTLE_MS);
        const current = this.resyncReason;
        this.resyncReason = null;
        await this.reconcile("");
        if (this.closed || this.mode !== "directories") return;
        for (const directory of this.externalWanted) this.inspectExternal(directory, true);
        this.rescan(current);
      }
    })()
      .catch((error) => this.internalError(error))
      .finally(() => {
        this.resyncing = false;
        this.resyncReason = null;
      });
  }

  // ── macOS ──────────────────────────────────────────────────────────────────

  private async startRecursive() {
    const root = lstatOrNull(this.root);
    if (!root?.isDirectory()) return this.fail("the workspace root is not a directory");
    this.rootName = path.basename(fs.realpathSync(this.root));
    let handle: fs.FSWatcher;
    try {
      handle = fs.watch(this.root, { persistent: false, recursive: true }, (type, name) => this.onRecursiveEvent(handle, type, name));
    } catch (error) {
      return this.fail(`watching the workspace root failed: ${describe(error)}`);
    }
    handle.on("error", (error) => this.onHandleError(handle, error));
    handle.on("close", () => this.onHandleClose(handle));
    this.recursive = handle;
    this.enter("recursive");
    const holder = this.options.externalHolder && path.resolve(this.options.externalHolder);
    if (holder && lstatOrNull(holder)?.isDirectory()) this.watchHolder(holder);
    for (const directory of this.externalWanted) this.watchExternal(directory);
    await this.confirmStream();
  }

  /** The external directories beneath `holder`, by one watch from the start on. Without it, each is watched on its own. */
  private watchHolder(holder: string) {
    const name = path.basename(fs.realpathSync(holder));
    let handle: fs.FSWatcher;
    try {
      handle = fs.watch(holder, { persistent: false, recursive: true }, (_type, entry) => {
        try {
          if (this.closed || this.holder?.handle !== handle) return;
          // As for the root: after it dropped events, FSEvents names the watched directory itself.
          if (typeof entry !== "string" || !entry || entry === name) this.rescan("FSEvents asked for the checkouts' Git directories to be looked at again");
          else this.onHeldEvents(holder, [entry]);
        } catch (error) {
          this.internalError(error);
        }
      });
    } catch {
      return;
    }
    handle.on("error", (error) => this.onHandleError(handle, error));
    handle.on("close", () => this.onHandleClose(handle));
    this.holder = { directory: holder, handle };
  }

  private onRecursiveEvent(handle: fs.FSWatcher, type: string, name: string | null | undefined) {
    try {
      if (this.closed || this.recursive !== handle) return;
      if (typeof name !== "string" || !name) return this.rescan("FSEvents reported a change to the workspace root itself");
      const slash = name.indexOf("/");
      if (this.probe && name.slice(name.lastIndexOf("/") + 1) === this.probe.name) return this.probe.seen();
      if (isPlatformRootEntry(slash < 0 ? name : name.slice(0, slash))) return;
      // FSEvents' notices about the root itself ("must scan subdirectories" after it dropped events) reach Bun's
      // listener named after the root.
      if (name === this.rootName) this.rescan("FSEvents asked for the workspace root to be scanned again");
      this.queued.add(name.normalize("NFC"));
      this.scheduleFlush();
    } catch (error) {
      this.internalError(error);
    }
  }

  /** Writes a probe file into a platform directory until its event arrives: the stream is then running. Fails the
   * watcher when no event arrives within 10 s. */
  private async confirmStream(): Promise<boolean> {
    const directory = this.probeDirectory();
    const name = `.sync-watch-probe-${process.pid}-${randomBytes(6).toString("hex")}`;
    const file = directory && path.join(directory, name);
    let seen = false;
    let wake = () => {};
    const arrived = new Promise<void>((resolve) => (wake = resolve));
    this.probe = { name, seen: () => ((seen = true), wake()) };
    try {
      if (!file) {
        await sleep(PROBE_FALLBACK_MS);
        return true;
      }
      const deadline = Date.now() + PROBE_TIMEOUT_MS;
      while (!seen && !this.closed && this.mode === "recursive" && Date.now() < deadline) {
        try {
          fs.writeFileSync(file, `${Date.now()}\n`, { mode: 0o600 });
        } catch {
          await sleep(PROBE_FALLBACK_MS);
          return true;
        }
        await Promise.race([arrived, sleep(PROBE_INTERVAL_MS)]);
      }
      if (!seen && !this.closed && this.mode === "recursive") this.fail("FSEvents delivered no event for the workspace root within 10 s");
      return seen;
    } finally {
      this.probe = null;
      if (file) fs.rmSync(file, { force: true });
    }
  }

  /** The probe's directory: the configured one, or the root's `.artifact-cache` (created when missing), when it is
   * a real directory inside the root. */
  private probeDirectory(): string | null {
    const directory = path.resolve(this.options.probeDirectory ?? path.join(this.root, ".artifact-cache"));
    const relative = path.relative(this.root, directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    } catch {}
    return lstatOrNull(directory)?.isDirectory() ? directory : null;
  }

  /** After the set of watches changed: wait for the new stream, then ask for a scan of what it may have missed. */
  private restartStream() {
    if (this.probing) {
      this.reprobe = true;
      return;
    }
    this.probing = true;
    void (async () => {
      do {
        this.reprobe = false;
        if (!(await this.confirmStream())) return;
      } while (this.reprobe && !this.closed);
      if (!this.closed && this.mode === "recursive") this.rescan("the FSEvents stream restarted for a changed set of watched directories");
    })()
      .catch((error) => this.internalError(error))
      .finally(() => (this.probing = false));
  }

  // ── Windows ────────────────────────────────────────────────────────────────

  private async startWindows() {
    if (!lstatOrNull(this.root)?.isDirectory()) return this.fail("the workspace root is not a directory");
    if (!(await this.watchWindows(this.root, (events) => this.onWindowsEvents(events)))) return;
    this.enter("recursive");
    const holder = this.options.externalHolder && path.resolve(this.options.externalHolder);
    if (holder && lstatOrNull(holder)?.isDirectory() && !(await this.watchWindows(holder, (events) => this.onHeldEvents(holder, events.map((event) => event.path))))) return;
    for (const directory of this.externalWanted) this.watchExternal(directory);
  }

  /** Watches `directory` with everything beneath it; answers whether it does (else the watcher failed or closed). */
  private async watchWindows(directory: string, onEvents: (events: WindowsWatchEvent[]) => void): Promise<boolean> {
    let watch: WindowsWatch;
    try {
      watch = await WindowsWatch.open(directory, {
        onEvents: (events) => {
          if (this.closed || this.mode === "none") return;
          try {
            onEvents(events);
          } catch (error) {
            this.internalError(error);
          }
        },
        onOverflow: () => this.rescan("more changed at once than Windows keeps for a watcher"),
        onError: (error) => this.fail(`watching ${directory} failed: ${error.message}`),
      });
    } catch (error) {
      this.fail(`watching ${directory} failed: ${describe(error)}`);
      return false;
    }
    // Closed, or failed for another watch, meanwhile.
    if (this.closed || this.error) {
      watch.close();
      return false;
    }
    this.windows.set(directory, watch);
    return true;
  }

  private onWindowsEvents(events: WindowsWatchEvent[]) {
    for (const { path: entry } of events) {
      const parts = entry.split("/");
      if (!entry || isPlatformRootEntry(parts[0]!)) continue;
      const short = entry.includes("~") ? parts.findIndex((part) => SHORT_NAME.test(part)) : -1;
      if (short === 0) this.rescan("Windows named a changed entry of the workspace root by its short name");
      else this.queued.add(short > 0 ? parts.slice(0, short).join("/") : entry);
    }
    this.scheduleFlush();
  }

  /** Windows, macOS: changed entries beneath `base`, passed on where they are about an external directory or an entry of one. */
  private onHeldEvents(base: string, entries: Iterable<string>) {
    for (const entry of entries) {
      const changed = path.join(base, entry).toLowerCase();
      const own = this.externalKeys.get(changed);
      const holder = this.externalKeys.get(path.dirname(changed));
      if (own) this.queuedExternal.add(own);
      else if (holder) this.queuedExternal.add(path.join(holder, path.basename(entry)));
    }
    if (this.queuedExternal.size) this.scheduleFlush();
  }

  /** Windows: an external directory, served by the watch of the directory that holds them all, else by its own. */
  private watchExternalWindows(directory: string, stats: fs.Stats): boolean {
    this.externals.set(directory, { wd: null, handle: null, dev: stats.dev, ino: stats.ino });
    this.externalKeys.set(directory.toLowerCase(), directory);
    const held = [...this.windows.keys()].some((base) => base !== this.root && directory.toLowerCase().startsWith(`${base.toLowerCase()}${path.sep}`));
    if (!held && !this.windows.has(directory)) void this.watchWindows(directory, (events) => this.onHeldEvents(directory, events.map((event) => event.path)));
    return true;
  }

  // ── External directories ───────────────────────────────────────────────────

  /** Watches an external directory; answers whether that takes a new watch. */
  private watchExternal(directory: string): boolean {
    if (this.holder && directory.startsWith(`${this.holder.directory}${path.sep}`)) {
      // Known before it is there: `holder` reports what comes.
      this.externals.set(directory, { wd: null, handle: null, dev: 0, ino: 0 });
      this.externalKeys.set(directory.toLowerCase(), directory);
      return false;
    }
    const stats = lstatOrNull(directory);
    // Not there (yet): the next `setExternal` or rescan watches it.
    if (!stats?.isDirectory()) return false;
    if (this.platform === "win32") return this.watchExternalWindows(directory, stats);
    if (this.mode === "directories") {
      const wd = this.inotify!.add(directory, EXTERNAL_MASK);
      if (typeof wd === "string") {
        if (SKIPPED_CODES.has(wd)) return false;
        this.fail(`watching ${directory} failed: ${wd}${INOTIFY_LIMIT_HINTS[wd] ? `, ${INOTIFY_LIMIT_HINTS[wd]}` : ""}`);
        return false;
      }
      this.externals.set(directory, { wd, handle: null, dev: stats.dev, ino: stats.ino });
      let paths = this.externalsAt.get(wd);
      if (!paths) this.externalsAt.set(wd, (paths = new Set()));
      paths.add(directory);
      return true;
    }
    let handle: fs.FSWatcher;
    try {
      handle = fs.watch(directory, { persistent: false }, (type, name) => this.onExternalEvent(directory, handle, type, name));
    } catch (error) {
      const code = errorCode(error);
      if (code && SKIPPED_CODES.has(code)) return false;
      this.fail(`watching ${directory} failed: ${code && INOTIFY_LIMIT_HINTS[code] ? `${code}, ${INOTIFY_LIMIT_HINTS[code]}` : describe(error)}`);
      return false;
    }
    handle.on("error", (error) => this.onHandleError(handle, error));
    handle.on("close", () => this.onHandleClose(handle));
    this.externals.set(directory, { wd: null, handle, dev: stats.dev, ino: stats.ino });
    return true;
  }

  /** Stops an external directory's watch; answers whether it had one of its own. */
  private unwatchExternal(directory: string): boolean {
    const watch = this.externals.get(directory);
    if (!watch) return false;
    this.externals.delete(directory);
    this.externalKeys.delete(directory.toLowerCase());
    this.windows.get(directory)?.close();
    this.windows.delete(directory);
    if (watch.handle) this.closeHandle(watch.handle);
    if (watch.wd !== null) {
      const paths = this.externalsAt.get(watch.wd);
      paths?.delete(directory);
      // Another path reaches the same directory: its watch stays.
      if (!paths?.size) {
        this.externalsAt.delete(watch.wd);
        this.inotify?.remove(watch.wd);
      }
    }
    return watch.handle !== null || watch.wd !== null;
  }

  /** Linux: an event of an external directory's watch. */
  private onExternalInotify(directories: Set<string>, event: InotifyEvent) {
    for (const directory of directories) {
      if (event.mask & SELF) {
        this.externalChecks.add(directory);
        continue;
      }
      if (!event.name) continue;
      let name: string;
      try {
        name = utf8.decode(event.name);
      } catch {
        this.queuedExternal.add(directory);
        continue;
      }
      this.queuedExternal.add(path.join(directory, name));
    }
  }

  /** macOS: an event of an external directory's `fs.watch`. A change of the stream's watches restarts it, so these
   * are passed on as they come (`setExternal` watches them again). */
  private onExternalEvent(directory: string, handle: fs.FSWatcher, _type: string, name: string | null | undefined) {
    try {
      if (this.closed || this.mode === "none" || !name) return;
      if (this.externals.get(directory)?.handle !== handle) return;
      this.queuedExternal.add(path.join(directory, name));
      this.scheduleFlush();
    } catch (error) {
      this.internalError(error);
    }
  }

  /** Linux: watches an external directory again when it was removed, moved or replaced, and reports it. */
  private inspectExternal(directory: string, recheck: boolean) {
    const watch = this.externals.get(directory);
    const stats = lstatOrNull(directory);
    const same = !!watch && !!stats?.isDirectory() && stats.dev === watch.dev && stats.ino === watch.ino;
    if (!recheck) {
      this.externalRechecks.add(directory);
      this.recheckTimer ??= setTimeout(() => this.recheckNow(), RECHECK_DELAY_MS);
    }
    if (same && recheck) return;
    if (!watch && !stats?.isDirectory()) return;
    this.unwatchExternal(directory);
    if (this.externalWanted.has(directory)) this.watchExternal(directory);
    this.queuedExternal.add(directory);
  }

  // ── Shared ─────────────────────────────────────────────────────────────────

  private absolute(entry: string) {
    return entry ? path.join(this.root, entry) : this.root;
  }

  private enter(mode: WatcherMode) {
    this.mode = mode;
    this.error = null;
    this.since = Date.now();
  }

  private scheduleFlush() {
    if (this.flushScheduled || this.closed) return;
    this.flushScheduled = true;
    setImmediate(() => this.flush());
  }

  private flush() {
    this.flushScheduled = false;
    try {
      if (this.closed) return;
      if (this.mode === "directories") {
        for (const directory of drain(this.selfChecks)) this.inspect(directory, "self");
        for (const entry of drain(this.checks)) this.inspect(entry, "event");
        for (const directory of drain(this.externalChecks)) this.inspectExternal(directory, false);
      }
      const events: WatchEvent[] = [];
      const named = new Set<string>();
      for (const entry of drain(this.queued))
        if (!this.registering.has(entry)) {
          events.push({ path: entry });
          named.add(entry);
        }
      for (const entry of drain(this.queuedAdopted)) if (!this.registering.has(entry) && !named.has(entry)) events.push({ path: entry, adopted: true });
      for (const file of drain(this.queuedExternal)) events.push({ external: file });
      for (let index = 0; index < events.length && !this.closed; index += MAX_BATCH) {
        try {
          this.options.onEvents(events.slice(index, index + MAX_BATCH));
        } catch (error) {
          this.rescan(`the engine failed to take watcher events: ${describe(error)}`);
        }
      }
    } catch (error) {
      this.internalError(error);
    }
  }

  private closeHandle(handle: fs.FSWatcher) {
    this.ownClosed.add(handle);
    try {
      handle.close();
    } catch {}
  }

  private onHandleError(handle: fs.FSWatcher, error: unknown) {
    if (this.ownClosed.has(handle) || this.closed) return;
    this.fail(`${this.mode === "recursive" ? "the FSEvents watcher" : "the watcher"} failed: ${describe(error)}`);
  }

  private onHandleClose(handle: fs.FSWatcher) {
    if (this.ownClosed.has(handle) || this.closed || this.mode === "none") return;
    this.fail("a watch closed by itself");
  }

  private closeAll() {
    // Closing the descriptor drops every inotify watch at once.
    this.inotify?.close();
    this.inotify = null;
    const hadUnwatched = this.unwatched.size > 0;
    this.watches.clear();
    this.watchedAt.clear();
    this.unwatched.clear();
    this.duplicates.clear();
    this.unreadable.clear();
    for (const watch of this.externals.values()) if (watch.handle) this.closeHandle(watch.handle);
    this.externals.clear();
    this.externalsAt.clear();
    this.externalKeys.clear();
    for (const watch of this.windows.values()) watch.close();
    this.windows.clear();
    if (this.recursive) this.closeHandle(this.recursive);
    this.recursive = null;
    if (this.holder) this.closeHandle(this.holder.handle);
    this.holder = null;
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
    if (this.adoptTimer) clearTimeout(this.adoptTimer);
    this.adoptTimer = null;
    this.adoptDue = Infinity;
    for (const set of [this.checks, this.selfChecks, this.rechecks, this.externalChecks, this.externalRechecks, this.queued, this.queuedAdopted, this.queuedExternal]) set.clear();
    if (hadUnwatched) this.unwatchedChanged();
  }

  /** Watching cannot work: close everything, switch to mode "none", and ask for a scan (once started). */
  private fail(reason: string) {
    if (this.closed || (this.mode === "none" && this.error)) return;
    this.closeAll();
    this.mode = "none";
    this.error = reason;
    this.since = Date.now();
    if (this.live) this.rescan(reason);
  }

  private internalError(error: unknown) {
    this.fail(`internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }

  private rescan(reason: string) {
    if (this.closed || !this.live) return;
    try {
      this.options.onRescan(reason);
    } catch {}
  }
}
