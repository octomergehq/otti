import { createHash, timingSafeEqual } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { realpathSync, writeFileSync, lstatSync, readFileSync, closeSync } from "node:fs";
import { basename, join } from "node:path";
import { windowsCloseHandle, windowsExitCode, windowsOpenProcess, type WindowsHandle } from "@ricsam/r5d-api/windows-native";
import { PtySession } from "./pty";
import { shellSpawnArguments } from "./shell-command";
import { jobHostArgument } from "./job-host";
import { readHostMemory, type HostMemory } from "../host-memory";
import type { MeasuredRun } from "./run-memory";
import { MEMORY_STOP_GRACE_MS, memoryShort, watchMemory, type MemoryWatch } from "./memory-guard";
import { closeRunJob, createRunJob, JOB_HOST_ENTRYPOINT, reopenRunJob, runJobActive, runJobProcesses, terminateRunJob, type RunJob } from "./windows-jobs";
import {
  canonicalJson,
  negotiateProtocol,
  operationPayloadHash,
  OwnershipFence,
  type RuntimeHello,
} from "@ricsam/r5d-api/runtime-protocol";
import {
  hostProcessEpoch,
  isPosixProcessGroupRunning,
  isProcessSessionRunning,
  listSessionMembers,
  processStartTicks,
  terminateProcessSession,
  terminateProcessTree,
  type KillableSubprocess,
} from "../process-tree";
import {
  DISK_BUSY_CODE,
  ExecutorConfig,
  ExecutorCredential,
  ExecutorError,
  ExecutorRequest,
  EXECUTOR_CAPABILITY,
  EXECUTOR_CAPACITY_CAPABILITY,
  EXECUTOR_DISCARD_CAPABILITY,
  EXECUTOR_END_TIME_CAPABILITY,
  EXECUTOR_LAST_KNOWN_END_CAPABILITY,
  EXECUTOR_LIFETIME_CAPABILITY,
  EXECUTOR_MEMORY_GUARD_CAPABILITY,
  EXECUTOR_UNWAITED_STORE_CAPABILITY,
  EXECUTOR_NUL_INPUT_CAPABILITY,
  EXECUTOR_OUTPUT_BATCHED_CAPABILITY,
  EXECUTOR_OUTPUT_ORDER_CAPABILITY,
  EXECUTOR_PIPE_TERMINAL_CAPABILITY,
  EXECUTOR_PTY_CAPABILITY,
  EXECUTOR_RELEASE_CAPABILITY,
  EXECUTOR_START_CREDENTIALS_CAPABILITY,
  EXECUTOR_STORE_RECOVERY_CAPABILITY,
  EXECUTOR_STREAM_CAPABILITY,
  EXECUTOR_TERMINAL_CAPABILITY,
  EXECUTOR_WINDOWS_SHELLS_CAPABILITY,
  KEEPER_STORE_FAILED_MESSAGE,
  OUT_OF_MEMORY_REASON,
  PROCESS_STOP_GRACE_MS,
  PRODUCT_CREDENTIAL_ID,
  STREAM_CHUNK_BYTES,
  ShellPayload,
  type ActionReceipt,
  type DiscardResult,
  type ExecutorStatus,
  type KeeperFacts,
  type PollResult,
  type Principal,
  type ReleaseResult,
  type ResolvedConfig,
  type RunEnd,
  type RunIdentity,
  type RunReceipt,
  type StopReason,
  type StreamRead,
  type StreamSink,
  type SubscribeResult,
} from "./protocol";
import { ExecutorStore, openPrivateFile, outputCounts, privateDirectory, removeEntries, storeFailureCode, type OutputChunk, type OutputCounts, type OutputWrite } from "./storage";
import { continueHeld, heldBytes, heldEnds, heldTail, type HeldOutput } from "./held-output";
import { compactSqliteStore, describeSqliteCompaction, type SqliteCompactionLimits } from "./sqlite-compaction";
import { diskIsSlow } from "./store-log";
import { WaitingStart } from "./waiting-start";
import { AdapterGrantRegistry, digest } from "./releases/grants";
import { underCwdRoot } from "./cwd-roots";
import { hostEnvironment, mergeEnvironment } from "./host-environment";

const windows = process.platform === "win32";

type ActiveRun = {
  receipt: RunReceipt;
  child?: ChildProcessWithoutNullStreams;
  pty?: PtySession;
  process: KillableSubprocess;
  /** On Windows: the run's job, which holds every process
   * of the run (`windows-jobs.ts`), and a handle to its job host that reads
   * the host's exit code, all 32 bits of it. */
  job?: RunJob;
  exitHandle?: WindowsHandle;
  secrets: string;
  timer?: ReturnType<typeof setTimeout>;
  /** A terminal: a PTY (the person's own shell) or a run started as a
   * terminal without one. It has no lifetime limit while a client is
   * attached and is hung up once none has been for `terminalHangupMs`. */
  terminal: boolean;
  /** Monotonic time a client was last seen attached: admission, a live
   * subscription opening or closing, an `attach` poll, input. */
  attachedAt: number;
  finishing?: Promise<void>;
  cancelled: boolean;
  exited: boolean;
  /** When its process exited: the run's end, once it settled (`endOf`). What
   * it left running, and its last output, may take some seconds more. */
  endedAt?: string;
  outputClosed: Promise<void>;
  outputSealed?: boolean;
  /** Its processes could not be confirmed stopped: its receipt is
   * `unknown` (`process_cleanup_uncertain`) and it holds its slot until
   * they are gone or it is released. */
  cleanupPending?: boolean;
  /** The receipt's reason before its cleanup became uncertain (why it was
   * ending), restored once it settles. */
  cleanupReason?: string | null;
  /** A check whether a run whose cleanup was uncertain has ended is in flight. */
  checkingCleanup?: boolean;
  /** Another attempt to stop such a run, in flight. */
  cleanupRetry?: Promise<void>;
  /** Monotonic time its last attempt to stop it ended, and its last check
   * whether the processes it left after its leader exited are gone. */
  cleanupTriedAt?: number;
  cleanupCheckedAt?: number;
  /** Output its pipes or terminal delivered that is not written yet
   * (`flushOutput`), in the order it arrived, and its size. */
  pending: OutputChunk[];
  pendingBytes: number;
  /** Its output is not read until what waits is written: a command that
   * prints faster than the keeper writes waits for it, as does one that prints
   * while the store takes nothing. `pausedAt`: since when. */
  paused?: boolean;
  pausedAt?: number;
  /** How much of it may wait before that: OUTPUT_PAUSE_BYTES, and more once it
   * ends (`readOn`). */
  outputLimit: number;
  /** The start of its process (`processStartTicks`), until it is recorded
   * with its host (`record`). */
  startTicks?: number;
  unrecordedHost?: boolean;
  /** The store did not take its receipt as it is now (`record`). */
  unrecorded?: boolean;
  /** It ended by itself, and that waits for the disk: until then it is told to
   * run (`settleFinishedRun`). */
  settling?: boolean;
  /** It is ended because memory ran out (`endForMemory`): why, as the last
   * line of its output. */
  memoryEnd?: string;
  /** Its stderr ends in the middle of a line, as far as this keeper read it. */
  openLine?: boolean;
};
type Lane = RunReceipt["lane"];
/** How long a cancellation's reply waits for its run to settle, outside the
 * ordered request queue. Most processes exit at once on their stop signal, so
 * the caller's next poll already sees the final receipt; one that takes its
 * grace period is answered without holding up anything else. */
const CANCEL_REPLY_WAIT_MS = 2_000;
/** How long after one attempt to stop a run whose cleanup was uncertain its
 * keeper tries again: the stop signal, `PROCESS_STOP_GRACE_MS`, then
 * SIGKILL, to whatever remains of it. A stop asked for meanwhile tries at once. */
const CLEANUP_RETRY_MS = 30_000;
/** How often such a run whose leader exited is checked for the processes it
 * left: each check lists the run's session. */
const LATE_CLEANUP_CHECK_MS = 1_000;
/** A gap this long between two ticks of the executor's own timer means the
 * executor itself was suspended (a sleeping machine, a stop signal): its
 * worker gets a fresh `workerGoneMs` to reach it again. */
const SUSPENDED_GAP_MS = 5_000;
/**
 * Output is written in batches (`flushOutput`): what every run delivered
 * since the last batch, at most this often while output keeps coming, in one
 * transaction. A run that prints in a burst costs a few writes, never one
 * per chunk.
 */
const OUTPUT_FLUSH_INTERVAL_MS = 20;
/** The most bytes one batch writes; the rest waits for the next. */
const OUTPUT_FLUSH_MAX_BYTES = 8 * 1024 * 1024;
/** A run's pipes stop being read once this much of its output waits to be
 * written, and are read again once less than `OUTPUT_RESUME_BYTES` does: the
 * command waits for the keeper, as for a slow terminal. */
const OUTPUT_PAUSE_BYTES = 4 * 1024 * 1024;
const OUTPUT_RESUME_BYTES = 1024 * 1024;
/** How often written output is made durable (`syncOutput`), off the keeper's
 * thread. */
const OUTPUT_SYNC_MS = 2_000;
/** How often the keeper notes that what it runs still runs (`noteRunning`):
 * the end of a run that goes down with it is known to about this. */
const RUNNING_NOTE_MS = 10_000;
/** How often a store that failed is tried again (`recoverStore`). */
const STORE_RETRY_MS = 1_000;
/** How long a run's end waits for the disk: first for its output, then for the
 * receipt that counts it. */
const END_DISK_WAIT_MS = 5_000;
/** Waits for `done`, however it ends, but not past `until` (monotonic). */
async function waitUntil(until: number, done: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    done.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, until - performance.now()));
    }),
  ]);
  clearTimeout(timer);
}
/** How long `status.runs`, a count of every receipt, may be: the worker asks
 * for status every few seconds, and a store may hold hundreds of thousands of
 * receipts. Admissions and forgetting discards keep it current meanwhile. */
const RUN_COUNT_MAX_AGE_MS = 60_000;
/** The store returns the pages of rows discards deleted to the file system
 * at most this often, once at least `minFreeBytes` and half of it are free
 * and at most `maxLiveBytes` are rows: `VACUUM` copies the live rows while it
 * holds the keeper's thread (about 11 ms per MiB), so a store of more rows
 * keeps its free pages for new rows until discards bring it below. */
const STORE_COMPACTION_INTERVAL_MS = 10 * 60_000;
const STORE_COMPACTION: SqliteCompactionLimits = { minFreeBytes: 64 * 1024 * 1024, maxLiveBytes: 8 * 1024 * 1024 };
/** One live observer of a PTY's durable stdout, pumped from the store so a
 * replay and the live tail are the same bytes at the same offsets. */
type Subscriber = { operationId: string; offset: number; sink: StreamSink; pumping: boolean; dirty: boolean; closed: boolean };
export const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");
/** A stream's read for a poll that asked for it from `asked` but read it from
 * `offset` (a tail the keeper cut): `offset` names where it starts whenever
 * that is not where the poll asked, as for a read from before the oldest
 * byte kept. */
const readFromAsked = (read: StreamRead, offset: number, asked: number): StreamRead => {
  const { offset: start = offset, ...rest } = read;
  return start === asked ? rest : { ...rest, offset: start };
};
/** What the process owning an executor adds to it. The standalone daemon has
 * none; a personal keeper process reports its identity, is told about every
 * authenticated contact and may be stopped by its controller over the socket. */
export type HostExecutorHooks = {
  /** Reported as `status.keeper`. */
  keeper?: KeeperFacts;
  /** Every authenticated request, whichever principal and whatever its outcome. */
  contact?(principal: Principal): void;
  /** Accepts the controller's `shutdown`. Called on a later turn than the one
   * resolving the reply, so the transport has written the reply first. */
  shutdown?(): void;
  /** The owning process's log, for what the executor did by itself (a
   * compaction of its store). Nothing is logged without it. */
  log?(line: string): void;
  /** Reads this machine's memory in place of `readHostMemory`. */
  memory?(): HostMemory | null;
};

/** A start that was recorded and whose processes have not started yet, since
 * the disk doesn't have the record. */
