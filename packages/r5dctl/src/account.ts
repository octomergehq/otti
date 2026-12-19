import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { R5dctlApiError, R5dctlAccountInstructionsError, type R5dctlClient, type R5dctlAccountEnvironmentEntry, type R5dctlAccountStatus, type R5dctlBrowserSummary, type R5dctlWorkerRemoval, type R5dctlWorkerSummary, type WorkerNotTakingWorkStatus } from "@ricsam/r5d-api";
import { parseWorkerDescription } from "@ricsam/r5d-api/client-identity";
import { OTTI_COMMANDS } from "@ricsam/r5d-api/command-names";
import { CREDENTIAL_SCOPES, describeCredentialScopes, normalizeCredentialScopes, REMOTE_ROLES, type CredentialScope } from "@ricsam/r5d-api/credential-scopes";
import { LOSS_TEXT, machineSignOutPlan, sameUse, type CredentialUse, type MachineSignOutPlan, type MachineUse, type SignInAccess } from "@ricsam/r5d-api/credential-uses";
import { MAX_COMMAND_SLOTS, MIN_COMMAND_SLOTS, parseCommandSlots } from "@ricsam/r5d-api/worker-capacity";
import { lifetimeFields, lifetimeText, type EnvLifetimeRule } from "@ricsam/r5d-api/env-lifetime";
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
    usage: "account workers set <label> [--description <text>] [--command-slots <n|default>]",
    description: `Describe what a worker is for, in one line of at most 200 characters (agents read it when they choose a worker; an empty text clears it), or choose how many agent commands it runs at once (${MIN_COMMAND_SLOTS} to ${MAX_COMMAND_SLOTS}, or default).`,
  },
  {
    usage: "account workers shutdown <label> [--sign-out|--sign-out-machine]",
    description:
      "Shut a connected worker or remote down, as its settings' Shut down does: it publishes what it can, stops (its commands and terminals end) and exits with code 78, and it stays on your lists, disconnected, until it starts again on its machine. Its files stay there. By default its sign-in stays as it is, so it connects again when it starts; --sign-out takes away only that machine's access (otti and anything else on the machine stay signed in, and a sign-in nothing else uses is revoked), and --sign-out-machine revokes the sign-in, signing out everything on the machine. A revoked sign-in takes it off your lists too, until it signs in again. A release that can't be asked to stop needs --sign-out or --sign-out-machine: it stops once its sign-in changes. Changing the sign-in takes Full access.",
  },
  {
    usage: "account workers remove <label> [--keep-files] [--sign-out-machine|--keep-sign-in] [--force]",
    description:
      "Remove a worker or remote from your account, as its settings' Remove does: its sign-in loses what the machine needs, it leaves your lists, and its registration and update history is deleted (chats keep what ran there). A connected one first publishes what it can, then stops for good (its commands and terminals end) and deletes its data directory on its machine: its copy of your workspace, its logs and downloaded updates, and files that exist only there, such as ignored files and artifacts. --keep-files leaves its files there. When it can't publish everything, nothing changes and the command lists what; --force removes it anyway and deletes them. An offline one's files stay on its machine: the command says where. By default only that machine's access goes, so otti and anything else on the machine stay signed in; a sign-in nothing else uses, or an enrollment's, is revoked. --sign-out-machine revokes the sign-in, signing out everything on the machine; --keep-sign-in leaves it as it is, so the machine stays signed in (a connected one stops all the same; one whose release can't be asked to stop needs another choice). Changing the sign-in takes Full access.",
  },
  {
    usage: "account browsers list",
    description: "List every browser with its connection state, which one is the account's default (and, run by an agent, which one its conversation uses), its running version, source revision and update policy, its label and its host.",
  },
  {
    usage: "account browsers default <label-or-id>",
    description: "Make a browser the account's default: chats that haven't chosen a browser in their composer use it from their next browser action. Nothing already started moves.",
  },
  {
    usage: "account browsers forget <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]",
    description: "Forget a browser that is offline: it leaves your lists, its registration history is deleted (chats keep what ran there, and those that chose it use the default again), and its sign-in loses Browser access, as the browser's settings do. By default only that access goes, so otti and anything else on the computer stay signed in; a sign-in nothing else uses is revoked. --sign-out-machine revokes the sign-in, signing out everything on the computer; --keep-sign-in leaves it as it is. Forgetting the default browser needs --default naming the browser that becomes the default, unless it is your only one. Changing the sign-in takes Full access.",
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
/** What `account workers remove` and `account browsers forget` do to the machine's sign-in: take away only that
 * machine's access (the default), sign the whole machine out (`--sign-out-machine`), or leave it (`--keep-sign-in`). */
type ForgetSignIn = "only" | "whole" | "keep";
export type AccountCommand =
  | { group: "status" }
  | { group: "workers"; action: "list" }
  | { group: "workers"; action: "set"; label: string; description?: string; commandSlots?: number | null }
  | { group: "workers"; action: "remove"; label: string; signIn: ForgetSignIn; keepFiles: boolean; force: boolean }
  | { group: "workers"; action: "shutdown"; label: string; signIn: ForgetSignIn }
  | { group: "browsers"; action: "list" }
  | { group: "browsers"; action: "default"; browser: string }
  | { group: "browsers"; action: "forget"; browser: string; defaultBrowser?: string; signIn: ForgetSignIn }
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
    if (action === "forget") return parseBrowserForget(operands);
    throw new CliValidationError("Use account browsers list, account browsers default <label-or-id> or account browsers forget <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]");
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

/** `account browsers forget <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]`. */
function parseBrowserForget(operands: string[]): AccountCommand {
  const usage = "Use account browsers forget <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]";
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
  return { group: "browsers", action: "forget", browser: browser.trim(), signIn: signIn ?? "only", ...(defaultBrowser ? { defaultBrowser } : {}) };
}

/** `account workers list`, `account workers set <label> [--description <text>] [--command-slots <n|default>]`, `account workers shutdown <label> [--sign-out|--sign-out-machine]` and `account workers remove <label> [--keep-files] [--sign-out-machine|--keep-sign-in] [--force]`. */
function parseWorkersCommand(action: string | undefined, operands: string[]): AccountCommand {
  const usage =
    "Use account workers list, account workers set <label> [--description <text>] [--command-slots <n|default>], account workers shutdown <label> [--sign-out|--sign-out-machine] or account workers remove <label> [--keep-files] [--sign-out-machine|--keep-sign-in] [--force]";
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
    if (flag !== "--description" && flag !== "--command-slots") throw new CliValidationError(usage);
    if (values.has(flag)) throw new CliValidationError(`${flag} may only be provided once`);
    const value = equals >= 0 ? arg.slice(equals + 1) : flags[++index];
    if (value === undefined)
      throw new CliValidationError(flag === "--description" ? "Missing value for --description (an empty one clears it)" : "Missing value for --command-slots (a number, or default)");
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
      "Shutdown and remove wait for the end: a connected worker publishes and stops within seconds, and deleting a large workspace takes longer. Ctrl+C stops waiting, not the shutdown or removal, which Settings → Workers shows. A worker they stop exits with code 78 and doesn't start again by itself, and a systemd unit set up as documented leaves it stopped; a service that restarts it whatever its exit code (launchd, a container's restart policy) starts it again, and it connects if its sign-in still allows it. Signing otti itself out is said as a warning.",
    ] : args[0] === "git-identity" ? [
      ...GIT_IDENTITY_HELP_NOTES,
      "A project chooses its own with r5dctl -p <project> git-identity set.",
    ] : args[0] === "browsers" ? [
      "Each chat uses its own browser, chosen in its composer's browser menu. Chats that haven't chosen one use the account's default, and a subagent starts with its parent's. Agents can name another browser for a single browser tool call. There is no automatic failover when a browser disconnects.",
      "Name a browser by its label or resource ID from the list. If setting the default is uncertain, list browsers before retrying.",
      "Forget works only once the browser is offline, which it is at most 45 s after its last check-in. A browser you forget comes back if it connects again with its sign-in.",
    ] : [
      "New entries require a description and value source. Omit the value source to preserve an existing value.",
      "Files and stdin are read only when explicitly selected. Input is preserved exactly; empty input saves an empty AGENTS.md (instructions delete removes it) or sets an empty value.",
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

/** One tab-separated line per browser, the host it reports last (free text):
 * its role (the account's default; this conversation's, for an agent),
 * liveness, then what it runs, its label and host. A server that
 * predates the identity, or a client that does not report it, shows what is
 * unknown. */
function browserLine(browser: R5dctlBrowserSummary): string {
  const identity = browser.identity, policy = identity?.updatePolicy;
  const updates = !policy
    ? "updates unknown"
    : `updates ${policy.enabled ? "on" : "off"}${policy.source ? ` (${policy.source})` : ""}${
        policy.state === "current" || policy.state === "disabled" ? "" : `: ${policy.state}${policy.selectedVersion ? ` ${policy.selectedVersion}` : ""}`
      }`;
  const role = [browser.default ? "default" : null, browser.current ? "this conversation" : null].filter(Boolean).join(", ") || "-";
  const host = typeof browser.hostInfo?.hostname === "string" ? browser.hostInfo.hostname : null;
  return [
    browser.id,
    role,
    browser.liveness,
    identity?.packageVersion ?? "version unknown",
    identity?.sourceRevision ? `rev ${identity.sourceRevision.slice(0, 12)}` : "rev unknown",
    updates,
    browser.label,
    host ? JSON.stringify(host) : "-",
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
  ].join("\t");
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

/** "cpu 13% mem 37% disk 47%": load average over a minute per CPU, memory and disk in use. */
function hostLoadText(worker: R5dctlWorkerSummary): string {
  const load = worker.load;
  if (!load || !worker.live) return "load unknown";
  const percent = (used: number, total: number) => (total > 0 ? `${Math.round((used / total) * 100)}%` : "?");
  return [
    load.cpu ? `cpu ${percent(load.cpu.load1, load.cpu.cores)}` : null,
    load.memory ? `mem ${percent(load.memory.totalBytes - load.memory.availableBytes, load.memory.totalBytes)}` : null,
    load.disk ? `disk ${percent(load.disk.totalBytes - load.disk.availableBytes, load.disk.totalBytes)}` : null,
  ].filter(Boolean).join(" ") || "load unknown";
}

async function accountRequest<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof R5dctlAccountInstructionsError) throw error;
    // A refusal for missing access, or for an entry an administrator
    // holds, is the server's own text: it names the access or the stored entry
    // and what to do instead, never what was submitted.
    const refusal = error instanceof R5dctlApiError ? credentialScopeRefusal(error) ?? administratorEntryRefusal(error) : undefined;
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

/** A client of a sign-in, as the texts name it: "worker gpu-box". */
const useText = (use: Pick<CredentialUse, "kind" | "label">) => `${use.kind} ${use.label}`;
/** "a, b and c". */
const listText = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** What `account browsers forget` did to the computer's sign-in, as `--json` reports it. */
type ForgetSignInReport =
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

/**
 * The first step of a machine's Forget, before anything changes: find the
 * sign-in `use` registered with and work out what the chosen change does
 * (`machineSignOutPlan`, the dialog's). Reading sign-ins takes Full access:
 * without it this stops, so nothing is forgotten either.
 */
async function planMachineSignIn(client: R5dctlClient, use: MachineUse, way: ForgetSignIn, label: string): Promise<{ signIn: MachineSignInEntry | null; plan: MachineSignOutPlan | null; thisCli: boolean }> {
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
    throw new Error(
      `${refusal ?? `Could not read your sign-ins${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}.`} Nothing changed. To forget ${label} without changing its sign-in, add --keep-sign-in.`,
    );
  }
  if (!signIn) return { signIn: null, plan: null, thisCli: false };
  const status = await client.auth.status().catch(() => null);
  return { signIn, plan: machineSignOutPlan(signIn, use, way), thisCli: !!status?.credentialId && status.credentialId === signIn.id };
}

/**
 * The last step, once the machine is forgotten: narrow or revoke its sign-in
 * as planned, and return the plan it applied. A server whose database doesn't
 * take Remote with secrets yet (the database change that allows it comes
 * after the release that offers it) refuses a narrowing that keeps it
 * (409 `credential_scope_unavailable`) and changes nothing: the plan is made
 * again without it, so a remote on the sign-in keeps Remote alone, as on a
 * server without that level.
 */
async function changeMachineSignIn(client: R5dctlClient, use: MachineUse, way: ForgetSignIn, signIn: MachineSignInEntry | null, plan: MachineSignOutPlan | null, label: string): Promise<MachineSignOutPlan | null> {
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
      `Forgot ${label}, but could not change its sign-in “${signIn.name}”${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}, so the machine can still connect: revoke the sign-in under Settings → CLI & API.`,
    );
  }
}

