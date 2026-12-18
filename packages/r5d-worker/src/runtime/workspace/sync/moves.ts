/**
 * Moved content. The large-content rule (`checks.ts`)
 * counts the files a publication or a burst adds that are new at their path
 * and that no checkout tracks. A file moved or renamed within the workspace
 * is new at its path, but its content is not new: it left a path the base
 * holds (a departure). Objects are content-addressed, so storage holds it
 * already, and every worker deletes the old path as it writes the new one.
 *
 * So an arrival (a file the rule would count) counts for nothing where the
 * same blob departs from another path. Each departure explains one arrival:
 * a move or a rename counts for nothing, and a copy counts as new content
 * (it adds its bytes to every worker's disk). Arrivals take departures in
 * `pairingOrder`: renamed files first, then untracked files, then tracked
 * ones (which count for nothing either way).
 *
 * The two halves of a move can reach different cycles. The old path is a
 * known path, which settles on its own quiet; the new one is new content,
 * which waits for its scope's quiet (`dirty.ts`); and a shell run's end
 * settles only its own scope's paths (a move between a checkout and the
 * workspace root settles one half first). So departures are found in three
 * places:
 * - the measured diff: the base holds the blob at a path that the result
 *   no longer holds it at (both halves in one cycle);
 * - the dirty paths still waiting: a path the stat cache recorded with the
 *   base's blob that is gone from disk (the new path settled first);
 * - this ledger: the departures seen lately, kept for `DEPARTURE_WINDOW_MS`
 *   after they were last seen, so a move whose old path's deletion was
 *   published first is paired too.
 *
 * An arrival that a departure explains claims it (`claim`: the arrival's
 * path). A claim holds while that path still holds the blob, so a retried
 * or confirmed cycle pairs the same arrival again, and no other arrival
 * (a later copy) can use it; a claim whose arrival is gone frees the
 * departure, unless that arrival left as a departure of its own, which then
 * stands for the content instead (a chain of moves is one piece of content).
 * A departure whose path holds its blob again (moved back)
 * explains nothing else: it is dropped, unless the arrival is at that path
 * (its deletion was published, and its content came back). The ledger lives
 * in memory: a restart forgets it, and a move whose halves a restart
 * separates counts as new content.
 */

/** A file of the base that left its path: its blob, and the stat data that
 * this worker's stat cache recorded for it with that blob (a rename keeps
 * the inode, the size and the modification time). */
export type Departure = { path: string; id: string; size?: number; ino?: string; mtime?: string };
/** A departure the ledger keeps: when it was last seen, and the arrival
 * that claimed it. */
export type RememberedDeparture = Departure & { seenAt: number; claim: string | null };

/** How long a departure is kept after it was last seen: long past the
 * settling of a move's other half, a cycle's retries and storage's busy
 * waits. */
export const DEPARTURE_WINDOW_MS = 10 * 60_000;
/** The ledger's bound: the oldest departures go first past it. */
export const DEPARTURE_ENTRIES = 100_000;

/** What `explain` asks of the engine about a remembered departure. */
export type DepartureChecks = {
  /** The departure still stands: its path no longer holds its blob. */
  departed(entry: RememberedDeparture): Promise<boolean>;
  /** Its claim still holds: the arrival that claimed it holds its blob. */
  held(entry: RememberedDeparture): Promise<boolean>;
};

const keyOf = (departure: Departure) => `${departure.path}\0${departure.id}`;

/** The departures this worker saw lately, by path and blob. */
export class DepartureLedger {
  /** Oldest seen first: `observe` moves a departure seen again to the end. */
  private readonly entries = new Map<string, RememberedDeparture>();
  private readonly byId = new Map<string, Set<RememberedDeparture>>();
  constructor(private readonly options: { windowMs?: number; maxEntries?: number } = {}) {}

  get size(): number {
    return this.entries.size;
  }

  /** Records departures seen at `now`. One seen again keeps its claim. A
   * departure from the path that claimed another (the moved file moved on,
   * or was deleted) carries that content from now on: the departure it
   * claimed is spent, so a chain of moves is one piece of content, never
   * one more for each step. */
  observe(departures: Iterable<Departure>, now: number): void {
    for (const departure of departures) {
      const key = keyOf(departure);
      for (const entry of [...(this.byId.get(departure.id) ?? [])]) if (entry.claim === departure.path && keyOf(entry) !== key) this.drop(entry);
      const known = this.entries.get(key);
      if (known) {
        this.entries.delete(key);
        known.seenAt = now;
        if (departure.size !== undefined) Object.assign(known, { size: departure.size, ino: departure.ino, mtime: departure.mtime });
        this.entries.set(key, known);
        continue;
      }
      const entry: RememberedDeparture = { ...departure, seenAt: now, claim: null };
      this.entries.set(key, entry);
      let same = this.byId.get(entry.id);
      if (!same) this.byId.set(entry.id, (same = new Set()));
      same.add(entry);
    }
    const limit = this.options.maxEntries ?? DEPARTURE_ENTRIES;
    for (const entry of this.entries.values()) {
      if (this.entries.size <= limit) break;
      this.drop(entry);
    }
  }

  /** Forgets the departures not seen within the window: an unclaimed one,
   * and a claimed one once `settled` says its arrival no longer needs it
   * (published, or gone). */
  async prune(now: number, settled: (entry: RememberedDeparture) => Promise<boolean>): Promise<void> {
    const windowMs = this.options.windowMs ?? DEPARTURE_WINDOW_MS;
    for (const entry of [...this.entries.values()]) {
      if (now - entry.seenAt <= windowMs) break;
      if (entry.claim === null || (await settled(entry))) this.drop(entry);
    }
  }

