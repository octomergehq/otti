import path from "node:path";
import { RUNTIME_PROTOCOL } from "@ricsam/r5d-api/runtime-protocol";
import type { HostExecutorClient } from "../runtime/client";
import { describeLockHolder, inspectWorkspaceLock } from "../runtime/workspace/lock";
import { keeperController, readExecutorIdentity } from "./executor-host";
import { allStopped, askKeeperToStop, KEEPER_STOP_TIMEOUT_MS, keeperAbsent, keeperHoldsStore, keeperProbe, keeperStatus, liveRuns, stopKeeper } from "./keeper";
import { keeperGenerationsIn } from "./keeper-generations";
import { keeperSocketPath } from "./keeper-socket";
import { remoteProcessHolder } from "./remote";
import { installationDirectory } from "./state-paths";

/** A keeper that still runs: its process and how many runs are live in it, by
 * its own answer; null when it gives none. One that is `stopping` already, as
 * a signal told it too, or a worker that ended before it did, listens no more
 * and ends what it runs: it holds its store until then. */
type LeftKeeper = { controller: HostExecutorClient; stateDir: string; pid: number | null; running: number | null; stopping: boolean };

/** The keepers with their state in `root` that still run, one of each
 * generation at most. The worker's own state leads to them: the server, which
 * a worker that can't start may not reach, is not asked. */
async function leftKeepers(root: string, identity: ReturnType<typeof readExecutorIdentity>): Promise<LeftKeeper[]> {
  const hello = { installationId: identity.installationId, releaseId: "life-vest", protocol: { min: RUNTIME_PROTOCOL, max: RUNTIME_PROTOCOL } };
  const keepers = await Promise.all(
    keeperGenerationsIn(root).map(async (generation): Promise<LeftKeeper | null> => {
      const controller = keeperController(keeperSocketPath(root, generation), identity, hello), stateDir = path.join(root, generation);
      const unknown = { controller, stateDir, pid: null, running: null };
      try {
        const status = await keeperStatus(keeperProbe(controller));
        return { controller, stateDir, pid: status.keeper?.pid ?? null, running: liveRuns(status), stopping: false };
      } catch (error) {
        if (!keeperAbsent(error)) return { ...unknown, stopping: false };
        return keeperHoldsStore(stateDir) ? { ...unknown, stopping: true } : null;
      }
    }),
  );
  return keepers.filter((keeper) => keeper !== null);
}

/** Stops a keeper as the worker does, then waits until it lets go of its
 * store, the end that is known of one that gave no PID. One that had not
 * listened yet, since it was still starting, is told a turn later. */
async function stopLeftKeeper({ controller, stateDir, pid }: LeftKeeper): Promise<void> {
  const deadline = Date.now() + KEEPER_STOP_TIMEOUT_MS;
  for (;;) {
    await stopKeeper(controller, pid, deadline - Date.now());
    if (!keeperHoldsStore(stateDir)) return;
    if (Date.now() >= deadline) throw new Error(`The keeper of ${stateDir} is still ending what it ran after ${KEEPER_STOP_TIMEOUT_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Another worker process that has the state in `root`, or may have it; null
 * when none does. It holds the lock that every start checks before it touches
 * a keeper: the keepers, and what they run, are that process's then. */
async function otherHolder(root: string, installationId: string): Promise<string | null> {
  const lock = await inspectWorkspaceLock(path.join(root, "workspace-authority", installationDirectory(root, installationId)));
  if (lock.state === "held") return `${describeLockHolder(lock.lock)} runs with the same state`;
  if (lock.state === "unverified") return `another worker process may run with the same state, since its lock ${lock.lock.path} ${lock.reason}`;
  const remote = await remoteProcessHolder(root, installationId);
  return remote === null ? null : `another process (PID ${remote}) runs with the same state`;
}

/**
 * Ends what a worker's process left running with its keepers, the commands and
 * terminals, by stopping the keepers. Every stop of the worker ends with this,
 * once its process is gone: in its life vest (`life-vest/supervisor.ts`), or in
 * the updating launcher where no life vest heard the stop (`main.ts`).
 *
 * A worker that stops in order has stopped its keepers itself, and nothing is
 * left to do. One that was down when the stop came, that had not opened its
 * keepers yet, or that ended before it stopped them, left it to this: the same
 * stop (`stopKeeper`) of the keeper of every generation, in which every process
 * gets its time to shut down. The keepers of another worker process that runs
 * with this state are left alone.
 *
 * Answers whether all of it ended; the log says why something did not. Once
 * `consoleClosed` resolves, this process has only seconds left (Windows), and
 * the keepers, which have no console, go on without it: it then answers as
 * soon as each of them was told.
 */
export async function endLeftRuns(root: string, role: "worker" | "remote", log: (line: string) => void, consoleClosed?: Promise<unknown>): Promise<boolean> {
  try {
    let identity: ReturnType<typeof readExecutorIdentity>;
    try {
      identity = readExecutorIdentity(root);
    } catch (error) {
      // No keeper was ever started for it, or its files were deleted.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    const keepers = await leftKeepers(root, identity);
    if (!keepers.length) return true;
    const named = (some: LeftKeeper[]) => {
      const pids = some.flatMap((keeper) => keeper.pid ?? []);
      return `${some.length === 1 ? "keeper" : `${some.length} keepers`}${pids.length ? ` (PID${pids.length === 1 ? "" : "s"} ${pids.join(", ")})` : ""}`;
    };
    const holder = await otherHolder(root, identity.installationId);
    if (holder) {
      log(`leaving the ${role}'s ${named(keepers)} alone, with what runs there: ${holder}`);
      return true;
    }
    const stopping = keepers.filter((keeper) => keeper.stopping), listening = keepers.filter((keeper) => !keeper.stopping);
    if (stopping.length) log(`the ${role}'s ${named(stopping)} ${stopping.length === 1 ? "is stopping already and ends" : "are stopping already and end"} what still runs there`);
    if (listening.length) {
      const running = listening.reduce((sum, keeper) => sum + (keeper.running ?? 0), 0);
      log(
        running
          ? `ending ${running} running process${running === 1 ? "" : "es"} (agents' commands and terminals) that the ${role} left with its ${named(listening)}`
          : `stopping the ${named(listening)} that the ${role} left${listening.every((keeper) => keeper.running === 0) ? ", with nothing running there" : ""}`,
      );
    }
    const ended = allStopped(keepers.map(stopLeftKeeper));
    // Asked twice, a keeper stops once.
    const told = consoleClosed?.then(() => Promise.all(keepers.map((keeper) => askKeeperToStop(keeper.controller, keeper.pid))));
    await (told ? Promise.race([ended, told]) : ended);
    return true;
  } catch (error) {
    log(`could not end what the ${role} left running (${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300)}): it may still run`);
    return false;
  }
}
