import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import QRCode from "qrcode";
import { CliValidationError } from "./telemetry-cli";
import {
  ClientConnectionError,
  clientConfigServers,
  clientConfigSignIn,
  clientConfigValues,
  clientCredentialKind,
  clientLoginCommand,
  defaultClientConfigPath,
  describeCredentialSource,
  earlierClientConfigPath,
  missingClientCredentialMessage,
  newClientConfigPath,
  resolveClientConnection,
  withClientSignIn,
  withoutClientSignIn,
  type ClientConfigValues,
  type ClientConnection,
  type ClientCredential,
  type ClientName,
  type ClientSignIn,
} from "./client-connection";
import {
  clientRequestedScopes,
  credentialAllows,
  describeCredentialAccess,
  describeCredentialScopes,
  enrollmentAccessOf,
  enrollmentKind,
  enrollsRemote,
  normalizeCredentialScopes,
  parseCredentialScopeArgument,
  type CredentialScope,
  type WorkerEnrollmentAccess,
} from "./credential-scopes";
import { MACHINE_SIGN_IN_HEADER, type MachineSignIn } from "./client-identity";
import { clientCommand, currentClientLaunch } from "./client-launch";
import { FRONT_DOOR_OF, installedCommandNames, withCommandNames } from "./command-names";
import { createPrivateJson, makePrivateDirectory, NotPrivateError, openPrivateFile } from "./private-access";

/** The one sign-in of every r5d client. `r5dctl auth login`,
 * `r5d-worker auth login` and `r5d-browser auth login` run `loginClient`: the
 * device authorization flow against the server the invocation names, whose
 * approval mints one account credential, saved to the r5dctl configuration
 * as that server's sign-in, beside the sign-ins of other servers. The same
 * saved credential signs in r5dctl, connects a worker and connects a browser
 * to that server, as far as its scopes allow: each client asks for what it
 * needs, the person approving chooses, and a later sign-in to that server on
 * the machine adds to the saved credential in place, so the other clients
 * there keep working.
 * `auth status` describes it and `auth logout` revokes it for all of them.
 * Signing in starts no worker or browser.
 *
 * The `auth` command an r5d page shows carries `--pair <token>`: the
 * page that showed it then shows this sign-in's code among two others, and the
 * person approves it there by picking the code the terminal shows.
 *
 * `r5d-worker auth --enroll <token>` signs a machine in with no
 * approval: a one-time enrollment token, made in a signed-in browser for one
 * worker label, is exchanged for a credential bound to that label, saved as
 * the machine's sign-in; `r5d-worker start --label <that label>` connects it. */

export type ClientLoginFlags = {
  deviceName?: string;
  open: boolean;
  qr: boolean;
  /** `--access`: everything the sign-in asks for, instead of what the client needs. */
  access?: CredentialScope[];
  /** r5d-worker's `--remote`: Remote, for `start --remote`, instead of Full access. */
  remote?: boolean;
  /** r5d-worker's `--secrets`, with `--remote`: Remote with secrets, whose
   * remote's commands get the account's secrets but no agent credential. */
  secrets?: boolean;
  /** r5dctl's `--read-only`: the product API's reads only. */
  readOnly?: boolean;
  /** `--pair`: the one-time token of the r5d page that showed the command. */
  pair?: string;
  /** r5d-worker's `--enroll`: a one-time enrollment token. */
  enroll?: string;
};

/** `approved`: the person approved the sign-in, saved as a new credential or
 * added to the machine's own in place (`upgraded`). `current`: the machine's
 * saved credential already allowed what was asked, so nothing was approved.
 * `enrolled`: an enrollment token was exchanged for the machine's
 * sign-in, bound to `workerLabel`. */
export type ClientLoginResult = {
  status: "approved" | "current" | "enrolled";
  credentialId: string | null;
  /** What the saved credential allows now. */
  scopes: CredentialScope[];
  /** What the sign-in asked for; the person approving may have granted less. */
  requestedScopes: CredentialScope[];
  upgraded: boolean;
  savedConfigPath: string;
  baseUrl: string;
  /** The one worker label the machine's sign-in connects, when it is an enrollment's. */
  workerLabel?: string | null;
};

/** Result of `startClientLogin`: either `"current"` when the machine's saved sign-in already
 * satisfies the requested scopes, or `"pending"` with only non-secret approval fields (the secret
 * `deviceCode` stays in the local `0600` pending-auth file and is never returned or printed). */
export type ClientLoginStartResult =
  | ClientLoginResult
  | {
      status: "pending";
      requestId: string;
      userCode: string;
      verificationUri: string;
      verificationUriComplete: string;
      expiresAt: string;
      expiresIn: number;
      baseUrl: string;
      requestedScopes: CredentialScope[];
      upgrade: boolean;
    };

/** Pending two-step device authorization record stored locally beside the config file (`0600`). */
export type PendingClientLogin = {
  origin: string;
  requestId: string;
  deviceCode: string;
  deviceName: string;
  requestedScopes: CredentialScope[];
  expiresAt: string;
  intervalMs: number;
  upgrade: boolean;
  client: ClientName;
  beforeScopes?: CredentialScope[];
  flagWords?: string[];
};

export type ClientLoginFinishInput = {
  client: ClientName;
  origin: string;
  originExplicit?: boolean;
  configPath: string;
  configExplicit?: boolean;
  requestId?: string;
  json?: boolean;
  headers?: Record<string, string>;
  stdout?: { write(text: string): unknown };
  fetch?: typeof fetch;
};

/** Who a saved credential signs in as and what it may do, from GET
 * /api/otti/auth/status. */
export type ClientAuthStatus = {
  authenticated: boolean;
  /** `agent`: an agent shell's conversation credential (`OTTI_TOKEN`), which
   * does what the user does. */
  source: "session" | "device" | "api_key" | "agent";
  credentialId: string | null;
  credentialType: "device" | "api_key" | null;
  /** What the credential may do; a browser session and an agent's credential have Full access. */
  scopes: CredentialScope[];
  /** The one worker label an enrollment's credential connects; absent from a server that predates them. */
  workerLabel?: string | null;
  user: { id: string; email: string; name: string | null };
};

export type ClientLogoutResult = { success: boolean; revokedCredential: boolean };

/** The server answered the sign-in, status or logout with a refusal, or the
 * sign-in ended without a credential; the message is written for the person
 * at the terminal. */
export class ClientLoginError extends Error {
  override name = "ClientLoginError";
  constructor(
    message: string,
    readonly code: "refused" | "denied" | "expired" | "consumed" | "timeout" | "unavailable",
  ) {
    super(message);
  }
}

const LOGIN_VALUE_FLAGS = new Set(["--device-name", "--access", "--pair", "--enroll"]);
/** How the CLIs' help describes the flags of the sign-in commands r5d's pages
 * show, so that someone who copied one finds every flag in `--help`:
 * `--pair` in every client's `auth login`, `--enroll` in r5d-worker's. */
export const PAIR_FLAG_HELP =
  "--pair <token> comes with the sign-in command a page in the app shows: the sign-in is approved on that page, where you pick the code this command prints, and it opens no browser.";
export const ENROLL_FLAG_HELP =
  "--enroll <token> signs this machine in with a one-time enrollment token from Settings → Workers or the onboarding's Worker step: for the one worker label it was made for, with no approval, and it prints the start command for that label.";
/** A page's pairing token as `--pair` takes it, `otti_pair_…` (`r5dp_…` from a server from before the tokens took
 * Octomerge's names); the server decides what it pairs. */
const PAIRING_TOKEN = /^(?:otti_pair_|r5dp_)[A-Za-z0-9_-]{16,128}$/;
/** An enrollment token as `--enroll` takes it, `otti_enroll_…` (`r5de_…` from a server from before); the server
 * decides what it enrolls. */
const ENROLLMENT_TOKEN = /^(?:otti_enroll_|r5de_)[A-Za-z0-9_-]{16,160}$/;
/** Another client's `auth login` flag, and what asks for the same here. */
const OTHER_CLIENT_FLAGS: Record<string, { client: ClientName; instead: string }> = {
  "--remote": { client: "r5d-worker", instead: "--access remote" },
  "--secrets": { client: "r5d-worker", instead: "--access remote:secrets" },
  "--read-only": { client: "r5dctl", instead: "--access otti:read" },
};

/** The `auth login` options. Every client takes `--no-open` (do not open the
 * approval page in a browser), `--no-qr` (no QR code), `--device-name <name>`
 * (how Settings → CLI & API lists the credential; the host name by default),
 * `--access <list>` (what to ask for instead of what the client needs:
 * browser, remote, remote:secrets, otti, otti:read or full,
 * comma-separated or repeated) and `--pair <token>` (the one-time token
 * in the sign-in command an r5d page shows, Settings → Workers or Browser or
 * the onboarding; the page then shows this sign-in's code among two others and
 * approves it once the person picks the code the terminal shows; the token
 * works once, for 15 minutes, asks for what the page's command asks for, so
 * not with `--access`, and opens no browser). r5d-worker also takes
 * `--remote` (Remote instead of Full access), with `--secrets` (Remote with
 * secrets: the remote's commands get the account's secrets, never its agent
 * credential), and `--enroll <token>` (a one-time enrollment token from
 * Settings → Workers or the onboarding's Host step, made for one worker label
 * with Full, Remote or Remote with secrets access; it signs the machine in with
 * no approval and no browser, for that label only: `start --label` with that
 * label then connects it as a worker with a workspace, or with `--remote` as a
 * remote. The token works once, within an hour of its creation, unless
 * revoked; it decides the access, so not with `--access`, `--remote`,
 * `--secrets` or `--pair`. On a machine enrolled for that label already it
 * changes nothing and leaves the token unused). r5dctl takes `--read-only`
 * (its reads only). Anything else is a usage error. */
export function parseClientLoginArgs(args: readonly string[], client: ClientName): ClientLoginFlags {
  const flags: ClientLoginFlags = { open: true, qr: true };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--no-open") { flags.open = false; continue; }
    if (arg === "--no-qr") { flags.qr = false; continue; }
    if (arg === "--remote" && client === "r5d-worker") { flags.remote = true; continue; }
    if (arg === "--secrets" && client === "r5d-worker") { flags.secrets = true; continue; }
    if (arg === "--read-only" && client === "r5dctl") { flags.readOnly = true; continue; }
    const match = /^(--[^=]+)(?:=(.*))?$/.exec(arg);
    if (!match || !LOGIN_VALUE_FLAGS.has(match[1]!)) {
      const other = OTHER_CLIENT_FLAGS[arg];
      throw new CliValidationError(`Unknown auth login flag: ${arg}${other ? ` (${other.client} auth login takes it; here, use ${other.instead})` : ""}`);
    }
    const value = match[2] ?? args[++index];
    if (!value || (match[2] === undefined && value.startsWith("--"))) throw new CliValidationError(`Missing value for ${match[1]}`);
    if (match[1] === "--device-name") {
      if (flags.deviceName !== undefined) throw new CliValidationError("Use --device-name only once");
      flags.deviceName = value;
      continue;
    }
    if (match[1] === "--pair") {
      if (flags.pair !== undefined) throw new CliValidationError("Use --pair only once");
      if (!PAIRING_TOKEN.test(value))
        throw new CliValidationError("--pair takes the token in the sign-in command a page in the app shows (otti_pair_…): copy that command from the page again");
      flags.pair = value;
      continue;
    }
    if (match[1] === "--enroll") {
      if (client !== "r5d-worker")
        throw new CliValidationError(`${client} auth takes no --enroll: an enrollment token connects a worker. Run r5d-worker auth --enroll <token> on the machine, then r5d-worker start with its label.`);
      if (flags.enroll !== undefined) throw new CliValidationError("Use --enroll only once");
      if (!ENROLLMENT_TOKEN.test(value))
        throw new CliValidationError("--enroll takes an enrollment token (otti_enroll_…) from Settings → Workers or the onboarding's Worker step: copy the enroll command from there again");
      flags.enroll = value;
      continue;
    }
    let scopes: CredentialScope[];
    try {
      scopes = parseCredentialScopeArgument(value);
    } catch (error) {
      throw new CliValidationError(error instanceof Error ? error.message : String(error));
    }
    flags.access = normalizeCredentialScopes([...(flags.access ?? []), ...scopes]);
  }
  if (flags.enroll && (flags.access || flags.remote || flags.secrets || flags.pair))
    throw new CliValidationError(
      `--enroll takes its access from the token, Full, Remote or Remote with secrets as it was made: run it without ${flags.pair ? "--pair" : flags.access ? "--access" : flags.secrets ? "--secrets" : "--remote"}`,
    );
  if (flags.secrets && !flags.remote && !flags.access)
    throw new CliValidationError("--secrets goes with --remote: run auth --remote --secrets to ask for Remote with secrets");
  if (flags.access && (flags.remote || flags.secrets || flags.readOnly))
    throw new CliValidationError(
      `--access names everything the sign-in asks for: use it instead of ${flags.secrets ? "--remote --secrets, with remote:secrets in its list" : flags.remote ? "--remote, with remote in its list" : "--read-only, with otti:read in its list"}`,
    );
  if (flags.access && flags.pair)
    throw new CliValidationError("--pair asks for what the page's command asks for: run that command as the page shows it, without --access");
  return flags;
}

