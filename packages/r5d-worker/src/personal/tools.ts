/**
 * The tools a worker reports: the git, Node.js and Bun that agents'
 * commands run, and whether Docker works for the worker's user, so that
 * Settings, the onboarding and the account instructions it drafts say which
 * worker has what.
 *
 * "Found" means found where agents' commands look: on the search path of the
 * person's own shell (search-path.ts), not on the worker's own.
 *
 * The check is cheap and bounded: each probe is a `--version` (or `docker
 * version`) of an absolute path, run in parallel, in a session of its own with
 * stdin closed, killed with its process group after TOOL_PROBE_TIMEOUT_MS, and
 * read up to PROBE_OUTPUT_BYTES. It runs in the background when the worker
 * starts, once that search path is known, and again after a reconnect, at most
 * every TOOL_RECHECK_INTERVAL_MS; nothing waits for it.
 */
import path from "node:path";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import type { WorkerTools } from "@ricsam/r5d-api/client-identity";
import { hostEnvironment } from "../runtime/host-environment";
import { executableFile, findGitBash, findWindowsProgram } from "../runtime/shell-command";
import { searchDirectories, type AgentSearchPath } from "./search-path";

/** How long one probe may take: a tool that answers later counts as not
 * found, and Docker as not responding. */
export const TOOL_PROBE_TIMEOUT_MS = 5_000;
/** After a reconnect the worker checks again, at most this often. */
export const TOOL_RECHECK_INTERVAL_MS = 5 * 60_000;
/** What is kept of each output stream of a probe; the rest is discarded. */
const PROBE_OUTPUT_BYTES = 4096;
/** How long a probe's output may stay open after its process exited: a
 * process it left behind (a docker CLI plugin, an ssh helper) can hold the
 * pipes, and is then killed with its group instead of being waited for. */
const PROBE_EXIT_GRACE_MS = 250;
const DOCKER_DETAIL_CHARS = 200;

export type ToolProbeResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError: string | null };

/** Runs `file args` once, bounded: in a session and process group of its own
 * (so nothing it starts, such as an ssh of a remote Docker host, can prompt on
 * the worker's terminal), with stdin closed, killed with its group after
 * `timeoutMs` or when `signal` aborts, and with each stream read up to
 * PROBE_OUTPUT_BYTES. It resolves at the deadline whether or not the killed
 * group has closed its streams, and PROBE_EXIT_GRACE_MS after the process
 * exited when something it started still holds them. Never rejects. */
