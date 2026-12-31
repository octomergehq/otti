import { execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FRONT_DOOR_OF, FRONT_DOOR_PACKAGES, isFrontDoorCommand, type FrontDoorCommand } from "./command-names";
import { olderBun } from "./bun-version";
import { WORKER_MINIMUM_BUN, WORKER_MINIMUM_BUN_TEXT } from "./worker-state";

/**
 * How an r5d client process was started, and the command that starts
 * it the same way again.
 *
 * Settings and the docs install the clients with Bun's global install, then
 * run the installed commands. A client can also run from npx's cache,
 * `<npm cache>/_npx/<hash>/node_modules`, as earlier releases of Settings
 * showed it: `npx --registry https://npm.r5d.dev
 * @ricsam/r5d-worker@<version> start`. The worker and the browser report how
 * they run (their typed identity's `launch`), so Settings offers a worker npx
 * started no Update CLIs, a global install it would not run, and says to
 * install the CLIs and start the installed one instead; and their sign-in
 * hints name npx for them, with the registry npx used and the client's own
 * version, so a hint works where the client runs. They also report who
 * installed the command their PATH runs (`globalInstaller`), so that a manual
 * update and Update CLIs install the same way.
 *
 * This module runs under Node as well as Bun, without dependencies:
 * r5d-worker's and r5d-browser's bin is a Node launcher (`launchClient`):
 * Bun's and npm's global installs and npx start a bin as its first line names
 * it, and the clients run on Bun, which the launcher finds or says how to
 * install.
 */

/** Only set in a published build: every package of a release has its version. */
declare const __R5D_PACKAGE_VERSION__: string;
const VERSION = typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development";

export type LaunchedClient = "r5d-worker" | "r5d-browser" | "r5dctl";
const packageOf = (client: LaunchedClient) => `@ricsam/${client}`;

/** `npx` when npx ran the client from its cache, with the registry it installed
 * it from (null: npm's default registry); `package` for any other copy: a
 * global install with npm or Bun, a project dependency, a checkout.
 * `installer` is who installed the client's command on PATH, when known
 * (`globalInstaller`). `command` is the front door that started the client
 * (`otti`, `otti-worker`, `otti-browser`), absent when
 * it was started by its own command: an install from before the front doors.
 * `launcherVersion` is the release of the launcher that recorded the launch,
 * absent when that launcher is from before launch records named it. */
export type ClientLaunch = { method: "npx" | "package"; registry: string | null; installer?: ClientInstaller; command?: FrontDoorCommand; launcherVersion?: string };

/** The command a client answers to: the front door that started it, else its own. */
export function clientCommandName(client: LaunchedClient, launch: Pick<ClientLaunch, "command"> = currentClientLaunch(client)): string {
  return launch.command ?? client;
}

/** Who installed a client's command: Bun's global install (`bun install
 * --global`, whose commands are in the directory `bun pm bin -g` names) or
 * npm's (`npm install -g`, in `<prefix>/lib/node_modules`). */
export type ClientInstaller = "bun" | "npm";

/** The launch the launcher saw, for the client process it starts and that
 * process's update restarts: JSON with the package it describes, the
 * launcher's own release and, when a front door started the client, its
 * command. The worker gives it to none of the processes it starts for agents
 * (host-environment.ts), and neither did any release before the front doors,
 * so their command never reaches an agent's shell. A client's `--version`
 * never reads it: updates check the working package's own answer, with the
 * running client's environment. */
export const CLIENT_LAUNCH_VARIABLE = "OTTI_CLIENT_LAUNCH";
/** The launch record's earlier name, which a launcher sets beside
 * CLIENT_LAUNCH_VARIABLE (`LAUNCH_RECORD`). */
export const EARLIER_CLIENT_LAUNCH_VARIABLE = "R5D_CLIENT_LAUNCH";

/**
 * A variable a launcher passes to the client process it starts, by its name
 * and its earlier one: the launch record (`LAUNCH_RECORD`), the update store
 * the launcher's child runs from (`CLIENT_UPDATE_CHILD_VARIABLE`,
 * client-update.ts) and a worker's life vest (`LIFE_VEST_VARIABLE`). A
 * launcher sets both names (`launchVariableValues`): it may start a release
 * from before the names, which reads only the earlier one. A client reads the
 * name first, else the earlier one (`readLaunchVariable`), which a launcher
 * installed before sets alone.
 */
