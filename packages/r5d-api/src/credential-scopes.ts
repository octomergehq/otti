import { z } from "zod";
import { OTTI_COMMANDS, type CommandNames } from "./command-names";

/**
 * What an account credential may do. There is still one credential per
 * machine and environment, shared by the r5d clients there; its scopes
 * are that credential's. The person approving a sign-in chooses them, Settings
 * → CLI & API can narrow them, and the server checks them on every route that
 * accepts an account credential.
 *
 * - `browser`: connect r5d-browser (registration, polls, secret fills).
 * - `remote`: connect `r5d-worker start --remote`, a machine without a
 *   workspace. A remote whose sign-in allows no more is restricted: its
 *   shells and terminals receive no secrets.
 * - `remote:secrets`: Remote with secrets, a remote whose shells and
 *   terminals receive what a worker's do (the account's environment and
 *   secret files, the project's environment, the git hosts' credentials and
 *   keys, the git identity) but never the agent credential (`OTTI_TOKEN`), so
 *   nothing there acts on the account. Implies `remote`.
 * - `agents`: Agent host, a computer Octomerge Connect (the client
 *   `otti-connect`) connects to run the agents signed in
 *   there for the account's chats, and nothing else: it reaches no product
 *   API, connects no worker or remote, receives no secrets and approves
 *   nothing. It implies no other scope, and only `full` implies it. Offered
 *   only where it was asked for or is held (`ON_REQUEST_SCOPES`).
 * - `r5dctl:read`: the product API's reads (otti, scripts). Also named
 *   `otti:read` (`CREDENTIAL_SCOPE_RENAMES`).
 * - `r5dctl:write`: the product API's changes too, such as starting agents on
 *   any worker; implies `r5dctl:read`. Also named `otti:write`.
 * - `full`: everything the account can do, all of the above and connecting a
 *   worker with a workspace, approving sign-ins and administering credentials.
 */
export const CREDENTIAL_SCOPES = ["browser", "remote", "remote:secrets", "agents", "r5dctl:read", "r5dctl:write", "full"] as const;
export type CredentialScope = (typeof CREDENTIAL_SCOPES)[number];

/** The product API's scopes under Octomerge's names: `otti:read` and `otti:write` are `r5dctl:read` and
 * `r5dctl:write`, the IDs every credential stores and every server reports until a later release renames them.
 * Clients and servers take either name wherever a scope comes in, and send and store the IDs above. */
export const CREDENTIAL_SCOPE_RENAMES = { "otti:read": "r5dctl:read", "otti:write": "r5dctl:write" } as const satisfies Readonly<Record<string, CredentialScope>>;

/** A scope's ID when `value` names one by either name; anything else unchanged. */
export function canonicalCredentialScope(value: unknown): unknown {
  return typeof value === "string" && Object.hasOwn(CREDENTIAL_SCOPE_RENAMES, value) ? CREDENTIAL_SCOPE_RENAMES[value as keyof typeof CREDENTIAL_SCOPE_RENAMES] : value;
}

/** A scope by either name, read as its ID. */
export const credentialScopeSchema = z.preprocess(canonicalCredentialScope, z.enum(CREDENTIAL_SCOPES));
/** A requested or granted set: at least one scope, each once at most. */
export const credentialScopesSchema = z.array(credentialScopeSchema).min(1).max(CREDENTIAL_SCOPES.length);

export function isCredentialScope(value: unknown): value is CredentialScope {
  return typeof value === "string" && (CREDENTIAL_SCOPES as readonly string[]).includes(value);
}

/** The scopes of a stored or reported set the client or server knows, by either name, ignoring anything else. */
export function knownCredentialScopes(values: readonly unknown[] | null | undefined): CredentialScope[] {
  return (values ?? []).map(canonicalCredentialScope).filter(isCredentialScope);
}

/** The narrower scope a scope implies besides itself; `full` implies every one. */
const IMPLIED_SCOPES: Readonly<Partial<Record<CredentialScope, CredentialScope>>> = { "r5dctl:write": "r5dctl:read", "remote:secrets": "remote" };

