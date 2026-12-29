import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { R5dctlApiError, R5dctlAccountInstructionsError, type R5dctlClient, type R5dctlAccountEnvironmentEntry, type R5dctlAccountStatus, type R5dctlBrowserSummary, type R5dctlWorkerRemoval, type R5dctlWorkerSummary, type R5dctlWorkspaceIncident, type WorkerNotTakingWorkStatus } from "@ricsam/r5d-api";
import { chromeUpdate, chromeUpdateSteps, chromeVersion } from "@ricsam/r5d-api/chrome-update";
import { parseWorkerDescription } from "@ricsam/r5d-api/client-identity";
import { OTTI_COMMANDS } from "@ricsam/r5d-api/command-names";
import { CREDENTIAL_SCOPES, describeCredentialScopes, normalizeCredentialScopes, REMOTE_ROLES, type CredentialScope } from "@ricsam/r5d-api/credential-scopes";
import { LOSS_TEXT, machineSignOutPlan, sameUse, type CredentialUse, type MachineSignOutPlan, type MachineUse, type SignInAccess } from "@ricsam/r5d-api/credential-uses";
import { MAX_COMMAND_SLOTS, MIN_COMMAND_SLOTS, parseCommandSlots } from "@ricsam/r5d-api/worker-capacity";
import { lifetimeFields, lifetimeText, type EnvLifetimeRule } from "@ricsam/r5d-api/env-lifetime";
import { ENVIRONMENT_TOO_LARGE, ENVIRONMENT_TOTAL_MAX_BYTES, ENVIRONMENT_VALUE_MAX_BYTES, ENVIRONMENT_VALUE_TOO_LARGE, environmentSize, environmentValueProblem } from "@ricsam/r5d-api/environment-limits";
import { LIFETIME_HELP, LIFETIME_USAGE, LIFETIME_VALUE_FLAGS, lifetimeFlag, NO_LIFETIME_FLAG, storedLifetimeProblem } from "./lifetime-flags";
import { ACCOUNT_GIT_IDENTITY_HELP_ENTRIES, executeGitIdentityCommand, GIT_IDENTITY_HELP_NOTES, parseGitIdentityCommand, type GitIdentityCommand } from "./git-identity";

export const ACCOUNT_HELP_ENTRIES = [
  {
    usage: "account status",
    description:
      "Show account setup readiness (models, workers, browsers, plan, access) with direct browser URLs for anything missing; --json prints structured readiness fields with no secret values.",
  },
  {
    usage: "account workers list",
    description:
      "List every worker with its role (workspace, or a remote by what its commands get: remote (full), signed in with Full access, gets your secrets and the agent credential; remote (secrets) gets your secrets without the agent credential; remote (restricted) gets none of your secrets), connection state, platform, running version, shell, agent command slots in use, host load and description. A worker that is connected but takes no work (its keeper doesn't answer) reads as not taking work, with since when and why: its requests are refused and its conversations wait until it takes work again; --json gives it as notTakingWork.",
  },
  {
    usage: "account workers set <label> [--description <text>] [--command-slots <n|default>] [--keep-awake <on|off>]",
    description: `Describe what a worker is for, in one line of at most 200 characters (agents read it when they choose a worker; an empty text clears it), choose how many agent commands it runs at once (${MIN_COMMAND_SLOTS} to ${MAX_COMMAND_SLOTS}, or default), or choose whether its computer is kept awake while agents work on it (on by default).`,
  },
  {
    usage: "account workers shutdown <label> [--sign-out|--sign-out-machine]",
    description:
      "Shut a connected worker or remote down, as its settings' Shut down does: it publishes what it can, stops (its commands and terminals end) and exits with code 78, and it stays on your lists, disconnected, until it starts again on its machine. Its files stay there. By default its sign-in stays as it is, so it connects again when it starts; --sign-out takes away only that machine's access (otti and anything else on the machine stay signed in, and a sign-in nothing else uses is revoked), and --sign-out-machine revokes the sign-in, signing out everything on the machine. A revoked sign-in takes it off your lists too, until it signs in again. A release that can't be asked to stop needs --sign-out or --sign-out-machine: it stops once its sign-in changes. One that goes offline before it answered has 5 minutes to come back; then its sign-in changes all the same, or, where that stays, the shutdown fails, since the machine connects again once it is back. Changing the sign-in takes Full access.",
  },
  {
    usage: "account workers remove <label> [--keep-files] [--sign-out-machine|--keep-sign-in] [--force]",
    description:
      "Remove a worker or remote from your account, as its settings' Remove does: its sign-in loses what the machine needs, it leaves your lists, and its registration and update history is deleted (chats keep what ran there). A connected one first publishes what it can, then stops for good (its commands and terminals end) and deletes its data directory on its machine: its copy of your workspace, its logs and downloaded updates, and files that exist only there, such as ignored files and artifacts. --keep-files leaves its files there. When it can't publish everything, nothing changes and the command lists what: where a workspace remediation repairs that, remove it again once it is over, and nothing is lost; --force removes it anyway and deletes them. An offline one's files stay on its machine and may include your secrets: the command says where they are and how to delete them. One that goes offline before it answered has 5 minutes to come back, then it is removed like an offline one. By default only that machine's access goes, so otti and anything else on the machine stay signed in; a sign-in nothing else uses, or an enrollment's, is revoked. --sign-out-machine revokes the sign-in, signing out everything on the machine; --keep-sign-in leaves it as it is, so the machine stays signed in (a connected one stops all the same; one whose release can't be asked to stop needs another choice). Changing the sign-in takes Full access.",
  },
  {
    usage: "account browsers list",
    description: "List every browser with its connection state, which one is the account's default (and, run by an agent, which one its conversation uses), its running version, source revision and update policy, its label, its host and its Chrome. Where a newer Chrome is out that the browser can't take by itself, on Linux, the list says so and what to do.",
  },
  {
    usage: "account browsers default <label-or-id>",
    description: "Make a browser the account's default: chats that haven't chosen a browser in their composer use it from their next browser action. Nothing already started moves.",
  },
  {
    usage: "account browsers shutdown <label-or-id> [--sign-out|--sign-out-machine]",
    description: `Shut a connected browser down, as its settings' Shut down does: ${OTTI_COMMANDS.browser} stops on its computer after its current browser action, as Ctrl+C stops it, and exits with code 78; it stays on your lists, disconnected, until it starts again there, and chats that use it fail their browser actions meanwhile. Its Chrome profile, with its sign-ins and downloads, stays on that computer. By default its sign-in stays as it is, so it connects again when it starts; once it stopped, --sign-out takes away only its Browser access (otti and anything else on the computer stay signed in, and a sign-in nothing else uses is revoked), and --sign-out-machine revokes the sign-in, signing out everything on the computer. A browser that is offline, or whose release can't be asked to stop, is refused, and nothing changes. Changing the sign-in takes Full access.`,
  },
  {
    usage: "account browsers remove <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]",
    description:
      "Remove a browser from your account, as its settings' Remove does: a connected one is shut down first, as account browsers shutdown does, and the command waits until it stopped. Then it leaves your lists, its registration history is deleted (chats keep what ran there, and those that chose it use the default browser again), and its sign-in loses Browser access. By default only that access goes, so otti and anything else on the computer stay signed in; a sign-in nothing else uses is revoked. --sign-out-machine revokes the sign-in, signing out everything on the computer; --keep-sign-in leaves it as it is, so the browser comes back if it starts again. Removing the default browser needs --default naming the browser that becomes the default, unless it is your only one: without it, nothing changes and the command lists the browsers to choose from. Changing the sign-in takes Full access.",
  },
  { usage: "account instructions get", description: "Write account AGENTS.md exactly to stdout, nothing when there is none; --json prints its content, updatedAt and exists (false when there is no file)." },
  {
    usage: "account instructions set (--file <path>|--stdin)",
    description: "Replace canonical account AGENTS.md with conflict checks; no online worker needed. Empty input saves an empty file, which gives agents nothing: account instructions delete removes the file.",
  },
  {
    usage: "account instructions delete",
    description: "Delete canonical account AGENTS.md, so agents receive no account instructions; like set, it deletes only the version it read and keeps one saved since. Succeeds when there is none; no online worker needed.",
  },
  { usage: "account env list", description: "List account secrets and environment variables: each name, whether it is a secret or plain variable, its value (for plain variables only; secret values are never revealed), its lifetime, its description, and whether an administrator set it." },
  {
    usage: `account env set <name> [--description <text>] [--value <value>|--file <path>|--stdin] [--secret|--variable] ${LIFETIME_USAGE}`,
    description: "Set an account secret or plain environment variable, or edit an existing entry's type (--secret/--variable), description or lifetime.",
  },
  { usage: "account env revoke <name>", description: "Remove the stored value while retaining its name and description." },
  { usage: "account env delete <name>", description: "Delete an account environment entry." },
  { usage: "account secrets list", description: "List account file entries: each name, whether it is a secret file or plain file, whether it has contents, its lifetime, its description, and whether an administrator set it." },
  {
    usage: `account secrets set <name> [--description <text>] [--file <path>|--stdin] [--secret|--variable] ${LIFETIME_USAGE}`,
    description: "Store a secret file (or plain file with --variable) whose path is delivered through the named environment variable.",
  },
  { usage: "account secrets revoke <name>", description: "Remove a stored secret file's contents while retaining its metadata." },
  { usage: "account secrets delete <name>", description: "Delete an account secret-file entry." },
  ...ACCOUNT_GIT_IDENTITY_HELP_ENTRIES,
] as const;

type ValueSource = { kind: "value"; value: string } | { kind: "file"; path: string } | { kind: "stdin" };
/** What shutting down or removing a worker or browser does to the machine's sign-in: take away only that machine's
 * access (`--sign-out`, and the default of a removal), sign the whole machine out (`--sign-out-machine`), or leave it
 * (`--keep-sign-in`, and the default of a shutdown). */
type ForgetSignIn = "only" | "whole" | "keep";
export type AccountCommand =
  | { group: "status" }
  | { group: "workers"; action: "list" }
  | { group: "workers"; action: "set"; label: string; description?: string; commandSlots?: number | null; keepAwake?: boolean }
  | { group: "workers"; action: "remove"; label: string; signIn: ForgetSignIn; keepFiles: boolean; force: boolean }
  | { group: "workers"; action: "shutdown"; label: string; signIn: ForgetSignIn }
  | { group: "browsers"; action: "list" }
  | { group: "browsers"; action: "default"; browser: string }
  | { group: "browsers"; action: "shutdown"; browser: string; signIn: ForgetSignIn }
  | { group: "browsers"; action: "remove"; browser: string; defaultBrowser?: string; signIn: ForgetSignIn }
  | { group: "instructions"; action: "get" }
  | { group: "instructions"; action: "set"; source: ValueSource }
  | { group: "instructions"; action: "delete" }
  | { group: "git-identity"; command: GitIdentityCommand }
  | { group: "env" | "secrets"; action: "list" }
  /** `lifetime`: the one a flag named, null for --no-lifetime; undefined keeps the entry's. `secret`: true for --secret, false for --variable, undefined keeps existing (defaults to true on create). */
  | { group: "env" | "secrets"; action: "set"; name: string; description?: string; source?: ValueSource; secret?: boolean; lifetime?: EnvLifetimeRule | null }
  | { group: "env" | "secrets"; action: "revoke" | "delete"; name: string };