export type LaunchVariable = { readonly name: string; readonly earlier: string };
export const LAUNCH_RECORD: LaunchVariable = Object.freeze({ name: CLIENT_LAUNCH_VARIABLE, earlier: EARLIER_CLIENT_LAUNCH_VARIABLE });
/** The update store a launcher's child runs from (`runUpdatingClient`). */
export const CLIENT_UPDATE_CHILD_VARIABLE: LaunchVariable = Object.freeze({ name: "OTTI_CLIENT_UPDATE_CHILD", earlier: "R5D_CLIENT_UPDATE_CHILD" });
/** The directory a worker's life vest shares with the worker it runs. */
export const LIFE_VEST_VARIABLE: LaunchVariable = Object.freeze({ name: "OTTI_LIFE_VEST", earlier: "R5D_LIFE_VEST" });
/** Every name of the variables launchers pass, and `R5D_CLIENT_UPDATE_RESTARTED`,
 * which launchers installed from an older release set on a client they start
 * again after an update's restart (no client reads it). The worker keeps them
 * all from agents' shells (host-environment.ts). */
export const LAUNCHER_VARIABLE_NAMES: readonly string[] = Object.freeze([
  ...[LAUNCH_RECORD, CLIENT_UPDATE_CHILD_VARIABLE, LIFE_VEST_VARIABLE].flatMap((variable) => [variable.name, variable.earlier]),
  "R5D_CLIENT_UPDATE_RESTARTED",
]);

/** `variable`'s value in `env`: by its name, else by its earlier one; undefined when neither is set. */
export function readLaunchVariable(env: Record<string, string | undefined>, variable: LaunchVariable): string | undefined {
  return env[variable.name] || env[variable.earlier] || undefined;
}

/** `variable` set to `value` under both of its names, for a process a launcher starts. */
export function launchVariableValues(variable: LaunchVariable, value: string): Record<string, string> {
  return { [variable.name]: value, [variable.earlier]: value };
}

/**
 * An npm registry a client may install from: an absolute https URL
 * without credentials, query or fragment (plain http only on a loopback host,
 * for development), normalized without a trailing slash, such as
 * `https://npm.octomerge.dev`. Null for anything else. The server validates its
 * installation's registry with this, and a client the registry its server
 * names or npx used.
 */
export function clientPackageRegistry(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 500) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Whether `file` (a real path) is inside `packageName` in npx's cache. */
export function inNpxCache(file: string, packageName: string): boolean {
  const name = packageName.split("/").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]");
  return new RegExp(`[\\\\/]_npx[\\\\/][0-9a-f]+[\\\\/]node_modules[\\\\/]${name}[\\\\/]`).test(file);
}

/** The launch of a client whose files include `file`: npx when it lies in
 * npx's cache, as the working package or as the front door `command` that
 * started it (npx installs both). npm exports the registry it uses to the
 * commands it runs (`npm_config_registry`), so that is the one npx installed from. */
export function detectClientLaunch(client: LaunchedClient, file: string | undefined, env: Record<string, string | undefined>, command?: FrontDoorCommand): ClientLaunch {
  const started = command ? { command } : {};
  if (!file) return { method: "package", registry: null, ...started };
  let real = file;
  try {
    real = realpathSync(file);
  } catch {
    // A file that is gone is no npx cache either.
  }
  if (!inNpxCache(real, packageOf(client)) && !(command && inNpxCache(real, FRONT_DOOR_PACKAGES[command]))) return { method: "package", registry: null, ...started };
  return { method: "npx", registry: clientPackageRegistry(env.npm_config_registry), ...started };
}

/** A release as a launch record may name it: a package version. */
const LAUNCHER_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,199}$/;

function parseLaunch(client: LaunchedClient, value: string | undefined): ClientLaunch | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as { package?: unknown; method?: unknown; registry?: unknown; command?: unknown; launcherVersion?: unknown };
    if (parsed.package !== packageOf(client) || (parsed.method !== "npx" && parsed.method !== "package")) return undefined;
    // Only the front door of this very client: never another's.
    const command = isFrontDoorCommand(parsed.command) && parsed.command === FRONT_DOOR_OF[client] ? { command: parsed.command } : {};
    const launcher = typeof parsed.launcherVersion === "string" && LAUNCHER_VERSION.test(parsed.launcherVersion) ? { launcherVersion: parsed.launcherVersion } : {};
    return { method: parsed.method, registry: clientPackageRegistry(parsed.registry), ...command, ...launcher };
  } catch {
    return undefined;
  }
}

