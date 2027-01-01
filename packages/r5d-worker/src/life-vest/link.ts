import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { LifeVestIdentity } from "@ricsam/r5d-api/client-identity";
import { LIFE_VEST_VARIABLE, readLaunchVariable } from "@ricsam/r5d-api/client-launch";
import { ExecutorError } from "../runtime/protocol";
import { openPrivateFile, renamePatiently } from "../runtime/storage";
import { replaceFile } from "../runtime/workspace/host-files";

/**
 * What the life vest (the process `r5d-worker start` runs first) and the
 * worker it runs share: a private directory beside the worker's state, which
 * the life vest names to the worker in `LIFE_VEST_VARIABLE`, by both of its
 * names (`LaunchVariable`); a `start` with the variable set is the worker. The
 * worker writes its heartbeat there; the life vest writes what it is and what
 * it revived, which the worker reports in its identity. Agents' shells and
 * terminals never get the variable (`hostEnvironment`), so an agent's own
 * `r5d-worker start` is a life vest of its own.
 */
export { LIFE_VEST_VARIABLE };
export const lifeVestDirectory = (stateDirectory: string) => path.join(stateDirectory, "life-vest");
/** The worker's heartbeat: `WorkerHeartbeat`, rewritten every HEARTBEAT_INTERVAL_MS. */
export const HEARTBEAT_FILE = "heartbeat.json";
/** What the life vest writes, and replaces, beside a late heartbeat, to see
 * whether one can be written there at all. */
export const PROBE_FILE = "probe.json";
/** The life vest's state: `LifeVestState`, rewritten after each revival. */
export const STATE_FILE = "state.json";
/** The life vest's process, as lock files name one (`LockProcess`). */
export const LOCK_FILE = "lock.json";
/** A stop the life vest passes on to the worker: `LifeVestStop`. */
export const STOP_FILE = "stop.json";
export const HEARTBEAT_INTERVAL_MS = 5_000;
/** A heartbeat on its way to the disk for this long is written in the worker's own thread instead. The threads that file
 * system calls share can all wait for the disk at once, and the life vest stops a worker, with all it runs, whose
 * heartbeat is two minutes late (BEAT_STALL_MS). */
const HEARTBEAT_WAIT_MS = 60_000;
/** A worker whose start the person starting it declined (they kept a
 * workspace lock its start asked about): its life vest stops too, with this
 * code, instead of starting it again. */
export const START_DECLINED_EXIT_CODE = 79;
/** A worker that does not start on the Bun it runs on (`bun_too_old`,
 * personal/bun-version.ts). Started again on that Bun it would only fail
 * again, so its life vest stops too, saying why, and exits with
 * CLIENT_CREDENTIAL_EXIT_CODE (78), which a service manager does not restart
 * (`RestartPreventExitStatus=78`): only the person running it can upgrade
 * that Bun. No process but the life vest sees this code. */
export const BUN_TOO_OLD_EXIT_CODE = 80;
/** A worker that another process had replaced, once it is stopped: its keeper
 * keeps what it ran for the next worker started here, so its life vest, which
 * otherwise ends what a stopped worker left (`endLeftRuns`), leaves that
 * alone and exits with 0. No process but the life vest sees this code. */
export const RUNS_KEPT_EXIT_CODE = 81;

/** `beat` counts the heartbeat's own timer, so it stops when the worker's
 * event loop does; `loop` counts the poll loop's turns (null before the loop
 * runs), so it stops when the loop is stuck even though the event loop runs.
 * `phase` says whether the loop is expected to turn: not while the worker
 * starts (registration, the keeper, the workspace, initial resets) or stops.
 * The keeper is named so that the life vest can resume it. */
export const WorkerHeartbeat = z.object({
  pid: z.number().int().positive(),
  keeperPid: z.number().int().positive().nullable(),
  beat: z.number().int().nonnegative(),
  loop: z.number().int().nonnegative().nullable(),
  phase: z.enum(["starting", "running", "stopping"]),
});
export type WorkerHeartbeat = z.infer<typeof WorkerHeartbeat>;

/** What the worker reports (`LifeVestIdentity`) and the life vest's PID. */
export const LifeVestState = LifeVestIdentity.extend({ pid: z.number().int().positive() });
export type LifeVestState = z.infer<typeof LifeVestState>;

/** A stop signal the life vest sends the worker, written just before
 * it sends it: the worker's log then names its life vest as the sender, and
 * the life vest's own line says why. `reason`: the life vest received a stop
 * (`stop`, and passes the signal on), or found the worker hung (`hung`). */
export const LifeVestStop = z.object({
  pid: z.number().int().positive(),
  signal: z.string().max(16),
  at: z.number(),
  reason: z.enum(["stop", "hung"]),
});
export type LifeVestStop = z.infer<typeof LifeVestStop>;
/** How long a written stop names the life vest as the sender of a signal. */
const STOP_NOTICE_MS = 30_000;

/** Replaces `file` (0600) with `text` in one rename. No fsync: the files
 * describe running processes, which a crash of the machine ends too. */
