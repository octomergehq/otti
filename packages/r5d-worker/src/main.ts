#!/usr/bin/env bun
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CliValidationError, initializeCliTelemetry, reportCliError, flushCliTelemetry } from "@ricsam/r5d-api/telemetry-node";
import { CLIENT_CREDENTIAL_EXIT_CODE, ClientConnectionError, ClientCredentialError, DEFAULT_CLIENT_ORIGIN } from "@ricsam/r5d-api/client-connection";
import { ClientLoginError, ENROLL_FLAG_HELP, PAIR_FLAG_HELP, runClientAuthCommand } from "@ricsam/r5d-api/client-login";
import { parsePersonalWorkerOptions, personalWorkerStateDirectory, PersonalWorkerStopped, startPersonalWorker, WorkerRemoved, type PersonalWorkerOptions } from "./personal/client";
import { endLeftRuns } from "./personal/left-keepers";
import { WorkerSettingError } from "./personal/state-paths";
import { MOVE_USAGE, runWorkerMove, workerStatePathsFloor } from "./personal/state-move";
import { ClientAlreadyRunningError, installClientRelease, onStopSignals, runUpdatingClient, type ClientUpdater } from "@ricsam/r5d-api/client-update";
import { isDiskFailure } from "./runtime/store-problem";
import { gitStartupWarning } from "./runtime/workspace/git-version";
import { terminalsUnavailableReason } from "./runtime/pty-support";
import { BUN_TOO_OLD_EXIT_CODE, openLifeVestLink, RUNS_KEPT_EXIT_CODE, START_DECLINED_EXIT_CODE, type LifeVestLink } from "./life-vest/link";
import { WORKER_FOLDER_IN_USE_CODE } from "./runtime/workspace/deleted-root";
import { WORKSPACE_LOCK_UNVERIFIED_CODE, WorkspaceLockDeclined } from "./runtime/workspace/lock";
import { WorkspaceError } from "./runtime/workspace/contracts";
import { BUN_TOO_OLD_CODE, bunStartupRefusal } from "./personal/bun-version";
import { armSelfResume } from "./life-vest/self-resume";
import { LifeVestBusy, runLifeVest } from "./life-vest/supervisor";
import { stopSignalOrigin } from "./life-vest/stop-origin";
import { LOG_TIMESTAMPS_VARIABLE, stampLogLines, type LogTimestamps } from "./log-timestamps";
import { WORKER_COMMAND, WORKER_LOG, workerNamed } from "./log-prefix";
import { currentClientLaunch } from "@ricsam/r5d-api/client-launch";
import { NotPrivateError } from "@ricsam/r5d-api/private-access";
import { loadWindowsNative } from "@ricsam/r5d-api/windows-native";
import { dropUnreadOutput } from "@ricsam/r5d-api/unread-output";
import { CLI_COMMAND_HEADER, installedCommandNames, withCommandNames } from "@ricsam/r5d-api/command-names";
import type { WorkerRemovalReport } from "@ricsam/r5d-api/worker-removal";
declare const __R5D_PACKAGE_VERSION__: string;
/** Refusals of a start whose message says what to do: the workspace lock's,
 * and a Bun older than the worker's minimum (personal/bun-version.ts). */
