import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { CLIENT_CREDENTIAL_EXIT_CODE } from "@ricsam/r5d-api/client-connection";
import { LIFE_VEST_REVIVALS_KEPT, type LifeVestRevival } from "@ricsam/r5d-api/client-identity";
import { CLIENT_BUN_OPTIONS, launchVariableValues } from "@ricsam/r5d-api/client-launch";
import { CLIENT_RESTART_EXIT_CODE, currentLockProcess, lockProcessRunning, onStopSignals, restartArguments, type LockProcess } from "@ricsam/r5d-api/client-update";
import { createPrivateJson } from "@ricsam/r5d-api/private-access";
import { WORKER_MINIMUM_BUN_TEXT } from "@ricsam/r5d-api/worker-state";
import { workerProcessEnvironment } from "../runtime/host-environment";
import { privateDirectory } from "../runtime/storage";
import { isDiskFailure, lacksRoom, storeProblem, storeProblemReason } from "../runtime/store-problem";
import { WORKER_COMMAND } from "../log-prefix";
import { BUN_TOO_OLD_EXIT_CODE, HEARTBEAT_INTERVAL_MS, LIFE_VEST_VARIABLE, LOCK_FILE, LifeVestState, PROBE_FILE, RUNS_KEPT_EXIT_CODE, START_DECLINED_EXIT_CODE, STATE_FILE, STOP_FILE, lifeVestDirectory, readHeartbeat, readPrivateFile, writePrivateFile, type LifeVestStop, type WorkerHeartbeat } from "./link";
import { listUserProcesses, processCommandLine, type UserProcess } from "./processes";
import type { SelfResume } from "./self-resume";
import { stopSignalOrigin } from "./stop-origin";
import { isKeeperCommand } from "../personal/keeper-generations";
import { endLeftRuns } from "../personal/left-keepers";

/**
 * The life vest: every `r5d-worker start` is one. It runs `start` again
 * with the same options as its child, the worker (`LIFE_VEST_VARIABLE` set),
 * and revives it:
 *
 * - **Stopped.** Every check (LIFE_VEST_CHECK_MS) it lists the processes of
 *   its OS user. When a process of its own process group (its launcher, the
 *   life vest, the worker and the worker's helpers) or of the keeper's (the
 *   keeper and its terminal helper) is stopped, it sends SIGCONT to the
 *   stopped processes of those groups, and to every other process of the user
 *   that is stopped now but
 *   was not at its previous check: a stop that reached the worker reached
 *   them too (`kill -STOP -1` stops everything of the user). Processes that
 *   were already stopped before, such as a suspended job or one an agent
 *   stopped on purpose, stay stopped, and so do processes stopped while the
 *   worker is not.
 * - **Exited.** A worker that exits by itself (a crash, a kill, a stop the
 *   life vest did not ask for, a failed start) is started again after
 *   RESTART_DELAY_MS, doubling for each quick failure up to
 *   RESTART_DELAY_MAX_MS, or as soon as a disk that was full has room. A
 *   worker that stopped for good (78: a refused
 *   sign-in, or its removal from the account) stops
 *   the life vest too, and so does a start its person declined (79),
 *   a start on a Bun older than the worker's minimum (80, which the life
 *   vest ends with 78: started again on that Bun the worker would only fail
 *   again, and a terminal would scroll on instead of ending with the
 *   reason), and a worker whose release is gone, which could only fail to
 *   start; an update (75) ends this process, and the launcher starts the
 *   release the worker selected, life vest included. On Windows a worker
 *   that stopped in order (0, after its heartbeat said `stopping`) stops the
 *   life vest too: only its console stops it so there (Ctrl+C, its window
 *   closing, a sign-out), and a console that closes tells the worker before
 *   the life vest.
 * - **Hung.** The worker writes a heartbeat (`link.ts`). When its timer has
 *   not run for BEAT_STALL_MS (a blocked event loop), or its poll loop has not
 *   turned for LOOP_STALL_MS while it runs, the life vest stops it (SIGTERM,
 *   then SIGKILL after HUNG_STOP_GRACE_MS; on Windows TerminateProcess, its
 *   only way to end another process, which leaves the runs with the keeper as
 *   a crash does) and starts it again. Not while the disk takes no heartbeat
 *   (it is full, say): a late one says nothing then. A worker with
 *   a workspace that had to be killed leaves its workspace lock, which its
 *   next start archives, since the killed process provably no longer runs.
 *
 * It stops, and stops the worker, on SIGINT, SIGTERM or SIGHUP, as `start`
 * always did. The worker ends the commands and terminals it runs then. What
 * is left of them once its process ended, or when none ran (it waits to be
 * started again), the life vest ends the same way (`endLeftRuns`): a stop
 * leaves nothing running, whatever the worker was doing. It never signals a
 * process outside its user, nor resumes one
 * stopped by a debugger. The life vest itself is resumed by its kernel timer
 * (`self-resume.ts`, Linux), and the processes of its group by it.
 */