  /** Every remembered departure, oldest seen first. */
  remembered(): IterableIterator<RememberedDeparture> {
    return this.entries.values();
  }

  /**
   * The arrivals (in their order) that remembered departures of their blob
   * explain, one departure each. An arrival takes the departure it claimed
   * before, else one nobody's claim holds, and claims it. A departure that
   * no longer stands is dropped.
   */
  async explain(arrivals: ReadonlyArray<{ path: string; id: string }>, checks: DepartureChecks): Promise<Set<string>> {
    const explained = new Set<string>();
    const used = new Set<RememberedDeparture>();
    const take = async (arrival: { path: string; id: string }, eligible: (entry: RememberedDeparture) => Promise<boolean>) => {
      for (const entry of [...(this.byId.get(arrival.id) ?? [])]) {
        if (used.has(entry) || !(await eligible(entry))) continue;
        // An arrival at the departure's own path is its content back there.
        if (entry.path !== arrival.path && !(await checks.departed(entry))) {
          this.drop(entry);
          continue;
        }
        entry.claim = arrival.path;
        used.add(entry);
        explained.add(arrival.path);
        return;
      }
    };
    // A retried or confirmed cycle pairs an arrival as it did before.
    for (const arrival of arrivals) await take(arrival, async (entry) => entry.claim === arrival.path);
    for (const arrival of arrivals)
      if (!explained.has(arrival.path)) await take(arrival, async (entry) => entry.claim === null || entry.claim === arrival.path || !(await checks.held(entry)));
    return explained;
  }

  /** Forgets the departures at `directory` and beneath it (`""`:
   * everything): a subtree the engine removed or reset. */
  clear(directory: string): void {
    for (const entry of [...this.entries.values()])
      if (!directory || entry.path === directory || entry.path.startsWith(`${directory}/`)) this.drop(entry);
  }

  private drop(entry: RememberedDeparture) {
    this.entries.delete(keyOf(entry));
    const same = this.byId.get(entry.id);
    same?.delete(entry);
    if (same && !same.size) this.byId.delete(entry.id);
  }
}

/** The arrivals (in their order) that departures of the same blob explain,
 * one departure each: a measure that looks at one diff alone (a carry). */
export function pairMoves(arrivals: ReadonlyArray<{ path: string; id: string }>, departures: readonly Departure[]): Set<string> {
  const left = new Map<string, number>();
  for (const departure of departures) left.set(departure.id, (left.get(departure.id) ?? 0) + 1);
  const moved = new Set<string>();
  for (const arrival of arrivals) {
    const count = left.get(arrival.id) ?? 0;
    if (!count) continue;
    left.set(arrival.id, count - 1);
    moved.add(arrival.path);
  }
  return moved;
}

/**
 * Arrivals in the order they take departures: a renamed file first (its
 * inode is one in `inodes`, a departed file's), so where a file moved and
 * was copied too, the copy is what is left over; then untracked files; then
 * tracked ones, which count for nothing either way but take part, so that
 * their departure explains no other file (`git mv a b`, then an untracked
 * copy of `b`, counts the copy).
 */
export function pairingOrder<T extends { ino?: string; tracked?: boolean }>(arrivals: readonly T[], inodes: ReadonlySet<string>): T[] {
  const rank = (file: T) => (file.ino !== undefined && inodes.has(file.ino) ? 0 : file.tracked ? 2 : 1);
  return [...arrivals].sort((left, right) => rank(left) - rank(right));
}

/** A file or link of a burst as the disk holds it now. */
export type BurstFile = { path: string; size: number; ino: string; mtime: string; regular: boolean };

/**
 * The files of a burst (unsettled new content, read only by `lstat`) whose
 * content departed from another path, one departure each: a rename keeps
 * the file, so its inode, size and modification time are those the stat
 * cache recorded at the old path; otherwise (`cp` then `rm`, a tool that
 * writes a new file) a regular file whose size is a departure's is hashed
 * (`hash`: its blob id, null when it cannot be read) and compared.
 */
export async function burstMoves(files: readonly BurstFile[], departures: readonly Departure[], hash: (path: string, size: number) => Promise<string | null>): Promise<Set<string>> {
  const used = new Set<Departure>();
  const byStat = new Map<string, Departure[]>();
  const bySize = new Map<number, Departure[]>();
  const add = <K>(map: Map<K, Departure[]>, key: K, departure: Departure) => {
    const list = map.get(key);
    if (list) list.push(departure);
    else map.set(key, [departure]);
  };
  for (const departure of departures) {
    if (departure.size === undefined) continue;
    add(bySize, departure.size, departure);
    if (departure.ino !== undefined && departure.mtime !== undefined) add(byStat, `${departure.ino}\0${departure.size}\0${departure.mtime}`, departure);
  }
  const moved = new Set<string>();
  const rest: BurstFile[] = [];
  for (const file of files) {
    const departure = byStat.get(`${file.ino}\0${file.size}\0${file.mtime}`)?.find((candidate) => !used.has(candidate));
    if (!departure) {
      rest.push(file);
      continue;
    }
    used.add(departure);
    moved.add(file.path);
  }
  for (const file of rest) {
    if (!file.regular) continue;
    const same = bySize.get(file.size)?.filter((candidate) => !used.has(candidate));
    if (!same?.length) continue;
    const id = await hash(file.path, file.size);
    const departure = id === null ? undefined : same.find((candidate) => candidate.id === id);
    if (!departure) continue;
    used.add(departure);
    moved.add(file.path);
  }
  return moved;
}