const EXPLAINED_START_REFUSALS = new Set(["authority_busy", WORKSPACE_LOCK_UNVERIFIED_CODE, WORKER_FOLDER_IN_USE_CODE, BUN_TOO_OLD_CODE]);
/** This release's terminal helper, which an update compares the next release's terminals with. */
const PTY_HOST = fileURLToPath(new URL("./runtime/pty-host.mjs", import.meta.url));
/** How long the process may take to end by itself, once it has stopped or its start has failed. */
const EXIT_MS = 5_000;
/** How often a worker that another process replaced says again why it serves nothing. */
const SUPERSEDED_REMINDER_MS = 30 * 60_000;
const USAGE =
  "Usage: r5d-worker auth [login] [--remote [--secrets]] [--access <list>] [--pair <token>] [--base-url <url>] [--config <r5dctl-config>] [--no-open] [--no-qr] [--device-name <name>] [--json]\n       r5d-worker auth start [--remote [--secrets]] [--access <list>] [--base-url <url>] [--config <r5dctl-config>] [--no-open] [--no-qr] [--device-name <name>] [--json]\n       r5d-worker auth finish [requestId] [--base-url <url>] [--config <r5dctl-config>] [--json]\n       r5d-worker auth --enroll <token> [--base-url <url>] [--config <r5dctl-config>] [--device-name <name>] [--json]\n       r5d-worker auth status|logout [--base-url <url>] [--config <r5dctl-config>] [--json]\n       r5d-worker start --label <label> [--root <dir>] [--base-url <url>] [--config <r5dctl-config>] [--token <credential>] [--initial-sync merge|reset] [--shell bash|zsh|sh|pwsh|powershell|cmd|<path>] [--description <text>] [--auto-update|--no-auto-update] [--keep-awake|--no-keep-awake] [--archive-workspace-lock]\n       r5d-worker start --remote --label <label> [--cwd <dir>] [the same options except --initial-sync and --archive-workspace-lock]\n       r5d-worker move --to <dir> [--root <dir>] [--dry-run]\n\nConnects this machine to your account as a worker or, with --remote, as a remote.\nauth login (or auth alone) signs this machine in by approving a code in the browser and saves one account credential for the server it signs in to, the same sign-in as r5dctl auth login and r5d-browser auth login: it is shared by r5dctl, the worker and the browser on this machine, and it starts no worker. auth start and auth finish [requestId] split that approval into two non-blocking steps for SSH and scripts: auth start stores the secret device code locally in a 0600 pending-auth file beside the config and exits immediately printing only the approval URL and code; auth finish polls until approved, saves the credential, and deletes the pending entry. It asks for Full access, which a worker with a workspace needs; --remote asks for Remote, enough for start --remote, and --remote --secrets for Remote with secrets, whose remote's commands get your secrets (your environment variables and secret files, your projects' variables, GitHub token, git keys and identity) but never the agent credential, so r5dctl doesn't work in them; --access names what to ask for instead (browser, remote, remote:secrets, r5dctl, r5dctl:read, full; comma-separated or repeated). The person approving may change it. When the saved sign-in already allows what is asked, auth login says so and stops; when it allows less, approving adds the access to it in place, so r5dctl and the browser here keep working. auth status shows whose it is and what it allows, and auth logout revokes it for all of them.\n" +
  `${PAIR_FLAG_HELP}\n${ENROLL_FLAG_HELP}\n` +
  `The server is --base-url, else the --config file's default server (its baseUrl), else OTTI_BASE_URL, else the default config's, else ${DEFAULT_CLIENT_ORIGIN}; ` +
  "the credential is --token, else the --config file's sign-in for that server, else OTTI_TOKEN, else the default config's (~/.config/otti/config.json). A config file keeps one sign-in per server: auth login to another server saves its sign-in beside the others, so clients for several servers run side by side on one machine, each with its --base-url. A named --config ignores the OTTI_* variables, and a saved or inherited credential is only sent to the server it was issued for.\nState lives under --root, else OTTI_WORKER_ROOT, else ~/.local/share/otti. A root is used at its real path, links followed, and so is the link a merge (move --to <another worker root>) leaves at a worker's state in its old root; a root inside another worker's root or an agent's workspace is refused. A start that sets R5D_WORKER_ROOT, the variable's earlier name, without --root or OTTI_WORKER_ROOT is refused with exit code 78: rename it.\nmove --to <dir> moves what this machine keeps under the clients' earlier names, with every client of the machine stopped: the worker root, the state of its stopped workers with what is beside it (such as a --config file), to <dir>, which must not exist, or be an empty directory of yours or a worker root of yours to merge into, on the same file system and mount, leaving a link at the old path; the sign-in to ~/.config/otti; the browser's state to ~/.local/share/otti-browser, with a link at the old path. Each installation's directories take the names new state uses, with a link at each old name, and the worker's records of its paths are repaired. Keep the services from starting until the move is done (systemctl disable --now). It refuses, changing nothing, and names everything in the way at once: a client of the machine, a worker, life vest, keeper, browser, the Chrome a browser opened (Ctrl+C on the browser leaves it open) or another move of a state that runs, a launcher installed here from a release that doesn't know these paths (it says what to install), a state whose automatic updates selected a release that doesn't know moves, or, when the sign-in moves, a browser's state whose release would find no sign-in at ~/.config/otti; a leftover state is named with the mv that sets it aside. --dry-run shows what it would do; running it again finishes a move that stopped part way, which a start refuses until then; --to <the old path>, where a move or a merge left its links, moves everything back. It prints the lines of the service files here that name an old path and what each becomes (a systemd unit's --root, --config and WorkingDirectory=, a LaunchAgent's ProgramArguments and WorkingDirectory). move --help says more.\n--initial-sync says what this start does with changes made in the checkouts while the worker was stopped: merge (the default) merges them with the server's copy; reset deletes every project checkout, like rm -rf, and copies it afresh from the server, so unpublished changes and ignored files such as node_modules/ and .env are deleted and no backup is kept. Automatic update restarts merge.\nTerminals and agent commands run in your login shell when it is bash or zsh (otherwise bash, then sh); --shell chooses another. On Windows they run in Git Bash, which Git for Windows installs; --shell pwsh, powershell or cmd (or the path of pwsh.exe, powershell.exe or cmd.exe) runs them in PowerShell 7, Windows PowerShell or cmd instead, and a remote then needs no Git for Windows. A request may name any shell the machine has.\n--remote connects this machine as a remote: it runs agents' commands and file tools and the Shell page's terminals, but holds no workspace (no checkouts, nothing synchronized). Agents keep their conversation on its worker and run things here with the shell and file tools' worker parameter. Commands, terminals and relative paths start in --cwd, else the home directory. What its shells and terminals receive of your secrets follows its sign-in: with Full access, what a worker's do, the agent credential included; with Remote with secrets (auth --remote --secrets), your account and project environment, secret files, GitHub token, git keys and identity, but not the agent credential; with Remote alone, none of them: the remote is restricted.\nOn Windows a worker with a workspace needs Git for Windows, and its checkouts are as that Git keeps them: a file becomes executable with git add --chmod=+x, and a symbolic link is a small file that holds its target. Files whose names Windows can't hold (such as a:b or nul) stay with your other workers, and a file that another program keeps open is synchronized once it is closed.\n--description says what the machine is for, in one line of at most 200 characters; agents read it when they choose a worker, and every worker list shows it. The server keeps it: later starts without the option keep it, Settings → Workers edits it, and a start with a different --description replaces it.\nA started worker updates itself. --no-auto-update turns automatic updates off and --auto-update turns them back on; the choice is saved locally for later starts. Updates follow the connected environment: once an update is ready the worker holds new shells and workspace operations back, finishes the workspace operations already running, then restarts into it; running shells and terminals keep running and move to the updated worker.\nWhile agents work on this computer (one of their commands or terminals runs, or a chat here is in the middle of a step), the worker keeps it from going to sleep by itself, on battery too. The screen may turn off, and closing a laptop's lid still puts most laptops to sleep. --no-keep-awake turns that off and --keep-awake back on. It is one setting of the computer, which its worker, browser and Octomerge Connect share and its settings (Settings → Workers) change as well.\nstart runs the worker under its life vest, a second process that keeps it up without anyone logging in to the machine: it resumes the worker when a signal stops it (kill -STOP, even of every process of the user: on Linux the life vest resumes itself too), with the other processes of the user that the same stop froze; it starts the worker again when it exits or hangs (a hung worker is stopped, and killed after 2 minutes); and it updates with the worker. Ctrl+C, SIGTERM or a hangup stop both and end the commands and terminals the worker runs, also when the worker is down just then and waits to be started again; a sign-in the server refuses ends both with exit code 78. On Windows no process is ever stopped, so the life vest only starts the worker again after it exits or hangs; Ctrl+C in its window or closing the window stops both, and a window that closes while a command runs stops the worker within seconds, its keeper finishing the command's stop by itself. Shut down or remove in its settings (Settings → Workers) stops it from anywhere: it publishes what it can, stops and exits with code 78, and its sign-in changes only as you choose there.\nA worker with a workspace holds its workspace's lock while it runs, and every stop releases it. One that crashed, was killed or lost its machine leaves the lock: the next start moves it aside (sync-lock-archived-<time> beside it) once the process that took it provably no longer runs, and carries on with the runs and checkouts that process left; a process that still runs is named, and the start waits for it. A lock that cannot tell (an older release's) is asked about when start runs in a terminal, and --archive-workspace-lock moves it aside where nobody can answer (systemd, a container); keeping it ends start with exit code 79.\nEach line start writes begins with its time in UTC (2026-11-07T17:00:00.123Z [r5d-worker] …), except where the output goes to the systemd journal or, in a container, to the container's log, which record it themselves. OTTI_LOG_TIMESTAMPS=on stamps every line, off none.";