const VALUE_FLAGS = new Set(["--value", "--file", "--description"]);

function validateName(name: string | undefined): asserts name is string {
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.length > 128)
    throw new CliValidationError("Account entry names must be valid environment variable names of at most 128 characters");
  if (/^OTTI_/i.test(name)) throw new CliValidationError("Account entry names starting with OTTI_ are reserved for the platform");
}

/** Keep input values out of every parser error, including unknown flags and operands. */
export function parseAccountCommand(args: string[]): AccountCommand {
  const [group, action, ...operands] = args;
  if (group === "status") {
    if (action !== undefined || operands.length) throw new CliValidationError("account status does not accept arguments");
    return { group: "status" };
  }
  if (group === "workers") return parseWorkersCommand(action, operands);
  if (group === "browsers") {
    if (action === "list" && !operands.length) return { group, action };
    if (action === "default" && operands.length === 1 && operands[0]?.trim() && !operands[0].startsWith("--"))
      return { group, action, browser: operands[0].trim() };
    if (action === "shutdown") return parseBrowserShutdown(operands);
    if (action === "remove") return parseBrowserRemove(operands);
    throw new CliValidationError(
      "Use account browsers list, account browsers default <label-or-id>, account browsers shutdown <label-or-id> [--sign-out|--sign-out-machine] or account browsers remove <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]",
    );
  }
  if (group === "git-identity") return { group, command: parseGitIdentityCommand("account", action, operands) };
  if (group !== "instructions" && group !== "env" && group !== "secrets") throw new Error("Unknown account command");
  if (group === "instructions" && action === "get") {
    if (operands.length) throw new Error("account instructions get does not accept arguments");
    return { group, action };
  }
  if (group === "instructions" && action === "delete") {
    if (operands.length) throw new CliValidationError("account instructions delete does not accept arguments");
    return { group, action };
  }
  if (group !== "instructions" && action === "list") {
    if (operands.length) throw new Error("Account list commands do not accept arguments");
    return { group, action };
  }
  if (action !== "set" && (group === "instructions" || (action !== "revoke" && action !== "delete")))
    throw new Error("Unknown account command");

  const name = group === "instructions" ? undefined : operands.shift();
  if (group !== "instructions") validateName(name);
  if (action === "revoke" || action === "delete") {
    if (operands.length) throw new Error("Account revoke and delete commands accept only an entry name");
    return { group: group as "env" | "secrets", action, name: name! };
  }

  const seen = new Set<string>();
  let source: ValueSource | undefined;
  let description: string | undefined;
  let secret: boolean | undefined;
  let lifetime: EnvLifetimeRule | null | undefined;
  for (let index = 0; index < operands.length; index += 1) {
    const arg = operands[index]!;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (group !== "instructions" && (flag === "--secret" || flag === "--variable")) {
      if (equals >= 0) throw new CliValidationError(`${flag} does not accept a value`);
      if (secret !== undefined) throw new CliValidationError("Use either --secret or --variable, not both");
      secret = flag === "--secret";
      continue;
    }
    if (group !== "instructions" && (LIFETIME_VALUE_FLAGS.has(flag) || flag === NO_LIFETIME_FLAG)) {
      if (lifetime !== undefined) throw new CliValidationError("Give one lifetime: --expires-at, --delete-after, --ttl or --no-lifetime");
      if (flag === NO_LIFETIME_FLAG && equals >= 0) throw new CliValidationError("--no-lifetime does not accept a value");
      const value = flag === NO_LIFETIME_FLAG ? undefined : equals >= 0 ? arg.slice(equals + 1) : operands[++index];
      lifetime = lifetimeFlag(flag, value);
      continue;
    }
    if (flag !== "--stdin" && !VALUE_FLAGS.has(flag)) throw new CliValidationError("Unknown account set flag or extra argument");
    if (seen.has(flag)) throw new CliValidationError(`${flag} may only be provided once`);
    seen.add(flag);
    if (flag === "--description" && group === "instructions") throw new Error("Account instructions do not accept --description");
    if (flag === "--value" && group !== "env") throw new Error("--value is only supported by account env set; use --file or --stdin");

    let value: string | undefined;
    if (flag === "--stdin") {
      if (equals >= 0) throw new Error("--stdin does not accept a value");
    } else {
      value = equals >= 0 ? arg.slice(equals + 1) : operands[++index];
      if (value === undefined || (equals < 0 && (VALUE_FLAGS.has(value) || value === "--stdin")))
        throw new CliValidationError(`Missing value for ${flag}`);
    }
    if (flag === "--description") {
      if (!value?.trim() || value.trim().length > 2000) throw new CliValidationError("--description must contain 1 to 2000 characters");
      description = value.trim();
      continue;
    }
    if (source) throw new CliValidationError("Provide exactly one value source: --value, --file, or --stdin");
    if (flag === "--file") {
      if (!value) throw new CliValidationError("Missing path for --file");
      source = { kind: "file", path: value };
    } else source = flag === "--stdin" ? { kind: "stdin" } : { kind: "value", value: value! };
  }
  if (group === "instructions") {
    if (!source) throw new CliValidationError("account instructions set requires exactly one of --file or --stdin");
    return { group, action: "set", source };
  }
  return {
    group,
    action: "set",
    name: name!,
    ...(description !== undefined ? { description } : {}),
    ...(source ? { source } : {}),
    ...(secret !== undefined ? { secret } : {}),
    ...(lifetime !== undefined ? { lifetime } : {}),
  };
}

/** `account browsers shutdown <label-or-id> [--sign-out|--sign-out-machine]`: by default the sign-in stays. */
function parseBrowserShutdown(operands: string[]): AccountCommand {
  const [browser, ...flags] = operands;
  if (!browser?.trim() || browser.startsWith("--")) throw new CliValidationError("Use account browsers shutdown <label-or-id> [--sign-out|--sign-out-machine]");
  if (flags.some((flag) => flag !== "--sign-out" && flag !== "--sign-out-machine"))
    throw new CliValidationError("account browsers shutdown takes the browser's label or id and one of --sign-out or --sign-out-machine");
  if (flags.length > 1) throw new CliValidationError("Choose one of --sign-out or --sign-out-machine");
  return { group: "browsers", action: "shutdown", browser: browser.trim(), signIn: flags[0] === "--sign-out-machine" ? "whole" : flags[0] === "--sign-out" ? "only" : "keep" };
}

/** `account browsers remove <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]`: by default
 * only Browser access goes. */
function parseBrowserRemove(operands: string[]): AccountCommand {
  const usage = "Use account browsers remove <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]";
  const [browser, ...flags] = operands;
  if (!browser?.trim() || browser.startsWith("--")) throw new CliValidationError(usage);
  let defaultBrowser: string | undefined;
  let signIn: ForgetSignIn | undefined;
  for (let index = 0; index < flags.length; index += 1) {
    const arg = flags[index]!;
    if (arg === "--sign-out-machine" || arg === "--keep-sign-in") {
      if (signIn) throw new CliValidationError("Choose one of --sign-out-machine or --keep-sign-in");
      signIn = arg === "--sign-out-machine" ? "whole" : "keep";
      continue;
    }
    const equals = arg.indexOf("=");
    if ((equals < 0 ? arg : arg.slice(0, equals)) !== "--default" || defaultBrowser !== undefined) throw new CliValidationError(usage);
    const value = equals >= 0 ? arg.slice(equals + 1) : flags[++index];
    if (!value?.trim() || value.startsWith("--")) throw new CliValidationError("Missing value for --default: the label or id of the browser that becomes the default");
    defaultBrowser = value.trim();
  }
  return { group: "browsers", action: "remove", browser: browser.trim(), signIn: signIn ?? "only", ...(defaultBrowser ? { defaultBrowser } : {}) };
}

/** `account workers list`, `account workers set <label> [--description <text>] [--command-slots <n|default>] [--keep-awake <on|off>]`, `account workers shutdown <label> [--sign-out|--sign-out-machine]` and `account workers remove <label> [--keep-files] [--sign-out-machine|--keep-sign-in] [--force]`. */
function parseWorkersCommand(action: string | undefined, operands: string[]): AccountCommand {
  const usage =
    "Use account workers list, account workers set <label> [--description <text>] [--command-slots <n|default>] [--keep-awake <on|off>], account workers shutdown <label> [--sign-out|--sign-out-machine] or account workers remove <label> [--keep-files] [--sign-out-machine|--keep-sign-in] [--force]";
  if (action === "list" && !operands.length) return { group: "workers", action };
  if (action !== "set" && action !== "remove" && action !== "shutdown") throw new CliValidationError(usage);
  const [label, ...flags] = operands;
  if (!label || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(label)) throw new CliValidationError("A worker label is letters, numbers, dots, underscores or hyphens");
  if (action === "shutdown") {
    if (flags.some((flag) => flag !== "--sign-out" && flag !== "--sign-out-machine")) throw new CliValidationError("account workers shutdown takes the worker's label and one of --sign-out or --sign-out-machine");
    if (flags.length > 1) throw new CliValidationError("Choose one of --sign-out or --sign-out-machine");
    return { group: "workers", action, label, signIn: flags[0] === "--sign-out-machine" ? "whole" : flags[0] === "--sign-out" ? "only" : "keep" };
  }
  if (action === "remove") {
    const known = new Set(["--keep-files", "--sign-out-machine", "--keep-sign-in", "--force"]);
    if (flags.some((flag) => !known.has(flag)))
      throw new CliValidationError("account workers remove takes the worker's label and --keep-files, --force and one of --sign-out-machine or --keep-sign-in");
    if (new Set(flags).size !== flags.length) throw new CliValidationError("Give each flag of account workers remove once");
    if (flags.includes("--sign-out-machine") && flags.includes("--keep-sign-in")) throw new CliValidationError("Choose one of --sign-out-machine or --keep-sign-in");
    return {
      group: "workers",
      action,
      label,
      signIn: flags.includes("--sign-out-machine") ? "whole" : flags.includes("--keep-sign-in") ? "keep" : "only",
      keepFiles: flags.includes("--keep-files"),
      force: flags.includes("--force"),
    };
  }
  const values = new Map<string, string>();
  for (let index = 0; index < flags.length; index += 1) {
    const arg = flags[index]!;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag !== "--description" && flag !== "--command-slots" && flag !== "--keep-awake") throw new CliValidationError(usage);
    if (values.has(flag)) throw new CliValidationError(`${flag} may only be provided once`);
    const value = equals >= 0 ? arg.slice(equals + 1) : flags[++index];
    if (value === undefined)
      throw new CliValidationError(flag === "--description" ? "Missing value for --description (an empty one clears it)" : flag === "--command-slots" ? "Missing value for --command-slots (a number, or default)" : "Missing value for --keep-awake (on or off)");
    values.set(flag, value);
  }
  if (!values.size) throw new CliValidationError(usage);
  const command: Extract<AccountCommand, { group: "workers"; action: "set" }> = { group: "workers", action: "set", label };
  const description = values.get("--description");
  if (description !== undefined) {
    const parsed = parseWorkerDescription(description);
    if (!parsed.ok) throw new CliValidationError(parsed.error);
    command.description = parsed.description ?? "";
  }
  const slots = values.get("--command-slots");
  if (slots !== undefined) {
    // An empty value is not a quiet default: say default to mean it.
    const parsed = slots.trim() ? parseCommandSlots(slots) : { ok: false as const, error: "Missing value for --command-slots (a number, or default)" };
    if (!parsed.ok) throw new CliValidationError(parsed.error);
    command.commandSlots = parsed.commandSlots;
  }
  const keepAwake = values.get("--keep-awake");
  if (keepAwake !== undefined) {
    if (keepAwake !== "on" && keepAwake !== "off") throw new CliValidationError("--keep-awake is on or off");
    command.keepAwake = keepAwake === "on";
  }
  return command;
}

