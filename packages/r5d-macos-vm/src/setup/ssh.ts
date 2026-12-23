import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { askpassScript, type KeychainItem } from "./keychain";

/** How setup reaches a VM's account over SSH. The first connections use the account's password, which SSH gets from
 * the login keychain through an askpass script; setup then installs this Mac's key for the VM and turns passwords off
 * for SSH, so later connections use the key only. The VM's host key is trusted the first time and pinned under the
 * VM's name, so a new address keeps it and a changed key is refused. */
export type GuestTarget = {
  vmName: string;
  user: string;
  host: string;
  /** The VM's own SSH folder in its bundle: its key pair, known_hosts and askpass script. */
  directory: string;
  keychainItem: KeychainItem;
};

export type Authentication = "password" | "key";

export type GuestCommandOptions = {
  authentication: Authentication;
  /** Written to the command's standard input, then closed. */
  input?: string;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Ends the command (and its SSH connection) after this long. */
  timeoutMs?: number;
};

export type GuestCommandResult = { code: number; stdout: string; stderr: string; timedOut: boolean };

export const sshKeyPath = (directory: string) => path.join(directory, "id_ed25519");

/** Creates the VM's SSH folder, this Mac's key for the VM and the askpass script, when missing. */
export async function prepareSshDirectory(target: Pick<GuestTarget, "directory" | "vmName" | "keychainItem">): Promise<void> {
  fs.mkdirSync(target.directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(target.directory, 0o700);
  if (!fs.existsSync(sshKeyPath(target.directory))) {
    const result = await runProcess("/usr/bin/ssh-keygen", [
      "-q", "-t", "ed25519", "-N", "", "-C", `otti-macos-vm ${target.vmName}`, "-f", sshKeyPath(target.directory),
    ]);
    if (result.code !== 0) throw new Error(`Could not create an SSH key for the VM: ${result.stderr.trim()}`);
  }
  const askpass = path.join(target.directory, "askpass");
  fs.writeFileSync(askpass, askpassScript(target.keychainItem), { mode: 0o700 });
  fs.chmodSync(askpass, 0o700);
}

export function publicKey(directory: string): string {
  return fs.readFileSync(`${sshKeyPath(directory)}.pub`, "utf8").trim();
}

function sshArguments(target: GuestTarget, authentication: Authentication, command: string, hasInput: boolean): string[] {
  const args = [
    "-F", "/dev/null",
    "-T",
    ...(hasInput ? [] : ["-n"]),
    "-o", "IdentitiesOnly=yes",
    "-i", sshKeyPath(target.directory),
    "-o", `UserKnownHostsFile=${path.join(target.directory, "known_hosts")}`,
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", `HostKeyAlias=otti-macos-vm-${target.vmName}`,
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=8",
    "-o", "LogLevel=ERROR",
  ];
  if (authentication === "password") {
    args.push(
      "-o", "PubkeyAuthentication=no",
      "-o", "PreferredAuthentications=keyboard-interactive,password",
      "-o", "NumberOfPasswordPrompts=1",
      "-o", "BatchMode=no",
    );
  } else {
    args.push(
      "-o", "PreferredAuthentications=publickey",
      "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no",
      "-o", "BatchMode=yes",
    );
  }
  args.push(`${target.user}@${target.host}`, "--", command);
  return args;
}

/** Runs `command` in the VM's account (a shell command line, as SSH passes it on). */
export function runGuestCommand(target: GuestTarget, command: string, options: GuestCommandOptions): Promise<GuestCommandResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.authentication === "password") {
    env.SSH_ASKPASS = path.join(target.directory, "askpass");
    env.SSH_ASKPASS_REQUIRE = "force";
    env.DISPLAY ??= "otti-macos-vm";
  }
  return runProcess("/usr/bin/ssh", sshArguments(target, options.authentication, command, options.input !== undefined), {
    env,
    input: options.input,
    onStdoutLine: options.onStdoutLine,
    onStderrLine: options.onStderrLine,
    timeoutMs: options.timeoutMs,
  });
}

/** A shell word for a remote command line. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Waits until SSH answers and the account can log in, or throws once `timeoutMs` has passed. A refused login fails
 * at once: the password or key is wrong, and trying again won't change that. */
export async function waitForGuest(target: GuestTarget, authentication: Authentication, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const result = await runGuestCommand(target, "true", { authentication, timeoutMs: 30_000 });
    if (result.code === 0) return;
    last = result.stderr.trim();
    if (/permission denied|too many authentication failures/i.test(last)) {
      throw new Error(`The VM refused the ${authentication === "key" ? "SSH key" : "account's password"}: ${last}`);
    }
    if (/host key verification failed|remote host identification has changed/i.test(last)) {
      throw new Error(`The VM's SSH host key isn't the one setup trusted: ${last}`);
    }
    await sleep(3_000);
  }
  throw new Error(`The VM didn't answer on SSH${last ? `: ${last}` : "."}`);
}

type ProcessOptions = {
  env?: NodeJS.ProcessEnv;
  input?: string;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  timeoutMs?: number;
};

export function runProcess(executable: string, args: readonly string[], options: ProcessOptions = {}): Promise<GuestCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      env: options.env ?? process.env,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let stdoutLine = "";
    let stderrLine = "";
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, options.timeoutMs)
      : null;
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      stdoutLine += chunk;
      const lines = stdoutLine.split("\n");
      stdoutLine = lines.pop() ?? "";
      for (const line of lines) options.onStdoutLine?.(line);
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      stderrLine += chunk;
      const lines = stderrLine.split("\n");
      stderrLine = lines.pop() ?? "";
      for (const line of lines) options.onStderrLine?.(line);
    });
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (stdoutLine) options.onStdoutLine?.(stdoutLine);
      if (stderrLine) options.onStderrLine?.(stderrLine);
      resolve({ code: code ?? (signal ? 128 + 15 : 1), stdout, stderr, timedOut });
    });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}