/** Whether `scopes` allow `need`: `full` allows everything, `r5dctl:write`
 * allows `r5dctl:read` and `remote:secrets` allows `remote`. */
export function credentialAllows(scopes: readonly string[], need: CredentialScope): boolean {
  const known = knownCredentialScopes(scopes);
  if (known.includes("full")) return true;
  return known.includes(need) || known.some(scope => IMPLIED_SCOPES[scope] === need);
}

/** The smallest equivalent set, in vocabulary order: `full` alone when it is
 * there, and no scope another one there implies (`r5dctl:write` without
 * `r5dctl:read`, `remote:secrets` without `remote`). */
export function normalizeCredentialScopes(scopes: readonly string[]): CredentialScope[] {
  const known = knownCredentialScopes(scopes);
  if (known.includes("full")) return ["full"];
  return CREDENTIAL_SCOPES.filter(scope => known.includes(scope) && !known.some(other => IMPLIED_SCOPES[other] === scope));
}

/**
 * The scopes a server grants only once its database takes them. The check
 * `r5dctl_credentials_valid_scopes` (and, for `remote:secrets`,
 * `worker_enrollment_tokens_valid_access`) names every allowed value, so each
 * came with a contract step that widens it, which an operator applies:
 * `0184_remote_secrets_contract.sql` for `remote:secrets`,
 * `0203_agents_scope_contract.sql` for `agents`. Until its step applies, a
 * server neither offers nor grants such a scope: getSettings'
 * `installation.grantableScopes` leaves it out, and asking for it is refused
 * with 409 `credential_scope_unavailable`.
 */
export const CONTRACT_SCOPES = ["remote:secrets", "agents"] as const satisfies readonly CredentialScope[];
export type ContractScope = (typeof CONTRACT_SCOPES)[number];
export function isContractScope(value: unknown): value is ContractScope {
  return typeof value === "string" && (CONTRACT_SCOPES as readonly string[]).includes(value);
}

/**
 * The scopes offered only where they were asked for or are held: Agent host,
 * which only Octomerge Connect's sign-in asks for. The approval page of such a
 * sign-in preselects it, and Change access offers it to a sign-in that has
 * it. Create API key, enrollment tokens, `--access` and every other client's
 * approval don't offer it, and spelling Full access out
 * (`allowedCredentialScopes`) leaves it out.
 */
export const ON_REQUEST_SCOPES = ["agents"] as const satisfies readonly CredentialScope[];
export function isOnRequestScope(value: unknown): value is (typeof ON_REQUEST_SCOPES)[number] {
  return typeof value === "string" && (ON_REQUEST_SCOPES as readonly string[]).includes(value);
}

/** Every scope `scopes` allow, one by one, in vocabulary order: Full access
 * and the wider scopes spelled out, as a narrowing starts from them. A scope
 * offered only on request (Agent host) is in it only when `scopes` name it:
 * Full access allows it, but nothing that holds Full access asked for it. */
export function allowedCredentialScopes(scopes: readonly string[]): CredentialScope[] {
  const named = normalizeCredentialScopes(scopes);
  return CREDENTIAL_SCOPES.filter((scope) => credentialAllows(scopes, scope) && (!isOnRequestScope(scope) || named.includes(scope)));
}

/** Both sets' grants: an upgrade in place adds the approved scopes to the
 * machine's credential, so its other clients keep working. */
export function mergeCredentialScopes(left: readonly string[], right: readonly string[]): CredentialScope[] {
  return normalizeCredentialScopes([...left, ...right]);
}

/** Whether `next` grants nothing `current` does not: Settings may only narrow. */
export function credentialScopesWithin(next: readonly string[], current: readonly string[]): boolean {
  return normalizeCredentialScopes(next).every(scope => credentialAllows(current, scope));
}

/** How a scope reads in the approval page, Settings and `auth status`. The
 * product API's scopes keep their IDs (`r5dctl:read`, `r5dctl:write`) and
 * read as what they open. */