export function getAccountHelp(args: string[]): string {
  const prefix = ["account", ...args].join(" ");
  const entries = ACCOUNT_HELP_ENTRIES.filter((entry) => entry.usage === prefix || entry.usage.startsWith(`${prefix} `));
  if (!entries.length) throw new Error("Unknown account command");
  return [
    "Usage:",
    ...entries.map((entry) => `  r5dctl ${entry.usage}\n    ${entry.description}`),
    "",
    "Account settings apply across all of your projects and workers; project, branch, and session flags do not narrow them.",
    ...(args[0] === "status" ? [
      "Read-only readiness check: reports models, workers, browsers, plan, git/secrets/instructions access and direct browser URLs without exposing secret values.",
    ] : args[0] === "workers" ? [
      "A worker's description is shown to agents choosing a worker and in every worker list. r5d-worker start --description sets it too; a later start with a different --description replaces an edit made here.",
      "Agent commands of every conversation on a worker share its command slots (terminals have their own); a command that finds them all in use is refused before it starts. The worker applies a new number at its next poll.",
      "While agents work on a computer, its worker, browser and Octomerge Connect keep it from going to sleep by itself, on battery too; its screen may turn off, and closing a laptop's lid still puts most laptops to sleep. --keep-awake off turns that off for all of them: it is one setting of the computer, which has to be connected. A server or a container doesn't go to sleep by itself, so there is nothing to set there.",
      "Shutdown and remove wait for the end: a connected worker publishes and stops within seconds, and deleting a large workspace takes longer. Ctrl+C stops waiting, not the shutdown or removal, which Settings → Workers shows. A worker they stop exits with code 78 and doesn't start again by itself, and a systemd unit set up as documented leaves it stopped; a service that restarts it whatever its exit code (launchd, a container's restart policy) starts it again, and it connects if its sign-in still allows it. Signing otti itself out is said as a warning.",
    ] : args[0] === "git-identity" ? [
      ...GIT_IDENTITY_HELP_NOTES,
      "A project chooses its own with r5dctl -p <project> git-identity set.",
    ] : args[0] === "browsers" ? [
      "Each chat uses its own browser, chosen in its composer's browser menu. Chats that haven't chosen one use the account's default, and a subagent starts with its parent's. Agents can name another browser for a single browser tool call. There is no automatic failover when a browser disconnects.",
      "Name a browser by its label or resource ID from the list. If setting the default is uncertain, list browsers before retrying.",
      `Shutdown and remove wait until a connected browser has stopped, for up to ${BROWSER_STOP_WAIT_MS / 60_000} minutes: it takes the request within seconds and finishes its current browser action first. One that stops answering is offline 45 s after its last check-in: they go on then, and say that it may still run on its computer and takes the request if it answers again. Ctrl+C stops waiting: the browser still stops, but nothing else changes, so a removal leaves it on your lists and its sign-in stays as it is (remove takes an offline browser too). A browser they stop exits with code 78 and doesn't start again by itself; a service that restarts it whatever its exit code (launchd, a container's restart policy) starts it again, and it connects, back on your lists, if its sign-in still allows it. They warn when the sign-in they change is the one this otti runs on.`,
    ] : [
      "New entries require a description and value source. Omit the value source to preserve an existing value.",
      "Files and stdin are read only when explicitly selected. Input is preserved exactly; empty input saves an empty AGENTS.md (instructions delete removes it) or sets an empty value.",
      `A value can be at most ${environmentSize(ENVIRONMENT_VALUE_MAX_BYTES)}, and all that a command gets, the account's and its project's, at most ${environmentSize(ENVIRONMENT_TOTAL_MAX_BYTES)} together.`,
      "Secret values are never printed in lists or mutation responses; plain variables (--variable) show their values in lists. Revoke affects future command delivery; restart existing shells to refresh their environment.",
      LIFETIME_HELP,
      "An entry deleted by its lifetime (--delete-after or --ttl) goes with its name and description: lists no longer show it, new commands no longer get it, and an agent can't fill it. Commands already running keep their values.",
      "An entry an administrator set (lists end its line with \"set by an administrator\") can't be set, revoked or deleted here: ask an administrator to change or remove it.",
    ]),
    "",
  ].join("\n");
}

function readSource(source: ValueSource): string {
  if (source.kind === "value") return source.value;
  try {
    const location =
      source.kind === "stdin" ? 0 : source.path.startsWith("~/") ? path.join(os.homedir(), source.path.slice(2)) : source.path;
    // Fatal decoding rejects malformed input instead of silently changing its bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(location));
  } catch {
    throw new Error(source.kind === "stdin" ? "Could not read UTF-8 input from stdin" : "Could not read the input file as UTF-8");
  }
}

function metadata(entry: R5dctlAccountEnvironmentEntry): R5dctlAccountEnvironmentEntry {
  const isSecret = entry.secret !== false;
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    kind: entry.kind,
    secret: isSecret,
    configured: entry.configured,
    // Plain (non-secret) user-owned entries expose their value; secrets and admin entries never do.
    ...(!isSecret && entry.setByAdministrator !== true && entry.value !== undefined ? { value: entry.value } : {}),
    updatedAt: entry.updatedAt,
    // Its lifetime; a server that predates lifetimes answers none.
    ...("ttl" in entry ? { expiresAt: entry.expiresAt ?? null, deleteAfter: entry.deleteAfter ?? null, ttl: entry.ttl ?? null, expired: entry.expired === true } : {}),
    // An administrator set it through the admin API: only an administrator changes it.
    ...(entry.setByAdministrator === true ? { setByAdministrator: true } : {}),
  };
}

/** One line of the server's text, without control characters. */
const plain = (text: string) => text.replace(/[\p{Cc}]+/gu, " ").trim();

/** The Chrome update a browser could take; none for one that is away, which may have been updated since. */
const browserChromeUpdate = (browser: R5dctlBrowserSummary) => (browser.liveness === "disconnected" ? null : chromeUpdate(browser));
/** What to do about each Chrome that is out of date, after the list. */
const browserChromeNotes = (browsers: R5dctlBrowserSummary[]) =>
  browsers
    .map((browser) => ({ browser, update: browserChromeUpdate(browser) }))
    .map(({ browser, update }) => (update ? `Chrome on ${browser.label} lacks the security fixes of ${update.newest}. ${chromeUpdateSteps(update)}\n` : ""))
    .join("");

/** One tab-separated line per browser: its role (the account's default; this
 * conversation's, for an agent), liveness, then what it runs, its label, the
 * host it reports (free text) and its Chrome, with the newer one it could
 * have. A server that predates the identity, or a client that does not report
 * it, shows what is unknown. */
function browserLine(browser: R5dctlBrowserSummary): string {
  const identity = browser.identity, policy = identity?.updatePolicy;
  const updates = !policy
    ? "updates unknown"
    : `updates ${policy.enabled ? "on" : "off"}${policy.source ? ` (${policy.source})` : ""}${
        policy.state === "current" || policy.state === "disabled" ? "" : `: ${policy.state}${policy.selectedVersion ? ` ${policy.selectedVersion}` : ""}`
      }`;
  const role = [browser.default ? "default" : null, browser.current ? "this conversation" : null].filter(Boolean).join(", ") || "-";
  const host = typeof browser.hostInfo?.hostname === "string" ? browser.hostInfo.hostname : null;
  const chrome = chromeVersion(browser), update = browserChromeUpdate(browser);
  return [
    browser.id,
    role,
    browser.liveness,
    identity?.packageVersion ?? "version unknown",
    identity?.sourceRevision ? `rev ${identity.sourceRevision.slice(0, 12)}` : "rev unknown",
    updates,
    browser.label,
    host ? JSON.stringify(host) : "-",
    chrome ? `Chrome ${chrome}${update ? `, update available: ${update.newest}` : ""}` : "Chrome unknown",
  ].join("\t");
}

/** One tab-separated line per worker, the free-text description last:
 * liveness, platform, what it runs, its agent command slots in use and the
 * load of its host. A server that predates descriptions, identities or
 * the load report shows what is unknown. */
function workerLine(worker: R5dctlWorkerSummary): string {
  const identity = worker.identity;
  return [
    worker.label,
    // A remote holds no workspace; what its commands get follows its
    // sign-in: full, secrets or restricted. A server that predates
    // the access, or names one this client doesn't know, says only remote.
    worker.remote ? ((worker.remote.access && REMOTE_ROLES[worker.remote.access]) || "remote") : "workspace",
    // Connected but taking no work reads as such, never as plain "connected".
    worker.notTakingWork && worker.live ? workerNotTakingWorkText(worker.notTakingWork) : worker.liveness ?? (worker.live ? "connected" : "disconnected"),
    identity?.platform && identity.arch ? `${identity.platform}/${identity.arch}` : "platform unknown",
    worker.runningWorkerVersion ?? identity?.packageVersion ?? "version unknown",
    identity?.shell ? `shell ${identity.shell.name}` : "shell unknown",
    commandSlotsText(worker),
    hostLoadText(worker),
    worker.description ? JSON.stringify(worker.description) : "-",
    ...(worker.keepAwake?.awakeSince ? ["kept awake now"] : []),
    // The screens agents can use through it, by the name their computer tool takes.
    ...(worker.live ? (worker.computers ?? []).map((computer) => `screen ${computer.name === worker.label ? "" : `${computer.name} `}${computer.screen.width}x${computer.screen.height}`) : []),
  ].join("\t");
}

/** Why a workspace remediation needs the user, as the end of a sentence: no agent works on it meanwhile. */
export function remediationNeedText(need: NonNullable<R5dctlWorkspaceIncident["needsUser"]>): string {
  switch (need) {
    case "question":
      return "its agent asks the user something";
    case "unanswered":
      return "its agent still waits for the user's answer";
    case "stopped":
      return "its agent has stopped";
    default:
      return "its agent ended without finishing it";
  }
}

/** "not taking work since 04:00 UTC (32 min; its keeper doesn't answer)": a worker that is connected but whose
 * keeper doesn't renew its authority, so its requests are refused and its conversations wait. The time is the
 * worker's report, in UTC, with its date when it is not today's. */
