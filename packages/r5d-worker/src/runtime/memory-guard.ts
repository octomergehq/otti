import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { HostMemory } from "../host-memory";
import { RunMeter, type MeasuredRun, type RunMemory, type RunsMemory } from "./run-memory";

/**
 * Keeps a machine usable when its memory runs out: the keeper ends the agent's
 * command that uses the most, before the machine freezes, and the command's
 * output says why.
 *
 * Without it nothing does. Two commands can each be fine alone and too much
 * together, and neither agent can know: one looks how much is free, and the
 * other starts a moment later. Linux then keeps dropping and reading back the
 * pages of running programs instead of ending one, so the machine stands still
 * for as long as they run, the worker included, and everything on it is lost
 * once someone restarts it.
 *
 * What it never touches: a person's terminals, and anything a keeper does not
 * run, such as containers or the person's own programs. It ends nothing when
 * the agents' commands together hold too little to help.
 *
 * It runs on a thread of its own (`memory-guard-thread.ts`, `watchMemory`),
 * which only reads what the kernel keeps in memory and sends signals. The
 * keeper's own thread also writes to the disk, and the disk is busy swapping
 * just then: measured on a slow one, that thread stood still for up to 9 s,
 * this one for 3 as a rule.
 */

const MIB = 1024 * 1024, GIB = 1024 * MIB;
/** Memory is almost gone below this share of all of it, at least and at most
 * the sizes below: a small machine still needs some, and a large one is not
 * short with a few percent left. */
const RESERVE_SHARE = 0.05, RESERVE_MIN = 128 * MIB, RESERVE_MAX = GIB;
/** macOS counts only wired and compressed memory as used, and starts to swap
 * long before this much is left: below it, swapping no longer keeps up. */
const MACOS_RESERVE_SHARE = 0.15;
/** Swap is no way out any more once less than this share of it is free: what
 * is left of a small one is gone in a second or two. */
const SWAP_LEFT_SHARE = 0.4;
/** While memory is almost gone, programs waited for it this long within the
 * last ten seconds: what they use no longer fits, and the machine is busy
 * swapping it out and in, however much swap is left. (Waiting starts within a
 * second then, for about half of the time.) Moving what nobody uses out of the
 * way, once, takes less, and so does a machine that gets by with little. */
const STALLED_FOR_MS = 1_500, WAITS_WITHIN_MS = 10_000;
/** The machine stands still for want of memory: it is short (SHORT_SHARE), and
 * all programs waited for it at once for this long within the last ten
 * seconds. What it calls available is no help then: much of it is the code
 * and the files of the programs that run, which the kernel drops and they
 * read back at once. A large machine without swap stood still that way for
 * ten minutes with 3 of 62 GB available, 9 s of every ten. A small one took a
 * quarter of a minute for an answer at 4.5 s of ten, and 3 s at 3. */
const STOPPED_FOR_MS = 4_000;
/** Where the system does not say how long its programs wait, memory must have
 * been almost gone for this long. */
const LOW_FOR_MS = 3_000;
/** Agents hear that memory is short, on their commands' results, below this
 * share of it: the same 10 % from which people see it marked. Nothing is said
 * above it: a result repeats what it says at every later step. */
const SHORT_SHARE = 0.1;
/** The memory is looked at again before a command could have taken what is
 * left, at this much a second: more than one gets as a rule. So a machine with
 * plenty is looked at once a second, and one with little twenty times. Without
 * swap, as in most containers with a memory limit, a second is too long: past
 * the limit the kernel kills at once, often everything in the container, the
 * worker too. */
const FASTEST = 4 * GIB, LOOK_MIN_MS = 50, LOOK_MAX_MS = 1_000;
/** Little is left below this many times the reserve. What the commands hold is
 * measured from then on this often, and less where measuring takes longer than
 * this share of the time, so that it is known when one must end. */
const LITTLE = 3, MEASURE_MS = 1_000, MEASURE_SHARE = 0.05;
/** A measurement counts when one must end for this many times as long as it
 * took, where measuring is this quick: what the commands hold may change fast.
 * Elsewhere it counts for this long: on a machine that swaps or stands still,
 * or with thousands of processes, measuring takes longer than they change. */
const MEASURED_FOR_TIMES = 10, QUICK_MS = 50, MEASURED_FOR_MS = 2_500;
/** How long a command that is ended for its memory has to shut down before
 * SIGKILL: it takes more memory until it is gone. Without swap it has less,
 * once under this share of the reserve is left. */
