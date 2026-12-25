// `stop`: shuts macOS in a VM down without anyone at its screen, and returns once it has.
//
// A VM that setup made is shut down over SSH, with this Mac's key for it. In any other VM, and when SSH doesn't answer,
// the VM's power button is pressed, and what macOS then asks is answered on its screen with the KVM and text recognition:
// whether to shut down, and whether to end what runs in the worker's Terminal window. An app that asks to save something,
// or doesn't quit, keeps macOS running, as it does on a Mac: `stop` then says what macOS says.
import { setTimeout as sleep } from "node:timers/promises";
import { CommandFailure } from "../command-output";
import { controlSocketPath, requestRuntime, type RuntimeRequest } from "../kvm/control";
import { VmScreen } from "../kvm/screen";
import { runNative, type NativeRunner } from "../setup/native";
import { guestTarget, OPEN_NOTHING_AGAIN } from "../setup/setup";
import { runGuestCommand, type GuestTarget } from "../setup/ssh";
import { isActive, processRuns, readVmState, type VmState } from "../window";
import { shutdownWords } from "./macos-words";
import { readShutdownScreen, type ShutdownScreen } from "./screen";

/** Longer than macOS waits for an app that doesn't quit (45 seconds) before it says which one keeps it running. */
export const DEFAULT_STOP_TIMEOUT_SECONDS = 120;

const IGNORED_BUTTON = "macOS ignored the VM's power button, as it does while it starts up and until its Setup Assistant is finished.";

export type StopOptions = { name: string; force: boolean; timeoutSeconds: number };
/** How macOS was shut down; `force` cuts the VM's power. */
export type StopWay = "ssh" | "screen" | "force";
export type StopResult = {
  /** `saved` for a VM whose window closed with its state saved, or waited for this Mac's unlock to restore it. */
  state: "stopped" | "saved";
  /** Whether there was something to stop. */
  accepted: boolean;
  /** Absent when something else stopped the VM meanwhile. */
  via?: StopWay;
};

/** Says that shutting down goes on, and what it does. */
type Say = (message: string) => void;

export async function stopVm(runner: NativeRunner, options: StopOptions, say: Say): Promise<StopResult> {
  const { name } = options;
  const vm = await readVmState(runner, name);
  if (!vm.exists) throw new CommandFailure(`VM ${name} does not exist.`, "vm_not_found");
  if (!isActive(vm.state)) return { state: "stopped", accepted: false };
  if (vm.state === "busy") throw new CommandFailure(`VM ${name} is being created or changed by another command: wait until that has ended.`, "vm_busy");
  if (!vm.pid) throw new CommandFailure(`The window of VM ${name} doesn't answer: try again, or close it.`, "runtime_failed");
  const via = await new Stop(runner, options, vm, vm.pid, say).run();
  const { state } = await readVmState(runner, name);
  return { state: state === "saved" ? "saved" : "stopped", accepted: true, ...(via ? { via } : {}) };
}

class Stop {
  private readonly name: string;
  private readonly deadline: number;
  /** Whether macOS has begun to shut down, as far as its screen shows. */
  private progress: "none" | "began" = "none";
  /** What keeps macOS from it: its own message once it has begun, and what its screen says before that. */
  private message = "";
  private obstacle = IGNORED_BUTTON;
  private via: StopWay = "screen";

  constructor(
    private readonly runner: NativeRunner,
    private readonly options: StopOptions,
    private readonly vm: VmState,
    private readonly pid: number,
    private readonly say: Say,
  ) {
    this.name = options.name;
    this.deadline = Date.now() + options.timeoutSeconds * 1_000;
  }

