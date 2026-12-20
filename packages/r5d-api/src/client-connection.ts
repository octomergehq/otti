import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clientCommand } from "./client-launch";
import { clientRequestedScopes, describeCredentialScopes, isEnrollmentRefusal } from "./credential-scopes";

/** Where `r5dctl`, `r5d-worker` and `r5d-browser` connect, and with which
 * credential.
 *
 * The credential is the machine's one sign-in per server: `auth login`
 * on any of the three saves one credential for the server it signs in to,
 * shared by all three. Its scopes say what it may do, as the person
 * approving chose: sign in r5dctl, connect a browser, a remote or a worker
 * with a workspace. The server checks them; nothing here does.
 *
 * A configuration file keeps a sign-in per server:
 * its default server's (`baseUrl`, https://octomerge.dev when it names none) at
 * the top level, as every release saved it, and those of other servers in
 * `servers`, keyed by origin. So one machine runs clients for several
 * servers side by side, each with the sign-in of its own server.
 *
 * Every agent shell inherits `OTTI_BASE_URL` and `OTTI_TOKEN`: the conversation's
 * own credential for the environment the agent runs in. A client started there
 * to reach another environment must never send that credential elsewhere, and
 * an explicitly named `--config` must mean what it says. So:
 *
 * - The origin is the first of: `--base-url`, the explicitly named
 *   `--config`'s default server, `OTTI_BASE_URL`, the default config's default
 *   server, https://octomerge.dev.
 * - The credential is the first of: `--token`/`--api-key`, the explicitly
 *   named `--config`'s sign-in for the origin, `OTTI_TOKEN`/`OTTI_API_KEY`, the
 *   default config's sign-in for the origin.
 * - An explicitly named `--config` replaces the environment and the default
 *   config entirely: it resolves the same in every shell.
 * - A config file's sign-in is the one saved for the origin, so it only ever
 *   goes to the server it was issued for. The environment's credential was
 *   issued for `OTTI_BASE_URL` (https://octomerge.dev when it is unset):
 *   selected for any other origin, it is refused before any request, and a
 *   lower-precedence credential is never substituted for it.
 * - Only the `OTTI_*` names count: the `R5D_*` names of releases before the
 *   agent-facing rename are not read, so a shell or script that still sets
 *   them reaches no server with them (a clean cut).
 *
 * The default is Octomerge's production, which moved from r5d.dev to
 * octomerge.dev. A config whose `baseUrl` names https://r5d.dev keeps it and
 * reaches production through that legacy host.
 */
export const DEFAULT_CLIENT_ORIGIN = "https://octomerge.dev";

/** The three clients that share the sign-in; messages name the one running. */
export type ClientName = "r5dctl" | "r5d-worker" | "r5d-browser";

/** A connection the client refuses to make, or one the server refused, with
 * a message written for the person starting it: clients print it as is. */
export class ClientConnectionError extends Error {
  override name = "ClientConnectionError";
}

/** What `r5d-worker start` and `r5d-browser start` exit with when their
 * credential is missing or refused (EX_CONFIG): none saved for the server, one
 * issued for another server, or one the server refused (revoked, narrowed, or
 * a label another sign-in holds). Only the person running the client can fix
 * that, so a service manager that restarts a failed client leaves it stopped
 * (systemd: `RestartPreventExitStatus=78`); every other failure, such as an
 * unreachable server, exits with 1 and is worth a retry. `r5d-worker start`
 * also ends with it on a setting only that person can change and on a Bun
 * older than the worker's minimum (r5d-worker's bun-version.ts). */
export const CLIENT_CREDENTIAL_EXIT_CODE = 78;

/** A missing or refused credential (`CLIENT_CREDENTIAL_EXIT_CODE`). */
export class ClientCredentialError extends ClientConnectionError {
  override name = "ClientCredentialError";
}

/** The configuration every client reads, and `auth login` saves, unless
 * `--config` names another: `~/.config/otti/config.json`, or
 * `~/.config/r5d/r5dctl/config.json` on a machine that already has it, where
 * earlier releases kept it. Such a machine keeps it until its owner moves it
 * (`otti-worker move`, which leaves nothing at the old path): it holds the
 * sign-ins its clients share, a launcher an earlier release installed reads
 * only that file, and a copy would diverge from it at the next sign-in. Whatever is at
 * the old path counts, a link or a file this user can't read too, so the
 * clients read it, or say why they can't, as before; only a path with nothing
 * there (or no directory above it) gives the new one, whose missing
 * directories saving creates private (0700), as it always did. */
