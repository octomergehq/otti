/**
 * Where agents' commands look for programs: Octomerge's own folder, then
 * wherever the person's own terminal looks.
 *
 * The worker itself need not have a terminal's search path (`PATH`): a service
 * manager or an app starts it with a short one, and what Homebrew, Bun or nvm
 * add to it is in the startup files of the person's shell. So the worker asks
 * that shell once, when it starts: it runs the login shell as a new terminal
 * window does, with its startup files, and has it print its search path.
 *
 * - **The worker doesn't wait for it.** It connects and takes work meanwhile.
 *   A command that starts before the shell answered waits for the answer, until
 *   COMMAND_WAIT_MS after the worker's start at most: startup files take
 *   seconds on a busy machine. The shell has SHELL_ANSWER_MS.
 * - **Its startup files may do anything.** The shell runs without a terminal
 *   and without input, so it can't ask for anything, in a session of its own,
 *   which ends with the answer or without one. What it prints is read for the
 *   answer alone, up to SHELL_OUTPUT_MAX of it.
 * - **Only the search path is taken over.** The shell's other variables may
 *   hold secrets, and so may what it prints: neither leaves this file, also
 *   not for the log.
 * - **Without an answer**, or until it comes, agents' commands look where the
 *   shell said at an earlier start of the worker (`search-path.json`). One that
 *   never answered leaves them the worker's own search path and the folders
 *   the usual installers use (`usualDirectories`).
 *
 * On Windows every program has the computer's own search path, `Path`, and
 * agents' commands keep the one the worker or remote started with.
 */
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { z } from "zod";
import type { WorkerShell, WorkerTools } from "@ricsam/r5d-api/client-identity";
import { environmentName, hostEnvironment } from "../runtime/host-environment";
import { executableFile } from "../runtime/shell-command";
import { readPrivateJson } from "../runtime/storage";
import { durableJson } from "../runtime/workspace/files";
import { terminateProcessSession } from "../process-tree";
import { loginShell } from "./shell";

/** How long the shell may take to answer. */
const SHELL_ANSWER_MS = 60_000;
/** How long after the worker's start a command still waits for the answer. */
const COMMAND_WAIT_MS = 5_000;
/** How many characters the shell may print before it answers. */
const SHELL_OUTPUT_MAX = 16 * 1024 * 1024;
/** How many of the last ones are kept, which the answer has to fit in. */
const SHELL_OUTPUT_KEPT = 256 * 1024;
/** How long the shell has to exit by itself once it answered, and once it was
 * hung up on, before it is killed. */
const SHELL_EXIT_MS = 2_000;
/** How long the output of a shell that exited may still arrive. */
const SHELL_OUTPUT_GRACE_MS = 250;

/** Where agents' commands found programs before they looked where the person's
 * terminal does: what a startup file leaves out of these they still find. */
const SYSTEM_DIRECTORIES = ["/usr/local/bin", "/usr/bin", "/bin"];

/** Which shell was asked for its search path, and whether it gave it. */
export type SearchPathReport = NonNullable<WorkerTools["searchPath"]>;

export type AgentSearchPath = {
  /** The search path of a command that starts now, as the variable its
   * environment has it in, after `own`: Octomerge's own folder, for the
   * commands that get it. Empty on Windows without `own`: the command keeps
   * the remote's. */
  environment(own?: string): Promise<Record<string, string>>;
  /** Where commands look from the moment the shell answered or was given up
   * on, without Octomerge's own folder. No directories and no report on
   * Windows. */
  settled: Promise<{ directories: readonly string[]; report?: SearchPathReport }>;
};

/** The folders of a search path, each once, in order. A relative one (`.`,
 * `node_modules/.bin`, an empty entry) is left out: it is another folder in
 * every checkout, whose files would then run by name. */
export function searchDirectories(searchPath: string): string[] {
  const directories = searchPath.split(":").filter((entry) => entry.startsWith("/") && !/[\u0000-\u001f\u007f]/.test(entry));
  return [...new Set(directories.map((entry) => entry.replace(/\/+$/, "") || "/"))];
}

/** The worker's own folders: those of the terminal, service or container it
 * was started in. The Node.js and Bun that the desktop app keeps for the
 * programs it starts, in its data folder or in WSL in `programs`, are left
 * out: a terminal doesn't find them. */
