import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { generatePassword, readPassword, storePassword, type KeychainItem } from "./keychain";
import { readLeaseAddress } from "./leases";
import { eventMessage, runNative, startAttachedRunner, type NativeEvent, type NativeRunner } from "./native";
import { SetupReporter, type SetupStep } from "./events";
import { answerFirstLoginAssistant } from "./assistant";
import { panesFor, switchOnInPrivacySettings } from "./privacy";
import { VmScreen } from "../kvm/screen";
import { askWindow, isActive, readVmState, startWindow, withVmLimitHint } from "../window";
import {
  prepareSshDirectory,
  publicKey,
  runGuestCommand,
  shellQuote,
  sshKeyPath,
  waitForGuest,
  type GuestTarget,
} from "./ssh";
import type { GuestEnvironment } from "../cli";

/** The VM's setup folder, in its bundle's shared directory, which macOS mounts in the guest at GUEST_SETUP_FOLDER. */
const SETUP_FOLDER_NAME = "Octomerge Setup";
/** Where the VM's shared folder, with the setup folder `create` copied into it, appears in the guest. */
const GUEST_SETUP_FOLDER = `/Volumes/My Shared Files/${SETUP_FOLDER_NAME}`;
const DEFAULT_REGISTRY = "https://npm.octomerge.dev";
const STATE_FILE = "setup.json";
/** How often setup goes through the panes of System Settings for the permissions Terminal still lacks. */
const PRIVACY_ATTEMPTS = 2;
/** This Mac's key for the VM and the VM's host key, in the VM's folder. */
const SSH_FOLDER_NAME = "ssh";

export type SetupOptions = {
  name: string;
  account: string;
  fullName: string;
  workerLabel?: string;
  environment: GuestEnvironment | null;
  /** create's own options (--cpus, --memory-bytes, --disk-bytes, --ipsw, --keep-ipsw, --bootstrap-dir), passed on. */
  createArgs: string[];
  /** This package's guest setup folder, whose scripts setup runs in the VM. */
  bootstrapDir: string;
  /** Set up a VM that exists but that setup didn't create (--adopt). */
  adopt: boolean;
  json: boolean;
};

/** What setup has done for a VM, in its bundle, so that running it again goes on where it stopped. */
type SetupState = {
  schema: 1;
  account: string;
  keychainAccount: string;
  environment: GuestEnvironment | null;
  done: SetupStep[];
};

type Manifest = { installState?: string; workerLabel?: string; macAddress?: string };

