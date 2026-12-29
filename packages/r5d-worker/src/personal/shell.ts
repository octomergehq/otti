import path from "node:path";
import { execFileSync } from "node:child_process";
import { SHELL_NAMES, shellName, WINDOWS_SHELL_NAMES, type ShellName, type WorkerShell } from "@ricsam/r5d-api/client-identity";
import { isWindowsAbsolutePath } from "@ricsam/r5d-api/host-paths";
import { executableFile, fallbackShell, findCmd, findGitBash, findOnPath, findPwsh, findWindowsPowerShell } from "../runtime/shell-command";

/** The shells `--shell` names on Windows (a native remote): Git Bash, PowerShell 7, Windows PowerShell and cmd. */
const WINDOWS_OPTION_SHELLS: readonly ShellName[] = ["bash", ...WINDOWS_SHELL_NAMES];

/** `r5d-worker start --shell`: bash, zsh or sh, by name (found on the PATH)
 * or as an absolute path to one. Anything else is refused before the worker
 * connects; a valid choice that is not installed falls back when it starts.
 * On Windows (a native remote) bash (Git Bash), pwsh
 * (PowerShell 7), powershell (Windows PowerShell) or cmd, by name or as the
 * path of its program (`bash.exe`, `pwsh.exe`, `powershell.exe`, `cmd.exe`). */
export function parseShellOption(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const name = isWindowsAbsolutePath(value) ? shellName(value) : (value as ShellName);
    if (name && WINDOWS_OPTION_SHELLS.includes(name) && !value.includes("\0")) return value;
    throw new Error(
      "--shell must be bash (Git Bash), pwsh (PowerShell 7), powershell (Windows PowerShell) or cmd, or the path of one of their programs, such as C:\\Program Files\\Git\\bin\\bash.exe",
    );
  }
  const named = (SHELL_NAMES as readonly string[]).includes(value) && !WINDOWS_SHELL_NAMES.includes(value as ShellName);
  if ((named || (value.startsWith("/") && shellName(value))) && !value.includes("\0")) return value;
  throw new Error("--shell must be bash, zsh or sh, or an absolute path to one of them");
}

/** Why a native Windows remote can't start: it found no shell to run its
 * commands in (no Git Bash without `--shell`, or not the one `--shell`
 * names). */
export class WindowsShellMissing extends Error {
  override name = "WindowsShellMissing";
}

/** The shells of a native Windows remote: Git Bash
 * (`findGitBash`, or the `--shell` path of a `bash.exe`) and the `sh.exe`
 * beside it, PowerShell 7 (`findPwsh`), Windows PowerShell, and cmd; there
 * is no zsh. Its default is Git Bash: without one the remote does not start,
 * since every agent command runs in it, unless `--shell` names PowerShell 7,
 * Windows PowerShell or cmd (by name or path). Then that one is the default
 * and Git Bash is optional, a shell a request may name when found. A
 * PowerShell `--shell` names that is not installed falls back to the other
 * PowerShell and says so. */
export function resolveWindowsShell(input: { option?: string; environment?: Record<string, string | undefined>; executable?: (file: string) => boolean } = {}): WorkerShell {
  const executable = input.executable ?? executableFile;
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.environment ?? process.env)) if (typeof value === "string") environment[name] = value;
  const option = input.option;
  const optionPath = option && isWindowsAbsolutePath(option) ? option : undefined;
  const requested: ShellName = optionPath ? (shellName(optionPath) ?? "bash") : ((option as ShellName | undefined) ?? "bash");
  if (optionPath && !executable(optionPath)) throw new WindowsShellMissing(`--shell ${optionPath} is not an executable file`);
  const found = (name: ShellName) => (optionPath && requested === name ? optionPath : undefined);
  const bash = found("bash") ?? findGitBash(environment, executable);
  const available: WorkerShell["available"] = {};
  if (bash) {
    available.bash = bash;
    const sh = path.win32.join(path.win32.dirname(bash), "sh.exe");
    if (executable(sh)) available.sh = sh;
  }
  const pwsh = found("pwsh") ?? findPwsh(environment, executable);
  if (pwsh) available.pwsh = pwsh;
  const powershell = found("powershell") ?? findWindowsPowerShell(environment, executable);
  if (powershell) available.powershell = powershell;
  const cmd = found("cmd") ?? findCmd(environment, executable);
  if (cmd) available.cmd = cmd;
  const source: WorkerShell["source"] = option ? "option" : "default";
  if (requested === "bash") {
    if (!bash)
      throw new WindowsShellMissing(
        "Git Bash was not found: a remote on Windows runs agents' commands in Git Bash unless --shell names another shell. Install Git for Windows (https://git-scm.com/download/win), name a bash.exe with --shell, or start the remote with --shell pwsh (PowerShell 7) or --shell powershell (Windows PowerShell).",
      );
    return { name: "bash", path: bash, source, fallback: null, available };
  }
  const chosen = available[requested];
  if (chosen) return { name: requested, path: chosen, source, fallback: null, available };
  // A PowerShell that is not installed: the other one, as a request for it falls back.
  const other = requested === "pwsh" ? "powershell" : requested === "powershell" ? "pwsh" : undefined;
  const replacement = other ? available[other] : undefined;
  if (other && replacement) return { name: other, path: replacement, source, fallback: { requested: option!, reason: "missing" }, available };
  throw new WindowsShellMissing(
    requested === "cmd" ? "cmd was not found (%ComSpec%, %SystemRoot%\\System32\\cmd.exe)" : "Neither PowerShell 7 (pwsh.exe) nor Windows PowerShell (powershell.exe) was found",
  );
}

