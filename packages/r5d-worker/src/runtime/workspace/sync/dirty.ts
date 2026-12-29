/**
 * Dirty paths and settling.
 *
 * A path is marked dirty from one of three sources:
 * - `"watcher"`: a change event (`watcher.ts`). A known path (the engine's
 *   `classify`: in the stat cache or tracked by its checkout's index) is ripe
 *   once it has had no event for the quiet period (500 ms). New, unexplained
 *   content is ripe once its whole scope (`scopeOf`: its checkout root, or
 *   `""` for the workspace root) has had no event for the quiet period, so a
 *   burst is measured as one.
 * - `"tool"`: the worker's own file tools wrote it. Ripe at once.
 * - `"scan"`: the engine's stat scan found it changed. It follows the same
 *   rules without being an event itself: a known path is ripe at once unless
 *   it has an event within the quiet period; new content waits for its scope.
 *
 * `markScan(directory)` asks for a stat scan of a directory (a shell run in
 * that checkout, or the workspace root, ended); the request is ripe at once,
 * and the paths the scan finds changed are marked `"scan"`.
 *
 * A path is held once however often it is marked (an `npm install` marks
 * hundreds of thousands of events). Its scope and its class are decided when
 * it is first marked, and a known path is classified again when it ripens
 * while its scope is busy. Times are the engine's clock in milliseconds; a
 * monotonic one (`performance.now()`) suits, and marks never move backwards
 * in time (an earlier `now` counts as the latest seen).
 */

export type DirtySource = "watcher" | "tool" | "scan";
/** `"known"`: in the stat cache or tracked by its checkout's index. `"new"`: unexplained content. */
export type PathClass = "known" | "new";

export type DirtyPathsOptions = {
  /** The innermost checkout root holding the path (the path itself when it is one), or `""`: the workspace root.
   * Synchronous; asked once per pending path. After the checkouts change, call `rescope()`. */
  scopeOf: (path: string) => string;
  /** Synchronous; asked when a path is first marked, and again for a known path that ripens in a busy scope. */
  classify: (path: string) => PathClass;
  /** The quiet period: 500 ms. */
  quietMs?: number;
  /** Which watcher events keep a scope busy: `"all"` (any change event) or `"new"` (only events
   * for new content, so a known file written continuously, such as a log, cannot hold new content back forever).
   * Default `"all"`. */
  scopeEvents?: "all" | "new";
};

/** What `take` returns: the ripe paths, and the directories to stat-scan. */
export type DirtyTake = { paths: string[]; scans: string[] };

export type DirtyScopeSummary = {
  scope: string;
  /** Known paths waiting for their own quiet period. */
  known: number;
  /** New paths waiting for the scope's quiet period. */
  new: number;
  /** The scope's last event, or null when it has none within the quiet period of the last take. */
  lastEventAt: number | null;
  /** When the scope's next path ripens. */
  ripeAt: number | null;
};

/** For `r5dctl workspace status`. */
export type DirtySummary = {
  /** Paths waiting, ripe ones included. */
  paths: number;
  /** Paths and scans the next `take` returns whatever the time (tool writes, known paths a scan found). */
  immediate: number;
  /** Requested stat scans. */
  scans: string[];
  scopes: DirtyScopeSummary[];
  /** The earliest first mark of a waiting path. */
  oldestMarkAt: number | null;
  nextRipeAt: number | null;
};

/** An unsettled new path: `changedAt` is its last event, or when a scan found it. */
export type UnsettledPath = { path: string; changedAt: number };

type Entry = {
  path: string;
  scope: string;
  kind: PathClass;
  /** The last watcher event, or null. */
  lastEvent: number | null;
  firstMarked: number;
  lastMarked: number;
  where: "immediate" | "known" | "fresh";
};
type Scope = {
  /** Known paths with an event, in the order of their last event: the first ripens first. */
  known: Map<string, Entry>;
  /** New paths. */
  fresh: Map<string, Entry>;
  /** The earliest mark among `fresh`, for a scope without events. */
  freshSince: number;
};