class SetupFailure extends Error {
  constructor(
    message: string,
    /** For a failure a program may act on, its `error` event's `code`. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** `setup`: takes this Mac from nothing to a running macOS VM with an administrator account, the tools and a signed-in
 * worker, without anyone at the VM's screen (README: "Set up a VM without anyone at its screen"). */
export async function runSetup(options: SetupOptions, runner: NativeRunner, output: { write: (value: string | Uint8Array) => unknown }): Promise<number> {
  const report = new SetupReporter(options.name, options.json, output);
  // The step in progress, which a failure names (closures below change it).
  let current = null as SetupStep | null;
  const begin = (step: SetupStep, message?: string) => {
    current = step;
    report.step(step, "running", message);
  };
  const finish = (step: SetupStep, message?: string) => {
    report.step(step, "done", message);
    current = null;
  };
  try {
    begin("check", "Checking this Mac…");
    const doctor = await runNative(runner, ["doctor"], { onEvent: (event) => warnings(report, event) });
    if (doctor.code !== 0) throw new SetupFailure(eventMessage(doctor.error) ?? "This Mac can't run macOS VMs.");
    finish("check", "This Mac can run macOS VMs");

    let status = await vmStatus(runner, options.name);
    const createdNow = !status.exists;
    if (!status.exists) {
      // The VM is setup's own from the moment it exists: its state goes into it at once, so that setup run again
      // after a stop at any point knows it as its own.
      await createVM(options, runner, report, (step) => (current = step), (bundle) => saveState(bundle, newState(options)));
      current = null;
      status = await vmStatus(runner, options.name);
      if (!status.exists) throw new SetupFailure(`VM ${options.name} wasn't created.`);
    } else {
      report.step("download", "skipped", `VM ${options.name} exists`);
      report.step("install", "skipped", "macOS is installed");
    }
    const bundle = status.path;
    const manifest = readManifest(bundle);
    if (manifest.installState !== "installed") {
      throw new SetupFailure(`macOS isn't installed in VM ${options.name} (its installation is ${manifest.installState ?? "unknown"}): delete the VM, then run setup again.`);
    }
    const earlierState = loadState(bundle);
    if (!earlierState && !createdNow && !options.adopt) {
      throw new SetupFailure(
        `VM ${options.name} exists, and setup didn't make it: setting it up would add an administrator to it and change how it logs in. Give setup another name (setup <name>), or run setup ${options.name} --adopt to set up this VM anyway.`,
        "vm_not_made_by_setup",
      );
    }
    const state = earlierState ?? newState(options);
    if (state.account !== options.account) {
      throw new SetupFailure(`Setup of VM ${options.name} started with the account ${state.account}: run it again with --account ${state.account}.`);
    }
    saveState(bundle, state);
    // The scripts setup runs in the VM come from this version, whichever version made the VM.
    refreshSetupFolder(bundle, options.bootstrapDir, options.name, manifest.workerLabel ?? "macos-vm");
    const keychainItem: KeychainItem = { account: state.keychainAccount, label: `Octomerge macOS VM ${options.name} (${state.account})` };
    const done = (step: SetupStep) => state.done.includes(step);
    const markDone = (step: SetupStep) => {
      if (!done(step)) state.done.push(step);
      saveState(bundle, state);
    };

    let password = await readPassword(keychainItem);
    if (!password) {
      if (done("account")) {
        throw new SetupFailure(`The password of ${state.account} in VM ${options.name} is no longer in the login keychain.`);
      }
      password = generatePassword();
      await storePassword(keychainItem, password);
    }

    if (!done("account")) {
      if (status.running) await forceStop(runner, options.name);
      begin("first-boot", "Starting macOS for the first time…");
      await firstBoot(runner, options.name, bundle, 30_000);
      finish("first-boot", "macOS started for the first time");
      begin("account", `Creating the account ${state.account}…`);
      const provisionArgs = ["provision", "--name", options.name, "--account", state.account, "--full-name", options.fullName];
      const provisionOptions = { input: `${password}\n`, onEvent: (event: NativeEvent) => warnings(report, event) };
      let provision = await runNative(runner, provisionArgs, provisionOptions);
      if (provision.code !== 0 && provision.error?.code === "invalid_vm" && /must start once/.test(eventMessage(provision.error) ?? "")) {
        // macOS wrote its first-boot state later than usual: give it longer.
        report.step("first-boot", "running", "Starting macOS once more, for longer…");
        await firstBoot(runner, options.name, bundle, 120_000);
        provision = await runNative(runner, provisionArgs, provisionOptions);
      }
      if (provision.code !== 0) throw new SetupFailure(eventMessage(provision.error) ?? "Could not create the account.");
      markDone("account");
      finish("account", `Created the administrator ${state.account}, who logs in automatically`);
    } else {
      report.step("first-boot", "skipped");
      report.step("account", "skipped", `${state.account} exists`);
    }

    begin("start", "Starting the VM…");
    const { started, state: windowState } = await startWindow(runner, options.name, (event) => warnings(report, event));
    if (windowState === "waiting for unlock") {
      report.step("start", "running", "Unlock this Mac: macOS can resume the VM from its saved state only while the Mac is unlocked…");
      await waitFor(async () => (await askWindow(runner, options.name))?.state === "running", 3_600_000, "This Mac wasn't unlocked, so the VM didn't resume from its saved state.");
    }
    const mac = readManifest(bundle).macAddress;
    if (!mac) throw new SetupFailure("The VM has no fixed network address in its manifest; this runner is too old for setup.");
    const host = await waitFor(async () => readLeaseAddress(mac), 300_000, "The VM got no network address.");
    finish("start", `The VM runs at ${host}`);

    const sshDirectory = path.join(bundle, SSH_FOLDER_NAME);
    const target: GuestTarget = { vmName: options.name, user: state.account, host, directory: sshDirectory, keychainItem };
    const vmScreen = { name: options.name, ...(runner.stateRoot ? { stateRoot: runner.stateRoot } : {}) };
    await prepareSshDirectory(target);

    if (!done("system")) {
      begin("system", "Preparing macOS…");
      await waitForGuest(target, "password", 600_000);
      await waitForSetupFolder(target, "password", password);
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
      await guest(report, target, "system", "password", `sudo -S -p '' /bin/zsh ${shellQuote(`${GUEST_SETUP_FOLDER}/setup-system.sh`)} ${shellQuote(state.account)} ${shellQuote(timeZone)}`, {
        input: `${password}\n`,
        timeoutMs: 300_000,
      });
      // This Mac's key for the VM, then Remote Login without passwords.
      await guest(report, target, "system", "password", `umask 077 && mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && key="$(cat)" && { grep -qxF "$key" ~/.ssh/authorized_keys || print -r -- "$key" >> ~/.ssh/authorized_keys; }`, {
        input: `${publicKey(sshDirectory)}\n`,
        timeoutMs: 60_000,
      });
      await waitForGuest(target, "key", 60_000);
      await guest(report, target, "system", "key", `sudo -n /bin/zsh -c ${shellQuote(KEY_ONLY_SSH)}`, { timeoutMs: 60_000 });
      const passwordLogin = await runGuestCommand(target, "true", { authentication: "password", timeoutMs: 30_000 });
      if (passwordLogin.code === 0) throw new SetupFailure("The VM still accepts the password over SSH after setup turned that off.");
      await settleDesktop(report, target, mac, "system", vmScreen);
      markDone("system");
      finish("system", "macOS is ready: sudo without a password, no sleep, Remote Login with this Mac's key only");
    } else {
      report.step("system", "skipped");
      await waitForGuest(target, "key", 600_000);
      // A VM that an earlier version set up may open macOS's first-login assistant again, as one of the apps that were
      // open when it shut down: not from now on, and the one that is open is answered.
      await guest(report, target, "system", "key", OPEN_NOTHING_AGAIN, { timeoutMs: 60_000 });
      await answerAssistant(report, target, "system", vmScreen, started ? 15_000 : 0);
    }

    const environment = state.environment;
    if (!done("tools")) {
      begin("tools", "Installing the tools (Command Line Tools, Homebrew, gh, node, bun and the CLIs)…");
      const registry = environment?.registry ?? DEFAULT_REGISTRY;
      const args = [registry, ...(environment?.cliVersion ? [environment.cliVersion] : [])].map(shellQuote).join(" ");
      await guest(report, target, "tools", "key", `/bin/zsh ${shellQuote(`${GUEST_SETUP_FOLDER}/setup-tools.sh`)} ${args}`, {
        timeoutMs: 3_600_000,
        onLine: (line) => {
          const marker = /^::otti-step (\S+)/.exec(line);
          if (marker) report.step("tools", "running", TOOL_STEPS[marker[1]!] ?? `Installing ${marker[1]}…`);
        },
      });
      markDone("tools");
      finish("tools", "Installed the tools");
    } else {
      report.step("tools", "skipped");
    }

    if (!done("permissions")) {
      begin("permissions", "Checking the privacy permissions of Terminal, where the worker runs…");
      await settleDesktop(report, target, mac, "permissions", vmScreen);
      let missing = await missingPrivacyPermissions(report, target);
      // What setup wrote into the VM's disk didn't hold: switch them on in System Settings, as a person would. What is
      // missing after that gets a second try, since macOS sometimes takes longer for a step than it was given.
      for (let attempt = 1; missing.length && attempt <= PRIVACY_ATTEMPTS; attempt += 1) {
        report.step("permissions", "running", `Switching on ${permissionNames(missing)} for Terminal in System Settings, with the VM's KVM…`);
        try {
          await switchOnInPrivacySettings(
            {
              screen: new VmScreen(vmScreen),
              run: async (command) => {
                await guest(report, target, "permissions", "key", command, { timeoutMs: 60_000 });
              },
              password,
              log: (message) => report.output("permissions", `Privacy & Security: ${message}`),
            },
            panesFor(missing),
          );
        } catch (error) {
          const message = `The KVM didn't switch every permission on: ${error instanceof Error ? error.message : String(error)}`;
          if (attempt < PRIVACY_ATTEMPTS) report.output("permissions", message);
          else report.warning(message);
        }
        // Terminal has the new permissions from its next start on.
        await runGuestCommand(target, "killall Terminal >/dev/null 2>&1; true", { authentication: "key", timeoutMs: 30_000 });
        await sleep(2_000);
        missing = await missingPrivacyPermissions(report, target);
      }
      if (missing.length) {
        report.warning(
          `Terminal, where the worker runs, lacks ${permissionNames(missing)}: switch ${missing.length === 1 ? "it" : "them"} on for Terminal in System Settings → Privacy & Security in the VM.`,
        );
      }
      markDone("permissions");
      finish("permissions", missing.length ? `Terminal lacks ${permissionNames(missing)}` : "Terminal has Full Disk Access, Accessibility, Screen Recording and Input Monitoring");
    } else {
      report.step("permissions", "skipped");
    }

    const workerLabel = manifest.workerLabel ?? "macos-vm";
    if (!done("sign-in")) {
      begin("sign-in", "Signing the worker in…");
      await signIn(report, target, options.name, environment);
      markDone("sign-in");
      finish("sign-in", "The worker is signed in");
    } else {
      report.step("sign-in", "skipped");
    }

    if (!done("worker")) {
      begin("worker", "Starting the worker…");
      await settleDesktop(report, target, mac, "worker", vmScreen);
      const baseUrlOption = environment ? ` --base-url ${shellQuote(environment.baseUrl)}` : "";
      await guest(
        report,
        target,
        "worker",
        "key",
        `${shellQuote(`${GUEST_SETUP_FOLDER}/install-worker-launch-agent.sh`)} ${shellQuote(workerLabel)} ${shellQuote(options.name)} --no-start${baseUrlOption}` +
          ` && /bin/zsh -c ${shellQuote(START_WORKER_WINDOW)}`,
        { timeoutMs: 300_000 },
      );
      markDone("worker");
      finish("worker", `The worker ${workerLabel} runs in a Terminal window in the VM`);
    } else {
      report.step("worker", "skipped");
    }

    report.result({ vm: options.name, account: state.account, workerLabel, address: host });
    report.info(`VM ${options.name} is set up. Its account's password: ${"`"}otti-macos-vm password ${options.name}${"`"}.`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (current) report.step(current, "failed", message);
    report.error(current, message, error instanceof SetupFailure ? error.code : undefined);
    return 1;
  }
}

const TOOL_STEPS: Record<string, string> = {
  homebrew: "Installing the Command Line Tools and Homebrew…",
  packages: "Installing gh, node and bun…",
  clis: "Installing the CLIs…",
};

/** Run in the VM's account once its worker window's login item is written: opens the window unless the worker
 * already runs (the login item opens it at each login, a restart's included), then waits for the worker. */
const START_WORKER_WINDOW = [
  "label=dev.octomerge.worker-terminal",
  'domain="gui/$(id -u)"',
  "running() { pgrep -qf '(otti|r5d)-worker start'; }",
  "if ! running; then",
  '  if sudo -n launchctl print "$domain/$label" >/dev/null 2>&1; then',
  '    sudo -n launchctl kickstart "$domain/$label"',
  "  else",
  '    sudo -n launchctl bootstrap "$domain" "$HOME/Library/LaunchAgents/$label.plist"',
  "  fi",
  "fi",
  "for _ in {1..90}; do running && exit 0; sleep 2; done",
  "print -u2 \"The worker didn't start in its Terminal window in the VM.\"",
  "exit 1",
].join("\n");

/** Run as root in the VM: Remote Login accepts keys only. */
const KEY_ONLY_SSH = [
  "set -e",
  "mkdir -p /etc/ssh/sshd_config.d",
  "printf '%s\\n' '# otti-macos-vm setup: this Mac connects with its key only.' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' > /etc/ssh/sshd_config.d/100-otti-macos-vm.conf",
  "chmod 644 /etc/ssh/sshd_config.d/100-otti-macos-vm.conf",
  "grep -qE '^Include /etc/ssh/sshd_config.d/' /etc/ssh/sshd_config || { printf 'Include /etc/ssh/sshd_config.d/*\\n' | cat - /etc/ssh/sshd_config > /etc/ssh/sshd_config.otti && mv /etc/ssh/sshd_config.otti /etc/ssh/sshd_config; }",
].join("\n");

function warnings(report: SetupReporter, event: NativeEvent): void {
  if (event.event === "warning" && typeof event.message === "string") report.warning(event.message);
}

/** Creates the VM as `create --no-start` does, calling `onCreated` with its folder as soon as the runner reports it. */
async function createVM(
  options: SetupOptions,
  runner: NativeRunner,
  report: SetupReporter,
  setCurrent: (step: SetupStep) => void,
  onCreated: (bundle: string) => void,
): Promise<void> {
  let phase: "download" | "install" = "download";
  setCurrent("download");
  report.step("download", "running", "Downloading macOS…");
  const args = ["create", "--name", options.name, "--no-start", ...(options.workerLabel ? ["--worker-label", options.workerLabel] : []), ...options.createArgs];
  const result = await runNative(runner, args, {
    onEvent: (event) => {
      warnings(report, event);
      if (event.event === "result" && typeof event.path === "string" && event.path) {
        try {
          onCreated(event.path);
        } catch {
          // Saved again below, once create has ended.
        }
      }
      if (event.event !== "progress") return;
      const fraction = typeof event.fraction === "number" ? event.fraction : undefined;
      if (event.phase === "install") {
        if (phase === "download") {
          report.step("download", "done", "Downloaded macOS");
          phase = "install";
          setCurrent("install");
        }
        report.step("install", "running", "Installing macOS…", fraction);
      } else if (event.phase === "download" || event.phase === "restore_image") {
        report.step("download", "running", typeof event.message === "string" ? event.message : "Downloading macOS…", fraction);
      }
    },
  });
  if (result.code !== 0) throw new SetupFailure(withVmLimitHint(eventMessage(result.error) ?? "Could not create the VM."));
  if (phase === "download") report.step("download", "done", "Downloaded macOS");
  report.step("install", "done", "Installed macOS");
}

async function vmStatus(runner: NativeRunner, name: string): Promise<{ exists: boolean; running: boolean; path: string }> {
  const vm = await readVmState(runner, name);
  return { exists: vm.exists, running: isActive(vm.state), path: vm.path };
}

async function forceStop(runner: NativeRunner, name: string): Promise<void> {
  const result = await runNative(runner, ["stop", "--name", name, "--force"]);
  if (result.code !== 0) throw new SetupFailure(eventMessage(result.error) ?? `Could not stop VM ${name}.`);
  await waitFor(async () => !(await vmStatus(runner, name)).running, 60_000, `VM ${name} didn't stop.`);
}

/** Starts macOS once, so that it writes its first-boot state (its local directory, among others), until it has had
 * a network address for `settleMs` (Setup Assistant shows by then), then stops it: setup writes the account into the
 * stopped VM's disk. */
async function firstBoot(runner: NativeRunner, name: string, bundle: string, settleMs: number): Promise<void> {
  let started = false;
  let failure: string | null = null;
  const window = startAttachedRunner(runner, name, (event) => {
    if (event.event === "state" && event.state === "running") started = true;
    if (event.event === "error") failure = eventMessage(event);
  });
  let exited = false;
  void window.exited.then(() => (exited = true));
  await waitFor(async () => {
    if (exited) throw new SetupFailure(withVmLimitHint(failure ?? "The VM's window closed before macOS started."));
    return started;
  }, 120_000, "macOS didn't start.");
  const mac = readManifest(bundle).macAddress;
  if (!mac) throw new SetupFailure("The VM has no fixed network address in its manifest; this runner is too old for setup.");
  await waitFor(async () => readLeaseAddress(mac), 600_000, "macOS didn't get a network address on its first start.");
  await sleep(settleMs);
  await forceStop(runner, name);
  await window.exited;
}

async function waitFor<T>(check: () => Promise<T | null | false | undefined>, timeoutMs: number, failure: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(2_000);
  }
  throw new SetupFailure(failure);
}

/** Waits until the VM's shared folder, with the setup folder, is mounted in the guest (macOS mounts it at login),
 * mounting it as root when it doesn't appear. */
async function waitForSetupFolder(target: GuestTarget, authentication: "password" | "key", password: string): Promise<void> {
  const test = `test -f ${shellQuote(`${GUEST_SETUP_FOLDER}/setup-system.sh`)}`;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if ((await runGuestCommand(target, test, { authentication, timeoutMs: 30_000 })).code === 0) return;
    await sleep(3_000);
  }
  await runGuestCommand(target, `sudo -S -p '' /bin/zsh -c ${shellQuote(`mkdir -p "/Volumes/My Shared Files" && mount_virtiofs com.apple.virtio-fs.automount "/Volumes/My Shared Files"`)}`, {
    authentication,
    input: `${password}\n`,
    timeoutMs: 60_000,
  });
  if ((await runGuestCommand(target, test, { authentication, timeoutMs: 30_000 })).code !== 0) {
    throw new SetupFailure(`The VM's setup folder isn't at ${GUEST_SETUP_FOLDER}: macOS in the VM didn't mount the VM's shared folder.`);
  }
}

/** What a login opens in a VM that setup made: the worker's window and nothing else. macOS otherwise opens the apps
 * again that were open when it began to shut down, among them its first-login assistant when that ran in the session,
 * and Terminal its earlier windows. macOS doesn't start the assistant for an account with a ~/.skipbuddy, and one that
 * ends unanswered asks for another try (MiniBuddyLaunch). The runner's `provision` writes the same into a new VM's disk
 * (GuestProvisioner.openNothingAgain); this is for a VM that an earlier version made, and runs in its account's shell. */
export const OPEN_NOTHING_AGAIN = [
  "touch ~/.skipbuddy",
  "defaults write com.apple.loginwindow MiniBuddyLaunch -bool false",
  "defaults write com.apple.loginwindow TALLogoutSavesState -bool false",
  "defaults write com.apple.loginwindow TALBlockSavingAndLaunch -bool true",
  "defaults write com.apple.Terminal ApplePersistenceIgnoreState -bool true",
].join("; ");

/** Makes the VM's screen ready for the worker's window: the account logged in (ensureLoggedIn), and macOS's first-login
 * assistant answered, should it run all the same. */
async function settleDesktop(
  report: SetupReporter,
  target: GuestTarget,
  mac: string,
  step: SetupStep,
  vm: { name: string; stateRoot?: string },
): Promise<void> {
  await ensureLoggedIn(report, target, mac, step);
  await answerAssistant(report, target, step, vm, 60_000);
}

/** Answers macOS's first-login assistant with the KVM when it runs: quitting it logs the account out. macOS starts it
 * before the Dock, so none comes once the Dock runs, which it does within `waitMs`; but one that macOS opens again,
 * as an app that was open at the last shutdown, comes a moment later. */
async function answerAssistant(
  report: SetupReporter,
  target: GuestTarget,
  step: SetupStep,
  vm: { name: string; stateRoot?: string },
  waitMs: number,
): Promise<void> {
  const runs = async (process: string) =>
    (await runGuestCommand(target, `pgrep -xq ${shellQuote(process)}`, { authentication: "key", timeoutMs: 30_000 })).code === 0;
  const assistantRuns = () => runs("Setup Assistant");
  const deadline = Date.now() + waitMs;
  while (!(await assistantRuns()) && !(await runs("Dock")) && Date.now() < deadline) await sleep(2_000);
  if (waitMs) await sleep(3_000);
  if (!(await assistantRuns())) return;
  report.step(step, "running", "Answering macOS's first-login questions with the VM's KVM…");
  await answerFirstLoginAssistant(vm, assistantRuns, (answer) => report.output(step, `First login assistant: ${answer}`));
}

/** Waits until the account is logged in at the VM's screen, where the worker's window opens: macOS logs it in
 * automatically when it starts. If the account isn't logged in after a minute, the VM restarts once, which logs it in
 * again. */
async function ensureLoggedIn(report: SetupReporter, target: GuestTarget, mac: string, step: SetupStep): Promise<void> {
  const consoleUser = async () => {
    const result = await runGuestCommand(target, "stat -f %Su /dev/console", { authentication: "key", timeoutMs: 30_000 });
    return result.code === 0 ? result.stdout.trim() : "";
  };
  const loggedIn = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await consoleUser()) === target.user) return true;
      await sleep(3_000);
    }
    return false;
  };
  if (await loggedIn(60_000)) return;
  await restartGuest(report, target, mac, step, `${target.user} isn't logged in at the VM's screen: restarting macOS in the VM…`);
  if (!(await loggedIn(180_000))) {
    throw new SetupFailure(`macOS in the VM didn't log ${target.user} in automatically.`);
  }
}

