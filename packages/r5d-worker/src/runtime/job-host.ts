/**
 * The job host of a native Windows remote's run (`windows-jobs.ts`): the
 * run's process, which the keeper starts detached (no console, a process
 * group of its own) with the run's environment and pipes.
 *
 *     <bun> job-host.<ext> <base64url of {"job": "<name>", "argv": ["<program>", …], "cwd"?: "<directory>", "verbatim"?: true}>
 *
 * The command runs in `cwd`. The host itself stays in the keeper's directory:
 * Bun reads the `.env` files and the `bunfig.toml` of the directory it starts
 * in, so a project's would reach each command's environment, and a broken
 * one, or one that preloads what isn't installed yet, would let none start.
 *
 * It joins the run's job, then starts the command hidden, with its own stdio
 * (the keeper's pipes) inherited, so every process the command starts is in
 * the job from its first instruction; a console program gets a hidden console
 * of its own, which the console programs it starts share, and through which
 * the keeper sends the run's process group Ctrl+Break. `verbatim` (cmd,
 * `shell-command.ts`): the program's command line is `argv` joined as it is
 * written, which cmd reads by its own rules, instead of quoted argument by
 * argument. It ends with the command's exit code, all 32 bits of it
 * (`ExitProcess`): Bun reports a child's exit code and keeps
 * `process.exit`'s to 8 bits on Windows. It writes nothing of its own but one
 * line on stderr when it cannot start the command: 120 when it could not
 * join the job, 127 when the program does not exist, 126 when it could not
 * be started otherwise.
 */
import { spawn } from "node:child_process";
import {
  JOB_OBJECT_ASSIGN_PROCESS,
  loadWindowsNative,
  windowsExitCode,
  windowsExitProcess,
  windowsJoinJob,
  windowsNativeProblem,
  windowsOpenJob,
  windowsOpenProcess,
  type WindowsHandle,
} from "@ricsam/r5d-api/windows-native";

export const JOB_HOST_JOIN_FAILED = 120;
export const JOB_HOST_NOT_EXECUTABLE = 126;
export const JOB_HOST_NOT_FOUND = 127;

/** The argument the keeper starts a host with. */
export function jobHostArgument(job: string, argv: readonly string[], { cwd, verbatim }: { cwd?: string; verbatim?: boolean } = {}): string {
  return Buffer.from(JSON.stringify({ job, argv, ...(cwd !== undefined ? { cwd } : {}), ...(verbatim ? { verbatim: true } : {}) })).toString("base64url");
}

function say(line: string) {
  try {
    process.stderr.write(`otti job host: ${line}\n`);
  } catch {
    // The keeper's pipe may be gone.
  }
}

function end(code: number): never {
  // Without the Windows API, Bun's exit is all there is (its low 8 bits).
  if (!windowsNativeProblem()) windowsExitProcess(code);
  process.exit(code & 0xff);
}

async function main() {
  let spec: { job: string; argv: string[]; cwd?: string; verbatim?: boolean };
  try {
    spec = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString("utf8"));
    if (typeof spec.job !== "string" || !Array.isArray(spec.argv) || !spec.argv.length || spec.argv.some((value) => typeof value !== "string") || (spec.cwd !== undefined && typeof spec.cwd !== "string") || (spec.verbatim !== undefined && spec.verbatim !== true)) throw new Error("bad");
  } catch {
    say("usage: job-host <base64url of {job, argv, cwd?, verbatim?}>");
    end(2);
  }
  if (process.platform !== "win32" || !(await loadWindowsNative())) {
    say(`no Windows API here: ${windowsNativeProblem()}`);
    end(JOB_HOST_JOIN_FAILED);
  }
  // The handle stays open while the host runs, which keeps the job's name
  // for a keeper that restarts meanwhile.
  let job: WindowsHandle | null;
  try {
    job = windowsOpenJob(spec.job, JOB_OBJECT_ASSIGN_PROCESS);
    if (!job) throw new Error("it does not exist");
    windowsJoinJob(job);
  } catch (error) {
    say(`could not join the run's job ${spec.job} (${error instanceof Error ? error.message : String(error)})`);
    end(JOB_HOST_JOIN_FAILED);
  }
  const [program, ...args] = spec.argv;
  const child = spawn(program!, args, { stdio: "inherit", windowsHide: true, ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}), ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}) });
  // Opened before anything else runs: Bun holds the child's process until its
  // exit event, so this handle reads its exit code whenever it exits.
  let handle: WindowsHandle | null = null;
  try {
    if (child.pid) handle = windowsOpenProcess(child.pid);
  } catch {
    // Then Bun's exit code, its low 8 bits, is all there is.
  }
  child.once("error", (error: NodeJS.ErrnoException) => {
    say(`could not start ${program} (${error.code ?? error.message})`);
    end(error.code === "ENOENT" ? JOB_HOST_NOT_FOUND : JOB_HOST_NOT_EXECUTABLE);
  });
  child.once("exit", (code) => {
    let full: number | null = null;
    try {
      if (handle) full = windowsExitCode(handle) ?? 259;
    } catch {
      // As below.
    }
    end(full ?? code ?? 1);
  });
}

if (import.meta.main) void main();
