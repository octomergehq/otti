import { ARTIFACT_TRANSFER_FAST_CHUNKS_CAPABILITY, ARTIFACT_TRANSFER_LARGE_CHUNKS_CAPABILITY } from "@ricsam/r5d-api/artifact-transfer";
import { PersonalActionLifecycle } from "@ricsam/r5d-api/personal-action-lifecycle";
import { BROWSER_CONTROLS_CAPABILITY, BROWSER_MEDIA_EMULATION_CAPABILITY, BROWSER_PROFILING_CAPABILITY, BROWSER_TAB_FRONT_CAPABILITY } from "./browser-control-input";
import { BRINGS_TABS_TO_FRONT } from "./browser-controls";
import { BROWSER_SECRET_FILL_CAPABILITY } from "@ricsam/r5d-api/browser-secret-input";
import { BROWSER_HTTP_AUTH_CAPABILITY, hasHttpAuthCredentials } from "@ricsam/r5d-api/browser-http-auth-input";
import { BROWSER_SESSIONS_CAPABILITY, DEFAULT_BROWSER_SESSION } from "./browser-session-input";
import { BROWSER_DOWNLOADS_CAPABILITY } from "./browser-download-input";
import { BrowserDownloadsCleanup } from "./browser-downloads-cleanup";
import { BrowserSessions, SessionChrome } from "./browser-sessions";
import type { BrowserAction, BrowserExecutionContext } from "./browser-runtime";
import type { SecretReveal } from "./browser-secret-fill";
import type { CredentialsReveal } from "./browser-events";
import { canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { PersonalPortForwardManager, PersonalForwardResponseError } from "./personal-port-forward";
import { personalForwardStreamUrl, startPersonalForwardStream } from "./personal-forward-stream";
import { BROWSER_FORWARD_STREAM_CAPABILITY } from "@ricsam/r5d-api/forward-stream-protocol";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { BrowserProfiler } from "./browser-profiling";
import { BrowserWakeEvents } from "./browser-wake-events";
import { BrowserActionDeadlines, BrowserActionTimeout, browserTimeoutResult, assertBrowserActionLive, outsideBrowserActions } from "./browser-action-deadline";
import { BROWSER_TAKEOVER_CAPABILITY, BROWSER_TAKEOVER_WINDOWS_CAPABILITY } from "@ricsam/r5d-api/browser-takeover-protocol";
import { startBrowserTakeoverChannel } from "./browser-takeover";
import { ChromeStartStopped, prepareStableChrome, USER_CHROME_DOCK_TIP, type StableChromeSession } from "./chrome-launcher";
import { installedChromeVersion } from "./chrome-install";
import { OWN_LOOK } from "./window-theme";
import { inBrowserContainer, LinuxChromeFreshness, sharedMemoryNote } from "./linux-chrome";
import type { BrowserCliOptions } from "./cli-options";
import { BrowserKeeper } from "./runtime/keeper";
import { browserRuntimeExecutor } from "./runtime/browser-executor";
import { PersonalBrowserProcessor } from "./personal-relay-client";
import { executeTransientBrowserAction, TRANSIENT_BROWSER_ACTIONS } from "./personal-transfers";
import { assertPrivatePath, readPrivateFile, resolveExistingPath } from "./runtime/private-paths";
import { PersonalBrowserRelayShutdown } from "./personal-relay-shutdown";
import { browserErrorCategory, personalBrowserDiagnosticObserver } from "./personal-diagnostics";
import {
  MAX_RECONNECT_DELAY_MS,
  RelayReachability,
  RelayUnavailableError,
  UNREACHABLE_REQUEST_TIMEOUT_MS,
  pause,
  reconnectDelayMs,
  unreachableReason,
} from "./personal-relay-reachability";
import { CLIENT_CUTOVER_CAPABILITY, CLIENT_REGISTRY_CAPABILITY, onStopSignals, type ClientUpdater } from "@ricsam/r5d-api/client-update";
import { syncDirectory } from "@ricsam/r5d-api/private-access";
import { OTTI_NAMES_CAPABILITY } from "@ricsam/r5d-api/command-names";
import { CLIENT_IDENTITY_METADATA_KEY, clientCapabilityNames, clientPackageIdentity, type BrowserClientIdentity, type ClientNames, type ClientUpdatePolicy } from "@ricsam/r5d-api/client-identity";
import { clientNamesReport } from "@ricsam/r5d-api/client-names";
import { CLIENT_SHUTDOWN_CAPABILITY, ClientShutdownRequest } from "@ricsam/r5d-api/client-shutdown";
import { KEEP_AWAKE_METADATA_KEY, KeepAwake } from "@ricsam/r5d-api/keep-awake";
import { windowsKeepAwake } from "@ricsam/r5d-api/windows-native";
import {
  CLIENT_CREDENTIAL_EXIT_CODE,
  ClientConnectionError,
  ClientCredentialError,
  DEFAULT_CLIENT_ORIGIN,
  clientConfigValues,
  clientConfigUsesNewName,
  clientCredentialIsSavedSignIn,
  defaultClientConfigPath,
  missingClientCredentialMessage,
  refusedClientCredentialMessage,
  resolveClientConnection,
  type ClientConfigValues,
  type ClientCredential,
} from "@ricsam/r5d-api/client-connection";
import { reportedClientLaunch } from "@ricsam/r5d-api/client-launch";
import { credentialSwapNotice, swapEarlierFormatCredential } from "@ricsam/r5d-api/client-login";
import { BROWSER_COMMAND, BROWSER_LOG, browserNamed } from "./log-prefix";
declare const __R5D_CONTENT_DIGEST__: string;
/** Client content digest stamped by the release script; development builds have none. */
const CONTENT_DIGEST = typeof __R5D_CONTENT_DIGEST__ === "string" ? __R5D_CONTENT_DIGEST__ : undefined;

const Binding = z
  .object({ origin: z.string(), installationId: z.string(), userId: z.string(), resourceId: z.string(), instanceId: z.string() })
  .strict();
type Binding = z.infer<typeof Binding>;
function atomicJson(filename: string, value: unknown) {
  const temporary = `${filename}.${randomUUID()}.next`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, filename);
  syncDirectory(path.dirname(filename));
}
/** The server and credential: explicit flags and an explicitly named
 * --config before the inherited OTTI_* variables, and a saved or inherited
 * credential only for the origin it was issued for. `originSource` names the
 * setting that chose the server, for messages. */
export function personalBrowserConnection(options: BrowserCliOptions, environment: Record<string, string | undefined> = process.env) {
  const configPath = options.configPath ?? defaultClientConfigPath();
  const connection = resolveClientConnection({
    flags: { baseUrl: options.baseUrl, token: options.token, apiKey: options.apiKey },
    config: { path: configPath, explicit: options.configPath !== undefined, values: readClientConfig(configPath) },
    environment,
  });
  if (new URL(connection.origin).protocol !== "https:")
    throw new ClientConnectionError(`${BROWSER_COMMAND} connects only to an HTTPS server, and ${connection.origin} (${connection.originSource}) is not one.`);
  // Refused before any request: the credential belongs to another origin.
  if (connection.refusal) throw new ClientCredentialError(connection.refusal);
  if (!connection.credential) throw new ClientCredentialError(`${missingClientCredentialMessage(connection, "r5d-browser")}\nOr pass --token or --api-key.`);
  return { origin: connection.origin, originSource: connection.originSource, token: connection.credential.value, credential: connection.credential };
}

