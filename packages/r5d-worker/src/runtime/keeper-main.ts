import { isAbsolute } from "node:path";
import { loadWindowsNative, windowsNativeProblem } from "@ricsam/r5d-api/windows-native";
import { stampLogLines } from "../log-timestamps";
import { startHostExecutor } from "./daemon";
import { ExecutorError, KEEPER_EXIT_STORE_BUSY, KeeperConfig, type KeeperFacts } from "./protocol";
import { readPrivateJson, EXECUTOR_STORE_FORMAT, storeFailure } from "./storage";

/** The personal keeper: a detached process that owns a worker's host executor
 * (its shells, PTYs, receipts and output) so that they outlive the worker
 * process across an update restart. The worker that starts it, and every
 * later worker release that adopts it, talk to it over the executor socket
 * only; see runtime/README.md for the lifecycle and compatibility contract.
 *
 *     <bun> keeper-main.<ext> /absolute/private/keeper.json
 */

/** An idle keeper nobody talks to exits after this long. */
export const KEEPER_ORPHAN_MS = 60_000;
/** A stop signal waits for a worker that contacted the keeper this recently… */
export const KEEPER_CONTACT_WINDOW_MS = 10_000;
/** …but never longer than this. */
export const KEEPER_STOP_DEFERRAL_MS = 30_000;
/** Replies already being answered when the keeper stops get this long to arrive. */
const REPLY_DRAIN_MS = 1_000;

// No credentials, configuration values, environment or user output in keeper logs.
function log(line: string) {
  try {
    process.stderr.write(`[otti-keeper ${process.pid}] ${line}\n`);
  } catch {
    /* The worker whose stderr this was may be gone. */
  }
}
const failure = (error: unknown) => (error instanceof ExecutorError ? error.code : storeFailure(error) ?? (error instanceof Error ? error.name : "keeper_failed"));
const seconds = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;

/** Runs the keeper until it is told to stop, is orphaned or is signalled.
 * Only for the keeper process itself: it installs signal handlers and exits. */
export async function runPersonalKeeper(configFile: string) {
  // On Windows its configuration's privacy check, like everything else here,
  // asks Windows itself (`startHostExecutor` needs it too).
  if (process.platform === "win32" && !(await loadWindowsNative())) throw new ExecutorError("unsupported_platform", `The keeper needs the Windows API: ${windowsNativeProblem()}`);
  const config = KeeperConfig.parse(readPrivateJson(configFile));
  const orphanMs = config.orphanMs ?? KEEPER_ORPHAN_MS,
    contactWindowMs = config.contactWindowMs ?? KEEPER_CONTACT_WINDOW_MS,
    stopDeferralMs = config.stopDeferralMs ?? KEEPER_STOP_DEFERRAL_MS;
  const facts: KeeperFacts = { version: config.version, pid: process.pid, startedAt: new Date().toISOString(), storeFormat: EXECUTOR_STORE_FORMAT };
  // Starting counts as contact: the worker that started this keeper is about to call.
  let lastContact = Date.now(),
    stopping = false,
    deferral: ReturnType<typeof setInterval> | undefined;
  const timers: ReturnType<typeof setInterval>[] = [];
  const daemon = await startHostExecutor(config.executor, {
    keeper: facts,
    contact: () => {
      lastContact = Date.now();
    },
    shutdown: () => stop("shutdown requested"),
    // What the executor does by itself, such as compacting its store.
    log,
  });
  function stop(reason: string) {
    if (stopping) return;
    stopping = true;
    for (const timer of timers) clearInterval(timer);
    if (deferral) clearInterval(deferral);
    log(`stopping: ${reason}`);
    // Closing ends every remaining run as `executor_shutdown` and releases the store.
    void daemon.close({ drainMs: REPLY_DRAIN_MS }).then(
      () => process.exit(0),
      (error: unknown) => {
        log(`stop failed: ${failure(error)}`);
        process.exit(1);
      },
    );
  }
  // Orphaned: nothing runs and no worker has asked anything for a while. What
  // it could not save keeps it only as long as somebody can still ask for it.
  timers.push(
    setInterval(
      () => {
        if (stopping || daemon.executor.running || Date.now() - lastContact < orphanMs) return;
        if (daemon.executor.idle || !daemon.isReachable()) stop(`no runs and no worker contact for ${seconds(orphanMs)}`);
      },
      Math.max(50, Math.min(1000, Math.floor(orphanMs / 4))),
    ),
  );
  // A worker that is itself stopping cancels its runs through this keeper and
  // then sends `shutdown`. A supervisor that signals every process of the
  // service at once (systemd KillMode=control-group) must not let the keeper
  // die first: the worker could not settle its runs and would keep its
  // workspace lock. So an attached worker is waited for, boundedly.
  const signalled = (signal: NodeJS.Signals) => {
    if (stopping) return;
    const now = Date.now();
    if (now - lastContact >= contactWindowMs) return stop(signal);
    if (deferral) return;
    const since = now;
    log(`${signal} deferred: an attached worker settles its runs first (at most ${seconds(stopDeferralMs)})`);
    deferral = setInterval(() => {
      const current = Date.now();
      if (current - lastContact >= contactWindowMs) stop(`${signal}; the worker stopped calling`);
      else if (current - since >= stopDeferralMs) stop(`${signal}; the worker did not finish in time`);
    }, 100);
  };
  process.on("SIGTERM", signalled);
  process.on("SIGINT", signalled);
  log(`ready (release ${config.version})`);
  return daemon;
}

if (import.meta.main) {
  // Its lines in the worker's log carry their time like the worker's.
  stampLogLines();
  // A keeper runs in its own session; a hangup of whatever started it is not a stop.
  process.on("SIGHUP", () => {});
  // Its stderr is inherited from the worker that started it and may close
  // (a closed terminal or log pipe): an unhandled write error would end the
  // keeper and every run it owns, so its log lines are best effort.
  process.stderr.on("error", () => {});
  const file = process.argv[2];
  if (!file || process.argv.length !== 3 || !isAbsolute(file)) {
    log("usage: keeper-main /absolute/private/keeper.json");
    process.exit(2);
  }
  try {
    await runPersonalKeeper(file);
  } catch (error) {
    // A reason that names what to fix (the PTY preflight's refused path) is
    // logged with the code; other failures log their code only.
    log(`failed to start: ${failure(error)}${error instanceof ExecutorError && error.message !== error.code ? ` (${error.message})` : ""}`);
    process.exit(error instanceof ExecutorError && error.code === "executor_already_running" ? KEEPER_EXIT_STORE_BUSY : 1);
  }
}
