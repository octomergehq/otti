#!/usr/bin/env bun
import { initializeCliTelemetry, reportCliError, flushCliTelemetry, CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import { CLIENT_CREDENTIAL_EXIT_CODE, ClientConnectionError, ClientCredentialError, DEFAULT_CLIENT_ORIGIN } from "@ricsam/r5d-api/client-connection";
import { ClientLoginError, PAIR_FLAG_HELP, runClientAuthCommand } from "@ricsam/r5d-api/client-login";
import { startConfiguredBrowserKeeper } from "./runtime/main";
import { parseBrowserArgs } from "./cli-options";
import { BrowserSettingError, startPersonalBrowser, personalBrowserConnected, personalBrowserConnection, personalBrowserStateDirectory } from "./personal-main";
import { assertSupportedPlatform } from "./chrome-launcher";
import { olderBun } from "@ricsam/r5d-api/bun-version";
import { runUpdatingClient } from "@ricsam/r5d-api/client-update";
import { NotPrivateError } from "@ricsam/r5d-api/private-access";
import { WORKER_MINIMUM_BUN } from "@ricsam/r5d-api/worker-state";
import { loadWindowsNative } from "@ricsam/r5d-api/windows-native";
import { dropUnreadOutput } from "@ricsam/r5d-api/unread-output";
import { browserStatePathsFloor } from "./state-paths";
import { BROWSER_COMMAND, browserNamed } from "./log-prefix";
import { CLI_COMMAND_HEADER } from "@ricsam/r5d-api/command-names";
declare const __R5D_PACKAGE_VERSION__: string;
const VERSION = typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development";
const USAGE =
  "Usage: r5d-browser auth [login] [--access <list>] [--pair <token>] [--base-url https://octomerge.dev] [--config r5dctl-config] [--no-open] [--no-qr] [--device-name <name>] [--json]\n       r5d-browser auth status|logout [--base-url https://octomerge.dev] [--config r5dctl-config] [--json]\n       r5d-browser start [--base-url https://octomerge.dev] [--token credential] [--config r5dctl-config] [--profile path] [--root <path>] [--chrome-path <path>] [--open-when-needed] [--close-browser-on-exit] [--auto-update|--no-auto-update] [--keep-awake|--no-keep-awake] [--no-passkey-detection]\n       r5d-browser --config /absolute/private/browser-keeper.json\n\nConnects a dedicated, persistent Google Chrome profile on this machine to your account.\nauth login (or auth alone) signs this machine in by approving a code in the browser and saves one account credential for the server it signs in to, the same sign-in as r5dctl auth login and r5d-worker auth login: it is shared by r5dctl, a worker and the browser on this machine, and it starts no browser. It asks for Browser access, all that start needs; --access names what to ask for instead (browser, remote, remote:secrets, r5dctl, r5dctl:read, full; comma-separated or repeated). The person approving may change it. When the saved sign-in already allows what is asked, auth login says so and stops; when it allows less, approving adds the access to it in place, so r5dctl and a worker here keep working, and a running browser goes on. auth status shows whose it is and what it allows, and auth logout revokes it for all of them. No worker is needed to run the browser.\n" +
  `${PAIR_FLAG_HELP}\n` +
  `The server is --base-url, else the --config file's default server (its baseUrl), else OTTI_BASE_URL, else the default config's, else ${DEFAULT_CLIENT_ORIGIN}; ` +
  "the credential is --token/--api-key, else the --config file's sign-in for that server, else OTTI_TOKEN/OTTI_API_KEY, else the default config's (~/.config/otti/config.json). A config file keeps one sign-in per server: auth login to another server saves its sign-in beside the others, so clients for several servers run side by side on one machine, each with its --base-url. A named --config ignores the OTTI_* variables, and a saved or inherited credential is only sent to the server it was issued for.\nCtrl+C disconnects the client and leaves Chrome's tabs and windows open. Before the client has connected, it closes the Chrome that this start opened instead.\n--open-when-needed opens Chrome when an agent first opens a tab, in the background, instead of at the start. That Chrome closes after 10 minutes without tabs, and the client goes on when you quit it.\n--close-browser-on-exit also closes Chrome when the client stops.\nShut down or remove in its settings (Settings → Browser), or r5dctl account browsers shutdown or remove, stops it from anywhere as Ctrl+C does, and it exits with code 78 (a refused sign-in's), so that a service set up to honour that code doesn't start it again; its sign-in changes only as you choose.\n--no-passkey-detection keeps out of pages the script that tells agents and remote takeovers when Chrome shows a passkey prompt for a tab, which holds the tab's clicks and keys; pages can notice that script, since it wraps navigator.credentials.get and create.\nThe client updates itself: updates follow the connected environment and restart the client when the current browser action finishes; Chrome stays open. --no-auto-update turns automatic updates off and --auto-update turns them back on; the choice is saved locally for later starts. To update manually: stop the client, install the new CLI version, then run start with the same options.\nWhile agents work in this browser, the client keeps the computer from going to sleep by itself, on battery too. The screen may turn off, and closing a laptop's lid still puts most laptops to sleep. --no-keep-awake turns that off and --keep-awake back on. It is one setting of the computer, which its worker, browser and Octomerge Connect share and its settings (Settings → Browser) change as well.\n--root sets the private state base directory, by default ~/.local/share/otti-browser (an environment-specific subdirectory is added; symbolic links in the path are resolved). It does not change Chrome's HOME.\nOn Linux, Google Chrome needs a display (DISPLAY or WAYLAND_DISPLAY): on a server, run the browser's container image, which brings one, with its seccomp profile, which Chrome's sandbox needs.";

/** `r5d-browser --config <keeper.json>` starts the operator-configured keeper
 * under a supervisor; every other invocation is a person's own client, where
 * `--config` names an r5dctl configuration. */
const args = process.argv.slice(2);
const keeperMode = args.length === 2 && args[0] === "--config";

async function main() {
  if (args.includes("--version")) {
    console.log(`r5d-browser ${VERSION}`);
    return;
  }
  if (!args.length || args.includes("--help")) {
    console.log(browserNamed(USAGE));
    return;
  }
  if (keeperMode) return await startKeeper(args[1]!);
  if (args[0] === "auth") {
    dropUnreadOutput(BROWSER_COMMAND);
    // The shared sign-in: the same flow and saved credential as r5dctl's.
    await initializeCliTelemetry("r5d-browser", VERSION);
    try {
      // Its requests name the command it was started by, so refusals name the
      // commands its install has.
      await runClientAuthCommand({ client: "r5d-browser", args: args.slice(1), headers: { [CLI_COMMAND_HEADER]: BROWSER_COMMAND } });
    } catch (error) {
      if (!(error instanceof CliValidationError || error instanceof ClientConnectionError || error instanceof ClientLoginError)) throw error;
      console.error(browserNamed(error.message));
      process.exitCode = 1;
    }
    return;
  }
  const { command, options } = parseBrowserArgs(args);
  if (command === "version") {
    console.log(`r5d-browser ${VERSION}`);
    return;
  }
  if (command === "help") {
    console.log(browserNamed(USAGE));
    return;
  }
  // Before anything is read, created or sent: a machine that cannot run the
  // browser hears that first, and nothing else. On Windows the checks
  // ask Windows itself (windows-native.ts), whose addresses an older Bun
  // doesn't take.
  const older = process.platform === "win32" ? olderBun(BROWSER_COMMAND, WORKER_MINIMUM_BUN) : null;
  if (older) throw new BrowserSettingError(older);
  await loadWindowsNative();
  assertSupportedPlatform();
  const { origin } = personalBrowserConnection(options);
  await initializeCliTelemetry("r5d-browser", VERSION, origin);
  const root = personalBrowserStateDirectory(origin, options.rootPath);
  await runUpdatingClient({
    kind: "r5d-browser",
    version: VERSION,
    enabled: options.autoUpdate,
    root,
    statePathsFloor: browserStatePathsFloor(options, root),
    // A client the launcher started may be an update's restart, which never
    // restarts a Chrome left over from an earlier macOS window server
    // (personal-main.ts, startedByUpdateRestart).
    start: (updates, { launched }) => startPersonalBrowser(options, VERSION, updates, { launched }),
  });
}

async function startKeeper(configPath: string) {
  if (!configPath.startsWith("/")) throw new Error("An absolute private browser keeper configuration is required");
  await initializeCliTelemetry("r5d-browser", VERSION);
  const service = await startConfiguredBrowserKeeper(configPath);
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void service.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}

void main().catch(async (error) => {
  reportCliError(error, "browser_startup_failed");
  await flushCliTelemetry();
  // The operator keeper's output can reach shared logs: no paths, configuration
  // or browser output there. Everyone else is starting a browser at a terminal
  // and is told the cause.
  if (keeperMode) console.error("Browser keeper startup failed; check private configuration and exclusive ownership");
  else if (error instanceof CliValidationError) console.error(`${browserNamed(error.message)}\nRun ${BROWSER_COMMAND} --help for usage.`);
  // A client that connected fails only while it stops, for example when Chrome does not close.
  else console.error(`Browser ${personalBrowserConnected() ? "shutdown" : "startup"} failed: ${browserNamed(failureText(error))}`);
  // A missing or refused credential has its own code, so a service that
  // restarts a failed browser leaves it stopped until someone signs in;
  // so does the browser's state in two places, which only the person who
  // runs it can sort out.
  process.exitCode = error instanceof ClientCredentialError || error instanceof BrowserSettingError || error instanceof NotPrivateError ? CLIENT_CREDENTIAL_EXIT_CODE : 1;
});

/** The message says what to do; a programming error also carries its stack for a bug report. */
function failureText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if ((error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError) && error.stack) return error.stack;
  return error.message || error.name;
}