export function workerNotTakingWorkText(stall: WorkerNotTakingWorkStatus, nowMs = Date.now()): string {
  const since = Date.parse(stall.since);
  if (!Number.isFinite(since)) return `not taking work (${stall.reasonText || stall.reason})`;
  const iso = new Date(since).toISOString();
  const at = iso.slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10) ? `${iso.slice(11, 16)} UTC` : `${iso.slice(0, 16).replace("T", " ")} UTC`;
  const minutes = Math.max(0, Math.floor((nowMs - since) / 60_000));
  const lasted = minutes < 1 ? "under a minute" : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  return `not taking work since ${at} (${lasted}; ${stall.reasonText || stall.reason})`;
}

/** "commands 3/16": agent commands running of the slots the worker applies. */
function commandSlotsText(worker: R5dctlWorkerSummary): string {
  const commands = worker.capacity?.commands;
  if (!commands || !worker.live) return "commands unknown";
  const pending = worker.capacity?.pendingCommandSlots;
  return `commands ${commands.used}/${commands.total}${pending ? ` (${pending} after its keeper restarts)` : ""}`;
}

/** "cpu 13% mem 37% (4.9 GB free) disk 47%": load average over a minute per
 * CPU, memory and disk in use. The memory left is what tells whether a build
 * fits: 53% of a small machine is little. */
function hostLoadText(worker: R5dctlWorkerSummary): string {
  const load = worker.load;
  if (!load || !worker.live) return "load unknown";
  const percent = (used: number, total: number) => (total > 0 ? `${Math.round((used / total) * 100)}%` : "?");
  return [
    load.cpu ? `cpu ${percent(load.cpu.load1, load.cpu.cores)}` : null,
    load.memory ? `mem ${percent(load.memory.totalBytes - load.memory.availableBytes, load.memory.totalBytes)} (${(load.memory.availableBytes / 2 ** 30).toFixed(1)} GB free)` : null,
    load.disk ? `disk ${percent(load.disk.totalBytes - load.disk.availableBytes, load.disk.totalBytes)}` : null,
  ].filter(Boolean).join(" ") || "load unknown";
}

async function accountRequest<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof R5dctlAccountInstructionsError) throw error;
    // A refusal for missing access, for an entry an administrator holds or for
    // values that are too large is the server's own text: it names the access
    // or the entry and what to do instead, never what was submitted.
    const refusal = error instanceof R5dctlApiError ? credentialScopeRefusal(error) ?? administratorEntryRefusal(error) ?? tooLargeRefusal(error) : undefined;
    if (refusal) throw new Error(refusal);
    // Error bodies can reflect submitted content. Never print them for these
    // commands; the refusal's stable code (a server-defined identifier, such
    // as storage_unavailable or otti_update_required) says what refused it.
    const code = error instanceof R5dctlApiError ? (error.body as { code?: unknown } | null)?.code : undefined;
    const named = typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? `, ${code}` : "";
    throw new Error(
      error instanceof R5dctlApiError ? `Account settings request failed (HTTP ${error.status}${named})` : "Account settings request failed",
    );
  }
}

/** The message of a 403 for a credential that lacks the access a request needs. */
function credentialScopeRefusal(error: R5dctlApiError): string | undefined {
  const body = error.body as { error?: unknown; code?: unknown } | null;
  return error.status === 403 && body && typeof body === "object" && body.code === "credential_scope_required" && typeof body.error === "string" ? body.error : undefined;
}

/**
 * The message of a 409 for changing an entry an administrator set through the
 * admin API: it names the entry and says to ask an administrator.
 */
function administratorEntryRefusal(error: R5dctlApiError): string | undefined {
  const body = error.body as { error?: unknown; code?: unknown } | null;
  return error.status === 409 && body && typeof body === "object" && body.code === "admin_managed_entry" && typeof body.error === "string"
    ? plain(body.error).slice(0, 500)
    : undefined;
}

/** The message of a 400 for a value that is too large, or values that are too large together: names and sizes. */
function tooLargeRefusal(error: R5dctlApiError): string | undefined {
  const body = error.body as { error?: unknown; code?: unknown } | null;
  return error.status === 400 && body && typeof body === "object" && (body.code === ENVIRONMENT_VALUE_TOO_LARGE || body.code === ENVIRONMENT_TOO_LARGE) && typeof body.error === "string"
    ? plain(body.error).slice(0, 500)
    : undefined;
}

/** A client of a sign-in, as the texts name it: "worker gpu-box". */
const useText = (use: Pick<CredentialUse, "kind" | "label">) => `${use.kind} ${use.label}`;
/** "a, b and c". */
const listText = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** What shutting down or removing a browser did to its computer's sign-in, as `--json` reports it (`signIn`). */
type BrowserSignInReport =
  | { change: "kept" }
  | { change: "not_found" }
  | {
      change: "narrowed" | "revoked";
      id: string;
      type: "device" | "api_key";
      name: string;
      scopesBefore: CredentialScope[];
      scopesAfter: CredentialScope[];
      /** What it lost, by scope; its sentence is the human output's. */
      lost: CredentialScope[];
      signedOut: Array<Pick<CredentialUse, "kind" | "label">>;
      staySignedIn: Array<Pick<CredentialUse, "kind" | "label">>;
      restricted: Array<Pick<CredentialUse, "kind" | "label">>;
      /** The remotes that lost Full access and keep connecting with your secrets, without the agent credential. */
      keepSecrets: Array<Pick<CredentialUse, "kind" | "label">>;
      /** otti on that machine: still signed in, signed out, or not using this sign-in. */
      otti: "stays" | "signed_out" | null;
      /** Whether this CLI ran on that sign-in. */
      thisCli: boolean;
    };

type MachineSignInEntry = SignInAccess & { id: string; name: string; scopes: CredentialScope[]; usedBy: CredentialUse[] };
/** A browser's sign-in (null when none is listed) and what the chosen change does to it, worked out before anything
 * changes; `thisCli` whether this CLI runs on it. */
type PlannedSignIn = { signIn: MachineSignInEntry | null; plan: MachineSignOutPlan | null; thisCli: boolean };

/**
 * The first step of a browser's shutdown or removal, before anything
 * changes: find the sign-in `use` registered with and work out what the
 * chosen change does (`machineSignOutPlan`, the settings form's). Reading
 * sign-ins takes Full access: without it this stops, so nothing changes, and
 * `keepHint` says how to go on without changing the sign-in.
 */
async function planMachineSignIn(client: R5dctlClient, use: MachineUse, way: ForgetSignIn, keepHint: string): Promise<PlannedSignIn> {
  if (way === "keep") return { signIn: null, plan: null, thisCli: false };
  let signIn: MachineSignInEntry | null = null;
  try {
    const [devices, keys] = await Promise.all([client.auth.devices.list(), client.auth.apiKeys.list()]);
    const device = devices.devices.find((entry) => entry.usedBy.some((other) => sameUse(other, use)));
    const key = device ? undefined : keys.find((entry) => entry.usedBy.some((other) => sameUse(other, use)));
    if (device)
      signIn = { id: device.id, type: "device", name: device.deviceName, scopes: normalizeCredentialScopes(device.scopes), usedBy: device.usedBy, workerLabel: device.workerLabel ?? null };
    else if (key) signIn = { id: key.id, type: "api_key", name: key.name, scopes: normalizeCredentialScopes(key.scopes), usedBy: key.usedBy, workerLabel: null };
  } catch (error) {
    // Reading sign-ins takes Full access: the server's refusal says how to get it.
    const refusal = error instanceof R5dctlApiError ? credentialScopeRefusal(error) : undefined;
    throw new Error(`${refusal ?? `Could not read your sign-ins${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}.`} Nothing changed. ${keepHint}`);
  }
  if (!signIn) return { signIn: null, plan: null, thisCli: false };
  const status = await client.auth.status().catch(() => null);
  return { signIn, plan: machineSignOutPlan(signIn, use, way), thisCli: !!status?.credentialId && status.credentialId === signIn.id };
}

/**
 * The last step, once the browser stopped (and, for a removal, left your
 * lists): narrow or revoke its sign-in as planned, and return the plan it
 * applied. A server whose database doesn't take Remote with secrets yet (the
 * database change that allows it comes after the release that offers it)
 * refuses a narrowing that keeps it (409 `credential_scope_unavailable`) and
 * changes nothing: the plan is made again without it, so a remote on the
 * sign-in keeps Remote alone, as on a server without that level. `done` says
 * what happened before, for the text of a failure ("Removed chrome-1").
 */
async function changeMachineSignIn(client: R5dctlClient, use: MachineUse, way: ForgetSignIn, planned: PlannedSignIn, done: string): Promise<MachineSignOutPlan | null> {
  const { signIn, plan } = planned;
  if (!signIn || !plan) return plan;
  const apply = (next: MachineSignOutPlan) =>
    next.action === "narrow"
      ? client.auth.credentials.update(signIn.id, { scopes: next.keeps })
      : signIn.type === "api_key"
        ? client.auth.apiKeys.revoke(signIn.id)
        : client.auth.devices.revoke(signIn.id);
  try {
    try {
      await apply(plan);
      return plan;
    } catch (error) {
      const unavailable = error instanceof R5dctlApiError && error.status === 409 && (error.body as { code?: unknown } | null)?.code === "credential_scope_unavailable";
      if (!unavailable || way === "keep") throw error;
      const again = machineSignOutPlan(signIn, use, way, CREDENTIAL_SCOPES.filter((scope) => scope !== "remote:secrets"));
      await apply(again);
      return again;
    }
  } catch (error) {
    throw new Error(
      `${done}, but could not change its sign-in “${signIn.name}”${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}, so it can still connect: revoke the sign-in under Settings → CLI & API.`,
    );
  }
}

/** What the change did to the sign-in, for `--json`: kept, none listed, or what it lost or that it was revoked, who
 * was signed out and who stays signed in. */
function browserSignInReport(way: ForgetSignIn, planned: PlannedSignIn): BrowserSignInReport {
  const { signIn, plan, thisCli } = planned;
  const pick = (uses: readonly CredentialUse[]) => uses.map(({ kind, label }) => ({ kind, label }));
  if (way === "keep") return { change: "kept" };
  if (!signIn || !plan) return { change: "not_found" };
  return {
    change: plan.action === "narrow" ? "narrowed" : "revoked",
    id: signIn.id,
    type: signIn.type,
    name: signIn.name,
    scopesBefore: signIn.scopes,
    scopesAfter: plan.keeps,
    lost: plan.losses,
    signedOut: pick(plan.signedOut),
    staySignedIn: pick(plan.staySignedIn),
    restricted: pick(plan.restricted),
    keepSecrets: pick(plan.keepSecrets),
    otti: plan.otti,
    thisCli,
  };
}