  /** Stops the VM and waits until its window has closed, which it does once macOS has shut down. */
  async run(): Promise<StopWay | undefined> {
    // macOS hasn't started in a VM that waits for the unlock: its window closes, and the VM keeps its saved state.
    const waits = this.vm.state === "waiting for unlock";
    if (waits || this.options.force) {
      if (!waits) this.say(`Stopping VM ${this.name} at once…`);
      const result = await runNative(this.runner, ["stop", "--name", this.name, ...(waits ? [] : ["--force"])]);
      if (result.code !== 0) throw CommandFailure.of(result.error, `Could not stop VM ${this.name}.`);
      if (!(await this.endedWithin(this.deadline - Date.now()))) throw new CommandFailure(`The window of VM ${this.name} didn't close.`, "stop_timed_out");
      return waits ? undefined : "force";
    }
    if (this.vm.state === "stopping") {
      this.say(`macOS in VM ${this.name} is shutting down already…`);
      // Another command does it, until macOS has shut down or that command gives up.
      while (this.secondsLeft > 0 && (await this.windowState()) === "stopping") await this.endedWithin(1_000);
      if (await this.endedWithin(1_000)) return undefined;
    }
    await this.tellWindow(this.secondsLeft);
    try {
      if (await this.shutDown()) return this.via;
    } catch (error) {
      // The window closes while it is asked something, once macOS has shut down.
      if (await this.endedWithin(3_000)) return this.via;
      await this.tellWindow(0);
      throw error;
    }
    await this.tellWindow(0);
    throw this.timedOut();
  }

  private async endedWithin(milliseconds: number): Promise<boolean> {
    const until = Date.now() + milliseconds;
    while (processRuns(this.pid)) {
      if (Date.now() >= until) return false;
      await sleep(200);
    }
    return true;
  }

  private get secondsLeft(): number {
    return Math.max(0, Math.ceil((this.deadline - Date.now()) / 1_000));
  }

  /** Shuts macOS down over SSH, or on its screen; false when time is up. */
  private async shutDown(): Promise<boolean> {
    const target = guestTarget(this.vm.path, this.name);
    let tries = 0;
    while (this.secondsLeft > 0) {
      if (target && (this.progress === "none" || this.message)) {
        if (!tries) this.say(`Shutting down macOS in VM ${this.name} over SSH…`);
        if (await this.shutDownOverSsh(target)) {
          this.via = "ssh";
          return this.endedWithin(this.deadline - Date.now());
        }
      }
      if (!tries) this.say(target ? `VM ${this.name} doesn't answer on SSH: asking macOS on its screen…` : `Asking macOS in VM ${this.name} to shut down…`);
      tries += 1;
      // SSH answers a while after macOS started or resumed: try it again until macOS begins to shut down.
      this.via = "screen";
      if (await this.shutDownOnScreen(target ? Math.min(this.deadline, Date.now() + 12_000) : this.deadline)) return true;
    }
    return false;
  }

  private async windowState(): Promise<string | undefined> {
    try {
      return (await this.control({ command: "status" })).state;
    } catch {
      return undefined;
    }
  }

  private control(request: RuntimeRequest) {
    return requestRuntime(controlSocketPath(this.name, this.runner.stateRoot), request, 10_000);
  }

  /** Tells the VM's window that a command shuts macOS down for `seconds`, or with 0 that it has given up. A window of an
   * earlier version doesn't know that. */
  private async tellWindow(seconds: number): Promise<void> {
    try {
      await this.control({ command: "stop-notice", seconds });
    } catch {
      // The window closes, or is busy: it only shows this.
    }
  }

  /** Shuts macOS down over SSH, in a VM that setup made; false when SSH doesn't get in. */
  private async shutDownOverSsh(target: GuestTarget): Promise<boolean> {
    // The marker tells a refused command from the connection that closes when macOS goes down.
    const command = `${OPEN_NOTHING_AGAIN}; sudo -n /sbin/shutdown -h now && echo otti-shutting-down`;
    const result = await runGuestCommand(target, command, { authentication: "key", timeoutMs: Math.min(30, this.secondsLeft) * 1_000 });
    return result.stdout.includes("otti-shutting-down") || /shutdown now/i.test(result.stdout + result.stderr);
  }