/** The launch record's value (`LAUNCH_RECORD`) for `client` started as
 * `launch`, recorded by this release: it names this release as the
 * launcher's (`launcherVersion`). */
export function clientLaunchValue(client: LaunchedClient, launch: ClientLaunch): string {
  return JSON.stringify({ package: packageOf(client), method: launch.method, registry: launch.registry, ...(launch.command ? { command: launch.command } : {}), launcherVersion: VERSION });
}

const launches = new Map<LaunchedClient, ClientLaunch>();
/** This process's launch: what its launcher recorded for this client, else
 * what its own script's path shows (r5dctl, which runs on Node directly). */
export function currentClientLaunch(client: LaunchedClient): ClientLaunch {
  let launch = launches.get(client);
  if (!launch) {
    launch = parseLaunch(client, readLaunchVariable(process.env, LAUNCH_RECORD)) ?? detectClientLaunch(client, process.argv[1], process.env);
    launches.set(client, launch);
  }
  return launch;
}

/** r5dctl's launch, read once and taken out of its environment, by both of
 * its names: a front door (`otti`, the worker's `otti` in agents' shells)
 * names itself there, and nothing r5dctl runs inherits that. */
export function takeClientLaunch(client: LaunchedClient): ClientLaunch {
  const launch = currentClientLaunch(client);
  if (parseLaunch(client, readLaunchVariable(process.env, LAUNCH_RECORD))) for (const name of [LAUNCH_RECORD.name, LAUNCH_RECORD.earlier]) delete process.env[name];
  return launch;
}

/** Under which names the launcher that started this process passed its
 * variables (the launch record and the update store's, whichever it set):
 * `otti`, a launcher that sets them by their names too; `earlier`, one
 * installed from a release that sets only the earlier names; `none`, no
 * launcher's variables (started directly, or a client run from source). A
 * life vest's are left out: the worker's own release sets them. */
export function launcherVariableNames(env: Record<string, string | undefined>): "otti" | "earlier" | "none" {
  const variables = [LAUNCH_RECORD, CLIENT_UPDATE_CHILD_VARIABLE];
  if (variables.some((variable) => env[variable.name])) return "otti";
  if (variables.some((variable) => env[variable.earlier])) return "earlier";
  return "none";
}

/** The directory Bun's global install puts commands in, as `bun pm bin -g`
 * names it (it reads the person's bunfig and BUN_INSTALL); undefined when Bun
 * has no global install there yet. */
function bunGlobalBinDirectory(bun: string, env: Record<string, string | undefined>): string | undefined {
  const result = spawnSync(bun, ["pm", "bin", "-g"], { encoding: "utf8", env, cwd: os.homedir(), timeout: 10_000 });
  const directory = result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim().split("\n").pop()?.trim() : undefined;
  return directory && path.isAbsolute(directory) ? directory : undefined;
}

function sameDirectory(first: string, second: string): boolean {
  try {
    return realpathSync(first) === realpathSync(second);
  } catch {
    return false;
  }
}

/**
 * Who installed the command `env.PATH` runs first for `client`: the
 * front door that started it (`command`, such as `otti-worker`), else the
 * client's own (`r5d-worker`). `bun` when it is in the directory of Bun's
 * global install, `npm` when it leads into npm's global `lib/node_modules`
 * (on Windows, when the prefix it is in holds the package in `node_modules`),
 * else undefined (no command on PATH, a checkout, another layout). It is the
 * command Update CLIs checks after installing, so the worker installs the way
 * it was installed and leaves no second copy where PATH doesn't look. It runs
 * Bun once (`bun pm bin -g`).
 */
