import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import {
  findPackageRoot,
  findPackageVersion,
  readNativeArtifactManifest,
  type NativeArtifactManifest,
} from "./artifact-manifest";
import { readHostInformation, validateHostInformation, type HostInformation } from "./host";
import { defaultCacheRoot, ensureNativeRuntime, pruneObsoleteNativeRuntimes, type RuntimeDependencies } from "./native-runtime";
import { runKvm } from "./kvm/kvm";
import { deletePassword, passwordItemOf, runPasswordCommand, runSetupCommand } from "./setup/command";
import { runStartDetached, runStop } from "./vm-commands";
import { R5D_COMMANDS, withCommandNames, type CommandNames } from "@ricsam/r5d-api/command-names";

declare const __filename: string | undefined;

function defaultModulePath(): string {
  if (typeof __filename === "string") return __filename;
  return fileURLToPath(import.meta.url);
}

const HELP = `Usage: r5d-macos-vm <command> [options]

Commands:
  doctor [--json]                 Check host and native virtualization support
  setup [name] [...]              Set up a VM without anyone at its screen:
                                  download and install macOS, create the
                                  administrator otti (password in the login
                                  keychain), install the tools and start a
                                  signed-in worker (setup --help)
  password [name]                 Print the password setup gave the VM's account
  create [name] [...]             Download macOS from Apple and create a VM
                                  whose Setup Assistant you finish yourself
  list [--json]                   List locally managed VMs
  status [name] [--json]          Show VM state
  start [name] [--detach]         Start a VM in its window, which runs as long as
                                  the command does; with --detach it runs on by
                                  itself, and the command ends once macOS runs
  run [name] [--detach]           Alias for start
  stop [name] [--timeout <seconds>] [--force]
                                  Shut down macOS in a VM and wait for that (120
                                  seconds by default); --force cuts its power
  delete <name> --yes [--purge]   Move a VM to Trash, or permanently purge it
  kvm <action> [...]              The screen, keyboard and pointer of a running
                                  VM: screenshot, click, move, drag, scroll,
                                  type, key (kvm --help)
  cache prune                     Remove restore images and old native runners
  --version                       Show the package version

The VM's worker serves Octomerge (https://octomerge.dev) unless setup or create names another environment:
  --base-url <origin>             Its https origin, such as https://octomerge.example.com
  --registry <origin>             Its npm registry's https origin (with --base-url)
  --cli-version <version>         The CLI release to install (default: latest)

`;

type CliDependencies = {
  modulePath?: string;
  packageVersion?: string;
  manifestPath?: string;
  bootstrapDir?: string;
  hostInformation?: HostInformation;
  runtime?: RuntimeDependencies;
  ensureRuntime?: (manifest: NativeArtifactManifest, dependencies?: RuntimeDependencies) => Promise<string>;
  /** Runs the native runner; `env` names the command it was started by for its usage and errors (HostCommand in
   * native/R5DMacOSVM) and this package's guest setup folder. */
  invokeNative?: (executable: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>;
  pruneRuntimes?: (currentExecutable: string, cacheRoot?: string) => Promise<string[]>;
  stdout?: { write: (value: string | Uint8Array) => unknown };
  /** The names its help uses: Octomerge's when its front door `otti-macos-vm`
   * started it (front-door.ts), else the working packages' own. */
  names?: CommandNames;
};

function findBootstrapDirectory(modulePath: string): string {
  const packageRoot = findPackageRoot(modulePath);
  const candidate = packageRoot ? path.join(packageRoot, "bootstrap") : null;
  if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
  throw new Error("The guest bootstrap assets are missing. Reinstall @ricsam/r5d-macos-vm.");
}

const NAMED_COMMANDS = new Set(["create", "run", "start", "status", "stop", "delete", "delete-check"]);

export function validateVmName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(name)) {
    throw new Error("VM names must start with a letter or number and contain at most 63 letters, numbers, dots, underscores, or hyphens.");
  }
}