/** What a sign-in asks for: `--access`, else what the client needs
 * (`clientRequestedScopes`). The person approving may change it. */
export function requestedLoginScopes(client: ClientName, flags: Pick<ClientLoginFlags, "access" | "remote" | "secrets" | "readOnly">): CredentialScope[] {
  return flags.access ?? clientRequestedScopes(client, { remote: flags.remote, secrets: flags.secrets, readOnly: flags.readOnly });
}

/** The `auth login` flags that ask for the same again, for messages. */
function loginFlagWords(flags: Pick<ClientLoginFlags, "access" | "remote" | "secrets" | "readOnly">): string[] {
  if (flags.access) return ["--access", flags.access.map((scope) => (scope === "r5dctl:write" ? "otti" : scope === "r5dctl:read" ? "otti:read" : scope)).join(",")];
  if (flags.remote) return flags.secrets ? ["--remote", "--secrets"] : ["--remote"];
  if (flags.readOnly) return ["--read-only"];
  return [];
}

/** The default `--device-name`: this machine, as Settings → CLI & API lists it. */
export function defaultClientDeviceName(): string {
  return os.hostname();
}

/** The r5dctl configuration can't be read: it is not JSON, holds no JSON
 * object, or the file can't be read. `detail` says why; every client stops
 * there, naming the file, since its sign-ins can't be told apart. */
export class ClientConfigReadError extends ClientConnectionError {
  override name = "ClientConfigReadError";
  constructor(
    readonly configPath: string,
    readonly detail: string,
  ) {
    super(`Can't read the r5dctl configuration ${configPath}: ${detail}. Fix or remove it.`);
  }
}

/** The r5dctl configuration file's fields, or none when it does not exist. */
export function readClientConfigFile(configPath: string): ClientConfigValues {
  if (!fs.existsSync(configPath)) return {};
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    throw new ClientConfigReadError(configPath, fileFailure(error));
  }
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ClientConfigReadError(configPath, `it is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ClientConfigReadError(configPath, "it doesn't hold a JSON object");
  return clientConfigValues(parsed);
}

/** Why saving can't take the sign-ins of a configuration file that can't be
 * read: saving keeps them, so it never replaces a file it can't read. */
function unreadableConfig(error: unknown): string {
  return error instanceof ClientConfigReadError ? `${error.detail}: fix or remove it` : `it can't be read (${fileFailure(error)})`;
}

/** The r5dctl configuration can't be saved. `detail` says why,
 * for the person at the terminal; the message also says what that means for
 * the command that tried. */
export class ClientConfigWriteError extends ClientConnectionError {
  override name = "ClientConfigWriteError";
  constructor(
    readonly configPath: string,
    readonly detail: string,
    message = `Can't save ${configPath}: ${detail}.`,
  ) {
    super(message);
  }
}

/** What a failed file operation's error means, in words: not Node's message,
 * which names the temporary file. */
function fileFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const known: Record<string, string> = {
    EACCES: "permission denied",
    EPERM: "operation not permitted",
    EROFS: "read-only file system",
    ENOSPC: "no space left on the device",
    EDQUOT: "disk quota exceeded",
    ENAMETOOLONG: "the name is too long",
    // Renaming over a file mounted on its own, as a container's bind mount of one file.
    EBUSY: "the file is busy, as one mounted on its own is",
  };
  return (code ? known[code] : undefined) ?? (error instanceof Error ? error.message : String(error));
}

/** Why no file could be made in `directory`, or written there. */
const unsaved = (step: "create" | "write", directory: string, error: unknown): string =>
  error instanceof NotPrivateError ? `${error.message}: choose a folder on another drive` : `can't ${step} files in ${directory} (${fileFailure(error)})`;

/** Create the configuration file's directory, and those above it, where they
 * are missing: each directory this creates is private (0700). A directory
 * that exists keeps its permissions: /tmp, the home directory or the
 * current one are not r5d's to change, and the file itself is private. */
function createConfigDirectory(configPath: string, directory: string): void {
  // One at a time from the deepest part that exists, so that each new
  // directory is exactly 0700 before the next is made in it, whatever the
  // umask leaves of mkdir's mode.
  const missing: string[] = [];
  let existing = directory;
  for (; !fs.existsSync(existing) && path.dirname(existing) !== existing; existing = path.dirname(existing)) missing.unshift(existing);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(existing);
  } catch {
    // Out of sight: creating the directory says why.
  }
  if (stat && !stat.isDirectory()) throw new ClientConfigWriteError(configPath, `${existing} is not a directory`);
  try {
    for (const created of missing) {
      try {
        makePrivateDirectory(created);
      } catch (error) {
        // Made by someone else meanwhile: theirs, like any directory that exists.
        if ((error as NodeJS.ErrnoException).code === "EEXIST" && fs.statSync(created).isDirectory()) continue;
        throw error;
      }
      fs.chmodSync(created, 0o700);
    }
  } catch (error) {
    throw new ClientConfigWriteError(configPath, `can't create the directory ${directory} (${fileFailure(error)} in ${existing})`);
  }
}

/** A file beside `target` that nothing else names: saving writes it, then renames it over `target`. */
const temporaryFile = (target: string) => path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);

/** Why saving can't replace the file at `target`, or null when it can or
 * nothing is there. Saving renames over it, which a file mounted on its own
 * refuses, and which a sticky directory such as /tmp lets only the file's
 * owner (or the directory's) do. */
function unreplaceable(target: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return "it is a directory";
  let parent: fs.Stats;
  try {
    parent = fs.statSync(path.dirname(target));
  } catch {
    // Saving says what is wrong with the directory.
    return null;
  }
  // On another file system than its directory: a file mounted on its own, as
  // a container's bind mount of one file, which no rename replaces.
  if (stat.dev !== parent.dev) return "it is mounted on its own, which saving can't replace: mount the directory that holds it instead";
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0 || stat.uid === uid) return null;
  return parent.mode & 0o1000 && parent.uid !== uid ? `it belongs to another user (uid ${stat.uid})` : null;
}

/** Why files can't be created in `directory`, or null when they can (as far as its permissions say). */
function unwritableDirectory(directory: string): string | null {
  try {
    fs.accessSync(directory, fs.constants.W_OK);
    return null;
  } catch (error) {
    return `can't write files in ${directory} (${fileFailure(error)})`;
  }
}

/** Save the r5dctl configuration: only `baseUrl`, `token`, `apiKey` and the
 * `servers` that hold a credential, in a file only its owner can read
 * (`openPrivateFile`), replaced atomically. The directories it creates for the
 * file are private; existing ones keep their permissions. A failure throws
 * ClientConfigWriteError, which says why. */
export function writeClientConfig(configPath: string, config: ClientConfigValues): void {
  const target = path.resolve(configPath), directory = path.dirname(target);
  createConfigDirectory(configPath, directory);
  const serialized: ClientConfigValues = {};
  if (config.baseUrl) serialized.baseUrl = config.baseUrl;
  if (config.token) serialized.token = config.token;
  if (config.apiKey) serialized.apiKey = config.apiKey;
  const servers = Object.entries(config.servers ?? {}).filter(([, signIn]) => signIn.token || signIn.apiKey);
  if (servers.length)
    serialized.servers = Object.fromEntries(
      servers.map(([origin, signIn]) => [origin, { ...(signIn.token ? { token: signIn.token } : {}), ...(signIn.apiKey ? { apiKey: signIn.apiKey } : {}) }]),
    );
  const temporary = temporaryFile(target);
  let descriptor: number | undefined;
  let step: "create" | "write" | "replace" = "create";
  try {
    descriptor = openPrivateFile(temporary);
    step = "write";
    // The umask may take more than the group's and others' access: exactly 0600.
    fs.fchmodSync(descriptor, 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(serialized, null, 2)}\n`, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    step = "replace";
    fs.renameSync(temporary, target);
  } catch (error) {
    if (descriptor !== undefined)
      try {
        fs.closeSync(descriptor);
      } catch {
        // Failing already.
      }
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Never created.
    }
    throw new ClientConfigWriteError(configPath, step === "replace" ? (unreplaceable(target) ?? `can't replace it (${fileFailure(error)})`) : unsaved(step, directory, error));
  }
}

/** Check that `writeClientConfig` can save `configPath`, before a sign-in, an
 * enrollment or an API key is issued to be saved there: the directory
 * is created as saving creates it, a file is written there and removed again,
 * and a file at the path must be one this user can replace, and read: saving
 * keeps the sign-ins it holds for other servers. An unusable file fails here,
 * while nothing exists that it would leave unsaved; `consequence` says what
 * that means for the command. */
export function assertClientConfigWritable(configPath: string, consequence: string): void {
  const target = path.resolve(configPath), directory = path.dirname(target);
  const refuse = (detail: string): never => {
    throw new ClientConfigWriteError(configPath, detail, `Can't save ${configPath}: ${detail}. ${consequence}`);
  };
  try {
    createConfigDirectory(configPath, directory);
  } catch (error) {
    if (error instanceof ClientConfigWriteError) refuse(error.detail);
    throw error;
  }
  const occupied = unreplaceable(target);
  if (occupied) refuse(occupied);
  try {
    readClientConfigFile(configPath);
  } catch (error) {
    refuse(unreadableConfig(error));
  }
  const probe = temporaryFile(target);
  let descriptor: number | undefined;
  let step: "create" | "write" = "create";
  try {
    descriptor = openPrivateFile(probe);
    step = "write";
    // About what a saved configuration takes, so that a full disk shows now.
    fs.writeFileSync(descriptor, " ".repeat(512));
    fs.fsyncSync(descriptor);
  } catch (error) {
    refuse(unsaved(step, directory, error));
  } finally {
    if (descriptor !== undefined)
      try {
        fs.closeSync(descriptor);
      } catch {
        // Removed below all the same.
      }
    try {
      fs.unlinkSync(probe);
    } catch {
      // Never created.
    }
  }
}

/** Logout revoked `credential`, the sign-in the configuration file held for
 * `origin`: only that server's sign-in is cleared, and only while it still is
 * that credential (`withoutClientSignIn`). A flag or an inherited variable
 * leaves the saved sign-ins alone: callers clear only a credential that came
 * from the file. */
export function clearClientConfigCredential(configPath: string, origin: string, credential: string): void {
  const config = readClientConfigFile(configPath);
  const cleared = withoutClientSignIn(config, configPath, origin, credential);
  if (!cleared) return;
  try {
    writeClientConfig(configPath, cleared);
  } catch (error) {
    if (!(error instanceof ClientConfigWriteError)) throw error;
    throw new ClientConfigWriteError(
      configPath,
      error.detail,
      `The credential was revoked, but ${configPath} can't be cleared: ${error.detail}. The file still holds that credential, which no longer signs in.`,
    );
  }
}

