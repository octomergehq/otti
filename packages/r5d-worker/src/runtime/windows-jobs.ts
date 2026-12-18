/**
 * How a native Windows remote's keeper runs a command and ends it: each run
 * in a job object of its own, which holds every process the command starts,
 * as a POSIX session does on Linux.
 *
 * - The job is named `Local\otti-run-<installation>-<run>` (hashes), so a
 *   keeper that restarts finds it again by its name, and only this account
 *   and SYSTEM may open it. It has no kill-on-close: a run outlives its
 *   keeper's handle, as it outlives a keeper restart on POSIX.
 * - The run's process is the job host (`job-host.ts`), a Bun script the keeper
 *   starts detached (no console, a process group of its own). It joins the
 *   job and then starts the command, hidden, with the keeper's pipes as its
 *   stdio, so every descendant is in the job from its first instruction, and
 *   exits with the command's exit code, all 32 bits of it.
 * - Ending a run: Ctrl+Break to the run's process group (the host's), sent
 *   through the run's console; whatever still runs after the grace period
 *   ends with `TerminateJobObject`, and the job's process list confirms that
 *   nothing is left. The keeper is never in that process group: a break to a
 *   group it belongs to ends the keeper too (measured).
 * - A terminal runs in a job of its own the same way: its job host starts
 *   the PTY helper (`pty-host.mjs`), and a hang-up through the helper, which
 *   closes the pseudo console, takes the Ctrl+Break's place.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  JOB_OBJECT_QUERY,
  JOB_OBJECT_TERMINATE,
  windowsBreakProcessGroup,
  windowsCloseHandle,
  windowsCreateJob,
  windowsJobProcessIds,
  windowsOpenJob,
  windowsProcess,
  windowsTerminateJob,
  type WindowsHandle,
} from "@ricsam/r5d-api/windows-native";
import type { LeftoverProcess } from "../process-tree";

/** The job host ships in the same form as this module: `.ts` from source,
 * `.mjs` in the package. */
export const JOB_HOST_ENTRYPOINT = fileURLToPath(new URL(`./job-host${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));
/** The exit code of the processes `TerminateJobObject` ends, as Windows' own
 * forced stops (Task Manager's End task, `taskkill /F`) leave them. */
export const JOB_TERMINATED_EXIT_CODE = 1;
const SETTLE_POLL_MS = 50;
/** How long a command's console host (`conhost.exe`) may outlast the
 * command: it ends by itself once no process uses its console. */
const CONSOLE_HOST_SETTLE_MS = 500;
const LEFTOVER_SAMPLE = 10;
const LEFTOVER_COMMAND_CHARS = 200;

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The job of run `operationId` of installation `installationId`. */
export function windowsRunJobName(installationId: string, operationId: string): string {
  return `Local\\otti-run-${hash(installationId).slice(0, 16)}-${hash(operationId).slice(0, 32)}`;
}

/** A run's job, held open by the keeper while the run lives. */
export type RunJob = { name: string; handle: WindowsHandle };

/** Creates a run's job; refuses a name that exists (`windowsCreateJob`). */
export function createRunJob(installationId: string, operationId: string): RunJob {
  const name = windowsRunJobName(installationId, operationId);
  return { name, handle: windowsCreateJob(name) };
}

/** The job of a run a previous keeper started, by its name; null when it is
 * gone (its processes ended and nothing holds it). */
export function reopenRunJob(installationId: string, operationId: string): RunJob | null {
  const name = windowsRunJobName(installationId, operationId);
  const handle = windowsOpenJob(name, JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE);
  return handle ? { name, handle } : null;
}

export function closeRunJob(job: RunJob): void {
  windowsCloseHandle(job.handle);
}

/** The processes the job holds now. */
export function runJobProcesses(job: RunJob): number[] {
  return windowsJobProcessIds(job.handle);
}

/** What a process is, for a receipt and for telling a command's console host
 * from the processes it started: its executable and command line, where this
 * account may read them. */
function describe(pid: number): { image: string | null; command: string } {
  try {
    const found = windowsProcess(pid, { image: true, commandLine: true });
    if (found) return { image: found.image ?? null, command: found.commandLine || found.image || `PID ${pid}` };
  } catch {
    // Exited meanwhile, or not ours to read.
  }
  return { image: null, command: `PID ${pid}` };
}
const consoleHost = (image: string | null) => !!image && /\\conhost\.exe$/i.test(image);

async function settle(job: RunJob, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const members = runJobProcesses(job);
    if (!members.length || Date.now() >= deadline) return members;
    await delay(Math.min(SETTLE_POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/** How a run's job was ended: the processes the command left running when it
 * had exited by itself (not its own console host), as a receipt names them. */
export type JobTermination = { leftovers: { count: number; processes: LeftoverProcess[] } };

/**
 * Ends every process of a run's job: Ctrl+Break to the run's process group
 * (`hostPid`'s, which every console program the command starts shares), sent
 * through a console of the job's processes; after `graceMs`, or at once when
 * no process of the job has a console, `TerminateJobObject`; then the job is
 * listed again until it is empty, at most `forceKillWaitMs`. Throws when
 * processes remain. `exitedByItself`: the command (the host) had exited, so
 * what is left is what it left running; its console host outlasts it by a
 * moment on its own, and is no leftover. `polite`, when it answers true,
 * asks the run to end instead of the Ctrl+Break: a terminal is hung up
 * through its helper, which closes its pseudo console (`pty-host.mjs`).
 */
export async function terminateRunJob(
  job: RunJob,
  options: { hostPid: number; graceMs: number; forceKillWaitMs: number; exitedByItself: boolean; polite?: () => boolean },
): Promise<JobTermination> {
  const images = new Map<number, string | null>();
  const imageOf = (pid: number) => {
    if (!images.has(pid)) images.set(pid, describe(pid).image);
    return images.get(pid)!;
  };
  let members = runJobProcesses(job);
  if (options.exitedByItself && members.length) members = await settle(job, CONSOLE_HOST_SETTLE_MS);
  const programs = members.filter((pid) => pid !== options.hostPid && !consoleHost(imageOf(pid)));
  const left = options.exitedByItself ? programs : [];
  const leftovers = {
    count: left.length,
    processes: left.slice(0, LEFTOVER_SAMPLE).map((pid) => {
      const command = describe(pid).command;
      return { pid, command: command.length > LEFTOVER_COMMAND_CHARS ? `${command.slice(0, LEFTOVER_COMMAND_CHARS - 1)}…` : command };
    }),
  };
  if (!members.length) return { leftovers };
  // Only a console host left (or a host without a console of its own): no
  // program to ask, so nothing waits for the grace period.
  if (programs.length && (options.polite?.() || windowsBreakProcessGroup(programs, options.hostPid) !== null)) {
    members = await settle(job, options.graceMs);
    if (!members.length) return { leftovers };
  }
  windowsTerminateJob(job.handle, JOB_TERMINATED_EXIT_CODE);
  members = await settle(job, options.forceKillWaitMs);
  if (members.length) throw new Error(`Job ${job.name} still held ${members.length} processes after TerminateJobObject`);
  return { leftovers };
}

/** Whether a run's job still holds a process. */
export function runJobActive(job: RunJob): boolean {
  return runJobProcesses(job).length > 0;
}