export function globalInstaller(client: LaunchedClient, env: Record<string, string | undefined> = process.env, command: FrontDoorCommand | undefined = currentClientLaunch(client).command): ClientInstaller | undefined {
  const found = findExecutable(command ?? client, searchPathOf(env), env);
  if (!found) return undefined;
  let real: string;
  try {
    real = realpathSync(found);
  } catch {
    return undefined;
  }
  const bun = process.versions.bun ? process.execPath : findBun(env);
  const binDirectory = bun ? bunGlobalBinDirectory(bun, env) : undefined;
  if (binDirectory && sameDirectory(path.dirname(found), binDirectory)) return "bun";
  const installed = command ? FRONT_DOOR_PACKAGES[command] : packageOf(client);
  if (real.split(path.sep).join("/").includes(`/lib/node_modules/${installed}/`)) return "npm";
  // npm's global install on Windows: `<prefix>\<command>.cmd` beside `<prefix>\node_modules`.
  if (process.platform === "win32" && isFile(path.join(path.dirname(found), "node_modules", ...installed.split("/"), "package.json"))) return "npm";
  return undefined;
}

const installers = new Map<LaunchedClient, ClientInstaller | null>();
/** This process's launch with who installed the client's command on PATH,
 * for its identity: detected once per process, since its PATH doesn't change.
 * The launcher's release is reported with the names it uses
 * (`launcherVariableNames`), not here. */
export function reportedClientLaunch(client: LaunchedClient): ClientLaunch {
  if (!installers.has(client)) installers.set(client, globalInstaller(client) ?? null);
  const installer = installers.get(client);
  const { launcherVersion: _launcher, ...launch } = currentClientLaunch(client);
  return { ...launch, ...(installer ? { installer } : {}) };
}

/** The npx command that runs `client` at `version` from `registry`: its
 * front door's package when one started it, else its own. */
export function npxClientCommand(client: LaunchedClient, version: string, registry: string | null, command?: FrontDoorCommand): string {
  return `npx ${registry ? `--registry ${registry} ` : ""}${command ? FRONT_DOOR_PACKAGES[command] : packageOf(client)}@${version}`;
}

/** How to run `client` as this process was started: its npx command, pinned
 * to the running version and naming the registry npx used, or the bare
 * command of an installed copy (and of a run from source): the front door's
 * that started it (`otti-worker`), else its own. Messages put the subcommand
 * after it: `<command> auth login`. */
export function clientCommand(client: LaunchedClient, launch: ClientLaunch = currentClientLaunch(client), version: string = VERSION): string {
  return launch.method === "npx" && version !== "development" ? npxClientCommand(client, version, launch.registry, launch.command) : clientCommandName(client, launch);
}

/** What `npm exec` (npx) adds to the environment of the command it runs:
 * every `npm_*` variable (`npm_config_registry` among them), INIT_CWD, NODE
 * and COLOR, and a PATH that starts with `node_modules/.bin` of npx's cache
 * and of every directory above the one npx ran in, then npm's node-gyp-bin.
 * A client npx starts removes them, so that it, and every shell a worker runs
 * for agents, has the environment of the person who ran npx: agents' npm
 * commands use the registry their projects configure, not the one npx used.
 * Only the PATH prefix npm added goes; the person's own PATH keeps its order.
 * An environment npx did not set up is returned as it is. */