export function runToolProbe(file: string, args: readonly string[], options: { env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }): Promise<ToolProbeResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) return resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: "aborted" });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const sizes = { stdout: 0, stderr: 0 };
    let child: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
    const finish = (result: Omit<ToolProbeResult, "stdout" | "stderr">) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      options.signal?.removeEventListener("abort", abort);
      resolve({ ...result, stdout: text(stdout), stderr: text(stderr) });
    };
    const kill = () => {
      const pid = child?.pid;
      try {
        // Windows has no process groups to signal: the probe itself ends.
        if (pid && process.platform !== "win32") process.kill(-pid, "SIGKILL");
        else child?.kill("SIGKILL");
      } catch {
        try {
          child?.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    function abort() {
      kill();
      finish({ code: null, timedOut: false, spawnError: "aborted" });
    }
    const collect = (name: "stdout" | "stderr", chunks: Buffer[]) => (chunk: Buffer) => {
      const room = PROBE_OUTPUT_BYTES - sizes[name];
      if (room <= 0) return;
      chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      sizes[name] += Math.min(chunk.length, room);
    };
    try {
      // On Windows a probe runs hidden, with a console of its own and no
      // window, which whatever it starts shares; it is never detached there,
      // which would leave a console program it starts to open a window.
      child = process.platform === "win32"
        ? spawn(file, [...args], { cwd: os.homedir(), env: options.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
        : spawn(file, [...args], { cwd: "/", env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      return finish({ code: null, timedOut: false, spawnError: error instanceof Error ? error.message : String(error) });
    }
    child.stdout?.on("data", collect("stdout", stdout));
    child.stderr?.on("data", collect("stderr", stderr));
    child.once("error", (error) => {
      kill();
      finish({ code: null, timedOut: false, spawnError: error.message });
    });
    // The process exited: its output follows at once, unless something it
    // started keeps the pipes open.
    child.once("exit", (code) => {
      grace = setTimeout(() => {
        kill();
        finish({ code, timedOut: false, spawnError: null });
      }, PROBE_EXIT_GRACE_MS);
    });
    child.once("close", (code) => finish({ code, timedOut: false, spawnError: null }));
    timer = setTimeout(() => {
      kill();
      finish({ code: null, timedOut: true, spawnError: null });
    }, options.timeoutMs ?? TOOL_PROBE_TIMEOUT_MS);
    options.signal?.addEventListener("abort", abort, { once: true });
  });
}

/** The program agents' commands run as `name`: the first executable file of
 * that name on `env`'s PATH (`agentProbeEnvironment`); null when there is
 * none. On Windows (a native remote), the first on the host's Path by PATHEXT
 * (`findWindowsProgram`), where agents' commands look too; for git, Git for
 * Windows' own beside Git Bash's, which puts it on the search path of every
 * command it runs. */
export function agentCommand(name: string, env: Record<string, string>, executable: (file: string) => boolean = executableFile): string | null {
  if (process.platform === "win32") {
    const found = findWindowsProgram(name, env, executable);
    if (found) return found;
    if (name !== "git") return null;
    const bash = findGitBash(env, executable);
    const git = bash ? path.win32.join(path.win32.dirname(bash), "git.exe") : null;
    return git && executable(git) ? git : null;
  }
  for (const directory of searchDirectories(env.PATH ?? "")) {
    const file = path.join(directory, name);
    if (executable(file)) return file;
  }
  return null;
}

const VERSION = /\d+(?:\.\d+)+(?:[-+][0-9A-Za-z][0-9A-Za-z.+-]*)?/;
/** The version in the first line a tool printed: `git version 2.39.5 (Apple
 * Git-154)` is `2.39.5`, Node's `v22.11.0` is `22.11.0`. Null when the line
 * names none, or one longer than the identity takes. */
export function toolVersion(output: string): string | null {
  const line = output.split(/\r?\n/).find((candidate) => candidate.trim()) ?? "";
  const version = VERSION.exec(line)?.[0];
  return version && version.length <= 64 ? version : null;
}

/** The environment of an agent's command, as far as finding and running a
 * tool goes: the worker's own (HOME, DOCKER_HOST, DOCKER_CONTEXT…) with the
 * agents' PATH; on Windows the host's own Path, which agents' commands keep. */
export function agentProbeEnvironment(directories: readonly string[]): Record<string, string> {
  if (process.platform === "win32") return hostEnvironment();
  return { ...hostEnvironment(), PATH: directories.join(":") };
}

type ProbeOptions = { env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal };

/** On a Mac, `/usr/bin/git` without Xcode or its Command Line Tools is a stub
 * that opens a dialog asking to install them: it is run only when the active
 * developer directory has a Git. */
async function macGitStubWithoutTools(file: string, options: ProbeOptions): Promise<boolean> {
  if (process.platform !== "darwin" || file !== "/usr/bin/git") return false;
  const developer = await runToolProbe("/usr/bin/xcode-select", ["-p"], options);
  const directory = developer.code === 0 ? developer.stdout.trim() : "";
  return !directory.startsWith("/") || !executableFile(path.join(directory, "usr", "bin", "git"));
}

/** The version of the `name` agents run; null when there is none, or it did
 * not print a version in time. */
export async function probeToolVersion(name: "git" | "node" | "bun", options: ProbeOptions): Promise<string | null> {
  const file = agentCommand(name, options.env);
  if (!file || (name === "git" && (await macGitStubWithoutTools(file, options)))) return null;
  const result = await runToolProbe(file, ["--version"], options);
  return result.code === 0 ? toolVersion(result.stdout) : null;
}

type DockerTool = WorkerTools["docker"];
type DockerReason = NonNullable<DockerTool["reason"]>;

/** Why `docker version` failed, from its error line: the socket refused this
 * user, or no daemon answers at it (stopped, Docker Desktop or OrbStack not
 * started, a socket left behind). Docker's messages are not translated. */
export function dockerFailureReason(message: string): DockerReason {
  if (/permission denied/i.test(message)) return "permission";
  if (/cannot connect to the docker daemon|is the docker daemon running|failed to connect to the docker api|connect: connection refused|connect: no such file or directory|error during connect/i.test(message))
    return "not_running";
  return "error";
}

/** docker's error as one line for the identity: its last line that is not a
 * warning (warnings and podman's notice come first), without control
 * characters or a URL's credentials, at most DOCKER_DETAIL_CHARS long. */
export function dockerErrorLine(output: string): string | null {
  const lines = output.split(/\r?\n/).map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean);
  const line = lines.filter((candidate) => !/^warning\b/i.test(candidate)).at(-1) ?? lines.at(-1);
  if (!line) return null;
  const clean = line.replace(/\/\/[^\s/@]*@/g, "//");
  if (clean.length <= DOCKER_DETAIL_CHARS) return clean;
  // Never half of a surrogate pair, which jsonb refuses.
  const cut = clean.slice(0, DOCKER_DETAIL_CHARS - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** Whether Docker works for this user as agents' commands would run it:
 * `docker version` answers with the engine's version, or why it did not. */
export async function probeDocker(options: ProbeOptions): Promise<DockerTool> {
  const file = agentCommand("docker", options.env);
  if (!file) return { state: "missing", version: null, reason: null, detail: null };
  const timeoutMs = options.timeoutMs ?? TOOL_PROBE_TIMEOUT_MS;
  const result = await runToolProbe(file, ["version", "--format", "{{.Server.Version}}"], options);
  const unusable = (reason: DockerReason, detail: string | null): DockerTool => ({ state: "unusable", version: null, reason, detail });
  if (result.timedOut) return unusable("not_responding", `docker version did not answer within ${Math.round(timeoutMs / 1000)} s`);
  if (result.spawnError) return unusable("error", dockerErrorLine(`${file} could not be run: ${result.spawnError}`));
  if (result.code === 0) return { state: "usable", version: toolVersion(result.stdout), reason: null, detail: null };
  const detail = dockerErrorLine(result.stderr) ?? dockerErrorLine(result.stdout) ?? `docker version exited with ${result.code ?? "a signal"}`;
  return unusable(dockerFailureReason(detail), detail);
}

/** One check of every tool, in parallel; null when `signal` aborted it. */
export async function detectWorkerTools(searchPath: AgentSearchPath, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<WorkerTools | null> {
  const { directories, report } = await searchPath.settled;
  const probe: ProbeOptions = { env: agentProbeEnvironment(directories), timeoutMs: options.timeoutMs, signal: options.signal };
  const [git, node, bun, docker] = await Promise.all([
    probeToolVersion("git", probe),
    probeToolVersion("node", probe),
    probeToolVersion("bun", probe),
    probeDocker(probe),
  ]);
  if (options.signal?.aborted) return null;
  return { git, node, bun, docker, ...(report ? { searchPath: report } : {}), checkedAt: new Date().toISOString() };
}

/** The worker's latest check, started at once. `current()` is undefined until
 * the first one finishes, which the identity reports as unknown. `recheck()`
 * (after a reconnect) checks again unless a check started within
 * TOOL_RECHECK_INTERVAL_MS; a check never runs twice at once, and `signal`
 * (the worker's stop) ends the one running. */
export function startWorkerToolsCheck(searchPath: AgentSearchPath, signal?: AbortSignal) {
  let current: WorkerTools | undefined;
  let running: Promise<void> | undefined;
  let startedAt = 0;
  const check = () => {
    if (running || signal?.aborted) return;
    startedAt = Date.now();
    running = detectWorkerTools(searchPath, { signal })
      .then((tools) => {
        if (tools) current = tools;
      })
      .catch(() => undefined)
      .finally(() => {
        running = undefined;
      });
  };
  check();
  return {
    current: () => current,
    recheck: () => {
      if (Date.now() - startedAt >= TOOL_RECHECK_INTERVAL_MS) check();
    },
  };
}