export const LIFE_VEST_CHECK_MS = 2_000;
/** A worker whose heartbeat timer has not run for this long hangs: its event loop is blocked. */
const BEAT_STALL_MS = 2 * 60_000;
/** A heartbeat later than this may not have been written: the life vest then
 * tries to write one itself (`takesHeartbeat`). */
const BEAT_LATE_MS = 3 * HEARTBEAT_INTERVAL_MS;
/** A running worker whose poll loop has not turned for this long hangs. A
 * turn takes at most about half a minute (a 10 s poll, a 10 s keeper call). */
const LOOP_STALL_MS = 10 * 60_000;
/** A hung worker gets this long to stop after SIGTERM before it is killed. */
const HUNG_STOP_GRACE_MS = 2 * 60_000;
const RESTART_DELAY_MS = 2_000;
const RESTART_DELAY_MAX_MS = 5 * 60_000;
/** A worker that ran this long starts again after the shortest delay. */
const STABLE_RUN_MS = 2 * 60_000;
/** How long a life vest that fails waits for its worker to stop. */
const FAILURE_STOP_WAIT_MS = 150_000;
/** On Windows a console that closes ends each process attached to it about 5 s
 * after telling it. The life vest leaves once the keepers know of the stop,
 * which have no console and go on alone, and after this long where one gives no
 * answer. */
const CONSOLE_CLOSE_WAIT_MS = 4_000;

export class LifeVestBusy extends Error {}

export type LifeVestOptions = {
  /** `start`'s options as given, without the subcommand: the worker's. */
  args: readonly string[];
  /** The worker's state directory (`personalWorkerStateDirectory`). */
  stateDirectory: string;
  version: string;
  /** The worker entry it starts: its own release's main. */
  entrypoint: string;
  /** Whether the updating launcher started this process: an update then ends
   * it with 75, and the launcher starts the release the worker selected. */
  launched: boolean;
  selfResume: SelfResume;
  role: "worker" | "remote";
  log?: (line: string) => void;
};

type Ended = { code: number | null; signal: NodeJS.Signals | null };
type Run = {
  child: ChildProcess;
  pid: number;
  startedAt: number;
  exit: Promise<Ended>;
  exited: boolean;
  /** Why it was stopped as hung; null while it is not. */
  hung: "beat" | "loop" | null;
  termAt: number | null;
  killed: boolean;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
const seconds = (ms: number) => (ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);
const exitStatus = ({ code, signal }: Ended) => code ?? 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0);
const describeExit = ({ code, signal }: Ended) => (signal ? `was ended by ${signal}` : `exited with code ${code}`);

/** The lock that keeps a second life vest from running the same worker. A
 * lock whose process no longer runs is replaced (`lockProcessRunning`). */
function takeLock(directory: string): () => void {
  const file = path.join(directory, LOCK_FILE);
  let owner: Partial<LockProcess> | undefined;
  try {
    owner = readPrivateFile(file) as Partial<LockProcess> | undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    owner = {};
  }
  if (owner !== undefined) {
    if (owner && Number.isSafeInteger(owner.pid) && owner.pid! > 0 && lockProcessRunning(owner as LockProcess))
      throw new LifeVestBusy(`Another ${WORKER_COMMAND} (PID ${owner.pid}) already runs this worker (${directory}). Stop it first, or start with a separate --root.`);
    fs.rmSync(file, { force: true });
  }
  const ours = currentLockProcess();
  createPrivateJson(file, ours);
  return () => {
    try {
      const current = readPrivateFile(file) as Partial<LockProcess> | undefined;
      if (current?.pid === ours.pid && current.startTime === ours.startTime) fs.rmSync(file, { force: true });
    } catch {
      // Unreadable: the next start decides whether it is stale.
    }
  };
}

