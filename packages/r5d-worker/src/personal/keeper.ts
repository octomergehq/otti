import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { KeeperIdentity } from "@ricsam/r5d-api/client-identity";
import { HostExecutorClient } from "../runtime/client";
import { workerProcessEnvironment } from "../runtime/host-environment";
import { EXECUTOR_CAPACITY_CAPABILITY, EXECUTOR_STORE_RECOVERY_CAPABILITY, ExecutorError, KEEPER_EXIT_STORE_BUSY, KeeperConfig, type ExecutorConfig, type ExecutorStatus, type KeeperFacts } from "../runtime/protocol";
import { privateDirectory } from "../runtime/storage";
import { WORKER_LOG } from "../log-prefix";
import { occupied } from "./state-paths";

/** The keeper entry ships in the same form as this module: `.ts` from source,
 * `.mjs` in the package, which transpiles every module one to one. */
export const PERSONAL_KEEPER_ENTRYPOINT = fileURLToPath(
  new URL(`../runtime/keeper-main${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);
/** Half the keeper's stop-signal contact window, so an attached worker always counts as recent. */
export const KEEPER_HEARTBEAT_MS = 5_000;
const READY_TIMEOUT_MS = 20_000;
export const KEEPER_STOP_TIMEOUT_MS = 30_000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Exit of every keeper this process started, by pid. The child's exit event
 * is the reliable end of it: an unreaped child still answers `kill(pid, 0)`. */
const children = new Map<number, Promise<void>>();
/** Whether `pid` has exited and only waits to be reaped (Linux; elsewhere
 * false). A keeper an update handed over is not this process's child: once
 * it exits, whoever adopted it reaps it, which a container whose PID 1 is the
 * worker's own launcher never does, so it stays a zombie and still
 * answers `kill(pid, 0)`. It released its locks and socket when it exited. A
 * main thread that exited while other threads still run shows as a zombie
 * too, so the process must have no other task left. */
async function zombie(pid: number): Promise<boolean> {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  // `pid (command) state …`: the command may itself hold ")".
  if (stat === null || !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return false;
  return (await fs.readdir(`/proc/${pid}/task`).catch(() => [])).length === 1;
}

/** Nothing listens on the executor socket: it is missing or refuses connections. */
export function keeperAbsent(error: unknown): boolean {
  if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return true; // No socket file at all.
  if (!(error instanceof ExecutorError) || error.code !== "transport_outcome_unknown") return false;
  const cause = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  return cause === "ENOENT" || cause === "ECONNREFUSED";
}
const describe = (error: unknown) =>
  error instanceof ExecutorError ? error.code : ((error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.message : String(error)));
export const keeperStatus = async (client: HostExecutorClient) => (await client.status()) as ExecutorStatus;
/** Probes use a short timeout: a keeper that is stopping or wedged must not stall them. */
export const keeperProbe = (controller: HostExecutorClient) => new HostExecutorClient({ ...controller.config, timeoutMs: Math.min(controller.config.timeoutMs, 2000) });
export const liveRuns = (status: ExecutorStatus) => Object.values(status.active ?? {}).reduce((sum, count) => sum + count, 0);
/** A keeper that ended while it started, for the reason its log gives: it
 * could not open its store, for one. Nothing runs under it. */
export class KeeperStartError extends Error {}
const keeperLabel = (pid: number | null | undefined) => (pid ? `personal keeper ${pid}` : "personal keeper");
/** Whether the pid ended before the deadline. */
async function exited(pid: number, deadline: number): Promise<boolean> {
  const own = children.get(pid);
  if (own) {
    // Clear the bound once the keeper exits: a pending timer would keep this
    // process alive until the deadline, so a stopping worker would linger
    // for the whole bound after its keeper is gone.
    let bound: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        own.then(() => true),
        new Promise<boolean>((resolve) => {
          bound = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(bound);
    }
  }
  for (;;) {
    try {
      process.kill(pid, 0);
      if (await zombie(pid)) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    if (Date.now() >= deadline) return false;
    await delay(50);
  }
}
/** Whether a keeper holds the store in `stateDir`, by the exclusive lock that
 * keeps a second keeper out (`authority.lock.sqlite`): a reader is refused as
 * busy meanwhile. A keeper takes it before it listens, and while it stops it
 * holds it until everything it ran has ended, although it no longer listens.
 * Null when nothing can tell. */
export function keeperHoldsStore(stateDir: string): boolean | null {
  const file = path.join(stateDir, "authority.lock.sqlite");
  if (!occupied(file)) return false;
  let db: Database;
  try {
    db = new Database(file, { readonly: true });
  } catch {
    return null;
  }
  try {
    db.exec("PRAGMA busy_timeout = 0;");
    db.query("SELECT count(*) FROM sqlite_master").get();
    return false;
  } catch (error) {
    return /locked|busy/i.test(String(error)) ? true : null;
  } finally {
    db.close();
  }
}
/** Asks the keeper on the controller's socket to stop, which ends what it
 * runs. One that is gone, or stopping already, is asked in vain. */
export async function askKeeperToStop(controller: HostExecutorClient, pid: number | null): Promise<void> {
  try {
    await controller.shutdown();
  } catch (error) {
    // Absent: already gone. Unavailable or unknown delivery: it may be
    // stopping, which only a wait can tell. Anything else is a refusal.
    if (!keeperAbsent(error) && !(error instanceof ExecutorError && ["executor_unavailable", "transport_outcome_unknown"].includes(error.code)))
      throw new Error(`The ${keeperLabel(pid)} refused to stop (${describe(error)})`);
  }
}
/** Stops the keeper on the controller's socket: asks it to, then waits until
 * the socket no longer answers and the process exited: a successor cannot open
 * the executor store before the store's exclusive lock is released. Every
 * keeper is stopped this way, by the worker and by its life vest once no
 * worker process is left to do it (left-keepers.ts). */
export async function stopKeeper(controller: HostExecutorClient, pid: number | null, timeoutMs = KEEPER_STOP_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs, probe = keeperProbe(controller);
  await askKeeperToStop(controller, pid);
  for (;;) {
    try {
      await keeperStatus(probe);
    } catch (error) {
      if (keeperAbsent(error)) break;
    }
    if (Date.now() >= deadline) throw new Error(`The ${keeperLabel(pid)} still answers ${Math.round(timeoutMs / 1000)} s after its shutdown`);
    await delay(50);
  }
  if (pid && !(await exited(pid, deadline))) throw new Error(`The ${keeperLabel(pid)} did not exit within ${Math.round(timeoutMs / 1000)} s of its shutdown`);
}
/** Waits for the stops of a worker's keepers, one of each generation, made at
 * once: none waits for another's command that takes its time to end. The first
 * failure is thrown once all of them ended. */
export async function allStopped(stops: Array<Promise<void>>): Promise<void> {
  const failure = (await Promise.allSettled(stops)).find((stop) => stop.status === "rejected");
  if (failure) throw failure.reason;
}
/** A keeper's answer to `status`: its process facts and its executor hello. */
type KeeperStatus = ExecutorStatus & { keeper: KeeperFacts };
/** The keeper's lanes as its last status reported them: slots and live runs
 * per lane, and (a current keeper) the slots in use and the unresolved
 * runs that hold some of them. */
export type KeeperLanes = Pick<ExecutorStatus, "capacity" | "active" | "held" | "unresolved">;

export type PersonalKeeperOptions = {
  /** The executor the keeper runs; its `stateDir` holds `keeper.json` and `executor.sock`. */
  executor: ExecutorConfig;
  /** Worker package version, recorded by a keeper this worker starts. */
  version: string;
  /** Authenticated controller for the keeper's socket. */
  controller: HostExecutorClient;
  orphanMs?: number;
  contactWindowMs?: number;
  stopDeferralMs?: number;
  heartbeatMs?: number;
  readyTimeoutMs?: number;
  log?: (line: string) => void;
};
export type PersonalKeeper = Awaited<ReturnType<typeof openPersonalKeeper>>;

/** Starts or adopts the keeper process that owns this worker's executor.
 *
 * A keeper that answers for the same installation and worker is adopted when
 * it runs this release, or when it still has live runs whatever its release:
 * its processes are never interrupted for an update. An idle keeper of another
 * release, or an idle degraded one that does not get over it by itself, is
 * asked to shut down and is replaced; one that still has ended runs to save is
 * not idle.
 * Nothing listening means a fresh keeper. A keeper that listens but does not
 * answer this worker is an error; its state is never deleted. */
export async function openPersonalKeeper(options: PersonalKeeperOptions) {
  const log = options.log ?? ((line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`));
  const config = KeeperConfig.parse({
    executor: options.executor,
    version: options.version,
    ...(options.orphanMs !== undefined ? { orphanMs: options.orphanMs } : {}),
    ...(options.contactWindowMs !== undefined ? { contactWindowMs: options.contactWindowMs } : {}),
    ...(options.stopDeferralMs !== undefined ? { stopDeferralMs: options.stopDeferralMs } : {}),
  });
  const stateDir = config.executor.stateDir,
    configFile = path.join(stateDir, "keeper.json"),
    socketPath = config.executor.socketPath ?? path.join(stateDir, "executor.sock"),
    controller = options.controller,
    readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  if (controller.config.socketPath !== socketPath) throw new Error("The personal keeper controller must use the keeper's executor socket");
  const probe = keeperProbe(controller);
  const statusOf = (client: HostExecutorClient = controller) => keeperStatus(client);
  privateDirectory(stateDir);

  async function writeConfig() {
    const temporary = `${configFile}.${randomBytes(8).toString("hex")}.next`;
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(config));
      await handle.sync();
    } catch (error) {
      await handle.close();
      await fs.rm(temporary, { force: true });
      throw error;
    }
    await handle.close();
    await fs.rename(temporary, configFile);
    // Windows opens no directory for an fsync, and NTFS journals its directories.
    if (process.platform === "win32") return;
    const directory = await fs.open(stateDir, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  function checkIdentity(status: ExecutorStatus) {
    if (
      status.hello?.installationId !== config.executor.installationId ||
      status.hello.instanceId !== config.executor.instanceId ||
      status.workerId !== config.executor.workerId
    )
      throw new Error(`The executor on ${socketPath} belongs to another worker identity; stop it before starting this worker`);
  }
  /** Starts a keeper and waits until it answers the controller. */
  async function spawnKeeper(): Promise<KeeperStatus> {
    if (!existsSync(PERSONAL_KEEPER_ENTRYPOINT))
      throw new Error(`The personal keeper entrypoint is missing (${PERSONAL_KEEPER_ENTRYPOINT}); reinstall the worker package`);
    await writeConfig();
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      // Its own session and process group: a terminal's Ctrl+C or hangup never
      // reaches it. On Windows that is a process without a console (and a
      // process group of its own), so no console event of the worker's
      // reaches it either, and it can attach to a run's console to stop it
      // (`windows-jobs.ts`). It inherits this worker's environment, which its
      // shells inherit in turn (hostEnvironment), and logs to this worker's stderr.
      const child = spawn(process.execPath, [PERSONAL_KEEPER_ENTRYPOINT, configFile], {
        cwd: stateDir,
        detached: true,
        stdio: ["ignore", "ignore", "inherit"],
        windowsHide: true,
        env: workerProcessEnvironment(),
      });
      let ended: { code: number | null; signal: NodeJS.Signals | null; error?: string } | undefined;
      const exit = new Promise<void>((resolve) => {
        child.once("exit", (code, signal) => {
          ended = { code, signal };
          resolve();
        });
        child.once("error", (error) => {
          ended ??= { code: null, signal: null, error: (error as NodeJS.ErrnoException).code ?? error.message };
          resolve();
        });
      });
      child.unref();
      const pid = child.pid;
      if (pid) {
        children.set(pid, exit);
        void exit.then(() => children.delete(pid));
      }
      const fail = (error: Error) => {
        if (!ended) child.kill("SIGKILL"); // Started by this call; it has no runs.
        return error;
      };
      for (;;) {
        if (ended) break;
        let status: ExecutorStatus | undefined;
        try {
          status = await statusOf(probe);
        } catch (error) {
          // Not listening yet, or not answering yet: keep waiting until the deadline.
          if (!keeperAbsent(error) && !(error instanceof ExecutorError)) throw fail(error as Error);
        }
        if (status) {
          try {
            checkIdentity(status);
          } catch (error) {
            throw fail(error as Error);
          }
          if (!status.keeper || status.keeper.pid !== pid) throw fail(new Error(`Another executor answers on ${socketPath} while a keeper starts; stop it first`));
          return status as KeeperStatus;
        }
        if (Date.now() >= deadline) throw fail(new Error(`The ${keeperLabel(pid)} did not answer within ${Math.round(readyTimeoutMs / 1000)} s`));
        await delay(50);
      }
      // A keeper that is still stopping holds the store for a moment longer. One
      // whose folder somebody deleted holds it for as long as it runs something:
      // Windows keeps the store, but nobody can reach that keeper any more.
      if (ended?.code === KEEPER_EXIT_STORE_BUSY) {
        do await delay(250);
        while (Date.now() < deadline && keeperHoldsStore(stateDir));
        if (Date.now() < deadline) continue;
        throw new KeeperStartError(`Another keeper still holds ${stateDir} and doesn't answer`);
      }
      throw new KeeperStartError(
        `The personal keeper exited during startup (${ended?.error ?? (ended?.signal ? `signal ${ended.signal}` : `code ${ended?.code}`)}); its reason is logged above`,
      );
    }
  }

  let facts: KeeperFacts | null = null,
    // The keeper's own executor wire protocol and capabilities, from its hello.
    protocol: ExecutorStatus["hello"]["protocol"] | null = null,
    capabilities: readonly string[] = [],
    // Its lanes as its latest status reported them.
    lanes: KeeperLanes | null = null,
    // Whether it refuses every start, and why its store fails (`status`).
    degraded = false,
    storeFailure: ExecutorStatus["storeFailure"],
    // When it last answered a status (this process's clock).
    answeredAt = Date.now(),
    adopted = false,
    detached = false;
  const observe = (status: ExecutorStatus) => {
    answeredAt = Date.now();
    degraded = status.degraded;
    storeFailure = status.storeFailure;
    lanes = {
      capacity: { ...status.capacity },
      active: { ...status.active },
      ...(status.held ? { held: { ...status.held } } : {}),
      ...(status.unresolved ? { unresolved: { ...status.unresolved } } : {}),
    };
  };
  let existing: ExecutorStatus | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      existing = await statusOf();
      break;
    } catch (error) {
      if (keeperAbsent(error)) break;
      // Busy is transient. A keeper that listens but cannot answer (or refuses
      // this worker's controller) needs its operator, never a deleted state.
      if (attempt < 2 && error instanceof ExecutorError && ["ipc_busy", "transport_outcome_unknown", "executor_unavailable"].includes(error.code)) {
        await delay(500);
        continue;
      }
      throw new Error(
        `A personal keeper listens on ${socketPath} but does not answer this worker (${describe(error)}); stop that process before starting the worker (its state is retained)`,
      );
    }
  }
  if (existing) {
    checkIdentity(existing);
    const current = existing.keeper;
    if (!current)
      throw new Error(`The executor on ${socketPath} is not a personal keeper (another worker process may still run it); stop it before starting this worker`);
    const live = liveRuns(existing), unsaved = existing.storeFailure?.unsaved ?? 0;
    const recovers = existing.hello.capabilities.includes(EXECUTOR_STORE_RECOVERY_CAPABILITY);
    if (live > 0 || unsaved > 0 || (current.version === config.version && (!existing.degraded || recovers))) {
      facts = current;
      protocol = existing.hello.protocol;
      capabilities = [...existing.hello.capabilities];
      observe(existing);
      adopted = true;
      if (current.version !== config.version)
        log(`adopted ${keeperLabel(current.pid)} of release ${current.version} with ${live} live run(s); a later start replaces it once idle`);
      else log(`adopted ${keeperLabel(current.pid)} with ${live} live run(s)`);
      if (existing.degraded) log(`${keeperLabel(current.pid)} is degraded: its store failed${existing.storeFailure ? ` (${existing.storeFailure.code})` : ""}, and it refuses new runs until ${recovers ? "it works again" : "it is replaced while idle"}`);
      // A current keeper keeps working beside them: each holds its slot.
      else if (existing.unknown && existing.unresolved)
        log(`${keeperLabel(current.pid)} has ${existing.unknown} run(s) whose processes could not be confirmed stopped; each holds its slot until they are gone`);
    } else {
      log(`replacing idle ${keeperLabel(current.pid)} of release ${current.version}${existing.degraded ? " (degraded)" : ""}`);
      await stopKeeper(controller, current.pid);
    }
  }
  if (!facts) {
    const started = await spawnKeeper();
    facts = started.keeper;
    protocol = started.hello.protocol;
    capabilities = [...started.hello.capabilities];
    observe(started);
    log(`started ${keeperLabel(facts.pid)}`);
  }

  /** Whether somebody deleted or moved the worker's folder: the keeper's configuration went with it. Another keeper would
   * write into what is left. (A folder that lost its rights is still there: there another keeper can help.) */
  const isFolderGone = () => !occupied(configFile);
  // The heartbeat keeps an attached keeper from exiting as orphaned while the
  // server is unreachable, and replaces a keeper that died: its store then
  // marks the runs it had as unknown, exactly as after any executor crash.
  let beat: Promise<void> | null = null,
    silent = false,
    restartProblem: string | null = null;
  const heartbeat = setInterval(() => {
    if (beat || detached) return;
    beat = (async () => {
      try {
        const status = await statusOf();
        if (status.keeper && status.keeper.pid !== facts?.pid) {
          facts = status.keeper;
          protocol = status.hello.protocol;
          capabilities = [...status.hello.capabilities];
        }
        observe(status);
        silent = false;
        restartProblem = null;
      } catch (error) {
        if (detached) return;
        if (!keeperAbsent(error)) {
          if (!silent) log(`${keeperLabel(facts?.pid)} did not answer its heartbeat (${describe(error)})`);
          silent = true;
          return;
        }
        // It may still run commands there (Windows keeps the files that it has open).
        const isGone = isFolderGone();
        if (restartProblem === null) log(isGone ? `${keeperLabel(facts?.pid)} can't be reached: its folder ${stateDir} was deleted or moved` : `${keeperLabel(facts?.pid)} is gone; starting a new one (its unfinished runs become unknown)`);
        facts = null;
        protocol = null;
        capabilities = [];
        lanes = null;
        if (isGone) {
          restartProblem = "folder gone";
          return;
        }
        try {
          const started = await spawnKeeper();
          if (detached) {
            // Stopped while restarting: leave nothing behind.
            await stopKeeper(controller, started.keeper.pid).catch(() => {});
            return;
          }
          facts = started.keeper;
          protocol = started.hello.protocol;
          capabilities = [...started.hello.capabilities];
          observe(started);
          adopted = false;
          silent = false;
          restartProblem = null;
          log(`started ${keeperLabel(started.keeper.pid)}`);
        } catch (restart) {
          // Said once: what keeps one from starting does so at every heartbeat.
          const problem = describe(restart);
          if (problem !== restartProblem) log(`personal keeper restart failed (${problem}); retrying`);
          restartProblem = problem;
        }
      }
    })().catch((error) => log(`personal keeper heartbeat failed (${describe(error)})`)).finally(() => {
      beat = null;
    });
  }, options.heartbeatMs ?? KEEPER_HEARTBEAT_MS);
  heartbeat.unref?.();

  return {
    socketPath,
    /** The keeper process in use; null only while a dead one is being replaced. */
    get pid(): number | null {
      return facts?.pid ?? null;
    },
    /** Worker release that started the keeper in use. */
    get version(): string | null {
      return facts?.version ?? null;
    },
    get startedAt(): string | null {
      return facts?.startedAt ?? null;
    },
    /** Whether the keeper in use was started by an earlier worker process. */
    get adopted() {
      return adopted;
    },
    /** What the keeper in use reports about itself (its release, wire protocol,
     * store format and capabilities), for the worker's identity. An adopted
     * keeper of an earlier release reports that release. Null only while a
     * dead one is being replaced. */
    get identity(): KeeperIdentity | null {
      return facts && protocol
        ? { version: facts.version, protocol: { ...protocol }, storeFormat: facts.storeFormat ?? null, adopted, startedAt: facts.startedAt, capabilities: [...capabilities] }
        : null;
    },
    /** What the executor of the keeper in use advertises in its hello. An
     * adopted older keeper lacks newer ones; empty while a dead one is being
     * replaced. */
    get capabilities(): readonly string[] {
      return capabilities;
    },
    /** Slots and live runs per lane as the keeper's latest status reported
     * them: at most a heartbeat old. Null while a dead keeper is being replaced. */
    get lanes(): KeeperLanes | null {
      return lanes;
    },
    /** Its live runs, by its latest status; null while a dead one is being
     * replaced. */
    get liveRuns(): number | null {
      return lanes ? Object.values(lanes.active ?? {}).reduce((sum, count) => sum + count, 0) : null;
    },
    /** Whether it refuses every start, by its latest status: its store failed
     * (an earlier release's also while a run is unresolved). */
    get degraded(): boolean {
      return degraded;
    },
    isFolderGone,
    /** Why its store takes no writes and since when, where it says so
     * (`host-store-recovery-v1`). */
    get storeFailure(): ExecutorStatus["storeFailure"] {
      return storeFailure;
    },
    /** When the keeper last answered its heartbeat (`Date.now()` of this
     * process): a keeper that stops answering for minutes is stalled
     * (executor-host.ts, keeper generations). */
    get answeredAt(): number {
      return answeredAt;
    },
    /** Sets lane slots for every keeper this worker starts from now on
     * and, when it can change them (`host-capacity-v1`), for the keeper in
     * use. An adopted keeper of an earlier release keeps its own slots until a
     * later start replaces it while idle. Resolves whether the keeper in use
     * applies them now. */
    async setCapacity(capacity: Partial<ExecutorConfig["capacity"]>): Promise<boolean> {
      Object.assign(config.executor.capacity, capacity);
      if (detached || !capabilities.includes(EXECUTOR_CAPACITY_CAPABILITY)) return false;
      const result = await controller.setCapacity(capacity);
      if (lanes) lanes = { ...lanes, capacity: { ...lanes.capacity, ...result.capacity } };
      return true;
    },
    async status(): Promise<ExecutorStatus> {
      const status = await statusOf();
      observe(status);
      return status;
    },
    /** No run is live in the keeper, and none that ended waits to be saved;
     * false when that cannot be established. */
    async idle(): Promise<boolean> {
      try {
        const status = await statusOf();
        return liveRuns(status) === 0 && !status.storeFailure?.unsaved;
      } catch {
        return false;
      }
    },
    /** Leaves the keeper and its runs to the next worker process. */
    detach() {
      detached = true;
      clearInterval(heartbeat);
    },
    /** Stops the keeper: whatever still runs finishes as `executor_shutdown`
     * and the process exits. Resolves once its socket stopped answering and
     * it exited; rejects when it refuses or outlives the bound. */
    async shutdown(timeoutMs?: number) {
      detached = true;
      clearInterval(heartbeat);
      await beat;
      await stopKeeper(controller, facts?.pid ?? null, timeoutMs);
    },
  };
}