export class DirtyPaths {
  private readonly quietMs: number;
  private readonly scopeEvents: "all" | "new";
  private readonly entries = new Map<string, Entry>();
  private readonly scopes = new Map<string, Scope>();
  /** Each scope's last event, kept while it is within the quiet period or the scope has pending paths. */
  private readonly lastScopeEvent = new Map<string, number>();
  private readonly immediate = new Map<string, Entry>();
  private readonly scans = new Map<string, number>();
  /** The earliest mark among `immediate` and `scans`. */
  private immediateSince: number | null = null;
  /** The latest time seen, so marks stay in order. */
  private clock = -Infinity;

  constructor(private readonly options: DirtyPathsOptions) {
    this.quietMs = options.quietMs ?? 500;
    this.scopeEvents = options.scopeEvents ?? "all";
  }

  /** Paths and scans waiting. */
  get size(): number {
    return this.entries.size + this.scans.size;
  }

  /** The paths and the scans waiting, counted apart, in constant time. */
  counts(): { paths: number; scans: number } {
    return { paths: this.entries.size, scans: this.scans.size };
  }

  mark(path: string, source: DirtySource, now: number): void {
    now = this.tick(now);
    let entry = this.entries.get(path);
    if (!entry) {
      entry = { path, scope: this.options.scopeOf(path), kind: this.options.classify(path), lastEvent: null, firstMarked: now, lastMarked: now, where: "fresh" };
      this.entries.set(path, entry);
      this.place(entry, source === "tool" || (source === "scan" && entry.kind === "known") ? "immediate" : entry.kind === "known" ? "known" : "fresh", now);
      if (source === "watcher") this.event(entry, now);
      return;
    }
    entry.lastMarked = now;
    if (source === "watcher") this.event(entry, now);
    if (entry.where === "immediate") return;
    if (source === "tool" || (source === "scan" && entry.kind === "known" && entry.lastEvent === null)) return this.move(entry, "immediate", now);
    // A known path's next event moves it to the end of its scope's order.
    if (source === "watcher" && entry.where === "known") this.move(entry, "known", now);
  }

  /** Asks for a stat scan of `directory` (`""`: the workspace root), returned by the next `take`. */
  markScan(directory: string, now: number): void {
    now = this.tick(now);
    if (!this.scans.has(directory)) this.scans.set(directory, now);
    this.immediateSince = Math.min(this.immediateSince ?? now, now);
  }

  /** Withdraws the request for a stat scan of `directory`: whether there was one. */
  takeScan(directory: string): boolean {
    const asked = this.scans.delete(directory);
    if (!this.scans.size && !this.immediate.size) this.immediateSince = null;
    return asked;
  }

  /** Removes and returns what is ripe at `now`. */
  take(now: number): DirtyTake {
    now = this.tick(now);
    const paths: string[] = [];
    for (const entry of this.immediate.values()) {
      this.entries.delete(entry.path);
      paths.push(entry.path);
    }
    this.immediate.clear();
    for (const [name, scope] of this.scopes) {
      const quiet = now >= this.quietAt(name);
      // Known paths ripen one by one, oldest event first. (With every event counting for its scope, a quiet scope
      // has no known path within its quiet period.)
      for (const entry of scope.known.values()) {
        if (entry.lastEvent! + this.quietMs > now) break;
        scope.known.delete(entry.path);
        if (!quiet && this.options.classify(entry.path) === "new") {
          // No longer known (its file left the index or the stat cache): it waits with the new content.
          entry.kind = "new";
          this.place(entry, "fresh", now);
          continue;
        }
        this.entries.delete(entry.path);
        paths.push(entry.path);
      }
      if (quiet) {
        for (const entry of scope.fresh.values()) {
          this.entries.delete(entry.path);
          paths.push(entry.path);
        }
        scope.fresh.clear();
      }
      if (!scope.known.size && !scope.fresh.size) this.scopes.delete(name);
    }
    const scans = [...this.scans.keys()];
    this.scans.clear();
    this.immediateSince = null;
    for (const [name, at] of this.lastScopeEvent) if (at + this.quietMs <= now && !this.scopes.has(name)) this.lastScopeEvent.delete(name);
    return { paths, scans };
  }