export const MEMORY_STOP_GRACE_MS = 1_000;
const GRACE_SHARE = 0.5;
/** How long the memory of a command that was ended gets to come back before
 * another one is ended, and how long one that does not go is waited for. */
const SETTLE_MS = 1_500, STUCK_MS = 10_000;

/** How much must stay free on a machine with `totalBytes`. */
const reserve = (totalBytes: number) => Math.min(RESERVE_MAX, Math.max(RESERVE_MIN, totalBytes * RESERVE_SHARE));

/** Whether memory is almost gone. Swap may still help then (`beyondHelp`). */
export function memoryAlmostGone(memory: HostMemory): boolean {
  if (memory.critical !== null) return memory.critical && memory.availableBytes < memory.totalBytes * MACOS_RESERVE_SHARE;
  return memory.availableBytes < reserve(memory.totalBytes);
}
/** Whether a machine whose memory has been almost gone for `lowMs`, and for
 * which programs waited for `waitedMs` lately (null where it doesn't say),
 * won't get over it by itself. */
function beyondHelp({ swap }: HostMemory, lowMs: number, waitedMs: number | null): boolean {
  if (swap && (swap.totalBytes === 0 || swap.freeBytes < swap.totalBytes * SWAP_LEFT_SHARE)) return true;
  return waitedMs === null ? lowMs >= LOW_FOR_MS : waitedMs >= STALLED_FOR_MS;
}

/** Whether memory is short enough that an agent should know before it starts
 * more work on the machine. */
export function memoryShort(memory: HostMemory): boolean {
  return memory.availableBytes < memory.totalBytes * SHORT_SHARE || memoryAlmostGone(memory);
}

/** "4.8 GB", "410 MB". */
function size(bytes: number): string {
  return bytes >= 1000 * MIB ? `${(bytes / GIB).toFixed(1)} GB` : `${Math.round(bytes / MIB)} MB`;
}
/** "0.3 of 7.7 GB left", and once little of the swap is left too, "0.3 of 7.7 GB left, and 0.5 of 2.0 GB of swap". */
function left({ totalBytes, availableBytes, swap }: HostMemory): string {
  const of = (free: number, total: number) => `${(free / GIB).toFixed(1)} of ${(total / GIB).toFixed(1)} GB`;
  const little = swap !== null && swap.totalBytes > 0 && swap.freeBytes < swap.totalBytes * SWAP_LEFT_SHARE;
  return `${of(availableBytes, totalBytes)} left${little ? `, and ${of(swap.freeBytes, swap.totalBytes)} of swap` : ""}`;
}

/** Why a command was ended, as the last line of its output. `stopped`: the
 * machine stood still, though it called more memory available. */
export function memoryEndText(memory: HostMemory, usedBytes: number, stopped: boolean): string {
  return `This command was ended: memory was running out on this machine (${left(memory)}${stopped ? ", and all programs waited for it" : ""}), and it used the most of the agents' commands here, ${size(usedBytes)}. Run it where more memory is free, or make it use less.`;
}

export type MemoryGuardHost = {
  /** This machine's memory now (`readHostMemory`). */
  read(): HostMemory | null;
  /** The commands of agents that run and are not ending. */
  runs(): MeasuredRun[];
  /** Ends one of them at once. */
  end(id: string, how: { memory: HostMemory; used: RunMemory; stopped: boolean }): void;
  /** Whether a command it ended still has processes. */
  ending(): boolean;
  /** Kills what is left of that command, before its time to shut down is over. */
  kill(): void;
  log(line: string): void;
};

export class MemoryGuard {
  private nextAt = 0;
  /** Since when memory has been almost gone; null while it is not. */
  private since: number | null = null;
  /** Since when the machine won't get over it by itself; null while it may. */
  private beyondSince: number | null = null;
  /** How long programs had waited for memory at each look while it is short,
   * for WAITS_WITHIN_MS back, and since a command was ended for it. */
  private waits: { at: number; stalledMs: number; stoppedMs: number }[] = [];
  private readonly meter = new RunMeter();
  /** What the commands held when they were last measured. */
  private measured: ({ at: number } & RunsMemory) | null = null;
  /** How long it took to measure them last, with looking for new processes and without. */
  private readonly tookMs = { look: 0, again: 0 };
  private endedAt = Number.NEGATIVE_INFINITY;
  /** The log said that nothing can be ended this time. */
  private helpless = false;