export const CREDENTIAL_SCOPE_LABELS: Record<CredentialScope, string> = {
  browser: "Browser",
  remote: "Remote",
  "remote:secrets": "Remote with secrets",
  agents: "Agent host",
  "r5dctl:read": "Chats and projects (read only)",
  "r5dctl:write": "Chats and projects",
  full: "Full access",
};

/** What each choice allows, as the approval page explains it. */
export const CREDENTIAL_SCOPE_DESCRIPTIONS: Record<CredentialScope, string> = {
  browser: "Connect this machine's Chrome, so agents can use it. Nothing else.",
  remote: "Connect this machine as a remote: agents run commands and file tools here, and no secret of yours is sent to it.",
  "remote:secrets":
    "Connect this machine as a remote whose commands get your secrets: your environment variables and secret files, your projects' variables and git access. They can't use your account.",
  agents: "Connect this computer as an agent host with Octomerge Connect: it runs the agents signed in there for your chats. It can't read your secrets or reach your workers.",
  "r5dctl:read": "Read your chats, projects and settings, from the command line or a script. No changes.",
  "r5dctl:write": "Read and change your chats, projects and settings, from the command line or a script, including starting agents on any of your workers.",
  full: "Everything your account can do: all of the above, connecting a worker with a workspace and managing sign-ins and API keys. New ones wait for your approval.",
};

/** The scopes as a sentence fragment, such as "Browser, Chats and projects (read only)". */
export function describeCredentialScopes(scopes: readonly string[]): string {
  const normalized = normalizeCredentialScopes(scopes);
  return normalized.length ? normalized.map(scope => CREDENTIAL_SCOPE_LABELS[scope]).join(", ") : "nothing";
}

/** The r5d clients that sign in with the device sign-in, by the IDs they send: the CLIs' `auth login`, the
 * phone apps, which sign in the same way from a browser sheet, Octomerge Connect (`otti-connect`), which connects a
 * person's computer as an agent host, and the desktop app (`otti-desktop`), which runs its
 * computer's worker and browser and shows the chats. */
export const CREDENTIAL_CLIENTS = ["r5dctl", "r5d-worker", "r5d-browser", "r5d-ios", "r5d-android", "otti-connect", "otti-desktop"] as const;
export type CredentialClient = (typeof CREDENTIAL_CLIENTS)[number];
export const credentialClientSchema = z.enum(CREDENTIAL_CLIENTS);
export function isCredentialClient(value: unknown): value is CredentialClient {
  return typeof value === "string" && (CREDENTIAL_CLIENTS as readonly string[]).includes(value);
}
/** The phone apps: they ask for otti, as `auth login` does, and the approval page speaks of an app on a phone. */
export const APP_CLIENTS = ["r5d-ios", "r5d-android"] as const satisfies readonly CredentialClient[];
export type AppClient = (typeof APP_CLIENTS)[number];
export function isAppClient(client: string | null | undefined): client is AppClient {
  return (APP_CLIENTS as readonly string[]).includes(client ?? "");
}
/** Octomerge Connect, which asks to connect its computer as an agent host (Agent host): the approval page says so, and
 * what it can't do. It keeps a sign-in of its own, apart from the CLIs' on that computer. */
export const AGENT_HOST_CLIENT = "otti-connect" satisfies CredentialClient;
export function isAgentHostClient(client: string | null | undefined): client is typeof AGENT_HOST_CLIENT {
  return client === AGENT_HOST_CLIENT;
}
/** The desktop app: it asks for Full access, since it runs its computer's worker and browser and
 * reads and writes the chats, and it saves its sign-in to the machine's shared configuration, which otti,
 * otti-worker and otti-browser there use too. It opens the approval page itself: no page's `auth` command
 * signs it in, and it is not a phone app. */