export function defaultClientConfigPath(): string {
  const kept = earlierClientConfigPath();
  try {
    fs.lstatSync(kept);
    return kept;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return kept;
  }
  return newClientConfigPath();
}

/** The default configuration of a machine without the old file
 * (`defaultClientConfigPath`): `~/.config/otti/config.json`. */
export function newClientConfigPath(): string {
  return path.join(os.homedir(), ".config", "otti", "config.json");
}

/** Where earlier releases kept the default configuration, which a machine
 * that has it keeps until it is moved (`otti-worker move`). */
export function earlierClientConfigPath(): string {
  return path.join(os.homedir(), ".config", "r5d", "r5dctl", "config.json");
}

/** Whether a client's configuration is the new default file, which no
 * release from before it reads: `--config` didn't name it, it is
 * `~/.config/otti/config.json`, and it is there. Such a release would find no
 * sign-in, so the updater's floor (client-update.ts) never activates one for
 * this client. A named file, or the old one, is read by every release alike. */
export function clientConfigUsesNewName(configPath: string, explicit: boolean): boolean {
  const fresh = newClientConfigPath();
  if (explicit || path.resolve(configPath) !== fresh) return false;
  try {
    fs.lstatSync(fresh);
    return true;
  } catch {
    return false;
  }
}

/** One server's saved sign-in: a device sign-in's token, or an API key that
 * `auth api-key create --save` saved. */
export type ClientSignIn = { token?: string; apiKey?: string };

/** What a client configuration file holds: its default server (`baseUrl`,
 * https://octomerge.dev when it names none) with that server's sign-in at the
 * top level, and the sign-ins of other servers in `servers`, keyed by their
 * origin. A file one server signed in to is one without `servers`, as every
 * earlier release saved it, and a release that predates `servers` reads it
 * the same: the default server's sign-in. */
export type ClientConfigValues = ClientSignIn & { baseUrl?: string; servers?: Record<string, ClientSignIn> };

const configText = (field: unknown) => (typeof field === "string" && field ? field : undefined);

function signInValues(value: unknown): ClientSignIn {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const token = configText(record.token), apiKey = configText(record.apiKey);
  return { ...(token ? { token } : {}), ...(apiKey ? { apiKey } : {}) };
}

const signedIn = (signIn: ClientSignIn | undefined): signIn is ClientSignIn => !!(signIn?.token || signIn?.apiKey);

/** The fields a client configuration file may hold; anything else is ignored.
 * A `servers` key that is no server origin, and an entry without a
 * credential, are left out; a key is taken as its origin (a trailing `/`
 * dropped), and of two keys for one origin the first counts. */
export function clientConfigValues(value: unknown): ClientConfigValues {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const baseUrl = configText(record.baseUrl);
  const servers: Record<string, ClientSignIn> = {};
  if (record.servers && typeof record.servers === "object" && !Array.isArray(record.servers))
    for (const [key, entry] of Object.entries(record.servers as Record<string, unknown>)) {
      let origin: string;
      try {
        origin = parseClientOrigin(key, "A servers key");
      } catch {
        continue;
      }
      const signIn = signInValues(entry);
      if (signedIn(signIn) && !Object.hasOwn(servers, origin)) servers[origin] = signIn;
    }
  return { ...(baseUrl ? { baseUrl } : {}), ...signInValues(record), ...(Object.keys(servers).length ? { servers } : {}) };
}

/** A configuration's default server: its `baseUrl`, else the default origin.
 * A malformed `baseUrl` throws, naming the file; it is only read where it
 * decides something. */
export function clientConfigDefaultOrigin(config: Pick<ClientConfigValues, "baseUrl">, configPath: string): string {
  return config.baseUrl ? parseClientOrigin(config.baseUrl, `The baseUrl in ${configPath}`) : DEFAULT_CLIENT_ORIGIN;
}

/** The sign-in a configuration holds for `origin`: the top level's when
 * `origin` is its default server, else the `servers` entry for it. */
