/**
 * The Git that runs the worker's own commands (`files.ts`), and the
 * environment in which it finds its programs.
 *
 * On macOS and Linux it is `/usr/bin/git`, whatever else is on PATH. On
 * Windows it is Git for Windows, wherever it is installed: the `git.exe` that
 * the worker's own Path finds says where it belongs (`git --exec-path`, which
 * also tells a shim of a package manager and the Git of another POSIX layer,
 * such as Cygwin's), else the usual install directories. The program itself is
 * `<Git>\mingw64\bin\git.exe` (`clangarm64` on ARM): `<Git>\cmd\git.exe` only
 * starts it, 10 ms slower. Its search path is Git's own directories, where its
 * ssh, sh and git-lfs are, and Windows' system directory.
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { environmentValue, hostEnvironment } from "../host-environment";
import { executableFile, findGitBash, findWindowsProgram } from "../shell-command";
import { WorkspaceError } from "./contracts";
import { WINDOWS } from "./host-files";

export type GitProgram = {
  file: string;
  /** What Git needs from its environment to run at all: PATH, and on Windows Windows' own variables. */
  env: Record<string, string>;
};

const POSIX_GIT: GitProgram = { file: "/usr/bin/git", env: { PATH: "/usr/bin:/bin" } };
/** What programs on Windows can't do without: without SystemRoot they have no
 * network and no encryption, and without TEMP Git writes beside its repository. */
const WINDOWS_VARIABLES = ["SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP", "ProgramData", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"];
const GIT_SYSTEMS = ["mingw64", "clangarm64", "ucrt64", "mingw32"];

/** The longest path, in bytes, that Git for Windows takes for the Git
 * directory of a checkout: it hands the path to the Git commands it starts
 * (GIT_DIR), and those refuse a longer one ("'$GIT_DIR' too big"), whatever
 * `core.longpaths` says. */
const WINDOWS_GIT_DIRECTORY_MAX = 220;
/** The name of a checkout's Git directory in its repository's `worktrees/`:
 * short on Windows, where that path must be. */
export const worktreeName = (): string => (WINDOWS ? `w-${randomBytes(4).toString("hex")}` : `worktree-${randomUUID()}`);

/** By how many bytes the Git directories of checkouts whose repositories are
 * in `repositories` are longer than Git takes: 0 when they fit. */
export function gitDirectoriesTooLongBy(repositories: string): number {
  if (!WINDOWS) return 0;
  return Math.max(0, Buffer.byteLength(path.join(repositories, randomUUID(), "worktrees", worktreeName())) - WINDOWS_GIT_DIRECTORY_MAX);
}

export const GIT_MISSING_CODE = "git_missing";
export const GIT_FOR_WINDOWS_ADVICE = "Install Git for Windows (https://gitforwindows.org, or winget install Git.Git)";

/** Git for Windows' program that belongs to the install at `root`. */
function programIn(root: string): { file: string; system: string } | null {
  for (const system of GIT_SYSTEMS) {
    const file = path.win32.join(root, system, "bin", "git.exe");
    if (executableFile(file)) return { file, system };
  }
  return null;
}

/** The install that `git` (on the worker's Path) belongs to, as it says itself. */
function rootOf(git: string, env: Record<string, string>): string | null {
  const said = spawnSync(git, ["--exec-path"], { env, encoding: "utf8", timeout: 10_000, windowsHide: true });
  const match = said.status === 0 ? /^(.+)\/(?:mingw64|clangarm64|ucrt64|mingw32)\/libexec\/git-core\/?$/.exec(said.stdout.trim().replaceAll("\\", "/")) : null;
  return match && path.win32.isAbsolute(match[1]!) ? path.win32.normalize(match[1]!) : null;
}

function findGitForWindows(): GitProgram | null {
  const env = hostEnvironment();
  const roots: string[] = [];
  const git = findWindowsProgram("git.exe", env);
  const own = git ? rootOf(git, env) : null;
  if (own) roots.push(own);
  const bash = findGitBash(env);
  if (bash) roots.push(path.win32.resolve(path.win32.dirname(bash), ".."));
  for (const variable of ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]) {
    const value = environmentValue(env, variable, "win32");
    if (value) roots.push(path.win32.join(value, "Git"));
  }
  const local = environmentValue(env, "LOCALAPPDATA", "win32");
  if (local) roots.push(path.win32.join(local, "Programs", "Git"));
  for (const root of roots) {
    const program = programIn(root);
    if (!program) continue;
    const variables: Record<string, string> = {};
    for (const name of WINDOWS_VARIABLES) {
      const value = environmentValue(env, name, "win32");
      if (value !== undefined) variables[name] = value;
    }
    const system = path.win32.join(variables.SystemRoot ?? "C:\\Windows", "System32");
    return { file: program.file, env: { ...variables, PATH: [path.win32.join(root, program.system, "bin"), path.win32.join(root, "usr", "bin"), system].join(";") } };
  }
  return null;
}

let found: GitProgram | null = null;

/** The worker's Git. On Windows, refuses (`git_missing`, with what to install)
 * where there is no Git for Windows; one installed later is found the next time. */
export function gitProgram(): GitProgram {
  if (!WINDOWS) return POSIX_GIT;
  found ??= findGitForWindows();
  if (!found) throw new WorkspaceError(GIT_MISSING_CODE, `This worker found no Git for Windows, which a worker with a workspace needs. ${GIT_FOR_WINDOWS_ADVICE}, then try again`, true);
  return found;
}

/** The worker's Git, for a message. */
export function gitProgramName(): string {
  try {
    return gitProgram().file;
  } catch {
    return "Git for Windows";
  }
}

/** `env` with `directory` first on the search path of the worker's Git. */
export function gitPathWith(directory: string): string {
  return `${directory}${WINDOWS ? ";" : ":"}${gitProgram().env.PATH!}`;
}