/** The report in lines for people: `label` names the browser, and `kept` says what a sign-in left as it was means. */
function browserSignInLines(report: BrowserSignInReport, label: string, kept: string): string[] {
  const cli = OTTI_COMMANDS.cli;
  if (report.change === "kept") return [kept];
  if (report.change === "not_found") return ["Its sign-in isn't listed: it may have been revoked already."];
  const staying = [...report.staySignedIn.map(useText), ...(report.otti === "stays" ? [`${cli} on ${report.name}`] : [])];
  const signedOut = [...report.signedOut.map(useText), ...(report.otti === "signed_out" ? [`${cli} on ${report.name}`] : [])];
  const lines: string[] = [];
  if (report.change === "narrowed") {
    lines.push(`Its sign-in “${report.name}” lost what ${label} needs; it keeps ${describeCredentialScopes(report.scopesAfter)}.`);
    for (const scope of report.lost) lines.push(`  ${LOSS_TEXT[scope]}`);
  } else lines.push(`Revoked its sign-in “${report.name}”.`);
  if (signedOut.length) lines.push(`Signed out too: ${listText(signedOut)}.`);
  if (report.restricted.length) lines.push(`Restricted now, none of your credentials reach ${report.restricted.length === 1 ? "it" : "them"}: ${listText(report.restricted.map(useText))}.`);
  if (report.keepSecrets.length)
    lines.push(`With your secrets now, no longer Full access (${cli} doesn't work in ${report.keepSecrets.length === 1 ? "its" : "their"} commands): ${listText(report.keepSecrets.map(useText))}.`);
  if (staying.length) lines.push(`Still signed in: ${listText(staying)}.`);
  return lines;
}

/** Warns on stderr when this CLI ran on the sign-in the report changed. */
function warnOwnBrowserSignIn(report: BrowserSignInReport) {
  const cli = OTTI_COMMANDS.cli;
  if (!("thisCli" in report) || !report.thisCli) return;
  process.stderr.write(
    report.change === "revoked" || report.otti === "signed_out"
      ? `Warning: this ${cli} ran on the sign-in “${report.name}”, which no longer lets it in: sign in again with ${cli} auth login.\n`
      : `Warning: this ${cli} runs on the sign-in “${report.name}”, which now allows ${describeCredentialScopes(report.scopesAfter)}.\n`,
  );
}

/** A command that deletes `directory` on its machine, in the shell people use there: PowerShell on Windows. */
function deleteCommand(directory: string, windows: boolean): string {
  return windows ? `Remove-Item -Recurse -Force '${directory.replaceAll("'", "''")}'` : `rm -rf '${directory.replaceAll("'", `'\\''`)}'`;
}

/** How often `account workers remove` reads the removal it follows. */
const REMOVAL_POLL_MS = 1_000;
/** Reads of the removal that may fail in a row before it stops following it. */
const REMOVAL_READ_FAILURES = 10;

/** What a removal did to the machine's sign-in, in lines for people: what it lost or that it was revoked, who was
 * signed out and who stays signed in. */
function signInChangeLines(change: R5dctlWorkerRemoval["signInChange"], label: string): string[] {
  const cli = OTTI_COMMANDS.cli;
  if (!change || change.change === "kept") return ["Its sign-in is unchanged, so it can connect again; revoke the sign-in under Settings → CLI & API if it shouldn't."];
  if (change.change === "not_found") return ["Its sign-in isn't listed: it may have been revoked already."];
  const name = change.name ?? "its sign-in";
  const uses = (list: readonly { kind: string; label: string }[] | undefined) => (list ?? []).map((use) => `${use.kind} ${use.label}`);
  const staying = [...uses(change.staySignedIn), ...(change.otti === "stays" ? [`${cli} on ${name}`] : [])];
  const signedOut = [...uses(change.signedOut), ...(change.otti === "signed_out" ? [`${cli} on ${name}`] : [])];
  const lines: string[] = [];
  if (change.change === "narrowed") {
    lines.push(`Its sign-in “${name}” lost what ${label} needed; it keeps ${describeCredentialScopes(normalizeCredentialScopes(change.keeps ?? []))}.`);
    for (const scope of change.lost) lines.push(`  ${(LOSS_TEXT as Partial<Record<string, string>>)[scope] ?? scope}`);
  } else lines.push(`Revoked its sign-in “${name}”.`);
  if (signedOut.length) lines.push(`Signed out too: ${listText(signedOut)}.`);
  const restricted = uses(change.restricted), keepSecrets = uses(change.keepSecrets);
  if (restricted.length) lines.push(`Restricted now, none of your credentials reach ${restricted.length === 1 ? "it" : "them"}: ${listText(restricted)}.`);
  if (keepSecrets.length)
    lines.push(`With your secrets now, no longer Full access (${cli} doesn't work in ${keepSecrets.length === 1 ? "its" : "their"} commands): ${listText(keepSecrets)}.`);
  if (staying.length) lines.push(`Still signed in: ${listText(staying)}.`);
  return lines;
}

/** What became of a removed worker's files, in lines for people, with the command that deletes what is left. `secrets`:
 * its commands got the account's secrets, as everywhere but on a restricted remote. */
function filesLines(removal: R5dctlWorkerRemoval, { windows, secrets }: { windows: boolean; secrets: boolean }): string[] {
  const files = removal.files, directory = files?.directory ?? null;
  const lost = removal.unpublished.length + removal.unpublishedMore;
  const lines: string[] = [];
  if (files?.state === "deleted") lines.push(`It deleted its files on its machine${directory ? ` (${directory})` : ""}.`);
  else if (files?.state === "partial")
    lines.push(`It couldn't delete all of its files${files.leftover ? `: delete the rest on its machine with ${deleteCommand(files.leftover, windows)}` : ""}.`);
  else if (files?.state === "unknown")
    lines.push(`It didn't say whether it deleted its files${directory ? ` in ${directory}: check its machine, and delete them there with ${deleteCommand(directory, windows)}` : ": check its machine"}.`);
  else {
    const where = directory ? ` in ${directory}` : ", under the root it started with (by default ~/.local/share/otti/personal/)";
    const what = `${removal.kind === "remote" ? "" : "its copy of your workspace, "}chats' artifacts saved there and its logs`;
    lines.push(`Its files stay on its machine${where}: ${what}.${secrets ? " They may include your secrets." : ""} Delete them there${directory ? ` with ${deleteCommand(directory, windows)}` : ""}.`);
    if (secrets && !removal.connected) lines.push("If the machine is lost or someone else has it, replace your secrets with new ones.");
  }
  // Removed anyway (--force): what it couldn't publish went with its files, or stays with them.
  if (lost) lines.push(`${removal.deleteFiles ? "Deleted with them" : "Still only there"}, as it couldn't publish ${lost === 1 ? "it" : "them"}: ${listText(removal.unpublished.map((item) => item.directory ?? "its workspace"))}${removal.unpublishedMore ? ` and ${removal.unpublishedMore} more` : ""}.`);
  return lines;
}

/**
 * `account workers remove`: starts the removal, as the
 * machine settings' Remove does, and follows it to its end. The server changes
 * the sign-in and forgets the machine; a connected worker whose release takes
 * it publishes what it can, stops for good and, unless `--keep-files`, deletes
 * its data directory first. A removal that paused, because the worker couldn't
 * publish everything, changed nothing: what it couldn't publish is listed,
 * with the workspace remediation that repairs it, if one does, and the command
 * exits 1; `--force` removes it anyway. Ctrl+C stops following it, not the
 * removal.
 */
async function removeWorker(client: R5dctlClient, command: Extract<AccountCommand, { group: "workers"; action: "remove" }>, json: boolean): Promise<void> {
  const { label } = command;
  const cli = OTTI_COMMANDS.cli;
  // The machine: whether it is connected says what its removal can do. A credential that can't read your workers changes nothing.
  let workers: R5dctlWorkerSummary[];
  try {
    workers = (await accountRequest(() => client.account.workers.list())).workers;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} Nothing changed.`);
  }
  const listed = workers.find((worker) => worker.label === label);
  if (!listed) throw new Error(`No worker or remote named ${label} is listed for your account`);
  const windows = listed.identity?.platform === "win32";
  // A connected worker whose release can delete its files does, unless --keep-files; one that can't keeps them, and says so below.
  const deleteFiles = listed.live && !command.keepFiles && listed.filesDeletable === true;
  if (listed.live && !command.keepFiles && listed.filesDeletable !== true && !json)
    process.stderr.write(`${label} runs a release that can't delete its files, so they stay on its machine: update it first to delete them from here.\n`);
  // The sign-in this CLI runs on: removing a machine may sign it out too.
  const status = command.signIn === "keep" ? null : await client.auth.status().catch(() => null);
  let removal: R5dctlWorkerRemoval;
  try {
    removal = (await client.account.workers.remove(label, { requestId: randomUUID(), signIn: command.signIn, deleteFiles, ...(command.force ? { force: true } : {}) })).removal;
  } catch (error) {
    // The server's own text: no such machine, a refusal and why, or the access changing a sign-in takes.
    if (error instanceof R5dctlApiError && [403, 404, 409].includes(error.status)) {
      const message = (error.body as { error?: unknown } | null)?.error;
      throw new Error(typeof message === "string" ? `${plain(message).slice(0, 1000)} Nothing changed.` : `Could not remove ${label} (HTTP ${error.status}). Nothing changed.`);
    }
    throw new Error(`Could not remove ${label}${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}: run ${cli} account workers list to see whether it is still listed before trying again.`);
  }

  removal = await followRemoval(client, removal, label, json);
  const result = { worker: { label, kind: listed.remote ? "remote" : "worker" }, removal };
  if (removal.phase === "paused") {
    // Nothing changed: what it couldn't publish, and how to remove it anyway.
    const count = removal.unpublished.length + removal.unpublishedMore;
    // The remediation that repairs its workspace now, if one does: once it is over, removing the worker loses nothing.
    const repair = json ? null : await client.workspace.status().then((workspace) => (workspace.incidents ?? (workspace.incident ? [workspace.incident] : [])).find((incident) => incident.originWorkerLabel === label) ?? null, () => null);
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else
      process.stderr.write(
        [
          `${label} has ${count === 1 ? "something" : `${count} things`} it couldn't publish, so nothing was removed:`,
          ...removal.unpublished.map((item) => `  ${item.directory ?? "Its workspace"}: ${item.message}`),
          ...(removal.unpublishedMore ? [`  and ${removal.unpublishedMore} more`] : []),
          ...(repair
            ? [
                `${repair.needsUser ? `The remediation that repairs that on ${label} needs the user: ${remediationNeedText(repair.needsUser)}` : `An agent on ${label} repairs that now`} (session ${repair.remediationSessionId}; ${cli} workspace status shows it). Remove ${label} again once it is done, and nothing is lost.`,
              ]
            : []),
          `To remove it anyway, deleting ${count === 1 ? "it" : "them"} with its files, run the command again with --force; --keep-files keeps its files on its machine instead.`,
          "",
        ].join("\n"),
      );
    process.exitCode = 1;
    return;
  }
  if (removal.status === "failed") throw new Error(removal.error?.message ?? removal.message);
  const lines = [
    `Removed ${label}: it left your lists, and its registration and update history was deleted.`,
    ...(removal.wentOffline ? [removal.kind === "remote" ? "It went offline before it answered." : "It went offline before it answered, so what it hadn't published yet is only in its files."] : []),
    ...filesLines(removal, { windows, secrets: listed.remote?.access !== "restricted" }),
    ...signInChangeLines(removal.signInChange, label),
  ];
  if (removal.connected)
    lines.push(
      removal.signIn === "keep"
        ? `If a service starts ${label} on its machine (systemd, launchd, a container's restart policy), remove it too: otherwise it starts again, connects with the sign-in it kept and is back on your lists.`
        : `If a service starts ${label} on its machine (systemd, launchd), remove it too: otherwise it keeps trying to start, and its sign-in refuses it.`,
    );
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${lines.join("\n")}\n`);
  warnOwnSignIn(removal.signInChange, status?.credentialId ?? null);
}

/** Follows a removal or shutdown to its end, saying each new step on stderr (unless `json`): the server carries it
 * out whatever this process does, so Ctrl+C or lost reads stop only the following. */
async function followRemoval(client: R5dctlClient, started: R5dctlWorkerRemoval, label: string, json: boolean): Promise<R5dctlWorkerRemoval> {
  let removal = started, said = "", failures = 0;
  const what = removal.action === "shutdown" ? "shutdown" : "removal";
  while (removal.status === "pending" || removal.status === "running") {
    if (!json && removal.message !== said) process.stderr.write(`${(said = removal.message)}…\n`);
    await new Promise((resolve) => setTimeout(resolve, REMOVAL_POLL_MS));
    try {
      removal = (await client.account.workers.removal(removal.id)).removal;
      failures = 0;
    } catch (error) {
      if (++failures >= REMOVAL_READ_FAILURES)
        throw new Error(`Lost track of ${label}'s ${what} (${error instanceof R5dctlApiError ? `HTTP ${error.status}` : "no answer"}): it goes on by itself, and Settings → Workers shows it.`);
    }
  }
  return removal;
}