export function withoutNpmExecEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (typeof value === "string") result[name] = value;
  if (result.npm_lifecycle_event !== "npx") return result;
  const npmNode = result.npm_node_execpath;
  for (const name of Object.keys(result)) if (name.startsWith("npm_") || name === "INIT_CWD" || name === "COLOR") delete result[name];
  if (npmNode && result.NODE === npmNode) delete result.NODE;
  const pathName = Object.keys(result).find((name) => name.toUpperCase() === "PATH");
  if (pathName) {
    const entries = result[pathName]!.split(path.delimiter);
    const gyp = entries.findIndex((entry) => /[\\/]node-gyp-bin$/.test(entry));
    if (gyp >= 0 && entries.slice(0, gyp).every((entry) => /[\\/]node_modules[\\/]\.bin$/.test(entry))) result[pathName] = entries.slice(gyp + 1).join(path.delimiter);
    // Node is what ran npx, so it is on the PATH that found npx; keep it reachable regardless.
    if (!process.versions.bun && !findExecutable("node", result[pathName], result)) result[pathName] = [result[pathName], path.dirname(process.execPath)].filter(Boolean).join(path.delimiter);
  }
  return result;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    // Windows has no executable bit: a file runs by its extension (PATHEXT).
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The value of variable `name` in `env`. Windows' variables are
 * case-insensitive, and a copy of its environment keeps their case: its
 * search path is `Path` as a rule. */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  if (process.platform !== "win32" || env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** The search path of `env`: PATH (on Windows `Path`, as a rule). */
export function searchPathOf(env: Record<string, string | undefined>): string | undefined {
  return envValue(env, "PATH");
}

/** The names a command `name` has on disk: on Windows each of PATHEXT's
 * extensions added (`bun.exe`, `npm.cmd`), unless it has one of them. */
function executableNames(name: string, env: Record<string, string | undefined>): string[] {
  if (process.platform !== "win32") return [name];
  const extensions = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((extension) => extension.toLowerCase());
  return extensions.some((extension) => name.toLowerCase().endsWith(extension)) ? [name] : extensions.map((extension) => `${name}${extension}`);
}

/** The first command `name` in `searchPath`, as a shell finds it. */
export function findExecutable(name: string, searchPath: string | undefined, env: Record<string, string | undefined> = process.env): string | undefined {
  for (const entry of (searchPath ?? "").split(path.delimiter)) {
    // Windows' PATH may quote a directory.
    const directory = process.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry;
    if (!directory) continue;
    for (const candidate of executableNames(name, env)) {
      const file = path.join(directory, candidate);
      if (isExecutableFile(file)) return file;
    }
  }
  return undefined;
}

/** Bun on PATH, else where Bun's installer puts it (`$BUN_INSTALL/bin`, else
 * `~/.bun/bin`; on Windows `%USERPROFILE%\.bun\bin\bun.exe`), which a
 * terminal opened before the install, or a service, may not have on its PATH
 * yet. */
export function findBun(env: Record<string, string | undefined>): string | undefined {
  const bun = process.platform === "win32" ? "bun.exe" : "bun";
  let onPath = findExecutable("bun", searchPathOf(env), env);
  // npm's Bun is a `bun.cmd` on Windows, which starts only in a shell: the program that it starts, else the next one on PATH.
  if (onPath && /\.(?:cmd|bat)$/i.test(onPath)) {
    const installedByNpm = path.join(path.dirname(onPath), "node_modules", "bun", "bin", bun);
    onPath = isExecutableFile(installedByNpm) ? installedByNpm : findExecutable(bun, searchPathOf(env), env);
  }
  const installed = envValue(env, "BUN_INSTALL");
  // Git Bash's HOME (/c/Users/…) is no Windows path: Windows' home is the profile.
  const home = process.platform === "win32" ? os.homedir() : env.HOME || os.homedir();
  return (
    onPath ??
    [installed ? path.join(installed, "bin", bun) : undefined, path.join(home, ".bun", "bin", bun)].find((file): file is string => !!file && isExecutableFile(file))
  );
}

/**
 * Bun's options, before the script, for each start of a client, or of a helper
 * of its, in a folder that isn't its own. Bun reads the `.env` files and the
 * `bunfig.toml` of the folder it starts in, and people start clients in their
 * projects: a worker would give that project's variables to the commands of
 * every other one, and a `bunfig.toml` that is broken, or preloads what isn't
 * installed, would keep the client from starting. The null device in the place
 * of each leaves the folder as the working directory and nothing else.
 * (`--no-env-file` is ignored by a Bun before 1.3.3, and on Windows a Bun
 * before 1.4 crashes on this `--config`: `olderBunFound` keeps it out.)
 */
export const CLIENT_BUN_OPTIONS: readonly string[] = Object.freeze([`--env-file=${os.devNull}`, `--config=${os.devNull}`]);

/** What a client says, and exits with, when it finds no Bun to run on;
 * `command` is the name it was started by. A worker needs Bun
 * WORKER_MINIMUM_BUN, and so does a browser on Windows; they check it when
 * they start. */
export const MISSING_BUN_EXIT_CODE = 127;
export function missingBunMessage(client: Exclude<LaunchedClient, "r5dctl">, command: string = client): string {
  const windows = process.platform === "win32";
  return (
    `${command} runs on Bun ${WORKER_MINIMUM_BUN_TEXT} or newer, and no bun was found on PATH or in ${windows ? "%USERPROFILE%\\.bun\\bin" : "~/.bun/bin"}.\n` +
    "Install Bun:\n" +
    (windows ? '  powershell -c "irm bun.sh/install.ps1 | iex"\n' : "  curl -fsSL https://bun.sh/install | bash\n") +
    "then open a new terminal and run the command again (https://bun.sh/docs/installation).\n" +
    `A service that runs ${command} needs bun's directory on its PATH.\n`
  );
}

/** On Windows, why `command` doesn't start on the Bun that was found, and what
 * to do; null when that Bun will do. The client says the same where it runs on
 * an older one (`olderBun`), but such a Bun crashes there on the launcher's own
 * options (`CLIENT_BUN_OPTIONS`) before the client comes to it. */
function olderBunFound(command: string, bun: string): string | null {
  if (process.platform !== "win32") return null;
  try {
    // Asked in the folder where the client starts: a version manager's `bun.exe` chooses the Bun by the folder. (`--version`
    // reads no configuration there.)
    return olderBun(command, WORKER_MINIMUM_BUN, execFileSync(bun, ["--version"], { encoding: "utf8", timeout: 20_000, windowsHide: true }).trim(), bun);
  } catch {
    // The start says why it doesn't run.
    return null;
  }
}

/** What a client exits with when a setting of its start needs changing, so that a service doesn't start it again. */
const START_REFUSED_EXIT_CODE = 78;

/**
 * r5d-worker's and r5d-browser's bin, and their front doors' (`otti-worker`,
 * `otti-browser`, which pass their `command`). npm's global install (and npx)
 * starts it with Node, since its first line names Node: it starts the
 * client's real entry, `main`, with Bun, after removing what npx added to the
 * environment and recording how the client was started, by which command and
 * launcher (`LAUNCH_RECORD`, by both of its names). The client's stdin, stdout and stderr are this
 * process's, stop signals reach it, and this process exits as it does.
 * Without Bun it says how to install it. Run by Bun itself (`bun x`, a Bun
 * global install), it imports `main` in place. `main` stays the client's
 * entry for everything else: its updater restarts it, not this launcher.
 */
export async function launchClient(input: { client: Exclude<LaunchedClient, "r5dctl">; main: URL; command?: FrontDoorCommand }): Promise<void> {
  const main = fileURLToPath(input.main);
  const launch = detectClientLaunch(input.client, main, process.env, input.command);
  const env = { ...withoutNpmExecEnvironment(process.env), ...launchVariableValues(LAUNCH_RECORD, clientLaunchValue(input.client, launch)) };
  if (process.versions.bun) {
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    Object.assign(process.env, env);
    await import(input.main.href);
    return;
  }
  const bun = findBun(env);
  if (!bun) {
    process.stderr.write(missingBunMessage(input.client, input.command ?? input.client));
    process.exit(MISSING_BUN_EXIT_CODE);
  }
  const older = olderBunFound(input.command ?? input.client, bun);
  if (older) {
    process.stderr.write(`${older}\n`);
    process.exit(START_REFUSED_EXIT_CODE);
  }
  const child = spawn(bun, [...CLIENT_BUN_OPTIONS, main, ...process.argv.slice(2)], { stdio: "inherit", env });
  // A terminal's Ctrl+C and hangup reach the client as well; a stop sent to
  // this process (by npx, or a service manager signalling the main process)
  // is passed on, and this process waits for the client to exit. On Windows
  // Ctrl+C and the closing of the console window reach every process of the
  // console, the client too, and a signal sent to it would end it at once
  // (TerminateProcess) before it stops cleanly: there this process only waits.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const forward = (signal: NodeJS.Signals) => () => {
    if (process.platform === "win32") return;
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const handlers = signals.map((signal) => [signal, forward(signal)] as const);
  const events: NodeJS.EventEmitter = process;
  for (const [signal, handler] of handlers) events.on(signal, handler);
  child.once("error", (error) => {
    process.stderr.write(`${input.command ?? input.client} could not start ${bun}: ${error.message}\n`);
    process.exit(MISSING_BUN_EXIT_CODE);
  });
  child.once("exit", (code, signal) => {
    for (const [name, handler] of handlers) events.off(name, handler);
    if (!signal) process.exit(code ?? 1);
    // End the same way when it was stopped, so whoever started this process
    // sees the signal; any other signal is reported as a shell would.
    if (([...signals, "SIGKILL"] as string[]).includes(signal)) process.kill(process.pid, signal);
    setTimeout(() => process.exit(128 + (os.constants.signals[signal] ?? 0)), 100);
  });
}