type BrowserLauncher = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** Open a URL in the person's default browser, detached from this process. */
export async function openInBrowser(url: string, launcher: BrowserLauncher = spawn): Promise<void> {
  let command: string, args: string[];
  if (process.platform === "darwin") {
    command = "open"; args = [url];
  } else if (process.platform === "win32") {
    command = "cmd"; args = ["/c", "start", "", url];
  } else {
    command = "xdg-open"; args = [url];
  }
  await new Promise<void>((resolve, reject) => {
    const child = launcher(command, args, { stdio: "ignore", detached: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

export function renderDeviceAuthorizationPrompt(input: { verificationUri: string; verificationUriComplete: string; userCode: string }): string {
  const codeBorder = "─".repeat(input.userCode.length + 4);
  return `Authorize this device by opening:\n${input.verificationUriComplete}\n\nOr open ${input.verificationUri} and enter this code:\n┌${codeBorder}┐\n│  ${input.userCode}  │\n└${codeBorder}┘\n`;
}

/** A paired sign-in's prompt: the page that showed the command shows
 * this code among two others; the classic page takes it too, from the same
 * account only. */
export function renderPairedDeviceAuthorizationPrompt(input: { verificationUri: string; userCode: string }): string {
  const codeBorder = "─".repeat(input.userCode.length + 4);
  return `Approve this sign-in on the page that showed this command: pick this code there.\n┌${codeBorder}┐\n│  ${input.userCode}  │\n└${codeBorder}┘\nIf that page is closed, open ${input.verificationUri} and enter the code.\n`;
}

export function getTransientDevicePollDelay(intervalMs: number, transientBackoffMs: number): number {
  return Math.min(30_000, Math.max(intervalMs, transientBackoffMs));
}

export function advanceTransientDevicePollBackoff(intervalMs: number, transientBackoffMs: number): { delayMs: number; nextBackoffMs: number } {
  return { delayMs: getTransientDevicePollDelay(intervalMs, transientBackoffMs), nextBackoffMs: Math.min(30_000, transientBackoffMs * 2) };
}

/** How long the server lets a code be approved, counted here from when it issued it. It also names the end, but by its own
 * clock, and this computer's may be minutes or hours away from that. It answers itself that a code has expired. */
export const DEVICE_CODE_LASTS_MS = 10 * 60_000;

type DeviceStart = { requestId: string; deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete: string; expiresAt: string; intervalMs: number };
type DevicePoll =
  | { status: "pending"; expiresAt: string; intervalMs: number }
  /** A new credential carries its token; an upgrade in place carries none:
   * the machine keeps the credential it already holds. */
  | { status: "approved"; credentialId: string; scopes?: CredentialScope[]; token?: string; upgraded?: true }
  | { status: "denied" | "expired" | "consumed" };

type JsonResponse = { status: number; payload: unknown };

async function requestJson(fetchImpl: typeof fetch, url: string, init: { method: "GET" | "POST"; body?: unknown; headers?: Record<string, string> }): Promise<JsonResponse> {
  const response = await fetchImpl(url, {
    method: init.method,
    headers: { ...(init.headers ?? {}), ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = null; }
  }
  return { status: response.status, payload };
}

const errorText = (payload: unknown, status: number) =>
  payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string" ? (payload as { error: string }).error : `request failed (${status})`;
/** A refusal's machine-readable reason and fields, such as `pairing_used`. */
const payloadString = (payload: unknown, key: string): string | undefined =>
  payload && typeof payload === "object" && typeof (payload as Record<string, unknown>)[key] === "string" ? (payload as Record<string, string>)[key] : undefined;
/** A failure the server words itself: its database was briefly
 * unavailable (`server_busy`), or it failed and names the request in its log
 * (`internal_error`). Those words say what to do, so a message prints them
 * as they are, without advice of its own. */
const explainedServerFailure = (response: JsonResponse) =>
  response.status >= 500 && ["server_busy", "internal_error"].includes(payloadString(response.payload, "code") ?? "");
/** A server failure's reason, with advice when the server gave none. */
const serverFailureText = (response: JsonResponse) =>
  `${errorText(response.payload, response.status)}${explainedServerFailure(response) ? "" : ". Try again in a minute."}`;

/** What a status answer says the credential allows, normalized. */
const statusScopes = (status: Pick<ClientAuthStatus, "scopes">): CredentialScope[] => normalizeCredentialScopes(Array.isArray(status.scopes) ? status.scopes : []);
const sameScopes = (left: readonly CredentialScope[], right: readonly CredentialScope[]) => normalizeCredentialScopes(left).join(",") === normalizeCredentialScopes(right).join(",");

/** The machine's sign-in that `auth login` checks and adds to: the
 * token the configuration file saved for `origin` (its default server's, or
 * its `servers` entry for `origin`). Never a --token or --api-key flag, an
 * inherited OTTI_TOKEN, a saved API key or an agent credential: none of those
 * is this machine's sign-in. */
/** This machine's saved sign-in for `input.origin` (`savedClientSignIn`), swapped for the current format first when it
 * has the earlier one and the server issues the current (`swapEarlierFormatCredential`), which the person reads. */
async function currentSavedSignIn(input: Pick<ClientLoginInput, "origin" | "configPath" | "configExplicit" | "headers">, fetchImpl: typeof fetch): Promise<string | undefined> {
  const saved = savedClientSignIn(input.configPath, input.origin);
  if (!saved || !isEarlierFormatAccountCredential(saved)) return saved;
  const swap = await swapEarlierFormatCredential(
    { origin: input.origin, credential: { value: saved, type: "token", source: { kind: "config", path: input.configPath, explicit: !!input.configExplicit } } },
    { headers: input.headers, fetch: fetchImpl },
  );
  const notice = credentialSwapNotice(swap);
  if (notice) process.stderr.write(`${notice[0]!.toUpperCase()}${notice.slice(1)}.\n`);
  return swap.connection.credential?.value ?? saved;
}

function savedClientSignIn(configPath: string, origin: string): string | undefined {
  let token: string | undefined;
  try {
    token = clientConfigSignIn(readClientConfigFile(configPath), configPath, origin)?.token;
  } catch {
    return undefined;
  }
  return token && clientCredentialKind(token) === "account" ? token : undefined;
}

/** Where `saveClientSignIn` put a sign-in: as the default server's
 * (`isDefault`), or beside `defaultOrigin`'s; `others` are the servers the
 * file holds sign-ins for besides this one. */
export type SavedClientSignIn = { isDefault: boolean; defaultOrigin: string; others: string[] };

/** Save `credential` as `origin`'s sign-in in the configuration at
 * `configPath`, beside the sign-ins of other servers (`withClientSignIn`).
 * The file is read again here, so that a sign-in that waited minutes for its
 * approval keeps what changed in it meanwhile. */
export function saveClientSignIn(configPath: string, origin: string, credential: ClientSignIn): SavedClientSignIn {
  let current: ClientConfigValues;
  try {
    current = readClientConfigFile(configPath);
  } catch (error) {
    throw new ClientConfigWriteError(configPath, unreadableConfig(error));
  }
  const saved = withClientSignIn(current, configPath, origin, credential);
  writeClientConfig(configPath, saved.config);
  return { isDefault: saved.isDefault, defaultOrigin: saved.defaultOrigin, others: clientConfigServers(saved.config).filter((server) => server !== origin) };
}

/** What `auth login` and `auth --enroll` do when they find `origin` signed in
 * already and the configuration's default server has no sign-in: what a new
 * sign-in there does (`withClientSignIn`), `origin` becomes the default
 * server, its sign-in moved to the top level. True when it moved. */
function takeVacantDefault(configPath: string, origin: string): boolean {
  const config = readClientConfigFile(configPath);
  const signIn = config.servers?.[origin];
  if (!signIn || config.token || config.apiKey) return false;
  writeClientConfig(configPath, withClientSignIn(config, configPath, origin, signIn).config);
  return true;
}

/** The sentence that says the default server moved to `origin` (`takeVacantDefault`). */
const becameDefault = (origin: string) => `${origin} is now this machine's default server, for commands without --base-url, since the earlier default server has no sign-in.\n`;

/** Who shares a sign-in `saveClientSignIn` saved, and with which option. */
function sharedSignIn(origin: string, saved: SavedClientSignIn): string {
  if (!saved.isDefault)
    return `r5dctl, r5d-worker and r5d-browser on this machine use it with --base-url ${origin}. The sign-in for ${saved.defaultOrigin} stays this machine's default, for commands without --base-url.`;
  return `r5dctl, r5d-worker and r5d-browser on this machine share it.${saved.others.length ? ` It is the default server's, beside the sign-ins for ${saved.others.join(", ")}.` : ""}`;
}

/** Who the saved sign-in is and what it allows: GET /api/otti/auth/status
 * answers any account credential, whatever it allows. Null when it no longer
 * signs in (revoked); an answer that says nothing about it stops the sign-in,
 * so that a working credential is never replaced unseen. */
async function savedSignInStatus(input: Pick<ClientLoginInput, "origin" | "headers">, fetchImpl: typeof fetch, token: string): Promise<ClientAuthStatus | null> {
  let response: JsonResponse;
  try {
    response = await requestJson(fetchImpl, `${input.origin}/api/otti/auth/status`, { method: "GET", headers: { ...(input.headers ?? {}), authorization: `Bearer ${token}` } });
  } catch (error) {
    throw new ClientLoginError(`Cannot reach ${input.origin} to check this machine's sign-in: ${error instanceof Error ? error.message : String(error)}`, "unavailable");
  }
  if (response.status === 401) return null;
  if (response.status !== 200 || !response.payload || typeof response.payload !== "object")
    throw new ClientLoginError(`${input.origin} did not check this machine's sign-in: ${response.status} ${serverFailureText(response)}`, "unavailable");
  return response.payload as ClientAuthStatus;
}

/** Revoke a credential the server just issued that this command could not
 * save: no client holds it, so it would stay valid and unused. Logout
 * with the credential itself revokes it, whatever it is: a device sign-in, an
 * enrollment's or an API key. True once the server says it is revoked; false
 * when it refuses, or stays out of reach for three tries. */
export async function revokeUnsavedCredential(input: { origin: string; credential: string; headers?: Record<string, string>; fetch?: typeof fetch }): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await requestJson(input.fetch ?? fetch, `${input.origin}/api/otti/auth/logout`, {
        method: "POST",
        body: {},
        headers: { ...(input.headers ?? {}), authorization: `Bearer ${input.credential}` },
      });
      if (response.status === 200) return (response.payload as Partial<ClientLogoutResult> | null)?.revokedCredential === true;
      if (response.status < 500 && response.status !== 408 && response.status !== 429) return false;
    } catch {
      // Out of reach for now.
    }
    if (attempt === 3) return false;
    await sleep(attempt * 1_000);
  }
}

/** Save a credential the server just issued, as `origin`'s sign-in beside
 * those of other servers (`saveClientSignIn`). One that can't be saved is
 * revoked at once, so that no credential is left that no client holds;
 * `unsaved` words the failure from why (`detail`) and whether the revocation
 * worked. */
export async function saveIssuedCredential(input: {
  configPath: string;
  origin: string;
  credential: { token: string } | { apiKey: string };
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  unsaved: (detail: string, revoked: boolean) => string;
}): Promise<SavedClientSignIn> {
  try {
    return saveClientSignIn(input.configPath, input.origin, input.credential);
  } catch (error) {
    const detail = error instanceof ClientConfigWriteError ? error.detail : fileFailure(error);
    const credential = "token" in input.credential ? input.credential.token : input.credential.apiKey;
    const revoked = await revokeUnsavedCredential({ origin: input.origin, credential, headers: input.headers, fetch: input.fetch });
    throw new ClientConfigWriteError(input.configPath, detail, input.unsaved(detail, revoked));
  }
}

export type ClientLoginInput = {
  /** The client signing in; its own commands are named in messages. */
  client: ClientName;
  /** The server the credential is issued for, and the configuration it is saved to. */
  origin: string;
  configPath: string;
  /** Whether `--config` named `configPath`, so messages name it too. */
  configExplicit?: boolean;
  flags: ClientLoginFlags;
  /** Machine-readable progress and result on stdout instead of the prompt. */
  json?: boolean;
  /** Request headers every client adds, such as its release identity. */
  headers?: Record<string, string>;
  stdout?: { write(text: string): unknown };
  fetch?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
};

/** Sign the device in: ask for what the client needs (or `--access`), show
 * the approval link and code (and QR), poll until the person approves it in
 * the browser, then save the credential to `configPath` with the origin it was
 * issued for, the only origin it is ever sent to. Before it asks, it
 * checks that `configPath` can be saved, so that a file that can't be fails
 * before anything is approved; a new credential it still fails to save is
 * revoked again.
 *
 * The machine keeps one credential: when the configuration already
 * holds one for `origin` that allows what is asked, nothing is approved; when
 * it signs in but allows less, it is sent as the start's bearer, and approving
 * adds the access to it in place: the saved token stays, so the machine's other
 * clients keep working. Nothing else is ever sent.
 *
 * Paired (`--pair`), the sign-in always starts, so the page that showed
 * the command sees it, and the machine's saved sign-in, whatever its type, is
 * the start's bearer: the server refuses one of another account (switching a
 * machine's account takes `auth logout`), and approving a device sign-in of
 * the page's account adds to it in place, or adds nothing. The page shows the
 * code; no browser opens and no QR code is drawn.
 *
 * With `--enroll` it exchanges an enrollment token instead
 * (`enrollClient`). A machine whose saved sign-in is an enrollment is never
 * added to: `auth login` there asks only for what the enrollment gives, or is
 * refused with what to do instead. */
export async function loginClient(input: ClientLoginInput): Promise<ClientLoginResult> {
  if (input.flags.enroll) return enrollClient(input, input.flags.enroll);
  const fetchImpl = input.fetch ?? fetch;
  const stdout = input.stdout ?? process.stdout;
  const deviceName = input.flags.deviceName ?? defaultClientDeviceName();
  const requested = requestedLoginScopes(input.client, input.flags);
  const asked = describeCredentialScopes(requested);
  const paired = input.flags.pair;
  const configPath = input.configExplicit ? input.configPath : undefined;
  const command = clientLoginCommand(input.origin, { client: input.client, configPath, flags: loginFlagWords(input.flags) });
  // A paired command works once: a new one comes from the page.
  const again = paired ? "Copy the sign-in command from the page again: each one works once." : `Run \`${command}\` again.`;
  // What it prints names the commands this client's install has: the front
  // doors' (`otti`, `otti-worker`, `otti-browser`) when one started it.
  const write = (data: unknown, human: string) => stdout.write(input.json ? `${JSON.stringify(data, null, 2)}\n` : withCommandNames(human, installedCommandNames(currentClientLaunch(input.client))));
  const base = { requestedScopes: requested, savedConfigPath: input.configPath, baseUrl: input.origin };
  const allowsRequested = (scopes: readonly CredentialScope[]) => requested.every((scope) => credentialAllows(scopes, scope));
  // What the default asks for serves: this client's start (r5dctl starts nothing).
  const serves = input.flags.access || input.client === "r5dctl" ? "" : ` (what ${input.client} start${input.flags.remote ? " --remote" : ""} needs${input.flags.secrets ? ", with your secrets" : ""})`;

  // This machine's sign-in may already allow what this client asks for, or get it added in place.
  const saved = await currentSavedSignIn(input, fetchImpl);
  const before = saved ? await savedSignInStatus(input, fetchImpl, saved) : null;
  const beforeScopes = before ? statusScopes(before) : [];
  // An enrollment's sign-in connects one worker, and no approval adds
  // to it: replacing it is an explicit `auth logout`, as switching accounts is.
  if (before?.workerLabel) {
    const kind = enrollmentKind(beforeScopes);
    // What the enrollment gives: Full access, Remote with secrets or Remote;
    // one with secrets serves a plain --remote too.
    const gives = enrollmentAccessOf(beforeScopes);
    const access = describeCredentialAccess({ scopes: beforeScopes, workerLabel: before.workerLabel });
    if (!paired && gives && requested.length === 1 && (requested[0] === gives || (gives === "remote:secrets" && requested[0] === "remote"))) {
      const result: ClientLoginResult = { status: "current", credentialId: before.credentialId, scopes: beforeScopes, upgraded: false, workerLabel: before.workerLabel, ...base };
      const moved = takeVacantDefault(input.configPath, input.origin);
      write(
        result,
        `This machine's sign-in to ${input.origin} is an enrollment: ${access}. Nothing to approve: start it with\n  ${enrolledStartCommand(input, before.workerLabel, kind === "remote")}\n${moved ? becameDefault(input.origin) : ""}`,
      );
      return result;
    }
    throw new ClientLoginError(enrolledMachineLoginRefusal(input, { workerLabel: before.workerLabel, access, asked }), "refused");
  }
  const allowedAlready = !!before && allowsRequested(beforeScopes);
  if (before && allowedAlready && !paired) {
    const result: ClientLoginResult = { status: "current", credentialId: before.credentialId, scopes: beforeScopes, upgraded: false, ...base };
    const allows = describeCredentialScopes(beforeScopes);
    const moved = takeVacantDefault(input.configPath, input.origin);
    write(
      result,
      `This machine's sign-in to ${input.origin} already allows ${asked}${allows === asked ? "" : ` (it allows ${allows})`}: nothing to approve.\nIts credential, shared by r5dctl, r5d-worker and r5d-browser here, is in ${input.configPath}.\n${moved ? becameDefault(input.origin) : ""}`,
    );
    return result;
  }
  // Only a device sign-in is added to in place; the server issues a new
  // credential for anything else.
  const upgrade = before?.credentialType === "device" ? saved : undefined;
  // Paired, the server checks whose the machine's sign-in is, whatever its type.
  const bearer = paired && before ? saved : upgrade;
  const intro = upgrade
    ? allowedAlready
      ? `This machine's sign-in to ${input.origin} already allows ${asked}: approving this sign-in changes nothing, and r5dctl, r5d-worker and r5d-browser here keep working with the same credential.\n`
      : `This machine's sign-in to ${input.origin} allows ${describeCredentialScopes(beforeScopes)}; this sign-in asks to add ${asked}${serves}. Approving adds it in place, so r5dctl, r5d-worker and r5d-browser here keep working with the same credential. The person approving may change what is added.\n`
    : `This sign-in asks for ${asked}${serves}; the person approving may change it.${
        saved && !before
          ? ` The credential ${input.configPath} holds for ${input.origin} no longer signs in there: this sign-in replaces it.`
          : before
            ? ` Approving saves a new sign-in in place of the credential ${input.configPath} holds for ${input.origin}.`
            : ""
      }\n`;

  // An approval's new credential is saved to configPath: a file that can't be
  // saved fails here, before a code is shown, not once the code is approved.
  // Even an upgrade in place may end with a new credential to save.
  const writable = "--config <file>, naming a file you can write";
  const signInElsewhere = `Sign in with a --config file you can write: \`${clientLoginCommand(input.origin, { client: input.client, configPath: "<file>", flags: loginFlagWords(input.flags) })}\``;
  assertClientConfigWritable(
    input.configPath,
    paired ? `No sign-in was started, and the page's command still works: run it with ${writable}.` : `No sign-in was started. ${signInElsewhere}`,
  );

  let started: JsonResponse;
  try {
    started = await requestJson(fetchImpl, `${input.origin}/api/auth/device/start`, {
      method: "POST",
      body: { deviceName, client: input.client, scopes: requested, ...(paired ? { pairing: paired } : {}) },
      headers: { ...(input.headers ?? {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    });
  } catch (error) {
    throw new ClientLoginError(`Cannot reach ${input.origin} to start the sign-in: ${error instanceof Error ? error.message : String(error)}`, "unavailable");
  }
  if (started.status !== 201) {
    const code = payloadString(started.payload, "code");
    if (paired && code === "pairing_other_account") {
      // Switching a machine's account is an explicit logout: it
      // disconnects that account's worker, browser and r5dctl here.
      const logout = clientLoginCommand(input.origin, { client: input.client, configPath }).replace(" auth login", " auth logout");
      const machine = payloadString(started.payload, "machineHandle"), page = payloadString(started.payload, "pairingHandle");
      throw new ClientLoginError(
        `This machine is signed in to another account (${machine ? `@${machine}` : "not the one whose page showed this command"}). Run \`${logout}\` first, then this command again, to connect it to ${page ? `@${page}` : "your account"}.`,
        "refused",
      );
    }
    if (paired && code?.startsWith("pairing_")) throw new ClientLoginError(errorText(started.payload, started.status), "refused");
    // A server that predates pairing refuses the field as an invalid request.
    const unpaired = paired && started.status === 400 && !code ? ". If this server predates --pair, run the command without --pair and approve the sign-in by its code." : "";
    throw new ClientLoginError(`${input.origin} did not start the sign-in: ${started.status} ${errorText(started.payload, started.status)}${unpaired}`, "refused");
  }
  const start = started.payload as DeviceStart;

  if (input.json) {
    stdout.write(`${JSON.stringify({ status: "pending", requestId: start.requestId, userCode: start.userCode, verificationUri: start.verificationUri, verificationUriComplete: start.verificationUriComplete, expiresAt: start.expiresAt, intervalMs: start.intervalMs, requestedScopes: requested, upgrade: !!upgrade, paired: !!paired }, null, 2)}\n`);
  } else if (paired) {
    stdout.write(`${withCommandNames(intro, installedCommandNames(currentClientLaunch(input.client)))}\n${renderPairedDeviceAuthorizationPrompt(start)}`);
  } else {
    stdout.write(`${withCommandNames(intro, installedCommandNames(currentClientLaunch(input.client)))}\n${renderDeviceAuthorizationPrompt(start)}`);
    if (input.flags.qr) stdout.write(`\n${await QRCode.toString(start.verificationUriComplete, { type: "terminal", small: true })}\n`);
  }
  // The page that showed a paired command is open already.
  if (input.flags.open && !paired) {
    try {
      await (input.openBrowser ?? openInBrowser)(start.verificationUriComplete);
    } catch {
      // No browser to open here (a VM, ssh): the link and code stand.
    }
  }

  return await pollDeviceAuthorization({
    client: input.client,
    origin: input.origin,
    configPath: input.configPath,
    configExplicit: input.configExplicit,
    json: input.json,
    headers: input.headers,
    stdout,
    fetchImpl,
    deviceName,
    requested,
    beforeScopes,
    upgradeToken: upgrade,
    paired: !!paired,
    flagWords: loginFlagWords(input.flags),
    again,
    pollImmediately: false,
    start,
    lastsMs: DEVICE_CODE_LASTS_MS,
  });
}

/** Path of the `0600` pending-auth JSON file beside `configPath` for two-step `auth start` / `auth finish`. */
export function pendingAuthFilePath(configPath: string): string {
  const resolved = path.resolve(configPath);
  const directory = path.dirname(resolved);
  const base = path.basename(resolved);
  if (base === "config.json") return path.join(directory, "pending-auth.json");
  const stem = base.endsWith(".json") ? base.slice(0, -".json".length) : base;
  return path.join(directory, `${stem}.pending-auth.json`);
}

function isPendingClientLogin(value: unknown): value is PendingClientLogin {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.origin === "string" &&
    entry.origin.length > 0 &&
    typeof entry.requestId === "string" &&
    entry.requestId.length > 0 &&
    typeof entry.deviceCode === "string" &&
    entry.deviceCode.length > 0 &&
    typeof entry.deviceName === "string" &&
    entry.deviceName.length > 0 &&
    Array.isArray(entry.requestedScopes) &&
    typeof entry.expiresAt === "string" &&
    typeof entry.intervalMs === "number" &&
    Number.isFinite(entry.intervalMs) &&
    typeof entry.upgrade === "boolean" &&
    typeof entry.client === "string"
  );
}

function readPendingAuthEntries(pendingPath: string, now = Date.now()): { entries: PendingClientLogin[]; expiredIds: string[]; hadExpired: boolean } {
  let raw: string;
  try {
    raw = fs.readFileSync(pendingPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], expiredIds: [], hadExpired: false };
    throw new ClientLoginError(`Can't read pending sign-in file ${pendingPath}: ${fileFailure(error)}`, "refused");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ClientLoginError(`Pending sign-in file ${pendingPath} is not valid JSON. Remove it and run auth start again.`, "refused");
  }
  const list = parsed && typeof parsed === "object" && Array.isArray((parsed as { requests?: unknown }).requests)
    ? ((parsed as { requests: unknown[] }).requests)
    : [];
  const entries: PendingClientLogin[] = [];
  const expiredIds: string[] = [];
  let hadExpired = false;
  for (const item of list) {
    if (!isPendingClientLogin(item)) {
      hadExpired = true;
      continue;
    }
    const expiresAtMs = Date.parse(item.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      expiredIds.push(item.requestId);
      hadExpired = true;
      continue;
    }
    entries.push({
      ...item,
      requestedScopes: normalizeCredentialScopes(item.requestedScopes),
      ...(Array.isArray(item.beforeScopes) ? { beforeScopes: normalizeCredentialScopes(item.beforeScopes) } : {}),
    });
  }
  return { entries, expiredIds, hadExpired };
}

/** Save pending two-step sign-in requests atomically with mode `0600` (owner read/write only), pruning expired entries. */
function writePendingAuthEntries(pendingPath: string, entries: readonly PendingClientLogin[], now = Date.now()): void {
  const live = entries.filter((entry) => {
    const expiresAtMs = Date.parse(entry.expiresAt);
    return Number.isFinite(expiresAtMs) && expiresAtMs > now;
  });
  if (live.length === 0) {
    try {
      fs.unlinkSync(pendingPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ClientConfigWriteError(pendingPath, `can't remove empty pending auth file (${fileFailure(error)})`);
      }
    }
    return;
  }
  const target = path.resolve(pendingPath);
  const directory = path.dirname(target);
  createConfigDirectory(pendingPath, directory);
  const temporary = temporaryFile(target);
  let descriptor: number | undefined;
  let step: "create" | "write" | "replace" = "create";
  try {
    descriptor = openPrivateFile(temporary);
    step = "write";
    fs.fchmodSync(descriptor, 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify({ version: 1, requests: live }, null, 2)}\n`, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    step = "replace";
    fs.renameSync(temporary, target);
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* failing already */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* never created */ }
    throw new ClientConfigWriteError(pendingPath, step === "replace" ? (unreplaceable(target) ?? `can't replace it (${fileFailure(error)})`) : unsaved(step, directory, error));
  }
}

function upsertPendingAuthEntry(pendingPath: string, entry: PendingClientLogin): void {
  let existing: PendingClientLogin[] = [];
  try {
    existing = readPendingAuthEntries(pendingPath).entries;
  } catch {
    existing = [];
  }
  const next = [...existing.filter((candidate) => candidate.requestId !== entry.requestId), entry];
  writePendingAuthEntries(pendingPath, next);
}

function removePendingAuthEntry(pendingPath: string, requestId: string): void {
  try {
    const { entries } = readPendingAuthEntries(pendingPath);
    writePendingAuthEntries(pendingPath, entries.filter((entry) => entry.requestId !== requestId));
  } catch {
    // Best-effort cleanup of pending file after terminal poll.
  }
}

/** Shared device-authorization poll and credential-save loop used by both one-shot `loginClient`
 * and two-step `finishClientLogin`. Never prints or exposes `deviceCode`. */
async function pollDeviceAuthorization(input: {
  client: ClientName;
  origin: string;
  configPath: string;
  configExplicit?: boolean;
  json?: boolean;
  headers?: Record<string, string>;
  stdout: { write(text: string): unknown };
  fetchImpl: typeof fetch;
  deviceName: string;
  requested: CredentialScope[];
  beforeScopes: CredentialScope[];
  upgradeToken?: string;
  paired?: boolean;
  flagWords: string[];
  again: string;
  pollImmediately: boolean;
  start: { requestId: string; deviceCode: string; intervalMs: number };
  /** For how much longer the code can be approved. */
  lastsMs: number;
}): Promise<ClientLoginResult> {
  const { client, origin, configPath, configExplicit, json, headers, stdout, fetchImpl, deviceName, requested, beforeScopes, upgradeToken, paired, flagWords, again, pollImmediately, start, lastsMs } = input;
  const asked = describeCredentialScopes(requested);
  const allowsRequested = (scopes: readonly CredentialScope[]) => requested.every((scope) => credentialAllows(scopes, scope));
  const command = clientLoginCommand(origin, { client, configPath: configExplicit ? configPath : undefined, flags: flagWords });
  const shortfall = (scopes: readonly CredentialScope[]) => (allowsRequested(scopes) ? "" : `It does not allow all that this sign-in asked for (${asked}): run \`${command}\` to ask again.\n`);
  const write = (data: unknown, human: string) => stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : withCommandNames(human, installedCommandNames(currentClientLaunch(client))));
  const base = { requestedScopes: requested, savedConfigPath: configPath, baseUrl: origin };
  const writable = "--config <file>, naming a file you can write";
  const signInElsewhere = `Sign in with a --config file you can write: \`${clientLoginCommand(origin, { client, configPath: "<file>", flags: flagWords })}\``;
  const unsaved = (detail: string, revoked: boolean) =>
    [
      `The sign-in was approved, but its credential can't be saved to ${configPath}: ${detail}.`,
      revoked
        ? "The credential was revoked again, so nothing is left behind."
        : `It could not be revoked either, and no client here holds it: revoke the device ${deviceName.trim()} under Settings → CLI & API → Authorized devices, authorized just now and never used.`,
      paired ? `Copy the sign-in command from the page again and run it with ${writable}.` : signInElsewhere,
    ].join(" ");
  const upgraded = (credentialId: string | null, scopes: CredentialScope[]): ClientLoginResult => {
    const result: ClientLoginResult = { status: "approved", credentialId, scopes, upgraded: true, ...base };
    write(result, `Login successful. This machine's sign-in to ${origin} now allows ${describeCredentialScopes(scopes)}.\nIts credential in ${configPath} stays the same, so r5dctl, r5d-worker and r5d-browser here keep using it.\n${shortfall(scopes)}`);
    return result;
  };
  // By a clock that nobody sets meanwhile.
  const until = performance.now() + lastsMs;
  let intervalMs = start.intervalMs, nextDelayMs = intervalMs, transientBackoffMs = 1_000;
  let firstAttempt = true;
  while (performance.now() < until) {
    if (!firstAttempt || !pollImmediately) {
      await sleep(Math.min(nextDelayMs, Math.max(0, until - performance.now())));
    }
    firstAttempt = false;
    let polled: JsonResponse;
    try {
      polled = await requestJson(fetchImpl, `${origin}/api/auth/device/poll/${encodeURIComponent(start.requestId)}`, { method: "POST", body: { deviceCode: start.deviceCode }, headers });
    } catch {
      const retry = advanceTransientDevicePollBackoff(intervalMs, transientBackoffMs);
      nextDelayMs = retry.delayMs;
      transientBackoffMs = retry.nextBackoffMs;
      continue;
    }
    if (polled.status === 429) {
      const body = polled.payload as { intervalMs?: unknown } | null;
      if (typeof body?.intervalMs === "number") intervalMs = body.intervalMs;
      nextDelayMs = intervalMs;
      continue;
    }
    if (polled.status === 408 || polled.status >= 500) {
      const retry = advanceTransientDevicePollBackoff(intervalMs, transientBackoffMs);
      nextDelayMs = retry.delayMs;
      transientBackoffMs = retry.nextBackoffMs;
      continue;
    }
    if (polled.status !== 200) throw new ClientLoginError(`${origin} rejected the sign-in: ${polled.status} ${errorText(polled.payload, polled.status)}`, "refused");
    transientBackoffMs = 1_000;
    const state = polled.payload as DevicePoll;
    if (state.status === "pending") {
      intervalMs = state.intervalMs;
      nextDelayMs = intervalMs;
      continue;
    }
    if (state.status === "approved") {
      const scopes = normalizeCredentialScopes(state.scopes ?? []);
      if (typeof state.token === "string" && state.token) {
        const saved = await saveIssuedCredential({ configPath, origin, credential: { token: state.token }, headers, fetch: fetchImpl, unsaved });
        const result: ClientLoginResult = { status: "approved", credentialId: state.credentialId, scopes, upgraded: false, ...base };
        write(result, `Login successful. Credential for ${origin} saved to ${configPath}.\nIt allows ${describeCredentialScopes(scopes)}; ${sharedSignIn(origin, saved)}\n${shortfall(scopes)}`);
        return result;
      }
      if (state.upgraded && upgradeToken) return upgraded(state.credentialId, scopes);
      throw new ClientLoginError(`${origin} approved the sign-in but sent no credential. ${again}`, "refused");
    }
    if (state.status === "expired") throw new ClientLoginError(`Login request expired. ${again}`, "expired");
    if (state.status === "denied")
      throw new ClientLoginError(
        paired
          ? "The sign-in was refused on the page that showed this command: it was denied there, or a code other than this one was picked. Copy the sign-in command from the page again to start over."
          : "Device authorization denied.",
        "denied",
      );
    if (upgradeToken) {
      const after = await savedSignInStatus({ origin, headers }, fetchImpl, upgradeToken).catch(() => null);
      const afterScopes = after ? statusScopes(after) : [];
      if (after && (allowsRequested(afterScopes) || !sameScopes(afterScopes, beforeScopes))) return upgraded(after.credentialId, afterScopes);
    }
    throw new ClientLoginError(`Login request was already consumed. ${again}`, "consumed");
  }
  throw new ClientLoginError(`Login request timed out. ${again}`, "timeout");
}

/** Start device authorization without blocking (`otti-worker auth start`): calls `/api/auth/device/start`,
 * persists the secret `deviceCode` ONLY in the local `0600` pending-auth file beside `configPath`,
 * prints only non-secret approval fields, and exits immediately so an agent can open the approval link
 * locally and then call `finishClientLogin` (`otti-worker auth finish`). */
export async function startClientLogin(input: ClientLoginInput): Promise<ClientLoginStartResult> {
  if (input.flags.enroll) throw new CliValidationError("auth start is for two-step browser approval; run auth --enroll <token> directly");
  if (input.flags.pair) throw new CliValidationError("auth start does not take --pair; run the paired auth login command directly");
  const fetchImpl = input.fetch ?? fetch;
  const stdout = input.stdout ?? process.stdout;
  const deviceName = input.flags.deviceName ?? defaultClientDeviceName();
  const requested = requestedLoginScopes(input.client, input.flags);
  const asked = describeCredentialScopes(requested);
  const configPath = input.configExplicit ? input.configPath : undefined;
  const flagWords = loginFlagWords(input.flags);
  const write = (data: unknown, human: string) => stdout.write(input.json ? `${JSON.stringify(data, null, 2)}\n` : withCommandNames(human, installedCommandNames(currentClientLaunch(input.client))));
  const base = { requestedScopes: requested, savedConfigPath: input.configPath, baseUrl: input.origin };
  const allowsRequested = (scopes: readonly CredentialScope[]) => requested.every((scope) => credentialAllows(scopes, scope));
  const serves = input.flags.access || input.client === "r5dctl" ? "" : ` (what ${input.client} start${input.flags.remote ? " --remote" : ""} needs${input.flags.secrets ? ", with your secrets" : ""})`;

  const saved = await currentSavedSignIn(input, fetchImpl);
  const before = saved ? await savedSignInStatus(input, fetchImpl, saved) : null;
  const beforeScopes = before ? statusScopes(before) : [];
  if (before?.workerLabel) {
    const kind = enrollmentKind(beforeScopes);
    const gives = enrollmentAccessOf(beforeScopes);
    const access = describeCredentialAccess({ scopes: beforeScopes, workerLabel: before.workerLabel });
    if (gives && requested.length === 1 && (requested[0] === gives || (gives === "remote:secrets" && requested[0] === "remote"))) {
      const result: ClientLoginResult = { status: "current", credentialId: before.credentialId, scopes: beforeScopes, upgraded: false, workerLabel: before.workerLabel, ...base };
      const moved = takeVacantDefault(input.configPath, input.origin);
      write(
        result,
        `This machine's sign-in to ${input.origin} is an enrollment: ${access}. Nothing to approve: start it with\n  ${enrolledStartCommand(input, before.workerLabel, kind === "remote")}\n${moved ? becameDefault(input.origin) : ""}`,
      );
      return result;
    }
    throw new ClientLoginError(enrolledMachineLoginRefusal(input, { workerLabel: before.workerLabel, access, asked }), "refused");
  }
  const allowedAlready = !!before && allowsRequested(beforeScopes);
  if (before && allowedAlready) {
    const result: ClientLoginResult = { status: "current", credentialId: before.credentialId, scopes: beforeScopes, upgraded: false, ...base };
    const allows = describeCredentialScopes(beforeScopes);
    const moved = takeVacantDefault(input.configPath, input.origin);
    write(
      result,
      `This machine's sign-in to ${input.origin} already allows ${asked}${allows === asked ? "" : ` (it allows ${allows})`}: nothing to approve.\nIts credential, shared by r5dctl, r5d-worker and r5d-browser here, is in ${input.configPath}.\n${moved ? becameDefault(input.origin) : ""}`,
    );
    return result;
  }

  const upgrade = before?.credentialType === "device" ? saved : undefined;
  const intro = upgrade
    ? `This machine's sign-in to ${input.origin} allows ${describeCredentialScopes(beforeScopes)}; this sign-in asks to add ${asked}${serves}. Approving adds it in place, so r5dctl, r5d-worker and r5d-browser here keep working with the same credential. The person approving may change what is added.\n`
    : `This sign-in asks for ${asked}${serves}; the person approving may change it.${
        saved && !before
          ? ` The credential ${input.configPath} holds for ${input.origin} no longer signs in there: this sign-in replaces it.`
          : before
            ? ` Approving saves a new sign-in in place of the credential ${input.configPath} holds for ${input.origin}.`
            : ""
      }\n`;

  const signInElsewhere = `Sign in with a --config file you can write: \`${clientLoginCommand(input.origin, { client: input.client, configPath: "<file>", flags: flagWords }).replace(" auth login", " auth start")}\``;
  assertClientConfigWritable(input.configPath, `No sign-in was started. ${signInElsewhere}`);

  let started: JsonResponse;
  try {
    started = await requestJson(fetchImpl, `${input.origin}/api/auth/device/start`, {
      method: "POST",
      body: { deviceName, client: input.client, scopes: requested },
      headers: { ...(input.headers ?? {}), ...(upgrade ? { authorization: `Bearer ${upgrade}` } : {}) },
    });
  } catch (error) {
    throw new ClientLoginError(`Cannot reach ${input.origin} to start the sign-in: ${error instanceof Error ? error.message : String(error)}`, "unavailable");
  }
  if (started.status !== 201) {
    throw new ClientLoginError(`${input.origin} did not start the sign-in: ${started.status} ${errorText(started.payload, started.status)}`, "refused");
  }
  const start = started.payload as DeviceStart;

  // Persist the secret deviceCode ONLY locally in a 0600 file beside the config file.
  const pendingPath = pendingAuthFilePath(input.configPath);
  upsertPendingAuthEntry(pendingPath, {
    origin: input.origin,
    requestId: start.requestId,
    deviceCode: start.deviceCode,
    deviceName,
    requestedScopes: requested,
    // By this computer's clock, which `auth finish` compares it with.
    expiresAt: new Date(Date.now() + DEVICE_CODE_LASTS_MS).toISOString(),
    intervalMs: start.intervalMs,
    upgrade: !!upgrade,
    client: input.client,
    beforeScopes,
    flagWords,
  });

  // Never include deviceCode in stdout, stderr, or the returned value.
  const pendingResult: ClientLoginStartResult = {
    status: "pending",
    requestId: start.requestId,
    userCode: start.userCode,
    verificationUri: start.verificationUri,
    verificationUriComplete: start.verificationUriComplete,
    expiresAt: start.expiresAt,
    expiresIn: DEVICE_CODE_LASTS_MS / 1000,
    baseUrl: input.origin,
    requestedScopes: requested,
    upgrade: !!upgrade,
  };
  const finishCommand = clientLoginCommand(input.origin, { client: input.client, configPath }).replace(" auth login", " auth finish");
  if (input.json) {
    stdout.write(`${JSON.stringify(pendingResult, null, 2)}\n`);
  } else {
    stdout.write(`${withCommandNames(intro, installedCommandNames(currentClientLaunch(input.client)))}\n${renderDeviceAuthorizationPrompt(start)}`);
    if (input.flags.qr) stdout.write(`\n${await QRCode.toString(start.verificationUriComplete, { type: "terminal", small: true })}\n`);
    stdout.write(`\nOnce approved, finish signing in with:\n  ${withCommandNames(finishCommand, installedCommandNames(currentClientLaunch(input.client)))}\n`);
  }
  if (input.flags.open) {
    try {
      await (input.openBrowser ?? openInBrowser)(start.verificationUriComplete);
    } catch {
      // No browser on headless/SSH hosts: the link and code stand.
    }
  }
  return pendingResult;
}

/** Finish a pending two-step device authorization (`otti-worker auth finish [requestId]`): loads
 * the saved secret `deviceCode` from the local pending-auth file beside `configPath`, polls
 * `/api/auth/device/poll/:requestId`, saves the issued credential, and deletes the pending entry. */
export async function finishClientLogin(input: ClientLoginFinishInput): Promise<ClientLoginResult> {
  const fetchImpl = input.fetch ?? fetch;
  const stdout = input.stdout ?? process.stdout;
  const pendingPath = pendingAuthFilePath(input.configPath);
  const { entries, expiredIds, hadExpired } = readPendingAuthEntries(pendingPath);
  if (hadExpired) writePendingAuthEntries(pendingPath, entries);

  const configArg = input.configExplicit ? input.configPath : undefined;
  const startAgain = (origin: string, flagWords: string[] = []) =>
    `Run \`${clientLoginCommand(origin, { client: input.client, configPath: configArg, flags: flagWords }).replace(" auth login", " auth start")}\` again.`;

  let selected: PendingClientLogin | undefined;
  if (input.requestId) {
    const byId = entries.find((entry) => entry.requestId === input.requestId);
    if (!byId) {
      if (expiredIds.includes(input.requestId)) {
        throw new ClientLoginError(`Login request ${input.requestId} expired. ${startAgain(input.origin)}`, "expired");
      }
      throw new ClientLoginError(`No pending sign-in found for request ${input.requestId}. ${startAgain(input.origin).replace(" again.", " first.")}`, "refused");
    }
    if (input.originExplicit && byId.origin !== input.origin) {
      throw new ClientLoginError(`Pending sign-in ${input.requestId} is for ${byId.origin}, not ${input.origin}.`, "refused");
    }
    selected = byId;
  } else {
    const forOrigin = entries.filter((entry) => entry.origin === input.origin);
    if (forOrigin.length === 0) {
      const otherOrigins = [...new Set(entries.map((entry) => entry.origin))];
      if (otherOrigins.length > 0) {
        throw new ClientLoginError(
          `No pending sign-in found for ${input.origin}. Pending sign-ins exist for ${otherOrigins.join(", ")}: pass --base-url <url> or a request ID.`,
          "refused",
        );
      }
      if (hadExpired) {
        throw new ClientLoginError(`The pending sign-in for ${input.origin} expired. ${startAgain(input.origin)}`, "expired");
      }
      throw new ClientLoginError(`No pending sign-in found for ${input.origin}. ${startAgain(input.origin).replace(" again.", " first.")}`, "refused");
    }
    if (forOrigin.length > 1) {
      const finishCommand = clientLoginCommand(input.origin, { client: input.client, configPath: configArg }).replace(" auth login", " auth finish");
      throw new ClientLoginError(
        `Multiple pending sign-ins exist for ${input.origin} (${forOrigin.map((entry) => entry.requestId).join(", ")}). Choose one: \`${finishCommand} <requestId>\`.`,
        "refused",
      );
    }
    selected = forOrigin[0]!;
  }

  const flagWords = selected.flagWords ?? [];
  const signInElsewhere = `Sign in with a --config file you can write: \`${clientLoginCommand(selected.origin, { client: input.client, configPath: "<file>", flags: flagWords }).replace(" auth login", " auth start")}\``;
  assertClientConfigWritable(input.configPath, `The pending sign-in was not polled. ${signInElsewhere}`);

  const upgradeToken = selected.upgrade ? savedClientSignIn(input.configPath, selected.origin) : undefined;
  try {
    const result = await pollDeviceAuthorization({
      client: input.client,
      origin: selected.origin,
      configPath: input.configPath,
      configExplicit: input.configExplicit,
      json: input.json,
      headers: input.headers,
      stdout,
      fetchImpl,
      deviceName: selected.deviceName,
      requested: selected.requestedScopes,
      beforeScopes: selected.beforeScopes ?? [],
      upgradeToken,
      paired: false,
      flagWords,
      again: startAgain(selected.origin, flagWords),
      pollImmediately: true,
      start: {
        requestId: selected.requestId,
        deviceCode: selected.deviceCode,
        intervalMs: selected.intervalMs,
      },
      lastsMs: Math.min(Date.parse(selected.expiresAt) - Date.now(), DEVICE_CODE_LASTS_MS),
    });
    removePendingAuthEntry(pendingPath, selected.requestId);
    return result;
  } catch (error) {
    if (!(error instanceof ClientLoginError) || error.code !== "unavailable") {
      removePendingAuthEntry(pendingPath, selected.requestId);
    }
    throw error;
  }
}

/** A value as one shell word, as the commands this prints repeat it. */
function shellArgument(value: string): string {
  return /^[A-Za-z0-9_./~:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** The connection options a printed command carries: `--config` when one is
 * named, and always `--base-url`, since the configuration's default server
 * need not be this one. */
function connectionWords(origin: string, configPath: string | undefined): string {
  return `${configPath ? ` --config ${shellArgument(configPath)}` : ""} --base-url ${origin}`;
}

/** The configuration file an invocation named, for the commands it prints. */
const namedConfig = (input: Pick<ClientLoginInput, "configPath" | "configExplicit">) => (input.configExplicit ? input.configPath : undefined);

/** `r5d-worker start` for an enrollment's label. */
function enrolledStartCommand(input: Pick<ClientLoginInput, "origin" | "configPath" | "configExplicit">, label: string, remote: boolean, configPath = namedConfig(input)): string {
  return `${clientCommand("r5d-worker")} start${remote ? " --remote" : ""} --label ${label}${connectionWords(input.origin, configPath)}`;
}

/** `<client> auth logout` with this invocation's connection. */
const logoutCommand = (input: Pick<ClientLoginInput, "client" | "origin" | "configPath" | "configExplicit">) =>
  clientLoginCommand(input.origin, { client: input.client, configPath: namedConfig(input) }).replace(" auth login", " auth logout");

/** A configuration file of its own for another sign-in on an enrolled machine,
 * beside the default configuration: `~/.config/otti/<name>.json`. */
const separateConfig = (name: string) => `~/.config/otti/${name}.json`;

/** Why `auth login` refuses on a machine whose sign-in is an enrollment:
 * no approval adds to an enrollment, so the machine signs out first,
 * or the client signs in with a configuration file of its own. */
function enrolledMachineLoginRefusal(input: ClientLoginInput, enrollment: { workerLabel: string; access: string; asked: string }): string {
  // Named after its command, as people use it: otti-worker.json, otti-browser.json.
  const own = separateConfig(FRONT_DOOR_OF[input.client]);
  const login = clientLoginCommand(input.origin, { client: input.client, configPath: own, flags: loginFlagWords(input.flags) });
  return [
    `This machine's sign-in to ${input.origin} is an enrollment: ${enrollment.access}. No sign-in adds to an enrollment, so this one can't add ${enrollment.asked}.`,
    `To sign this machine in for more, sign it out first, which disconnects ${enrollment.workerLabel} here (r5dctl, r5d-worker and r5d-browser share the sign-in), then sign in again:`,
    `  ${logoutCommand(input)}`,
    `Or keep the enrollment, and sign ${input.client} in with a configuration file of its own, which its other commands then name too:`,
    `  ${login}`,
  ].join("\n");
}

/** Whether somebody is signed in for this user account: one of its usual configuration files holds a sign-in for any server
 * that isn't an enrollment's, whichever file `--config` names. The server takes a team's enrollment token only where nobody
 * is, since everyone in the team can use what is saved there. A file this account can't read holds nothing for its
 * commands either. */
async function machineSignIn(input: Pick<ClientLoginInput, "origin" | "headers">, fetchImpl: typeof fetch): Promise<MachineSignIn> {
  for (const file of [newClientConfigPath(), earlierClientConfigPath()]) {
    let config: ClientConfigValues;
    try {
      config = readClientConfigFile(file);
    } catch {
      continue;
    }
    for (const origin of clientConfigServers(config)) {
      if (origin !== input.origin) return "saved";
      const signIn = clientConfigSignIn(config, file, origin), token = signIn?.apiKey ?? signIn?.token;
      const status = token ? await savedSignInStatus(input, fetchImpl, token) : null;
      if (status && !status.workerLabel) return "saved";
    }
  }
  return "none";
}

/** What the server answers an enrollment token it took. */
type EnrollAnswer = { status: "enrolled" | "current"; token?: string; credentialId: string; scopes: CredentialScope[]; workerLabel: string; access: WorkerEnrollmentAccess };

const enrollmentTarget = (access: string | undefined, label: string | undefined) => `${enrollsRemote(access) ? "the remote" : "the worker"} ${label ?? ""}`.trim();

/**
 * `r5d-worker auth --enroll <token>`: exchange a one-time enrollment
 * token for the machine's sign-in, with no approval, and save it to
 * `configPath` with the origin it was issued for, as `auth login` saves one.
 * The credential connects only the token's worker label, as the token's kind:
 * a worker with a workspace (Full), a restricted remote (Remote) or a remote
 * with secrets (Remote with secrets).
 *
 * The machine's saved sign-in for this origin, while it still signs in, goes
 * with the token: on a machine enrolled for that label already nothing
 * changes and the token stays unused, so a boot script may enroll on every
 * start. Any other saved sign-in is never replaced unseen: the server refuses,
 * and this says how to sign the machine out or use a configuration file of
 * its own.
 */
async function enrollClient(input: ClientLoginInput, token: string): Promise<ClientLoginResult> {
  const fetchImpl = input.fetch ?? fetch;
  const stdout = input.stdout ?? process.stdout;
  const write = (data: unknown, human: string) => stdout.write(input.json ? `${JSON.stringify(data, null, 2)}\n` : withCommandNames(human, installedCommandNames(currentClientLaunch(input.client))));
  const deviceName = input.flags.deviceName ?? defaultClientDeviceName();
  const saved = await currentSavedSignIn(input, fetchImpl);
  const before = saved ? await savedSignInStatus(input, fetchImpl, saved) : null;
  // A machine without a live sign-in here is given one for the token, saved to
  // configPath: a file that can't be saved fails here, before the token is used.
  // With one, the server answers that the machine is enrolled already,
  // or refuses, and nothing is saved.
  const enrollElsewhere = clientLoginCommand(input.origin, { client: "r5d-worker", configPath: "<file>" }).replace(" auth login", " auth --enroll <token>");
  if (!before) assertClientConfigWritable(input.configPath, `The token was not used. Enroll with a --config file you can write: \`${enrollElsewhere}\``);
  let answered: JsonResponse;
  try {
    answered = await requestJson(fetchImpl, `${input.origin}/api/auth/device/enroll`, {
      method: "POST",
      body: { token, deviceName },
      headers: { ...(input.headers ?? {}), [MACHINE_SIGN_IN_HEADER]: await machineSignIn(input, fetchImpl), ...(before && saved ? { authorization: `Bearer ${saved}` } : {}) },
    });
  } catch (error) {
    if (error instanceof ClientLoginError) throw error;
    throw new ClientLoginError(`Cannot reach ${input.origin} to enroll this machine: ${error instanceof Error ? error.message : String(error)}`, "unavailable");
  }
  const payload = answered.payload;
  const code = payloadString(payload, "code");
  if ((answered.status === 201 || answered.status === 200) && payload && typeof payload === "object") {
    const answer = payload as EnrollAnswer;
    const remote = enrollsRemote(answer.access);
    const scopes = normalizeCredentialScopes(Array.isArray(answer.scopes) ? answer.scopes : []);
    const access = describeCredentialAccess({ scopes, workerLabel: answer.workerLabel });
    const start = enrolledStartCommand(input, answer.workerLabel, remote);
    let moved = false;
    if (answer.status === "enrolled") {
      if (typeof answer.token !== "string" || !answer.token)
        throw new ClientLoginError(`${input.origin} took the enrollment token but sent no credential. Create a new enrollment token in Settings → Workers.`, "refused");
      await saveIssuedCredential({
        configPath: input.configPath,
        origin: input.origin,
        credential: { token: answer.token },
        headers: input.headers,
        fetch: fetchImpl,
        unsaved: (detail, revoked) =>
          [
            `${input.origin} enrolled this machine as ${enrollmentTarget(answer.access, answer.workerLabel)}, but its sign-in can't be saved to ${input.configPath}: ${detail}.`,
            revoked
              ? "The sign-in was revoked again, so nothing is left behind, but the token is used up."
              : `It could not be revoked either, and no client here holds it: revoke the device ${deviceName.trim()} (marked Only ${answer.workerLabel}) under Settings → CLI & API → Authorized devices.`,
            `Create a new enrollment token for ${answer.workerLabel} in Settings → Workers, and enroll with a --config file you can write: \`${enrollElsewhere}\``,
          ].join(" "),
      });
    } else moved = takeVacantDefault(input.configPath, input.origin);
    const result: ClientLoginResult = {
      status: answer.status === "enrolled" ? "enrolled" : "current",
      credentialId: answer.credentialId ?? null,
      scopes,
      requestedScopes: scopes,
      upgraded: false,
      savedConfigPath: input.configPath,
      baseUrl: input.origin,
      workerLabel: answer.workerLabel,
    };
    write(
      result,
      answer.status === "enrolled"
        ? `Enrolled this machine as ${enrollmentTarget(answer.access, answer.workerLabel)}. Its sign-in, saved to ${input.configPath}, has ${access}: it connects nothing else, and r5dctl can't use it.\nStart it with:\n  ${start}\n`
        : `This machine is already enrolled as ${enrollmentTarget(answer.access, answer.workerLabel)} (${input.configPath}): nothing to do, and the token was not used.\nStart it with:\n  ${start}\n${moved ? becameDefault(input.origin) : ""}`,
    );
    return result;
  }
  const field = (key: string) => payloadString(payload, key);
  const label = field("workerLabel"), tokenAccess = field("access");
  // What the token's machine needs of a sign-in: Full access, or its Remote.
  const tokenScope: CredentialScope = tokenAccess === "remote" || tokenAccess === "remote:secrets" ? tokenAccess : "full";
  const ownConfig = separateConfig(label ?? "worker");
  const separately = [
    `  ${clientCommand("r5d-worker")} auth --enroll <token>${connectionWords(input.origin, ownConfig)}`,
    `  ${enrolledStartCommand(input, label ?? "<label>", enrollsRemote(tokenAccess), ownConfig)}`,
  ];
  if (code === "enrollment_machine_enrolled") {
    const machineLabel = field("machineLabel") ?? "";
    const machine = enrollmentTarget(field("machineAccess"), machineLabel);
    const target = enrollmentTarget(tokenAccess, label);
    const lines =
      machineLabel === label
        ? [
            `This machine is already enrolled as ${machine} (${input.configPath}), and this token enrolls ${target}. To change it, sign the machine out first, which disconnects ${machineLabel} here, then run this command again:`,
            `  ${logoutCommand(input)}`,
          ]
        : [
            `This machine is already enrolled as ${machine} (${input.configPath}), so this token can't enroll ${target} with the same configuration file. Either sign the machine out first, which disconnects ${machineLabel} here, then run this command again:`,
            `  ${logoutCommand(input)}`,
            `or keep ${machineLabel}, and enroll ${label} with a configuration file of its own:`,
            ...separately,
          ];
    throw new ClientLoginError([...lines, "The token was not used."].join("\n"), "refused");
  }
  if (code === "enrollment_machine_signed_in") {
    const sameAccount = (payload as { sameAccount?: unknown } | null)?.sameAccount === true;
    const machineScopes = normalizeCredentialScopes(Array.isArray((payload as { machineScopes?: unknown } | null)?.machineScopes) ? ((payload as { machineScopes: string[] }).machineScopes) : []);
    const handle = field("machineHandle");
    const connectsItself = sameAccount && !field("machineWorkerLabel") && label && credentialAllows(machineScopes, tokenScope);
    const lines = [
      sameAccount
        ? `This machine is already signed in to ${input.origin} (${describeCredentialAccess({ scopes: machineScopes, workerLabel: field("machineWorkerLabel") })}), and an enrollment token replaces no sign-in.`
        : `This machine is signed in to another account${handle ? ` (@${handle})` : ""} at ${input.origin}, and an enrollment token replaces no sign-in.`,
      ...(connectsItself ? [`That sign-in connects ${label} itself, with no token:`, `  ${enrolledStartCommand(input, label, enrollsRemote(tokenAccess))}`] : []),
      `To enroll the machine instead, sign it out first (r5dctl, r5d-worker and r5d-browser here share that sign-in), then run this command again:`,
      `  ${logoutCommand(input)}`,
      `or enroll it with a configuration file of its own:`,
      ...separately,
      "The token was not used.",
    ];
    throw new ClientLoginError(lines.join("\n"), "refused");
  }
  if (code?.startsWith("enrollment_")) throw new ClientLoginError(errorText(payload, answered.status), "refused");
  // A server that predates enrollment tokens has no such route: it asks for
  // a sign-in, or answers Not found.
  if ([401, 403, 404].includes(answered.status))
    throw new ClientLoginError(
      `${input.origin} doesn't take enrollment tokens (${answered.status} ${errorText(payload, answered.status)}): it predates them. Sign this machine in with \`${clientLoginCommand(input.origin, { client: input.client, configPath: namedConfig(input) })}\` instead.`,
      "refused",
    );
  throw new ClientLoginError(`${input.origin} did not enroll this machine: ${answered.status} ${errorText(payload, answered.status)}`, "refused");
}

const bearer = (connection: ClientConnection, client: ClientName) => {
  if (connection.refusal) throw new ClientConnectionError(connection.refusal);
  if (!connection.credential) throw new ClientConnectionError(missingClientCredentialMessage(connection, client));
  return { authorization: `Bearer ${connection.credential.value}` };
};

type AuthRequestOptions = { headers?: Record<string, string>; fetch?: typeof fetch; client?: ClientName };

/** Who the connection's credential signs in as, and what it allows. */
export async function clientAuthStatus(connection: ClientConnection, options: AuthRequestOptions = {}): Promise<ClientAuthStatus> {
  // A saved sign-in of the earlier format is swapped for the current one first, once the server issues it.
  const swap = await swapEarlierFormatCredential(connection, options);
  const notice = credentialSwapNotice(swap);
  if (notice) process.stderr.write(`${notice[0]!.toUpperCase()}${notice.slice(1)}.\n`);
  connection = swap.connection;
  const response = await requestJson(options.fetch ?? fetch, `${connection.origin}/api/otti/auth/status`, { method: "GET", headers: { ...(options.headers ?? {}), ...bearer(connection, options.client ?? "r5dctl") } });
  const source = describeCredentialSource(connection.credential!.source);
  // A server that failed refused nothing: the credential may well be fine.
  if (response.status >= 500) throw new ClientLoginError(`${connection.origin} couldn't check the credential from ${source}: ${response.status} ${serverFailureText(response)}`, "unavailable");
  if (response.status !== 200) throw new ClientLoginError(`${connection.origin} refused the credential from ${source}: ${response.status} ${errorText(response.payload, response.status)}`, "refused");
  return response.payload as ClientAuthStatus;
}

/** Revoke the connection's credential on the server. Every r5d client that
 * signed in with it must sign in again; a configuration file that held it is
 * cleared by the caller (`clearClientConfigCredential`). */
export async function clientLogout(connection: ClientConnection, options: AuthRequestOptions = {}): Promise<ClientLogoutResult> {
  const response = await requestJson(options.fetch ?? fetch, `${connection.origin}/api/otti/auth/logout`, { method: "POST", body: {}, headers: { ...(options.headers ?? {}), ...bearer(connection, options.client ?? "r5dctl") } });
  const source = describeCredentialSource(connection.credential!.source);
  if (response.status >= 500) throw new ClientLoginError(`${connection.origin} couldn't sign out the credential from ${source}: ${response.status} ${serverFailureText(response)}`, "unavailable");
  if (response.status !== 200) throw new ClientLoginError(`${connection.origin} refused the credential from ${source}: ${response.status} ${errorText(response.payload, response.status)}`, "refused");
  return response.payload as ClientLogoutResult;
}

/**
 * A machine's saved sign-in in its earlier format, swapped for the current one.
 *
 * Account credentials (a device sign-in or an API key) were issued as `r5d_<20 hex>_<64 hex>`; a server issues
 * `otti_<20 hex>_<64 hex>` once it has switched to the current format, and accepts both until a later release stops
 * taking the earlier one. A client whose sign-in, saved in its configuration file, still has the earlier format asks
 * the server for a new secret of the same credential (`POST /api/otti/auth/rekey`) and saves it there: the same
 * credential, with its name, its access and the worker label an enrollment binds it to, so nothing signs in again and
 * what was issued under it keeps working. The earlier token keeps working until the cut, so another client on the
 * machine that holds it in memory goes on until its next start, when it reads the file again.
 *
 * Only a sign-in saved in a configuration file is swapped: a credential given with a flag or a variable is the
 * caller's to replace. The swap runs under a lock beside the file (its real path, so clients that reach it through a
 * link share the lock), which every client of the machine takes: one client swaps, and the others find the new
 * sign-in in the file. A sign-in or a sign-out saved while the request runs takes no lock: the new secret is saved
 * only while the file still holds the secret that was swapped, so what they saved stays, and the new secret goes
 * unused. Anything that keeps it from swapping (a server that hasn't switched, or predates the swap;
 * another client holding the lock; an unreachable server) leaves the sign-in as it is: the client goes on with it and
 * tries again at its next start.
 */
export function isEarlierFormatAccountCredential(value: string): boolean {
  return /^r5d_[a-f0-9]{20}_[a-f0-9]{64}$/.test(value);
}

/** Whether a credential value is an account credential in the current format. */
export function isCurrentFormatAccountCredential(value: string): boolean {
  return /^otti_[a-f0-9]{20}_[a-f0-9]{64}$/.test(value);
}

/** What a swap needs of a client's connection: its server and its credential. */
export type SwappableConnection = { origin: string; credential?: ClientCredential };

export type CredentialSwapOutcome<T extends SwappableConnection = ClientConnection> =
  /** Swapped, by this client now or by another one since this one read the file: `connection` has the new secret. */
  | { swapped: true; by: "this" | "another"; configPath: string; connection: T }
  /** Nothing to swap (no saved sign-in, or one in the current format), or nothing to swap for yet: the server still
   * issues the earlier format, or predates the swap. */
  | { swapped: false; reason: "not_saved" | "current" | "unavailable"; connection: T }
  /** Left as it is: another client swapped this sign-in (a copy of it elsewhere) and uses the new secret, or the file's
   * sign-in changed while the request ran (a sign-in or a sign-out saved meanwhile); another client of this machine
   * holds the lock; or the swap failed. `detail` says which. */
  | { swapped: false; reason: "elsewhere" | "busy" | "failed"; detail: string; connection: T };

const SWAP_LOCK_WAIT_MS = 10_000;
const SWAP_LOCK_STALE_MS = 60_000;
const SWAP_REQUEST_TIMEOUT_MS = 15_000;

/** Takes the lock beside `file`, or null when another process holds it for longer than SWAP_LOCK_WAIT_MS. A lock
 * whose process is gone, or older than a minute, is taken over. */
async function takeSwapLock(file: string): Promise<(() => void) | null> {
  const lock = path.join(path.dirname(file), `.${path.basename(file)}.swap.lock`);
  const deadline = Date.now() + SWAP_LOCK_WAIT_MS;
  for (;;) {
    try {
      createPrivateJson(lock, { pid: process.pid, at: Date.now() });
      return () => {
        try {
          const held = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown };
          if (held.pid === process.pid) fs.unlinkSync(lock);
        } catch {
          // Gone already.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }
    let stale = false;
    try {
      const held = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown; at?: unknown };
      const pid = typeof held.pid === "number" ? held.pid : 0;
      const at = typeof held.at === "number" ? held.at : 0;
      let running = pid > 0;
      if (running)
        try {
          process.kill(pid, 0);
        } catch (error) {
          running = (error as NodeJS.ErrnoException).code === "EPERM";
        }
      stale = !running || Date.now() - at > SWAP_LOCK_STALE_MS;
    } catch {
      // Being written, or gone: look again.
      stale = false;
    }
    if (stale) {
      try {
        fs.unlinkSync(lock);
      } catch {
        // Another client took it over first.
      }
      continue;
    }
    if (Date.now() > deadline) return null;
    await sleep(200);
  }
}

const withCredentialValue = <T extends SwappableConnection>(connection: T, value: string): T =>
  connection.credential ? { ...connection, credential: { ...connection.credential, value } } : connection;

/** Swaps the connection's saved sign-in when it has the earlier format (above). `headers` go with the request, as
 * every request of the calling client sends them. */
export async function swapEarlierFormatCredential<T extends SwappableConnection>(
  connection: T,
  options: { headers?: Record<string, string>; fetch?: typeof fetch } = {},
): Promise<CredentialSwapOutcome<T>> {
  const credential = connection.credential;
  if (!credential || credential.source.kind !== "config") return { swapped: false, reason: "not_saved", connection };
  if (!isEarlierFormatAccountCredential(credential.value)) return { swapped: false, reason: "current", connection };
  let file: string;
  try {
    file = fs.realpathSync(credential.source.path);
  } catch (error) {
    return { swapped: false, reason: "failed", detail: `${credential.source.path} can't be read (${fileFailure(error)})`, connection };
  }
  // A file saving can't replace (one mounted on its own, another user's) would lose the new secret: nothing is asked.
  const unsaveable = unreplaceable(file) ?? unwritableDirectory(path.dirname(file));
  if (unsaveable) return { swapped: false, reason: "failed", detail: `${file} can't be saved: ${unsaveable}`, connection };
  const release = await takeSwapLock(file);
  if (!release) return { swapped: false, reason: "busy", detail: `another client is swapping the sign-in in ${file}`, connection };
  try {
    // Another client may have swapped it, or the machine signed in again, since this one read the file.
    const saved = clientConfigSignIn(readClientConfigFile(file), file, connection.origin);
    const current = saved?.[credential.type];
    if (!saved || !current) return { swapped: false, reason: "not_saved", connection };
    if (current !== credential.value)
      return isCurrentFormatAccountCredential(current)
        ? { swapped: true, by: "another", configPath: file, connection: withCredentialValue(connection, current) }
        : { swapped: false, reason: "current", connection: withCredentialValue(connection, current) };
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(`${connection.origin}/api/otti/auth/rekey`, {
        method: "POST",
        headers: { ...(options.headers ?? {}), authorization: `Bearer ${credential.value}`, "content-type": "application/json" },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(SWAP_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      return { swapped: false, reason: "failed", detail: `${connection.origin} couldn't be reached (${error instanceof Error ? error.message : String(error)})`, connection };
    }
    const body = (await response.json().catch(() => null)) as { token?: unknown; code?: unknown; error?: unknown } | null;
    if (!response.ok) {
      const detail = typeof body?.error === "string" ? body.error : `${connection.origin} answered ${response.status}`;
      if (response.status === 409 && body?.code === "credential_swapped_elsewhere") return { swapped: false, reason: "elsewhere", detail, connection };
      // A server that failed, or was busy: the next start asks again.
      if (response.status >= 500 || response.status === 408 || response.status === 429) return { swapped: false, reason: "failed", detail, connection };
      // The server still issues the earlier format (409), or predates the swap (404, or 403 for a sign-in that may not
      // manage credentials there), or refuses the sign-in (401), which the client's own requests then say: the
      // sign-in stays as it is, and nothing is worth saying.
      return { swapped: false, reason: "unavailable", connection };
    }
    const token = typeof body?.token === "string" ? body.token : "";
    if (!isCurrentFormatAccountCredential(token)) return { swapped: false, reason: "failed", detail: `${connection.origin} answered without a credential`, connection };
    // Read again inside the lock, so a change another writer made meanwhile stays: a sign-in for another server, and
    // this server's own sign-in or sign-out, which take no lock. The new secret replaces only the secret it was issued
    // for; when the file holds another sign-in for this server now, or none, it stays as it is, and the new secret goes
    // unused (the earlier one keeps working until the cut, unless that sign-out revoked it).
    const config = readClientConfigFile(file);
    const now = clientConfigSignIn(config, file, connection.origin);
    if (now?.[credential.type] !== credential.value)
      return {
        swapped: false,
        reason: "elsewhere",
        detail: `the sign-in to ${connection.origin} in ${file} changed while it was being swapped (signed in or out meanwhile), so it stays as it is`,
        connection,
      };
    writeClientConfig(file, withClientSignIn(config, file, connection.origin, { ...now, [credential.type]: token }).config);
    return { swapped: true, by: "this", configPath: file, connection: withCredentialValue(connection, token) };
  } catch (error) {
    // The new secret is lost when it couldn't be saved: the earlier one keeps working, and the next start asks again.
    return { swapped: false, reason: "failed", detail: error instanceof ClientConfigWriteError ? error.detail : error instanceof Error ? error.message : String(error), connection };
  } finally {
    release();
  }
}

/** The line a client logs for a swap's outcome, or null when there is nothing to say. */
export function credentialSwapNotice(outcome: CredentialSwapOutcome<SwappableConnection>): string | null {
  const origin = outcome.connection.origin;
  if (outcome.swapped) return outcome.by === "this" ? `swapped this machine's sign-in to ${origin} for one in the current format (otti_…), saved in ${outcome.configPath}: the same sign-in, with the same access` : null;
  if (outcome.reason === "elsewhere") return `warning: ${outcome.detail}`;
  if (outcome.reason === "busy" || outcome.reason === "failed")
    return `couldn't swap this machine's sign-in to ${origin} for one in the current format (${outcome.detail}): it goes on with it, and tries again at its next start`;
  return null;
}

/** Whose the credential is, what it allows, for which worker when it
 * is an enrollment's, and where it came from: a configuration file's
 * with the other servers that file holds sign-ins for. */
export function renderClientAuthStatus(status: Pick<ClientAuthStatus, "source" | "user" | "scopes" | "workerLabel">, connection?: ClientConnection): string {
  const access = Array.isArray(status.scopes) && status.scopes.length ? `Access: ${describeCredentialAccess({ scopes: status.scopes, workerLabel: status.workerLabel })}.\n` : "";
  const local = connection?.credential ? `Server ${connection.origin}; credential from ${describeCredentialSource(connection.credential.source)}.\n` : "";
  const others = connection?.credential?.source.kind === "config" ? connection.configServers.filter((server) => server !== connection.origin) : [];
  const elsewhere = others.length ? `The file also holds sign-ins for ${others.join(", ")}: pass --base-url to use one.\n` : "";
  return `Authenticated as ${status.user.email} via ${status.source}.\n${access}${local}${elsewhere}`;
}

/** What `auth status --json` adds from this machine: the server, where the
 * credential came from and, for a configuration file's, the servers that file
 * holds sign-ins for (`configServers`, its default server first). */
export function clientAuthStatusLocal(connection: ClientConnection): { baseUrl?: string; credentialSource?: string; configServers?: string[] } {
  if (!connection.credential) return {};
  return {
    baseUrl: connection.origin,
    credentialSource: describeCredentialSource(connection.credential.source),
    ...(connection.credential.source.kind === "config" ? { configServers: connection.configServers } : {}),
  };
}

/** The revoked credential was the machine's shared sign-in: say so. */
export function renderClientLogout(response: Pick<ClientLogoutResult, "revokedCredential">): string {
  if (!response.revokedCredential) return "Logged out.\n";
  return "Logged out and revoked the credential. Every client that signed in with it (r5dctl, r5d-worker, r5d-browser) must sign in again with auth login.\n";
}

export type ClientAuthCommand = "login" | "start" | "finish" | "status" | "logout";

/** `<client> auth [login|start|finish|status|logout] [--base-url <url>] [--config <file>]
 * [--token <token>] [--api-key <key>] [--json]` for r5d-worker and r5d-browser,
 * whose other commands take their options after the command; `auth` alone is
 * `auth login`, sign-in options included (`auth --device-name laptop`),
 * and `login` takes the sign-in's own options (`parseClientLoginArgs`).
 * For r5d-worker, `auth start` and `auth finish [requestId]` split device approval
 * into two non-blocking steps for SSH setup. The connection resolves as
 * for `start`; `login`/`start`/`finish` send no credential but the machine's
 * own saved sign-in for this origin, so a credential saved for another origin
 * never stops it. */
export async function runClientAuthCommand(input: {
  client: Exclude<ClientName, "r5dctl">;
  args: readonly string[];
  headers?: Record<string, string>;
  environment?: Record<string, string | undefined>;
}): Promise<void> {
  const connectionFlags = new Map<string, "baseUrl" | "token" | "apiKey" | "config">([["--base-url", "baseUrl"], ["--token", "token"], ["--api-key", "apiKey"], ["--config", "config"]]);
  const values: Partial<Record<"baseUrl" | "token" | "apiKey" | "config", string>> = {};
  let json = false, command: ClientAuthCommand | undefined;
  const loginArgs: string[] = [];
  const args = [...input.args];
  const supportsTwoStep = input.client === "r5d-worker";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") { json = true; continue; }
    const match = /^(--[^=]+)(?:=(.*))?$/.exec(arg);
    const key = match ? connectionFlags.get(match[1]!) : undefined;
    if (match && key) {
      const value = match[2] ?? args[++index];
      if (!value || (match[2] === undefined && value.startsWith("--"))) throw new CliValidationError(`Missing value for ${match[1]}`);
      if (values[key] !== undefined) throw new CliValidationError(`Use ${match[1]} only once`);
      values[key] = value;
      continue;
    }
    // A sign-in option's value goes with it: `auth --device-name laptop` is
    // `auth login --device-name laptop`, not the auth command `laptop`.
    // A missing value (nothing, or another option) is parseClientLoginArgs's to report.
    const next = args[index + 1];
    if (match && match[2] === undefined && LOGIN_VALUE_FLAGS.has(match[1]!) && next !== undefined && !next.startsWith("--")) {
      loginArgs.push(arg, next);
      index += 1;
      continue;
    }
    if (!arg.startsWith("-") && command === undefined) {
      const allowed = supportsTwoStep ? ["login", "start", "finish", "status", "logout"] : ["login", "status", "logout"];
      if (!allowed.includes(arg)) {
        throw new CliValidationError(`Unknown auth command: ${arg}. Use ${input.client} auth [${allowed.join("|")}]; auth alone signs in.`);
      }
      command = arg as ClientAuthCommand;
      continue;
    }
    loginArgs.push(arg);
  }
  command ??= "login";
  const flags = command === "login" || command === "start" ? parseClientLoginArgs(loginArgs, input.client) : undefined;
  let finishRequestId: string | undefined;
  if (command === "finish") {
    if (loginArgs.length > 1 || (loginArgs.length === 1 && loginArgs[0]!.startsWith("-"))) {
      throw new CliValidationError(`Unknown auth finish argument: ${loginArgs.find((arg) => arg.startsWith("-")) ?? loginArgs[1]}`);
    }
    finishRequestId = loginArgs[0]?.trim() || undefined;
  } else if (command !== "login" && command !== "start" && loginArgs.length) {
    throw new CliValidationError(`Unknown auth ${command} argument: ${loginArgs[0]}`);
  }
  const configPath = values.config ?? defaultClientConfigPath();
  const connection = resolveClientConnection({
    flags: { baseUrl: values.baseUrl, token: values.token, apiKey: values.apiKey },
    config: { path: configPath, explicit: values.config !== undefined, values: readClientConfigFile(configPath) },
    environment: input.environment ?? process.env,
  });
  const write = (data: unknown, human: string) => process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : withCommandNames(human, installedCommandNames(currentClientLaunch(input.client))));
  if (command === "login") {
    if (values.token || values.apiKey)
      throw new CliValidationError(
        flags?.enroll
          ? "auth --enroll takes no --token or --api-key: it saves the credential its token is exchanged for"
          : "auth login signs in by device approval; it takes no --token or --api-key",
      );
    await loginClient({ client: input.client, origin: connection.origin, configPath, configExplicit: values.config !== undefined, flags: flags!, json, headers: input.headers });
    return;
  }
  if (command === "start") {
    if (values.token || values.apiKey) throw new CliValidationError("auth start signs in by device approval; it takes no --token or --api-key");
    await startClientLogin({ client: input.client, origin: connection.origin, configPath, configExplicit: values.config !== undefined, flags: flags!, json, headers: input.headers });
    return;
  }
  if (command === "finish") {
    if (values.token || values.apiKey) throw new CliValidationError("auth finish completes a pending device approval; it takes no --token or --api-key");
    await finishClientLogin({
      client: input.client,
      origin: connection.origin,
      originExplicit: values.baseUrl !== undefined,
      configPath,
      configExplicit: values.config !== undefined,
      requestId: finishRequestId,
      json,
      headers: input.headers,
    });
    return;
  }
  if (command === "status") {
    const status = await clientAuthStatus(connection, { headers: input.headers, client: input.client });
    write({ ...status, ...clientAuthStatusLocal(connection) }, renderClientAuthStatus(status, connection));
    return;
  }
  const response = await clientLogout(connection, { headers: input.headers, client: input.client });
  if (connection.credential?.source.kind === "config") clearClientConfigCredential(connection.configPath, connection.origin, connection.credential.value);
  write(response, renderClientLogout(response));
}