/** `takeLock`, once the disk takes it: a start on a full disk (an update's,
 * which would end the worker for good here, or a service's) waits for room,
 * or until it is stopped (`pause` answers whether it was): then it has none. */
async function takeLockWithRoom(directory: string, role: string, log: (line: string) => void, pause: (ms: number) => Promise<boolean>): Promise<() => void> {
  for (let waiting = false; ; waiting = true) {
    try {
      return takeLock(directory);
    } catch (error) {
      if (!isDiskFailure(error)) throw error;
      if (!waiting) log(`the ${role} starts once it can: ${storeProblemReason(storeProblem(directory))}`);
      if (await pause(LIFE_VEST_CHECK_MS)) return () => {};
    }
  }
}

/** Whether `entry` was running at the previous check: it was not listed then
 * (or another process had its PID), or it was neither stopped nor traced. */
function wasRunning(previous: ReadonlyMap<number, UserProcess>, entry: UserProcess): boolean {
  const earlier = previous.get(entry.pid);
  return !earlier || earlier.startTime !== entry.startTime || (earlier.state !== "stopped" && earlier.state !== "traced");
}

export async function runLifeVest(options: LifeVestOptions): Promise<"restart" | number> {
  const log = options.log ?? ((line: string) => process.stderr.write(`[otti-life-vest] ${line}\n`));
  const role = options.role;
  const directory = lifeVestDirectory(options.stateDirectory);
  privateDirectory(directory);

  let stopping = false;
  let run: Run | null = null;
  let wake: (() => void) | null = null;
  // On Windows a hangup is the console closing, which ends this process soon.
  let consoleClosedAt: number | null = null, consoleCloses!: () => void;
  const consoleClosed = new Promise<void>((resolve) => {
    consoleCloses = resolve;
  });
  // A stop the life vest sends the worker is written down first: the
  // worker then logs that its life vest sent it, and the life vest says why.
  // One left by an earlier life vest names another PID; it is removed anyway.
  const stopFile = path.join(directory, STOP_FILE);
  const clearStop = () => {
    try {
      fs.rmSync(stopFile, { force: true });
    } catch {
      // Left in place: it names this life vest's PID only for 30 s.
    }
  };
  const markStop = (signal: NodeJS.Signals, reason: LifeVestStop["reason"]) => {
    try {
      writePrivateFile(stopFile, JSON.stringify({ pid: process.pid, signal, at: Date.now(), reason } satisfies LifeVestStop));
    } catch {
      // The worker then logs the signal without naming its sender.
    }
  };
  let stopLogged = false;
  const stopSignals = onStopSignals((signal) => {
    stopping = true;
    if (process.platform === "win32" && signal === "SIGHUP") {
      consoleClosedAt ??= Date.now();
      consoleCloses();
    }
    const current = run && !run.exited ? run : null;
    // On Windows the console gives Ctrl+C and its window's closing to the
    // worker as well, and a signal sent to it would end it at once
    // (TerminateProcess), before it stopped cleanly: the life vest only waits.
    if (current && process.platform !== "win32") {
      markStop(signal, "stop");
      current.child.kill(signal);
    }
    wake?.();
    // Who asked, once: a signal names no sender, so the line says
    // what systemd, the terminal or the environment tell. The stop does not
    // wait for it.
    if (stopLogged) return;
    stopLogged = true;
    void stopSignalOrigin(signal).then((origin) =>
      log(`${signal} received: ${origin}; ${current ? `stopping the ${role} (PID ${current.pid})` : `stopping, with the ${role} not running`}`),
    );
  });
  /** Waits `ms`, or until a stop, or until `over` is true (asked at every
   * check). Answers whether it is stopping. */
  const pause = (ms: number, over?: () => boolean) =>
    new Promise<boolean>((resolve) => {
      if (stopping) return resolve(true);
      const done = () => {
        clearTimeout(timeout);
        clearInterval(asking);
        wake = null;
        resolve(stopping);
      };
      const timeout = setTimeout(done, ms);
      const asking = over && setInterval(() => over() && done(), LIFE_VEST_CHECK_MS);
      wake = done;
    });
  const releaseLock = await takeLockWithRoom(directory, role, log, pause).catch((error: unknown) => {
    stopSignals();
    throw error;
  });
  const stateFile = path.join(directory, STATE_FILE);

  // What the worker reports (LifeVestIdentity): revivals outlive the restarts
  // of the life vest itself, such as an update's.
  let earlier: LifeVestState | null = null;
  try {
    const parsed = LifeVestState.safeParse(readPrivateFile(stateFile));
    if (parsed.success) earlier = parsed.data;
  } catch {
    // Unreadable: start a new record.
  }
  const state: LifeVestState = { version: options.version, pid: process.pid, startedAt: new Date().toISOString(), selfResume: options.selfResume.armed, revivals: earlier?.revivals ?? [] };
  const save = () => {
    try {
      writePrivateFile(stateFile, JSON.stringify(state));
    } catch (error) {
      log(`could not record its state in ${stateFile} (${message(error)})`);
    }
  };
  const record = (revival: Omit<LifeVestRevival, "at" | "count">) => {
    const at = new Date().toISOString(), last = state.revivals.at(-1);
    if (last && last.reason === revival.reason && last.exitCode === revival.exitCode && last.signal === revival.signal && last.killed === revival.killed) {
      Object.assign(last, { at, count: last.count + 1, processes: revival.processes });
    } else state.revivals = [...state.revivals, { ...revival, at, count: 1 }].slice(-LIFE_VEST_REVIVALS_KEPT);
    save();
  };
  if (!stopping) save();

  const reported = new Set<string>();
  const once = (key: string, line: string) => {
    if (reported.has(key)) return;
    reported.add(key);
    log(line);
  };
  const send = (target: number, signal: NodeJS.Signals) => {
    // Never -1 (every process of the user), 0 or 1 (its own group, init).
    if (!Number.isSafeInteger(target) || Math.abs(target) <= 1) return;
    try {
      process.kill(target, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") once(`kill:${code}`, `could not send ${signal} to ${target < 0 ? `process group ${-target}` : `PID ${target}`} (${code ?? message(error)})`);
    }
  };

  // A keeper is a process whose command line runs keeper-main with the
  // configuration of one of this worker's keeper generations
  // (keeper-generations.ts); cached per process.
  const keepers = new Map<string, boolean>();
  const isKeeper = async (entry: UserProcess) => {
    const key = `${entry.pid}:${entry.startTime}`;
    let known = keepers.get(key);
    if (known === undefined) {
      const command = await processCommandLine(entry.pid);
      known = !!command && isKeeperCommand(command, options.stateDirectory);
      if (keepers.size > 4096) keepers.clear();
      keepers.set(key, known);
    }
    return known;
  };

  // The heartbeat as last seen, with when (the life vest's monotonic clock)
  // each counter last moved.
  let watch: { pid: number; beat: number; loop: number | null; beatAt: number; loopAt: number } | null = null;
  const rebase = (now: number) => {
    if (watch) watch.beatAt = watch.loopAt = now;
  };
  // Whether the disk takes a heartbeat now. While it does not (it is full,
  // say), the last one stays, as when the worker's event loop is blocked: the
  // worker may run all the same, and stopping it would end what it runs.
  let untaken = false;
  const takesHeartbeat = (heartbeat: WorkerHeartbeat) => {
    const probe = path.join(directory, PROBE_FILE);
    try {
      // Twice, since a heartbeat replaces the last one: a full APFS volume
      // still takes a small new file, and refuses to replace one.
      for (let write = 0; write < 2; write++) writePrivateFile(probe, JSON.stringify(heartbeat));
      fs.rmSync(probe, { force: true });
      return true;
    } catch (error) {
      if (!untaken) log(`the ${role}'s heartbeat can't be written (${message(error)}): a hang of the ${role} goes unnoticed until it can`);
      untaken = true;
      return false;
    }
  };
  const watchHeartbeat = (now: number, current: Run, heartbeat: WorkerHeartbeat, entry: UserProcess | undefined) => {
    if (!watch || watch.pid !== heartbeat.pid) watch = { pid: heartbeat.pid, beat: heartbeat.beat, loop: heartbeat.loop, beatAt: now, loopAt: now };
    if (heartbeat.beat !== watch.beat) {
      Object.assign(watch, { beat: heartbeat.beat, beatAt: now });
      if (untaken) log(`the ${role}'s heartbeat is written again`);
      untaken = false;
    }
    if (heartbeat.loop !== watch.loop) Object.assign(watch, { loop: heartbeat.loop, loopAt: now });
    // Stopped (resumed above) or exiting: its heartbeat says nothing.
    if (entry?.state !== "running") {
      rebase(now);
      return;
    }
    if (current.termAt !== null) {
      if (!current.killed && now - current.termAt >= HUNG_STOP_GRACE_MS) {
        log(
          process.platform === "win32"
            ? `the ${role} (PID ${current.pid}) did not end within ${seconds(HUNG_STOP_GRACE_MS)} of TerminateProcess; ending it again`
            : `the ${role} (PID ${current.pid}) did not stop within ${seconds(HUNG_STOP_GRACE_MS)} of SIGTERM; killing it (SIGKILL)`,
        );
        current.killed = true;
        send(current.pid, "SIGKILL");
      }
      return;
    }
    if (now - watch.beatAt >= BEAT_LATE_MS && !takesHeartbeat(heartbeat)) return rebase(now);
    const beatStalled = now - watch.beatAt >= BEAT_STALL_MS;
    const loopStalled = heartbeat.phase === "running" && heartbeat.loop !== null && now - watch.loopAt >= LOOP_STALL_MS;
    if (!beatStalled && !loopStalled) return;
    current.hung = beatStalled ? "beat" : "loop";
    current.termAt = now;
    // On Windows a signal to another process is TerminateProcess: the worker
    // ends at once, and its runs stay with the keeper for its next start.
    const ending = process.platform === "win32" ? "ending it (TerminateProcess; its runs stay with the keeper) to start it again" : "stopping it (SIGTERM) to start it again";
    log(
      beatStalled
        ? `the ${role} (PID ${current.pid}) hangs: its heartbeat has not run for ${seconds(now - watch.beatAt)}, so its event loop is blocked; ${ending}`
        : `the ${role} (PID ${current.pid}) hangs: its poll loop has not turned for ${seconds(now - watch.loopAt)}; ${ending}`,
    );
    markStop("SIGTERM", "hung");
    send(current.pid, "SIGTERM");
  };

  let previous: Map<number, UserProcess> | null = null;
  let lastCheckAt = performance.now(), checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const now = performance.now();
      // A late check means the life vest itself was stopped (or starved): its
      // own clock then says nothing about the worker's heartbeat meanwhile.
      const late = now - lastCheckAt > LIFE_VEST_CHECK_MS * 3;
      if (late) rebase(now);
      lastCheckAt = now;
      const processes = await listUserProcesses();
      const own = processes.get(process.pid);
      const current = run && !run.exited ? run : null;
      const heartbeat = current ? readHeartbeat(directory) : null;
      const beat = heartbeat && current && heartbeat.pid === current.pid ? heartbeat : null;
      // The keepers' process groups: the one the heartbeat names, and every
      // stopped keeper of this worker's generations (an earlier generation's
      // keeper still runs the processes it had).
      const keeperGroups = new Set<number>();
      const named = beat?.keeperPid ? processes.get(beat.keeperPid) : undefined;
      if (named && (await isKeeper(named))) keeperGroups.add(named.pgid);
      const stopped = [...processes.values()].filter((entry) => entry.state === "stopped");
      for (const entry of stopped) if (!keeperGroups.has(entry.pgid) && (await isKeeper(entry))) keeperGroups.add(entry.pgid);
      const inOwnGroup = (entry: UserProcess) => own !== undefined && entry.pgid === own.pgid;
      const inKeeperGroup = (entry: UserProcess) => keeperGroups.has(entry.pgid);
      const frozen = stopped.filter((entry) => inOwnGroup(entry) || inKeeperGroup(entry));
      if (frozen.length) {
        // Each by its PID, not by its group: where the launcher is a
        // container's PID 1 (no tini), its group is 1, which kill(-1) would
        // read as every process of the user.
        for (const entry of frozen) send(entry.pid, "SIGCONT");
        const others = previous ? stopped.filter((entry) => !inOwnGroup(entry) && !inKeeperGroup(entry) && wasRunning(previous!, entry)) : [];
        for (const entry of others) send(entry.pid, "SIGCONT");
        const workers = frozen.filter(inOwnGroup).length, keepersFrozen = frozen.length - workers;
        const parts = [workers ? `${workers} of its own processes` : "", keepersFrozen ? `${keepersFrozen} of its keeper's` : ""].filter(Boolean);
        log(
          `resumed the ${role}: a signal had stopped ${parts.join(" and ")}${late ? ", and the life vest itself" : ""}${others.length ? `; also resumed ${others.length} other process${others.length === 1 ? "" : "es"} of this user that the same stop froze (PIDs ${others.slice(0, 20).map((entry) => entry.pid).join(", ")}${others.length > 20 ? ", …" : ""})` : ""}`,
        );
        record({ reason: "stopped", processes: frozen.length + others.length, exitCode: null, signal: null, killed: null });
        rebase(now);
        for (const entry of [...frozen, ...others]) processes.set(entry.pid, { ...entry, state: "running" });
      }
      previous = processes;
      if (current && beat) watchHeartbeat(now, current, beat, processes.get(current.pid));
    } catch (error) {
      once(`check:${message(error)}`, `could not check the ${role}'s processes (${message(error)}); trying again`);
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(() => void check(), LIFE_VEST_CHECK_MS);

  /** The exit code of a life vest whose console closed as it stopped. */
  let leaving: number | null = null;
  /** The end of a stop, once no process of the worker runs, and its exit code:
   * `code`, or a failure's when something the worker ran could not be ended.
   * A worker that stopped in order left nothing running (`endLeftRuns`). */
  const stopped = async (code: number): Promise<number> => {
    const ended = endLeftRuns(options.stateDirectory, role, log, consoleClosed).then((all) => (all ? code : code || 1));
    // A keeper gives no answer, and Windows would end this process first.
    const late = consoleClosed.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(500, consoleClosedAt! + CONSOLE_CLOSE_WAIT_MS - Date.now())).unref?.());
      return code;
    });
    const result = await Promise.race([ended, late]);
    if (consoleClosedAt !== null) leaving = result;
    return result;
  };
  /** Whether a worker of this life vest finished its start: what the person
   * asked of their start is done then. One that failed before, such as while
   * the server couldn't be reached, may not have done it, a reset of the
   * checkouts for one, and starting it again must not merge them instead. */
  let begun = false;
  const start = (): Run => {
    const args = ["start", ...(begun ? restartArguments(options.args) : options.args)];
    const child = spawn(process.execPath, [...CLIENT_BUN_OPTIONS, options.entrypoint, ...args], { stdio: "inherit", env: { ...workerProcessEnvironment(), ...launchVariableValues(LIFE_VEST_VARIABLE, directory) } });
    const started: Run = { child, pid: child.pid ?? 0, startedAt: performance.now(), exit: Promise.resolve({ code: 1, signal: null }), exited: false, hung: null, termAt: null, killed: false };
    started.exit = new Promise<Ended>((resolve) => {
      child.once("exit", (code, signal) => {
        started.exited = true;
        resolve({ code, signal });
      });
      child.once("error", (error) => {
        started.exited = true;
        log(`could not start the ${role} (${message(error)})`);
        resolve({ code: 1, signal: null });
      });
    });
    return started;
  };

  try {
    let failures = 0;
    for (let first = true; ; first = false) {
      if (stopping) return await stopped(0);
      // A stop written for the worker before (a hung one's) is not this one's.
      clearStop();
      const current = (run = start());
      if (first)
        log(
          `life vest on for the ${role} (PID ${current.pid}): it ` +
            (process.platform === "win32"
              ? `starts the ${role} again after an exit or a hang`
              : `resumes the ${role} after a stop and starts it again after an exit or a hang; ` +
                (options.selfResume.armed
                  ? `it resumes itself within ${seconds(options.selfResume.intervalMs)} of a stop, even one of every process of this user (kill -STOP -1)`
                  : `it can't resume itself here (${options.selfResume.reason}), so a stop of every process of this user at once keeps it stopped too`)),
        );
      else log(`started the ${role} again (PID ${current.pid})`);
      const exit = await current.exit;
      run = null;
      watch = null;
      const heartbeat = readHeartbeat(directory);
      if (heartbeat?.pid === current.pid && heartbeat.phase !== "starting") begun = true;
      // A worker that another process had replaced stopped in order too, and
      // left what it ran to its keeper on purpose.
      const keepsRuns = exit.code === RUNS_KEPT_EXIT_CODE, ended = keepsRuns ? { ...exit, code: 0 } : exit;
      // An update that it was leaving for is the next start's.
      if (stopping) return keepsRuns ? 0 : await stopped(ended.code === CLIENT_RESTART_EXIT_CODE ? 0 : exitStatus(ended));
      if (ended.code === CLIENT_RESTART_EXIT_CODE) {
        // The worker selected an update: the launcher starts that release's life vest.
        if (options.launched) return "restart";
        failures = 0;
        continue;
      }
      if (ended.code === CLIENT_CREDENTIAL_EXIT_CODE) {
        log(`the ${role} stopped for good (the server refused its sign-in, a setting of its start needs changing, or it was shut down or removed from your account: its own last lines say which); the life vest stops too, until it is started again`);
        return CLIENT_CREDENTIAL_EXIT_CODE;
      }
      if (ended.code === START_DECLINED_EXIT_CODE) {
        log(`the ${role} did not start, as the person starting it chose; the life vest stops too`);
        return START_DECLINED_EXIT_CODE;
      }
      // Its Bun is too old (personal/bun-version.ts): its last lines say which
      // Bun it found and what to do. Exit 78, like a refused sign-in, keeps a
      // service manager from starting it again until someone has.
      if (ended.code === BUN_TOO_OLD_EXIT_CODE) {
        log(`the ${role} did not start: ${WORKER_COMMAND} needs Bun ${WORKER_MINIMUM_BUN_TEXT} or newer (above); the life vest stops too, until it is started again on a newer Bun`);
        return CLIENT_CREDENTIAL_EXIT_CODE;
      }
      // On Windows only the console stops a worker in order (Ctrl+C, its
      // window closing, a sign-out: a signal there is TerminateProcess), and
      // a console that closes tells the worker first and this life vest only
      // after it: a worker that stopped in order is not started again.
      if (process.platform === "win32" && ended.code === 0) {
        if (heartbeat?.pid === current.pid && heartbeat.phase === "stopping") {
          log(`the ${role} (PID ${current.pid}) stopped in order (its console closed, or Ctrl+C); the life vest stops too`);
          return keepsRuns ? 0 : await stopped(0);
        }
      }
      // Its release is gone: deleted with its data directory by a removal
      // that was stopped before it finished, or
      // uninstalled. Started again it could only fail to load; a start from
      // an installed release (a service's next start) finishes the removal.
      if (!fs.existsSync(options.entrypoint)) {
        log(`the ${role} (PID ${current.pid}) ${describeExit(ended)}, and its release is gone (${options.entrypoint}), so it can't be started again; the life vest stops too`);
        return 1;
      }
      if (performance.now() - current.startedAt >= STABLE_RUN_MS) failures = 0;
      const delay = Math.min(RESTART_DELAY_MAX_MS, RESTART_DELAY_MS * 2 ** failures);
      failures += 1;
      record(current.hung ? { reason: "hung", processes: null, exitCode: ended.code, signal: ended.signal, killed: current.killed } : { reason: "exited", processes: null, exitCode: ended.code, signal: ended.signal, killed: null });
      // On a full disk it can't start: it does as soon as there is room.
      const problem = storeProblem(directory), full = lacksRoom(problem);
      log(`the ${role} (PID ${current.pid}) ${current.hung ? `${describeExit(ended)} after it hung` : describeExit(ended)}; starting it again in ${seconds(delay)}${full ? `, or once there is room: ${storeProblemReason(problem)}` : ""}`);
      await pause(delay, full ? () => !lacksRoom(storeProblem(directory)) : undefined);
    }
  } finally {
    clearInterval(timer);
    stopSignals();
    // Only after a failure of the life vest itself: never leave the worker without it.
    const left = run as Run | null;
    if (left && !left.exited) {
      left.child.kill("SIGTERM");
      await Promise.race([left.exit, new Promise((resolve) => setTimeout(resolve, FAILURE_STOP_WAIT_MS))]);
    }
    releaseLock();
    // What still waits for the keepers would hold this process until Windows
    // ends it, and its launcher with it.
    if (leaving !== null) process.exit(leaving);
  }
}