function ownDirectories(): string[] {
  return searchDirectories(hostEnvironment().PATH ?? "").filter((directory) => !/\/Otti Desktop(?: \([^/]*\))?\/runtime\/|\/otti-desktop\/programs\//.test(directory));
}

/** Where the usual installers put programs on this system. */
export function usualDirectories(platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string[] {
  const mac = platform === "darwin";
  return [
    ...[
      ".local/bin", "bin", ".bun/bin", ".deno/bin", ".cargo/bin", "go/bin", ".volta/bin", ".asdf/shims", ".local/share/mise/shims", ".pyenv/shims", ".rbenv/shims",
      ...(mac ? ["Library/pnpm", ".docker/bin", ".orbstack/bin"] : [".local/share/pnpm"]),
    ].map((directory) => path.posix.join(home, directory)),
    ...(mac ? ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/opt/local/bin", "/opt/local/sbin"] : ["/home/linuxbrew/.linuxbrew/bin", "/home/linuxbrew/.linuxbrew/sbin", "/snap/bin"]),
    "/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/usr/sbin", "/bin", "/sbin",
  ];
}

/** The shell of the person's terminal: their login shell, fish for example,
 * which the worker itself doesn't run commands in. Where that is none of a
 * person's (a service account's `nologin`) or plain sh, the worker's own. */
function terminalShell(worker: WorkerShell): string {
  const login = loginShell();
  return login?.startsWith("/") && !["sh", "nologin", "false"].includes(path.basename(login)) && executableFile(login) ? login : worker.path;
}

/** What macOS gives the shell of a new terminal window, besides its PATH. */
const MAC_LOGIN_VARIABLES = /^(?:HOME|USER|LOGNAME|TMPDIR|LANG|LC_[A-Z]+|SSH_AUTH_SOCK|__CF_USER_TEXT_ENCODING)$/;
const MAC_LOGIN_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** The environment a terminal's shell starts with. On a Mac each window logs
 * in afresh. With what the worker inherited from an earlier shell instead,
 * startup files that add a folder only where it is missing would leave it
 * behind the system's own, which macOS moves to the front at each login, and
 * agents would find other programs than the person does. On Linux a terminal
 * inherits the environment of the session, service or container it is in. */
function terminalEnvironment(shell: string): Record<string, string> {
  const own = hostEnvironment(), mac = process.platform === "darwin";
  const env = mac ? Object.fromEntries(Object.entries(own).filter(([name]) => MAC_LOGIN_VARIABLES.test(name))) : own;
  return {
    ...env,
    PATH: mac ? MAC_LOGIN_PATH : ownDirectories().join(":"),
    SHELL: shell,
    // Some startup files end early for a terminal that can only show text.
    TERM: !env.TERM || env.TERM === "dumb" ? "xterm-256color" : env.TERM,
    // Oh My Zsh would look for its own updates first.
    DISABLE_AUTO_UPDATE: "true",
  };
}

type ShellAnswer = { directories: string[] } | { failure: string };

/**
 * Asks `shell` for its search path. `/bin/sh` prints it, since every shell can
 * run that whatever its own language is, between two marks that nothing else
 * it prints holds. Never rejects.
 */
export function readShellSearchPath(shell: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ShellAnswer> {
  const { signal, timeoutMs = SHELL_ANSWER_MS } = options;
  const mark = randomBytes(12).toString("hex");
  const command = `/bin/sh -c 'printf %s "${mark}[$PATH]${mark}"'`;
  // csh is a login shell only without a command to run.
  const args = /^t?csh$/.test(path.basename(shell)) ? ["-i", "-c", command] : ["-i", "-l", "-c", command];
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ failure: "the worker stopped" });
    const home = os.homedir();
    let child: ChildProcess;
    try {
      child = spawn(shell, args, { cwd: existsSync(home) ? home : "/", env: terminalEnvironment(shell), stdio: ["ignore", "pipe", "ignore"], detached: true });
    } catch (error) {
      return resolve({ failure: `it could not be run (${(error as NodeJS.ErrnoException).code ?? String(error)})` });
    }
    let output = "", printed = 0, settled = false, exited = false, ending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const after = (ms: number, run: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(run, ms);
      timer.unref?.();
    };
    /** Ends the shell, with everything its startup files left running in its
     * session, as the worker ends a terminal. */
    const end = () => {
      clearTimeout(timer);
      child.stdout?.destroy();
      if (!child.pid || ending) return;
      ending = true;
      const process_ = { pid: child.pid, exited: new Promise<number>(() => {}), kill: () => {} };
      void terminateProcessSession(process_, { signal: "SIGHUP", graceMs: SHELL_EXIT_MS, leaderExited: () => exited }).catch(() => undefined);
    };
    const settle = (answer: ShellAnswer) => {
      settled = true;
      output = "";
      signal?.removeEventListener("abort", abort);
      resolve(answer);
    };
    const giveUp = (failure: string) => {
      if (settled) return;
      settle({ failure });
      end();
    };
    function abort() {
      // The worker's process may be gone before a hangup had its effect.
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // It exited already.
      }
      giveUp("the worker stopped");
    }
    child.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      printed += chunk.length;
      output = (output + chunk).slice(-SHELL_OUTPUT_KEPT);
      const close = output.lastIndexOf(`]${mark}`), open = close < 0 ? -1 : output.lastIndexOf(`${mark}[`, close);
      const directories = open < 0 ? [] : searchDirectories(output.slice(open + mark.length + 1, close));
      if (directories.length) {
        settle({ directories });
        if (exited) end();
        else after(SHELL_EXIT_MS, end);
      } else if (printed > SHELL_OUTPUT_MAX) giveUp(`it printed more than ${SHELL_OUTPUT_MAX / 1024 / 1024} MB`);
    });
    child.once("error", (error: NodeJS.ErrnoException) => giveUp(`it could not be run (${error.code ?? error.message})`));
    child.once("exit", (code, endedBy) => {
      exited = true;
      if (settled) end();
      // What it printed last may still be on its way.
      else after(SHELL_OUTPUT_GRACE_MS, () => giveUp(endedBy ? `it was ended by ${endedBy}` : `it exited with code ${code} without it`));
    });
    after(timeoutMs, () => giveUp(`it took longer than ${Math.round(timeoutMs / 1000)} s`));
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** What a shell answered at the worker's latest start that had an answer. */
const EarlierAnswer = z.object({ shell: z.string(), path: z.string() });
function earlierAnswer(file: string, shell: string): string[] {
  try {
    const earlier = EarlierAnswer.parse(readPrivateJson(file));
    return earlier.shell === shell ? searchDirectories(earlier.path) : [];
  } catch {
    return [];
  }
}

