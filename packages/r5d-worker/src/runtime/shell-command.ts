import { accessSync, constants, lstatSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { shellCommandProblem, shellName, type ShellName } from "@ricsam/r5d-api/client-identity";
import { isWindowsAbsolutePath } from "@ricsam/r5d-api/host-paths";
import { environmentName, environmentValue, mergeEnvironment } from "./host-environment";
import { ExecutorError } from "./protocol";

/** An app execution alias: what a Store or winget install puts in
 * `%LOCALAPPDATA%\Microsoft\WindowsApps` for its program, such as
 * `pwsh.exe`. A reparse point that only CreateProcess follows: stat
 * refuses it (EACCES), lstat sees a link, and readlink names the app's own
 * program in `C:\Program Files\WindowsApps`, which the user may not open. */
function appExecutionAlias(file: string) {
  try {
    return /\\WindowsApps\\(?:[^\\]+\\)?[^\\]+\.exe$/i.test(file) && lstatSync(file).isSymbolicLink() && /\.exe$/i.test(readlinkSync(file));
  } catch {
    return false;
  }
}

/** An existing file this process may execute; on Windows also an app
 * execution alias. */
export function executableFile(file: string) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch (error) {
    return process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EACCES" && appExecutionAlias(file);
  }
}

/** The first executable named `name` on a PATH, then in the system's own
 * directories (a service manager's PATH can be minimal). */
export function findOnPath(name: ShellName, searchPath: string | undefined, executable = executableFile): string | undefined {
  for (const directory of [...(searchPath ?? "").split(":"), "/usr/local/bin", "/usr/bin", "/bin"]) {
    if (!directory.startsWith("/")) continue;
    const file = path.join(directory, name);
    if (executable(file)) return file;
  }
  return undefined;
}

/** The directories of a Windows search path (`Path`), in order: separated by
 * `;`, each possibly in quotes. */
export function windowsSearchPath(value: string | undefined): string[] {
  return (value ?? "").split(";").map((entry) => entry.trim().replace(/^"(.*)"$/, "$1")).filter((entry) => isWindowsAbsolutePath(entry));
}

/** A program on a Windows search path, as cmd finds one by name: in each
 * directory, the name as given when it has an extension of PATHEXT, else the
 * name with each of PATHEXT's extensions in turn. */