export const DESKTOP_CLIENT = "otti-desktop" satisfies CredentialClient;
export function isDesktopClient(client: string | null | undefined): client is typeof DESKTOP_CLIENT {
  return client === DESKTOP_CLIENT;
}
/** The clients a page's `auth` command signs in: the CLIs, never a phone app, Octomerge Connect or the desktop app. */
export const PAIRABLE_CLIENTS = ["r5dctl", "r5d-worker", "r5d-browser"] as const satisfies readonly CredentialClient[];
export type PairableClient = (typeof PAIRABLE_CLIENTS)[number];
export const pairableClientSchema = z.enum(PAIRABLE_CLIENTS);
/** What a client is called where people read about it (the approval page,
 * approvals, Settings): what it is rather than its command, a phone app's
 * phone, and Octomerge Connect by its name. A build of the desktop app may have
 * a name of its own. The web app puts the product's name before a phone app's
 * ("<product> for iPhone"). */
export const CREDENTIAL_CLIENT_LABELS: Record<CredentialClient, string> = {
  r5dctl: "Command-line tool",
  "r5d-worker": "Worker",
  "r5d-browser": "Browser",
  "r5d-ios": "iPhone",
  "r5d-android": "Android",
  "otti-connect": "Octomerge Connect",
  "otti-desktop": "Desktop app",
};

/** What `auth login` asks for by default: what the client needs. The person
 * approving sees it preselected and may change it. r5d-worker asks for Full
 * access, or with `remote` for Remote, and with `secrets` too for Remote with
 * secrets. The apps ask for otti as the CLI does: they read the list, the
 * change feed and the chats, mark chats seen, delete them, and write in
 * and start chats. Octomerge Connect needs Agent
 * host; it sends no scopes itself, and the server records this as its
 * request, so approving its sign-in as it stands never grants more. The
 * desktop app asks for Full access; one that sends no scopes is recorded as
 * asking for it too. */
export function clientRequestedScopes(client: CredentialClient, options: { remote?: boolean; secrets?: boolean; readOnly?: boolean } = {}): CredentialScope[] {
  if (client === "r5d-browser") return ["browser"];
  if (isAgentHostClient(client)) return ["agents"];
  if (isDesktopClient(client)) return ["full"];
  if (client === "r5d-worker") return [options.remote ? (options.secrets ? "remote:secrets" : "remote") : "full"];
  return [options.readOnly ? "r5dctl:read" : "r5dctl:write"];
}

/** `--access` values: the scope names, and `otti` (or `otti:write`) for
 * `r5dctl:write` and `otti:read` for `r5dctl:read`; `r5dctl`, the name for
 * `r5dctl:write` before them, is taken too. Not Agent host: only Octomerge Connect
 * asks for it. */
const ACCESS_ALIASES: Readonly<Record<string, CredentialScope>> = { otti: "r5dctl:write", ...CREDENTIAL_SCOPE_RENAMES, r5dctl: "r5dctl:write" };
const ACCESS_NAMES = ["browser", "remote", "remote:secrets", "otti", "otti:read", "full"];
export function parseCredentialScopeArgument(value: string): CredentialScope[] {
  const scopes: CredentialScope[] = [];
  for (const raw of value.split(",").map(part => part.trim().toLowerCase()).filter(Boolean)) {
    const scope = Object.hasOwn(ACCESS_ALIASES, raw) ? ACCESS_ALIASES[raw]! : raw;
    if (isOnRequestScope(scope))
      throw new Error(`Access ${JSON.stringify(raw)} (${CREDENTIAL_SCOPE_LABELS[scope]}) is Octomerge Connect's: it asks for it when it connects a computer as an agent host. Use ${ACCESS_NAMES.join(", ")}`);
    if (!isCredentialScope(scope)) throw new Error(`Unknown access ${JSON.stringify(raw)}: use ${ACCESS_NAMES.join(", ")}`);
    scopes.push(scope);
  }
  if (!scopes.length) throw new Error(`Name at least one access: ${ACCESS_NAMES.slice(0, -1).join(", ")} or ${ACCESS_NAMES.at(-1)}`);
  return normalizeCredentialScopes(scopes);
}

/** What a refused client should do: which client's `auth login` (with which
 * options) adds the missing scope, and what to choose on the approval page.
 * Agent host comes only with Octomerge Connect's own sign-in. */
