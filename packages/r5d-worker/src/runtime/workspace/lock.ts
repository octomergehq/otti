import fs from "node:fs/promises";
import { constants, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { checkLockProcess, currentLockProcess, type LockProcess } from "@ricsam/r5d-api/client-update";
import { WorkspaceError } from "./contracts";
import { readRegular } from "./files";

/**
 * The workspace authority's lock: the directory `.sync-lock` in the
 * worker's private root, whose `owner.json` names the authority (its random
 * `lockId`, which every write checks) and the process that holds it: its PID,
 * what tells it from a later process with the same PID (`LockProcess`), its
 * host and when it took the lock. One worker process opens a root at a time.
 *
 * A stop, an update's handover and a start that fails before it admitted
 * anything release the lock. A crash, a kill, a reboot or a disk that moved to
 * another machine (a boat.dev resume) leaves it, and the next start finds it:
 *
 * - **held**: its process still runs. The start is refused (`authority_busy`),
 *   naming that process.
 * - **stale**: its process provably no longer runs: it exited, or the lock was
 *   taken in an earlier boot of this machine, on another machine, or in another
 *   PID namespace (an earlier run of a container). The start archives the lock
 *   beside it (`sync-lock-archived-<utc>`) and opens the root as after an
 *   update's handover: the runs, blocked checkouts and unknown outcomes the
 *   previous process left stay recorded and carry over.
 * - **unverified**: the lock cannot tell. It was taken by an older release,
 *   which recorded the lock id only, or by a process this machine cannot
 *   identify. A lock taken before this machine last started is stale all the
 *   same. Otherwise the person starting the worker decides: in a terminal the
 *   start asks, and `--archive-workspace-lock` archives it.
 */
export const WORKSPACE_LOCK = ".sync-lock";
const OWNER_FILE = "owner.json";
const OWNER_LIMIT = 4096;
/** A start refused because it found a lock that cannot tell whether its
 * holder still runs (`unverified`), and nobody archived it. */
export const WORKSPACE_LOCK_UNVERIFIED_CODE = "workspace_lock_unverified";
/** The `start` option that archives such a lock. */
export const ARCHIVE_WORKSPACE_LOCK_OPTION = "--archive-workspace-lock";
/** A lock taken this long before the machine's current boot is from an
 * earlier boot even if the clock was corrected since. */
const BOOT_MARGIN_MS = 5 * 60_000;

const Owner = z.object({
  lockId: z.string().min(1).max(200),
  pid: z.number().int().positive().optional(),
  startTime: z.string().min(1).max(200).optional(),
  bootId: z.string().min(1).max(200).optional(),
  pidNamespace: z.string().min(1).max(200).optional(),
  hostname: z.string().max(255).optional(),
  acquiredAt: z.string().max(64).optional(),
});
export type WorkspaceLockOwner = z.infer<typeof Owner>;

/** What this process writes into the lock it takes. */
export function workspaceLockOwner(lockId: string): WorkspaceLockOwner {
  return { lockId, ...currentLockProcess(), hostname: os.hostname().slice(0, 255), acquiredAt: new Date().toISOString() };
}

/** The lock as a start found it. `owner` is null when it names no holder (no
 * readable `owner.json`: a crash between creating the lock and writing it). */
export type FoundWorkspaceLock = { path: string; owner: WorkspaceLockOwner | null; takenAt: Date };
export type WorkspaceLockInspection =
  | { state: "absent" }
  | { state: "held"; lock: FoundWorkspaceLock }
  | { state: "stale"; lock: FoundWorkspaceLock; reason: string }
  | { state: "unverified"; lock: FoundWorkspaceLock; reason: string };

const iso = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

/** When this machine last started, from the kernel; null when unknown. A
 * container sees its host's boot, which is what a process's life depends on. */
export function machineBootTime(): Date | null {
  try {
    if (process.platform === "linux") {
      const match = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
      return match ? new Date(Number(match[1]) * 1000) : null;
    }
    if (process.platform === "darwin") {
      const output = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 5_000, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] });
      const match = /sec = (\d+)/.exec(output);
      return match ? new Date(Number(match[1]) * 1000) : null;
    }
  } catch {
    // Unknown: no lock is proven stale by it.
  }
  return null;
}

/** When the holder's process started, for people reading about it: on Linux
 * from its start in clock ticks after boot (USER_HZ, 100 on every Linux
 * r5d-worker runs on), on macOS as `ps` gave it, in UTC. Only for a process
 * of this machine's current boot. */