async function main() {
const args = process.argv.slice(2);
// `start` ends when nobody reads its log any more, unlike the commands that end by themselves (dropUnreadOutput).
if (args[0] !== "start") dropUnreadOutput(WORKER_COMMAND);
// On Windows the checks of private files (the sign-in's configuration among
// them, read before anything else) and of processes ask Windows itself.
await loadWindowsNative();
if (args.includes("--version")) {
  console.log(`r5d-worker ${typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development"}`);
} else if ((args[0] === "move" && (args.includes("--help") || args.includes("-h"))) || (args[0] === "help" && args[1] === "move")) {
  // The move's own usage, with its exit codes.
  console.log(withCommandNames(MOVE_USAGE, installedCommandNames(currentClientLaunch("r5d-worker"))));
} else if (!args.length || args.includes("--help") || args[0] === "help") {
  console.log(withCommandNames(USAGE, installedCommandNames(currentClientLaunch("r5d-worker"))));
} else if (args[0] === "auth") {
  // The shared sign-in: the same flow and saved credential as r5dctl's.
  await initializeCliTelemetry("r5d-worker", typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development");
  try {
    // Its requests name the command it was started by, so refusals name the
    // commands its install has.
    await runClientAuthCommand({ client: "r5d-worker", args: args.slice(1), headers: { [CLI_COMMAND_HEADER]: WORKER_COMMAND } });
  } catch (error) {
    if (!(error instanceof CliValidationError || error instanceof ClientConnectionError || error instanceof ClientLoginError)) throw error;
    console.error(workerNamed(error.message));
    process.exitCode = 1;
  }
} else if (args[0] === "start") {
  // Each line of the log carries its time, from the first one on, in
  // every process start runs: this one, the life vest and the worker.
  const logTimestamps = stampLogLines();
  // On Windows an older Bun can't even read the sign-in (its FFI takes no
  // address that Windows gives), so it is refused before that.
  const refusal = process.platform === "win32" ? bunStartupRefusal() : null;
  if (refusal) throw new WorkerSettingError(refusal.message);
  const options = parsePersonalWorkerOptions(args.slice(1));
  const version = typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development";
  await initializeCliTelemetry("r5d-worker", version, options.baseUrl);
  // Every start runs its worker under a life vest: the process a
  // person or a service starts (after the updating launcher) is the life
  // vest, which runs this command again as its worker, naming its directory
  // in OTTI_LIFE_VEST. That worker writes its heartbeat there.
  const lifeVest = openLifeVestLink();
  // The life vest and its launcher come back from a stop by a kernel timer.
  const selfResume = lifeVest ? null : await armSelfResume();
  const stateDirectory = personalWorkerStateDirectory(options);
  try {
    await runUpdatingClient({
      kind: "r5d-worker",
      version,
      enabled: options.autoUpdate,
      root: stateDirectory,
      // While this state or config has a name only releases that know moves
      // know, an update never goes to an earlier release (a switch-back's),
      // which would not find it.
      statePathsFloor: workerStatePathsFloor({ stateDirectory, root: options.root, rootGiven: options.rootGiven, stateLink: options.stateLink, configUsesNewName: options.configUsesNewName }),
      // An update never takes this worker's terminals.
      install: (store, release, signal, registry) => installClientRelease(store, release, signal, registry, { currentPtyHost: PTY_HOST }),
      start: lifeVest
        ? (updates) => runWorker(options, version, updates, lifeVest, logTimestamps)
        : async (_updates, { launched }) => {
            const outcome = await runLifeVest({
              args: args.slice(1),
              stateDirectory,
              version,
              entrypoint: path.resolve(process.argv[1]!),
              launched,
              selfResume: selfResume!,
              role: options.remote ? "remote" : "worker",
            });
            if (outcome === "restart") return "restart";
            process.exitCode = outcome;
          },
      // Between two releases at an update no life vest hears a stop.
      endMissedStop: () => endLeftRuns(stateDirectory, options.remote ? "remote" : "worker", (line) => console.error(`${WORKER_LOG} ${line}`)),
    });
  } catch (error) {
    if (!(error instanceof LifeVestBusy)) throw error;
    console.error(`[otti-life-vest] ${error.message}`);
    process.exitCode = 1;
  }
} else if (args[0] === "move") {
  // Moves a stopped worker's root: no launcher, life vest or registration,
  // and nothing is sent anywhere.
  process.exitCode = await runWorkerMove(args.slice(1), { version: typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development" });
} else {
  console.error(`Unknown command: ${args[0]}\n\n${withCommandNames(USAGE, installedCommandNames(currentClientLaunch("r5d-worker")))}`);
  process.exitCode = 1;
}

}

/** The worker itself, which its life vest runs (`start` with OTTI_LIFE_VEST). */
async function runWorker(options: PersonalWorkerOptions, version: string, updates: ClientUpdater, lifeVest: LifeVestLink, logTimestamps: LogTimestamps): Promise<"restart" | void> {
  if (logTimestamps.invalid !== null)
    console.error(
      `${WORKER_LOG} Warning: ${LOG_TIMESTAMPS_VARIABLE}=${JSON.stringify(logTimestamps.invalid)} is none of on, off and auto, so auto applies: each line carries its time unless the journal or a container's log records it`,
    );
  let stopped = false;
  let stop!: () => void;
  // The stop reaches the start too: it cancels the start's waits,
  // which then closes what it opened.
  const stopRequest = new AbortController();
  const stopping = new Promise<void>((resolve) => {
    stop = () => {
      stopped = true;
      stopRequest.abort();
      resolve();
    };
  });
  // Closing the worker's Terminal window stops it like Ctrl+C, so its
  // workspace lock is released instead of kept as after a crash. The log says
  // who asked: its life vest, whose own line says why, or what this
  // process can tell of the signal's sender (systemd's job and the command
  // that asked for it, its terminal). The stop does not wait for it.
  // On Windows that hangup is the console closing (its window's X, a
  // sign-out), which ends the process about 5 s later: the close reports the
  // stop in time (`consoleClosed`, personal/client.ts), and the process then
  // exits by itself (`exitIfConsoleClosed`).
  let stopLogged = false;
  let consoleClosedAt: number | null = null;
  let consoleClosing!: (at: number) => void;
  const consoleClosed = new Promise<number>((resolve) => {
    consoleClosing = resolve;
  });
  /** After an orderly stop for a console that closed, what still closes (the
   * keeper's stop of a command that outlives Ctrl+Break: the keeper has no
   * console and finishes it alone) must not keep this process alive until
   * Windows ends it, which it would with 58 (STATUS_CONTROL_C_EXIT) instead of
   * the exit code of an orderly stop that its life vest goes by. */
  const exitIfConsoleClosed = () => {
    if (consoleClosedAt !== null) process.exit();
  };
  /** The end of its removal from the account, or of its shutdown, once
   * its close reported what became of its files: the exit code of a refused
   * sign-in, so that neither its life vest nor a service manager set up to
   * honour it (systemd's RestartPreventExitStatus=78) starts it again. A
   * service that restarts it on any exit (launchd's KeepAlive, a container's
   * restart policy) does, and it connects again if its sign-in still allows
   * it. */
  const removed = (report: WorkerRemovalReport, shutdown: boolean) => {
    const files =
      report.files === "deleted" ? `its files in ${report.directory} are deleted, and it stays stopped`
      : report.files === "partial" ? `${report.leftover} is left of its files${report.detail ? ` (${report.detail})` : ""}, for you to delete; it stays stopped`
      : `its files stay in ${report.directory}, and it stays stopped`;
    console.error(
      shutdown
        ? `${WORKER_LOG} Shut down: ${files}. Run ${WORKER_COMMAND} start to connect it again. A service that restarts it on any exit (launchd, a container's restart policy) starts it again, and it connects if its sign-in still allows it.`
        : `${WORKER_LOG} Removed: ${files}. A service that starts it (systemd, launchd) should go too: otherwise it starts again, and connects again if its sign-in still allows it.`,
    );
    process.exitCode = CLIENT_CREDENTIAL_EXIT_CODE;
  };
  const stopSignals = onStopSignals((signal) => {
    if (process.platform === "win32" && signal === "SIGHUP") consoleClosing((consoleClosedAt ??= Date.now()));
    if (!stopLogged) {
      stopLogged = true;
      const sent = lifeVest.stopRequest(signal);
      if (sent) console.error(`${WORKER_LOG} stopping on ${signal} from its life vest (PID ${sent.pid}), ${sent.reason === "hung" ? "which found it hung" : "which logs why"}`);
      else void stopSignalOrigin(signal).then((origin) => console.error(`${WORKER_LOG} stopping on ${signal}: ${origin}`));
    }
    stop();
  });
  try {
    let runtime: Awaited<ReturnType<typeof startPersonalWorker>>;
    try {
      runtime = await startPersonalWorker(options, version, updates, stopRequest.signal, lifeVest);
    } catch (error) {
      // The person starting it kept a workspace lock its start asked about:
      // nothing registered, and the life vest stops too.
      if (error instanceof WorkspaceLockDeclined) {
        console.error(`${WORKER_LOG} ${error.message}`);
        process.exitCode = START_DECLINED_EXIT_CODE;
        return;
      }
      // Removed from the account, and its last run was stopped before it
      // finished: this start finished it instead.
      if (error instanceof WorkerRemoved) {
        console.error(`${WORKER_LOG} ${workerNamed(error.message)}`);
        process.exitCode = CLIENT_CREDENTIAL_EXIT_CODE;
        return;
      }
      // Stopped while it started: what it opened is closed and its locks
      // are released, like any stop, so the process ends with 0.
      if (!(error instanceof PersonalWorkerStopped)) throw error;
      console.error(`${WORKER_LOG} stopped while starting`);
      return;
    }
    console.log(`${options.remote ? "Remote" : "Worker"} connected: ${runtime.resourceId} (${version})`);
    // What a remote receives follows its sign-in.
    if (runtime.remoteAccess === "restricted")
      console.log(
        workerNamed(
          "This remote is restricted: its sign-in gives it none of your secrets, so its shells and terminals get no account or project environment, GitHub token, git keys, git identity or agent credential. To give it your secrets, run r5d-worker auth --remote --secrets here and approve With your secrets.",
        ),
      );
    else if (runtime.remoteAccess === "secrets")
      console.log(
        workerNamed(
          "This remote's sign-in gives it your secrets: its shells and terminals get your account and project environment, secret files, GitHub token, git keys and identity, but not the agent credential, so r5dctl doesn't work in them. To take them away, narrow the sign-in to Remote under Settings → CLI & API.",
        ),
      );
    else if (runtime.remoteAccess === "full")
      console.log("This remote's sign-in has Full access, so its shells receive the conversation's credentials, as on a worker, the agent credential included. On a machine you do not trust, narrow the sign-in under Settings → CLI & API: to Remote with secrets, or to Remote for none of them.");
    // Without node-pty's binary for this machine there are no terminals: say why now.
    if (!runtime.keeper.terminals) console.error(`${WORKER_LOG} ${terminalsUnavailableReason()}`);
    // A Git too old to merge the workspace is named now, not first by a
    // failed merge. A remote holds no workspace.
    if (!options.remote) void gitStartupWarning().then((warning) => warning && console.error(`${WORKER_LOG} Warning: ${workerNamed(warning)}`));
    const outcome = await Promise.race([
      stopping.then(() => null),
      runtime.updateReady,
      runtime.credentialRefused.then(() => "credential-refused" as const),
      runtime.superseded.then(() => "superseded" as const),
      runtime.removalReady.then((removal) => ({ removal })),
    ]);
    if (outcome !== null && typeof outcome === "object" && "removal" in outcome) {
      // Removed from the account, or shut down from it: the server holds
      // its answer. It stops like a user stop, deletes its data directory
      // when asked and reports what became of it, and stays stopped.
      const subject = options.remote ? "remote" : "worker";
      console.error(
        outcome.removal.shutdown
          ? `${WORKER_LOG} Shut down from your account: this ${subject} stops; its files stay in ${runtime.root}`
          : `${WORKER_LOG} Removed from your account: this ${subject} stops for good${outcome.removal.deleteFiles ? ` and deletes its files in ${runtime.root}` : `; its files stay in ${runtime.root}`}`,
      );
      const report = await runtime.close({ consoleClosed });
      if (report) removed(report, outcome.removal.shutdown);
      process.exitCode = CLIENT_CREDENTIAL_EXIT_CODE;
      exitIfConsoleClosed();
      return;
    }
    if (outcome === "credential-refused") {
      // Revoked by auth logout elsewhere or in Settings, or narrowed
      // to less than this start needs: stop like a user stop, so
      // the next start, after signing in, takes the keeper's lock. Its own
      // exit code tells a service manager not to start it again.
      const report = await runtime.close({ consoleClosed });
      if (report) removed(report, runtime.acknowledgedRemoval()?.shutdown === true);
      process.exitCode = CLIENT_CREDENTIAL_EXIT_CODE;
      exitIfConsoleClosed();
      return;
    }
    if (outcome === "superseded") {
      // Another process registered as this worker after this one. This
      // one stops like a user stop, except that its keeper keeps what it runs
      // for the next worker started here, and then waits to be stopped: an
      // exit would make the life vest or a service manager start it again,
      // and that start would take the worker from the other process, which
      // would then do the same. The reminder also keeps the process alive.
      await runtime.close({ keepRuns: true });
      const since = new Date().toISOString();
      console.error(`${WORKER_LOG} Stopped serving this worker; its keeper keeps the processes it ran for the next worker started here. Waiting to be stopped.`);
      const reminder = setInterval(
        () => console.error(`${WORKER_LOG} Not serving this worker since ${since}: another ${WORKER_COMMAND} process took it over. Stop one of the two; starting this one again takes the worker back.`),
        SUPERSEDED_REMINDER_MS,
      );
      try {
        await stopping;
      } finally {
        clearInterval(reminder);
      }
      process.exitCode = RUNS_KEPT_EXIT_CODE;
      return;
    }
    const update = outcome;
    // An update that the new release's worker can adopt leaves every
    // running shell and terminal with the keeper process; a user
    // stop ends them as before, and gives the label up. An update
    // restarts this same identity, which keeps it.
    const report = await runtime.close(update && !stopped ? { handover: update.handover, update: true } : { consoleClosed });
    // A removal or shutdown the server acknowledged while the worker stopped: it stays stopped too.
    if (report) {
      removed(report, runtime.acknowledgedRemoval()?.shutdown === true);
      exitIfConsoleClosed();
      return;
    }
    if (update && !stopped) {
      updates.activate();
      return "restart";
    }
    exitIfConsoleClosed();
  } finally {
    stopSignals();
  }
}
/** Whatever is still open, such as an error report without an answer, the process ends: whoever stopped it waits for
 * that, and its life vest starts the worker again only then. */
const endSoon = () => void setTimeout(() => process.exit(process.exitCode), EXIT_MS).unref();
void main().then(endSoon, async error => {
  reportCliError(error, "worker_startup_failed");
  await flushCliTelemetry();
  // A refused connection explains itself; a stack trace would bury the fix.
  // So does a workspace lock that refuses the start: it names its
  // process, or what to do about a lock that cannot tell; and another start
  // that runs with the same state; and a Bun too old to run the worker.
  if (error instanceof ClientConnectionError || error instanceof ClientAlreadyRunningError || error instanceof NotPrivateError) console.error(`Worker startup failed: ${workerNamed(error.message)}`);
  else if (error instanceof WorkspaceError && EXPLAINED_START_REFUSALS.has(error.code)) console.error(`Worker startup failed (${error.code}): ${workerNamed(error.message)}`);
  // One line a start on a full disk, which its life vest or service repeats.
  else if (isDiskFailure(error)) console.error(`Worker startup failed: its disk takes no files (${(error as Error).message})`);
  else console.error("Worker startup failed", error);
  // A missing or refused credential has its own code, so a service that
  // restarts a failed worker leaves it stopped until someone signs in;
  // so has a setting only the person starting it can change. A Bun too old
  // has one its life vest stops on, instead of starting it again (link.ts).
  process.exitCode =
    error instanceof ClientCredentialError || error instanceof WorkerSettingError || error instanceof NotPrivateError ? CLIENT_CREDENTIAL_EXIT_CODE
    : error instanceof WorkspaceError && error.code === BUN_TOO_OLD_CODE ? BUN_TOO_OLD_EXIT_CODE
    : 1;
  endSoon();
});