/** Warns when this CLI ran on the sign-in a removal or shutdown changed (`ownCredentialId`, its own sign-in's id). */
function warnOwnSignIn(change: R5dctlWorkerRemoval["signInChange"], ownCredentialId: string | null) {
  const cli = OTTI_COMMANDS.cli;
  if (change && ownCredentialId && change.id === ownCredentialId && (change.change === "revoked" || change.change === "narrowed"))
    process.stderr.write(
      change.change === "revoked" || change.otti === "signed_out"
        ? `Warning: this ${cli} ran on the sign-in “${change.name}”, which no longer lets it in: sign in again with ${cli} auth login.\n`
        : `Warning: this ${cli} runs on the sign-in “${change.name}”, which now allows ${describeCredentialScopes(normalizeCredentialScopes(change.keeps ?? []))}.\n`,
    );
}

/**
 * `account workers shutdown`: starts the shutdown, as the machine settings'
 * Shut down does, and follows it to its end. A connected worker whose release
 * takes it publishes what it can and stops for good (exit code 78); it stays
 * listed, its files kept. Its sign-in then changes as asked, by default not at
 * all. A release that can't be asked to stop stops once its sign-in changes,
 * so it needs --sign-out or --sign-out-machine (the server refuses keeping it).
 * Ctrl+C stops following it, not the shutdown.
 */
async function shutdownWorker(client: R5dctlClient, command: Extract<AccountCommand, { group: "workers"; action: "shutdown" }>, json: boolean): Promise<void> {
  const { label } = command;
  const cli = OTTI_COMMANDS.cli;
  // The sign-in this CLI runs on: signing a machine out may sign it out too.
  const status = command.signIn === "keep" ? null : await client.auth.status().catch(() => null);
  let removal: R5dctlWorkerRemoval;
  try {
    removal = (await client.account.workers.shutdown(label, { requestId: randomUUID(), signIn: command.signIn })).removal;
  } catch (error) {
    // The server's own text: no such machine, a refusal and why, or the access changing a sign-in takes.
    if (error instanceof R5dctlApiError && [403, 404, 409].includes(error.status)) {
      const message = (error.body as { error?: unknown } | null)?.error;
      throw new Error(typeof message === "string" ? `${plain(message).slice(0, 1000)} Nothing changed.` : `Could not shut down ${label} (HTTP ${error.status}). Nothing changed.`);
    }
    throw new Error(`Could not shut down ${label}${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}: run ${cli} account workers list to see whether it still runs before trying again.`);
  }
  removal = await followRemoval(client, removal, label, json);
  const result = { worker: { label, kind: removal.kind }, removal };
  if (removal.status === "failed") throw new Error(removal.error?.message ?? removal.message);
  const directory = removal.files?.directory ?? null;
  const kept = removal.signIn === "keep";
  const lines = [
    removal.signInChange?.change === "revoked"
      ? `Shut down ${label}: ${removal.wentOffline ? "it went offline before it answered" : "it stopped"}, and with its sign-in revoked it is off your lists until it signs in again and starts.`
      : `Shut down ${label}: ${removal.wentOffline ? "it went offline before it answered" : "it stopped"} and stays on your lists, disconnected. Start it again on its machine with its start command (Settings → Workers shows it).`,
    `Its files stay on its machine${directory ? ` in ${directory}` : ""}.`,
    ...signInChangeLines(removal.signInChange, label),
    `If a service keeps ${label} running on its machine (launchd, a container's restart policy), it starts again and ${kept ? "connects" : "is refused"}: stop that service too. A systemd unit set up as documented stays stopped.`,
  ];
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${lines.join("\n")}\n`);
  warnOwnSignIn(removal.signInChange, status?.credentialId ?? null);
}

/** How long `account browsers shutdown` and `remove` wait for a connected browser to stop once it was asked: it takes
 * the request with its next poll, within seconds, and stops after its current browser action, which ends within a
 * minute; one that stops answering is offline 45 s after its last check-in. */
const BROWSER_STOP_WAIT_MS = 120_000;
/** How often they read the browser while they wait. */
const BROWSER_STOP_POLL_MS = 1_000;
/** Reads of the browser that may fail in a row before they stop waiting. */
const BROWSER_READ_FAILURES = 10;

/** A browser's host as it reported it (`hostInfo.hostname`), when it is a plain host name; the client's own text. */
function browserHost(browser: Pick<R5dctlBrowserSummary, "hostInfo">): string | null {
  const host = browser.hostInfo?.hostname;
  return typeof host === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(host) ? host : null;
}

/** One of the account's browsers by what a person or an agent calls it, as the server finds it: its id, its label
 * (exactly, else ignoring case when only one browser has it) or a host only one browser reports. */
function findBrowser(browsers: readonly R5dctlBrowserSummary[], name: string): R5dctlBrowserSummary | undefined {
  const wanted = name.trim();
  if (!wanted) return undefined;
  const exact = browsers.find((browser) => browser.id === wanted) ?? browsers.find((browser) => browser.label === wanted);
  if (exact) return exact;
  const lower = wanted.toLowerCase();
  const byLabel = browsers.filter((browser) => browser.label.toLowerCase() === lower);
  if (byLabel.length === 1) return byLabel[0];
  const byHost = browsers.filter((browser) => browserHost(browser)?.toLowerCase() === lower);
  return byHost.length === 1 ? byHost[0] : undefined;
}

/** The browsers to choose a new default from, as the server names them, connected ones first:
 * "chrome-2 (mac-mini, disconnected)". */
function browserChoices(browsers: readonly R5dctlBrowserSummary[]): string {
  return [...browsers]
    .sort((left, right) => Number(right.live) - Number(left.live))
    .map((browser) => {
      const host = browserHost(browser);
      return `${browser.label}${host ? ` (${host}${browser.live ? "" : ", disconnected"})` : browser.live ? "" : " (disconnected)"}`;
    })
    .join(", ");
}

/** A refused request in words: the server's own text (no such browser, a refusal and why, or the access it takes),
 * else `fallback` with what went wrong. `definite` when the server refused it, so it changed nothing. */
function browserRefusal(error: unknown, fallback: string): { text: string; definite: boolean } {
  if (error instanceof R5dctlApiError && [403, 404, 409].includes(error.status)) {
    const message = credentialScopeRefusal(error) ?? (error.body as { error?: unknown } | null)?.error;
    return { text: typeof message === "string" ? plain(message).slice(0, 1000) : `${fallback} (HTTP ${error.status}).`, definite: true };
  }
  return { text: `${fallback} (${error instanceof R5dctlApiError ? `HTTP ${error.status}` : "no answer"}).`, definite: false };
}

/** A pause that Ctrl+C (`signal`) ends early. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Why a wait for a browser to stop ended before it stopped: the time ran out, Ctrl+C, or its reads kept failing. */
type UnfinishedStop = "timeout" | "interrupted" | { lost: string };

/**
 * Waits until the browser `id` stopped after `shutdownId` was asked of it.
 * It stopped when the request no longer waits for the process it was asked
 * of: that process reported its stop, or another one registered since
 * (`confirmed`). One that went offline with the request still waiting
 * stopped answering, and its connection ran out 45 s after its last
 * check-in: it may still run, and it takes the request when it answers again
 * (not `confirmed`). One that is no longer listed counts as stopped. Answers
 * the browser as read last (undefined once it isn't listed), or why it
 * stopped waiting before.
 */
async function waitForBrowserStop(client: R5dctlClient, id: string, shutdownId: string): Promise<{ browser: R5dctlBrowserSummary | undefined; confirmed: boolean } | { unfinished: UnfinishedStop }> {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  const deadline = Date.now() + BROWSER_STOP_WAIT_MS;
  let failures = 0, lastFailure = "";
  try {
    for (;;) {
      await pause(BROWSER_STOP_POLL_MS, controller.signal);
      if (controller.signal.aborted) return { unfinished: "interrupted" };
      let browsers: R5dctlBrowserSummary[] | null = null;
      try {
        browsers = (await client.account.browsers.list()).browsers;
        failures = 0;
      } catch (error) {
        failures += 1;
        lastFailure = error instanceof R5dctlApiError ? `HTTP ${error.status}` : "no answer";
      }
      // Ctrl+C during a read stops waiting all the same.
      if (controller.signal.aborted) return { unfinished: "interrupted" };
      const browser = browsers?.find((candidate) => candidate.id === id);
      if (browsers && !browser) return { browser, confirmed: true };
      // A server that doesn't report the request can't tell the two apart: disconnected is stopped there.
      if (browser && browser.shutdown !== undefined && browser.shutdown?.id !== shutdownId) return { browser, confirmed: true };
      if (browser?.liveness === "disconnected") return { browser, confirmed: browser.shutdown === undefined };
      if (failures >= BROWSER_READ_FAILURES || (failures && Date.now() >= deadline)) return { unfinished: { lost: lastFailure } };
      if (Date.now() >= deadline) return { unfinished: "timeout" };
    }
  } finally {
    // bun-types 1.4.0 shadows Process's inherited listener-removal overloads;
    // remove via the generic EventEmitter surface.
    const processEvents: NodeJS.EventEmitter = process;
    processEvents.removeListener("SIGINT", interrupt);
  }
}

/** What a wait that ended before the browser stopped leaves, for its error: the browser still stops once it takes
 * the request, but nothing that comes after its stop happened. */
function unfinishedStopText(label: string, how: UnfinishedStop, removing: boolean, way: ForgetSignIn): string {
  const cli = OTTI_COMMANDS.cli;
  const what =
    how === "timeout"
      ? `${label} hasn't stopped within ${BROWSER_STOP_WAIT_MS / 1000} s`
      : how === "interrupted"
        ? `Stopped waiting for ${label} to stop`
        : `Lost track of ${label} while it stops (${how.lost})`;
  const left = removing ? ", so it wasn't removed and its sign-in is unchanged" : way === "keep" ? "" : ", so its sign-in is unchanged";
  const then = removing
    ? "; then run this command again, which removes an offline browser too"
    : way === "keep"
      ? `: ${cli} account browsers list shows it disconnected then`
      : "; then change its sign-in under Settings → CLI & API";
  return `${what}${left}. It ${how === "timeout" ? "" : "still "}stops once it takes the request, after its current browser action${then}. If it doesn't respond, stop it on its computer.`;
}