export const CREDENTIAL_SCOPE_REMEDIES: Record<
  CredentialScope,
  { client: keyof Omit<CommandNames, "macosVm">; options: string; choose: string } | { client: typeof AGENT_HOST_CLIENT; choose: string }
> = {
  browser: { client: "browser", options: "", choose: CREDENTIAL_SCOPE_LABELS.browser },
  remote: { client: "worker", options: " --remote", choose: CREDENTIAL_SCOPE_LABELS.remote },
  "remote:secrets": { client: "worker", options: " --remote --secrets", choose: `${CREDENTIAL_SCOPE_LABELS.remote} and ${"With your secrets"}` },
  agents: { client: AGENT_HOST_CLIENT, choose: CREDENTIAL_SCOPE_LABELS.agents },
  "r5dctl:read": { client: "cli", options: "", choose: CREDENTIAL_SCOPE_LABELS["r5dctl:write"] },
  "r5dctl:write": { client: "cli", options: "", choose: `${CREDENTIAL_SCOPE_LABELS["r5dctl:write"]} without Read only` },
  full: { client: "worker", options: "", choose: CREDENTIAL_SCOPE_LABELS.full },
};

/** A refusal for a missing scope, naming what this sign-in cannot do, what
 * it allows, and how to add the missing scope on this machine. `what` is the
 * refused action as a verb phrase: "connect a worker with a workspace". An
 * API key gets another key instead: nothing upgrades a key in place. The
 * `auth login` it names is in `names`, those of the refused client;
 * Octomerge's when it names none. */
export function missingCredentialScopeMessage(input: { what: string; need: CredentialScope; scopes: readonly string[]; credentialType?: "device" | "api_key"; names?: CommandNames }): string {
  const alternative = input.need === "full" ? "" : " (or Full access)";
  const remedy = CREDENTIAL_SCOPE_REMEDIES[input.need];
  // No key or `auth login` gets Agent host: Octomerge Connect's own sign-in asks for it.
  if (remedy.client === AGENT_HOST_CLIENT)
    return `This ${input.credentialType === "api_key" ? "API key" : "machine's sign-in"} can't ${input.what}: it allows ${describeCredentialScopes(input.scopes)}. Connect the computer with ${CREDENTIAL_CLIENT_LABELS[AGENT_HOST_CLIENT]}: its own sign-in asks for ${remedy.choose}.`;
  if (input.credentialType === "api_key")
    return `This API key can't ${input.what}: it allows ${describeCredentialScopes(input.scopes)}. Create an API key with ${CREDENTIAL_SCOPE_LABELS[input.need]}${alternative} under Settings → CLI & API.`;
  const command = `${(input.names ?? OTTI_COMMANDS)[remedy.client]} auth login${remedy.options}`;
  return `This machine's sign-in can't ${input.what}: it allows ${describeCredentialScopes(input.scopes)}. Run \`${command}\` there and choose ${remedy.choose}${alternative}; the machine's other clients keep working.`;
}

/**
 * What a remote's commands, terminals and file tools get, by the
 * sign-in it registered with, least first:
 * - `restricted` (Remote alone): none of the account's secrets;
 * - `secrets` (`remote:secrets`, With your secrets): what a worker's commands
 *   get, except the agent credential (`OTTI_TOKEN`);
 * - `full` (Full access): what a worker's commands get, the agent credential
 *   included.
 */
export const REMOTE_ACCESS = ["restricted", "secrets", "full"] as const;
export type RemoteAccess = (typeof REMOTE_ACCESS)[number];
export const remoteAccessSchema = z.enum(REMOTE_ACCESS);

/** The access of a remote registered with a sign-in that allows `scopes`. */
export function remoteAccessOf(scopes: readonly string[]): RemoteAccess {
  if (credentialAllows(scopes, "full")) return "full";
  return credentialAllows(scopes, "remote:secrets") ? "secrets" : "restricted";
}

/** A remote's access as people read it on its own: "With your secrets". */
export const REMOTE_ACCESS_LABELS: Record<RemoteAccess, string> = { restricted: "Restricted", secrets: "With your secrets", full: "Full access" };