class Launch extends WaitingStart<StopReason | "executor_shutdown"> {
  /** What becomes of it, which the start is answered with. */
  receipt!: Promise<RunReceipt>;
  /** Somebody was told that it was accepted (`poll`): then it leaves a receipt,
   * whatever becomes of it. */
  told = false;
  constructor(readonly lane: Lane) {
    super();
  }
}

/** Resource owner, never instantiated in a replaceable adapter. No legacy worker singleton imports. */
export class HostExecutor {
  readonly config: ResolvedConfig;
  readonly store: ExecutorStore;
  private readonly adapters: AdapterGrantRegistry;
  readonly hello: RuntimeHello;
  private readonly active = new Map<string, ActiveRun>();
  /** Runs that ended while the store failed: what they printed last, or how
   * they ended, waits to be saved (`recoverStore`). They hold no slot, and are
   * read from here meanwhile. */
  private readonly unsaved = new Map<string, ActiveRun>();
  /** Starts whose record waits for the disk. Nothing of them runs yet, and
   * each has its slot. */
  private readonly launching = new Map<string, Launch>();
  /** Nothing runs or is about to, and nothing that ran waits to be saved. */
  get idle() { return !this.running && this.unsaved.size === 0; }
  /** Whether a command or terminal still runs, or is about to. */
  get running() { return this.active.size > 0 || this.launching.size > 0; }
  private readonly subscribers = new Map<StreamSink, Subscriber>();
  private readonly leaseTimer: ReturnType<typeof setInterval>;
  private closing = false;
  /** Why the store takes no writes, since when, and when it was last tried
   * (monotonic); null while it works. Meanwhile nothing starts, what runs goes
   * on, and what the store did not take waits in memory: `storeFailed`,
   * `recoverStore`. */
  private storeFailure: { code: string; since: number; triedAt: number } | null = null;
  /** `recoverStore` tries the store: until it does, nothing is written while
   * the store fails, since each write may keep the keeper's thread waiting (a
   * lock another process holds, a disk that hangs). */
  private recovering = false;
  /** Rows of starts that began nothing, which the store did not delete yet. */
  private readonly withdrawn = new Set<string>();
  /** The executor authority. Read once from the store, which expires what it
   * recorded whenever it opens; a renewal counts from here, so that a store
   * that takes no writes ends no lease. */
  private lease: { fence: OwnershipFence; validUntil: number } | null;
  private serial: Promise<unknown> = Promise.resolve();
  /** What this host's processes share until it restarts (`hostProcessEpoch`). */
  private readonly epoch: string | null;
  /** Monotonic time of the last authenticated request (any principal): the
   * worker process asks for status every few seconds while it lives. */
  private lastContact = performance.now();
  private lastTick = performance.now();
  /** Settles what a previous keeper left unfinished on this host. */
  readonly reconciled: Promise<void>;
  /** The pass over unresolved runs this keeper holds no process handle for
   * (`reconcileOrphans`) in flight, the checks of single ones, and when the
   * last pass ended (monotonic). */
  private orphanPass?: Promise<void>;
  private readonly orphanChecks = new Map<string, Promise<void>>();
  private orphansCheckedAt = performance.now();
  /** When the runs were last noted as running (monotonic). */
  private runningNotedAt = performance.now();
  /** Runs whose output waits to be written, the next batch's timer and when
   * the last batch was written (monotonic). */
  private readonly outputQueue = new Set<ActiveRun>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private lastFlushAt = 0;
  /** Output files written since they were last made durable, with the run
   * that wrote each, and whether the output directory's entries changed. */
  private readonly unsynced = new Map<string, string>();
  private directoryUnsynced = false;
  /** The pass that makes them durable, in flight, and its timer. */
  private syncing?: Promise<void>;
  private readonly syncTimer: ReturnType<typeof setInterval>;
  /** The last pass failed, which the log said once. */
  private syncFailing = false;
  /** The store is closed: nothing is written any more. */
  private storeClosed = false;
  /** How many receipts the store holds, and when it was counted
   * (monotonic): `status.runs`. */
  private runCount: { value: number; at: number } | null = null;
  /** A discard deleted rows since the store was last compacted, when that
   * was (monotonic), and whether a deferred compaction was logged. */
  private compactionDue = false;
  private compactedAt = Number.NEGATIVE_INFINITY;
  private readonly compactionLog: { deferred?: boolean } = {};
  /** Ends an agent's command before this machine runs out of memory. */
  private readonly memoryWatch: MemoryWatch;

