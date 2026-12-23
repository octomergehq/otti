import type { CommandNames } from "@ricsam/r5d-api/command-names";
import { withCommandNames } from "@ricsam/r5d-api/command-names";
import { prepareEnvironmentBootstrap, validateVmName, type GuestEnvironment } from "../cli";
import { deletePassword, readPassword, type KeychainItem } from "./keychain";
import { runNative, eventMessage, type NativeRunner } from "./native";
import { keychainItemOf, loadState, runSetup } from "./setup";

type Output = { write: (value: string | Uint8Array) => unknown };

export type SetupCommandContext = {
  executable: string;
  env: NodeJS.ProcessEnv;
  bootstrapDir: string;
  environment: GuestEnvironment | null;
  names: CommandNames;
  stdout: Output;
};

const DEFAULT_NAME = "otti-macos";

const SETUP_HELP = `Usage: r5d-macos-vm setup [name] [options]

Sets up a macOS VM without anyone at its screen, and goes on where it stopped
when run again:
  1. checks this Mac, downloads macOS from Apple and installs it in a new VM
     (name: otti-macos by default);
  2. starts it once, then writes an administrator account into its disk, with
     a generated password kept in this Mac's login keychain, automatic login,
     no Setup Assistant, no sleep and Remote Login;
  3. starts it again, connects over SSH and gives the account sudo without a
     password; SSH then accepts only this Mac's key for the VM;
  4. installs the Command Line Tools, Homebrew, gh, node, bun and the CLIs;
  5. checks Terminal's privacy permissions, and switches on any that is
     missing in System Settings with the VM's KVM;
  6. signs the VM's worker in (approve the code it shows with Full access)
     and starts it in a Terminal window in the VM.

Options:
  --account <name>        The account's short name (default: otti)
  --full-name <name>      Its full name (default: Otti)
  --worker-label <label>  The worker's label (default: macos-vm)
  --adopt                 Set up a VM that exists but that setup didn't make
                          (it adds the account to it and changes its login)
  --cpus <count>, --memory-bytes <bytes>, --disk-bytes <bytes>, --ipsw <path>,
  --keep-ipsw             As for create
  --base-url <origin> --registry <origin> [--cli-version <version>]
                          Another server than Octomerge, as for create
  --json                  One JSON event per line (steps, the sign-in code)
  --state-root <path>     The VM storage folder

Agents get full access to a VM setup makes: it is meant for them alone.
`;

function usage(message: string): never {
  throw new Error(message);
}

function takeValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("-")) usage(`Missing value for ${flag}.`);
  return value;
}

export async function runSetupCommand(args: readonly string[], context: SetupCommandContext): Promise<number> {
  let json = false;
  let stateRoot: string | undefined;
  let name: string | undefined;
  let account = "otti";
  let fullName = "Otti";
  let workerLabel: string | undefined;
  let seenCommand = false;
  let adopt = false;
  const createArgs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    switch (arg) {
      case "setup":
        if (seenCommand) usage("setup may be given only once.");
        seenCommand = true;
        break;
      case "-h":
      case "--help":
        context.stdout.write(withCommandNames(SETUP_HELP, context.names));
        return 0;
      case "--json":
        json = true;
        break;
      case "--state-root":
        stateRoot = takeValue(args, index, arg);
        index += 1;
        break;
      case "--name":
        name = takeValue(args, index, arg);
        index += 1;
        break;
      case "--account":
        account = takeValue(args, index, arg);
        index += 1;
        break;
      case "--full-name":
        fullName = takeValue(args, index, arg);
        index += 1;
        break;
      case "--worker-label":
        workerLabel = takeValue(args, index, arg);
        index += 1;
        break;
      case "--cpus":
      case "--memory-bytes":
      case "--disk-bytes":
      case "--ipsw":
        createArgs.push(arg, takeValue(args, index, arg));
        index += 1;
        break;
      case "--keep-ipsw":
        createArgs.push(arg);
        break;
      case "--adopt":
        adopt = true;
        break;
      default:
        if (arg.startsWith("-") || name !== undefined) usage(`Unknown or misplaced argument for setup: ${arg}`);
        name = arg;
    }
  }
  name ??= DEFAULT_NAME;
  validateVmName(name);
  if (workerLabel !== undefined) validateVmName(workerLabel);
  if (!/^[a-z_][a-z0-9_.-]{0,30}$/.test(account)) {
    usage("--account must start with a lowercase letter and hold at most 31 lowercase letters, digits, dots, underscores or hyphens.");
  }
  const environmentCopy = context.environment
    ? prepareEnvironmentBootstrap(context.bootstrapDir, context.environment, { command: context.names.macosVm })
    : null;
  try {
    createArgs.push("--bootstrap-dir", environmentCopy?.directory ?? context.bootstrapDir);
    const runner: NativeRunner = { executable: context.executable, env: context.env, ...(stateRoot ? { stateRoot } : {}) };
    return await runSetup(
      {
        name,
        account,
        fullName,
        ...(workerLabel ? { workerLabel } : {}),
        environment: context.environment,
        createArgs,
        bootstrapDir: context.bootstrapDir,
        adopt,
        json,
      },
      runner,
      context.stdout,
    );
  } finally {
    environmentCopy?.remove();
  }
}

/** `password [name]`: prints the password setup generated for the VM's account, from the login keychain. */
export async function runPasswordCommand(args: readonly string[], context: SetupCommandContext): Promise<number> {
  let json = false;
  let stateRoot: string | undefined;
  let name: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "password") continue;
    if (arg === "--json") json = true;
    else if (arg === "--state-root") {
      stateRoot = takeValue(args, index, arg);
      index += 1;
    } else if (arg === "--name") {
      name = takeValue(args, index, arg);
      index += 1;
    } else if (!arg.startsWith("-") && name === undefined) name = arg;
    else usage(`Unknown or misplaced argument for password: ${arg}`);
  }
  name ??= DEFAULT_NAME;
  validateVmName(name);
  const runner: NativeRunner = { executable: context.executable, env: context.env, ...(stateRoot ? { stateRoot } : {}) };
  const status = await runNative(runner, ["status", "--name", name]);
  if (status.code !== 0) usage(eventMessage(status.error) ?? `Could not find VM ${name}.`);
  const bundle = String(status.result?.path ?? "");
  const state = loadState(bundle);
  const item = keychainItemOf(bundle, name);
  if (!state || !item) usage(`VM ${name} wasn't made by setup: its account's password is the one chosen in its Setup Assistant.`);
  const password = await readPassword(item);
  if (password === null) usage(`The password of ${state.account} in VM ${name} isn't in this Mac's login keychain.`);
  context.stdout.write(json ? `${JSON.stringify({ event: "result", ok: true, vm: name, account: state.account, password })}\n` : `${password}\n`);
  return 0;
}

/** The keychain item of the password setup gave VM `name`'s account, or null for a VM setup didn't make. `delete
 * --purge` removes it with the VM; a VM moved to the Trash keeps it, since it can be put back. */
export async function passwordItemOf(runner: NativeRunner, name: string): Promise<KeychainItem | null> {
  const status = await runNative(runner, ["status", "--name", name]);
  if (status.code !== 0) return null;
  return keychainItemOf(String(status.result?.path ?? ""), name);
}

export { deletePassword };