  constructor(private readonly host: MemoryGuardHost) {}

  /** How long until it looks again, in milliseconds. */
  nextIn(now: number): number {
    return Math.max(0, this.nextAt - now);
  }

  /** Looks at the memory when it is time to, and ends a command when it must.
   * `now` is monotonic (`performance.now()`). */
  check(now: number): void {
    if (now < this.nextAt) return;
    const memory = this.host.read();
    this.nextAt = now + (memory ? Math.min(LOOK_MAX_MS, Math.max(LOOK_MIN_MS, (memory.availableBytes / FASTEST) * 1000)) : LOOK_MAX_MS);
    const noSwap = memory?.swap?.totalBytes === 0;
    if (memory && noSwap && memory.availableBytes < reserve(memory.totalBytes) * GRACE_SHARE && this.host.ending()) this.host.kill();
    if (!memory || !memoryShort(memory)) {
      this.since = this.beyondSince = null;
      this.waits = [];
      this.helpless = false;
      if (memory && memory.availableBytes < LITTLE * reserve(memory.totalBytes)) this.measureNow(now, true);
      return;
    }
    const waited = this.waited(now, memory), stopped = waited !== null && waited.stoppedMs >= STOPPED_FOR_MS;
    this.since = memoryAlmostGone(memory) ? (this.since ?? now) : null;
    if (!stopped && (this.since === null || !beyondHelp(memory, now - this.since, waited?.stalledMs ?? null))) {
      this.beyondSince = null;
      // New processes are looked for only while there is memory: that opens
      // files, which waits once there is none.
      this.measureNow(now, this.since === null && (waited?.stalledMs ?? 0) < STALLED_FOR_MS);
      return;
    }
    this.beyondSince ??= now;
    if (now - this.endedAt < (this.host.ending() ? STUCK_MS : SETTLE_MS)) return;
    // Gone since the last look, or without swap: the commands may have new
    // processes that took it, and finding them does not wait yet.
    const look = this.since === now || (noSwap && this.tookMs.look < QUICK_MS);
    const measured = this.measure(now, look ? MEASURED_FOR_TIMES * this.tookMs.look : MEASURED_FOR_MS, look);
    if (!measured) return;
    let id: string | undefined, used: RunMemory = { bytes: 0, groups: [] }, total = 0;
    for (const run of this.host.runs()) {
      const held = measured.runs.get(run.id);
      if (!held) continue;
      total += held.bytes;
      if (held.bytes > used.bytes) [id, used] = [run.id, held];
    }
    if (id === undefined || total < reserve(memory.totalBytes)) {
      if (!this.helpless) this.host.log(`memory is running out (${left(memory)}), but the agents' commands here hold only ${size(total)} of it: none is ended`);
      this.helpless = true;
      return;
    }
    if (now - this.beyondSince < patience(used.bytes, measured.other, memory.totalBytes, noSwap && !stopped)) return;
    this.endedAt = now;
    this.measured = this.beyondSince = null;
    // What was waited until now says nothing of the machine without it.
    this.waits = [];
    this.host.log(`memory is running out (${left(memory)}${stopped ? ", and all programs wait for it" : ""}): ending the agent's command that uses the most, ${size(used.bytes)} (${id})`);
    this.host.end(id, { memory, used, stopped });
  }

  /** How long programs waited for memory lately, by the system's counts of it
   * now; null where it gives none. */
  private waited(now: number, { stalledMs, stoppedMs }: HostMemory): { stalledMs: number; stoppedMs: number } | null {
    if (stalledMs === null || stoppedMs === null) return null;
    this.waits.push({ at: now, stalledMs, stoppedMs });
    // The oldest kept is the last from before the window: the time in which
    // this thread stood still itself counts too.
    while (this.waits.length > 1 && this.waits[1]!.at <= now - WAITS_WITHIN_MS) this.waits.shift();
    const first = this.waits[0]!;
    return { stalledMs: stalledMs - first.stalledMs, stoppedMs: stoppedMs - first.stoppedMs };
  }