/** The r5dctl configuration's fields, or none when the file does not exist.
 * A file that cannot be used is named, with the reason. */
function readClientConfig(configPath: string): ClientConfigValues {
  if (!fs.existsSync(configPath)) return {};
  let text: string;
  try {
    text = readPrivateFile(fs.realpathSync(configPath), 128_000).toString();
  } catch (error) {
    throw new ClientConnectionError(`Cannot read the r5dctl configuration ${configPath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  try {
    return clientConfigValues(JSON.parse(text));
  } catch (error) {
    throw new ClientConnectionError(`The r5dctl configuration ${configPath} is not valid JSON (${error instanceof Error ? error.message : String(error)}).`, { cause: error });
  }
}

/** Keep Chrome's OS environment intact while isolating the browser's state per
 * origin, in `<base>/<sha256(origin)[0:24]>`: its binding, Chrome's profiles
 * with their sign-ins, its downloads and its staged updates. The base is
 * `--root`, else `defaultBrowserBase`'s. It is used at its real path: a
 * symbolic link in it, such as macOS's `/tmp` (`/private/tmp`), is followed
 * once here, and the private checks then see only real directories. */
export function personalBrowserStateDirectory(origin: string, rootPath?: string) {
  const key = createHash("sha256").update(origin).digest("hex").slice(0, 24);
  const base = resolveExistingPath(rootPath ?? defaultBrowserBase(origin, key));
  const root = path.join(base, key);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  assertPrivatePath(root, "directory");
  return root;
}

/** Whether anything is at `target`, a link included: only a missing entry, or
 * a missing directory above it, is a definite no. */
function occupied(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function sameDirectory(a: string, b: string): boolean {
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/** A start refused for a state only the person starting it can sort out:
 * the browser's state in two places. Like a refused credential it ends
 * `start` with CLIENT_CREDENTIAL_EXIT_CODE (EX_CONFIG), so a service manager
 * doesn't start it again and again, as the worker's `WorkerSettingError`. */
export class BrowserSettingError extends ClientConnectionError {
  override name = "BrowserSettingError";
}

/** The base without `--root`: `~/.local/share/otti-browser`, or
 * `~/.r5d/personal-browser` where this machine's browser for the origin
 * already keeps its state (the directory `key`), as earlier releases did.
 * That state stays there, with the Chrome profile it signed in to, until its
 * owner moves the machine (`otti-worker move`), which moves the base and
 * leaves a link to the new one at its earlier path: every release then finds
 * the state through it, at its real path. Whatever
 * is at its path counts, as for the configuration (`defaultClientConfigPath`):
 * a link there or a directory that can't be read is refused as before. State for the origin in both bases, at different real
 * paths, is refused too, as the worker's state in two places is: either may
 * hold Chrome's sign-ins, and only the person knows which to keep. */
function defaultBrowserBase(origin: string, key: string): string {
  const home = os.homedir();
  const kept = path.join(home, ".r5d", "personal-browser");
  const base = path.join(home, ".local", "share", "otti-browser");
  if (!occupied(path.join(kept, key))) return base;
  if (occupied(path.join(base, key)) && !sameDirectory(path.join(kept, key), path.join(base, key)))
    throw new BrowserSettingError(
      `The browser for ${origin} has state in two places on this machine, ${path.join(kept, key)} and ${path.join(base, key)}. Either may hold its Chrome profile with your sign-ins, so neither is chosen: start with --root ${kept} or --root ${base} to use one, and move the other out of the way.`,
    );
  return kept;
}

/** Whether this browser keeps something where no release from before
 * `~/.local/share/otti-browser` looks, which would start it afresh or without
 * its sign-in: the predicate of the updater's floor (client-update.ts), which
 * then never activates such a release. That is its state, without `--root`,
 * anywhere but where such a release computes it (`~/.r5d/personal-browser`
 * and the origin's directory, at its real path), as under
 * `~/.local/share/otti-browser`; or its configuration, without `--config`,
 * the new file (`clientConfigUsesNewName`). `stateDirectory` is
 * `personalBrowserStateDirectory`'s. It looks each time it is asked: an
 * `auth login` meanwhile can create the new file. */
export function personalBrowserUsesNewNames(options: Pick<BrowserCliOptions, "rootPath" | "configPath">, stateDirectory: string): boolean {
  if (clientConfigUsesNewName(options.configPath ?? defaultClientConfigPath(), options.configPath !== undefined)) return true;
  if (options.rootPath !== undefined) return false;
  let earlier: string;
  try {
    earlier = path.join(resolveExistingPath(path.join(os.homedir(), ".r5d", "personal-browser")), path.basename(stateDirectory));
  } catch {
    // An earlier release can't resolve its base either.
    return true;
  }
  return !sameDirectory(stateDirectory, earlier);
}

/** This machine's earlier registration, from binding.json. */
function readBinding(bindingPath: string): Binding | undefined {
  if (!fs.existsSync(bindingPath)) return undefined;
  const text = readPrivateFile(bindingPath, 128_000).toString();
  try {
    return Binding.parse(JSON.parse(text));
  } catch (error) {
    throw new Error(`The browser binding ${bindingPath} cannot be read (${error instanceof SyntaxError ? error.message : "it does not hold a browser identity"}).`, { cause: error });
  }
}

/** binding.json names the account and installation it was registered with;
 * one start must not adopt another's browser state. */
function bindingMismatchMessage(root: string, previous: Binding, binding: Binding) {
  const otherAccount = previous.userId !== binding.userId;
  const owner = otherAccount
    ? `another account (user ${previous.userId}; this credential signs in as ${binding.userId})`
    : previous.installationId !== binding.installationId
      ? `an earlier installation of ${binding.origin}, which a reset or restore replaced`
      : `another server, ${previous.origin}`;
  return `The browser state in ${root} belongs to ${owner}. Start with a separate --root to connect this machine as a new browser${otherAccount ? ", or with a credential of the account it belongs to" : ""}.`;
}

const REGISTER_ROUTE = "/api/personal/resources/register";
const REGISTER_TIMEOUT_MS = 30_000;

/** The `error` code of an r5d relay answer; anything else did not come from r5d. */
function relayErrorCode(body: unknown): string | undefined {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return typeof error === "string" && /^[a-z_]{1,100}$/.test(error) ? error : undefined;
}

/** The reason an r5d relay refusal gives beside its code, such as the access
 * the credential lacks and how to add it. */
function relayErrorDetail(body: unknown): string | undefined {
  const detail = body && typeof body === "object" ? (body as { detail?: unknown }).detail : undefined;
  return typeof detail === "string" && detail ? detail.slice(0, 1000) : undefined;
}

/** Registers this browser, naming every way that can fail for the person
 * starting it: a server that cannot be reached or is not r5d, a
 * refused credential, and r5d refusing this browser. A failure a later attempt
 * can overcome, such as a network that is down, is a RelayUnavailableError. */
async function registerPersonalBrowser(input: {
  origin: string;
  originSource: string;
  token: string;
  credential: ClientCredential;
  root: string;
  body: unknown;
  /** How long to wait for the answer; REGISTER_TIMEOUT_MS unless r5d was just found unreachable. */
  timeoutMs?: number;
}): Promise<{ installationId: string; userId: string }> {
  const { origin, originSource } = input;
  const timeoutMs = input.timeoutMs ?? REGISTER_TIMEOUT_MS;
  const server = `${origin} (${originSource})`;
  let response: Response;
  try {
    response = await fetch(`${origin}${REGISTER_ROUTE}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json" },
      body: JSON.stringify(input.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
    const detail = error instanceof Error ? (error.message === "fetch failed" && cause ? cause : error.message) : String(error);
    if (name === "TimeoutError" || name === "AbortError")
      throw new RelayUnavailableError(`${server} did not answer the browser registration within ${timeoutMs / 1000} seconds.`, "it did not answer in time", { cause: error });
    if ((error as { code?: unknown }).code === "UnexpectedRedirect" || /redirect/i.test(`${detail} ${cause}`))
      throw new ClientConnectionError(
        `${server} answered the browser registration with a redirect. Use the server's own origin, such as ${DEFAULT_CLIENT_ORIGIN}.`,
        { cause: error },
      );
    throw new RelayUnavailableError(`Could not reach ${server}: ${detail}`, unreachableReason(error) ?? detail, { cause: error });
  }
  const body: unknown = await response.json().catch(() => undefined);
  const code = relayErrorCode(body);
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
  const answer = `POST ${REGISTER_ROUTE} returned HTTP ${response.status}${contentType ? ` (${contentType})` : ""}`;
  const checkSetting = originSource.startsWith("the default")
    ? `pass --base-url with your server's origin, such as ${DEFAULT_CLIENT_ORIGIN}`
    : `check that ${originSource} names your server's origin, such as ${DEFAULT_CLIENT_ORIGIN}`;
  const CheckSetting = checkSetting[0]!.toUpperCase() + checkSetting.slice(1);
  if (!response.ok) {
    // Without an r5d answer: a gateway in front of a server that is down, or not an r5d server at all.
    if (!code && response.status >= 500)
      throw new RelayUnavailableError(
        `${server} could not register the browser right now: ${answer}. Try again in a minute; if it keeps failing, ${checkSetting}.`,
        `it answered HTTP ${response.status}`,
      );
    if (!code) throw new ClientConnectionError(`${server} did not answer as expected: ${answer}. ${CheckSetting}.`);
    // A refused credential names where it came from and what to use instead,
    // and one without Browser access says so and how to add it.
    if (response.status === 401 || response.status === 403)
      throw new ClientCredentialError(refusedClientCredentialMessage({ client: "r5d-browser", origin, credential: input.credential, status: response.status, code, detail: relayErrorDetail(body) }));
    const hint =
      code === "personal_resource_identity_conflict"
        ? ` This browser's identity (state in ${input.root}) clashes with another browser registration of your account, or its registration was retired. Start with a separate --root to connect this machine as a new browser.`
        : code === "personal_resource_already_live"
          ? ` Another ${BROWSER_COMMAND} with the same browser identity is connected. Stop it, or wait 45 seconds after it stopped, then start again.`
          : response.status >= 500
            ? " Try again in a minute."
            : "";
    const message = `${origin} refused to register this browser: ${response.status} ${code}.${hint}`;
    if (response.status >= 500 || response.status === 429) throw new RelayUnavailableError(message, `it answered HTTP ${response.status} ${code}`);
    throw new ClientConnectionError(message);
  }
  const enrolled = z.object({ installationId: z.string().min(1), userId: z.string().min(1) }).safeParse(body);
  if (!enrolled.success)
    throw new ClientConnectionError(`${server} did not answer as expected: ${answer} without a browser registration. ${CheckSetting}.`);
  return enrolled.data;
}

/** Registers a browser that registered with this server before, waiting for
 * the server while it cannot be reached. A start or an update's restart
 * while the network is down keeps trying, at most MAX_RECONNECT_DELAY_MS
 * apart, instead of ending the client; Ctrl+C stops it. A browser new to the
 * server fails at once: its server setting may be wrong. `register`
 * gets the time to wait for each answer: shorter once r5d did not answer. */
async function registerWhenReachable<T>(register: (timeoutMs?: number) => Promise<T>, input: { origin: string; registeredBefore: boolean }): Promise<T> {
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  let stopSignals: (() => void) | undefined;
  const started = Date.now();
  let failures = 0;
  try {
    for (;;) {
      try {
        const registered = await register(failures ? UNREACHABLE_REQUEST_TIMEOUT_MS : undefined);
        if (failures) process.stdout.write(`${BROWSER_LOG} ${input.origin} answered; connecting.\n`);
        return registered;
      } catch (error) {
        if (!input.registeredBefore || !(error instanceof RelayUnavailableError)) throw error;
        if (!failures++) {
          stopSignals = onStopSignals(stop);
          process.stderr.write(
            `${BROWSER_LOG} ${browserNamed(error.message)}\n${BROWSER_LOG} Retrying until it answers, at most ${MAX_RECONNECT_DELAY_MS / 1000} seconds apart; Ctrl+C stops.\n`,
          );
        }
        await pause(reconnectDelayMs(failures), stopping.signal);
        if (stopping.signal.aborted)
          throw new ClientConnectionError(`Stopped after waiting ${Math.round((Date.now() - started) / 1000)} seconds for ${input.origin} to answer.`, { cause: error });
      }
    }
  } finally {
    stopSignals?.();
  }
}

/** Capabilities a personal browser announces as names (the server's admission
 * and transfer gates). Bringing a tab to the front is macOS's and Windows'
 * (`BRINGS_TABS_TO_FRONT`): on Linux no one sits at a container's
 * display, and remote takeover is the way to a tab. */
const BROWSER_CAPABILITIES = [
  "browser-admission.v1",
  BROWSER_CONTROLS_CAPABILITY,
  BROWSER_PROFILING_CAPABILITY,
  ARTIFACT_TRANSFER_LARGE_CHUNKS_CAPABILITY,
  ARTIFACT_TRANSFER_FAST_CHUNKS_CAPABILITY,
  CLIENT_CUTOVER_CAPABILITY,
  CLIENT_REGISTRY_CAPABILITY,
  BROWSER_SECRET_FILL_CAPABILITY,
  ...(BRINGS_TABS_TO_FRONT ? [BROWSER_TAB_FRONT_CAPABILITY] : []),
  BROWSER_SESSIONS_CAPABILITY,
  BROWSER_TAKEOVER_CAPABILITY,
  BROWSER_TAKEOVER_WINDOWS_CAPABILITY,
  BROWSER_DOWNLOADS_CAPABILITY,
  BROWSER_HTTP_AUTH_CAPABILITY,
  BROWSER_FORWARD_STREAM_CAPABILITY,
  // emulate_media; a server sends it only to a client that announces it.
  BROWSER_MEDIA_EMULATION_CAPABILITY,
  // Octomerge's names: browser_run_js's ottiCreateArtifact and the secret
  // names reserved as OTTI_. The client contract requires it.
  OTTI_NAMES_CAPABILITY,
  // It stops when its settings shut it down (client-shutdown.ts).
  CLIENT_SHUTDOWN_CAPABILITY,
];
/** Feature flags of the browser runtime, announced in `hostInfo`. */
const BROWSER_HOST_CAPABILITIES = {
  readPage: true,
  passwordRedaction: true,
  refActions: true,
  waitFor: true,
  formInput: true,
  typedKeys: true,
  screenshotFullPage: true,
  viewportSizing: true,
  fileUploads: true,
  artifactTransfers: true,
  transientReads: true,
  runJsArtifacts: true,
};
/** The typed identity this browser process reports beside its free-form
 * metadata. Chrome's version is known once Chrome is launched or adopted,
 * after registration; how the browser was started, where its state is and
 * which of the earlier names it still uses (`names`) from the start. */
export function personalBrowserIdentity(input: { version: string; chromiumVersion: string | null; updatePolicy: ClientUpdatePolicy | null; names?: ClientNames }): BrowserClientIdentity {
  return {
    kind: "browser",
    package: clientPackageIdentity("@ricsam/r5d-browser", input.version),
    chromiumVersion: input.chromiumVersion,
    updatePolicy: input.updatePolicy,
    // With who installed the r5d-browser its PATH runs, for Settings' update command.
    launch: reportedClientLaunch("r5d-browser"),
    ...(input.names ? { names: input.names } : {}),
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    capabilities: clientCapabilityNames(BROWSER_CAPABILITIES, BROWSER_HOST_CAPABILITIES),
  };
}

let everConnected = false;
/** Whether this process connected a browser, so that a later failure is
 * reported as a failed shutdown rather than a failed start. */
export function personalBrowserConnected(): boolean {
  return everConnected;
}

/** Whether the release an update staged runs on this platform. On Linux only
 * one whose package says so (its package.json `os`):
 * a release from before Linux support refuses to start there, so a restart
 * into it would leave the browser down, also after every restart of its
 * container. */
function stagedReleaseRunsHere(updates: ClientUpdater): boolean {
  if (process.platform === "darwin") return true;
  const directory = updates.stagedPackageDirectory;
  if (!directory) return false;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")) as { os?: unknown };
    return Array.isArray(manifest.os) && manifest.os.includes(process.platform);
  } catch {
    return false;
  }
}

/** Waits for `work` at most `ms`, and says whether it settled in time. Its
 * timer is cleared either way: the client exits once its work is done, and a
 * pending timer would keep it running until it fired, as a 20-second one did
 * after every stop. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a stop says that comes before the browser connected, first and last. */
const STOPPING_START = "Stopping, and closing the Chrome that this start opened…";
const STOPPED_START = "Stopped. The Chrome that this start opened is closed.";

/** How long a stop waits for downloads in progress, and for recordings to be collected. */
const STOP_DOWNLOADS_WAIT_MS = 2000;
const STOP_RECORDINGS_WAIT_MS = 20_000;

/** "the trace", "2 recordings (a CPU profile and a trace)": the recordings a stop collects, for its terminal line. */
function describeRecordings(types: readonly ("cpu" | "trace")[]): string {
  if (types.length === 1) return types[0] === "cpu" ? "the CPU profile" : "the trace";
  const named = types.map((type) => (type === "cpu" ? "a CPU profile" : "a trace"));
  return `${named.length} recordings (${named.slice(0, -1).join(", ")} and ${named.at(-1)})`;
}

/** The locally retained keeper, profile and ledger outlive every web reconnect.
 * `launched` is true when the update launcher started this client
 * (`runUpdatingClient`): then this start may be an update's restart, which
 * nobody asked for at that moment. Such a start reconnects to the Chromes the
 * last run left open, also to one left over from an earlier macOS window
 * server, which only a start the user made replaces; the launch tells the two
 * apart by the launcher's age (`startedByUpdateRestart`). */
export async function startPersonalBrowser(
  options: BrowserCliOptions,
  version: string,
  updates?: ClientUpdater,
  start: { launched?: boolean } = {},
): Promise<"restart" | void> {
  const launchedByUpdater = !!start.launched;
  const diagnostic = personalBrowserDiagnosticObserver(process.env.OTTI_BROWSER_DIAGNOSTICS === "1");
  const connection = personalBrowserConnection(options);
  const { origin, originSource } = connection;
  let { token, credential } = connection;
  // A saved sign-in of the earlier format is swapped for the current one first, once the server issues it: the same
  // sign-in, so the browser keeps its registration.
  const swap = await swapEarlierFormatCredential({ origin, credential });
  const swapNotice = credentialSwapNotice(swap);
  if (swapNotice) process.stdout.write(`${BROWSER_LOG} ${swapNotice}\n`);
  if (swap.connection.credential) {
    token = swap.connection.credential.value;
    credential = swap.connection.credential;
  }
  const root = personalBrowserStateDirectory(origin, options.rootPath);
  // Where its state is, and which of the earlier names it still uses: its
  // state directory (and its --root as given), the file its sign-in came from.
  const names = clientNamesReport({
    client: "r5d-browser",
    stateDirectory: root,
    paths: [
      { kind: "browserBase", path: root },
      { kind: "browserBase", path: options.rootPath === undefined ? null : path.resolve(options.rootPath) },
      { kind: "signIn", path: credential.source.kind === "config" ? credential.source.path : null },
    ],
  });
  const bindingPath = path.join(root, "binding.json");
  const previous = readBinding(bindingPath);
  const resourceId = previous?.resourceId ?? randomUUID(),
    instanceId = previous?.instanceId ?? randomUUID();
  const hostInfo = {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    version,
    ...(CONTENT_DIGEST ? { contentDigest: CONTENT_DIGEST } : {}),
    // What updates its Chrome: a newer image, or the machine's package manager.
    ...(process.platform === "linux" ? { container: inBrowserContainer() } : {}),
    capabilities: BROWSER_HOST_CAPABILITIES,
  };
  const request = async (route: string, body: unknown, pollSignal?: AbortSignal, timeoutMs = 30_000) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${origin}/api/personal/resources${route}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: pollSignal ? AbortSignal.any([timeout, pollSignal]) : timeout,
    });
    if (!response.ok) {
      const error = (await response.json().catch(() => null)) as { error?: unknown } | null;
      const code = typeof error?.error === "string" && /^[a-z_]{1,100}$/.test(error.error) ? error.error : undefined;
      throw new PersonalForwardResponseError(
        response.status,
        response.status === 401 || response.status === 403
          ? "Personal browser credential is no longer authorized"
          : `Personal browser relay returned ${response.status}${code ? ` (${code})` : ""}`,
        code,
        relayErrorDetail(error),
      );
    }
    return await response.json();
  };
  const downloads = path.join(root, "downloads"),
    uploads = path.join(root, "uploads");
  // Ctrl+C, a stop signal, and the hangup of a closed terminal or console
  // window: on Windows, closing the client's console window gives it about
  // 5 seconds before Windows ends it, enough to disconnect cleanly. The client
  // hears them from right before it launches Chrome: until it has connected, a
  // stop calls the start off and closes that Chrome. Before that there is
  // nothing to close, and a stop ends the client at once.
  const startCalledOff = new AbortController();
  let stop = () => {
    if (!startCalledOff.signal.aborted) process.stdout.write(`${BROWSER_LOG} ${STOPPING_START}\n`);
    startCalledOff.abort();
  };
  let stopSignals: (() => void) | undefined;
  const hearStops = () => (stopSignals ??= onStopSignals(() => stop()));
  /** Whether Chrome opens when an agent first needs it, and then comes and goes
   * without the client. The variable is for a program that starts the client,
   * such as the desktop app: a release that doesn't know it opens Chrome at
   * the start, where an option it doesn't know would end the start. */
  const whenNeeded = options.openWhenNeeded === true || process.env.OTTI_BROWSER_OPEN_WHEN_NEEDED === "1";
  /** The default session's Chrome. The client's own start may replace one left
   * over from an earlier window server; an update's restart reconnects all the
   * same (above), and so does an agent's action. */
  const prepareDefault = (clientStart: boolean) =>
    prepareStableChrome({
      profilePath: path.resolve(options.profilePath ?? path.join(root, "chrome-profile")),
      chromePath: options.chromePath,
      playwrightDownloadsPath: path.join(downloads, ".playwright"),
      lockPath: path.join(root, "run.lock"),
      sessionPath: path.join(root, "chrome-session.json"),
      logPath: path.join(root, "chrome.log"),
      background: whenNeeded,
      theme: { look: OWN_LOOK, directory: path.join(root, "theme") },
      restartLeftover: clientStart,
      launchedByUpdater,
      onNotice: (message) => process.stdout.write(`${BROWSER_LOG} ${browserNamed(message)}\n`),
      ...(clientStart ? { onLaunching: hearStops, stop: startCalledOff.signal } : {}),
    });
  // Whether this machine can run Chrome is settled before the server hears of
  // this browser, so a machine that cannot leaves no registration behind.
  const chrome = prepareDefault(true);
  let binding: Binding, launch: StableChromeSession | undefined;
  try {
    const enrolled = await registerWhenReachable(
      (timeoutMs) =>
        registerPersonalBrowser({
          origin,
          originSource,
          token,
          credential,
          root,
          timeoutMs,
          body: {
            kind: "browser",
            resourceId,
            instanceId,
            label: `browser-${resourceId.slice(0, 12)}`,
            // The legacy keys stay beside the typed identity: a server release that
            // predates it reads them.
            metadata: { hostInfo, tabs: [], version, artifactTransfers: true, transientReads: true, capabilities: BROWSER_CAPABILITIES,
              [CLIENT_IDENTITY_METADATA_KEY]: personalBrowserIdentity({ version, chromiumVersion: null, updatePolicy: updates?.policy ?? null, names }) },
          },
        }),
      { origin, registeredBefore: previous !== undefined },
    );
    binding = Binding.parse({ origin, installationId: enrolled.installationId, userId: enrolled.userId, resourceId, instanceId });
    if (previous && JSON.stringify(binding) !== JSON.stringify(previous)) throw new Error(bindingMismatchMessage(root, previous, binding));
    atomicJson(bindingPath, binding);
    fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
    fs.mkdirSync(uploads, { recursive: true, mode: 0o700 });
    // One that opens when it is needed isn't opened now, but one that the last run left open is reconnected to.
    if (!whenNeeded || chrome.running) launch = await chrome.launch();
  } catch (error) {
    chrome.release();
    if (error instanceof ChromeStartStopped) {
      process.stdout.write(`${BROWSER_LOG} ${STOPPED_START}\n`);
      return;
    }
    stopSignals?.();
    throw error;
  }
  let restartForUpdate = false,
    userStopped = false,
    closingChrome = false;
  // A start that ends before it connected closes the Chrome it opened; one that was open before stays.
  const openedInVain = () => !everConnected && !!launch && !launch.resumed;
  // The shutdown its settings asked of this process, once a poll's answer named it.
  let shutdownRequested: string | null = null;
  try {
    // Survives a CDP reconnect: events already seen stay reported until they age out.
    const wakeEvents = new BrowserWakeEvents();
    // Finished recordings and their results survive a reconnect too.
    const profiler = new BrowserProfiler(downloads);
    const shutdown = new PersonalBrowserRelayShutdown();
    // Its lines name the commands this browser's install has (log-prefix.ts).
    const log = (line: string) => process.stdout.write(`${BROWSER_LOG} ${browserNamed(line)}\n`);
    const shared = { root, downloads, uploads, playwrightDownloads: path.join(downloads, ".playwright"), wakeEvents, profiler, stopping: () => shutdown.stopping, log,
      passkeyDetection: options.passkeyDetection !== false };
    // The default session is the browser's own profile, at its paths from
    // before sessions; each other session runs a Chrome of its own.
    const paths = { record: path.join(root, "chrome-session.json"), tabs: `${downloads}.tabs.json` };
    /** Chrome's version for the server: of the one that runs or last ran, else of the one installed. */
    let chromeVersion = launch?.chromeVersion ?? installedChromeVersion(chrome.chromePath);
    // On Linux, Chrome has no updater of its own: the client says when a
    // newer stable exists, and reports it beside Chrome's version.
    let freshness = chromeVersion ? new LinuxChromeFreshness(chrome.chromePath, chromeVersion, log) : undefined;
    const sessions = new BrowserSessions(
      { ...shared, chromePath: options.chromePath, launchedByUpdater },
      launch && new SessionChrome(DEFAULT_BROWSER_SESSION, launch, paths, shared, DEFAULT_BROWSER_SESSION, whenNeeded),
      whenNeeded
        ? {
            paths,
            ...(launch ? {} : { prepared: chrome }),
            prepare: () => prepareDefault(false),
            opened: (opened) => {
              if (opened.chromeVersion !== chromeVersion) freshness = new LinuxChromeFreshness(opened.chromePath, opened.chromeVersion, log);
              chromeVersion = opened.chromeVersion;
              log("Opened Chrome in the background, for an agent's tab.");
              if (opened.userChromeNotRunning) log(USER_CHROME_DOCK_TIP);
            },
          }
        : undefined,
    );
    // An action that outlives its deadline reconnects the Chrome it addresses.
    const deadlines = new BrowserActionDeadlines(() => undefined);
    /** The secret of one admitted fill_secret action, or the username
     * and password of one admitted handle_dialog action that signs in to a
     * site. The server checks this browser, the action's identity and
     * state and the origin, releases the values once, and refuses everything
     * else. They are returned to the action and nowhere else: never logged,
     * persisted or put in an error. */
    const releaseSecrets = async (id: string, requestHash: string, expectedOrigin: string) => {
      const response = await fetch(`${origin}/api/personal/resources/browser/${resourceId}/secret`, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ instanceId, id, requestHash, origin: expectedOrigin }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await response.json().catch(() => null)) as { value?: unknown; username?: unknown; password?: unknown; error?: unknown; detail?: unknown } | null;
      const refused = () => {
        const code = typeof body?.error === "string" && /^[a-z_]{1,100}$/.test(body.error) ? body.error : "browser_secret_release_refused";
        return { refused: { code, ...(typeof body?.detail === "string" ? { detail: body.detail.slice(0, 1000) } : {}) } };
      };
      return { ok: response.ok, body, refused };
    };
    const secretRelease = (id: string, requestHash: string): SecretReveal => async ({ expectedOrigin }) => {
      const { ok, body, refused } = await releaseSecrets(id, requestHash, expectedOrigin);
      if (ok && typeof body?.value === "string") return { value: body.value };
      return refused();
    };
    const credentialsRelease = (id: string, requestHash: string): CredentialsReveal => async ({ expectedOrigin }) => {
      const { ok, body, refused } = await releaseSecrets(id, requestHash, expectedOrigin);
      if (ok && typeof body?.username === "string" && typeof body?.password === "string") return { username: body.username, password: body.password };
      return refused();
    };
    const boundedRuntime = {
      execute: async (action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext = {}) => {
        assertBrowserActionLive();
        // The relay request this keeper operation executes is {sessionId, action, input}.
        const requestHash = () => createHash("sha256").update(canonicalJson({ sessionId: execution.sessionId, action, input })).digest("hex");
        if (action === "fill_secret" && execution.operationId && execution.sessionId)
          execution = { ...execution, revealSecret: secretRelease(execution.operationId, requestHash()) };
        if (action === "handle_dialog" && hasHttpAuthCredentials(input) && execution.operationId && execution.sessionId)
          execution = { ...execution, revealCredentials: credentialsRelease(execution.operationId, requestHash()) };
        // The Chrome the action addresses, if it runs: each browser session has its own.
        const executing = sessions.addressed(action, input)?.runtime;
        try {
          return await deadlines.run(execution.operationId ?? randomUUID(), action, () => sessions.execute(action, input, execution),
            () => sessions.addressed(action, input)?.recover());
        } catch (error) {
          if (error instanceof BrowserActionTimeout) {
            const timeout = browserTimeoutResult(action, input);
            // Name the tabs known not to respond, so the agent can say which to close.
            const unresponsiveTabs = (executing ?? sessions.addressed(action, input)?.runtime)?.unresponsiveTabs() ?? [];
            return {
              ...timeout,
              ...(unresponsiveTabs.length ? { unresponsiveTabs } : {}),
              recovery:
                timeout.recovery +
                " Snapshot refs, cursor positions and event history were reset. Re-read the page before acting. If a dialog or file chooser was open, ask the user to handle it in Chrome; do not repeat its initiating action." +
                (unresponsiveTabs.length
                  ? ` These tabs were not responding: ${unresponsiveTabs.map((tab) => `${tab.tabId} (${tab.url})`).join(", ")}. Close them with browser_close_tab, or ask the user to close them in Chrome.`
                  : ""),
            };
          }
          throw error;
        }
      },
    };
    const catalog = async () => {
      // Browser-level inventory of every running session's Chrome: no tab's
      // renderer, and no session's Chrome, can hold it.
      try { return await deadlines.run("catalog", "list_tabs", () => sessions.collectTabs(false), () => undefined); } catch { return undefined; }
    };
    let keeper: BrowserKeeper | undefined;
    let heartbeatBusy = false;
    const route = `/browser/${resourceId}`;
    const forwards = new PersonalPortForwardManager(
      async (value) => (await request(`${route}/forward`, { instanceId, request: value })).result,
      diagnostic,
    );
    // The live channel of port forwards: its socket opens once a poll answer
    // says this server relays it, and forwarded connections then use it
    // instead of one HTTP request per operation. Outside any action's fence,
    // like the takeover channel: it carries Chrome's connections, never an
    // action that could time out.
    let forwardStream: ReturnType<typeof startPersonalForwardStream> | undefined;
    const startForwardStream = () => {
      if (forwardStream || shutdown.stopping) return;
      forwardStream = outsideBrowserActions(() =>
        startPersonalForwardStream({
          url: personalForwardStreamUrl(origin, resourceId, instanceId),
          credential: token,
          version,
          // Its reconnects are diagnostics: connections carry on over HTTP meanwhile.
          log: (line) => { if (process.env.OTTI_BROWSER_DIAGNOSTICS === "1") process.stderr.write(`[otti-browser-diagnostic] ${line}\n`); },
        }),
      );
      forwards.useStream(forwardStream);
    };
    // Remote takeover: its socket opens once a poll answer says this server
    // relays takeovers. Outside any action's fence: it serves the user, never
    // an action that could time out.
    let takeover: ReturnType<typeof startBrowserTakeoverChannel> | undefined;
    const startTakeover = () => {
      if (takeover || shutdown.stopping) return;
      const url = new URL(`/api/personal/resources${route}/stream`, origin);
      url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
      url.searchParams.set("instanceId", instanceId);
      takeover = outsideBrowserActions(() =>
        startBrowserTakeoverChannel({ url: url.toString(), credential: token, version, chromeOfTab: (tabId) => sessions.takeoverChrome(tabId) }),
      );
    };
    stop = () => {
      userStopped = true;
      if (!shutdown.stopping && !startCalledOff.signal.aborted)
        process.stdout.write(`${BROWSER_LOG} ${openedInVain() ? STOPPING_START : "Disconnecting after the current browser action finishes…"}\n`);
      if (sessions.hasPendingInteraction()) process.stdout.write(`${BROWSER_LOG} An interaction is unfinished. Handle any open dialog in Chrome before reconnecting. Its initiating action will not be repeated.\n`);
      shutdown.stop();
    };
    hearStops();
    if (startCalledOff.signal.aborted) stop();
    // Sessions' Chromes that the last start left running reconnect in the
    // background, each on its own; the default session waits for them
    // at most a few seconds, so that its first tab catalog usually lists theirs.
    let resumeWait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([sessions.resumeRunning(), new Promise<void>((resolve) => { resumeWait = setTimeout(resolve, 5_000); })]);
    clearTimeout(resumeWait);
    const reportedHostInfo = () => ({ ...hostInfo, chromiumVersion: chromeVersion, ...(freshness?.newest ? { chromiumStableVersion: freshness.newest } : {}) });
    let metadata: Record<string, unknown> = {
      hostInfo: reportedHostInfo(),
      version,
      tabs: (await catalog()) ?? [],
      ...sessions.metadata(),
      artifactTransfers: true,
      transientReads: true,
      capabilities: BROWSER_CAPABILITIES,
    };
    // Keeps the computer from going to sleep by itself while agents work in this browser: during their actions and
    // recordings and, as the poll answers say, while a chat that used it lately is in the middle of a step.
    const keepAwake = new KeepAwake({
      program: "otti-browser",
      working() {
        if (deadlines.underWay) return "a browser action runs";
        return profiler.underWay ? "a recording runs" : null;
      },
      log,
      setting: options.keepAwake,
      windowsHold: windowsKeepAwake,
    });
    void keepAwake.start();
    let pollSequence = 0,
      appliedPollSequence = 0,
      pruneStarted = false;
    // Whether r5d answers: an outage is reported once, and so is its end.
    const reachability = new RelayReachability(origin);
    const poll = async () => {
      const sequence = ++pollSequence;
      let result: Awaited<ReturnType<typeof request>>;
      try {
        result = await request(
          `${route}/poll`,
          {
            instanceId,
            metadata: { ...metadata, actionProgress: deadlines.progress(), autoUpdate: updates?.status, portForwards: forwards.list(), wakeEvents: wakeEvents.snapshot(),
              [KEEP_AWAKE_METADATA_KEY]: keepAwake.report,
              [CLIENT_IDENTITY_METADATA_KEY]: personalBrowserIdentity({ version, chromiumVersion: chromeVersion, updatePolicy: updates?.policy ?? null, names }) },
            ...(updates?.checkRequested() ? { checkForUpdates: true } : {}),
          },
          shutdown.pollSignal,
          reachability.unreachable ? UNREACHABLE_REQUEST_TIMEOUT_MS : undefined,
        );
      } catch (error) {
        const reason = shutdown.stopping ? undefined : unreachableReason(error);
        if (reason) reachability.failed(reason);
        throw error;
      }
      reachability.reached();
      if (
        result.installationId !== binding.installationId ||
        result.userId !== binding.userId ||
        result.instanceId !== instanceId ||
        result.resourceId !== resourceId
      )
        throw new Error("Browser relay identity mismatch");
      // Its settings or otti shut it down (client-shutdown.ts): it stops as Ctrl+C stops it, Chrome left as that leaves
      // it, and reports the stop last. The server gives it no new work meanwhile.
      const asked = ClientShutdownRequest.safeParse(result.shutdown);
      if (asked.success && !shutdownRequested) {
        shutdownRequested = asked.data.id;
        userStopped = true;
        log("Shut down from your account: this browser stops after the current browser action finishes.");
        shutdown.stop();
      }
      if (!shutdown.stopping && sequence > appliedPollSequence) {
        appliedPollSequence = sequence;
        // Whether chats work here now, and what this computer's switch in the settings asked for.
        keepAwake.observe(result);
        await forwards.reconcile(result.forwards ?? []);
        if (result.takeoverStream === true) startTakeover();
        if (result.forwardStream === true) startForwardStream();
        // An operator-led cutover first: stage its build, and restart
        // into it after the current action only when the new server generation
        // says so. While it holds this client, ordinary advice is ignored.
        // Both download from the registry the server names.
        if ("clientCutover" in result) updates?.observeCutover(result.clientCutover, binding.installationId, result.clientRegistry);
        if ("clientRelease" in result) updates?.observe(result.clientRelease, binding.installationId, result.clientRegistry);
        // Once the first answer named the release the environment wants (and
        // any cutover), which the updater then keeps: the releases nothing
        // needs any more are deleted, in the background.
        if (!pruneStarted) {
          pruneStarted = true;
          void updates?.prune();
        }
      }
      return result;
    };
    const heartbeat = setInterval(() => {
      if (heartbeatBusy || shutdown.stopping) return;
      heartbeatBusy = true;
      void poll()
        .catch(() => {})
        .finally(() => {
          heartbeatBusy = false;
        });
    }, 10_000);
    // Downloads 7 days after they were saved, and the client's own copies a
    // day after, leave the downloads folder.
    const downloadsCleanup = new BrowserDownloadsCleanup(downloads, log);
    downloadsCleanup.start();
    // A lost connection to Chrome is reconnected while Chrome runs (SessionChrome);
    // the client stops when Chrome itself quits, unless it opens again when it is needed.
    if (!whenNeeded)
      void launch?.exited.then(() => {
        // Quit by the user, for example to restart it after it was replaced on
        // disk: the terminal says why the client stops.
        if (!userStopped && !restartForUpdate && !closingChrome) log("Chrome quit, so the client stops. Run r5d-browser start again to start Chrome and reconnect.");
        shutdown.stop();
      });
    try {
      const executor = browserRuntimeExecutor(boundedRuntime);
      keeper = new BrowserKeeper({
        directory: path.join(root, "ledger"),
        installationId: binding.installationId,
        userId: binding.userId,
        instanceId,
        releaseId: "personal-browser-keeper",
        executor: {
          execute: async (operation) => {
            try {
              return await executor.execute(operation);
            } catch (error) {
              diagnostic({ phase: "action-error", action: operation.kind, category: browserErrorCategory(error) });
              throw error;
            }
          },
        },
      });
      const counterPath = path.join(root, "epoch.json");
      let epoch = fs.existsSync(counterPath)
        ? z
            .number()
            .int()
            .nonnegative()
            .parse(JSON.parse(readPrivateFile(counterPath, 100).toString()))
        : 0;
      const processor = new PersonalBrowserProcessor(keeper, binding, () => {
        epoch = Math.max(epoch + 1, Date.now());
        if (!Number.isSafeInteger(epoch)) throw new Error("Browser epoch exhausted");
        atomicJson(counterPath, epoch);
        return epoch;
      });
      if (!shutdown.stopping) {
        process.stdout.write(
          `${BROWSER_LOG} Connected to ${origin} (${version}); ${!launch ? "Chrome opens when an agent first needs it" : launch.resumed ? "reconnected to your open Chrome tabs and windows" : "Chrome and action receipts stay on this machine"}.\n`,
        );
        everConnected = true;
        // Tabs that did not answer while connecting stay open; browser tools
        // reach each one once its page answers.
        const unresponsiveTabs = launch?.unresponsiveTabs() ?? [];
        if (unresponsiveTabs.length)
          process.stdout.write(
            `${BROWSER_LOG} Not responding yet, so listed as not responding until they answer: ${unresponsiveTabs.map((tab) => `"${tab.title || "Untitled"}" (${tab.url || "no address"})`).join(", ")}.\n`,
          );
        if (launch?.userChromeNotRunning) process.stdout.write(`${BROWSER_LOG} ${USER_CHROME_DOCK_TIP}\n`);
        // A container's /dev/shm of 64 MiB (Linux): Chrome then uses /tmp instead.
        const sharedMemory = sharedMemoryNote();
        if (sharedMemory) log(sharedMemory);
        freshness?.poll();
        // A Chrome left open at the last stop may have been replaced on disk since.
        sessions.defaultChrome?.install.check();
        process.stdout.write(
          `${BROWSER_LOG} Ctrl+C disconnects the client${options.closeBrowserOnExit ? " and closes Chrome" : "; Chrome stays open for the next start"}.\n`,
        );
      }
      const deliveryLifetime = new PersonalActionLifecycle({
        admit: action => request(`${route}/admit`, { instanceId, ...action }),
        candidates: () => processor.retirementCandidates(),
        retired: async ids => (await request(`${route}/retire`, { instanceId, ids })).retiredIds,
        remove: id => processor.retire(id),
      });
      let lastReceiptReconciliation = 0;
      // Whether the last poll was refused for the credential: the message is written once per streak.
      let credentialRefused = false;
      // A staged release that doesn't run here, already told (Linux).
      let refusedUpdate: string | undefined;
      while (!shutdown.stopping) {
        try {
          const tabs = await catalog();
          freshness?.poll();
          metadata = { ...metadata, hostInfo: reportedHostInfo(), ...(tabs ? { tabs } : {}), ...sessions.metadata(), portForwards: forwards.list() };
          const polled = await poll();
          credentialRefused = false;
          if (
            polled.installationId !== binding.installationId ||
            polled.userId !== binding.userId ||
            polled.instanceId !== instanceId ||
            polled.resourceId !== resourceId
          )
            throw new Error("Browser relay identity mismatch");
          for (const action of polled.actions ?? []) {
            if (shutdown.stopping) break;
            if (action.transient === true) {
              const envelope = await executeTransientBrowserAction(boundedRuntime, action);
              await request(`${route}/read-result`, { instanceId, id: action.id, requestHash: action.requestHash, ...envelope });
              continue;
            }
            await deliveryLifetime.run(action, async () => {
              let acknowledged = false;
              await shutdown.dispatch([action], action => processor.execute(action, TRANSIENT_BROWSER_ACTIONS.has(action.request?.action)), async receipt => {
                const result = await request(`${route}/ack`, { instanceId, ...receipt });
                acknowledged = result.retired === true;
              });
              return acknowledged;
            });
          }
          if (Date.now() - lastReceiptReconciliation >= 5000) {
            lastReceiptReconciliation = Date.now();
            await deliveryLifetime.reconcile();
          }
          // Between actions: a session's Chrome without tabs for a while stops.
          if (!shutdown.stopping) await sessions.stopIdle();
          // And the terminal hears soon when a running Chrome was replaced on disk.
          if (!shutdown.stopping) sessions.checkInstalls();
          if (!shutdown.stopping && updates?.ready && !sessions.hasPendingInteraction()) {
            if (stagedReleaseRunsHere(updates)) {
              restartForUpdate = true;
              shutdown.stop();
            } else if (refusedUpdate !== updates.stagedVersion) {
              refusedUpdate = updates.stagedVersion;
              log(
                `The release ${origin} selects, ${updates.stagedVersion}, does not run on ${process.platform === "linux" ? "Linux" : process.platform === "win32" ? "Windows" : process.platform}, so this browser stays on ${version}. It updates once the server selects a release that does; --no-auto-update stops it from trying.`,
              );
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        } catch (error) {
          // The credential this process started with no longer signs in: it was
          // revoked by `auth logout` on any r5d client that shared it, or under
          // Settings → CLI & API. Or it signs in without Browser access,
          // narrowed there. Say so once, with what to do; Chrome stays
          // open and the client keeps retrying slowly. Browser access added to
          // the same sign-in in place lets it go on without a restart.
          if (error instanceof PersonalForwardResponseError && (error.code === "personal_credential_required" || error.code === "personal_credential_scope") && !credentialRefused) {
            credentialRefused = true;
            const goesOn = error.code === "personal_credential_scope" && clientCredentialIsSavedSignIn(credential);
            const next = goesOn ? "the client goes on once its sign-in allows Browser" : "after signing in, restart the client so it uses the new credential";
            console.error(`${BROWSER_LOG} ${browserNamed(refusedClientCredentialMessage({ client: "r5d-browser", origin, credential, status: error.status, code: error.code, detail: error.detail, keepsRunning: true }))}\n${BROWSER_LOG} Retrying every 15 seconds; ${next}.`);
          }
          // While r5d cannot be reached, attempts slow down to one every
          // MAX_RECONNECT_DELAY_MS; the client keeps running.
          if (!shutdown.stopping) {
            if (credentialRefused) await pause(15_000, shutdown.pollSignal);
            else if (reachability.unreachable) await reachability.waitBeforeRetry(shutdown.pollSignal);
            else await pause(2000, shutdown.pollSignal);
          }
        }
      }
    } finally {
      shutdown.stop();
      clearInterval(heartbeat);
      downloadsCleanup.stop();
      try {
        await takeover?.close();
        // The forwards first: closing them tells the worker over the channel.
        await forwards.close();
        await forwardStream?.close();
        await keeper?.close();
        sessions.closeUploads();
        // A stop waits for work still in progress, as long as it takes and at
        // most a bound, and says what it waits for: downloads Chrome is still
        // delivering, and the recordings to collect, so that their results
        // outlive this process. An update's restart waits too.
        const downloads = sessions.downloadsInProgress();
        if (downloads)
          log(`Waiting for ${downloads === 1 ? "a download" : `${downloads} downloads`} in progress, at most ${STOP_DOWNLOADS_WAIT_MS / 1000} seconds…`);
        await settleWithin(sessions.drainDownloads(), STOP_DOWNLOADS_WAIT_MS);
        const recordings = profiler.unfinished();
        if (recordings.length)
          log(
            `Collecting ${describeRecordings(recordings)} that ${recordings.length === 1 ? "an agent" : "agents"} started, so that ${recordings.length === 1 ? "its result is" : "their results are"} available after the next start; at most ${STOP_RECORDINGS_WAIT_MS / 1000} seconds…`,
          );
        if (!(await settleWithin(profiler.close(), STOP_RECORDINGS_WAIT_MS))) {
          // Recorded as interrupted, for the agent's next status or stop.
          profiler.abandon(STOP_RECORDINGS_WAIT_MS);
          log(`Chrome did not deliver ${recordings.length === 1 ? describeRecordings(recordings) : "every recording"} within ${STOP_RECORDINGS_WAIT_MS / 1000} seconds; the client stops without ${recordings.length === 1 ? "it" : "them"}.`);
        }
      } finally {
        const defaultChrome = sessions.defaultChrome;
        const chromeConnected = !!defaultChrome?.connection.isConnected();
        const closeChrome = (!!options.closeBrowserOnExit && !restartForUpdate) || openedInVain();
        // Sessions' Chromes stay open for the next start like the default's,
        // or close with it. One that opened when it was needed is among them.
        await sessions.closeSessions(!!options.closeBrowserOnExit && !restartForUpdate).catch(() => undefined);
        if (!whenNeeded && launch && defaultChrome && defaultChrome.connection !== launch.browser) await defaultChrome.connection.close().catch(() => undefined);
        try {
          if (closeChrome) {
            closingChrome = true;
            await launch?.close();
            // After a Ctrl+C or a stop signal; a Chrome that quit by itself was already explained.
            if (userStopped && chromeConnected) log(everConnected ? "Disconnected and closed Chrome." : STOPPED_START);
          } else await launch?.detach();
          if (!chromeConnected && whenNeeded && !restartForUpdate) log("Disconnected.");
          if (!closeChrome && chromeConnected && !restartForUpdate)
            process.stdout.write(
              `${BROWSER_LOG} Disconnected. Chrome's tabs and windows are still open. Run ${BROWSER_COMMAND} start with the same options to reconnect.\n`,
            );
        } finally {
          keepAwake.stop({ restarting: restartForUpdate && !userStopped });
          stopSignals?.();
        }
      }
    }
  } catch (error) {
    // Startup/cleanup failures must also release the client lock and connection,
    // without destroying an already retained browser session.
    chrome.release();
    await (openedInVain() ? launch?.close() : launch?.detach())?.catch(() => undefined);
    throw error;
  }
  if (shutdownRequested) {
    // Its last request: the server ends its lease at once, so that its settings go on (they may forget it or
    // change its sign-in). Without an answer the lease runs out within a minute all the same.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await request(`/browser/${resourceId}/stopped`, { instanceId, shutdownId: shutdownRequested }, undefined, 10_000);
        break;
      } catch (error) {
        if (error instanceof PersonalForwardResponseError || attempt === 3) {
          process.stderr.write(`${BROWSER_LOG} Could not report the shutdown (${error instanceof Error ? error.message : String(error)}); the server notices within a minute.\n`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      }
    }
    process.stdout.write(`${BROWSER_LOG} ${browserNamed(`Shut down: this browser stays stopped. Run ${BROWSER_COMMAND} start to connect it again; it connects if its sign-in still allows it.`)}\n`);
    // The code of a refused sign-in: a service manager set up to honour it doesn't start it again.
    process.exitCode = CLIENT_CREDENTIAL_EXIT_CODE;
    return;
  }
  if (restartForUpdate && !userStopped) {
    updates!.activate();
    return "restart";
  }
}
