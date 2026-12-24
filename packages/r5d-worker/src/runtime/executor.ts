import { createHash, timingSafeEqual } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { realpathSync, rmSync, writeFileSync, lstatSync, readFileSync, closeSync } from "node:fs";
import { basename, join } from "node:path";
import { windowsCloseHandle, windowsExitCode, windowsOpenProcess, type WindowsHandle } from "@ricsam/r5d-api/windows-native";
import { PtySession } from "./pty";
import { shellSpawnArguments } from "./shell-command";
import { jobHostArgument } from "./job-host";
import { closeRunJob, createRunJob, JOB_HOST_ENTRYPOINT, reopenRunJob, runJobActive, terminateRunJob, type RunJob } from "./windows-jobs";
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
  ExecutorConfig,
  ExecutorCredential,
  ExecutorError,
  ExecutorRequest,
  EXECUTOR_CAPABILITY,
  EXECUTOR_CAPACITY_CAPABILITY,
  EXECUTOR_DISCARD_CAPABILITY,
  EXECUTOR_LIFETIME_CAPABILITY,
  EXECUTOR_NUL_INPUT_CAPABILITY,
  EXECUTOR_OUTPUT_BATCHED_CAPABILITY,
  EXECUTOR_OUTPUT_ORDER_CAPABILITY,
  EXECUTOR_PIPE_TERMINAL_CAPABILITY,
  EXECUTOR_PTY_CAPABILITY,
  EXECUTOR_RELEASE_CAPABILITY,
  EXECUTOR_STREAM_CAPABILITY,
  EXECUTOR_TERMINAL_CAPABILITY,
  EXECUTOR_WINDOWS_SHELLS_CAPABILITY,
  KEEPER_STORE_FAILED_MESSAGE,
  PROCESS_STOP_GRACE_MS,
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
  type RunIdentity,
  type RunReceipt,
  type StreamRead,
  type StreamSink,
  type SubscribeResult,
} from "./protocol";
import { ExecutorStore, openPrivateFile, privateDirectory, storeBusy, type OutputChunk, type OutputWrite } from "./storage";
import { compactSqliteStore, describeSqliteCompaction, type SqliteCompactionLimits } from "./sqlite-compaction";
import { AdapterGrantRegistry, digest } from "./releases/grants";
import { underCwdRoot } from "./cwd-roots";
import { hostEnvironment, mergeEnvironment } from "./host-environment";

const windows = process.platform === "win32";

type ActiveRun = {
  receipt: RunReceipt;
  child?: ChildProcessWithoutNullStreams;
  pty?: PtySession;
  process: KillableSubprocess;
  /** On Windows (a native remote): the run's job, which holds every process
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
  /** Its pipes are not read until its pending output is written: a command
   * that prints faster than the keeper writes waits for it. */
  paused?: boolean;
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
/** How long a run's final receipt waits for its output to be durable. */
const OUTPUT_FINAL_SYNC_WAIT_MS = 5_000;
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
};

/** Resource owner, never instantiated in a replaceable adapter. No legacy worker singleton imports. */
export class HostExecutor {
  readonly config: ResolvedConfig;
  readonly store: ExecutorStore;
  private readonly adapters: AdapterGrantRegistry;
  readonly hello: RuntimeHello;
  private readonly active = new Map<string, ActiveRun>();
  get idle() { return this.active.size === 0; }
  private readonly subscribers = new Map<StreamSink, Subscriber>();
  private readonly leaseTimer: ReturnType<typeof setInterval>;
  private closing = false;
  private poisoned = false;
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