/** Where the command is in `args`, after the options that may precede it; -1 for none. */
export function findCommandIndex(args: readonly string[]): number {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--json") continue;
    if (args[index] === "--state-root") {
      index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

/** The server a new VM's worker serves: its origin, its npm registry and,
 * optionally, the CLI release to install. Without one the guest uses
 * Octomerge, https://octomerge.dev, its registry https://npm.octomerge.dev and
 * their latest CLIs. */
export type GuestEnvironment = { baseUrl: string; registry: string; cliVersion?: string };

const ENVIRONMENT_OPTIONS = ["--base-url", "--registry", "--cli-version"] as const;
type EnvironmentOption = (typeof ENVIRONMENT_OPTIONS)[number];

/** The file in the guest's setup folder that names the server. */
export const GUEST_ENVIRONMENT_FILE = ".otti-environment";

/** Tells the native runner the command it was started by, which its usage and
 * errors name. */
export const NATIVE_COMMAND_ENV = "OTTI_MACOS_VM_COMMAND";

/** Names the guest setup folder of this package for the native runner: create
 * copies it into a new VM, and the runner gives it to a VM created by an
 * earlier version, instead of that VM's earlier folder (GuestSetup in
 * native/R5DMacOSVM). */
export const NATIVE_BOOTSTRAP_ENV = "OTTI_MACOS_VM_BOOTSTRAP";

// The guest's Install Octomerge.command checks the values again with these patterns.
// An https origin: a DNS name whose last label starts with a letter, and an
// optional port.
const ENVIRONMENT_ORIGIN =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[1-9][0-9]{0,4})?$/;
// A CLI release as a server's registry publishes it: an environment's build or production's.
const CLI_RELEASE =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-(?:rev\.g[0-9a-f]{40}|prod\.[1-9][0-9]*\.g[0-9a-f]{40})$/;

/** An https origin such as https://octomerge.dev, returned lowercase and without the
 * default port: a host name and an optional port, without credentials, path,
 * query or fragment (a trailing slash is allowed). A rejected value is not
 * echoed, since a malformed one may carry a secret. */
export function parseEnvironmentOrigin(value: string, option: string): string {
  const invalid = () =>
    new Error(`${option} must be an https origin such as https://octomerge.dev: a host name and an optional port, without a path, query, fragment or credentials.`);
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/?$/.test(value)) throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if (!ENVIRONMENT_ORIGIN.test(url.origin) || url.hostname.length > 253) throw invalid();
  return url.origin;
}

export function parseCliVersion(value: string): string {
  if (!CLI_RELEASE.test(value)) {
    throw new Error("--cli-version must be a published CLI release, such as 0.0.195-rev.g<40-hex commit> or 0.0.195-prod.<serial>.g<40-hex commit>.");
  }
  return value;
}

/** Takes create's environment options out of `args`, since the native runner
 * does not know them, and checks them. `--base-url` and `--registry` name one
 * environment, whose registry serves only its own CLIs, so they come together,
 * and `--cli-version` pins one of its releases. */
export function extractGuestEnvironment(args: readonly string[]): { args: string[]; environment: GuestEnvironment | null } {
  const remaining: string[] = [];
  const values = new Map<EnvironmentOption, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const option = ENVIRONMENT_OPTIONS.find((candidate) => candidate === arg);
    if (!option) {
      remaining.push(arg);
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("-")) throw new Error(`Missing value for ${option}.`);
    if (values.has(option)) throw new Error(`${option} may be given only once.`);
    values.set(option, value);
    index += 1;
  }
  if (values.size === 0) return { args: remaining, environment: null };
  if (!["create", "setup"].includes(remaining[findCommandIndex(remaining)] ?? "")) {
    throw new Error("--base-url, --registry and --cli-version apply only to setup and create.");
  }
  const baseUrl = values.get("--base-url");
  const registry = values.get("--registry");
  const cliVersion = values.get("--cli-version");
  if (baseUrl === undefined || registry === undefined) {
    throw new Error(
      "--base-url and --registry name one environment, whose registry serves only its own CLIs: give both (--cli-version needs them too), or neither for Octomerge.",
    );
  }
  return {
    args: remaining,
    environment: {
      baseUrl: parseEnvironmentOrigin(baseUrl, "--base-url"),
      registry: parseEnvironmentOrigin(registry, "--registry"),
      ...(cliVersion === undefined ? {} : { cliVersion: parseCliVersion(cliVersion) }),
    },
  };
}

/** `.otti-environment`: one key=value line per setting. The guest checks each
 * line and never sources or evaluates the file. */
export function guestEnvironmentFile(environment: GuestEnvironment): string {
  const lines = [`base-url=${environment.baseUrl}`, `registry=${environment.registry}`];
  if (environment.cliVersion !== undefined) lines.push(`cli-version=${environment.cliVersion}`);
  return `${lines.join("\n")}\n`;
}

/** Copies the guest setup's files and folders with their permissions, as the
 * native runner then copies them into the VM. */