  /** Removes and returns everything waiting, settled or not: the `sync`
   * action takes what the disk holds now. */
  takeAll(now: number): DirtyTake {
    now = this.tick(now);
    const paths = [...this.entries.keys()];
    this.entries.clear();
    this.immediate.clear();
    this.scopes.clear();
    const scans = [...this.scans.keys()];
    this.scans.clear();
    this.immediateSince = null;
    for (const [name, at] of this.lastScopeEvent) if (at + this.quietMs <= now) this.lastScopeEvent.delete(name);
    return { paths, scans };
  }

  /** Everything waiting, settled or not, left waiting: a remediation's
   * recheck reads what a confirmation would take. */
  peekAll(): DirtyTake {
    return { paths: [...this.entries.keys()], scans: [...this.scans.keys()] };
  }

  /** Asks `classify` again for a waiting path whose class may have changed
   * (a write the engine thought its own turned out to be someone else's):
   * it moves between its scope's known and new paths. */
  reclassify(path: string, now: number): void {
    now = this.tick(now);
    const entry = this.entries.get(path);
    if (!entry || entry.where === "immediate") return;
    const kind = this.options.classify(path);
    if (kind === entry.kind) return;
    entry.kind = kind;
    // A known path ripens on its own quiet, which needs an event; without one it is ripe now.
    this.move(entry, kind === "new" ? "fresh" : entry.lastEvent === null ? "immediate" : "known", now);
  }

  /** Makes every path waiting in `scope` (its checkout root, `""` the
   * workspace root's own scope) ripe at once: a run in that scope ended, so
   * what it wrote settled. Other scopes' paths, a checkout's inside the
   * root's run included, keep waiting for their own quiet. */
  promote(scope: string, now: number): void {
    now = this.tick(now);
    for (const entry of [...this.entries.values()]) if (entry.where !== "immediate" && entry.scope === scope) this.move(entry, "immediate", now);
  }

  /** When the next path or scan ripens (possibly already past: take now), or null when nothing waits. */
  nextRipeAt(): number | null {
    if (this.immediateSince !== null) return this.immediateSince;
    let next = Infinity;
    for (const [name, scope] of this.scopes) next = Math.min(next, this.ripeAt(name, scope));
    return next === Infinity ? null : next;
  }

  /** Scopes with unsettled new content. */
  unsettledScopes(): string[] {
    return [...this.scopes].filter(([, scope]) => scope.fresh.size).map(([name]) => name);
  }

  /** The new paths of `scope` waiting for it to settle, so the engine can measure a burst before it settles. */
  unsettled(scope: string): UnsettledPath[] {
    return [...(this.scopes.get(scope)?.fresh.values() ?? [])].map((entry) => ({ path: entry.path, changedAt: entry.lastMarked }));
  }

  /** Every path waiting, in every scope and class, ripe or not: where the
   * engine looks for the old paths of a move whose new paths it measures
   * first (`moves.ts`). */
  waiting(): string[] {
    return [...this.entries.keys()];
  }

  pending(): DirtySummary {
    let oldest = Infinity;
    for (const entry of this.entries.values()) oldest = Math.min(oldest, entry.firstMarked);
    for (const at of this.scans.values()) oldest = Math.min(oldest, at);
    const scopes = [...this.scopes].map(([name, scope]) => ({
      scope: name,
      known: scope.known.size,
      new: scope.fresh.size,
      lastEventAt: this.lastScopeEvent.get(name) ?? null,
      ripeAt: this.ripeAt(name, scope),
    }));
    return {
      paths: this.entries.size,
      immediate: this.immediate.size,
      scans: [...this.scans.keys()],
      scopes,
      oldestMarkAt: oldest === Infinity ? null : oldest,
      nextRipeAt: this.nextRipeAt(),
    };
  }