  constructor(
    config: ExecutorConfig,
    /** Whether this keeper opens terminals: node-pty loads in its helper
     * (`daemon.ts`). Without it, PTY admission is refused. */
    private readonly nativePty = false,
    private readonly hooks: HostExecutorHooks = {},
  ) {
    this.config = ExecutorConfig.parse(config);
    this.epoch = hostProcessEpoch();
    this.store = new ExecutorStore(this.config.stateDir, this.config.installationId, this.config.workerId, this.epoch, (error) => this.storeFailed(error));
    try {
      this.adapters = new AdapterGrantRegistry(this.store.db, this.config);
      const row = this.store.db.query("SELECT fence, valid_until FROM authority WHERE id=1").get() as { fence: string; valid_until: number } | null;
      this.lease = row ? { fence: OwnershipFence.parse(JSON.parse(row.fence)), validUntil: row.valid_until } : null;
    } catch (error) {
      this.store.close();
      throw error;
    }
    this.hello = {
      installationId: this.config.installationId,
      instanceId: this.config.instanceId,
      releaseId: this.config.releaseId,
      role: "executor",
      protocol: { min: 1, max: 1 },
      capabilities: [
        EXECUTOR_CAPABILITY,
        EXECUTOR_STREAM_CAPABILITY,
        EXECUTOR_TERMINAL_CAPABILITY,
        EXECUTOR_CAPACITY_CAPABILITY,
        EXECUTOR_LIFETIME_CAPABILITY,
        EXECUTOR_PIPE_TERMINAL_CAPABILITY,
        EXECUTOR_NUL_INPUT_CAPABILITY,
        EXECUTOR_RELEASE_CAPABILITY,
        EXECUTOR_OUTPUT_ORDER_CAPABILITY,
        EXECUTOR_OUTPUT_BATCHED_CAPABILITY,
        EXECUTOR_DISCARD_CAPABILITY,
        EXECUTOR_STORE_RECOVERY_CAPABILITY,
        EXECUTOR_END_TIME_CAPABILITY,
        EXECUTOR_LAST_KNOWN_END_CAPABILITY,
        EXECUTOR_START_CREDENTIALS_CAPABILITY,
        EXECUTOR_MEMORY_GUARD_CAPABILITY,
        EXECUTOR_UNWAITED_STORE_CAPABILITY,
        ...(windows ? [EXECUTOR_WINDOWS_SHELLS_CAPABILITY] : []),
        ...(nativePty ? [EXECUTOR_PTY_CAPABILITY] : []),
      ],
    };
    this.memoryWatch = watchMemory({
      ended: (id, why) => this.endForMemory(id, why),
      log: (line) => this.hooks.log?.(line),
      ...(hooks.memory ? { read: () => hooks.memory!() } : {}),
      fallback: readHostMemory,
    });
    this.leaseTimer = setInterval(() => {
      const now = performance.now();
      if (now - this.lastTick > SUSPENDED_GAP_MS) this.lastContact = now;
      this.lastTick = now;
      this.watchMemory();
      // A run whose processes could not be confirmed stopped is
      // checked for its last processes once its leader exited, and stopped
      // again every CLEANUP_RETRY_MS, through this keeper's own process
      // handle. It settles once they are gone.
      for (const run of this.active.values()) {
        if (!run.cleanupPending || run.cleanupRetry || run.checkingCleanup) continue;
        if (now - (run.cleanupTriedAt ?? 0) >= CLEANUP_RETRY_MS) void this.retryCleanup(run);
        else if (run.exited && now - (run.cleanupCheckedAt ?? 0) >= LATE_CLEANUP_CHECK_MS) void this.settleLateCleanup(run);
      }
      // So are the unresolved runs it holds no handle for, as often.
      if (!this.orphanPass && now - this.orphansCheckedAt >= CLEANUP_RETRY_MS) void this.reconcileOrphans();
      this.hangUpUnattachedTerminals();
      if (this.storeFailure && now - this.storeFailure.triedAt >= STORE_RETRY_MS) this.recoverStore();
      if (now - this.runningNotedAt >= RUNNING_NOTE_MS) this.noteRunning();
      // What discards deleted goes back to the file system, now and then, which
      // waits for the disk in the thread.
      if (this.compactionDue && !this.storeFailure && !diskIsSlow() && now - this.compactedAt >= STORE_COMPACTION_INTERVAL_MS) this.compactStore();
      // A lapsed authority ends no run: the worker cannot reach its
      // server, and polls and stops are admitted again once it renews. A run
      // ends when the worker process itself is gone: it stopped contacting
      // this executor, which kept running meanwhile.
      if (this.active.size && now - this.lastContact >= this.config.workerGoneMs)
        for (const run of this.active.values()) void this.finish(run, true, "worker_gone").catch(() => {});
    }, 100);
    this.leaseTimer.unref();
    this.syncTimer = setInterval(() => void this.syncOutput(), OUTPUT_SYNC_MS);
    this.syncTimer.unref();
    this.reconciled = this.reconcileOrphans();
  }
  /**
   * The store did not take a write: its disk is full, say, or its files can't
   * be written. Nothing new starts until it works again (`degraded`), since a
   * start is recorded first. What runs goes on: its output waits in memory and
   * is read from there (`heldOutput`), its receipt counts as it is here, and
   * both are saved once the store takes them (`recoverStore`).
   */
  private storeFailed(error: unknown): void {
    const code = storeFailureCode(error);
    if (this.storeFailure) {
      this.storeFailure.code = code;
      return;
    }
    this.storeFailure = { code, since: Date.now(), triedAt: performance.now() };
    this.hooks.log?.(`the store takes no writes (${code}): running commands go on and what they print waits in memory, but no new command starts until it works again`);
  }
  /**
   * Notes that what this keeper runs still runs: a run that goes down with the
   * keeper or the machine, so that nobody sees it end, ended then as far as
   * anyone knows. One whose own process exited already, while what it left
   * running is being stopped, ended when it did.
   */
  private noteRunning(): void {
    this.runningNotedAt = performance.now();
    if (!this.active.size || this.storeFailure) return;
    const now = new Date().toISOString();
    try {
      this.store.noteRunning([...this.active.values()].map((run) => [run.receipt.operationId, run.endedAt ?? now] as const));
    } catch {
      // How well the end of such a run would be known is all that depends on
      // it: the next note is as good, and a store that takes nothing is found
      // out by what has to be saved.
    }
  }
  /** Whether the store is written to now (`recovering`). */
  private get writing(): boolean {
    return !this.storeFailure || this.recovering;
  }
  /**
   * Tries a store that failed again, every STORE_RETRY_MS and before a start
   * is refused for it: whether it takes writes at all (`ExecutorStore.probe`),
   * then what waits to be saved, a run's output before its receipt. Answers
   * whether the store works.
   */
  private recoverStore(): boolean {
    const failure = this.storeFailure;
    if (!failure || this.storeClosed) return !failure;
    const waiting = this.outputQueue.size, ended = this.unsaved.size;
    this.recovering = true;
    try {
      this.store.probe();
      this.adapters.save();
      for (const operationId of this.withdrawn) {
        this.store.withdraw(operationId);
        this.withdrawn.delete(operationId);
      }
      for (const run of this.active.values()) if (!this.flushOutput(run) || (run.unrecorded && !this.record(run))) return false;
      for (const run of this.unsaved.values()) {
        if (!this.saveEnd(run)) return false;
        this.unsaved.delete(run.receipt.operationId);
      }
    } catch (error) {
      this.storeFailed(error);
      return false;
    } finally {
      this.recovering = false;
      failure.triedAt = performance.now();
    }
    this.storeFailure = null;
    this.hooks.log?.(`the store works again after ${Math.max(1, Math.round((Date.now() - failure.since) / 1000))} s: new commands start again${waiting ? `; the output of ${waiting} command(s) that waited is saved` : ""}${ended ? `; so is how ${ended} of them ended` : ""}`);
    return true;
  }
  /** Records a run's receipt as it is and, the first time, its leader's start
   * (a keeper that restarts later knows it by that). It doesn't wait for the
   * disk. What the store does not take waits for it. Answers whether it took
   * it. */
  private record(run: ActiveRun): boolean {
    run.unrecorded = true;
    if (!this.writing) return false;
    try {
      this.store.unwaited(() => {
        if (run.unrecordedHost && run.receipt.state === "running") return this.store.started(run.receipt, run.startTicks);
        if (run.unrecordedHost) this.store.recordHost(run.receipt.operationId, this.epoch, run.startTicks);
        this.store.put(run.receipt, run.endedAt);
      });
      run.unrecordedHost = false;
      run.unrecorded = false;
      return true;
    } catch (error) {
      this.storeFailed(error);
      return false;
    }
  }
  /** A run whose process cleanup was uncertain settles once its processes
   * are gone after all: its session (a terminal: its process group). Only
   * this keeper's own handle on its leader tells that the leader exited. */
  private async settleLateCleanup(run: ActiveRun): Promise<void> {
    run.checkingCleanup = true;
    try {
      const pid = run.process.pid;
      if (run.job) {
        if (runJobActive(run.job)) return;
      } else if (pid) {
        const running = run.pty ? isPosixProcessGroupRunning(pid) : ((await isProcessSessionRunning(pid)) ?? isPosixProcessGroupRunning(pid));
        if (running) return;
      }
      this.settleCleanup(run);
    } catch {
      /* Failed inspection is not proof of cleanup. */
    } finally {
      run.checkingCleanup = false;
      run.cleanupCheckedAt = performance.now();
    }
  }
  /** Settles a run whose cleanup was uncertain, now that its processes are
   * gone: it ends as it was ending, with the reason it had then. */
  private settleCleanup(run: ActiveRun): void {
    if (!run.cleanupPending) return;
    run.cleanupPending = false;
    run.receipt.reason = run.cleanupReason ?? null;
    run.finishing = this.settleFinishedRun(run).catch((error) => this.storeFailed(error));
  }
  /** Records that a run's processes could not be confirmed stopped: its
   * receipt becomes `unknown` (`process_cleanup_uncertain`, the failure in
   * `cleanupError`) and the run keeps its slot until they are gone. */
  private cleanupUncertain(run: ActiveRun, error: unknown): void {
    if (!run.cleanupPending) {
      run.cleanupReason = run.receipt.reason;
      run.cleanupPending = true;
    }
    run.cleanupTriedAt = performance.now();
    run.receipt.state = "unknown";
    run.receipt.stdinClosed = true;
    run.receipt.reason = "process_cleanup_uncertain";
    run.receipt.cleanupError = error instanceof Error ? error.message.slice(0, 500) : "Process cleanup failed";
    run.receipt.cleanupFailures = (run.receipt.cleanupFailures ?? 0) + 1;
    this.record(run);
    this.notify(run.receipt.operationId);
  }
  /** Tries again to stop a run whose processes could not be confirmed
   * stopped, as its first stop did: the stop signal, the grace
   * period, then SIGKILL, to whatever remains of it. It settles once they are
   * gone; a failure is its latest `cleanupError`. One attempt at a time. */
  private retryCleanup(run: ActiveRun): Promise<void> {
    run.cleanupRetry ??= (async () => {
      try {
        await this.terminate(run);
      } catch (error) {
        if (run.cleanupPending) this.cleanupUncertain(run, error);
        return;
      }
      this.settleCleanup(run);
    })()
      .catch((error) => this.storeFailed(error))
      .finally(() => {
        run.cleanupTriedAt = performance.now();
        run.cleanupRetry = undefined;
      });
    return run.cleanupRetry;
  }
  /** Whether this keeper can tell what became of an unresolved run it holds
   * no process handle for: on Linux, where a process's start tells a reused
   * pid from the run's own leader, for a run whose leader started on this
   * host since it last restarted; on Windows, for a run of this boot, by its
   * job's name (`windows-jobs.ts`). Elsewhere such a run stays unresolved. */
  private orphanCheckable(receipt: RunReceipt): boolean {
    if (!this.epoch || !receipt.pid) return false;
    const host = this.store.host(receipt.operationId);
    if (windows) return !!host && host.epoch === this.epoch;
    if (process.platform !== "linux") return false;
    return !!host && host.epoch === this.epoch && host.startTicks !== null;
  }
  /**
   * Settles the unresolved runs this keeper holds no process handle for: the
   * runs a previous keeper left running on this host, which became
   * unknown when this one opened the store, and those it left unresolved
   * itself. Runs when the keeper starts, every CLEANUP_RETRY_MS while
   * such runs remain, and for one of them when it is stopped. Only runs
   * `orphanCheckable` tells about.
   */
  private reconcileOrphans(): Promise<void> {
    this.orphanPass ??= (async () => {
      if ((process.platform !== "linux" && !windows) || !this.epoch) return;
      for (const receipt of this.store.unresolved()) {
        if (this.closing) return;
        if (!this.active.has(receipt.operationId) && this.orphanCheckable(receipt)) await this.reconcileOrphan(receipt.operationId);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.orphansCheckedAt = performance.now();
        this.orphanPass = undefined;
      });
    return this.orphanPass;
  }
  /** One unresolved run without a handle. A run whose session is gone
   * ended; one whose session still has processes is stopped like any other,
   * since nothing else observes it. Either way it ends `cancelled`, with
   * reason `executor_restarted` (one whose admission was uncertain keeps that
   * reason): now, if its own process still ran and was stopped here, else when
   * it was last known to run (`noteRunning`). A stop that fails leaves it
   * unresolved, with the failure as its `cleanupError`, until the next
   * attempt. */
  private reconcileOrphan(operationId: string): Promise<void> {
    let check = this.orphanChecks.get(operationId);
    if (check) return check;
    check = (async () => {
      const receipt = this.store.get(operationId);
      if (!receipt || receipt.state !== "unknown" || this.active.has(operationId) || !this.orphanCheckable(receipt)) return;
      // Its own process still ran when it was looked at.
      let running = false;
      const settle = () => {
        const current = this.store.get(operationId);
        if (current?.state !== "unknown") return;
        current.state = "cancelled";
        if (current.reason !== "admission_outcome_uncertain") current.reason = "executor_restarted";
        current.stdinClosed = true;
        this.store.put(current, running ? new Date().toISOString() : undefined);
      };
      const failed = (error: unknown) => {
        // Read again: a release may have settled it meanwhile.
        const current = this.store.get(operationId);
        if (current?.state !== "unknown") return;
        current.cleanupError = error instanceof Error ? error.message.slice(0, 500) : "Process cleanup failed";
        current.cleanupFailures = (current.cleanupFailures ?? 0) + 1;
        this.store.put(current);
        if (running) this.store.noteRunning([[operationId, new Date().toISOString()]]);
      };
      if (windows) {
        // A job outlives its keeper's handle while a process holds it (its
        // host holds a handle to it too): gone means the run ended.
        const job = reopenRunJob(this.config.installationId, operationId);
        if (job) {
          try {
            const processes = runJobProcesses(job);
            running = processes.includes(receipt.pid!);
            if (processes.length)
              await terminateRunJob(job, { hostPid: receipt.pid!, graceMs: PROCESS_STOP_GRACE_MS, forceKillWaitMs: 2000, exitedByItself: false });
          } catch (error) {
            return failed(error);
          } finally {
            closeRunJob(job);
          }
        }
        return settle();
      }
      const startTicks = this.store.host(operationId)!.startTicks!;
      const sid = receipt.pid!;
      const members = await listSessionMembers(sid);
      if (!members) return;
      const leader = members.find((member) => member.pid === sid);
      running = leader?.startTicks === startTicks;
      if (members.length && !(leader && leader.startTicks !== startTicks)) {
        try {
          await terminateProcessSession(
            { pid: sid, exited: new Promise<number>(() => {}), kill: () => {} },
            { signal: "SIGTERM", graceMs: PROCESS_STOP_GRACE_MS, forceKillWaitMs: 2000, leaderExited: () => !leader, leaderStartTicks: startTicks },
          );
        } catch (error) {
          return failed(error);
        }
      }
      settle();
    })()
      .catch(() => {})
      .finally(() => this.orphanChecks.delete(operationId));
    this.orphanChecks.set(operationId, check);
    return check;
  }

  /** Authority is synchronous and authenticated; never queue lease renewal behind a blocked OS write.
   * Resource commands retain one ordered admission/action boundary. Commands already admitted may
   * complete after promotion; queued commands and yielded admission hashes must recheck the fence.
   * The live terminal channel (subscribe, input) carries no durable action and
   * never waits behind that boundary: a keystroke is not queued behind a spawn.
   * A cancellation is admitted in order, and its reply then waits briefly for
   * the run to settle outside that boundary, as a discard's waits for the disk.
   * So does a start between its record and its processes (`launch`): on a busy
   * disk that takes a while, and everything else goes on.
   */
  handle(input: unknown, sink?: StreamSink): Promise<unknown> {
    let request: ReturnType<typeof ExecutorRequest.parse>;
    try {
      request = ExecutorRequest.parse(input);
    } catch (error) {
      return Promise.reject(error);
    }
    const command = request.command;
    if (["authority", "subscribe", "input"].includes(command.method)) return this.dispatch(request, sink);
    const queued = this.serial.then(() => this.dispatch(input));
    this.serial = queued.catch(() => {});
    const task = queued.then((result) => (result instanceof Launch ? result.receipt : result));
    // From its answer on the worker forgets the runs too, so that comes once the disk has it.
    if (command.method === "discard") return task.then((result) => this.store.durable().then(() => result));
    if (command.method !== "cancel") return task;
    return task.then(async (result) => {
      // A stop that tries again to end an unresolved run waits for
      // that attempt instead, as briefly.
      const live = this.active.get(command.run.operationId);
      const finishing = live?.cleanupRetry ?? live?.finishing ?? this.orphanChecks.get(command.run.operationId);
      if (finishing) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([finishing.catch(() => {}), new Promise<void>((resolve) => { timer = setTimeout(resolve, CANCEL_REPLY_WAIT_MS); })]);
        clearTimeout(timer);
      }
      return result;
    });
  }
  /** Drops a subscription whose transport closed. Idempotent. The last
   * client leaving starts the terminal's unattached grace period. */
  unsubscribe(sink: StreamSink): void {
    const subscriber = this.subscribers.get(sink);
    if (!subscriber) return;
    subscriber.closed = true;
    this.subscribers.delete(sink);
    this.attached(subscriber.operationId);
  }
  /** A client is attached to this run's terminal now. */
  private attached(operationId: string): void {
    const run = this.active.get(operationId);
    if (run?.terminal) run.attachedAt = performance.now();
  }
  /** Ends every terminal no client has been attached to for the hangup
   * period, the way a dropped ssh connection ends its shell: SIGHUP to a
   * PTY's process group (SIGTERM to the session of a terminal without one),
   * then the usual stop grace. A live subscription keeps a terminal attached
   * however long it is idle; inventories and agent reads never touch it. */
  private hangUpUnattachedTerminals(): void {
    const now = performance.now();
    let subscribed: Set<string> | undefined;
    for (const run of this.active.values()) {
      if (!run.terminal || run.finishing || now - run.attachedAt < this.config.terminalHangupMs) continue;
      subscribed ??= new Set([...this.subscribers.values()].map((subscriber) => subscriber.operationId));
      if (subscribed.has(run.receipt.operationId)) continue;
      void this.finish(run, true, "unattached").catch(() => {});
    }
  }
  private notify(operationId: string): void {
    for (const subscriber of this.subscribers.values()) if (subscriber.operationId === operationId) void this.pump(subscriber);
  }
  private async pump(subscriber: Subscriber): Promise<void> {
    subscriber.dirty = true;
    if (subscriber.pumping) return;
    subscriber.pumping = true;
    try {
      await subscriber.sink.ready;
      while (subscriber.dirty && !subscriber.closed) {
        subscriber.dirty = false;
        for (;;) {
          // The receipt's byte count only advances once the bytes are in the
          // file (`flushOutput`), so reading the store up to it never
          // observes a torn tail.
          const run = this.tracked(subscriber.operationId);
          const receipt = run ? this.toldReceipt(run) : this.store.get(subscriber.operationId);
          if (!receipt) throw new ExecutorError("run_not_found");
          // While the store fails, what it did not take is read from memory.
          const held = this.heldOutput(run), ahead = held && subscriber.offset >= receipt.stdoutBytes ? heldBytes(held, 0, subscriber.offset, STREAM_CHUNK_BYTES) : null;
          if (subscriber.offset < receipt.stdoutBytes || ahead?.length) {
            const chunk = ahead ? { nextOffset: subscriber.offset + ahead.length, base64: ahead.toString("base64") }
              : this.store.read(subscriber.operationId, "stdout", subscriber.offset, receipt.stdoutBytes, STREAM_CHUNK_BYTES);
            subscriber.offset = chunk.nextOffset;
            await subscriber.sink.send({ event: "output", offset: subscriber.offset, base64: chunk.base64 });
            if (subscriber.closed) return;
            continue;
          }
          if (!this.active.has(subscriber.operationId) || ["completed", "cancelled", "unknown"].includes(receipt.state)) {
            await subscriber.sink.send({ event: "exit", receipt: this.counted(receipt, held), ...this.endOf(receipt) });
            this.unsubscribe(subscriber.sink);
            subscriber.sink.end();
          }
          break;
        }
      }
    } catch {
      this.unsubscribe(subscriber.sink);
      subscriber.sink.end();
    } finally {
      subscriber.pumping = false;
    }
  }
  private authenticate(request: ReturnType<typeof ExecutorRequest.parse>): Principal {
    const grant = this.adapters.find(request.auth.principalId);
    const principal = this.config.principals.find((p) => p.id === request.auth.principalId) ?? grant?.principal;
    const actual = Buffer.from(tokenHash(request.auth.token), "hex");
    const expected = Buffer.from(principal?.tokenHash ?? "0".repeat(64), "hex");
    if (!timingSafeEqual(actual, expected) || !principal) throw new ExecutorError("unauthenticated");
    if (grant && digest(grant.hello) !== digest(request.hello)) throw new ExecutorError("grant_hello_mismatch");
    negotiateProtocol(this.hello, request.hello, [EXECUTOR_CAPABILITY]);
    if (
      request.hello.role !== (principal.role === "adapter" ? "worker-adapter" : "scheduler") ||
      request.hello.instanceId !== principal.ownerId
    )
      throw new ExecutorError("wrong_principal");
    return principal;
  }
  /** The unresolved runs for the keeper's status: as last read while the store
   * can't be read, so that a keeper whose store fails can still say so. */
  private unresolvedRuns(): RunReceipt[] {
    this.unresolvedRead = this.readStore(() => this.store.unresolved()) ?? this.unresolvedRead;
    return this.unresolvedRead;
  }
  private unresolvedRead: RunReceipt[] = [];
  /** A read of the store that has a stand-in: null when it can't be read. */
  private readStore<T>(read: () => T): T | null {
    try {
      return read();
    } catch (error) {
      if (error instanceof ExecutorError) throw error;
      this.storeFailed(error);
      return null;
    }
  }
  /** The refusal of a start whose record the store does not take, or that it
   * can't be asked about: nothing was recorded, so nothing starts. */
  private storeRefusal(error?: unknown): ExecutorError {
    if (error) this.storeFailed(error);
    return new ExecutorError("reconciliation_required", KEEPER_STORE_FAILED_MESSAGE, true);
  }
  /** A lane's live runs, and those about to start. */
  private liveRuns(lane: Lane): number {
    let live = 0;
    for (const run of this.active.values()) if (run.receipt.lane === lane) live++;
    for (const launch of this.launching.values()) if (launch.lane === lane) live++;
    return live;
  }
  /** Slots of a lane in use: its live runs, and its unresolved runs this
   * keeper holds no process handle for. */
  private heldSlots(lane: Lane, unresolved: RunReceipt[] = this.store.unresolved()): number {
    let held = this.liveRuns(lane);
    for (const receipt of unresolved) if (receipt.lane === lane && !this.active.has(receipt.operationId)) held++;
    return held;
  }
  private authority(): { fence: OwnershipFence; validUntil: number } | null {
    return this.lease;
  }
  private workerFence(fence: OwnershipFence): void {
    if (fence.installationId !== this.config.installationId || fence.resourceType !== "worker" || fence.resourceId !== this.config.workerId)
      throw new ExecutorError("wrong_resource");
  }
  private authorize(principal: Principal, run: RunIdentity): void {
    this.workerFence(run.fence);
    if (principal.role !== "adapter" || !principal.userIds.includes(run.userId) || principal.ownerId !== run.fence.ownerId)
      throw new ExecutorError("forbidden");
    const authority = this.authority();
    if (!authority || authority.validUntil <= Date.now() || canonicalJson(authority.fence) !== canonicalJson(run.fence))
      throw new ExecutorError("stale_fence");
  }
  private authorizeAdmission(principal: Principal, run: RunIdentity): void {
    try {
      this.authorize(principal, run);
    } catch (error) {
      if (error instanceof ExecutorError && error.code === "stale_fence") throw new ExecutorError("stale_fence", "stale_fence", true);
      throw error;
    }
  }
  private receipt(principal: Principal, identity: RunIdentity): RunReceipt {
    this.authorize(principal, identity);
    const run = this.stored(identity.operationId);
    if (!run || run.userId !== identity.userId || run.sessionId !== (identity.sessionId ?? null)) throw new ExecutorError("run_not_found");
    return run;
  }
  /** A run this keeper has in memory: it runs, or it ended and waits to be
   * saved. */
  private tracked(operationId: string): ActiveRun | undefined {
    return this.active.get(operationId) ?? this.unsaved.get(operationId);
  }
  /** A run's receipt as the store has it, or as it is here where the store
   * did not take that or can't be read; null for a start that was taken back. */
  private stored(operationId: string): RunReceipt | null {
    const run = this.tracked(operationId);
    if (this.withdrawn.has(operationId)) return null;
    if (!run) return this.store.get(operationId);
    return run.unrecorded || run.settling ? this.toldReceipt(run) : (this.readStore(() => this.store.get(operationId)) ?? this.toldReceipt(run));
  }
  /** A run's receipt as others are told it. How its process exited counts once
   * the run settled, and that it settled once the disk has it. */
  private toldReceipt({ receipt, settling }: ActiveRun): RunReceipt {
    return settling || receipt.state === "running" ? { ...receipt, state: "running", exitCode: null, signal: null } : receipt;
  }
  /** The output of a run that the store did not take, while it fails. */
  private heldOutput(run: ActiveRun | undefined): HeldOutput | null {
    return this.storeFailure && run?.pending.length ? { chunks: run.pending, saved: [run.receipt.stdoutBytes, run.receipt.stderrBytes] } : null;
  }
  /** A receipt as it is answered: its counts with what is held, and that the
   * command waits once as much is held as may be. */
  private counted(receipt: RunReceipt, held: HeldOutput | null): RunReceipt {
    if (!held) return { ...receipt };
    const [stdoutBytes, stderrBytes] = heldEnds(held), run = this.active.get(receipt.operationId);
    const waiting = run?.paused && this.storeFailure ? { outputWaiting: { since: new Date(run.pausedAt!).toISOString(), reason: this.storeFailure.code } } : {};
    return { ...receipt, stdoutBytes, stderrBytes, ...waiting };
  }
  /** Tells the memory guard which commands it may end: agents' that run, and
   * no terminal, which is a person's whichever lane it takes. */
  private watchMemory(): void {
    const runs: MeasuredRun[] = [];
    let ending = false;
    for (const run of this.active.values()) {
      // One that settles has freed its memory.
      if (run.memoryEnd !== undefined) ending ||= !run.settling;
      else if (!run.terminal && run.receipt.lane === "general" && !run.finishing && !run.cleanupPending && run.process.pid)
        runs.push({ id: run.receipt.operationId, pid: run.process.pid, ...(run.job ? { job: run.job } : {}) });
    }
    this.memoryWatch.update({ runs, ending });
  }
  /** What a poll says of this machine's memory: nothing unless it is short. */
  private shortMemory(): Pick<PollResult, "memory"> {
    const memory = this.hooks.memory ? this.hooks.memory() : readHostMemory();
    return memory && memoryShort(memory) ? { memory: { totalBytes: memory.totalBytes, availableBytes: memory.availableBytes } } : {};
  }
  /** When a settled run ended, beside its receipt: as this keeper has it in
   * memory, or as the store recorded it. */
  private endOf(receipt: RunReceipt): RunEnd {
    if (receipt.state !== "completed" && receipt.state !== "cancelled") return {};
    const run = this.tracked(receipt.operationId);
    const endedAt = run ? run.endedAt : this.store.endedAt(receipt.operationId);
    return endedAt ? { endedAt } : {};
  }
  /** The credential snapshot a start references: one of the executor's own
   * configuration, granted to the principal, or one of a personal worker's
   * server, for the run's own user. That one the start carries
   * (`host-start-credentials-v1`); a worker of an earlier release staged it in
   * a file instead. Refused before anything is admitted. */
  private startCredential(principal: Principal, userId: string, reference: { id: string; generation: number }, carried: readonly ExecutorCredential[]): ExecutorCredential {
    const refused = () => new ExecutorError("forbidden_credential");
    const named = (credential: ExecutorCredential) => credential.id === reference.id && credential.generation === reference.generation;
    const configured = this.config.credentials.find((credential) => named(credential) && credential.userId === userId);
    if (configured) {
      if (!principal.credentialIds.includes(reference.id)) throw refused();
      return configured;
    }
    const directory = this.config.productCredentialDirectory;
    if (!directory || !PRODUCT_CREDENTIAL_ID.test(reference.id)) throw refused();
    const credential = carried.find(named) ?? this.stagedCredential(directory, reference);
    if (!named(credential) || credential.userId !== userId || credential.installationId !== this.config.installationId || !principal.userIds.includes(userId)) throw refused();
    return credential;
  }
  /** A snapshot that a worker of a release before `host-start-credentials-v1`
   * staged in a private file. */
  private stagedCredential(directory: string, reference: { id: string; generation: number }): ExecutorCredential {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== directory) throw new ExecutorError("forbidden_credential");
    try {
      privateDirectory(directory);
    } catch {
      throw new ExecutorError("forbidden_credential");
    }
    const fd = openPrivateFile(join(directory, `${reference.id}-${reference.generation}.json`), "forbidden_credential", 1024 * 1024, { singleLink: true });
    try {
      return ExecutorCredential.parse(JSON.parse(readFileSync(fd, "utf8")));
    } finally {
      closeSync(fd);
    }
  }
  private async dispatch(input: unknown, sink?: StreamSink): Promise<unknown> {
    if (this.closing) throw new ExecutorError("executor_unavailable");
    const request = ExecutorRequest.parse(input);
    const principal = this.authenticate(request);
    this.hooks.contact?.(principal);
    this.lastContact = performance.now();
    const command = request.command;
    if (command.method === "adapter.register" || command.method === "adapter.retire") {
      const owner = this.authority()?.fence.ownerId;
      const result = command.method === "adapter.register" ? this.adapters.register(principal, command.grant, this.hello, owner) : this.adapters.retire(principal, command.principalId, owner);
      if (this.writing)
        try {
          this.adapters.save();
        } catch (error) {
          this.storeFailed(error);
        }
      return result;
    }
    if (command.method === "shutdown") {
      if (principal.role !== "controller") throw new ExecutorError("forbidden");
      const shutdown = this.hooks.shutdown;
      if (!shutdown) throw new ExecutorError("unsupported_operation");
      setTimeout(() => shutdown(), 0);
      return { shuttingDown: true };
    }
    if (command.method === "capacity") {
      // The worker's owner chose how many commands it runs at once.
      // Admission reads the lanes on every start, behind this command in the
      // ordered queue; runs already admitted are never touched.
      if (principal.role !== "controller") throw new ExecutorError("forbidden");
      this.config.capacity = { ...this.config.capacity, ...command.capacity };
      return { capacity: { ...this.config.capacity } };
    }
    if (command.method === "status") {
      const unresolved = this.unresolvedRuns();
      const perLane = (count: (lane: Lane) => number) =>
        Object.fromEntries((Object.keys(this.config.capacity) as Lane[]).map((lane) => [lane, count(lane)])) as ExecutorStatus["active"];
      return {
        hello: this.hello,
        workerId: this.config.workerId,
        authority: this.authority(),
        capacity: this.config.capacity,
        active: perLane((lane) => this.liveRuns(lane)),
        unknown: unresolved.length,
        // Only a keeper whose store fails refuses every start; an unresolved
        // run holds its own slot instead.
        degraded: this.storeFailure !== null,
        ...(this.storeFailure ? { storeFailure: { code: this.storeFailure.code, since: new Date(this.storeFailure.since).toISOString(), unsaved: this.unsaved.size } } : {}),
        unresolved: perLane((lane) => unresolved.filter((receipt) => receipt.lane === lane).length),
        held: perLane((lane) => this.heldSlots(lane, unresolved)),
        runs: this.storedRuns(),
        ...(principal.role === "controller" ? { adapters: this.adapters.list() } : {}),
        ...(this.hooks.keeper ? { keeper: { ...this.hooks.keeper } } : {}),
      } satisfies ExecutorStatus;
    }
    if (command.method === "authority") {
      if (principal.role !== "controller") throw new ExecutorError("forbidden");
      this.workerFence(command.fence);
      if (
        !this.config.principals.some((p) => p.role === "adapter" && p.ownerId === command.fence.ownerId) &&
        !this.adapters.hasOwner(command.fence.ownerId)
      )
        throw new ExecutorError("unknown_owner");
      const previous = this.authority();
      if (
        previous &&
        (command.fence.epoch < previous.fence.epoch ||
          (command.fence.epoch === previous.fence.epoch &&
            (canonicalJson(command.fence) !== canonicalJson(previous.fence) ||
              previous.validUntil <= Date.now() ||
              command.validUntil < previous.validUntil)))
      )
        throw new ExecutorError("stale_fence");
      if (command.validUntil <= Date.now() || command.validUntil > Date.now() + this.config.maxLeaseMs)
        throw new ExecutorError("invalid_lease");
      this.lease = { fence: command.fence, validUntil: command.validUntil };
      // A renewal never waits for the disk, and counts without it too: every
      // start of the store expires the lease anyway (`relaxed`). So a store
      // that takes no writes leaves what runs readable and stoppable.
      if (this.writing)
        try {
          this.store.relaxed(() =>
            this.store.db
              .query("INSERT INTO authority VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET fence=excluded.fence,valid_until=excluded.valid_until")
              .run(canonicalJson(command.fence), command.validUntil),
          );
        } catch (error) {
          this.storeFailed(error);
        }
      return this.authority();
    }
    if (command.method === "start") {
      const operation = command.operation;
      this.authorizeAdmission(principal, operation);
      if (operation.installationId !== this.config.installationId || operation.kind !== "host.shell")
        throw new ExecutorError("unsupported_operation");
      const payload = ShellPayload.parse(operation.payload);
      const hash = await operationPayloadHash(operation);
      this.authorizeAdmission(principal, operation); // Hashing yielded; recheck lease at admission.
      const readable = <T>(read: () => T): T => {
        try {
          return read();
        } catch (error) {
          throw error instanceof ExecutorError ? error : this.storeRefusal(error);
        }
      };
      const previous = readable(() => this.stored(operation.operationId));
      if (previous) {
        if (previous.payloadHash !== hash) throw new ExecutorError("operation_payload_mismatch");
        return this.launching.get(operation.operationId) ?? previous;
      }
      // A store that failed is tried again first. While it takes no writes, no
      // start can be recorded, so nothing starts.
      if (!this.recoverStore()) throw this.storeRefusal();
      if (!principal.lanes.includes(payload.lane)) throw new ExecutorError("forbidden_lane");
      // A run whose processes could not be confirmed stopped holds its slot
      // until they are gone or it is released: the keeper never runs
      // more than its slots, and every other command still starts.
      if (readable(() => this.heldSlots(payload.lane)) >= this.config.capacity[payload.lane])
        // Authenticated, hash/dedupe checked, and no keeper receipt admitted yet.
        // Report definitive rejection; callers retain the negative receipt and
        // never auto-retry busy under the same operation ID.
        throw new ExecutorError("capacity_busy", "capacity_busy", true);
      if (payload.pty && !this.nativePty) throw new ExecutorError("pty_unavailable");
      if (payload.pty && !payload.interactive) throw new ExecutorError("pty_requires_interactive");
      const cwd = realpathSync(payload.cwd);
      // Refused before anything is admitted (`isStartDirectoryRefusal`).
      if (!principal.cwdRoots.some((root) => underCwdRoot(root, cwd))) throw new ExecutorError("forbidden_cwd");
      const credentials = payload.credentials.map((reference) => this.startCredential(principal, operation.userId, reference, command.credentials ?? []));
      const receipt: RunReceipt = {
        operationId: operation.operationId,
        userId: operation.userId,
        sessionId: operation.sessionId ?? null,
        payloadHash: hash,
        state: "accepted",
        pid: null,
        pty: !!payload.pty,
        lane: payload.lane,
        stdoutBytes: 0,
        stderrBytes: 0,
        stdinClosed: !payload.interactive,
        exitCode: null,
        signal: null,
        reason: null,
      };
      try {
        // Intent is durable before credential staging or spawn: the start waits for that beside this queue.
        this.store.unwaited(() => this.store.begin(receipt));
      } catch (error) {
        throw this.storeRefusal(error);
      }
      if (this.runCount) this.runCount.value++;
      const launch = new Launch(payload.lane);
      launch.receipt = this.launch(launch, receipt, () => this.startProcesses(receipt, payload, cwd, credentials));
      // Whoever asked may be gone.
      launch.receipt.catch(() => {});
      this.launching.set(receipt.operationId, launch);
      return launch;
    }
    if (command.method === "discard") return this.discard(principal, command.runs, command.forget);
    return this.aboutRun(principal, command, sink);
  }
  /** Starts a recorded run (`start`) once the disk has its record, in its turn
   * among the other requests. What becomes of it is its receipt. A record that
   * the disk refuses, or takes too long for (`WaitingStart`), is taken back and
   * the start refused, for certain; and a stop, or the keeper's own, ends the
   * run before anything of it starts. */
  private async launch(launch: Launch, receipt: RunReceipt, start: () => Promise<RunReceipt>): Promise<RunReceipt> {
    try {
      if (this.closing) launch.takeBack("executor_shutdown");
      const refusal = await launch.recorded(this.store.durable()).then(
        () => null,
        (error: unknown) => (error instanceof ExecutorError ? error : this.storeRefusal(error)),
      );
      const task = this.serial.then(() => {
        if (this.closing) launch.takeBack("executor_shutdown");
        if (refusal && launch.taken === null && !launch.told) {
          this.withdraw(receipt);
          throw refusal;
        }
        if (!refusal && launch.goOn()) return start();
        Object.assign(receipt, { state: "cancelled", reason: launch.taken ?? (refusal?.code === DISK_BUSY_CODE ? DISK_BUSY_CODE : "spawn_failed"), stdinClosed: true });
        try {
          this.store.unwaited(() => this.store.put(receipt, new Date().toISOString()));
        } catch (error) {
          // The next keeper finds the run as it was recorded, and settles it. This one forgets it, once the store works
          // again: a poll would find it accepted for good.
          this.storeFailed(error);
          if (!this.closing) this.withdraw(receipt);
        }
        return receipt;
      });
      this.serial = task.catch(() => {});
      return await task;
    } finally {
      this.launching.delete(receipt.operationId);
    }
  }
  /** The second part of a start: its credentials' files, then its processes. */
  private async startProcesses(receipt: RunReceipt, payload: ReturnType<typeof ShellPayload.parse>, cwd: string, credentials: readonly ExecutorCredential[]): Promise<RunReceipt> {
    const secrets = join(this.config.stateDir, "secrets", tokenHash(receipt.operationId));
    // Whether a process may exist: set just before the spawn.
    let spawning = false;
    let job: RunJob | undefined;
    let exitHandle: WindowsHandle | undefined;
    try {
      // Only for what has to lie in a file.
      if (windows || credentials.some((credential) => Object.keys(credential.files).length)) privateDirectory(secrets);
      // The host account's own environment, exactly as the worker was started
      // with: its HOME, PATH, agent sockets and configs. The worker is a
      // machine boundary, not a sandbox; re-pointing HOME at the checkout was
      // tried and abandoned (tools ignored it, caches landed in checkouts and
      // synchronized). Isolation is a dedicated account or machine. On
      // Windows a name replaces the host's under another spelling (PATH
      // replaces Path).
      const env: Record<string, string> = mergeEnvironment(hostEnvironment(), payload.env);
      for (const credential of credentials) {
        mergeEnvironment(env, credential.env);
        for (const [name, content] of Object.entries(credential.files)) {
          const path = join(secrets, `${tokenHash(credential.id)}-${name}`);
          writeFileSync(path, content, { flag: "wx", mode: 0o600 });
          mergeEnvironment(env, { [name]: path });
        }
      }
      let child: ChildProcessWithoutNullStreams | undefined;
      let pty: PtySession | undefined;
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      let resolveOutputClosed!: () => void;
      const outputClosed = new Promise<void>((resolve) => { resolveOutputClosed = resolve; });
      // cmd's command is a batch file in the run's private directory (`secrets`), which outlives the command.
      const spawned = shellSpawnArguments(payload.argv, env, { directory: secrets, pty: !!payload.pty });
      // On Windows each run has a job of its own (`windows-jobs.ts`), made
      // before anything starts: one that cannot be made started nothing. A
      // terminal's helper runs in its job too.
      if (windows) job = createRunJob(this.config.installationId, receipt.operationId);
      this.store.unwaited(() => this.store.starts(receipt.operationId));
      spawning = true;
      if (payload.pty) {
        pty = new PtySession({ argv: spawned.argv, cwd, env: spawned.env, cols: payload.pty.cols, rows: payload.pty.rows, ...(job ? { job: job.name } : {}), ...(spawned.verbatim ? { verbatim: true as const } : {}) });
        await pty.ready;
      } else if (job) {
        // The job host is the run's process: detached (no console, a process
        // group of its own, never the keeper's), it joins the job and starts
        // the command hidden, in its directory, with these pipes.
        child = spawn(process.execPath, [JOB_HOST_ENTRYPOINT, jobHostArgument(job.name, spawned.argv, { cwd, verbatim: spawned.verbatim })], { env: spawned.env, detached: true, stdio: "pipe", windowsHide: true });
        // Bun reports only the low 8 bits of a Windows exit code: this
        // handle, opened before Bun can let the process go, reads all of it.
        if (child.pid) exitHandle = windowsOpenProcess(child.pid) ?? undefined;
      } else {
        child = spawn(spawned.argv[0]!, spawned.argv.slice(1), { cwd, env: spawned.env, detached: true, stdio: "pipe" });
      }
      receipt.pid = pty?.runPid ?? child?.pid ?? null;
      receipt.state = "running";
      const terminal = !!payload.pty || payload.terminal === true;
      const run: ActiveRun = {
        receipt,
        child,
        pty,
        job,
        exitHandle,
        secrets,
        terminal,
        // The client that opened it attaches next.
        attachedAt: performance.now(),
        cancelled: false,
        exited: false,
        outputClosed,
        pending: [],
        pendingBytes: 0,
        outputLimit: OUTPUT_PAUSE_BYTES,
        ...(receipt.pid ? { startTicks: processStartTicks(receipt.pid), unrecordedHost: true } : {}),
        process: {
          pid: receipt.pid ?? 0,
          exited,
          kill: (signal) => {
            if (pty) pty.kill(typeof signal === "string" ? signal : undefined);
            else child!.kill(signal);
          },
        },
      };
      // A command lasts as long as it runs: no implicit lifetime
      // timer. A terminal is a long-lived workspace too: it ends when
      // no client has been attached to it for a while
      // (`hangUpUnattachedTerminals`). An explicit timeout still bounds a
      // run; cancellation and the worker's own end (`worker_gone`, a worker
      // stop) apply to every run.
      if (payload.timeoutMs !== undefined) {
        run.timer = setTimeout(
          () => {
            void this.finish(run, true, "runtime_limit").catch(() => {});
          },
          Math.min(payload.timeoutMs, this.config.maxRunMs),
        );
      }
      // From here on the run is this keeper's, whatever the store takes.
      this.active.set(receipt.operationId, run);
      this.record(run);
      const onExit = (code: number | null, signal: string | null) => {
        run.exited = true;
        run.endedAt = new Date().toISOString();
        // The job host's exit code is the command's, all 32 bits of it.
        if (run.exitHandle) {
          try {
            code = windowsExitCode(run.exitHandle) ?? 259;
          } catch {
            // Bun's low 8 bits, then.
          }
        }
        resolveExit(code ?? -1);
        receipt.exitCode = code;
        receipt.signal = signal;
        void this.finish(run, false).catch(() => {});
      };
      if (pty) {
        pty.onData((data) => this.output(run, "stdout", Buffer.from(data)));
        pty.onExit(({ exitCode, signal }) => {
          resolveOutputClosed();
          // A helper that vanished (a stop signal reached it, or it died)
          // ended the shell rather than let it finish: the run was cut
          // short, which is a cancellation, not an uncertain outcome. The
          // finish below still verifies the shell's process group is gone.
          if (exitCode === -1) {
            receipt.reason = "pty_helper_lost";
            run.cancelled = true;
          }
          onExit(exitCode, signal ? String(signal) : null);
        });
      } else {
        child!.stdout.on("data", (data: Buffer) => this.output(run, "stdout", data));
        child!.stderr.on("data", (data: Buffer) => this.output(run, "stderr", data));
        child!.stdin.on("error", () => {
          receipt.stdinClosed = true;
        });
        child!.once("error", () => {
          receipt.reason = "spawn_failed";
        });
        // OS exit and pipe closure are different events. A detached child
        // may hold stderr after this process and its group are gone.
        child!.once("exit", onExit);
        child!.once("close", (code, signal) => {
          resolveOutputClosed();
          // A failed spawn has no exit event; close still settles its pipes.
          if (!run.exited) onExit(code, signal);
        });
        if (!payload.interactive) child!.stdin.end();
      }
      return { ...receipt };
    } catch {
      // A failure before the spawn (staging its credentials, or making its
      // job) started nothing: the run ended without running, and holds no
      // slot. From the spawn on, a process may exist; a job a previous
      // keeper's successor can find by its name. A run that became active
      // keeps its handles: its exit settles it.
      if (!this.active.has(receipt.operationId)) {
        if (exitHandle) windowsCloseHandle(exitHandle);
        if (job) closeRunJob(job);
      }
      if (!spawning) this.refuseUnstarted(receipt, secrets);
      if (spawning) {
        receipt.state = "unknown";
        receipt.reason = "admission_outcome_uncertain";
      } else {
        receipt.state = "cancelled";
        receipt.reason = "spawn_failed";
        receipt.stdinClosed = true;
      }
      const live = this.active.get(receipt.operationId);
      if (live) this.record(live);
      else this.store.unwaited(() => this.store.put(receipt, new Date().toISOString()));
      removeEntries(secrets);
      return receipt;
    }
  }
  /** A request about one run: what it printed, input to it, a stop. */
  private async aboutRun(principal: Principal, command: Extract<ReturnType<typeof ExecutorRequest.parse>["command"], { run: RunIdentity }>, sink?: StreamSink): Promise<unknown> {
    const receipt = this.receipt(principal, command.run), launch = this.launching.get(receipt.operationId);
    // Its record waits for the disk, and nothing of it runs yet: it is accepted, printed nothing and takes no input, and a
    // stop takes it back.
    if (launch) {
      if (command.method === "cancel" && launch.takeBack(command.reason ?? "requested")) return { actionId: command.actionId, state: "completed" } satisfies ActionReceipt;
      if (command.method === "poll") launch.told = true;
      else if (command.method !== "release") throw new ExecutorError("run_not_running");
    }
    if (command.method === "release") return this.release(receipt);
    if (command.method === "poll") {
      if (command.attach) this.attached(receipt.operationId);
      const id = receipt.operationId, held = this.heldOutput(this.tracked(id));
      const saved = [receipt.stdoutBytes, receipt.stderrBytes] as const, ends = held ? heldEnds(held) : saved;
      const asked = [command.stdoutOffset, command.stderrOffset] as const;
      if (!command.tail && (asked[0] > ends[0] || asked[1] > ends[1])) throw new ExecutorError("invalid_offset");
      // `ordered` (`host-output-order-v1`): both streams in the order they
      // were written, within one budget; with `tail`, the last of it, from
      // where the order cuts it. A run whose order was not recorded, or can't
      // be read, reads as without `ordered`, a tail from the last `maxBytes`
      // of each stream.
      // While the store fails, what it did not take follows what it has.
      const max = command.maxBytes, rest = Math.max(0, max - (held ? ends[0] - saved[0] + ends[1] - saved[1] : 0));
      const offsets = command.tail
        ? ((held && heldTail(held, max)) ?? this.readStore(() => this.store.tailCut(id, saved, rest)) ?? ([Math.max(0, saved[0] - rest), Math.max(0, saved[1] - rest)] as const))
        : asked;
      const from = [Math.min(offsets[0], saved[0]), Math.min(offsets[1], saved[1])] as const;
      const read = (command.ordered ? this.readStore(() => this.store.orderedRead(id, from, saved, max)) : null) ?? {
        stdout: this.store.read(id, "stdout", from[0], saved[0], max),
        stderr: this.store.read(id, "stderr", from[1], saved[1], max),
      };
      // Nothing saved yet: what is held is all there is, in its order.
      const order = "order" in read ? read.order : command.ordered && !receipt.pty && saved[0] + saved[1] === 0 ? [] : null;
      const output = held ? continueHeld(held, read, offsets, max, order) : read;
      return {
        receipt: this.counted(receipt, held),
        ...this.endOf(receipt),
        ...this.shortMemory(),
        ...output,
        stdout: readFromAsked(output.stdout, offsets[0], asked[0]),
        stderr: readFromAsked(output.stderr, offsets[1], asked[1]),
      } satisfies PollResult;
    }
    if (command.method === "subscribe") {
      if (!sink) throw new ExecutorError("invalid_request");
      if (!receipt.pty) throw new ExecutorError("not_a_pty");
      const held = this.heldOutput(this.tracked(receipt.operationId));
      if (command.offset > (held ? heldEnds(held)[0] : receipt.stdoutBytes)) throw new ExecutorError("invalid_offset");
      const subscriber: Subscriber = { operationId: receipt.operationId, offset: command.offset, sink, pumping: false, dirty: false, closed: false };
      this.subscribers.set(sink, subscriber);
      this.attached(receipt.operationId);
      // Registered before this admission reply is written: no byte that lands
      // between the reply and the first pump can be missed, since the pump
      // reads the store from the subscriber's own offset.
      void this.pump(subscriber);
      return { receipt: this.counted(receipt, held), offset: command.offset } satisfies SubscribeResult;
    }
    if (command.method === "input") {
      const live = this.active.get(receipt.operationId);
      if (!live || live.finishing) throw new ExecutorError(receipt.state === "unknown" ? "outcome_unknown" : "run_not_running");
      if (!live.pty) throw new ExecutorError("not_a_pty");
      if (receipt.stdinClosed) throw new ExecutorError("stdin_closed");
      live.attachedAt = performance.now();
      // No action row and no stdin poisoning: a write the helper did not
      // acknowledge is reported to the person at the keyboard, who retypes it.
      if (command.data !== undefined) await live.pty.write(command.data);
      if (command.resize) await live.pty.resize(command.resize.cols, command.resize.rows);
      return { ok: true };
    }
    const actionHash = tokenHash(
      canonicalJson({
        method: command.method,
        ...(command.method === "write"
          ? { data: command.data, eof: command.eof }
          : command.method === "resize"
            ? { cols: command.cols, rows: command.rows }
            : {}),
      }),
    );
    const stop = command.method === "cancel";
    let prior: { hash: string; state: string } | null;
    try {
      prior = this.store.db.query("SELECT hash,state FROM actions WHERE run_id=? AND id=?").get(receipt.operationId, command.actionId) as { hash: string; state: string } | null;
    } catch (error) {
      this.storeFailed(error);
      // A repeated stop does nothing more, so one need not know of the last.
      if (!stop) throw error;
      prior = null;
    }
    if (prior && prior.hash !== actionHash) throw new ExecutorError("action_payload_mismatch");
    // A stop of a run whose processes could not be confirmed stopped tries
    // again at once, whatever stop came before it, its own included:
    // what becomes of the run is its receipt, not a control record. A run
    // this keeper can neither signal nor check stays as it is.
    if (stop && receipt.state === "unknown") {
      const live = this.active.get(receipt.operationId);
      if (live?.cleanupPending) void this.retryCleanup(live);
      else if (!live && this.orphanCheckable(receipt)) void this.reconcileOrphan(receipt.operationId);
      else throw new ExecutorError("outcome_unknown");
      return { actionId: command.actionId, state: "completed", cleanupRetry: { failures: receipt.cleanupFailures ?? 0 } } satisfies ActionReceipt;
    }
    // A stop whose completion the store did not take was sent all the same.
    if (prior) return { actionId: command.actionId, state: stop && prior.state === "accepted" ? "completed" : prior.state };
    const run = this.active.get(receipt.operationId);
    // A run that is already ending (it exited, reached a limit or was cancelled
    // before) needs nothing more: its own receipt reports how it ends, without
    // changing a natural exit into a cancellation. Repeated cancellation cannot
    // act again and does not need another persistent control record.
    if (stop && (receipt.state === "completed" || receipt.state === "cancelled" || (run?.finishing && receipt.state !== "unknown")))
      return { actionId: command.actionId, state: "completed" };
    if (!run || run.finishing) throw new ExecutorError(receipt.state === "unknown" ? "outcome_unknown" : "run_not_running");
    if (command.method === "write" && receipt.stdinClosed) throw new ExecutorError("stdin_closed");
    if (command.method === "resize" && !run.pty) throw new ExecutorError("not_a_pty");
    // Input that can't be recorded is not sent: a repeat could not tell that it
    // was. A stop needs no record, since a repeated one does nothing more, and
    // must reach a command that fills the disk.
    const recorded = stop ? this.writing : this.recoverStore();
    if (!recorded && !stop) throw new ExecutorError("invalid_request", KEEPER_STORE_FAILED_MESSAGE);
    try {
      // Not waited for: what a power failure takes with it is input to a command that went down too.
      if (recorded) this.store.unwaited(() => this.store.db.query("INSERT INTO actions VALUES (?,?,?,'accepted')").run(receipt.operationId, command.actionId, actionHash));
    } catch (error) {
      this.storeFailed(error);
      if (!stop) throw error;
    }
    try {
      // The stop signal is sent before `finish` returns. The processes then
      // have PROCESS_STOP_GRACE_MS to shut down before SIGKILL, and the run's
      // receipt settles once they are gone. Waiting for that here would
      // hold every later request of this executor behind it.
      if (command.method === "cancel") void this.finish(run, true, command.reason ?? "requested").catch(() => {});
      else if (command.method === "resize") await run.pty!.resize(command.cols, command.rows);
      else {
        if (run.pty) {
          await run.pty.write(command.data);
          if (command.eof) await run.pty.write("\x04");
        } else {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new ExecutorError("input_outcome_unknown")), 2000);
            run.child!.stdin.write(command.data, (error) => {
              clearTimeout(timer);
              if (error) reject(error);
              else resolve();
            });
          });
          if (command.eof) run.child!.stdin.end();
        }
        if (command.eof) {
          receipt.stdinClosed = true;
          run.receipt.stdinClosed = true;
          this.record(run);
        }
      }
      if (!stop || this.writing) this.store.unwaited(() => this.store.db.query("UPDATE actions SET state='completed' WHERE run_id=? AND id=?").run(receipt.operationId, command.actionId));
      return { actionId: command.actionId, state: "completed" };
    } catch {
      // The stop signal was sent, whatever the store took.
      if (stop) return { actionId: command.actionId, state: "completed" };
      // From here on the control may have had its effect, so it answers
      // `unknown` whatever else fails: a failure that escaped would reach the
      // caller as `invalid_request`, which says nothing was done.
      try {
        if (command.method === "write") {
          // A buffered write may still arrive. Reject new input behind its unknown outcome.
          run.receipt.stdinClosed = true;
          this.store.unwaited(() => this.store.put(run.receipt));
        }
        this.store.unwaited(() => this.store.db.query("UPDATE actions SET state='unknown' WHERE run_id=? AND id=?").run(receipt.operationId, command.actionId));
      } catch {
        // The action row stays `accepted`, which a repeat answers as unsettled too.
      }
      return { actionId: command.actionId, state: "unknown" };
    }
  }
  /**
   * Deletes settled runs' output, and with `forget` their receipts
   * (`ExecutorStore.discardOutput`), once the worker's server keeps it
   * (`host-output-discard-v1`). Every run is authorized first, as a poll is
   * (the controller: a run of one of its users on this worker), so a request
   * refused for one deletes nothing. The files go before the rows, also while
   * the store takes none: on a full disk, old output that goes makes room
   * again. A run the store does not have under that
   * identity is `missing`; a live or unresolved one is refused
   * (`run_not_settled`): its output may still grow, and it needs a stop or a
   * release first.
   */
  private discard(principal: Principal, runs: RunIdentity[], forget: boolean): DiscardResult {
    for (const run of runs) {
      if (principal.role !== "controller") this.authorize(principal, run);
      else {
        this.workerFence(run.fence);
        if (!principal.userIds.includes(run.userId)) throw new ExecutorError("forbidden");
      }
    }
    const result: DiscardResult = { discarded: [], missing: [], refused: [] };
    const settled: RunReceipt[] = [], seen = new Set<string>();
    for (const run of runs) {
      if (seen.has(run.operationId)) continue;
      seen.add(run.operationId);
      const receipt = this.store.get(run.operationId);
      if (!receipt || receipt.userId !== run.userId || receipt.sessionId !== (run.sessionId ?? null)) result.missing.push(run.operationId);
      else if ((receipt.state !== "completed" && receipt.state !== "cancelled") || this.active.has(run.operationId))
        result.refused.push({ operationId: run.operationId, code: "run_not_settled" });
      else settled.push(receipt);
    }
    if (!settled.length) return result;
    try {
      this.store.deleteOutputFiles(settled);
    } catch (error) {
      throw new ExecutorError("store_failed", storeFailureCode(error));
    }
    if (!this.recoverStore()) throw new ExecutorError("store_failed", this.storeFailure!.code);
    try {
      this.store.unwaited(() => this.store.discardOutput(settled, forget));
    } catch (error) {
      this.storeFailed(error);
      throw error;
    }
    for (const receipt of settled) result.discarded.push(receipt.operationId);
    if (forget && this.runCount) this.runCount.value = Math.max(0, this.runCount.value - settled.length);
    this.compactionDue = true;
    return result;
  }
  /** `status.runs`: the receipts the store holds, counted at most every
   * RUN_COUNT_MAX_AGE_MS and kept current by admissions and forgetting
   * discards in between. Undefined while they can't be counted: a worker
   * deletes an earlier keeper's store that says it holds none. */
  private storedRuns(): number | undefined {
    const now = performance.now();
    if (!this.runCount || now - this.runCount.at >= RUN_COUNT_MAX_AGE_MS) {
      const value = this.readStore(() => this.store.count());
      if (value === null) return undefined;
      this.runCount = { value, at: now };
    }
    return this.runCount.value;
  }
  /**
   * Returns the pages of the rows discards deleted to the file system
   * (`compactSqliteStore`), at most every STORE_COMPACTION_INTERVAL_MS, in the
   * ordered request queue, and only while few rows are live
   * (`STORE_COMPACTION`): it holds the keeper's thread while it runs. A
   * failure (a full disk) leaves the store as it was, every row kept, and it
   * is tried again an interval later.
   */
  private compactStore(): void {
    this.compactionDue = false;
    this.compactedAt = performance.now();
    const task = this.serial.then(() => {
      if (this.closing || this.storeClosed) return;
      try {
        // Named with its generation's directory: a worker may run several keepers.
        const name = `${basename(this.config.stateDir)}/receipts.sqlite`;
        const line = describeSqliteCompaction(name, compactSqliteStore(this.store.db, join(this.config.stateDir, "receipts.sqlite"), STORE_COMPACTION), STORE_COMPACTION, this.compactionLog);
        if (line) this.hooks.log?.(line);
      } catch (error) {
        this.compactionDue = true;
        this.hooks.log?.(`${basename(this.config.stateDir)}/receipts.sqlite compaction failed (${error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 200) : "unknown error"}); it is unchanged, and the keeper tries again in ${STORE_COMPACTION_INTERVAL_MS / 60_000} minutes`);
      }
    });
    this.serial = task.catch(() => {});
  }
  /**
   * Releases a run whose processes could not be confirmed stopped, on
   * its user's explicit, confirmed request: its receipt ends `cancelled` with
   * reason `released`, keeping `cleanupError` and `cleanupFailures`, and it
   * frees its slot. The keeper stops tracking and signalling its processes,
   * which may still run: their output is no longer kept, and their scoped
   * secrets are removed. Only an unresolved run is released; a settled one
   * answers as it ended, so a repeated release changes nothing.
   */
  private release(receipt: RunReceipt): ReleaseResult {
    if (receipt.state === "completed" || receipt.state === "cancelled") return { receipt, released: false, ...this.endOf(receipt) };
    if (receipt.state !== "unknown")
      throw new ExecutorError("run_not_unresolved", "This run is still running and its keeper tracks it, so it was not released; stop it instead.");
    const live = this.active.get(receipt.operationId);
    const released = live?.receipt ?? receipt;
    if (live) {
      // No further attempt or check settles it, and nothing more is read from
      // it; what it delivered so far is kept (`saveEnd`). One whose own process
      // was not seen to exit was known to run until now.
      live.cleanupPending = false;
      live.endedAt ??= new Date().toISOString();
      live.finishing ??= Promise.resolve();
      live.outputSealed = true;
      clearTimeout(live.timer);
      live.child?.stdout.destroy();
      live.child?.stderr.destroy();
      this.closeWindowsHandles(live);
      this.active.delete(receipt.operationId);
    }
    released.state = "cancelled";
    released.reason = "released";
    released.stdinClosed = true;
    if (live) {
      live.unrecorded = true;
      if (!this.saveEnd(live)) this.unsaved.set(released.operationId, live);
    } else if (this.recoverStore()) this.store.unwaited(() => this.store.put(released));
    else throw new ExecutorError("store_failed", this.storeFailure!.code);
    this.notify(released.operationId);
    return { receipt: { ...released }, released: true, ...this.endOf(released) };
  }
  /**
   * Takes output a run delivered: it waits in the run's queue for the next
   * batch (`flushOutput`), so a burst of chunks costs one write and one
   * transaction, and the keeper's thread stays free to answer its worker. A
   * command whose output piles up faster than it is written stops being read
   * (`OUTPUT_PAUSE_BYTES`) until the batch caught up.
   */
  private output(run: ActiveRun, stream: "stdout" | "stderr", data: Buffer): void {
    if (run.outputSealed || !data.length) return;
    if (stream === "stderr") run.openLine = data[data.length - 1] !== 0x0a;
    run.pending.push({ stream, data });
    run.pendingBytes += data.length;
    this.outputQueue.add(run);
    if (!run.paused && run.pendingBytes >= run.outputLimit) {
      run.paused = true;
      run.pausedAt = Date.now();
      run.pty?.pause();
      run.child?.stdout.pause();
      run.child?.stderr.pause();
    }
    this.scheduleOutputFlush();
  }
  /** The next batch: at once (on a later turn) after a quiet moment, else
   * `OUTPUT_FLUSH_INTERVAL_MS` after the previous one. */
  private scheduleOutputFlush(): void {
    if (this.flushTimer || this.storeClosed) return;
    const wait = Math.max(0, this.lastFlushAt + OUTPUT_FLUSH_INTERVAL_MS - performance.now());
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushOutput();
    }, wait);
  }
  /**
   * Writes the output that waits, of every run (or of `only`, all of it, as
   * a run settles or is released), and publishes it in one transaction that
   * does not wait for the disk (`ExecutorStore.writeOutput`): a run that
   * prints without pause costs a few writes a second instead of an fsync per
   * chunk, which held the keeper on the file system's journal so that it
   * answered nothing else. The files are made durable in the background
   * (`syncOutput`). Answers whether the store took all of it.
   *
   * What it did not take goes back to its run's queue as it was, its receipt's
   * counts too: it is read from there (`heldOutput`) and written again once
   * the store works (`recoverStore`). Until then the next batches wait, and
   * only tell the readers of what arrived.
   *
   * The transaction takes the store's write lock before it reads anything
   * (`immediate`), and waits there while another process holds it
   * (`STORE_BUSY_TIMEOUT_MS`): SQLite never waits when a transaction that read
   * first, as each run's write does, turns to writing. One that still finds
   * the store locked took nothing from the queue.
   */
  private flushOutput(only?: ActiveRun): boolean {
    if (this.storeClosed) return false;
    if (!only) this.lastFlushAt = performance.now();
    const runs = only ? (this.outputQueue.has(only) ? [only] : []) : [...this.outputQueue];
    if (!runs.length) return true;
    if (!this.writing) {
      for (const run of runs) this.notify(run.receipt.operationId);
      return false;
    }
    const segmentBytes = Math.floor(this.config.maxLogBytes / 4);
    const batches: Array<{ run: ActiveRun; chunks: OutputChunk[]; bytes: number; counts: OutputCounts; write?: OutputWrite }> = [];
    let budget = only ? Number.POSITIVE_INFINITY : OUTPUT_FLUSH_MAX_BYTES, failure: { error: unknown } | undefined;
    try {
      this.store.relaxed(() =>
        this.store.db.transaction(() => {
          for (const run of runs) {
            if (budget <= 0) break;
            let count = 0, bytes = 0;
            while (count < run.pending.length && (count === 0 || bytes + run.pending[count]!.data.length <= budget)) bytes += run.pending[count++]!.data.length;
            const batch: (typeof batches)[number] = { run, chunks: run.pending.splice(0, count), bytes, counts: outputCounts(run.receipt) };
            batches.push(batch);
            run.pendingBytes -= bytes;
            budget -= bytes;
            if (!run.pending.length) this.outputQueue.delete(run);
            // Each run's rows are a savepoint of their own: one that fails
            // takes no other run's output with it.
            try {
              batch.write = this.store.writeOutput(run.receipt, batch.chunks, segmentBytes);
            } catch (error) {
              failure ??= { error };
            }
          }
        }).immediate(),
      );
    } catch (error) {
      // The batch did not commit: none of its output is recorded.
      failure = { error };
      for (const batch of batches) batch.write = undefined;
    }
    for (const { run, chunks, bytes, counts, write } of batches) {
      if (write) {
        for (const file of write.files) this.unsynced.set(file, run.receipt.operationId);
        if (write.directory) this.directoryUnsynced = true;
        this.resumeOutput(run);
      } else {
        Object.assign(run.receipt, counts);
        run.pending = chunks.concat(run.pending);
        run.pendingBytes += bytes;
        this.outputQueue.add(run);
      }
    }
    if (failure) this.storeFailed(failure.error);
    // Once it is known whether the store fails: readers read what it did not
    // take from memory then.
    for (const { run } of batches) this.notify(run.receipt.operationId);
    if (this.outputQueue.size && !only && !failure) this.scheduleOutputFlush();
    return !failure;
  }
  /** Reads a paused run's output again once little of it waits. */
  private resumeOutput(run: ActiveRun): void {
    if (run.pendingBytes < OUTPUT_RESUME_BYTES) this.readOn(run);
  }
  /**
   * Reads a run's output, although it was paused, until `limit` bytes of it
   * wait to be written. A run that ends gets more room than others: what it
   * printed last is still in its pipes or its terminal, and on macOS a
   * terminal's program can't exit before that is read, not even after SIGKILL.
   */
  private readOn(run: ActiveRun, limit = run.outputLimit): void {
    run.outputLimit = limit;
    if (!run.paused) return;
    run.paused = false;
    run.pty?.resume();
    run.child?.stdout.resume();
    run.child?.stderr.resume();
  }
  /**
   * Makes the output written since the last pass durable, off the keeper's
   * thread (`ExecutorStore.syncOutputFiles`): every `OUTPUT_SYNC_MS`, one pass
   * at a time. A file whose sync fails is written all the same, and read, so
   * its run goes on: the next pass tries it again.
   */
  private syncOutput(): Promise<void> {
    if (this.syncing) return this.syncing;
    if (this.storeClosed || (!this.unsynced.size && !this.directoryUnsynced)) return Promise.resolve();
    const files = [...this.unsynced];
    this.unsynced.clear();
    const directory = this.directoryUnsynced;
    this.directoryUnsynced = false;
    this.syncing = (async () => {
      let failed = false;
      for (const [file, operationId] of files) {
        await this.store.syncOutputFiles([file], false).catch((error: unknown) => {
          failed = true;
          this.syncFailed(error);
          if (this.active.has(operationId)) this.unsynced.set(file, operationId);
        });
      }
      if (directory)
        await this.store.syncOutputFiles([], true).catch((error: unknown) => {
          failed = true;
          this.syncFailed(error);
        });
      this.syncFailing = failed;
    })().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }
  /** Output could not be made durable: a crash of the host may lose what the
   * page cache holds of it. The log says so once, until a pass succeeds. */
  private syncFailed(error: unknown): void {
    if (!this.syncFailing) this.hooks.log?.(`output is written but not durable yet (${storeFailureCode(error)}); trying again every ${OUTPUT_SYNC_MS / 1000} s`);
    this.syncFailing = true;
  }
  /** Makes a settling run's output durable before its final receipt: its
   * files, the directory when its entries changed, after a pass already in
   * flight. Waits until `until` at most: a disk that takes longer delays no
   * run's end. */
  private async syncRunOutput(run: ActiveRun, until: number): Promise<void> {
    const files: string[] = [];
    for (const [file, operationId] of this.unsynced)
      if (operationId === run.receipt.operationId) {
        files.push(file);
        this.unsynced.delete(file);
      }
    const directory = this.directoryUnsynced;
    this.directoryUnsynced = false;
    if (!files.length && !directory && !this.syncing) return;
    const inFlight = this.syncing;
    await waitUntil(
      until,
      (async () => {
        await inFlight?.catch(() => {});
        await this.store.syncOutputFiles(files, directory);
      })().catch((error: unknown) => this.syncFailed(error)),
    );
  }
  /**
   * Settles an agent's command that is ended because this machine runs out of
   * memory (`memory-guard.ts`, whose thread signals it itself): it ends
   * `cancelled`, and its output with `why`. One that was seen to exit first,
   * by that signal, ends so too; one that ended by itself, or that someone
   * stopped, ends as it did.
   */
  private endForMemory(operationId: string, why: string): void {
    const run = this.active.get(operationId);
    if (!run || run.cancelled || run.settling || (run.finishing && run.receipt.exitCode === 0)) return;
    run.memoryEnd = why;
    if (run.finishing) {
      run.cancelled = true;
      run.receipt.reason = OUT_OF_MEMORY_REASON;
      return;
    }
    void this.finish(run, true, OUT_OF_MEMORY_REASON).catch(() => {});
  }
  private finish(run: ActiveRun, cancelled: boolean, reason?: string): Promise<void> {
    if (run.finishing) return run.finishing;
    if (cancelled) run.cancelled = true;
    if (reason) {
      run.receipt.reason = reason;
      // Polls during the grace period see why the run is ending: from memory
      // when it ends for want of it, and the store takes it with the end.
      if (run.memoryEnd !== undefined) run.unrecorded = true;
      else this.record(run);
    }
    run.finishing = (async () => {
      clearTimeout(run.timer);
      this.readOn(run, run.pendingBytes + OUTPUT_PAUSE_BYTES);
      try {
        await this.terminate(run);
      } catch (error) {
        this.cleanupUncertain(run, error);
        throw new ExecutorError("process_cleanup_uncertain");
      }
      await this.settleFinishedRun(run);
    })().catch(error => {
      if (!run.cleanupPending) this.storeFailed(error);
      throw error;
    });
    return run.finishing;
  }
  /** Stops what remains of a run's processes and waits for its leader to
   * exit: its stop signal, PROCESS_STOP_GRACE_MS (less when memory runs out),
   * then SIGKILL. Throws when
   * that cannot be confirmed: a signal was refused, processes remained after
   * SIGKILL, or the leader's exit was not seen. Ending a run and stopping one
   * whose cleanup was uncertain again both use it. */
  private async terminate(run: ActiveRun): Promise<void> {
    const pid = run.process.pid;
    const graceMs = run.memoryEnd === undefined ? PROCESS_STOP_GRACE_MS : MEMORY_STOP_GRACE_MS;
    if (run.job && pid) {
      // Windows: every process of the run's job (`windows-jobs.ts`), Ctrl+Break
      // to its process group first; what a command that exited by itself
      // left running is stopped with it. A terminal is hung up instead, as
      // closing its window does, and whatever outlasts its pseudo console
      // ends with its job after the grace period.
      const ended = await terminateRunJob(run.job, {
        hostPid: pid,
        graceMs,
        forceKillWaitMs: 2000,
        exitedByItself: run.exited,
        ...(run.pty ? { polite: () => run.pty!.hangup() } : {}),
      });
      if (!run.pty && !run.cancelled && ended.leftovers.count && !run.receipt.leftoverProcesses) run.receipt.leftoverProcesses = ended.leftovers;
    } else if (pid) {
      if (run.pty) {
        // A terminal's interactive shell ignores SIGTERM; a hangup is how a
        // closed terminal ends it, and it passes the hangup on to its jobs. A
        // job that ignores it keeps running, as after ssh. Once the shell
        // exited and its group is gone, the group's number may be anyone's
        // by now: nothing is signalled.
        if (!run.exited || isPosixProcessGroupRunning(pid))
          await terminateProcessTree(run.process, { signal: "SIGHUP", graceMs: PROCESS_STOP_GRACE_MS, forceKillWaitMs: 2000, onForceKill: () => this.readOn(run, Number.POSITIVE_INFINITY) });
      } else {
        // Everything a command started ends with it: its whole
        // session, whichever process groups its descendants made.
        const ended = await terminateProcessSession(run.process, {
          signal: "SIGTERM",
          graceMs,
          forceKillWaitMs: 2000,
          leaderExited: () => run.exited,
          // Only a command that exited by itself left anything running, and
          // reading the command lines of one that is stopped waits for memory.
          describeLeftovers: !run.cancelled,
        });
        if (ended.scope === "process_group") run.receipt.cleanupScope = "process_group";
        // What a command that exited by itself left running was stopped with it.
        if (!run.cancelled && ended.leftovers.count && !run.receipt.leftoverProcesses) run.receipt.leftoverProcesses = ended.leftovers;
      }
    }
    await Promise.race([
      run.process.exited,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new ExecutorError("process_exit_unknown")), 2000);
        void run.process.exited.then(() => clearTimeout(timer));
      }),
    ]);
  }
  private async settleFinishedRun(run: ActiveRun): Promise<void> {
    // Whatever it printed drains, however much of it waits.
    this.readOn(run, Number.POSITIVE_INFINITY);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      run.outputClosed.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 2000); }),
    ]);
    clearTimeout(timer);
    if (run.memoryEnd !== undefined) this.output(run, "stderr", Buffer.from(`${run.openLine ? "\n" : ""}${run.memoryEnd}\n`));
    // Once the owned process group is gone, an inherited pipe belongs to a
    // detached process. Bound its lifetime, mark the truncation, and freeze
    // offsets before publishing a terminal receipt.
    run.outputSealed = true;
    if (!drained) {
      run.receipt.outputTruncated = true;
      run.child?.stdout.destroy();
      run.child?.stderr.destroy();
    }
    // Everything it delivered is written, and durable, before the final
    // receipt counts it.
    const until = performance.now() + END_DISK_WAIT_MS;
    this.flushOutput(run);
    await this.syncRunOutput(run, until);
    this.closeWindowsHandles(run);
    // That it ended by itself is told once the disk has it, too: after a power
    // failure a run whose end is lost counts as cut off, and is started again.
    // On a disk that takes longer than `END_DISK_WAIT_MS` it is told all the
    // same. One that was stopped didn't finish either way, and a keeper that
    // stops makes everything durable.
    run.settling = run.receipt.state === "running" && !run.cancelled && !this.closing;
    run.receipt.state = run.cancelled ? "cancelled" : "completed";
    run.receipt.stdinClosed = true;
    // It ended whether or not the store takes that now: it frees its slot, and
    // its end and output are answered from memory until they are saved.
    run.unrecorded = true;
    if (!this.saveEnd(run)) this.unsaved.set(run.receipt.operationId, run);
    else if (run.settling) await waitUntil(until, this.store.durable());
    run.settling = false;
    this.active.delete(run.receipt.operationId);
    this.notify(run.receipt.operationId);
  }
  /** Saves a run that ended: what it still has to write, its private files
   * gone, then its final receipt. Answers whether all of it is. */
  private saveEnd(run: ActiveRun): boolean {
    let cleared = true;
    try {
      removeEntries(run.secrets);
    } catch (error) {
      cleared = false;
      this.storeFailed(error);
    }
    return this.flushOutput(run) && cleared && this.record(run);
  }
  /**
   * Refuses a start that failed before anything was spawned, when that is
   * because the store takes no writes (its private files could not be made):
   * nothing was started, so its record goes too, now or once the store
   * works. Returns when the store works: the start failed for another reason.
   */
  private refuseUnstarted(receipt: RunReceipt, secrets: string): void {
    try {
      this.store.probe();
      return;
    } catch (error) {
      this.storeFailed(error);
    }
    this.withdraw(receipt);
    try {
      removeEntries(secrets);
    } catch {
      // The store's next start deletes them.
    }
    throw this.storeRefusal();
  }
  /** Takes back the record of a start that started nothing, now or once the
   * store works (`recoverStore`). */
  private withdraw(receipt: RunReceipt): void {
    this.withdrawn.add(receipt.operationId);
    try {
      this.store.unwaited(() => this.store.withdraw(receipt.operationId));
      this.withdrawn.delete(receipt.operationId);
    } catch {
      // `recoverStore` tries again.
    }
    if (this.runCount) this.runCount.value--;
  }
  /** A settled or released run's job and host handles (Windows). An empty
   * job goes with its last handle. */
  private closeWindowsHandles(run: ActiveRun): void {
    try {
      if (run.exitHandle) windowsCloseHandle(run.exitHandle);
      if (run.job) closeRunJob(run.job);
    } catch {
      // A handle that does not close leaks no process.
    }
    run.exitHandle = undefined;
    run.job = undefined;
  }
  async close(): Promise<void> {
    this.closing = true;
    this.memoryWatch.close();
    clearInterval(this.leaseTimer);
    clearInterval(this.syncTimer);
    for (const [sink] of this.subscribers) {
      this.unsubscribe(sink);
      sink.end();
    }
    // Those that wait for the disk start nothing any more.
    for (const launch of this.launching.values()) launch.takeBack("executor_shutdown");
    await this.serial;
    await Promise.allSettled([...this.launching.values()].map((launch) => launch.receipt));
    await Promise.allSettled([...this.active.values()].map((run) => this.finish(run, true, "executor_shutdown")));
    // What a run without a final receipt (an unresolved one) delivered is
    // written, and the last written output made durable. A store that failed
    // is tried once more: what it does not take now is lost.
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.recoverStore()) this.hooks.log?.(`stopping while the store takes no writes (${this.storeFailure?.code}): the output of ${this.outputQueue.size} command(s) and the end of ${this.unsaved.size} are not saved`);
    this.flushOutput();
    // A pass in flight, then whatever it did not cover.
    await this.syncOutput().catch(() => {});
    await this.syncOutput().catch(() => {});
    this.storeClosed = true;
    this.store.close();
  }
}