/** Restarts macOS in the VM and waits until SSH answers again. */
async function restartGuest(report: SetupReporter, target: GuestTarget, mac: string, step: SetupStep, message: string): Promise<void> {
  report.step(step, "running", message);
  await runGuestCommand(target, "sudo -n shutdown -r now", { authentication: "key", timeoutMs: 30_000 });
  // Until macOS has gone down, the old session still answers.
  await sleep(20_000);
  target.host = await waitFor(async () => readLeaseAddress(mac), 300_000, "The VM got no network address after its restart.");
  await waitForGuest(target, "key", 600_000);
}

const PERMISSION_NAMES: Record<string, string> = {
  fullDiskAccess: "Full Disk Access",
  accessibility: "Accessibility",
  screenRecording: "Screen Recording",
  inputMonitoring: "Input Monitoring",
  postEvents: "posting input events",
};

const permissionNames = (keys: readonly string[]) => keys.map((key) => PERMISSION_NAMES[key] ?? key).join(", ");

/** What the runner's `provision` granted and Terminal lacks anyway, by the check Terminal runs in the VM
 * (check-privacy.command), by its keys: fullDiskAccess, accessibility, screenRecording, inputMonitoring and
 * postEvents. */
async function missingPrivacyPermissions(report: SetupReporter, target: GuestTarget): Promise<string[]> {
  const result = await guest(
    report,
    target,
    "permissions",
    "key",
    `rm -f /tmp/otti-privacy.json && open -a Terminal ${shellQuote(`${GUEST_SETUP_FOLDER}/check-privacy.command`)}` +
      " && for _ in {1..90}; do [ -f /tmp/otti-privacy.json ] && break; sleep 1; done && cat /tmp/otti-privacy.json",
    { timeoutMs: 180_000 },
  );
  let granted: { fullDiskAccess?: boolean; others?: Record<string, boolean> | null };
  try {
    granted = JSON.parse(result.trim().split("\n").pop() ?? "") as typeof granted;
  } catch {
    throw new SetupFailure("Terminal in the VM didn't report its privacy permissions.");
  }
  const missing = granted.fullDiskAccess ? [] : ["fullDiskAccess"];
  for (const key of ["accessibility", "screenRecording", "inputMonitoring", "postEvents"]) {
    if (granted.others && granted.others[key] === false) missing.push(key);
  }
  return missing;
}