export function clientConfigSignIn(config: ClientConfigValues, configPath: string, origin: string): ClientSignIn | undefined {
  const signIn = origin === clientConfigDefaultOrigin(config, configPath) ? config : config.servers?.[origin];
  return signedIn(signIn) ? signInValues(signIn) : undefined;
}

/** The servers a configuration holds sign-ins for, its default server first.
 * For messages, so it throws for nothing: the sign-in under a malformed
 * `baseUrl` belongs to no server. */
export function clientConfigServers(config: ClientConfigValues): string[] {
  let defaultOrigin: string | undefined;
  try {
    defaultOrigin = clientConfigDefaultOrigin(config, "");
  } catch {
    defaultOrigin = undefined;
  }
  const others = Object.keys(config.servers ?? {}).filter((origin) => origin !== defaultOrigin);
  return [...(defaultOrigin && signedIn(config) ? [defaultOrigin] : []), ...others];
}

/** A configuration with `signIn` saved as `origin`'s, in place of the sign-in
 * it held for `origin`, beside those of other servers. It is the default
 * server's (the top level) when `origin` is the default server, and also when
 * the default server has no sign-in: on a machine's first sign-in, or after
 * `auth logout` there, `origin` becomes the default server. Any other server's
 * goes to `servers`, and the default server stays. */
export function withClientSignIn(
  config: ClientConfigValues,
  configPath: string,
  origin: string,
  signIn: ClientSignIn,
): { config: ClientConfigValues; isDefault: boolean; defaultOrigin: string } {
  let defaultOrigin: string | undefined;
  try {
    defaultOrigin = clientConfigDefaultOrigin(config, configPath);
  } catch {
    // A malformed baseUrl names no server, and its sign-in belongs to none:
    // this sign-in takes its place.
    defaultOrigin = undefined;
  }
  const servers = { ...config.servers };
  const saved = signInValues(signIn);
  if (origin === defaultOrigin || !defaultOrigin || !signedIn(config)) {
    delete servers[origin];
    return { config: { baseUrl: origin, ...saved, ...(Object.keys(servers).length ? { servers } : {}) }, isDefault: true, defaultOrigin: origin };
  }
  servers[origin] = saved;
  return { config: { ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}), ...signInValues(config), servers }, isDefault: false, defaultOrigin };
}

/** A configuration without `origin`'s sign-in, after `auth logout` revoked
 * `credential`: only while that sign-in is still that credential, so a sign-in
 * saved meanwhile stays. The default server's leaves `baseUrl`, which stays the
 * default server until a sign-in elsewhere takes its place (`withClientSignIn`).
 * Undefined when there is nothing to remove. */
export function withoutClientSignIn(config: ClientConfigValues, configPath: string, origin: string, credential: string): ClientConfigValues | undefined {
  const holds = (signIn: ClientSignIn | undefined) => !!signIn && (signIn.token === credential || signIn.apiKey === credential);
  let defaultOrigin: string | undefined;
  try {
    defaultOrigin = clientConfigDefaultOrigin(config, configPath);
  } catch {
    defaultOrigin = undefined;
  }
  const servers = { ...config.servers };
  if (origin === defaultOrigin) {
    if (!holds(config)) return undefined;
    return { ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}), ...(Object.keys(servers).length ? { servers } : {}) };
  }
  if (!holds(servers[origin])) return undefined;
  delete servers[origin];
  return { ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}), ...signInValues(config), ...(Object.keys(servers).length ? { servers } : {}) };
}

export type ClientCredentialSource =
  | { kind: "flag"; name: "--token" | "--api-key" }
  | { kind: "environment"; name: "OTTI_TOKEN" | "OTTI_API_KEY"; issuedFor: string }
  /** The file's sign-in for the connection's origin, so issued for it. */
  | { kind: "config"; path: string; explicit: boolean };

export type ClientCredential = { value: string; type: "token" | "apiKey"; source: ClientCredentialSource };

export type ClientConnection = {
  origin: string;
  /** The setting that chose the origin, as messages name it. */
  originSource: string;
  /** The config file this invocation reads (and `auth login` writes), and
   * whether `--config` named it. */
  configPath: string;
  configExplicit: boolean;
  /** The servers that file holds sign-ins for, its default server first
   * (`clientConfigServers`): messages name them. */
  configServers: string[];
  credential?: ClientCredential;
  /** Set instead of `credential` when the credential precedence selects was
   * issued for another origin. Nothing may be sent with it. */
  refusal?: string;
};