function processStartedAt(owner: WorkspaceLockOwner): string | null {
  if (!owner.startTime || owner.bootId !== currentLockProcess().bootId) return null;
  if (process.platform === "linux" && /^\d+$/.test(owner.startTime)) {
    const boot = machineBootTime();
    return boot ? iso(new Date(boot.getTime() + Number(owner.startTime) * 10)) : null;
  }
  const parsed = Date.parse(`${owner.startTime} UTC`);
  return Number.isFinite(parsed) ? iso(new Date(parsed)) : owner.startTime;
}

/** Who holds (or held) a lock, in one phrase. */
export function describeLockHolder(lock: FoundWorkspaceLock): string {
  const owner = lock.owner;
  if (!owner?.pid) return "a worker process the lock does not name";
  const started = processStartedAt(owner);
  return `worker PID ${owner.pid}${owner.hostname ? ` on ${owner.hostname}` : ""} (${started ? `started ${started}; ` : ""}it took the lock at ${iso(lock.takenAt)})`;
}

async function readOwner(directory: string): Promise<{ owner: WorkspaceLockOwner | null; mtime: Date | null }> {
  const file = path.join(directory, OWNER_FILE);
  let mtime: Date | null = null;
  try {
    mtime = (await fs.lstat(file)).mtime;
    const parsed = Owner.safeParse(JSON.parse((await readRegular(file, OWNER_LIMIT)).toString("utf8")));
    return { owner: parsed.success ? parsed.data : null, mtime };
  } catch {
    // Missing, unreadable or not JSON: it names no holder.
    return { owner: null, mtime };
  }
}

/** What a start finds at `<authorityRoot>/.sync-lock`. Reads only. */
export async function inspectWorkspaceLock(authorityRoot: string): Promise<WorkspaceLockInspection> {
  const directory = path.join(authorityRoot, WORKSPACE_LOCK);
  let found;
  try {
    found = await fs.lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    throw error;
  }
  const { owner, mtime } = found.isDirectory() ? await readOwner(directory) : { owner: null, mtime: null };
  const acquired = owner?.acquiredAt ? Date.parse(owner.acquiredAt) : NaN;
  const lock: FoundWorkspaceLock = { path: directory, owner, takenAt: Number.isFinite(acquired) ? new Date(acquired) : (mtime ?? found.mtime) };
  if (owner?.pid) {
    const check = checkLockProcess(owner as LockProcess);
    if (check.state === "running") return { state: "held", lock };
    if (check.state === "gone")
      return {
        state: "stale",
        lock,
        reason:
          check.reason === "another_boot"
            ? "it was taken in another boot (this machine has restarted, or the disk moved to another machine)"
            : check.reason === "another_namespace"
              ? "it was taken in another PID namespace (an earlier run of this container)"
              : `PID ${owner.pid} no longer runs`,
      };
  }
  const boot = machineBootTime();
  if (boot && lock.takenAt.getTime() < boot.getTime() - BOOT_MARGIN_MS)
    return { state: "stale", lock, reason: `it was taken at ${iso(lock.takenAt)}, before this machine last started (${iso(boot)})` };
  // Said of the lock: "the lock <reason>, so this start cannot tell …".
  return {
    state: "unverified",
    lock,
    reason: owner?.pid
      ? `was taken at ${iso(lock.takenAt)} by worker PID ${owner.pid}${owner.hostname ? ` on ${owner.hostname}` : ""}, but names nothing that tells that process from a later one with the same PID`
      : owner
        ? `was taken at ${iso(lock.takenAt)} by a worker release that did not record which process holds it`
        : `names no process (it was made at ${iso(lock.takenAt)})`,
  };
}

async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Moves the lock a start found aside, to `sync-lock-archived-<utc>` beside
 * it, where it stays for whoever wants to know what happened. Only that lock:
 * if another process took the lock meanwhile, nothing changes and the start
 * is refused. Returns the archive's path. */
export async function archiveWorkspaceLock(lock: FoundWorkspaceLock): Promise<string> {
  const root = path.dirname(lock.path);
  const now = await readOwner(lock.path);
  if ((now.owner?.lockId ?? null) !== (lock.owner?.lockId ?? null))
    throw new WorkspaceError("authority_busy", "This worker's workspace lock changed while the start checked it: another worker process is starting with the same --root and label. Nothing was changed.", true);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  let target = path.join(root, `sync-lock-archived-${stamp}`);
  for (let index = 1; await fs.lstat(target).then(() => true, () => false); index++) target = path.join(root, `sync-lock-archived-${stamp}.${index}`);
  await fs.rename(lock.path, target);
  await syncDirectory(root);
  return target;
}