  /** Measures the commands now and then, for when one must end. */
  private measureNow(now: number, look: boolean): void {
    this.measure(now, Math.max(MEASURE_MS, this.tookMs[look ? "look" : "again"] / MEASURE_SHARE), look);
  }
  /** What the commands hold, read again when the last reading is older than
   * `maxAge`; with `look`, their new processes too. */
  private measure(now: number, maxAge: number, look: boolean): RunsMemory | null {
    if (!this.measured || now - this.measured.at >= maxAge) {
      const started = performance.now(), measured = this.meter.measure(this.host.runs(), look);
      this.tookMs[look ? "look" : "again"] = performance.now() - started;
      this.measured = measured && { at: now, ...measured };
    }
    return this.measured;
  }
}

/** How long a guard waits before it ends its largest command, which holds
 * `bytes`. Several keepers may watch one machine: one from before an update,
 * for as long as its commands run, or another worker's. The one with the
 * largest command goes first, and the others then find memory again: they
 * leave it the time to end it. That is longer on a machine that swaps or
 * stands still (not `brisk`): it held up a guard's thread for up to 6 s, and a
 * command that was ended took up to 6 s more to be gone. Where the others'
 * commands are not known (`other`), a guard waits longer the less of the
 * memory its own holds; one that holds half of it is the largest. */
function patience(bytes: number, other: number | null, totalBytes: number, brisk: boolean): number {
  if (other !== null) return bytes >= other ? 0 : brisk ? 1_000 : 12_000;
  const share = bytes / totalBytes;
  return share >= 0.5 ? 0 : share >= 0.25 ? 1_000 : share >= 0.1 ? 2_000 : 3_000;
}

/** What the keeper tells the guard's thread, and what it hears from it. */
export type GuardedRuns = { runs: MeasuredRun[]; ending: boolean };
export type GuardNews = { ended: string; why: string } | { log: string };

/** The guard's thread ships in the same form as this module: `.ts` from
 * source, `.mjs` in the package. */
const THREAD_ENTRYPOINT = new URL(`./memory-guard-thread${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url);

/** Ends every process of the groups, as a signal does. */
export function signalGroups(groups: readonly number[], signal: NodeJS.Signals): void {
  for (const group of groups) {
    try {
      process.kill(-group, signal);
    } catch {
      // Gone already.
    }
  }
}

export type MemoryWatch = {
  /** The commands that may be ended now, and whether one that was ended still
   * has processes. Called several times a second. */
  update(state: GuardedRuns): void;
  close(): void;
};

/**
 * Watches this machine's memory for a keeper on a thread of its own. That
 * thread ends a command by itself and tells it (`ended`, with the last line of
 * its output), before the signal: the keeper settles the run, and knows why it
 * ends when it sees it exit. Where the thread can't run, or `read` stands in
 * for the machine's memory, the keeper's own thread watches, each time it
 * calls `update`.
 */
export function watchMemory(keeper: { ended(id: string, why: string): void; log(line: string): void; read?: () => HostMemory | null; fallback: () => HostMemory | null }): MemoryWatch {
  let state: GuardedRuns = { runs: [], ending: false }, told = "", thread: Worker | null = null, guard: MemoryGuard | null = null;
  const watchHere = (read: () => HostMemory | null) => {
    let groups: readonly number[] = [];
    guard = new MemoryGuard({
      read,
      runs: () => state.runs,
      ending: () => state.ending,
      end: (id, { memory, used, stopped }) => {
        keeper.ended(id, memoryEndText(memory, used.bytes, stopped));
        signalGroups((groups = used.groups), "SIGTERM");
      },
      kill: () => signalGroups(groups, "SIGKILL"),
      log: keeper.log,
    });
  };
  if (keeper.read) watchHere(keeper.read);
  else {
    thread = new Worker(THREAD_ENTRYPOINT);
    thread.unref();
    thread.on("message", (news: GuardNews) => ("log" in news ? keeper.log(news.log) : keeper.ended(news.ended, news.why)));
    thread.on("error", (error) => {
      if (!thread) return;
      thread = null;
      keeper.log(`the thread that watches this machine's memory failed (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}): the keeper watches it itself`);
      watchHere(keeper.fallback);
    });
  }
  return {
    update(next) {
      state = next;
      if (guard) return next.runs.length ? guard.check(performance.now()) : undefined;
      // Told only what changed: most of the time nothing does.
      const key = `${next.ending} ${next.runs.map((run) => run.id).join(" ")}`;
      if (key === told) return;
      told = key;
      thread?.postMessage(next satisfies GuardedRuns);
    },
    close() {
      const running = thread;
      thread = null;
      void running?.terminate();
    },
  };
}