export type ClientConnectionInput = {
  flags: { baseUrl?: string; token?: string; apiKey?: string };
  /** The configuration read: its path, whether `--config` named it, and its
   * values (empty when the file does not exist). */
  config: { path: string; explicit: boolean; values: ClientConfigValues };
  environment: Record<string, string | undefined>;
};

/** A server origin such as https://octomerge.dev: no path, query, fragment or
 * embedded credentials. The value itself is not echoed, since a malformed one
 * may carry a secret. */
export function parseClientOrigin(value: string, setting: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ClientConnectionError(`${setting} is not a URL; use a server origin such as ${DEFAULT_CLIENT_ORIGIN}`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new ClientConnectionError(`${setting} must be a server origin such as ${DEFAULT_CLIENT_ORIGIN}, without a path, query or credentials`);
  return url.origin;
}

const variable = (environment: Record<string, string | undefined>, name: string) => environment[name] || undefined;

/** The `auth login` command that saves a credential for `origin`: r5dctl's by
 * default, or the running client's own alias of it (the same sign-in).
 * r5dctl takes the connection options before the command, the worker and the
 * browser after it. `flags` follow the command: what the sign-in asks for,
 * such as `--remote`. The client is named as this process was started
 * (`clientCommand`): a client npx runs names its npx command. It always
 * names `--base-url`: without it, the command would sign in to the
 * configuration's default server, which need not be `origin`. */
export function clientLoginCommand(origin: string, input: { client?: ClientName; configPath?: string; flags?: readonly string[] } = {}): string {
  const client = input.client ?? "r5dctl";
  const options = [...(input.configPath ? ["--config", shellPath(input.configPath)] : []), "--base-url", origin];
  const command = clientCommand(client);
  return [...(client === "r5dctl" ? [command, ...options, "auth login"] : [command, "auth login", ...options]), ...(input.flags ?? [])].join(" ");
}

/** A path as a shell word, unlike `shellWord` (branch-names.ts) leaving a
 * `~` to expand and a `<placeholder>` as written. */
function shellPath(value: string) {
  return /^[A-Za-z0-9_./~:@%+=,-]+$/.test(value) || /^<[a-z-]+>$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

export function resolveClientConnection(input: ClientConnectionInput): ClientConnection {
  const { flags, config, environment } = input;
  // Each setting is validated only when it decides something, so an unrelated
  // malformed variable does not break a fully explicit invocation.
  const configOrigin = () => clientConfigDefaultOrigin(config.values, config.path);
  const inheritedBaseUrl = config.explicit ? undefined : variable(environment, "OTTI_BASE_URL");
  const inheritedOrigin = () => (inheritedBaseUrl ? parseClientOrigin(inheritedBaseUrl, "OTTI_BASE_URL") : DEFAULT_CLIENT_ORIGIN);

  let origin: string, originSource: string;
  if (flags.baseUrl) {
    origin = parseClientOrigin(flags.baseUrl, "--base-url");
    originSource = "--base-url";
  } else if (config.explicit) {
    origin = configOrigin();
    originSource = config.values.baseUrl ? `the baseUrl in ${config.path}` : `the default (${config.path} names no baseUrl)`;
  } else if (inheritedBaseUrl) {
    origin = inheritedOrigin();
    originSource = "OTTI_BASE_URL";
  } else if (config.values.baseUrl) {
    origin = configOrigin();
    originSource = `the baseUrl in ${config.path}`;
  } else {
    origin = DEFAULT_CLIENT_ORIGIN;
    originSource = "the default";
  }

  // The file's sign-in for this origin: its default server's, or the entry
  // `servers` holds for it.
  const fromConfig = (): ClientCredential | undefined => {
    const signIn = clientConfigSignIn(config.values, config.path, origin);
    if (!signIn) return undefined;
    return { value: (signIn.token ?? signIn.apiKey)!, type: signIn.token ? "token" : "apiKey", source: { kind: "config", path: config.path, explicit: config.explicit } };
  };
  const inheritedToken = config.explicit ? undefined : variable(environment, "OTTI_TOKEN");
  const inheritedApiKey = config.explicit ? undefined : variable(environment, "OTTI_API_KEY");
  let credential: ClientCredential | undefined;
  if (flags.token) credential = { value: flags.token, type: "token", source: { kind: "flag", name: "--token" } };
  else if (flags.apiKey) credential = { value: flags.apiKey, type: "apiKey", source: { kind: "flag", name: "--api-key" } };
  else if (config.explicit) credential = fromConfig();
  else if (inheritedToken || inheritedApiKey)
    credential = {
      value: (inheritedToken ?? inheritedApiKey)!,
      type: inheritedToken ? "token" : "apiKey",
      source: { kind: "environment", name: inheritedToken ? "OTTI_TOKEN" : "OTTI_API_KEY", issuedFor: inheritedOrigin() },
    };
  else credential = fromConfig();

  const base = { origin, originSource, configPath: config.path, configExplicit: config.explicit, configServers: clientConfigServers(config.values) };
  if (!credential) return base;
  const { source } = credential;
  if (source.kind !== "environment" || source.issuedFor === origin) return { ...base, credential };
  return {
    ...base,
    refusal:
      `${source.name} holds a credential for ${source.issuedFor} (${inheritedBaseUrl ? "OTTI_BASE_URL" : "the default, since OTTI_BASE_URL is unset"}), not for ${origin} (${originSource}), so it is not sent there.` +
      " An agent shell inherits OTTI_BASE_URL and OTTI_TOKEN for the environment the agent runs in.\n" +
      `Use a credential for ${origin}: pass --token, or --config <file> with a credential saved by\n` +
      `  ${clientLoginCommand(origin, { configPath: "<file>" })}`,
  };
}

/** Why a client has no credential for its server, and the sign-in that saves
 * one there: the configuration's other servers are named, since a sign-in to
 * one of them is no sign-in to this one. */
export function missingClientCredentialMessage(connection: Pick<ClientConnection, "origin" | "configPath" | "configExplicit" | "configServers">, client: ClientName): string {
  const others = connection.configServers.filter((server) => server !== connection.origin);
  const holds = others.length ? ` (it holds sign-ins for ${others.join(", ")})` : "";
  const lacking = connection.configExplicit
    ? `${connection.configPath} holds no credential for ${connection.origin}${holds}`
    : `No credential for ${connection.origin}${others.length ? ` in ${connection.configPath}${holds}` : ""}`;
  return `${lacking}. Sign in on this machine with: ${clientLoginCommand(connection.origin, { client, ...(connection.configExplicit ? { configPath: connection.configPath } : {}) })}`;
}

/** Where a credential came from, as messages name it. */
export function describeCredentialSource(source: ClientCredentialSource): string {
  if (source.kind === "flag") return source.name;
  if (source.kind === "environment") return `the ${source.name} environment variable (for ${source.issuedFor})`;
  return `${source.explicit ? "" : "the default "}config file ${source.path}`;
}

export type ClientCredentialKind = "agent" | "team" | "account";

/** What kind of credential a value is, from its documented prefix: an agent
 * conversation credential (`otti_agent_…`, or `r5da1.…` in the earlier
 * format), a team API key (`otti_team_…`, or `r5d_team_…`) or an account
 * credential (`otti_<public id>_<secret>`, or `r5d_<public id>_<secret>`: a
 * device sign-in or an API key). */
export function clientCredentialKind(value: string): ClientCredentialKind | undefined {
  if (value.startsWith("otti_agent_") || value.startsWith("r5da1.")) return "agent";
  if (value.startsWith("otti_team_") || value.startsWith("r5d_team_")) return "team";
  return /^(?:otti|r5d)_[a-f0-9]{20}_[a-f0-9]{64}$/.test(value) ? "account" : undefined;
}

/** The relay's refusal of a label that belongs to a worker with a workspace
 * of another sign-in, for a sign-in without Full access. */
export const PERSONAL_LABEL_HELD = "personal_label_held";

/** The relay's refusal of a registration while another live registration
 * holds the label or this client's identity. For a worker it names that
 * registration (`detail`) and when its lease ends (`retryAfterMs`), and the
 * worker waits for it. */
export const PERSONAL_RESOURCE_ALREADY_LIVE = "personal_resource_already_live";

/** Whether the credential is the machine's saved sign-in, which `auth login`
 * adds access to in place, so a client running with it goes on with the
 * same token. A key from a flag, a variable or `api-key create --save` is not:
 * a sign-in replaces it, and the client must start again to use it. */
export function clientCredentialIsSavedSignIn(credential: ClientCredential): boolean {
  return credential.source.kind === "config" && credential.type === "token";
}

/** What a worker or browser says when the server refuses its credential: where
 * the credential came from, why, and the commands that fix it on this machine,
 * with this invocation's `--config` and `--base-url`. The server's
 * reason (`detail`) explains a refusal for missing access: the sign-in
 * still works, and `auth login` adds the access in place. Without one, the kind
 * read from the credential's prefix explains; the server's refusal stays
 * authoritative. */
export function refusedClientCredentialMessage(input: {
  client: Exclude<ClientName, "r5dctl">;
  origin: string;
  credential: ClientCredential;
  status: number;
  code?: string;
  /** The server's reason for the refusal: what this sign-in may not do and
   * how to add it, or whose the label is. */
  detail?: string;
  label?: string;
  /** The worker starts as a remote (`--remote`). */
  remote?: boolean;
  /** The client keeps running and goes on with its credential once that
   * allows what it needs, so no start line is needed for an access the saved
   * sign-in gets in place. */
  keepsRunning?: boolean;
}): string {
  const kind = clientCredentialKind(input.credential.value);
  const worker = input.client === "r5d-worker";
  const remote = worker && input.remote === true;
  const answer = `${input.status}${input.code ? ` ${input.code}` : ""}`;
  // Whose the label is, and what to do instead, is all there is to say: no
  // sign-in on this machine gives it the label.
  if (input.code === PERSONAL_LABEL_HELD && input.detail)
    return `${input.origin} refused to register this ${remote ? "remote" : "worker"}${input.label ? ` as ${input.label}` : ""}: ${answer}.\n${input.detail}`;
  // An enrollment's sign-in connects one label as one kind: the
  // server's reason says which and what to do. Another `auth login` does not
  // change an enrollment, so none is offered.
  if (isEnrollmentRefusal(input.detail))
    return `${input.origin} refused this ${worker ? (remote ? "remote" : "worker") : "browser"}${worker && input.label ? ` (${input.label})` : ""}: ${answer}.\n${input.detail}`;
  const { source } = input.credential;
  const configPath = source.kind === "config" && source.explicit ? source.path : undefined;
  // Always the server: the configuration's default server need not be this one.
  const connection = `${configPath ? ` --config ${shellPath(configPath)}` : ""} --base-url ${input.origin}`;
  const login = `  ${clientLoginCommand(input.origin, { client: input.client, configPath, flags: remote ? ["--remote"] : [] })}`;
  const start = `  ${clientCommand(input.client)} start${connection}${remote ? " --remote" : ""}${worker && input.label ? ` --label ${input.label}` : ""}`;
  const lines = [`${input.origin} refused the credential from ${describeCredentialSource(source)}: ${answer}.`];
  if (input.detail) {
    // The sign-in still signs in; it lacks the access this client needs. The
    // machine's saved sign-in gets it in place; any other credential is
    // replaced by a sign-in, which the client starts with.
    const need = describeCredentialScopes(clientRequestedScopes(input.client, { remote }));
    if (!clientCredentialIsSavedSignIn(input.credential))
      lines.push(input.detail, `Or sign in on this machine (choose ${need} when you approve) and start with the saved credential:`, login, start);
    else if (input.keepsRunning) lines.push(input.detail, `Add it on this machine (choose ${need} when you approve):`, login);
    else lines.push(input.detail, `Add it on this machine (choose ${need} when you approve), then start again:`, login, start);
    return lines.join("\n");
  }
  if (kind === "agent")
    lines.push("It is an agent conversation credential: an agent shell receives one for the environment the agent runs in, and it connects no worker or browser.");
  else if (kind === "team") lines.push("It is a team API key, which reads a team's shared work and connects no worker or browser.");
  else if (kind === "account")
    lines.push("It may have been revoked: by auth logout on any client that signed in with it, or under Settings → CLI & API. The same sign-in serves r5dctl, r5d-worker and r5d-browser.");
  else lines.push("It is not an account credential.");
  lines.push(`Sign in to ${input.origin} again and start with the saved credential:`, login, start);
  return lines.join("\n");
}