export function findWindowsProgram(name: string, env: Record<string, string>, executable = executableFile): string | undefined {
  const extensions = (environmentValue(env, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const named = extensions.some((extension) => name.toLowerCase().endsWith(extension.toLowerCase()));
  for (const directory of windowsSearchPath(environmentValue(env, "PATH", "win32"))) {
    for (const candidate of named ? [name] : extensions.map((extension) => `${name}${extension.toLowerCase()}`)) {
      const file = path.win32.join(directory, candidate);
      if (executable(file)) return file;
    }
  }
  return undefined;
}

/** Bash programs on a Windows search path that are no Git Bash: WSL's
 * launchers (`System32\bash.exe`, the Store's `WindowsApps\bash.exe`) start a
 * Linux distribution instead. */
const notGitBash = (file: string) => /\\(?:system32|sysnative|windowsapps)\\bash\.exe$/i.test(file);

/**
 * Git Bash (`bash.exe` of Git for Windows), the default shell of a native
 * Windows remote: Git's `bin\bash.exe`, which sets up the search path for
 * Git's tools and runs its `usr\bin\bash.exe`. Found on the search path,
 * else beside the `git.exe` on it (`<Git>\cmd\git.exe`, the installer's
 * default), else in Git for Windows' install directories, for everyone and
 * for this user. Git's own `usr\bin\bash.exe` on the search
 * path (its installer's "Use Git and optional Unix tools from the Command
 * Prompt" puts `usr\bin` there) stands for the `bin\bash.exe` beside it,
 * which sets MSYSTEM and puts Git's mingw64 tools on the search path. A
 * `bash.exe` of another POSIX layer on the search path (MSYS2, Cygwin)
 * serves as it is; WSL's launchers never do.
 */
export function findGitBash(env: Record<string, string>, executable = executableFile): string | undefined {
  for (const directory of windowsSearchPath(environmentValue(env, "PATH", "win32"))) {
    const file = path.win32.join(directory, "bash.exe");
    if (notGitBash(file) || !executable(file)) continue;
    if (/\\usr\\bin\\?$/i.test(path.win32.normalize(directory))) {
      const launcher = path.win32.resolve(directory, "..", "..", "bin", "bash.exe");
      if (executable(launcher)) return launcher;
    }
    return file;
  }
  const git = findWindowsProgram("git.exe", env, executable);
  const roots = git ? [path.win32.resolve(path.win32.dirname(git), ".."), path.win32.resolve(path.win32.dirname(git), "..", "..")] : [];
  for (const variable of ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]) {
    const value = environmentValue(env, variable, "win32");
    if (value) roots.push(path.win32.join(value, "Git"));
  }
  const local = environmentValue(env, "LOCALAPPDATA", "win32");
  if (local) roots.push(path.win32.join(local, "Programs", "Git"));
  for (const root of roots) {
    const file = path.win32.join(root, "bin", "bash.exe");
    if (executable(file)) return file;
  }
  return undefined;
}

const systemRoot = (env: Record<string, string>) => environmentValue(env, "SystemRoot", "win32") ?? environmentValue(env, "windir", "win32") ?? "C:\\Windows";

/** PowerShell 7 (`pwsh.exe`): on the search path, else where its installers
 * put it: the MSI's `%ProgramFiles%\PowerShell\7` (or `7-preview`), a Store
 * or winget install's app execution alias in
 * `%LOCALAPPDATA%\Microsoft\WindowsApps`, a zip unpacked for this user into
 * `%LOCALAPPDATA%\Programs\PowerShell\7`, the .NET tool in
 * `%USERPROFILE%\.dotnet\tools`. */
export function findPwsh(env: Record<string, string>, executable = executableFile): string | undefined {
  const found = findWindowsProgram("pwsh.exe", env, executable);
  if (found) return found;
  const candidates: string[] = [];
  for (const variable of ["ProgramW6432", "ProgramFiles"]) {
    const value = environmentValue(env, variable, "win32");
    if (value) candidates.push(path.win32.join(value, "PowerShell", "7", "pwsh.exe"), path.win32.join(value, "PowerShell", "7-preview", "pwsh.exe"));
  }
  const local = environmentValue(env, "LOCALAPPDATA", "win32");
  if (local) candidates.push(path.win32.join(local, "Microsoft", "WindowsApps", "pwsh.exe"), path.win32.join(local, "Programs", "PowerShell", "7", "pwsh.exe"));
  const profile = environmentValue(env, "USERPROFILE", "win32");
  if (profile) candidates.push(path.win32.join(profile, ".dotnet", "tools", "pwsh.exe"));
  return candidates.find((file) => executable(file));
}

/** Windows PowerShell 5.1, part of Windows: `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. */
export function findWindowsPowerShell(env: Record<string, string>, executable = executableFile): string | undefined {
  const file = path.win32.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return executable(file) ? file : undefined;
}

/** cmd: `%ComSpec%` when it names a `cmd.exe`, else `%SystemRoot%\System32\cmd.exe`. */
export function findCmd(env: Record<string, string>, executable = executableFile): string | undefined {
  const comspec = environmentValue(env, "ComSpec", "win32");
  if (comspec && isWindowsAbsolutePath(comspec) && shellName(comspec) === "cmd" && executable(comspec)) return comspec;
  const file = path.win32.join(systemRoot(env), "System32", "cmd.exe");
  return executable(file) ? file : undefined;
}

/** What runs when a shell is missing: bash, then sh; /bin/sh when
 * neither is found. On Windows, Git Bash, else its default place (a missing
 * Git Bash is reported where the remote starts): never `bash.exe` by name,
 * which the search path may resolve to WSL's launcher. */
export function fallbackShell(searchPath: string | undefined, executable = executableFile, env: Record<string, string> = searchPath === undefined ? {} : { PATH: searchPath }) {
  if (process.platform === "win32")
    return findGitBash(env, executable) ?? path.win32.join(environmentValue(env, "ProgramFiles", "win32") ?? "C:\\Program Files", "Git", "bin", "bash.exe");
  return findOnPath("bash", searchPath, executable) ?? findOnPath("sh", searchPath, executable) ?? "/bin/sh";
}

/** On Windows, what runs a command whose shell is not installed (any
 * longer): another of its family, as `selectWorkerShell` picks one, so a
 * command never runs in another family's shell. */
function windowsFallbackShell(name: ShellName, env: Record<string, string>, executable: (file: string) => boolean): string {
  if (name === "pwsh") return findWindowsPowerShell(env, executable) ?? path.win32.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (name === "powershell") return findPwsh(env, executable) ?? path.win32.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (name === "cmd") return findCmd(env, executable) ?? path.win32.join(systemRoot(env), "System32", "cmd.exe");
  return fallbackShell(undefined, executable, env);
}

/**
 * How PowerShell, 7 (`pwsh`) and Windows PowerShell 5.1 alike, runs an agent's
 * command: with `-NoLogo -NoProfile` (and `-NonInteractive` outside a
 * terminal) and this as its `-Command`, which reads the command from
 * OTTI_SHELL_COMMAND, never from the command line.
 *
 * - Output in UTF-8: `[Console]::OutputEncoding`, in which PowerShell writes
 *   and reads native programs' output, and `$OutputEncoding`, in which it
 *   pipes text to them; both write the OEM code page otherwise. No progress
 *   records. Outside a terminal no colors either: PowerShell 7 writes its
 *   errors and warnings with ANSI escapes even into a pipe
 *   (`$PSStyle.OutputRendering`, which 5.1 has none of).
 * - A command that does not parse ends with 1 and its parser's errors alone.
 * - The command runs as the body of a function, `OttiCommand`, dot-sourced
 *   (its variables and functions are the session's, as a script block's
 *   would be): an error a top-level `Write-Error` writes names it, where
 *   Windows PowerShell 5.1 would print a script block's whole text.
 * - Its exit code: N for `exit N`; otherwise 0 when its last statement
 *   succeeded, else the last native program's exit code when it is not 0,
 *   else 1. Plain `-Command` gives only 0 or 1. The check is appended to the
 *   command's own text: `$?` after a script block tells the block's
 *   success, not its last statement's.
 * - Its output ends in an `Out-Default` of its own before the exit: PowerShell
 *   holds a table back for up to 0.3 s to measure its columns, and an `exit`
 *   meanwhile drops it, so `Get-ChildItem | Select-Object Name` alone showed
 *   nothing. (A table right before an `exit` in the command itself is still
 *   lost, as in any script.) Native programs write to the run's own pipe all
 *   the same: PowerShell takes nothing of theirs in front of `Out-Default`.
 *
 * No double quotes: PowerShell 5.1 reads its command line by its own rules.
 * The call is a line of its own, which 5.1 shows under such an error.
 */
export function powershellCommand(terminal: boolean): string {
  return [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$OutputEncoding = [Console]::OutputEncoding",
    "$ProgressPreference = 'SilentlyContinue'",
    ...(terminal ? [] : ["if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }"]),
    "$OttiParseErrors = $null",
    "$null = [System.Management.Automation.Language.Parser]::ParseInput($env:OTTI_SHELL_COMMAND, [ref]$null, [ref]$OttiParseErrors)",
    "if ($OttiParseErrors) { foreach ($OttiParseError in $OttiParseErrors) { [Console]::Error.WriteLine('ParserError: line ' + $OttiParseError.Extent.StartLineNumber + ', column ' + $OttiParseError.Extent.StartColumnNumber + ': ' + $OttiParseError.Message) }; exit 1 }",
    "Remove-Variable OttiParseErrors",
    "${function:OttiCommand} = [ScriptBlock]::Create($env:OTTI_SHELL_COMMAND + [char]10 + [char]10 + '$global:OttiExitCode = if ($?) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }')",
  ].join("; ") + "\n. OttiCommand | Out-Default\nexit $OttiExitCode";
}

/** Windows PowerShell 5.1's module path, from the one the remote passes on:
 * a remote started from PowerShell 7 passes on 7's module directories
 * (`…\PowerShell\…`, and `$PSHOME\Modules` beside a `pwsh.exe`), from which
 * 5.1 would load 7's modules ahead of its own and then fail to import some of
 * its own. PowerShell 7 adjusts a module path from 5.1 itself. */
export function windowsPowerShellModulePath(value: string, executable = executableFile): string {
  return value
    .split(";")
    .filter((entry) => {
      const directory = entry.trim().replace(/[\\/]+$/, "");
      if (!directory) return false;
      if (/\\PowerShell(?:\\|$)/i.test(directory)) return false;
      return !(/\\Modules$/i.test(directory) && executable(path.win32.join(directory, "..", "pwsh.exe")));
    })
    .join(";");
}

/** The batch file in which cmd runs an agent's command, as GitHub Actions
 * runs a `cmd` step: `@echo off`, then UTF-8 as the code page of cmd's own
 * output (the run's hidden console's alone, never the user's settings), then
 * the command with Windows line ends. Batch-file rules apply:
 * `%%` for a literal `%`, `%%i` in `for`. */
export function cmdBatchFile(command: string, env: Record<string, string>): string {
  const chcp = path.win32.join(systemRoot(env), "System32", "chcp.com");
  return `@echo off\r\n"${chcp}" 65001 >nul\r\n${command.replace(/\r?\n/g, "\r\n")}\r\n`;
}

/** The command line after `cmd.exe` that runs a batch file: AutoRun off,
 * command extensions on, delayed expansion off, and `call`, which ends with
 * the batch file's exit code: `exit /b N`'s, else its last command's. cmd
 * reads its command line as it is written (`/s` strips the outer quotes), so
 * it is passed verbatim. */
export function cmdCallCommandLine(file: string): string {
  return `/d /e:on /v:off /s /c "call "${file}""`;
}

/** How a command starts: its program and arguments, its environment, and,
 * when `verbatim` (cmd), `argv[1]` as the rest of its command line, as it is
 * written, instead of arguments a Windows program would have quoted. */
export type ShellSpawn = { argv: string[]; env: Record<string, string>; verbatim?: true };

/** Keep shell source out of the OS command line: Linux pkill -f also matches
 * ancestor wrappers. Apply only to the shell invocation forms the platform
 * produces — an absolute bash, zsh or sh with `-c` (or bash's `--noprofile
 * --norc -c`); arbitrary executables and argument vectors retain their
 * original semantics. The source travels in OTTI_SHELL_COMMAND (a keeper from
 * before the agent-facing rename used R5D_SHELL_COMMAND for the shells it
 * starts). A shell that is not installed (any longer) runs as bash, then sh,
 * instead: a shell preference never fails a command. On Windows the
 * shell is a Windows path (Git Bash's `bash.exe`), and a POSIX one, which a
 * server that predates native Windows remotes sends (`/bin/sh`), is not
 * installed there, so it runs in Git Bash. PowerShell's and cmd's `-c` forms
 * run by their own rules: PowerShell with `powershellCommand`, the command
 * again in OTTI_SHELL_COMMAND; cmd as a batch file (`cmdBatchFile`) written
 * into `directory`, the run's private directory, which outlives the command.
 * A shell missing on Windows runs as
 * another of its family. Windows PowerShell gets its own module path in
 * every form. The admitted payload stays unchanged for display, hashing and
 * deduplication. `pty`: the command runs in a terminal, where PowerShell may
 * prompt. */
export function shellSpawnArguments(
  argv: string[],
  env: Record<string, string>,
  options: { directory?: string; pty?: boolean; executable?: (file: string) => boolean } = {},
): ShellSpawn {
  const executable = options.executable ?? executableFile;
  const first = argv[0];
  if (!first || !(first.startsWith("/") || (process.platform === "win32" && isWindowsAbsolutePath(first))) || !shellName(first)) return { argv, env };
  const args = [...argv];
  if (!executable(args[0]!)) {
    args[0] = process.platform === "win32" ? windowsFallbackShell(shellName(first)!, env, executable) : fallbackShell(env.PATH, executable);
    // Only bash knows these; the forms the platform produces are otherwise portable.
    if (shellName(args[0]) !== "bash" && args[1] === "--noprofile" && args[2] === "--norc") args.splice(1, 2);
  }
  const name = shellName(args[0]!);
  if (name === "powershell") {
    const key = environmentName(env, "PSModulePath", "win32");
    if (key) env = { ...env, [key]: windowsPowerShellModulePath(env[key]!, executable) };
  }
  if (name === "pwsh" || name === "powershell" || name === "cmd") {
    if (args.length !== 3 || args[1] !== "-c") return { argv: args, env };
    const command = args[2]!;
    if (name !== "cmd")
      return {
        argv: [args[0]!, "-NoLogo", "-NoProfile", ...(options.pty ? [] : ["-NonInteractive"]), "-Command", powershellCommand(!!options.pty)],
        env: mergeEnvironment({ ...env }, { OTTI_SHELL_COMMAND: command }, "win32"),
      };
    const problem = shellCommandProblem("cmd", command);
    if (problem) throw new ExecutorError("command_unsupported", problem);
    if (!options.directory) throw new ExecutorError("command_unsupported", "cmd runs a command from a file, and this run has no private directory for one");
    const file = path.win32.join(options.directory, "command.cmd");
    // cmd would expand `%` in the line that names the file, and Windows paths hold no `"`.
    if (/[%"^]/.test(file)) throw new ExecutorError("command_unsupported", `cmd cannot run a command from ${file}: its path holds %, ^ or "`);
    writeFileSync(file, cmdBatchFile(command, env), { flag: "wx", mode: 0o600 });
    return { argv: [args[0]!, cmdCallCommandLine(file)], env, verbatim: true };
  }
  const index = args[1] === "-c" || args[1] === "-lc" ? 2
    : args[1] === "--noprofile" && args[2] === "--norc" && args[3] === "-c" ? 4 : -1;
  if (index < 0 || args[index] === undefined) return { argv: args, env };
  const command = args[index]!;
  args[index] = 'eval "$OTTI_SHELL_COMMAND"';
  return { argv: args, env: { ...env, OTTI_SHELL_COMMAND: command } };
}

/** The argv of an interactive terminal in `shell`: a login shell where the
 * platform opens one (Git Bash, as Git for Windows opens it: its profile sets
 * the prompt, HOME and the search path of Git's tools), PowerShell without
 * its logo and with the user's profile, cmd with its AutoRun, and `-i`
 * elsewhere. */
export function interactiveShellArgv(shell: string, platform: NodeJS.Platform = process.platform): string[] {
  const name = shellName(shell);
  if (name === "pwsh" || name === "powershell") return [shell, "-NoLogo"];
  if (name === "cmd") return [shell];
  return platform === "win32" ? [shell, "--login", "-i"] : [shell, "-i"];
}
