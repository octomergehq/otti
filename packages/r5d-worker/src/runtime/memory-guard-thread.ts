import { parentPort } from "node:worker_threads";
import { JOB_OBJECT_TERMINATE, loadWindowsNative, windowsCloseHandle, windowsOpenJob, windowsTerminateJob } from "@ricsam/r5d-api/windows-native";
import { prepareHostMemory, readHostMemory } from "../host-memory";
import { MEMORY_STOP_GRACE_MS, memoryEndText, MemoryGuard, signalGroups, type GuardedRuns, type GuardNews } from "./memory-guard";
import { prepareRunMemory, type MeasuredRun } from "./run-memory";
import { JOB_TERMINATED_EXIT_CODE } from "./windows-jobs";

/**
 * The memory guard's thread (`memory-guard.ts`, `watchMemory`): it looks at
 * this machine's memory while an agent's command runs, and ends one when it
 * must. It writes nothing and waits for nobody: its keeper hears what it did,
 * and settles the run once it gets to run again.
 */
const keeper = parentPort!;
const tell = (news: GuardNews) => keeper.postMessage(news);
let state: GuardedRuns = { runs: [], ending: false };

/** How much longer than the grace period a job on Windows gets: its keeper
 * asks its programs to end first, through their console, which a thread of
 * the same process can't do beside it. */
const WINDOWS_EXTRA_MS = 2_000;

/** The command it ended last, until its keeper says that it is gone: what the
 * keeper sent before it knew still names it. */
let ended: { run: MeasuredRun; groups: readonly number[] } | null = null;

/** Kills what is left of a command that was ended, should its keeper not have come to it. */
function killLeft({ run, groups }: NonNullable<typeof ended>): void {
  try {
    if (!run.job) return signalGroups(groups, "SIGKILL");
    // By its name: the keeper may have closed its own handle meanwhile.
    const job = windowsOpenJob(run.job.name, JOB_OBJECT_TERMINATE);
    if (!job) return;
    try {
      windowsTerminateJob(job, JOB_TERMINATED_EXIT_CODE);
    } finally {
      windowsCloseHandle(job);
    }
  } catch {
    // The keeper says what became of the run.
  }
}

const guard = new MemoryGuard({
  read: readHostMemory,
  runs: () => state.runs.filter((run) => run.id !== ended?.run.id),
  ending: () => state.ending || ended !== null,
  end: (id, { memory, used, stopped }) => {
    const run = state.runs.find((candidate) => candidate.id === id)!, mine = (ended = { run, groups: used.groups });
    // Told first, so that the keeper knows why the command ends when it sees it exit.
    tell({ ended: id, why: memoryEndText(memory, used.bytes, stopped) });
    signalGroups(used.groups, "SIGTERM");
    setTimeout(() => {
      if (ended === mine) killLeft(mine);
    }, MEMORY_STOP_GRACE_MS + (run.job ? WINDOWS_EXTRA_MS : 0));
  },
  kill: () => {
    if (ended) killLeft(ended);
  },
  log: (log) => tell({ log }),
});

let looking: ReturnType<typeof setTimeout> | undefined;
function look(): void {
  guard.check(performance.now());
  looking = setTimeout(look, guard.nextIn(performance.now()));
}
keeper.on("message", (next: GuardedRuns) => {
  state = next;
  if (!next.ending && !next.runs.some((run) => run.id === ended?.run.id)) ended = null;
  // Nothing to look at while no command runs.
  if (next.runs.length && !looking) look();
  else if (!next.runs.length && !next.ending) {
    clearTimeout(looking);
    looking = undefined;
  }
});
// Until these are loaded, macOS and Windows tell it nothing, and it does nothing.
if (process.platform === "win32") await loadWindowsNative();
await Promise.all([prepareHostMemory(), prepareRunMemory()]);