function copyBootstrapDirectory(source: string, destination: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(source);
  } catch {
    throw new Error(`The guest bootstrap directory does not exist at ${source}.`);
  }
  if (!stat.isDirectory()) throw new Error(`The guest bootstrap directory is not a directory: ${source}.`);
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      copyBootstrapDirectory(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(to, fs.statSync(from).mode & 0o777);
    } else {
      throw new Error(`The guest bootstrap directory may hold only files and folders, not ${from}.`);
    }
  }
  fs.chmodSync(destination, stat.mode & 0o777);
}

/** A private temporary copy of the guest bootstrap directory `source` with
 * `.otti-environment` added, for the native runner to copy into the new VM.
 * `remove` deletes it, and names `command` in its warning when it can't. */
export function prepareEnvironmentBootstrap(
  source: string,
  environment: GuestEnvironment,
  { temporaryRoot = os.tmpdir(), command = R5D_COMMANDS.macosVm }: { temporaryRoot?: string; command?: string } = {},
): { directory: string; remove: () => void } {
  const root = fs.mkdtempSync(path.join(temporaryRoot, "otti-macos-vm-bootstrap-"));
  const remove = () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      process.stderr.write(
        `${command}: could not remove the temporary guest setup copy at ${root}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };
  try {
    const directory = path.join(root, "bootstrap");
    copyBootstrapDirectory(path.resolve(source), directory);
    const file = path.join(directory, GUEST_ENVIRONMENT_FILE);
    fs.writeFileSync(file, guestEnvironmentFile(environment), { mode: 0o644 });
    // Readable in the guest like the native runner's .otti-worker-label, whatever the umask.
    fs.chmodSync(file, 0o644);
    return { directory, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

/** Points create's `--bootstrap-dir` at a private copy of that directory with
 * the environment added. */
function useEnvironmentBootstrap(nativeArgs: string[], environment: GuestEnvironment, command: string): { remove: () => void } {
  const valueIndex = nativeArgs.indexOf("--bootstrap-dir") + 1;
  const source = nativeArgs[valueIndex];
  if (valueIndex === 0 || !source || source.startsWith("-")) throw new Error("Missing value for --bootstrap-dir.");
  const copy = prepareEnvironmentBootstrap(source, environment, { command });
  nativeArgs[valueIndex] = copy.directory;
  return copy;
}

export function normalizeNativeArguments(args: readonly string[], bootstrapDir: string): string[] {
  const normalized = [...args];
  const commandIndex = findCommandIndex(normalized);
  if (commandIndex < 0) return normalized;
  const command = normalized[commandIndex]!;

  if (NAMED_COMMANDS.has(command)) {
    const nameOptionIndex = normalized.indexOf("--name");
    if (nameOptionIndex >= 0) {
      const name = normalized[nameOptionIndex + 1];
      if (!name || name.startsWith("-")) throw new Error("Missing value for --name.");
      validateVmName(name);
    } else {
      let positionalIndex = commandIndex + 1;
      while (normalized[positionalIndex] === "--json" || normalized[positionalIndex] === "--state-root") {
        if (normalized[positionalIndex] === "--state-root") positionalIndex += 2;
        else positionalIndex += 1;
      }
      const positionalName = normalized[positionalIndex];
      if (positionalName && !positionalName.startsWith("-")) {
        validateVmName(positionalName);
        normalized.splice(positionalIndex, 1, "--name", positionalName);
      }
    }
  }

  if (command === "create" && !normalized.includes("--bootstrap-dir")) {
    normalized.push("--bootstrap-dir", bootstrapDir);
  }
  return normalized;
}

// Forwarded to the native process for as long as it runs, so the wrapper
// outlives it however it is stopped and removes create's temporary guest setup
// copy once it has exited.
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export const invokeNativeProcess = (executable: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], { stdio: "inherit", shell: false, env });
    // bun-types 1.4.0 shadows every inherited listener-removal overload on
    // Process with a "memoryPressure"-only one; listen via the generic
    // EventEmitter surface instead.
    const processEvents: NodeJS.EventEmitter = process;
    const forwardSignal = (signal: NodeJS.Signals) => {
      child.kill(signal);
    };
    for (const signal of FORWARDED_SIGNALS) processEvents.on(signal, forwardSignal);
    const stopForwarding = () => {
      for (const signal of FORWARDED_SIGNALS) processEvents.removeListener(signal, forwardSignal);
    };
    child.once("error", (error) => {
      stopForwarding();
      reject(error);
    });
    child.once("close", (code, signal) => {
      stopForwarding();
      if (signal) resolve(128 + (os.constants.signals[signal] ?? 15));
      else resolve(code ?? 1);
    });
  });

function resolveManifestPath(modulePath: string, explicitPath?: string): string {
  if (explicitPath) return path.resolve(explicitPath);
  const packageRoot = findPackageRoot(modulePath);
  const candidate = packageRoot ? path.join(packageRoot, "native-artifact.json") : null;
  if (!candidate || !fs.existsSync(candidate)) {
    throw new Error("The native artifact manifest is missing. Reinstall @ricsam/r5d-macos-vm.");
  }
  return candidate;
}

export async function runCli(args: readonly string[], dependencies: CliDependencies = {}): Promise<number> {
  const modulePath = dependencies.modulePath ?? defaultModulePath();
  const stdout = dependencies.stdout ?? process.stdout;
  const names = dependencies.names ?? R5D_COMMANDS;

  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    stdout.write(withCommandNames(HELP, names));
    return 0;
  }
  // The KVM talks to a running VM's runner and its VNC server: it needs
  // neither the native app nor this host's checks.
  const kvmIndex = findCommandIndex(args);
  if (kvmIndex >= 0 && args[kvmIndex] === "kvm") {
    return runKvm([...args.slice(0, kvmIndex), ...args.slice(kvmIndex + 1)], { stdout, names });
  }

  const packageVersion = dependencies.packageVersion ?? findPackageVersion(modulePath);
  // Always the package's own name: the front door answers its own (front-door.ts).
  if (args[0] === "--version" || args[0] === "-v" || args[0] === "version") {
    stdout.write(`r5d-macos-vm ${packageVersion}\n`);
    return 0;
  }

  const request = extractGuestEnvironment(args);
  validateHostInformation(dependencies.hostInformation ?? (await readHostInformation()));
  const manifest = readNativeArtifactManifest(resolveManifestPath(modulePath, dependencies.manifestPath), packageVersion);
  const executable = await (dependencies.ensureRuntime ?? ensureNativeRuntime)(manifest, dependencies.runtime);
  const bootstrapDir = dependencies.bootstrapDir ?? findBootstrapDirectory(modulePath);
  const nativeEnv = { ...process.env, [NATIVE_COMMAND_ENV]: names.macosVm, [NATIVE_BOOTSTRAP_ENV]: path.resolve(bootstrapDir) };
  const requestedCommand = request.args[findCommandIndex(request.args)];
  if (requestedCommand === "setup" || requestedCommand === "password") {
    const context = { executable, env: nativeEnv, bootstrapDir, environment: request.environment, names, stdout };
    return requestedCommand === "setup" ? runSetupCommand(request.args, context) : runPasswordCommand(request.args, context);
  }
  if (requestedCommand === "stop") return runStop(request.args, { executable, env: nativeEnv, names, stdout });
  if ((requestedCommand === "start" || requestedCommand === "run") && request.args.includes("--detach")) {
    return runStartDetached(request.args, { executable, env: nativeEnv, names, stdout });
  }
  const nativeArgs = normalizeNativeArguments(request.args, bootstrapDir);
  const environmentBootstrap = request.environment ? useEnvironmentBootstrap(nativeArgs, request.environment, names.macosVm) : null;
  // A VM that setup made keeps its account's password in the login keychain until it is purged.
  const purgedName = requestedCommand === "delete" && nativeArgs.includes("--purge") && nativeArgs.includes("--yes")
    ? nativeArgs[nativeArgs.indexOf("--name") + 1]
    : undefined;
  const stateRootIndex = nativeArgs.indexOf("--state-root");
  const purgedPassword = purgedName
    ? await passwordItemOf(
        { executable, env: nativeEnv, ...(stateRootIndex >= 0 && nativeArgs[stateRootIndex + 1] ? { stateRoot: nativeArgs[stateRootIndex + 1] } : {}) },
        purgedName,
      )
    : null;
  let exitCode: number;
  try {
    exitCode = await (dependencies.invokeNative ?? invokeNativeProcess)(executable, nativeArgs, nativeEnv);
  } finally {
    environmentBootstrap?.remove();
  }
  if (exitCode === 0 && purgedPassword) {
    try {
      await deletePassword(purgedPassword);
    } catch (error) {
      process.stderr.write(`${names.macosVm}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  const commandIndex = findCommandIndex(nativeArgs);
  if (exitCode === 0 && commandIndex >= 0 && nativeArgs[commandIndex] === "cache" && nativeArgs[commandIndex + 1] === "prune") {
    await (dependencies.pruneRuntimes ?? pruneObsoleteNativeRuntimes)(
      executable,
      dependencies.runtime?.cacheRoot ?? defaultCacheRoot(),
    );
  }
  return exitCode;
}

export function getHelpText(): string {
  return HELP;
}