  constructor(
    config: ExecutorConfig,
    /** Whether this keeper opens terminals: node-pty loads in its helper
     * (`daemon.ts`). Without it, PTY admission is refused. */
    private readonly nativePty = false,
    private readonly hooks: HostExecutorHooks = {},
  ) {
    this.config = ExecutorConfig.parse(config);
    this.epoch = hostProcessEpoch();
    this.store = new ExecutorStore(this.config.stateDir, this.config.installationId, this.config.workerId, this.epoch);
    try {
      this.adapters = new AdapterGrantRegistry(this.store.db, this.config);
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
        ...(windows ? [EXECUTOR_WINDOWS_SHELLS_CAPABILITY] : []),
        ...(nativePty ? [EXECUTOR_PTY_CAPABILITY] : []),
      ],
    };
    this.leaseTimer = setInterval(() => {
      const now = performance.now();
      if (now - this.lastTick > SUSPENDED_GAP_MS) this.lastContact = now;
      this.lastTick = now;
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
      // What discards deleted goes back to the file system, now and then.
      if (this.compactionDue && now - this.compactedAt >= STORE_COMPACTION_INTERVAL_MS) this.compactStore();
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
    run.finishing = this.settleFinishedRun(run).catch(() => { this.poisoned = true; });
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
    this.store.put(run.receipt);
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
      .catch(() => { this.poisoned = true; })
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
   * reason). A stop that fails leaves it unresolved, with the failure as its
   * `cleanupError`, until the next attempt. */
  private reconcileOrphan(operationId: string): Promise<void> {
    let check = this.orphanChecks.get(operationId);
    if (check) return check;
    check = (async () => {
      const receipt = this.store.get(operationId);
      if (!receipt || receipt.state !== "unknown" || this.active.has(operationId) || !this.orphanCheckable(receipt)) return;
      if (windows) {
        // A job outlives its keeper's handle while a process holds it (its
        // host holds a handle to it too): gone means the run ended.
        const job = reopenRunJob(this.config.installationId, operationId);
        if (job) {
          try {
            if (runJobActive(job))
              await terminateRunJob(job, { hostPid: receipt.pid!, graceMs: PROCESS_STOP_GRACE_MS, forceKillWaitMs: 2000, exitedByItself: false });
          } catch (error) {
            const current = this.store.get(operationId);
            if (current?.state !== "unknown") return;
            current.cleanupError = error instanceof Error ? error.message.slice(0, 500) : "Process cleanup failed";
            current.cleanupFailures = (current.cleanupFailures ?? 0) + 1;
            this.store.put(current);
            return;
          } finally {
            closeRunJob(job);
          }
        }
        const current = this.store.get(operationId);
        if (current?.state !== "unknown") return;
        current.state = "cancelled";
        if (current.reason !== "admission_outcome_uncertain") current.reason = "executor_restarted";
        current.stdinClosed = true;
        this.store.put(current);
        return;
      }
      const startTicks = this.store.host(operationId)!.startTicks!;
      const sid = receipt.pid!;
      const members = await listSessionMembers(sid);
      if (!members) return;
      const leader = members.find((member) => member.pid === sid);
      if (members.length && !(leader && leader.startTicks !== startTicks)) {
        try {
          await terminateProcessSession(
            { pid: sid, exited: new Promise<number>(() => {}), kill: () => {} },
            { signal: "SIGTERM", graceMs: PROCESS_STOP_GRACE_MS, forceKillWaitMs: 2000, leaderExited: () => !leader, leaderStartTicks: startTicks },
          );
        } catch (error) {
          // Read again: a release may have settled it meanwhile.
          const current = this.store.get(operationId);
          if (current?.state !== "unknown") return;
          current.cleanupError = error instanceof Error ? error.message.slice(0, 500) : "Process cleanup failed";
          current.cleanupFailures = (current.cleanupFailures ?? 0) + 1;
          this.store.put(current);
          return;
        }
      }
      const current = this.store.get(operationId);
      if (current?.state !== "unknown") return;
      current.state = "cancelled";
      if (current.reason !== "admission_outcome_uncertain") current.reason = "executor_restarted";
      current.stdinClosed = true;
      this.store.put(current);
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
   * the run to settle outside that boundary.
   */
  handle(input: unknown, sink?: StreamSink): Promise<unknown> {
    let request: ReturnType<typeof ExecutorRequest.parse>;
    try {
      request = ExecutorRequest.parse(input);
      if (["authority", "subscribe", "input"].includes(request.command.method)) return this.dispatch(request, sink);
    } catch (error) {
      return Promise.reject(error);
    }
    const task = this.serial.then(() => this.dispatch(input));
    this.serial = task.catch(() => {});
    const command = request.command;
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
          const receipt = this.active.get(subscriber.operationId)?.receipt ?? this.store.get(subscriber.operationId);
          if (!receipt) throw new ExecutorError("run_not_found");
          if (subscriber.offset < receipt.stdoutBytes) {
            const chunk = this.store.read(subscriber.operationId, "stdout", subscriber.offset, receipt.stdoutBytes, STREAM_CHUNK_BYTES);
            subscriber.offset = chunk.nextOffset;
            await subscriber.sink.send({ event: "output", offset: subscriber.offset, base64: chunk.base64 });
            if (subscriber.closed) return;
            continue;
          }
          if (!this.active.has(subscriber.operationId) || ["completed", "cancelled", "unknown"].includes(receipt.state)) {
            await subscriber.sink.send({ event: "exit", receipt: { ...receipt } });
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
  /** Slots of a lane in use: its live runs, and its unresolved runs this
   * keeper holds no process handle for. */
  private heldSlots(lane: Lane, unresolved: RunReceipt[] = this.store.unresolved()): number {
    let held = 0;
    for (const run of this.active.values()) if (run.receipt.lane === lane) held++;
    for (const receipt of unresolved) if (receipt.lane === lane && !this.active.has(receipt.operationId)) held++;
    return held;
  }
  private authority(): { fence: OwnershipFence; validUntil: number } | null {
    const row = this.store.db.query("SELECT fence, valid_until FROM authority WHERE id=1").get() as {
      fence: string;
      valid_until: number;
    } | null;
    return row ? { fence: OwnershipFence.parse(JSON.parse(row.fence)), validUntil: row.valid_until } : null;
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
    const run = this.store.get(identity.operationId);
    if (!run || run.userId !== identity.userId || run.sessionId !== (identity.sessionId ?? null)) throw new ExecutorError("run_not_found");
    return run;
  }
  private async dispatch(input: unknown, sink?: StreamSink): Promise<unknown> {
    if (this.closing) throw new ExecutorError("executor_unavailable");
    const request = ExecutorRequest.parse(input);
    const principal = this.authenticate(request);
    this.hooks.contact?.(principal);
    this.lastContact = performance.now();
    const command = request.command;
    if (command.method === "adapter.register") return this.adapters.register(principal, command.grant, this.hello, this.authority()?.fence.ownerId);
    if (command.method === "adapter.retire") return this.adapters.retire(principal, command.principalId, this.authority()?.fence.ownerId);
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
      const unresolved = this.store.unresolved();
      const perLane = (count: (lane: Lane) => number) =>
        Object.fromEntries((Object.keys(this.config.capacity) as Lane[]).map((lane) => [lane, count(lane)])) as ExecutorStatus["active"];
      return {
        hello: this.hello,
        workerId: this.config.workerId,
        authority: this.authority(),
        capacity: this.config.capacity,
        active: perLane((lane) => [...this.active.values()].filter((r) => r.receipt.lane === lane).length),
        unknown: unresolved.length,
        // Only a keeper whose store failed refuses every start; an unresolved
        // run holds its own slot instead.
        degraded: this.poisoned,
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
      // A renewal never waits for the disk: every start of the store expires
      // the lease anyway (`relaxed`).
      this.store.relaxed(() =>
        this.store.db
          .query("INSERT INTO authority VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET fence=excluded.fence,valid_until=excluded.valid_until")
          .run(canonicalJson(command.fence), command.validUntil),
      );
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
      const previous = this.store.get(operation.operationId);
      if (previous) {
        if (previous.payloadHash !== hash) throw new ExecutorError("operation_payload_mismatch");
        return previous;
      }
      // A keeper whose store failed (it could not record a run's output or
      // final state) starts nothing until it is replaced.
      if (this.poisoned) throw new ExecutorError("reconciliation_required", KEEPER_STORE_FAILED_MESSAGE, true);
      if (!principal.lanes.includes(payload.lane)) throw new ExecutorError("forbidden_lane");
      // A run whose processes could not be confirmed stopped holds its slot
      // until they are gone or it is released: the keeper never runs
      // more than its slots, and every other command still starts.
      if (this.heldSlots(payload.lane) >= this.config.capacity[payload.lane])
        // Authenticated, hash/dedupe checked, and no keeper receipt admitted yet.
        // Report definitive rejection; callers retain the negative receipt and
        // never auto-retry busy under the same operation ID.
        throw new ExecutorError("capacity_busy", "capacity_busy", true);
      if (payload.pty && !this.nativePty) throw new ExecutorError("pty_unavailable");
      if (payload.pty && !payload.interactive) throw new ExecutorError("pty_requires_interactive");
      const cwd = realpathSync(payload.cwd);
      // Refused before anything is admitted (`isStartDirectoryRefusal`).
      if (!principal.cwdRoots.some((root) => underCwdRoot(root, cwd))) throw new ExecutorError("forbidden_cwd");
      const credentials = payload.credentials.map((reference) => {
        let credential = this.config.credentials.find(
          (c) => c.id === reference.id && c.generation === reference.generation && c.userId === operation.userId,
        );
        let product = false;
        if (!credential && this.config.productCredentialDirectory && /^product-[a-f0-9]{40}$/.test(reference.id)) {
          const root=this.config.productCredentialDirectory, stat=lstatSync(root);
          if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync(root)!==root) throw new ExecutorError("forbidden_credential");
          try { privateDirectory(root); } catch { throw new ExecutorError("forbidden_credential"); }
          const fd=openPrivateFile(join(root,`${reference.id}-${reference.generation}.json`),"forbidden_credential",1024*1024,{singleLink:true});
          try {
            credential=ExecutorCredential.parse(JSON.parse(readFileSync(fd,"utf8")));
            product=credential.id===reference.id&&credential.generation===reference.generation&&credential.userId===operation.userId&&credential.installationId===this.config.installationId&&principal.userIds.includes(operation.userId);
            if(!product) throw new ExecutorError("forbidden_credential");
          } finally {closeSync(fd);}
        }
        if (!credential || (!product && !principal.credentialIds.includes(reference.id))) throw new ExecutorError("forbidden_credential");
        return credential;
      });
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
      this.store.put(receipt); // Intent is durable before credential staging or spawn.
      if (this.runCount) this.runCount.value++;
      const secrets = join(this.config.stateDir, "secrets", tokenHash(operation.operationId));
      // Whether a process may exist: set just before the spawn.
      let spawning = false;
      let job: RunJob | undefined;
      let exitHandle: WindowsHandle | undefined;
      try {
        privateDirectory(secrets);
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
        if (windows) job = createRunJob(this.config.installationId, operation.operationId);
        spawning = true;
        if (payload.pty) {
          pty = new PtySession({ argv: spawned.argv, cwd, env: spawned.env, cols: payload.pty.cols, rows: payload.pty.rows, ...(job ? { job: job.name } : {}), ...(spawned.verbatim ? { verbatim: true as const } : {}) });
          await pty.ready;
        } else if (job) {
          // The job host is the run's process: detached (no console, a process
          // group of its own, never the keeper's), it joins the job and starts
          // the command hidden, with these pipes.
          child = spawn(process.execPath, [JOB_HOST_ENTRYPOINT, jobHostArgument(job.name, spawned.argv, spawned.verbatim)], { cwd, env: spawned.env, detached: true, stdio: "pipe", windowsHide: true });
          // Bun reports only the low 8 bits of a Windows exit code: this
          // handle, opened before Bun can let the process go, reads all of it.
          if (child.pid) exitHandle = windowsOpenProcess(child.pid) ?? undefined;
        } else {
          child = spawn(spawned.argv[0]!, spawned.argv.slice(1), { cwd, env: spawned.env, detached: true, stdio: "pipe" });
        }
        receipt.pid = pty?.runPid ?? child?.pid ?? null;
        receipt.state = "running";
        // Before the running receipt: a keeper that restarts later knows which
        // host the processes started on and the leader's start.
        if (receipt.pid) this.store.recordHost(receipt.operationId, this.epoch, processStartTicks(receipt.pid));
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
        this.active.set(receipt.operationId, run);
        this.store.put(receipt);
        const onExit = (code: number | null, signal: string | null) => {
          run.exited = true;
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
        // A failure before the spawn (staging its credentials, say on a full
        // disk, or making its job) started nothing: the run ended without
        // running, and holds no slot. From the spawn on, a process may
        // exist; a job a previous keeper's successor can find by its name.
        // A run that became active keeps its handles: its exit settles it.
        if (!this.active.has(operation.operationId)) {
          if (exitHandle) windowsCloseHandle(exitHandle);
          if (job) closeRunJob(job);
        }
        if (spawning) {
          receipt.state = "unknown";
          receipt.reason = "admission_outcome_uncertain";
        } else {
          receipt.state = "cancelled";
          receipt.reason = "spawn_failed";
          receipt.stdinClosed = true;
        }
        this.store.put(receipt);
        rmSync(secrets, { force: true, recursive: true });
        return receipt;
      }
    }
    if (command.method === "discard") return this.discard(principal, command.runs, command.forget);
    const receipt = this.receipt(principal, command.run);
    if (command.method === "release") return this.release(receipt);
    if (command.method === "poll") {
      if (command.attach) this.attached(receipt.operationId);
      const id = receipt.operationId, ends = [receipt.stdoutBytes, receipt.stderrBytes] as const;
      const asked = [command.stdoutOffset, command.stderrOffset] as const;
      // `ordered` (`host-output-order-v1`): both streams in the order they
      // were written, within one budget; with `tail`, the last of it, from
      // where the order cuts it. A run whose order was not recorded reads as
      // without `ordered`, a tail from the last `maxBytes` of each stream.
      const offsets = command.tail
        ? (this.store.tailCut(id, ends, command.maxBytes) ?? ([Math.max(0, ends[0] - command.maxBytes), Math.max(0, ends[1] - command.maxBytes)] as const))
        : asked;
      const output = (command.ordered ? this.store.orderedRead(id, offsets, ends, command.maxBytes) : null) ?? {
        stdout: this.store.read(id, "stdout", offsets[0], ends[0], command.maxBytes),
        stderr: this.store.read(id, "stderr", offsets[1], ends[1], command.maxBytes),
      };
      return {
        receipt,
        ...output,
        stdout: readFromAsked(output.stdout, offsets[0], asked[0]),
        stderr: readFromAsked(output.stderr, offsets[1], asked[1]),
      } satisfies PollResult;
    }
    if (command.method === "subscribe") {
      if (!sink) throw new ExecutorError("invalid_request");
      if (!receipt.pty) throw new ExecutorError("not_a_pty");
      if (command.offset > receipt.stdoutBytes) throw new ExecutorError("invalid_offset");
      const subscriber: Subscriber = { operationId: receipt.operationId, offset: command.offset, sink, pumping: false, dirty: false, closed: false };
      this.subscribers.set(sink, subscriber);
      this.attached(receipt.operationId);
      // Registered before this admission reply is written: no byte that lands
      // between the reply and the first pump can be missed, since the pump
      // reads the store from the subscriber's own offset.
      void this.pump(subscriber);
      return { receipt: { ...receipt }, offset: command.offset } satisfies SubscribeResult;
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
    const prior = this.store.db
      .query("SELECT hash,state FROM actions WHERE run_id=? AND id=?")
      .get(receipt.operationId, command.actionId) as { hash: string; state: string } | null;
    if (prior && prior.hash !== actionHash) throw new ExecutorError("action_payload_mismatch");
    // A stop of a run whose processes could not be confirmed stopped tries
    // again at once, whatever stop came before it, its own included:
    // what becomes of the run is its receipt, not a control record. A run
    // this keeper can neither signal nor check stays as it is.
    if (command.method === "cancel" && receipt.state === "unknown") {
      const live = this.active.get(receipt.operationId);
      if (live?.cleanupPending) void this.retryCleanup(live);
      else if (!live && this.orphanCheckable(receipt)) void this.reconcileOrphan(receipt.operationId);
      else throw new ExecutorError("outcome_unknown");
      return { actionId: command.actionId, state: "completed", cleanupRetry: { failures: receipt.cleanupFailures ?? 0 } } satisfies ActionReceipt;
    }
    if (prior) return { actionId: command.actionId, state: prior.state };
    const run = this.active.get(receipt.operationId);
    // A run that is already ending (it exited, reached a limit or was cancelled
    // before) needs nothing more: its own receipt reports how it ends, without
    // changing a natural exit into a cancellation. Repeated cancellation cannot
    // act again and does not need another persistent control record.
    if (command.method === "cancel" && (receipt.state === "completed" || receipt.state === "cancelled" || (run?.finishing && receipt.state !== "unknown")))
      return { actionId: command.actionId, state: "completed" };
    if (!run || run.finishing) throw new ExecutorError(receipt.state === "unknown" ? "outcome_unknown" : "run_not_running");
    if (command.method === "write" && receipt.stdinClosed) throw new ExecutorError("stdin_closed");
    if (command.method === "resize" && !run.pty) throw new ExecutorError("not_a_pty");
    this.store.db.query("INSERT INTO actions VALUES (?,?,?,'accepted')").run(receipt.operationId, command.actionId, actionHash);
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
          this.store.put(run.receipt);
        }
      }
      this.store.db.query("UPDATE actions SET state='completed' WHERE run_id=? AND id=?").run(receipt.operationId, command.actionId);
      return { actionId: command.actionId, state: "completed" };
    } catch {
      // From here on the control may have had its effect, so it answers
      // `unknown` whatever else fails: a failure that escaped would reach the
      // caller as `invalid_request`, which says nothing was done.
      try {
        if (command.method === "write") {
          // A buffered write may still arrive. Reject new input behind its unknown outcome.
          run.receipt.stdinClosed = true;
          this.store.put(run.receipt);
        }
        this.store.db.query("UPDATE actions SET state='unknown' WHERE run_id=? AND id=?").run(receipt.operationId, command.actionId);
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
   * refused for one deletes nothing. A run the store does not have under that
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
    this.store.discardOutput(settled, forget);
    for (const receipt of settled) result.discarded.push(receipt.operationId);
    if (forget && this.runCount) this.runCount.value = Math.max(0, this.runCount.value - settled.length);
    this.compactionDue = true;
    return result;
  }
  /** `status.runs`: the receipts the store holds, counted at most every
   * RUN_COUNT_MAX_AGE_MS and kept current by admissions and forgetting
   * discards in between. */
  private storedRuns(): number {
    const now = performance.now();
    if (!this.runCount || now - this.runCount.at >= RUN_COUNT_MAX_AGE_MS) this.runCount = { value: this.store.count(), at: now };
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
    if (receipt.state === "completed" || receipt.state === "cancelled") return { receipt, released: false };
    if (receipt.state !== "unknown")
      throw new ExecutorError("run_not_unresolved", "This run is still running and its keeper tracks it, so it was not released; stop it instead.");
    const live = this.active.get(receipt.operationId);
    const released = live?.receipt ?? receipt;
    if (live) {
      // What it delivered so far is kept; nothing more is read from it.
      this.flushOutput(live);
      // No further attempt or check settles it, and nothing more is read from it.
      live.cleanupPending = false;
      live.finishing ??= Promise.resolve();
      live.outputSealed = true;
      this.dropPendingOutput(live);
      clearTimeout(live.timer);
      live.child?.stdout.destroy();
      live.child?.stderr.destroy();
      rmSync(live.secrets, { recursive: true, force: true });
      this.closeWindowsHandles(live);
      this.active.delete(receipt.operationId);
    }
    released.state = "cancelled";
    released.reason = "released";
    released.stdinClosed = true;
    this.store.put(released);
    this.notify(released.operationId);
    return { receipt: { ...released }, released: true };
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
    run.pending.push({ stream, data });
    run.pendingBytes += data.length;
    this.outputQueue.add(run);
    if (!run.paused && run.child && run.pendingBytes >= OUTPUT_PAUSE_BYTES) {
      run.paused = true;
      run.child.stdout.pause();
      run.child.stderr.pause();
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
   * (`syncOutput`). A run whose output cannot be recorded ends
   * (`output_persistence_failed`) and the keeper refuses new starts
   * (`degraded`), as before.
   *
   * The transaction takes the store's write lock before it reads anything
   * (`immediate`), and waits there while another process holds it
   * (`STORE_BUSY_TIMEOUT_MS`): SQLite never waits when a transaction that read
   * first, as each run's write does, turns to writing. One that still finds
   * the store locked took nothing from the queue, so the output waits for the
   * next batch, except a settling run's (`only`), which gets no other.
   */
  private flushOutput(only?: ActiveRun): void {
    if (this.storeClosed) return;
    if (!only) this.lastFlushAt = performance.now();
    const runs = only ? (this.outputQueue.has(only) ? [only] : []) : [...this.outputQueue];
    if (!runs.length) return;
    const segmentBytes = Math.floor(this.config.maxLogBytes / 4);
    const written: Array<{ run: ActiveRun; write: OutputWrite }> = [];
    const failed: ActiveRun[] = [];
    let budget = only ? Number.POSITIVE_INFINITY : OUTPUT_FLUSH_MAX_BYTES;
    let begun = false;
    try {
      this.store.relaxed(() =>
        this.store.db.transaction(() => {
          begun = true;
          for (const run of runs) {
            if (budget <= 0) break;
            let count = 0, bytes = 0;
            while (count < run.pending.length && (count === 0 || bytes + run.pending[count]!.data.length <= budget)) bytes += run.pending[count++]!.data.length;
            const chunks = run.pending.splice(0, count);
            run.pendingBytes -= bytes;
            budget -= bytes;
            if (!run.pending.length) this.outputQueue.delete(run);
            // Each run's rows are a savepoint of their own: one that fails
            // takes no other run's output with it.
            try {
              written.push({ run, write: this.store.writeOutput(run.receipt, chunks, segmentBytes) });
            } catch {
              failed.push(run);
            }
          }
        }).immediate(),
      );
    } catch (error) {
      // The batch did not commit: none of its output is recorded.
      if (begun) failed.push(...written.splice(0).map((item) => item.run));
      else if (only || !storeBusy(error)) failed.push(...runs);
    }
    for (const { run, write } of written) {
      for (const file of write.files) this.unsynced.set(file, run.receipt.operationId);
      if (write.directory) this.directoryUnsynced = true;
      this.resumeOutput(run);
      this.notify(run.receipt.operationId);
    }
    for (const run of failed) this.outputFailed(run);
    if (this.outputQueue.size && !only) this.scheduleOutputFlush();
  }
  /** Reads a paused run's pipes again once little of its output waits. */
  private resumeOutput(run: ActiveRun, force = false): void {
    if (!run.paused || (!force && run.pendingBytes >= OUTPUT_RESUME_BYTES)) return;
    run.paused = false;
    run.child?.stdout.resume();
    run.child?.stderr.resume();
  }
  /** Forgets the output a run delivered that is not written: it ended or
   * was released, or its output cannot be recorded. */
  private dropPendingOutput(run: ActiveRun): void {
    run.pending = [];
    run.pendingBytes = 0;
    this.outputQueue.delete(run);
    this.resumeOutput(run, true);
  }
  /** A run whose output could not be written, or made durable: it ends, and
   * the keeper starts nothing new until it is replaced (`degraded`). */
  private outputFailed(run: ActiveRun): void {
    this.poisoned = true;
    this.dropPendingOutput(run);
    void this.finish(run, true, "output_persistence_failed").catch(() => {});
  }
  /**
   * Makes the output written since the last pass durable, off the keeper's
   * thread (`ExecutorStore.syncOutputFiles`): every `OUTPUT_SYNC_MS`, one pass
   * at a time. A file whose sync fails ends its run as a failed write does.
   */
  private syncOutput(): Promise<void> {
    if (this.syncing) return this.syncing;
    if (this.storeClosed || (!this.unsynced.size && !this.directoryUnsynced)) return Promise.resolve();
    const files = [...this.unsynced];
    this.unsynced.clear();
    const directory = this.directoryUnsynced;
    this.directoryUnsynced = false;
    this.syncing = (async () => {
      for (const [file, operationId] of files) {
        try {
          await this.store.syncOutputFiles([file], false);
        } catch {
          const run = this.active.get(operationId);
          if (run) this.outputFailed(run);
          else this.poisoned = true;
        }
      }
      if (directory)
        await this.store.syncOutputFiles([], true).catch(() => {
          this.poisoned = true;
        });
    })().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }
  /** Makes a settling run's output durable before its final receipt: its
   * files, the directory when its entries changed, after a pass already in
   * flight. Waits at most `OUTPUT_FINAL_SYNC_WAIT_MS`: a disk that takes
   * longer delays no run's end. */
  private async syncRunOutput(run: ActiveRun): Promise<void> {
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      (async () => {
        await inFlight?.catch(() => {});
        await this.store.syncOutputFiles(files, directory);
      })().catch(() => {
        this.poisoned = true;
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OUTPUT_FINAL_SYNC_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  private finish(run: ActiveRun, cancelled: boolean, reason?: string): Promise<void> {
    if (run.finishing) return run.finishing;
    if (cancelled) run.cancelled = true;
    if (reason) {
      run.receipt.reason = reason;
      // Polls during the grace period see why the run is ending. Best effort:
      // the final receipt below is written either way.
      try { this.store.put(run.receipt); } catch { /* settled below */ }
    }
    run.finishing = (async () => {
      clearTimeout(run.timer);
      try {
        await this.terminate(run);
      } catch (error) {
        this.cleanupUncertain(run, error);
        throw new ExecutorError("process_cleanup_uncertain");
      }
      await this.settleFinishedRun(run);
    })().catch(error => {
      if (!run.cleanupPending) this.poisoned = true;
      throw error;
    });
    return run.finishing;
  }
  /** Stops what remains of a run's processes and waits for its leader to
   * exit: its stop signal, PROCESS_STOP_GRACE_MS, then SIGKILL. Throws when
   * that cannot be confirmed: a signal was refused, processes remained after
   * SIGKILL, or the leader's exit was not seen. Ending a run and stopping one
   * whose cleanup was uncertain again both use it. */
  private async terminate(run: ActiveRun): Promise<void> {
    const pid = run.process.pid;
    if (run.job && pid) {
      // Windows: every process of the run's job (`windows-jobs.ts`), Ctrl+Break
      // to its process group first; what a command that exited by itself
      // left running is stopped with it. A terminal is hung up instead, as
      // closing its window does, and whatever outlasts its pseudo console
      // ends with its job after the grace period.
      const ended = await terminateRunJob(run.job, {
        hostPid: pid,
        graceMs: PROCESS_STOP_GRACE_MS,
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
          await terminateProcessTree(run.process, { signal: "SIGHUP", graceMs: PROCESS_STOP_GRACE_MS, forceKillWaitMs: 2000 });
      } else {
        // Everything a command started ends with it: its whole
        // session, whichever process groups its descendants made.
        const ended = await terminateProcessSession(run.process, {
          signal: "SIGTERM",
          graceMs: PROCESS_STOP_GRACE_MS,
          forceKillWaitMs: 2000,
          leaderExited: () => run.exited,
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
    // A paused command's pipes are read again: whatever it printed drains.
    this.resumeOutput(run, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      run.outputClosed.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 2000); }),
    ]);
    clearTimeout(timer);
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
    this.flushOutput(run);
    this.dropPendingOutput(run);
    await this.syncRunOutput(run);
    rmSync(run.secrets, { recursive: true, force: true });
    this.closeWindowsHandles(run);
    run.receipt.state = run.cancelled ? "cancelled" : "completed";
    run.receipt.stdinClosed = true;
    this.store.put(run.receipt);
    this.active.delete(run.receipt.operationId);
    this.notify(run.receipt.operationId);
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
    clearInterval(this.leaseTimer);
    clearInterval(this.syncTimer);
    for (const [sink] of this.subscribers) {
      this.unsubscribe(sink);
      sink.end();
    }
    await this.serial;
    await Promise.allSettled([...this.active.values()].map((run) => this.finish(run, true, "executor_shutdown")));
    // What a run without a final receipt (an unresolved one) delivered is
    // written, and the last written output made durable.
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.flushOutput();
    // A pass in flight, then whatever it did not cover.
    await this.syncOutput().catch(() => {});
    await this.syncOutput().catch(() => {});
    this.storeClosed = true;
    this.store.close();
  }
}