/**
 * `account browsers shutdown` and `remove`, in the order of the browser
 * settings' Shut down or remove: find the browser (and, removing the default,
 * the browser that becomes the default) and plan its sign-in's change
 * (`machineSignOutPlan`, the form's); ask a connected browser to shut down and
 * wait until it stopped; forget it for a removal, so chats that chose it
 * follow the default again; then narrow or revoke its sign-in. A refusal
 * before the browser is asked to stop changes nothing. Once it was asked, it
 * stops whatever happens next, and a later step that doesn't happen leaves
 * the ones after it undone: the error says what happened.
 */
async function shutDownOrRemoveBrowser(client: R5dctlClient, command: Extract<AccountCommand, { group: "browsers"; action: "shutdown" | "remove" }>, json: boolean): Promise<void> {
  const cli = OTTI_COMMANDS.cli;
  const removing = command.action === "remove";
  const step = (text: string) => {
    if (!json) process.stderr.write(`${text}…\n`);
  };
  // The browser and the others, as the server lists them; a credential that can't read them changes nothing.
  let browsers: R5dctlBrowserSummary[];
  try {
    browsers = (await accountRequest(() => client.account.browsers.list())).browsers;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} Nothing changed.`);
  }
  const listed = findBrowser(browsers, command.browser);
  if (!listed) throw new Error(`No browser called ${command.browser} is listed for your account, so nothing changed. Run ${cli} account browsers list for their labels.`);
  const { label } = listed;
  // Offline, it has nothing to shut down: a removal only takes it off your lists.
  const connected = listed.live;
  if (!connected && !removing)
    throw new Error(`${label} is offline, so there is nothing to shut down and nothing changed. To take it off your lists, run ${cli} account browsers remove ${label}.`);
  if (connected && listed.shutdownSupported === false)
    throw new Error(
      `${label} runs a release of ${OTTI_COMMANDS.browser} that can't be asked to stop, so nothing changed. Update it, or stop it on its computer${removing ? " and remove it once it is offline" : ""}.`,
    );
  // Removing the default: the browser that becomes the default, named before anything changes.
  const others = browsers.filter((browser) => browser.id !== listed.id);
  const successor = removing && command.defaultBrowser !== undefined ? findBrowser(others, command.defaultBrowser) : undefined;
  if (removing && command.defaultBrowser !== undefined && !successor)
    throw new Error(
      others.length
        ? `${command.defaultBrowser} is not another of your browsers, so nothing changed. Choose one of ${browserChoices(others)}.`
        : `${label} is your only browser, so no other browser can become the default and nothing changed: leave out --default.`,
    );
  if (removing && listed.default && others.length && !successor)
    throw new Error(`${label} is your default browser, so nothing changed: name the browser that becomes the default with --default <label-or-id>, one of ${browserChoices(others)}.`);

  // Its sign-in and what changes, before anything changes.
  const use: MachineUse = { kind: "browser", label };
  const planned = await planMachineSignIn(
    client,
    use,
    command.signIn,
    removing ? `To remove ${label} without changing its sign-in, add --keep-sign-in.` : `To shut ${label} down without changing its sign-in, leave out ${command.signIn === "whole" ? "--sign-out-machine" : "--sign-out"}.`,
  );

  // A connected browser stops first: it takes the request with its next poll and stops after its current action.
  let shutdown: { id: string; requestedAt: string } | null = null;
  let afterStop: R5dctlBrowserSummary | undefined;
  // Whether it confirmed its stop; null when it wasn't asked (it was offline).
  let stopConfirmed: boolean | null = null;
  if (connected) {
    step(`Asking ${label} to shut down`);
    try {
      shutdown = (await client.account.browsers.shutdown(listed.id)).shutdown;
    } catch (error) {
      // Gone offline meanwhile: a removal goes on as for any browser that is offline.
      const code = error instanceof R5dctlApiError ? (error.body as { code?: unknown } | null)?.code : undefined;
      if (!removing || code !== "client_offline") {
        const refusal = browserRefusal(error, `Could not ask ${label} to shut down`);
        throw new Error(refusal.definite ? `${refusal.text} Nothing changed.` : `${refusal.text} Run ${cli} account browsers list to see whether it is stopping before trying again.`);
      }
    }
    if (shutdown) {
      step(`Waiting for ${label} to stop: it finishes its current browser action first`);
      const waited = await waitForBrowserStop(client, listed.id, shutdown.id);
      if ("unfinished" in waited) throw new Error(unfinishedStopText(label, waited.unfinished, removing, command.signIn));
      afterStop = waited.browser;
      stopConfirmed = waited.confirmed;
    }
  }

  // A removal takes it off your lists, and chats that chose it follow the default again.
  let forgotten: Awaited<ReturnType<R5dctlClient["account"]["browsers"]["forget"]>> | null = null;
  if (removing) {
    step(`Taking ${label} off your lists`);
    try {
      forgotten = await client.account.browsers.forget(listed.id, successor?.id);
    } catch (error) {
      const code = error instanceof R5dctlApiError ? (error.body as { code?: unknown } | null)?.code : undefined;
      if (code === "client_live")
        throw new Error(
          shutdown
            ? `${label} stopped, but it started again at once and connected, so it wasn't removed and its sign-in is unchanged: a service on its computer starts it again (launchd, a container's restart policy). Stop that service, then run this command again.`
            : `${label} connected again meanwhile, so nothing changed. Run this command again to shut it down and remove it.`,
        );
      const refusal = browserRefusal(error, `Could not remove ${label}`);
      if (!refusal.definite) throw new Error(`${refusal.text} Run ${cli} account browsers list to see whether it is still listed before trying again.`);
      throw new Error(`${refusal.text} ${shutdown ? `${label} was shut down, but it wasn't removed and its sign-in is unchanged.` : "Nothing changed."}`);
    }
  }

  // Then its sign-in, and what that did.
  if (planned.plan) step(planned.plan.action === "narrow" ? "Taking away its access" : "Revoking its sign-in");
  const applied = await changeMachineSignIn(client, use, command.signIn, planned, removing ? `Removed ${label}` : `Shut down ${label}`);
  const report = browserSignInReport(command.signIn, { ...planned, plan: applied });
  const kept = report.change === "kept";
  // Started again at once: a service on its computer starts it whatever its exit code.
  const connectedAgain = !removing && !!afterStop && afterStop.liveness !== "disconnected";
  // Offline without its stop confirmed: its connection ran out, and it may still run there.
  const unconfirmed = stopConfirmed === false;
  const stillRuns = `It went offline before it confirmed that it stopped: its connection ran out, so it may still run on that computer. If it answers again, ${
    kept ? `it shuts down then${removing ? ", and is back on your lists, disconnected" : ""}` : "its sign-in refuses it"
  }.`;
  const defaultBrowser = forgotten?.defaultBrowser ?? null;
  const profile = "Its Chrome profile, with its sign-ins and downloads, stays on that computer.";
  const lines = removing
    ? [
        `Removed ${label}: it ${connected && !unconfirmed ? "stopped and " : ""}left your lists, and its registration history was deleted. Chats that chose it use the default browser again${
          defaultBrowser ? ` (${defaultBrowser.label})` : others.length ? "" : " (none: you have no other browser)"
        }, and keep what ran there.`,
        ...(unconfirmed ? [stillRuns] : []),
        profile,
        ...browserSignInLines(report, label, "Its sign-in is unchanged, so it comes back if it starts again; revoke the sign-in under Settings → CLI & API if it shouldn't."),
        kept
          ? "If a service starts it on that computer (launchd, a container's restart policy), remove that too: otherwise it connects again and is back on your lists."
          : "If a service starts it on that computer (launchd, a container's restart policy), remove that too: otherwise it keeps trying to connect and is refused.",
      ]
    : [
        connectedAgain
          ? `Shut down ${label}: it stopped, but it started again at once and is connected: a service on its computer starts it again (launchd, a container's restart policy).`
          : unconfirmed
            ? `Shut down ${label}: it stays on your lists, disconnected. ${stillRuns}`
            : `Shut down ${label}: it stopped and stays on your lists, disconnected, until ${OTTI_COMMANDS.browser} starts again on its computer. Chats that use it fail their browser actions until then, or until they switch browsers.`,
        profile,
        ...browserSignInLines(report, label, "Its sign-in is unchanged, so it connects again when it starts."),
        connectedAgain
          ? kept
            ? "Stop that service to keep it stopped."
            : "Now that its sign-in changed, it is refused: stop that service too."
          : kept
            ? "If a service keeps it running on that computer (launchd, a container's restart policy), it starts again there and connects: stop that service too."
            : "If a service starts it on that computer (launchd, a container's restart policy), remove that too: otherwise it keeps trying to connect and is refused.",
      ];
  const result = {
    kind: "browser" as const,
    action: command.action,
    id: listed.id,
    label,
    connected,
    shutdown,
    stopConfirmed,
    ...(removing ? { forgottenAt: forgotten!.forgottenAt, defaultBrowser } : { connectedAgain }),
    signIn: report,
  };
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${lines.join("\n")}\n`);
  warnOwnBrowserSignIn(report);
}

function renderAccountStatus(status: R5dctlAccountStatus): string {
  const who = status.account.handle
    ? `@${status.account.handle}${status.account.name ? ` (${status.account.name})` : ""}`
    : status.account.name ?? status.account.id;
  const lines: string[] = [
    `Account: ${who} — ${status.account.origin}`,
    `Ready: ${status.ready ? "yes" : "no"}`,
    "",
  ];

  // Models
  if (status.models.ready) {
    const modelLabel = status.models.defaultModelId
      ? `${status.models.defaultProvider ?? "default"} (${status.models.defaultModelId})`
      : (status.models.defaultProvider ?? "configured");
    const liveHosts = status.models.agentHosts.filter((host) => host.live);
    const hostsSuffix = liveHosts.length
      ? ` · ${liveHosts.length} agent host${liveHosts.length === 1 ? "" : "s"} live (${liveHosts.map((host) => host.label).join(", ")})`
      : "";
    lines.push(`  ✓ Models: ${modelLabel}${hostsSuffix}`);
  } else {
    lines.push(`  ○ Models: not configured — ${status.urls.models}`);
    lines.push(`    Octomerge Connect: ${status.models.connectCommand}`);
  }

  // Workers
  if (status.workers.ready) {
    const workerParts = status.workers.workspaceWorkers.map((worker) => `${worker.label} (${worker.notTakingWork && worker.live ? workerNotTakingWorkText(worker.notTakingWork) : worker.liveness})`);
    const defaultSuffix = status.workers.defaultWorkerLabel ? ` · default: ${status.workers.defaultWorkerLabel}` : "";
    lines.push(`  ✓ Workers: ${workerParts.join(", ")}${defaultSuffix}`);
  } else {
    lines.push(`  ○ Workers: no workspace worker registered — ${status.urls.workers}`);
  }
  if (status.workers.remotes.length) {
    const remoteParts = status.workers.remotes.map((remote) => `${remote.label} (${remote.notTakingWork && remote.live ? workerNotTakingWorkText(remote.notTakingWork) : remote.liveness}, ${remote.access})`);
    lines.push(`    Remotes: ${remoteParts.join(", ")}`);
  }

  // Plan, where the installation has plans: its name, and a subscription's status when it isn't simply active.
  if (status.plan.billingOn) {
    const subscribed = status.plan.status && status.plan.status !== "active" && status.plan.reason !== "free" ? ` (${status.plan.status.replaceAll("_", " ")})` : "";
    lines.push(`  ✓ Plan: ${status.plan.name ?? status.plan.reason}${subscribed}`);
  }

  // Browser (optional)
  if (status.browsers.ready) {
    const defaultSuffix = status.browsers.defaultBrowser ? ` · default: ${status.browsers.defaultBrowser}` : "";
    lines.push(`  ✓ Browser (optional): ${status.browsers.liveCount}/${status.browsers.count} live${defaultSuffix}`);
  } else {
    lines.push(`  ○ Browser (optional): none connected — ${status.urls.browser}`);
  }

  // Access (optional)
  const accessParts: string[] = [
    ...status.access.connectedGitProviders,
    ...(status.access.gitHostsCount ? [`${status.access.gitHostsCount} SSH git host${status.access.gitHostsCount === 1 ? "" : "s"}`] : []),
    ...(status.access.secretsCount ? [`${status.access.secretsCount} secret/env entr${status.access.secretsCount === 1 ? "y" : "ies"}`] : []),
    ...(status.access.hasInstructions ? ["AGENTS.md"] : []),
  ];
  if (accessParts.length) {
    lines.push(`  ✓ Access (optional): ${accessParts.join(", ")}`);
  } else {
    lines.push(`  ○ Access (optional): none configured — ${status.urls.git}`);
  }

  lines.push("", `App: ${status.urls.app}`);
  return `${lines.join("\n")}\n`;
}

export async function executeAccountCommand(client: R5dctlClient, command: AccountCommand, json: boolean): Promise<void> {
  const write = (data: unknown, human: string) => process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : human);
  if (command.group === "status") {
    const result = await accountRequest(() => client.account.status());
    write(result, renderAccountStatus(result));
    return;
  }
  if (command.group === "workers") {
    if (command.action === "list") {
      const result = await accountRequest(() => client.account.workers.list());
      write({ workers: result.workers }, result.workers.length ? `${result.workers.map(workerLine).join("\n")}\n` : "No workers registered.\n");
      return;
    }
    if (command.action === "remove") {
      await removeWorker(client, command, json);
      return;
    }
    if (command.action === "shutdown") {
      await shutdownWorker(client, command, json);
      return;
    }
    try {
      // One answer for all the settings: a JSON caller reads one document.
      const results: Record<string, unknown> = { label: command.label }, lines: string[] = [];
      if (command.description !== undefined) {
        const result = await client.account.workers.setDescription(command.label, command.description);
        Object.assign(results, { description: result.description, descriptionUpdatedAt: result.updatedAt });
        lines.push(result.description ? `Worker ${result.label} described as ${JSON.stringify(result.description)}.` : `Description of worker ${result.label} cleared.`);
      }
      if (command.commandSlots !== undefined) {
        const result = await client.account.workers.setCommandSlots(command.label, command.commandSlots);
        Object.assign(results, { commandSlots: result.commandSlots, defaultCommandSlots: result.defaultCommandSlots, commandSlotsUpdatedAt: result.updatedAt });
        lines.push(result.commandSlots === null
          ? `Worker ${result.label} runs the default ${result.defaultCommandSlots} agent commands at once from its next poll.`
          : `Worker ${result.label} runs ${result.commandSlots} agent commands at once from its next poll.`);
      }
      if (command.keepAwake !== undefined) {
        const result = await client.account.workers.setKeepAwake(command.label, command.keepAwake);
        Object.assign(results, { keepAwake: result.keepAwake });
        lines.push(result.keepAwake.on ? `The computer of worker ${result.label} is kept awake while agents work on it.` : `The computer of worker ${result.label} isn't kept awake while agents work on it.`);
      }
      write(results, `${lines.join("\n")}\n`);
    } catch (error) {
      if (error instanceof R5dctlApiError && error.status === 404) throw new Error(`No worker named ${command.label} is registered to your account`);
      // The server says why the computer's setting can't change now.
      if (error instanceof R5dctlApiError && error.status === 409) throw new Error(error.message);
      if (error instanceof R5dctlApiError && error.status === 403)
        throw new Error(credentialScopeRefusal(error) ?? `Could not save the worker setting: ${error.message}`);
      throw new Error(`Could not save the worker setting${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}`);
    }
    return;
  }
  if (command.group === "browsers") {
    if (command.action === "list") {
      const result = await client.account.browsers.list();
      write(result, result.browsers.length
        ? `${result.browsers.map(browserLine).join("\n")}\n${browserChromeNotes(result.browsers)}`
        : "No browsers registered.\n");
    } else if (command.action === "shutdown" || command.action === "remove") {
      await shutDownOrRemoveBrowser(client, command, json);
    } else {
      try {
        const result = await client.account.browsers.setDefault(command.browser);
        write(result, `Default browser: ${result.label} (${result.id}). Chats that haven't chosen a browser use it from their next browser action; nothing already started moves.\n`);
      } catch (error) {
        if (error instanceof R5dctlApiError && error.status === 404) throw new Error(`No browser called ${command.browser} is connected to your account. Run r5dctl account browsers list for their labels.`);
        throw new Error(`Could not confirm the default browser${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}. Run r5dctl account browsers list before retrying.`);
      }
    }
    return;
  }
  if (command.group === "git-identity") {
    await executeGitIdentityCommand(client, command.command, { json });
    return;
  }
  if (command.group === "instructions") {
    if (command.action === "get") {
      const result = await accountRequest(() => client.account.instructions.get());
      write({ content: result.content, updatedAt: result.updatedAt, exists: result.exists }, result.content);
    } else if (command.action === "delete") {
      const result = await accountRequest(() => client.account.instructions.delete());
      write(
        { success: true, deleted: result.deleted },
        result.deleted ? "Account AGENTS.md deleted. Agents receive no account instructions from their next model request.\n" : "There is no account AGENTS.md; nothing was deleted.\n",
      );
    } else {
      const content = readSource(command.source);
      if (content.length > 100_000) throw new Error("Account instructions exceed the 100000 character limit");
      const result = await accountRequest(() => client.account.instructions.set(content));
      write({ success: true, updatedAt: result.updatedAt }, "Account instructions saved.\n");
    }
    return;
  }

  const kind = command.group === "env" ? "env" : "file";
  const settings = await accountRequest(() => client.account.getSettings());
  if (command.action === "list") {
    const entries = settings.entries.filter((entry) => entry.kind === kind).map(metadata);
    write(
      { entries },
      entries.length
        ? `${entries
            .map((entry) => {
              const typeLabel = entry.secret === false ? "variable" : "secret";
              const stateOrValue =
                kind === "env" && entry.secret === false && entry.configured && typeof entry.value === "string"
                  ? JSON.stringify(entry.value)
                  : entry.configured
                    ? "set"
                    : "unset";
              return `${entry.name}\t${typeLabel}\t${stateOrValue}\t${lifetimeText(entry)}\t${JSON.stringify(entry.description)}${entry.setByAdministrator ? "\tset by an administrator" : ""}`;
            })
            .join("\n")}\n`
        : "No account entries.\n",
    );
    return;
  }
  const entry = settings.entries.find((candidate) => candidate.name === command.name);
  if (entry && entry.kind !== kind) throw new Error("This name belongs to the other account entry kind; use its env or secrets commands");
  if (command.action === "set") {
    if (!entry && command.description === undefined) throw new Error("New account entries require --description");
    if (!entry && !command.source) throw new Error("New account entries require a value source");
    if (entry && !command.source && command.description === undefined && command.secret === undefined && command.lifetime === undefined)
      throw new Error("Provide a value source, --description, --secret/--variable or a lifetime to update the entry");
    const value = command.source ? readSource(command.source) : undefined;
    if (value?.includes("\0")) throw new Error("Account values cannot contain NUL characters");
    const tooLarge = value !== undefined ? environmentValueProblem(value, command.name) : null;
    if (tooLarge) throw new Error(tooLarge);
    await accountRequest(() =>
      client.account.environment.save({
        ...(entry ? { id: entry.id } : {}),
        name: command.name,
        kind,
        description: command.description ?? entry!.description,
        ...(command.secret !== undefined ? { secret: command.secret } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(command.lifetime !== undefined ? lifetimeFields(command.lifetime) : {}),
      }),
    );
    // The lifetime it has now; a server that ignored the one asked for is an error, as the entry would never go.
    const saved = command.lifetime !== undefined || entry?.ttl || entry?.deleteAfter || entry?.expiresAt
      ? (await accountRequest(() => client.account.getSettings())).entries.find((candidate) => candidate.name === command.name)
      : undefined;
    const problem = command.lifetime !== undefined ? storedLifetimeProblem(command.name, command.lifetime, saved) : null;
    if (problem) throw new Error(problem);
    const lifetime = saved ? lifetimeText(saved) : "-";
    const savedSecret = command.secret ?? saved?.secret ?? entry?.secret ?? true;
    write(
      { success: true, name: command.name, kind, secret: savedSecret, ...(saved ? { expiresAt: saved.expiresAt ?? null, deleteAfter: saved.deleteAfter ?? null, ttl: saved.ttl ?? null, expired: saved.expired === true } : {}) },
      `Account ${savedSecret ? "secret" : "variable"} ${command.name} saved${lifetime === "-" ? "" : `; ${lifetime}`}.\n`,
    );
  } else {
    if (!entry) throw new Error("Account entry not found");
    await accountRequest(() =>
      command.action === "revoke" ? client.account.environment.revoke(entry.id) : client.account.environment.delete(entry.id),
    );
    write({ success: true, name: command.name, kind }, `Account entry ${command.name} ${command.action === "revoke" ? "revoked" : "deleted"}.\n`);
  }
}