/** A start's question about a lock that cannot tell (`unverified`), asked
 * in the terminal the worker was started from before it registers. */
export type WorkspaceLockQuestion = { lock: FoundWorkspaceLock; reason: string };
/** The person starting the worker chose to keep the lock: the start ends. */
export class WorkspaceLockDeclined extends WorkspaceError {
  constructor(lockPath: string) {
    super(WORKSPACE_LOCK_UNVERIFIED_CODE, `Not started: the workspace lock ${lockPath} stays as it was.`);
  }
}

/** The locks of a worker's state directory that cannot tell (`unverified`),
 * one per installation it opened (`workspace-authority/<installation>`), for
 * the question a start asks before it registers. A link there is the one a
 * move left at an installation's earlier name (`r5d-prod-…` → `prod-…`,
 * `personal/state-move.ts`): the directory it leads to is listed by its own
 * name, so it is skipped rather than asked about twice. */
export async function unverifiedWorkspaceLocks(stateDirectory: string): Promise<WorkspaceLockQuestion[]> {
  const parent = path.join(stateDirectory, "workspace-authority");
  const entries = await fs.readdir(parent, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const questions: WorkspaceLockQuestion[] = [];
  for (const name of entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
    const inspection = await inspectWorkspaceLock(path.join(parent, name));
    if (inspection.state === "unverified") questions.push({ lock: inspection.lock, reason: inspection.reason });
  }
  return questions;
}

/** What a start does with the lock it finds, before it opens the keeper or
 * the workspace: nothing when there is none; refuses a lock whose process
 * runs; archives a stale one; and archives one that cannot tell only with
 * `archiveUnverified` (the start option, or a yes to the start's question),
 * refusing it otherwise. Returns what it archived, or null. */
export async function settleWorkspaceLock(
  authorityRoot: string,
  options: { archiveUnverified?: boolean; log: (line: string) => void },
): Promise<{ archivedTo: string } | null> {
  const inspection = await inspectWorkspaceLock(authorityRoot);
  if (inspection.state === "absent") return null;
  if (inspection.state === "held")
    throw new WorkspaceError(
      "authority_busy",
      `This worker's workspace lock (${inspection.lock.path}) is held by ${describeLockHolder(inspection.lock)}: that worker still runs with the same --root and label. Stop it first, or start this one with another --root or --label.`,
    );
  if (inspection.state === "stale") return archiveFound(inspection.lock, `of ${describeLockHolder(inspection.lock)}`, `since ${inspection.reason}`, options.log);
  if (!options.archiveUnverified)
    throw new WorkspaceError(
      WORKSPACE_LOCK_UNVERIFIED_CODE,
      `This worker's workspace lock (${inspection.lock.path}) ${inspection.reason}, so this start cannot tell whether the worker that took it still runs. If no other worker process runs with this worker's --root and label, start it once with ${ARCHIVE_WORKSPACE_LOCK_OPTION} (or from a terminal, which asks): the lock is moved aside, and the worker carries on with the runs and checkouts the previous process left.`,
    );
  return archiveAnswered({ lock: inspection.lock, reason: inspection.reason }, options.log);
}

/** Archives a lock that cannot tell, as the person starting the worker
 * chose (its question, or `--archive-workspace-lock`). */
export function archiveAnswered(question: WorkspaceLockQuestion, log: (line: string) => void) {
  return archiveFound(question.lock, `(${question.lock.path})`, `as asked: it ${question.reason}`, log);
}

async function archiveFound(lock: FoundWorkspaceLock, which: string, why: string, log: (line: string) => void) {
  const archivedTo = await archiveWorkspaceLock(lock);
  log(`archived the workspace lock ${which} to ${archivedTo}, ${why}. The runs, blocked checkouts and unknown outcomes it left stay recorded and carry over, as after an update`);
  return { archivedTo };
}

/** Why another process's lock refuses `WorkspaceAuthority.open`, which takes
 * the lock with an exclusive create: a start that raced this one. */
export async function lockBusyMessage(authorityRoot: string): Promise<string> {
  const inspection = await inspectWorkspaceLock(authorityRoot).catch(() => null);
  if (!inspection || inspection.state === "absent") return "This worker's workspace lock exists: another worker process opened this root. Nothing was changed.";
  if (inspection.state === "unverified") return `This worker's workspace lock (${inspection.lock.path}) exists: it ${inspection.reason}. Nothing was changed.`;
  return `This worker's workspace lock (${inspection.lock.path}) is held by ${describeLockHolder(inspection.lock)}${inspection.state === "stale" ? ` (stale: ${inspection.reason}; the next start archives it)` : ""}. Nothing was changed.`;
}