/** Runs a command in the VM for a step, passing its output on, and fails the step when it fails. */
async function guest(
  report: SetupReporter,
  target: GuestTarget,
  step: SetupStep,
  authentication: "password" | "key",
  command: string,
  options: { input?: string; timeoutMs: number; onLine?: (line: string) => void },
): Promise<string> {
  const result = await runGuestCommand(target, command, {
    authentication,
    input: options.input,
    timeoutMs: options.timeoutMs,
    onStdoutLine: (line) => {
      report.output(step, line);
      options.onLine?.(line);
    },
    onStderrLine: (line) => report.output(step, line),
  });
  if (result.timedOut) throw new SetupFailure(`${step} took too long in the VM.`);
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-6).join("\n");
    throw new SetupFailure(`A command in the VM failed (status ${result.code})${detail ? `:\n${detail}` : "."}`);
  }
  return result.stdout;
}

/** The worker's sign-in, run in the VM with --json: its pending code becomes a `sign-in` event, and the command ends
 * once someone approves it. */
async function signIn(report: SetupReporter, target: GuestTarget, vmName: string, environment: GuestEnvironment | null): Promise<void> {
  const parser = new JsonObjectStream();
  let announced = false;
  const options = [
    "--access", "full", "--no-open", "--no-qr",
    "--device-name", `macOS VM (${vmName})`,
    ...(environment ? ["--base-url", environment.baseUrl] : []),
  ].map(shellQuote).join(" ");
  const command = `cli="$(command -v otti || command -v r5dctl)" && "$cli" --json auth login ${options}`;
  const result = await runGuestCommand(target, `/bin/zsh -lc ${shellQuote(command)}`, {
    authentication: "key",
    timeoutMs: 3_600_000,
    onStdoutLine: (line) => {
      for (const value of parser.push(`${line}\n`)) {
        if (!announced && value.status === "pending" && typeof value.userCode === "string") {
          announced = true;
          report.signIn({
            userCode: value.userCode,
            verificationUri: String(value.verificationUri ?? ""),
            verificationUriComplete: String(value.verificationUriComplete ?? value.verificationUri ?? ""),
            ...(typeof value.expiresAt === "string" ? { expiresAt: value.expiresAt } : {}),
          });
        }
      }
    },
    onStderrLine: (line) => report.output("sign-in", line),
  });
  if (result.code !== 0) {
    throw new SetupFailure(`The worker's sign-in didn't complete: ${(result.stderr.trim() || result.stdout.trim()).split("\n").slice(-3).join(" ")}`);
  }
}