/** A remote's role as `otti account workers list` and the agents' instructions name it. */
export const REMOTE_ROLES: Record<RemoteAccess, string> = { restricted: "remote (restricted)", secrets: "remote (secrets)", full: "remote (full)" };

/**
 * What an enrollment token's machine becomes: a worker with a
 * workspace (`full`, Full access for that worker only), a restricted remote
 * (`remote`) or a remote with secrets (`remote:secrets`). The token is for
 * one worker label, works once within an hour, and is exchanged by
 * `r5d-worker auth --enroll` for a credential bound to that label: it
 * registers only that label, as that kind, reaches no product API and
 * administers nothing. A Full enrollment's worker is a trusted worker
 * otherwise: agents running there get agent credentials, as on any worker
 * with Full access.
 */
export const WORKER_ENROLLMENT_ACCESS = ["full", "remote", "remote:secrets"] as const;
export type WorkerEnrollmentAccess = (typeof WORKER_ENROLLMENT_ACCESS)[number];
export const workerEnrollmentAccessSchema = z.enum(WORKER_ENROLLMENT_ACCESS);

/** Whether an enrollment of `access` connects a remote. */
export const enrollsRemote = (access: string | null | undefined) => access === "remote" || access === "remote:secrets";

/** The scopes an enrollment's credential gets: its access, bound to its label. */
export function enrollmentCredentialScopes(access: WorkerEnrollmentAccess): CredentialScope[] {
  return [access];
}

/** What a credential bound to a worker label registers: a worker with
 * a workspace while it has Full access, a remote while it has Remote, nothing
 * once Settings narrowed it to less. */
export function enrollmentKind(scopes: readonly string[]): "worker" | "remote" | null {
  if (credentialAllows(scopes, "full")) return "worker";
  return credentialAllows(scopes, "remote") ? "remote" : null;
}

/** What an enrollment's credential's scopes make it, as a token's access;
 * null once Settings took its access away. */
export function enrollmentAccessOf(scopes: readonly string[]): WorkerEnrollmentAccess | null {
  const kind = enrollmentKind(scopes);
  if (kind === "worker") return "full";
  if (kind === "remote") return credentialAllows(scopes, "remote:secrets") ? "remote:secrets" : "remote";
  return null;
}

/** A sign-in's access in words, with an enrollment's binding: "Full
 * access, for the worker gpu-1 only". */
export function describeCredentialAccess(input: { scopes: readonly string[]; workerLabel?: string | null }): string {
  if (!input.workerLabel) return describeCredentialScopes(input.scopes);
  const access = enrollmentAccessOf(input.scopes);
  if (access === "full") return `${CREDENTIAL_SCOPE_LABELS.full}, for the worker ${input.workerLabel} only`;
  if (access) return `${CREDENTIAL_SCOPE_LABELS[access]}, for the remote ${input.workerLabel} only`;
  return `nothing: an enrollment for ${input.workerLabel} whose access was taken away`;
}

/** A refusal of an enrollment's credential begins with this, so a
 * client tells it from a refusal that another `auth login` fixes. */
export const ENROLLMENT_REFUSAL_PREFIX = "This machine's sign-in is an enrollment for ";

/** Why an enrollment's credential may not `what` ("use r5dctl or the
 * API"), and what to do on that machine instead: sign that client in with a
 * configuration file of its own, or do it in a signed-in browser. */
export function enrollmentCredentialRefusal(input: { what: string; workerLabel: string; instead: string }): string {
  return `${ENROLLMENT_REFUSAL_PREFIX}${input.workerLabel}: it connects only that worker, so it can't ${input.what}. ${input.instead}`;
}

/** Whether a server's refusal is one of an enrollment's credential. */
export function isEnrollmentRefusal(detail: string | undefined): boolean {
  return !!detail && detail.startsWith(ENROLLMENT_REFUSAL_PREFIX);
}

/** A worker label, as `r5d-worker start --label` and the relay take it. */
export const WORKER_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