  /** Presses the VM's power button and answers macOS on its screen until it has shut down; false when it hasn't at
   * `until`, or at the deadline while macOS is at it. */
  private async shutDownOnScreen(until: number): Promise<boolean> {
    const screen = new VmScreen({ name: this.name, ...(this.runner.stateRoot ? { stateRoot: this.runner.stateRoot } : {}) });
    if (!this.vm.kvm) {
      const refused = await this.pressPowerButton();
      if (refused) throw new CommandFailure(refused, "runtime_failed");
      this.say("Confirm it in the VM's window: this VM has no KVM to answer macOS with.");
      return this.endedWithin(this.deadline - Date.now());
    }
    const words = await shutdownWords();
    let pressedAt = 0;
    let menuClicks = 0;
    let languages: string[] | undefined;
    while (Date.now() < (this.progress === "began" && !this.message ? this.deadline : until)) {
      let shown: ShutdownScreen | null = null;
      let unreadable = "";
      try {
        const { lines, size } = await screen.read(languages);
        shown = readShutdownScreen(lines, words, size);
      } catch (error) {
        // The VM has no picture yet while it starts, and none any more once macOS has shut down.
        if (await this.endedWithin(1_000)) return true;
        unreadable = `The VM's screen can't be read: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (shown?.kind === "confirm" || shown?.kind === "worker-window" || shown?.kind === "power-menu") {
        // Terminal also asks when someone closes the worker's window: macOS shuts down only once its button was pressed.
        if (shown.kind !== "worker-window" || pressedAt) this.progress = "began";
        this.message = "";
        if (shown.button) await screen.click(shown.button);
        else await screen.press("return");
      } else if (shown?.kind === "interrupted") {
        // macOS gave up on an app, now or at an earlier shutdown. Someone at the screen, or an agent, may still answer
        // the app: macOS then goes on by itself.
        this.message = shown.message;
        if (this.progress === "none" && shown.button) await screen.click(shown.button);
        this.progress = "began";
      } else if (shown?.kind === "login-window" && this.progress === "none") {
        // The login window ignores the power button and has a menu instead; a locked session has neither.
        menuClicks += 1;
        if (menuClicks <= 3) await screen.click(shown.button);
        else this.obstacle = "The VM's screen is locked, or its login window doesn't offer to shut down.";
      } else if (this.progress === "none") {
        // macOS asks once the button has been down for a second and a half; it ignores the button while it starts up.
        if (Date.now() - pressedAt > 15_000) {
          pressedAt = Date.now();
          this.obstacle = (await this.pressPowerButton()) ?? (unreadable || IGNORED_BUTTON);
          if (await this.endedWithin(1_500)) return true;
        } else {
          // Not in English: let Vision tell the language, every other time.
          languages = languages ? undefined : [];
        }
      }
      if (await this.endedWithin(1_000)) return true;
    }
    return !processRuns(this.pid);
  }

  /** Presses the VM's power button; returns why it couldn't. */
  private async pressPowerButton(): Promise<string | null> {
    const response = await this.control({ command: "stop", seconds: this.secondsLeft });
    return response.ok ? null : (response.message ?? "The VM's power button can't be pressed.");
  }

  private timedOut(): CommandFailure {
    const reason =
      this.via === "ssh"
        ? "macOS took the request over SSH, but hasn't finished."
        : this.message
          ? `macOS says: ${this.message}`
          : this.progress === "began"
            ? "macOS began to shut down, but an app or macOS itself takes longer."
            : this.obstacle;
    return new CommandFailure(
      `macOS in VM ${this.name} hasn't shut down within ${this.options.timeoutSeconds} seconds. ${reason} The VM still runs: shut it down in its window, or cut its power with r5d-macos-vm stop ${this.name} --force, which loses what isn't saved in it.`,
      "stop_timed_out",
      { via: this.via, reason },
    );
  }
}
