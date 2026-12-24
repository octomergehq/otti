// A VM's window in a process of its own, which outlives the command that started it: `start --detach`, and setup.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { CommandFailure } from "./command-output";
import { controlSocketPath, requestRuntime, type RuntimeResponse } from "./kvm/control";
import { nativeArguments, parseEvent, runNative, type NativeEvent, type NativeRunner } from "./setup/native";

/** What `status` says about a VM, and whether there is one of that name. */
export type VmState = { exists: boolean; state: string; path: string; pid?: number; kvm: boolean };

/** Whether a VM in `state` has a window, or something else holds it: it can't be started or changed then. */
export const isActive = (state: string): boolean => state !== "stopped" && state !== "saved" && state !== "";

export async function readVmState(runner: NativeRunner, name: string): Promise<VmState> {
  const status = await runNative(runner, ["status", "--name", name]);
  if (status.code !== 0) {
    if (status.error?.code === "vm_not_found") return { exists: false, state: "", path: "", kvm: false };
    throw CommandFailure.of(status.error, `Could not read the state of VM ${name}.`);
  }
  const pid = status.result?.pid;
  return {
    exists: true,
    state: String(status.result?.state ?? ""),
    path: String(status.result?.path ?? ""),
    ...(typeof pid === "number" ? { pid } : {}),
    kvm: status.result?.kvm === true,
  };
}

/** Asks the VM's window for its state; null when no window answers. */
export async function askWindow(runner: NativeRunner, name: string, timeoutMs = 3_000): Promise<RuntimeResponse | null> {
  try {
    const response = await requestRuntime(controlSocketPath(name, runner.stateRoot), { command: "status" }, timeoutMs);
    return response.ok ? response : null;
  } catch {
    return null;
  }
}

/** Whether process `pid` of this user runs. */
export function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** macOS runs two VMs at a time at most, and says that a third exceeds the limit, or only that it "failed to start". */
export function withVmLimitHint(message: string): string {
  return /failed to start|exceeds the limit/i.test(message)
    ? `${message} macOS runs at most two VMs at a time (one waiting for this Mac's unlock counts): stop one, then try again.`
    : message;
}

/** The variables a VM's window gets of the ones the command has: what macOS gives a login session, and the runner's own.
 * The window outlives the command, so it doesn't keep what the command's caller had, such as an agent's credentials. */
const WINDOW_VARIABLES = /^(?:HOME|USER|LOGNAME|SHELL|PATH|TMPDIR|LANG|LC_[A-Z]+|TZ|__CF_USER_TEXT_ENCODING|OTTI_MACOS_VM_[A-Z]+)$/;

/** The log of the window's events in the VM's folder, and the one of its start before. */
const WINDOW_LOG = "window.log";
const EARLIER_WINDOW_LOG = "window.previous.log";

type Window = { log: string; ended: () => boolean };

/** Starts the window of a stopped VM in a process of its own, which writes its events to window.log in the VM's folder. */
function openWindow(runner: NativeRunner, name: string, bundle: string): Window {
  const log = path.join(bundle, WINDOW_LOG);
  if (fs.existsSync(log)) fs.renameSync(log, path.join(bundle, EARLIER_WINDOW_LOG));
  const output = fs.openSync(log, "a", 0o600);
  try {
    const child = spawn(runner.executable, nativeArguments(runner, ["start", "--name", name]), {
      cwd: os.homedir(),
      env: Object.fromEntries(Object.entries(runner.env).filter(([variable]) => WINDOW_VARIABLES.test(variable))),
      detached: true,
      stdio: ["ignore", output, output],
    });
    let ended = false;
    child.once("error", () => (ended = true));
    child.once("exit", () => (ended = true));
    child.unref();
    return { log, ended: () => ended };
  } finally {
    fs.closeSync(output);
  }
}

/** The events a window has written to its log. */
function loggedEvents(log: string): NativeEvent[] {
  try {
    return fs.readFileSync(log, "utf8").split("\n").flatMap((line) => parseEvent(line.trim()) ?? []);
  } catch {
    return [];
  }
}

/** How long a window may take until macOS runs: restoring a large saved state takes longest. */
const START_TIMEOUT_MS = 180_000;
/** How long another process may hold the VM before the start gives up: a window that is just opening or closing does for
 * a moment. */
const BUSY_TIMEOUT_MS = 15_000;

/** Opens VM `name`'s window in a process of its own, unless it has one, and returns once macOS runs in the VM or the
 * window waits for this Mac's unlock. The window's own error, when it has one, becomes a CommandFailure. `onEvent` gets
 * what a new window says meanwhile. */
export async function startWindow(
  runner: NativeRunner,
  name: string,
  onEvent: (event: NativeEvent) => void = () => {},
): Promise<{ state: string; pid: number; path: string; started: boolean }> {
  const vm = await readVmState(runner, name);
  if (!vm.exists) throw new CommandFailure(`VM ${name} does not exist.`, "vm_not_found");
  let window: Window | null = null;
  let passed = 0;
  const passEvents = () => {
    if (!window) return;
    const events = loggedEvents(window.log);
    for (const event of events.slice(passed)) if (event.event !== "error") onEvent(event);
    passed = events.length;
  };
  const deadline = Date.now() + START_TIMEOUT_MS;
  const busyUntil = Date.now() + BUSY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const answer = await askWindow(runner, name);
    if (answer?.pid && (answer.state === "running" || answer.state === "waiting for unlock")) {
      passEvents();
      return { state: answer.state, pid: answer.pid, path: vm.path, started: window !== null };
    }
    if (window?.ended()) {
      passEvents();
      const error = loggedEvents(window.log).filter((event) => event.event === "error").pop() ?? null;
      const failure = CommandFailure.of(error, "The VM's window closed before macOS ran.");
      throw new CommandFailure(withVmLimitHint(failure.message), failure.code);
    }
    if (!window && !answer) {
      const { state } = await readVmState(runner, name);
      if (!isActive(state)) {
        window = openWindow(runner, name, vm.path);
      } else if (state === "busy" && Date.now() > busyUntil) {
        throw new CommandFailure(`VM ${name} is being created or changed by another command.`, "vm_busy");
      }
    }
    passEvents();
    await sleep(250);
  }
  throw new CommandFailure(`macOS in VM ${name} didn't start within ${START_TIMEOUT_MS / 60_000} minutes. Its window is still open.`, "start_timed_out");
}