  /** Forgets `directory` and everything beneath it (`""`: everything): a subtree the engine deleted or reset. */
  clear(directory: string): void {
    const inside = (path: string) => !directory || path === directory || path.startsWith(`${directory}/`);
    for (const entry of [...this.entries.values()]) if (inside(entry.path)) this.drop(entry);
    for (const scan of [...this.scans.keys()]) if (inside(scan)) this.scans.delete(scan);
    for (const name of [...this.lastScopeEvent.keys()]) if (inside(name)) this.lastScopeEvent.delete(name);
    if (!this.immediate.size && !this.scans.size) this.immediateSince = null;
  }

  /** The checkouts changed: asks `scopeOf` again for every waiting path. */
  rescope(): void {
    const waiting = [...this.scopes.values()].flatMap((scope) => [...scope.known.values(), ...scope.fresh.values()]);
    waiting.sort((left, right) => (left.lastEvent ?? -Infinity) - (right.lastEvent ?? -Infinity));
    this.scopes.clear();
    for (const entry of this.immediate.values()) entry.scope = this.options.scopeOf(entry.path);
    for (const entry of waiting) {
      entry.scope = this.options.scopeOf(entry.path);
      this.place(entry, entry.where, entry.firstMarked);
      if (entry.lastEvent !== null && (this.scopeEvents === "all" || entry.kind === "new")) this.touch(entry.scope, entry.lastEvent);
    }
  }

  private tick(now: number) {
    if (now > this.clock) this.clock = now;
    return this.clock;
  }

  /** A watcher event for a pending path: its own time, and its scope's. */
  private event(entry: Entry, now: number) {
    entry.lastEvent = now;
    if (this.scopeEvents === "all" || entry.kind === "new") this.touch(entry.scope, now);
  }

  private touch(scope: string, at: number) {
    if (at > (this.lastScopeEvent.get(scope) ?? -Infinity)) this.lastScopeEvent.set(scope, at);
  }

  private quietAt(scope: string) {
    return (this.lastScopeEvent.get(scope) ?? -Infinity) + this.quietMs;
  }

  private ripeAt(name: string, scope: Scope) {
    let ripe = Infinity;
    const first = scope.known.values().next().value;
    if (first) ripe = first.lastEvent! + this.quietMs;
    if (scope.fresh.size) ripe = Math.min(ripe, Math.max(this.quietAt(name), scope.freshSince));
    return ripe;
  }

  private scope(name: string): Scope {
    let scope = this.scopes.get(name);
    if (!scope) this.scopes.set(name, (scope = { known: new Map(), fresh: new Map(), freshSince: Infinity }));
    return scope;
  }

  private place(entry: Entry, where: Entry["where"], now: number) {
    entry.where = where;
    if (where === "immediate") {
      this.immediate.set(entry.path, entry);
      this.immediateSince = Math.min(this.immediateSince ?? now, now);
      return;
    }
    const scope = this.scope(entry.scope);
    if (where === "known") scope.known.set(entry.path, entry);
    else {
      scope.freshSince = scope.fresh.size ? Math.min(scope.freshSince, now) : now;
      scope.fresh.set(entry.path, entry);
    }
  }

  private unplace(entry: Entry) {
    if (entry.where === "immediate") return void this.immediate.delete(entry.path);
    const scope = this.scopes.get(entry.scope);
    if (!scope) return;
    if (entry.where === "known") scope.known.delete(entry.path);
    else scope.fresh.delete(entry.path);
    if (!scope.known.size && !scope.fresh.size) this.scopes.delete(entry.scope);
  }

  private move(entry: Entry, where: Entry["where"], now: number) {
    this.unplace(entry);
    this.place(entry, where, now);
  }

  /** Removes a pending path; returns it. */
  private drop(entry: Entry): string {
    this.unplace(entry);
    this.entries.delete(entry.path);
    return entry.path;
  }
}
