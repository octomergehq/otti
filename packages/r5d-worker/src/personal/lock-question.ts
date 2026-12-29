import { execFile } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { ARCHIVE_WORKSPACE_LOCK_OPTION, archiveAnswered, unverifiedWorkspaceLocks, WorkspaceLockDeclined } from "../runtime/workspace/lock";
import { WORKER_LOG } from "../log-prefix";
import { procPids } from "../process-tree";
import { windowsProcess, windowsProcessIds } from "@ricsam/r5d-api/windows-native";

const run = promisify(execFile);

/** Whether the person who started this worker can answer a question: its
 * input and its log are a terminal. Under systemd or launchd, and in a
 * container started without one, nobody can. */
export function canAskInTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** One line from the terminal, in its own line editing; null at the end of
 * its input or a stop. */
function readAnswer(prompt: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    const lines = createInterface({ input: process.stdin, terminal: false });
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", stop);
      lines.close();
      // Nothing else reads the terminal: it must not keep the process alive.
      process.stdin.pause();
      resolve(value);
    };
    const stop = () => finish(null);
    signal.addEventListener("abort", stop, { once: true });
    lines.once("line", (line) => finish(line));
    lines.once("close", () => finish(null));
    process.stderr.write(prompt);
  });
}

/** The r5d-worker and keeper processes of this user outside this start (its
 * own process group, the launcher and life vest that run it, and whatever
 * started those, such as a terminal's `script`): what may still hold the lock,
 * or keep the runs the worker that took it started. */
async function otherWorkerProcesses(): Promise<Array<{ pid: number; command: string }>> {
  const relevant = (command: string) => /r5d-worker|otti-worker|keeper-main/.test(command);
  const uid = process.getuid?.();
  const all = new Map<number, { pid: number; ppid: number; pgid: number; command: string }>();
  try {
    if (process.platform === "win32") {
      for (const pid of windowsProcessIds()) {
        try {
          const found = windowsProcess(pid, { commandLine: true, parent: true });
          // Windows has no process groups: each is its own.
          if (found?.running) all.set(pid, { pid, ppid: found.parentPid ?? 0, pgid: pid, command: found.commandLine ?? "" });
        } catch {
          // Another user's, or the system's.
        }
      }
    } else if (process.platform === "linux") {
      // Without PID 1 (`procPids`): it is this start's own launcher (an
      // ancestor, left out anyway), a Pod's pause process, or the launcher of
      // a worker whose life vest and worker are listed.
      for (const pid of procPids()) {
        try {
          if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;
          const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
          all.set(pid, { pid, ppid: Number(fields[1]), pgid: Number(fields[2]), command });
        } catch {
          // Exited while being listed.
        }
      }
    } else {
      const { stdout } = await run("/bin/ps", ["-A", "-ww", "-o", "uid=,pid=,ppid=,pgid=,command="], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
      for (const line of stdout.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!match || Number(match[1]) !== uid) continue;
        all.set(Number(match[2]), { pid: Number(match[2]), ppid: Number(match[3]), pgid: Number(match[4]), command: match[5]!.trim() });
      }
    }
  } catch {
    return [];
  }
  const ancestors = new Set<number>();
  for (let pid: number | undefined = process.pid; pid && !ancestors.has(pid); pid = all.get(pid)?.ppid) ancestors.add(pid);
  const own = all.get(process.pid)?.pgid;
  return [...all.values()]
    .filter((entry) => relevant(entry.command) && !ancestors.has(entry.pid) && entry.pgid !== own)
    .map(({ pid, command }) => ({ pid, command }));
}

/**
 * Before a worker with a workspace registers: each of its workspace
 * locks that cannot tell whether the process that took it still runs (one
 * from an older release, which recorded no process) is described in the
 * terminal, with the r5d-worker processes of this user that run now, and the
 * person chooses: archive it and start, or exit and keep it
 * (`WorkspaceLockDeclined`, which stops the life vest too). Nothing is asked
 * where nobody can answer (`canAskInTerminal`): such a start refuses and
 * names `--archive-workspace-lock`. A stop ends the question; the caller
 * notices it.
 */
export async function askAboutWorkspaceLocks(stateDirectory: string, signal: AbortSignal, log: (line: string) => void): Promise<void> {
  for (const question of await unverifiedWorkspaceLocks(stateDirectory)) {
    const others = await otherWorkerProcesses();
    process.stderr.write(
      [
        "",
        `${WORKER_LOG} This worker's workspace lock ${question.lock.path} ${question.reason}, so this start cannot tell whether the worker that took it still runs.`,
        others.length
          ? `${WORKER_LOG} Worker processes of this user that run now, besides this start:\n${others.slice(0, 10).map((entry) => `  PID ${entry.pid}: ${entry.command.slice(0, 200)}`).join("\n")}${others.length > 10 ? `\n  … and ${others.length - 10} more` : ""}`
          : `${WORKER_LOG} No other worker process of this user runs now.`,
        `${WORKER_LOG} If none of them is a worker with this worker's --root and label, archive the lock: it is moved aside, and this worker carries on with the runs and checkouts the previous process left, as after an update.`,
        `${WORKER_LOG} Starts without a terminal (systemd, a container) take ${ARCHIVE_WORKSPACE_LOCK_OPTION} instead.`,
        "",
      ].join("\n"),
    );
    for (;;) {
      const answer = await readAnswer("Archive the lock and start (a), or exit and keep it (e)? ", signal);
      if (signal.aborted) return;
      const choice = answer?.trim().toLowerCase();
      if (choice === "a" || choice === "archive") {
        await archiveAnswered(question, log);
        break;
      }
      if (answer === null || choice === "e" || choice === "exit") throw new WorkspaceLockDeclined(question.lock.path);
    }
  }
}