export function writePrivateFile(file: string, text: string) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.next`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, text);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    renamePatiently(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** The same beside the thread. Whoever puts a file in another's place waits
 * until the file system has sent the new one to the disk: ext4 does that at
 * once then, and before it, a mirrored disk (RAID 1) notes where it writes.
 * With another program filling the disk, that took seconds. */
async function replacePrivateFile(file: string, text: string): Promise<void> {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.next`;
  try {
    await fs.promises.writeFile(temporary, text, { flag: "wx", mode: 0o600 });
    await replaceFile(temporary, file);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

/** A private file's JSON (a regular file of this user that no one else may
 * access, at most `maxBytes`, `openPrivateFile`); undefined when there is none. */
export function readPrivateFile(file: string, maxBytes = 64 * 1024): unknown {
  let fd: number;
  try {
    fd = openPrivateFile(file, "insecure_file", maxBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof ExecutorError) throw new Error(`${file} is not a private file of this user`);
    throw error;
  }
  try {
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

/** The worker's latest heartbeat; null when there is none or it cannot be read. */
export function readHeartbeat(directory: string): WorkerHeartbeat | null {
  try {
    const parsed = WorkerHeartbeat.safeParse(readPrivateFile(path.join(directory, HEARTBEAT_FILE)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The worker's side of the link: its heartbeat, and its life vest's report. */
export type LifeVestLink = {
  /** The poll loop turned once more. */
  loop(): void;
  /** Resolves once the heartbeat says so, or could not be written: after little
   * more than HEARTBEAT_WAIT_MS at the latest. */
  phase(phase: WorkerHeartbeat["phase"]): Promise<void>;
  /** Where the heartbeat reads the keeper's PID. */
  keeper(pid: () => number | null): void;
  /** The life vest as the worker reports it; null until its state is read. */
  report(): LifeVestIdentity | null;
  /** Changes whenever the report changes. */
  readonly revision: number;
  /** The stop its life vest sent with `signal` just now, if it sent one: the
   * worker received it from its life vest, which logged why. */
  stopRequest(signal: string): LifeVestStop | null;
  /** Ends the heartbeat: none is written any more once this resolved. */
  close(): Promise<void>;
};

/** Starts the heartbeat when this process is the worker a life vest runs (its
 * variable names an absolute directory); null for the life vest itself. A
 * heartbeat that cannot be written is skipped: while none can be, the life
 * vest only resumes the worker and starts it again after an exit. It is
 * written beside the worker's one thread, so that a busy disk holds up nothing
 * but the heartbeat. */
export function openLifeVestLink(environment: Record<string, string | undefined> = process.env): LifeVestLink | null {
  const directory = readLaunchVariable(environment, LIFE_VEST_VARIABLE);
  if (!directory || !path.isAbsolute(directory)) return null;
  const heartbeatFile = path.join(directory, HEARTBEAT_FILE), stateFile = path.join(directory, STATE_FILE);
  let beat = 0, loop: number | null = null, phase: WorkerHeartbeat["phase"] = "starting", keeperPid: () => number | null = () => null;
  let report: LifeVestIdentity | null = null, revision = 0, stateStamp = "";
  const text = () => JSON.stringify({ pid: process.pid, keeperPid: keeperPid(), beat, loop, phase } satisfies WorkerHeartbeat);
  // One at a time, so that none replaces a later one: what is asked for meanwhile goes with the one after it.
  let writing: Promise<void> | null = null, following: Promise<void> | null = null, begunAt = 0, closed = false;
  // Resolves when one is written in the thread.
  let inThread = Promise.withResolvers<void>();
  /** Resolves once the heartbeat says what is known now, or could not be
   * written: it is skipped then, and the next beat tries again. */
  const write = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (writing)
      return (following ??= writing.then(() => {
        following = null;
        return write();
      }));
    begunAt = performance.now();
    return (writing = (async () => replacePrivateFile(heartbeatFile, text()))()
      .catch(() => undefined)
      .then(() => {
        writing = null;
      }));
  };
  const readState = () => {
    try {
      const stat = fs.statSync(stateFile), stamp = `${stat.mtimeMs}:${stat.size}`;
      if (stamp === stateStamp) return;
      stateStamp = stamp;
      const parsed = LifeVestIdentity.safeParse(readPrivateFile(stateFile));
      const next = parsed.success ? parsed.data : null;
      if (JSON.stringify(next) !== JSON.stringify(report)) {
        report = next;
        revision += 1;
      }
    } catch {
      // Not written yet, or being replaced: the next beat reads it.
    }
  };
  // What a process that ended in the middle of a heartbeat left.
  try {
    for (const name of fs.readdirSync(directory)) if (name.startsWith(`${HEARTBEAT_FILE}.`)) fs.rmSync(path.join(directory, name), { force: true });
  } catch {
    // The next start tries again.
  }
  readState();
  void write();
  const timer = setInterval(() => {
    beat += 1;
    readState();
    if (!writing || performance.now() - begunAt < HEARTBEAT_WAIT_MS) return void write();
    begunAt = performance.now();
    try {
      writePrivateFile(heartbeatFile, text());
    } catch {
      // Skipped as well.
      return;
    }
    inThread.resolve();
    inThread = Promise.withResolvers<void>();
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  return {
    loop() {
      loop = (loop ?? 0) + 1;
    },
    phase(next) {
      phase = next;
      return Promise.race([write(), inThread.promise]);
    },
    keeper(pid) {
      keeperPid = pid;
      void write();
    },
    report: () => report,
    get revision() {
      return revision;
    },
    stopRequest(signal) {
      try {
        const parsed = LifeVestStop.safeParse(readPrivateFile(path.join(directory, STOP_FILE)));
        if (!parsed.success) return null;
        const stop = parsed.data;
        return stop.pid === process.ppid && stop.signal === signal && Math.abs(Date.now() - stop.at) <= STOP_NOTICE_MS ? stop : null;
      } catch {
        return null;
      }
    },
    async close() {
      clearInterval(timer);
      closed = true;
      while (writing || following) await (following ?? writing);
    },
  };
}