/**
 * What a Forget did to the sign-in, for `--json`, and its lines for people:
 * what it lost or that it was revoked, who was signed out and who stays
 * signed in. A warning on stderr follows when this CLI ran on it.
 */
function writeForgetResult(json: boolean, forgotten: object, first: string, way: ForgetSignIn, planned: { signIn: MachineSignInEntry | null; plan: MachineSignOutPlan | null; thisCli: boolean }) {
  const { signIn, plan, thisCli } = planned;
  const cli = OTTI_COMMANDS.cli;
  const pick = (uses: readonly CredentialUse[]) => uses.map(({ kind, label: other }) => ({ kind, label: other }));
  const report: ForgetSignInReport =
    way === "keep"
      ? { change: "kept" }
      : !signIn || !plan
        ? { change: "not_found" }
        : {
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
  const lines = [first];
  if (report.change === "kept") lines.push("Its sign-in is unchanged, so it can connect again; revoke the sign-in under Settings → CLI & API if it shouldn't.");
  else if (report.change === "not_found") lines.push("Its sign-in isn't listed: it may have been revoked already.");
  else {
    const staying = [...report.staySignedIn.map(useText), ...(report.otti === "stays" ? [`${cli} on ${report.name}`] : [])];
    const signedOut = [...report.signedOut.map(useText), ...(report.otti === "signed_out" ? [`${cli} on ${report.name}`] : [])];
    if (report.change === "narrowed") {
      lines.push(`Its sign-in “${report.name}” lost what ${"label" in forgotten ? String(forgotten.label) : "it"} needs; it keeps ${describeCredentialScopes(report.scopesAfter)}.`);
      for (const scope of report.lost) lines.push(`  ${LOSS_TEXT[scope]}`);
    } else lines.push(`Revoked its sign-in “${report.name}”.`);
    if (signedOut.length) lines.push(`Signed out too: ${listText(signedOut)}.`);
    if (report.restricted.length) lines.push(`Restricted now, none of your credentials reach ${report.restricted.length === 1 ? "it" : "them"}: ${listText(report.restricted.map(useText))}.`);
    if (report.keepSecrets.length)
      lines.push(
        `With your secrets now, no longer Full access (${cli} doesn't work in ${report.keepSecrets.length === 1 ? "its" : "their"} commands): ${listText(report.keepSecrets.map(useText))}.`,
      );
    if (staying.length) lines.push(`Still signed in: ${listText(staying)}.`);
  }
  process.stdout.write(json ? `${JSON.stringify({ ...forgotten, signIn: report }, null, 2)}\n` : `${lines.join("\n")}\n`);
  if ("thisCli" in report && report.thisCli)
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

/** What became of a removed worker's files, in lines for people, with the command that deletes what is left. */
function filesLines(removal: R5dctlWorkerRemoval, windows: boolean): string[] {
  const files = removal.files, directory = files?.directory ?? null;
  const lost = removal.unpublished.length + removal.unpublishedMore;
  const lines: string[] = [];
  if (files?.state === "deleted") lines.push(`It deleted its files on its machine${directory ? ` (${directory})` : ""}.`);
  else if (files?.state === "partial")
    lines.push(`It couldn't delete all of its files${files.leftover ? `: delete the rest on its machine with ${deleteCommand(files.leftover, windows)}` : ""}.`);
  else if (files?.state === "unknown")
    lines.push(`It didn't say whether it deleted its files${directory ? ` in ${directory}: check its machine, and delete them there with ${deleteCommand(directory, windows)}` : ": check its machine"}.`);
  else
    lines.push(directory
      ? `Its files stay on its machine in ${directory}: delete them there with ${deleteCommand(directory, windows)}.`
      : "Its files stay on its machine, under the root it started with (by default ~/.local/share/otti/personal/).");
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
 * publish everything, changed nothing: what it couldn't publish is listed and
 * the command exits 1; `--force` removes it anyway. Ctrl+C stops following it,
 * not the removal.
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
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else
      process.stderr.write(
        [
          `${label} has ${count === 1 ? "something" : `${count} things`} it couldn't publish, so nothing was removed:`,
          ...removal.unpublished.map((item) => `  ${item.directory ?? "Its workspace"}: ${item.message}`),
          ...(removal.unpublishedMore ? [`  and ${removal.unpublishedMore} more`] : []),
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
    ...filesLines(removal, windows),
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
      ? `Shut down ${label}: it stopped, and with its sign-in revoked it is off your lists until it signs in again and starts.`
      : `Shut down ${label}: it stopped and stays on your lists, disconnected. Start it again on its machine with its start command (Settings → Workers shows it).`,
    `Its files stay on its machine${directory ? ` in ${directory}` : ""}.`,
    ...signInChangeLines(removal.signInChange, label),
    `If a service keeps ${label} running on its machine (launchd, a container's restart policy), it starts again and ${kept ? "connects" : "is refused"}: stop that service too. A systemd unit set up as documented stays stopped.`,
  ];
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${lines.join("\n")}\n`);
  warnOwnSignIn(removal.signInChange, status?.credentialId ?? null);
}

/**
 * `account browsers forget`, in the browser settings' order: find the
 * browser's sign-in and work out what changes (`machineSignOutPlan`, the
 * dialog's), forget the browser (refused while it is connected, and then
 * nothing changed), then narrow or revoke the sign-in (its sign-in loses
 * Browser access, or is revoked, or with `--keep-sign-in` stays), as the
 * browser's settings do: chats that chose
 * it follow the default again, and forgetting the default names the browser
 * that becomes the default (`--default`), unless no other browser remains.
 */
async function forgetBrowser(client: R5dctlClient, command: Extract<AccountCommand, { group: "browsers"; action: "forget" }>, json: boolean): Promise<void> {
  // The browser by its id or label, as the server finds it; a credential that can't read your browsers changes nothing.
  let browsers: R5dctlBrowserSummary[];
  try {
    browsers = (await accountRequest(() => client.account.browsers.list())).browsers;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} Nothing changed.`);
  }
  const wanted = command.browser.toLowerCase();
  const byLabel = browsers.filter((browser) => browser.label.toLowerCase() === wanted);
  const listed = browsers.find((browser) => browser.id === command.browser) ?? browsers.find((browser) => browser.label === command.browser) ?? (byLabel.length === 1 ? byLabel[0] : undefined);
  if (!listed) throw new Error(`No browser called ${command.browser} is listed for your account. Run ${OTTI_COMMANDS.cli} account browsers list for their labels.`);
  const use: MachineUse = { kind: "browser", label: listed.label };

  // Its sign-in and what changes, before anything changes.
  const planned = await planMachineSignIn(client, use, command.signIn, listed.label);

  // Forget it: refused while it is connected, or when it is the default and no other is named; then nothing changed.
  let forgotten: Awaited<ReturnType<R5dctlClient["account"]["browsers"]["forget"]>>;
  try {
    forgotten = await client.account.browsers.forget(listed.id, command.defaultBrowser);
  } catch (error) {
    if (error instanceof R5dctlApiError && (error.status === 404 || error.status === 409)) {
      // The server's own text: no such browser, it is connected, or which browser should become the default.
      const message = (error.body as { error?: unknown } | null)?.error;
      throw new Error(typeof message === "string" ? plain(message).slice(0, 1000) : error.status === 404 ? `No browser called ${command.browser} is listed for your account` : `${listed.label} is connected; stop it first`);
    }
    if (error instanceof R5dctlApiError && error.status === 403) throw new Error(credentialScopeRefusal(error) ?? `Could not forget ${listed.label}: ${error.message}`);
    throw new Error(`Could not forget ${listed.label}${error instanceof R5dctlApiError ? ` (HTTP ${error.status})` : ""}. Run ${OTTI_COMMANDS.cli} account browsers list before retrying.`);
  }

  // Then its sign-in, and what that did.
  const plan = await changeMachineSignIn(client, use, command.signIn, planned.signIn, planned.plan, listed.label);
  writeForgetResult(
    json,
    forgotten,
    `Forgot ${forgotten.label}: it left your lists, its registration history was deleted, and chats that chose it use the default browser again${
      forgotten.defaultBrowser ? ` (${forgotten.defaultBrowser.label})` : " (none: you have no other browser)"
    }.`,
    command.signIn,
    { ...planned, plan },
  );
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
    lines.push(`    Otti Connect: ${status.models.connectCommand}`);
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

  // Plan (only required when billing is active)
  if (status.plan.billingOn) {
    if (status.plan.ready) {
      const detail = status.plan.status ?? status.plan.reason;
      lines.push(`  ✓ Plan: active (${detail})`);
    } else {
      const trial = status.plan.trialAvailable ? " (free trial available)" : "";
      lines.push(`  ○ Plan: required${trial} — ${status.urls.plans}`);
    }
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
      // One answer for both settings: a JSON caller reads one document.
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
      write(results, `${lines.join("\n")}\n`);
    } catch (error) {
      if (error instanceof R5dctlApiError && error.status === 404) throw new Error(`No worker named ${command.label} is registered to your account`);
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
        ? `${result.browsers.map(browserLine).join("\n")}\n`
        : "No browsers registered.\n");
    } else if (command.action === "forget") {
      await forgetBrowser(client, command, json);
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
    if (value !== undefined && (value.length > 1_048_576 || value.includes("\0")))
      throw new Error("Account values must contain at most 1048576 characters and cannot contain NUL characters");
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