/** Splits a stream of JSON objects, printed one after another (pretty-printed or not), into the objects. */
export class JsonObjectStream {
  private buffer = "";

  push(text: string): Record<string, unknown>[] {
    this.buffer += text;
    const values: Record<string, unknown>[] = [];
    for (;;) {
      const start = this.buffer.indexOf("{");
      if (start < 0) {
        this.buffer = "";
        return values;
      }
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let index = start; index < this.buffer.length; index += 1) {
        const character = this.buffer[index];
        if (inString) {
          if (escaped) escaped = false;
          else if (character === "\\") escaped = true;
          else if (character === '"') inString = false;
        } else if (character === '"') inString = true;
        else if (character === "{") depth += 1;
        else if (character === "}") {
          depth -= 1;
          if (depth === 0) {
            end = index;
            break;
          }
        }
      }
      if (end < 0) {
        this.buffer = this.buffer.slice(start);
        return values;
      }
      try {
        const value = JSON.parse(this.buffer.slice(start, end + 1)) as unknown;
        if (value && typeof value === "object" && !Array.isArray(value)) values.push(value as Record<string, unknown>);
      } catch {
        // Not JSON after all: skip past it.
      }
      this.buffer = this.buffer.slice(end + 1);
    }
  }
}

function readManifest(bundle: string): Manifest {
  try {
    return JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8")) as Manifest;
  } catch (error) {
    throw new SetupFailure(`Could not read the VM's manifest: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function newState(options: SetupOptions): SetupState {
  return { schema: 1, account: options.account, keychainAccount: randomUUID(), environment: options.environment, done: [] };
}

/** Gives the VM's setup folder this package's guest files: a VM made by an earlier version has that version's, which
 * may lack scripts setup runs or differ from them. Each file is replaced whole; the folder's hidden files (the VM's
 * name, its worker's label and its server) stay, and are written when missing. */
function refreshSetupFolder(bundle: string, bootstrapDir: string, vmName: string, workerLabel: string): void {
  const folder = path.join(bundle, "Shared", SETUP_FOLDER_NAME);
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o755 });
    for (const entry of fs.readdirSync(bootstrapDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const source = path.join(bootstrapDir, entry.name);
      const executable = /\.(command|sh)$/.test(entry.name) || (fs.statSync(source).mode & 0o111) !== 0;
      const temporary = path.join(folder, `.${entry.name}.${process.pid}.tmp`);
      fs.copyFileSync(source, temporary);
      fs.chmodSync(temporary, executable ? 0o755 : 0o644);
      fs.renameSync(temporary, path.join(folder, entry.name));
    }
    for (const [file, value] of [[".otti-vm-name", vmName], [".otti-worker-label", workerLabel]] as const) {
      const target = path.join(folder, file);
      if (!fs.existsSync(target)) fs.writeFileSync(target, `${value}\n`, { mode: 0o644 });
    }
  } catch (error) {
    throw new SetupFailure(`Could not update the VM's setup folder at ${folder}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function loadState(bundle: string): SetupState | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(bundle, STATE_FILE), "utf8");
  } catch {
    return null;
  }
  const value = JSON.parse(text) as Partial<SetupState>;
  if (value.schema !== 1 || typeof value.account !== "string" || typeof value.keychainAccount !== "string" || !Array.isArray(value.done)) {
    throw new SetupFailure(`The VM's ${STATE_FILE} isn't one this version of setup wrote.`);
  }
  return { schema: 1, account: value.account, keychainAccount: value.keychainAccount, environment: value.environment ?? null, done: value.done };
}

function saveState(bundle: string, state: SetupState): void {
  const file = path.join(bundle, STATE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** How to reach the account of a VM that setup made with this Mac's key: null for a VM it didn't make or didn't get that
 * far with, and for one without a network address. */
export function guestTarget(bundle: string, vmName: string): GuestTarget | null {
  const directory = path.join(bundle, SSH_FOLDER_NAME);
  try {
    const state = loadState(bundle);
    const keychainItem = keychainItemOf(bundle, vmName);
    const mac = readManifest(bundle).macAddress;
    const host = mac ? readLeaseAddress(mac) : null;
    if (!state || !keychainItem || !host || !fs.existsSync(sshKeyPath(directory))) return null;
    return { vmName, user: state.account, host, directory, keychainItem };
  } catch {
    // Its files aren't ones this version of setup wrote.
    return null;
  }
}

/** The keychain item of a VM's account password, from its setup state; null for a VM setup didn't make. */
export function keychainItemOf(bundle: string, vmName: string): KeychainItem | null {
  const state = loadState(bundle);
  return state ? { account: state.keychainAccount, label: `Octomerge macOS VM ${vmName} (${state.account})` } : null;
}