/** Asks the person's shell where it looks, from now on, while the worker goes
 * on starting (see the top of this file). `root`: the worker's own directory,
 * which keeps the answer for its next start. `signal`: the worker's stop. */
export function startAgentSearchPath(options: { root: string; shell: WorkerShell; signal: AbortSignal; log: (line: string) => void }): AgentSearchPath {
  if (process.platform === "win32") {
    return {
      settled: Promise.resolve({ directories: [] }),
      environment: async (own) => {
        if (!own) return {};
        const env = hostEnvironment(), name = environmentName(env, "PATH", "win32") ?? "Path";
        return { [name]: [own, env[name]].filter(Boolean).join(";") };
      },
    };
  }
  const shell = terminalShell(options.shell), own = ownDirectories(), startedAt = performance.now();
  const file = path.join(options.root, "search-path.json"), earlier = earlierAnswer(file, shell);
  const withOwn = (answer: readonly string[]) => [...new Set(answer.length ? [...answer, ...own, ...SYSTEM_DIRECTORIES] : [...own, ...usualDirectories()])];
  let directories = withOwn(earlier);
  const settled = readShellSearchPath(shell, { signal: options.signal }).then((answer) => {
    const read = "directories" in answer, took = performance.now() - startedAt;
    if (read) {
      directories = withOwn(answer.directories);
      const found = answer.directories.join(":");
      // The next start does without it when it can't be written.
      if (found !== earlier.join(":")) void durableJson(file, { shell, path: found }).catch(() => undefined);
      if (took > COMMAND_WAIT_MS) options.log(`${shell} took ${Math.round(took / 1000)} s to say where it finds programs: agents' commands look there from now on`);
    } else if (!options.signal.aborted)
      options.log(`${shell} didn't say where it finds programs (${answer.failure}), perhaps because of its startup files: agents' commands look ${earlier.length ? "where it did at an earlier start" : "in the usual folders"} until the worker starts again and asks it again`);
    return { directories, report: { shell, read } };
  });
  const patience = new Promise<void>((resolve) => setTimeout(resolve, COMMAND_WAIT_MS).unref?.());
  return {
    settled,
    environment: async (cliDirectory) => {
      await Promise.race([settled, patience]);
      return { PATH: [...new Set([...(cliDirectory ? [cliDirectory] : []), ...directories])].join(":") };
    },
  };
}