let passwdEntryShell: string | null | undefined;
/** The user's login shell from the passwd entry; null where none is known. The
 * system is asked for it, once: Bun's `os.userInfo()` only repeats `$SHELL`. */
function passwdShell(): string | null {
  if (passwdEntryShell !== undefined) return passwdEntryShell;
  const [file, ...args] = process.platform === "darwin" ? ["/usr/bin/id", "-P"] : ["getent", "passwd", String(process.getuid?.())];
  try {
    passwdEntryShell = execFileSync(file!, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim().split(":").at(-1) || null;
  } catch {
    passwdEntryShell = null;
  }
  return passwdEntryShell;
}
/** The user's login shell: `$SHELL`, else the passwd entry's (`passwd`, read
 * from the system when omitted); null where none is known. */
export function loginShell(environment: Record<string, string | undefined> = process.env, passwd?: string | null): string | null {
  return environment.SHELL || (passwd === undefined ? passwdShell() : passwd) || null;
}

/** The worker's default shell, reported at registration and used by
 * its terminals and agent commands unless a request names another: the
 * `--shell` option, else the login shell (`$SHELL`, else the passwd entry).
 * A login shell that is plain sh becomes bash where bash is installed (only
 * `--shell sh` keeps sh); one that is not bash, zsh or sh, or that is not
 * installed, falls back to bash, then sh. A preference never keeps a
 * terminal from opening. */
export function resolveWorkerShell(input: {
  option?: string;
  environment?: Record<string, string | undefined>;
  /** The passwd entry's shell; read from the system when omitted. */
  loginShell?: string | null;
  executable?: (file: string) => boolean;
} = {}): WorkerShell {
  if (process.platform === "win32") return resolveWindowsShell(input);
  const environment = input.environment ?? process.env, executable = input.executable ?? executableFile;
  const available: WorkerShell["available"] = {};
  for (const name of ["bash", "zsh", "sh"] as const) {
    const file = findOnPath(name, environment.PATH, executable);
    if (file) available[name] = file;
  }
  const login = loginShell(environment, input.loginShell);
  const requested = input.option ?? login;
  const source: WorkerShell["source"] = input.option ? "option" : login ? "login" : "default";
  const chosen = (path: string, reason: NonNullable<WorkerShell["fallback"]>["reason"] | null): WorkerShell => {
    const name = shellName(path) ?? "sh";
    return { name, path, source, fallback: reason && requested ? { requested, reason } : null, available: { ...available, [name]: path } };
  };
  const fallback = (reason: NonNullable<WorkerShell["fallback"]>["reason"]) =>
    chosen(available.bash ?? available.sh ?? fallbackShell(environment.PATH, executable), reason);
  if (!requested) return fallback("missing");
  const name = shellName(requested);
  if (!name || !(requested.startsWith("/") || requested === name)) return fallback("unsupported");
  const file = requested.startsWith("/") ? requested : available[name];
  if (!file || !executable(file)) return fallback("missing");
  if (name === "sh" && source === "login" && available.bash) return chosen(available.bash, "sh");
  return chosen(file, null);
}

/** How a worker logs a default shell other than the one it was given. */
export function shellFallbackNotice(shell: WorkerShell): string | null {
  if (!shell.fallback) return null;
  const origin = shell.source === "option" ? "--shell" : "Login shell";
  const reason = shell.fallback.reason === "unsupported" ? "is not bash, zsh or sh" : shell.fallback.reason === "missing" ? "is not installed" : "is plain sh";
  return `${origin} ${shell.fallback.requested} ${reason}: terminals and agent commands use ${shell.path}${shell.fallback.reason === "sh" ? " (start with --shell sh to keep sh)" : ""}`;
}

/** What a native Windows remote's log says of its shells at start: the
 * default, and the others a request may name (Git Bash included when it is
 * optional). */
export function windowsShellsNotice(shell: WorkerShell): string | null {
  if (process.platform !== "win32") return null;
  const others = SHELL_NAMES.filter((name) => name !== shell.name && shell.available[name]);
  return `Agent commands and terminals run in ${shell.name} (${shell.path})${others.length ? `; a request may name ${others.join(", ")}` : ""}${
    shell.name !== "bash" && !shell.available.bash ? "; no Git Bash was found" : ""}`;
}
