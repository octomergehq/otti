import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs, readdirSync } from "node:fs";
import { z } from "zod";
import { RuntimeHello, RuntimeId, OwnershipFence, canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { AGENT_COMMAND_DIRECTORIES, type KeeperIdentity } from "@ricsam/r5d-api/client-identity";
import { CommandSlots, DEFAULT_COMMAND_SLOTS } from "@ricsam/r5d-api/worker-capacity";
import { HostExecutorClient } from "../runtime/client";
import { tokenHash } from "../runtime/executor";
import { EXECUTOR_CAPABILITY, EXECUTOR_CAPACITY_CAPABILITY, EXECUTOR_PIPE_TERMINAL_CAPABILITY, EXECUTOR_RELEASE_CAPABILITY, EXECUTOR_STORE_RECOVERY_CAPABILITY, ExecutorCredential, ExecutorError, type AdapterGrant, type ExecutorStatus } from "../runtime/protocol";
import { privateDirectory, readPrivateJson, removePatiently, renamePatiently } from "../runtime/storage";
import { lacksRoom, storeProblem, storeProblemMessage, storeProblemReason, unrecordedProblem, type StoreProblem } from "../runtime/store-problem";
import { WorkspaceError } from "../runtime/workspace/contracts";
import { durableJson } from "../runtime/workspace/files";
import { environmentName } from "../runtime/host-environment";
import { createPrivateJson, othersMayChange } from "@ricsam/r5d-api/private-access";
import { GitIdentity, ProjectGitAttribution } from "../runtime/workspace/git-identity";
import { allStopped, KeeperStartError, openPersonalKeeper, type PersonalKeeper } from "./keeper";
import {
  missingKeeperCapabilities,
  nextKeeperGeneration,
  readKeeperGenerations,
  RoutedExecutorClient,
  writeKeeperGenerations,
  type KeeperGenerations,
} from "./keeper-generations";
import { keeperSocketPath, prepareKeeperSocketDirectory } from "./keeper-socket";
import { untrustedPackageFile } from "./cli-entrypoint";
import { WORKER_LOG } from "../log-prefix";

/** How often the earlier keeper generations are looked after: one whose
 * processes ended is replaced by a keeper of this release, one that is not
 * open is opened again, and one that holds no run any more is retired. */
const KEEPER_MAINTENANCE_MS = 30_000;
/** The longest between two starts of an earlier generation's keeper that ends
 * as it starts: it can't open its store. */
const KEEPER_REOPEN_MAX_MS = 30 * 60_000;
/** How long after a successor that could not start the next one is tried, and
 * after one that did: a cause that every store has (a quota, a program that
 * holds the files) must not start one keeper after another. */
const SUCCESSOR_RETRY_MS = 30_000;
const SUCCESSOR_INTERVAL_MS = 10 * 60_000;
/** How long a keeper that gets over a failure of its store by itself
 * (`host-store-recovery-v1`, which tries every second) is given before a
 * successor starts: most failures that are not a full disk pass at once. */
const KEEPER_RECOVERY_WAIT_MS = 2_500;
/** A current keeper that refuses its renewals because its store fails gets a
 * successor after this long: a shorter failure (another program reading its
 * database) passes. */
const STORE_REFUSAL_MS = 10_000;
/** A retired generation's directory is renamed to this prefix before it is
 * deleted, so that a deletion that does not finish (a stop, a program that
 * holds a file on Windows) is finished by a later pass. */
const RETIRED_GENERATION_PREFIX = ".retired-";
/** At most this often an earlier generation's lapsed authority asks for a new
 * epoch (`needsNewEpoch`). */
const KEEPER_EPOCH_RETRY_MS = 5 * 60_000;
/** How long a request about a run waits for an earlier generation's keeper to
 * take this process's authority (just after a start). */
const EARLIER_KEEPER_READY_WAIT_MS = 10_000;
const isStaleFence = (error: unknown) => (error as { code?: unknown } | null)?.code === "stale_fence";
/** A renewal the keeper refused because its store took no write: it answers
 * `store_failed`, or `invalid_request` from an earlier release, which gives
 * that for every failure of its own. */
const isStoreRefusal = (error: unknown) => error instanceof ExecutorError && ["store_failed", "invalid_request"].includes(error.code);
const reasonOf = (error: unknown) => (error instanceof ExecutorError && error.message === error.code ? error.code : error instanceof Error ? error.message : String(error));
/** One keeper generation this worker process holds open
 * (keeper-generations.ts): its keeper, its controller, the adapter client of
 * the authority it renewed last and that authority's hello, and the renewal
 * of an earlier generation, which runs beside the poll loop. */
type Generation = {
  name: string;
  socketPath: string;
  controller: HostExecutorClient;
  keeper: PersonalKeeper;
  client: HostExecutorClient | null;
  hello: string | null;
  renewal: Promise<void> | null;
  nextGrant: PersonalWorkerGrant | null;
  /** Why its keeper last refused its renewal, since when, whether as a
   * stale fence (its authority lapsed) and whether the log said so; null while
   * it renews. */
  refused: { reason: string; since: number; stale: boolean; logged: boolean } | null;
  /** It is being retired: its authority is no longer renewed. */
  retiring?: boolean;
  /** Where its adapter may start commands, as its last registration granted
   * it: every start directory (`keeperStartDirectories`), or the root's file
   * system alone where its keeper was started for another working directory
   * (`register`). */
  grantRoots: string[];
};

export const PersonalWorkerGrant = z
  .object({
    installationId: RuntimeId,
    userId: RuntimeId,
    resourceId: RuntimeId,
    instanceId: RuntimeId,
    label: z.string().optional(),
    workerFence: OwnershipFence,
    workerHello: RuntimeHello,
    leaseExpiresAt: z.coerce.number().int().positive(),
    gitIdentity: GitIdentity,
    gitCoAuthor: GitIdentity.nullable(),
    // The projects whose settings choose their own identity or co-author credit,
    // by project ID; a server from before it names none.
    projectGit: z.record(z.string(), ProjectGitAttribution).optional(),
  })
  .passthrough();
export type PersonalWorkerGrant = z.infer<typeof PersonalWorkerGrant>;

/** What a worker's keepers know it by, and the token its controller and its
 * adapters show them: kept from the worker's first start on. */
const ExecutorIdentity = z.object({ version: z.literal(1), installationId: RuntimeId, userId: RuntimeId, resourceId: RuntimeId, instanceId: RuntimeId, workerId: RuntimeId, token: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const executorIdentityFile = (root: string) => path.join(root, "executor-identity.json");
export const readExecutorIdentity = (root: string) => ExecutorIdentity.parse(readPrivateJson(executorIdentityFile(root)));
async function personalExecutorToken(root: string, grant: PersonalWorkerGrant): Promise<string> {
  const identity = { installationId: grant.installationId, userId: grant.userId, resourceId: grant.resourceId, instanceId: grant.instanceId, workerId: grant.workerFence.resourceId };
  const file = executorIdentityFile(root);
  try {
    createPrivateJson(file, { version: 1, ...identity, token: randomBytes(32).toString("hex") }, { durable: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await fs.lstat(file);
  if (stat.nlink !== 1) throw new Error("Personal executor identity must be a private single-link file");
  const { token, version: _, ...bound } = readExecutorIdentity(root);
  if (canonicalJson(bound) !== canonicalJson(identity)) throw new Error("Personal executor identity changed; retain the original keeper");
  return token;
}
const keeperControllerId = (instanceId: string) => `controller-${createHash("sha256").update(instanceId).digest("hex").slice(0, 24)}`;
/** The client of a keeper's controller, the principal that registers its
 * adapters, renews its authority and stops it. `hello`: what the worker says
 * of itself, of which the keeper checks the installation and the protocol. */
export function keeperController(socketPath: string, identity: { instanceId: string; token: string }, hello: Pick<RuntimeHello, "installationId" | "releaseId" | "protocol">): HostExecutorClient {
  const id = keeperControllerId(identity.instanceId), { installationId, releaseId, protocol } = hello;
  return new HostExecutorClient({ socketPath, principalId: id, token: identity.token, hello: { installationId, instanceId: id, releaseId, role: "scheduler", protocol, capabilities: [EXECUTOR_CAPABILITY] }, timeoutMs: 10000 });
}

export type PersonalExecutorHost = Awaited<ReturnType<typeof openPersonalExecutorHost>>;

/** Slots per lane of a personal keeper. Agent commands run in `general`;
 * interactive terminals (the Shell view and `r5dctl shell`) run in the
 * `utility` lane, so open terminals never take an agent's slot. Every
 * personal keeper has had these two lanes and granted them to every principal,
 * so an adopted older keeper keeps terminals apart as well. `general` is the
 * default: the worker's owner chooses how many agent commands it runs at
 * once, which the server sends with every poll. */
const PERSONAL_KEEPER_CAPACITY = { general: DEFAULT_COMMAND_SLOTS, utility: 8 } as const;
/** The lane of interactive terminals, and how many of them a worker runs. */
export const TERMINAL_LANE = "utility" as const;
export const TERMINAL_CAPACITY = PERSONAL_KEEPER_CAPACITY[TERMINAL_LANE];
/** What a person reads when the worker refuses another terminal. `hangsUp`:
 * the keeper ends terminals without a client (an adopted older one ends
 * them after an hour instead). `unresolved`: terminals among them whose
 * processes could not be confirmed stopped. It and the notices below
 * name the CLI `otti`, which this worker's agents have and people install. */
export function terminalLimitMessage(hangsUp: boolean, unresolved = 0) {
  return `This worker already runs ${TERMINAL_CAPACITY} terminals, its limit; agent commands have slots of their own.${unresolvedSlotsNotice(unresolved, "terminal")} Close a shell you no longer need: type exit in it, or stop it in Settings → Workers → Worker processes or with otti ps stop.${hangsUp ? " A shell whose Shell tab or otti shell has closed ends by itself 10 minutes later." : ""}`;
}
/** Why some slots stay in use: runs whose processes could not be
 * confirmed stopped keep theirs until those processes are gone. Process
 * views list them as unresolved. */
function unresolvedSlotsNotice(unresolved: number, kind: "command" | "terminal") {
  if (!unresolved) return "";
  return unresolved === 1
    ? ` One of them is a ${kind} whose processes could not be confirmed stopped: it keeps its slot until they are gone. otti ps list shows it as unresolved; otti ps stop tries to stop it again, and otti ps release --confirm releases it.`
    : ` ${unresolved} of them are ${kind}s whose processes could not be confirmed stopped: each keeps its slot until they are gone. otti ps list shows them as unresolved; otti ps stop tries to stop one again, and otti ps release --confirm releases one.`;
}
/** Why a keeper refuses every start (`status.degraded`). A keeper with
 * `EXECUTOR_RELEASE_CAPABILITY` refuses only while its store fails, for which
 * `store` says why. An older one, which the worker keeps while its processes
 * run, also refuses while one of its processes could not be confirmed
 * stopped. */
export function degradedKeeperMessage(keeperCapabilities: readonly string[], store: StoreProblem = {}) {
  if (keeperCapabilities.includes(EXECUTOR_RELEASE_CAPABILITY)) return storeProblemMessage(store, keeperCapabilities.includes(EXECUTOR_STORE_RECOVERY_CAPABILITY));
  return "This worker's keeper, of an earlier release that the worker keeps while its processes run, starts no new process while one of its processes could not be confirmed stopped: otti ps list shows that process as unresolved. It starts processes again once that process has ended, and the worker replaces the keeper the next time it starts with no process running.";
}
/** What a refused start says (`reconciliation_required`): the refusal's own
 * reason where it carries one (`RoutedExecutorClient.start` gives it one, a
 * repeated start has its own), else why its keeper refuses every start
 * (`degradedKeeperMessage`): the keeper's reply over the socket carries only
 * the code. */
export function keeperRefusalMessage(error: ExecutorError, keeperCapabilities: readonly string[]) {
  if (keeperCapabilities.includes(EXECUTOR_RELEASE_CAPABILITY) && error.message && error.message !== error.code) return error.message;
  return degradedKeeperMessage(keeperCapabilities);
}
/** What a terminal `open` starts: the person's shell or command in a PTY, or,
 * for a command opened with `pty: false` (`r5dctl shell -c` outside a
 * terminal), the command with its stdout and stderr apart and its stdin
 * a pipe, closed from the start when the caller's input had already ended.
 * Either takes a terminal slot. A command without a PTY is hung up
 * like a terminal once no client is attached only under a keeper that
 * advertises it; an adopted older keeper runs it until it ends. */
export function terminalOpenPayload(
  open: { cols: number; rows: number; command?: string; pty?: unknown; stdin?: unknown },
  keeperCapabilities: readonly string[],
): { interactive: boolean; lane: typeof TERMINAL_LANE; pty?: { cols: number; rows: number }; terminal?: true } {
  if (open.pty === false && open.command !== undefined)
    return { interactive: open.stdin !== "closed", lane: TERMINAL_LANE, ...(keeperCapabilities.includes(EXECUTOR_PIPE_TERMINAL_CAPABILITY) ? { terminal: true as const } : {}) };
  return { interactive: true, pty: { cols: open.cols, rows: open.rows }, lane: TERMINAL_LANE };
}
/** What an agent or a person reads when every agent command slot of the
 * worker is in use: the slots its keeper applies, when known, and how
 * many of them commands whose processes could not be confirmed stopped hold.
 * */
export function commandLimitMessage(slots: number | undefined, unresolved = 0) {
  return `${slots ? `All ${slots}` : "All"} agent command slots of this worker are in use: every conversation on the worker shares them (terminals have slots of their own).${unresolvedSlotsNotice(unresolved, "command")} The worker's owner can change how many commands it runs at once in Settings → Workers.`;
}
/** The command slots a register or poll reply asks for: a number, null
 * for the default, or undefined when it names none (a server that predates
 * the setting, or a value this release would refuse). */
function requestedCommandSlots(value: unknown): number | null | undefined {
  const slots = (value as { commandSlots?: unknown } | null)?.commandSlots;
  if (slots === null) return null;
  const parsed = CommandSlots.safeParse(slots);
  return parsed.success ? parsed.data : undefined;
}

/**
 * `otti` in agents' shells: the worker's bundled CLI by Octomerge's name. It
 * answers `--version` itself, as the `otti` package does, by the rule r5dctl
 * reads its arguments with (`parseGlobalArgs`: `--version` or `-v` before the
 * first command word, after global options and their values); r5dctl's own
 * answer stays `r5dctl <version>`, which the worker's update checks. Otherwise
 * it names the CLI's command in the CLI's launch record (`OTTI_CLIENT_LAUNCH`)
 * for this one process, which the CLI takes out of its environment when it
 * starts: nothing it runs, and nothing else in the agent's shell, sees it.
 * Arguments are quoted shell words.
 */
export function agentOttiWrapper(executable: string, cli: string, version: string): string {
  return [
    "#!/bin/sh",
    "# otti: the worker's bundled CLI, by Octomerge's name.",
    "export BUN_RUNTIME_TRANSPILER_CACHE_PATH=0",
    "value=",
    'for arg do',
    '  if [ -n "$value" ]; then value=; continue; fi',
    '  case $arg in',
    `    --version|-v) printf 'otti %s\\n' ${version}; exit 0 ;;`,
    "    --base-url|--config|--token|--api-key|--project|-p|--branch|-b|--session|-s) value=1 ;;",
    "    --json|--help|-h|--base-url=*|--config=*|--token=*|--api-key=*|'') ;;",
    "    *) break ;;",
    "  esac",
    "done",
    `export OTTI_CLIENT_LAUNCH='{"package":"@ricsam/r5dctl","method":"package","registry":null,"command":"otti"}'`,
    `exec ${executable} ${cli} "$@"`,
    "",
  ].join("\n");
}

/**
 * `otti.cmd` beside `otti` on a native Windows remote,
 * for cmd and PowerShell, which run a program by PATHEXT and so never the
 * extensionless `#!/bin/sh` wrapper that Git Bash runs. The same CLI and
 * launch record; `--version` (or `-v`) as its first argument answers as
 * `otti`'s does. Paths are a Windows path each, without quotes; `%` is the only
 * character cmd would expand inside the quotes the wrapper puts around them.
 */
export function agentOttiCmdWrapper(executable: string, cli: string, version: string): string {
  const quoted = (value: string) => `"${value.replace(/%/g, "%%")}"`;
  return [
    "@echo off",
    "rem otti: the worker's bundled CLI, by Octomerge's name.",
    "setlocal DisableDelayedExpansion",
    'if "%~1"=="--version" goto version',
    'if "%~1"=="-v" goto version',
    'set "BUN_RUNTIME_TRANSPILER_CACHE_PATH=0"',
    `set "OTTI_CLIENT_LAUNCH={"package":"@ricsam/r5dctl","method":"package","registry":null,"command":"otti"}"`,
    `${quoted(executable)} ${quoted(cli)} %*`,
    "exit /b %ERRORLEVEL%",
    ":version",
    `echo otti ${version.replace(/[^0-9A-Za-z.+-]/g, "")}`,
    "exit /b 0",
    "",
  ].join("\r\n");
}

/** A Windows path as Git Bash names it: `C:\Users\r` is `/c/Users/r`. */
export function msysPath(windowsPath: string): string {
  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(windowsPath);
  if (drive) return `/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, "/")}`;
  return windowsPath.replace(/\\/g, "/");
}

/** Where a personal keeper listens: the first generation's socket
 * (`keeperSocketPath` in keeper-socket.ts, which names every
 * generation's). */
export function personalExecutorSocketPath(stateRoot: string): string {
  return keeperSocketPath(stateRoot);
}

/** The search path of agents' commands: r5d's own directory first, then
 * AGENT_COMMAND_DIRECTORIES (where the worker's tools are looked up too).
 * On Windows, r5d's directory, then the host's own `Path` (the
 * variable's spelling as the host has it): Windows' programs are found
 * nowhere else. */
export function agentSearchPath(cliDirectory: string, environment: Record<string, string | undefined> = process.env): Record<string, string> {
  if (process.platform === "win32") {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(environment)) if (typeof value === "string") env[name] = value;
    const name = environmentName(env, "PATH", "win32") ?? "Path";
    return { [name]: [cliDirectory, env[name]].filter(Boolean).join(";") };
  }
  return { PATH: [cliDirectory, ...AGENT_COMMAND_DIRECTORIES].join(":") };
}

/**
 * Where a personal keeper lets commands start: its principals' `cwdRoots`.
 * The keeper admits a command only in a directory under one of them, by real
 * paths, and the controller's bound what the worker may grant its adapter, the
 * principal every command starts with, so the list says deliberately where the
 * worker runs things. It holds the root's file system, anywhere, as it always
 * has: `/` on macOS and Linux, the root's drive on Windows. A remote's working
 * directory elsewhere (on another drive, a `subst` or mapped drive, or a
 * share) is added itself, not its drive: commands may start there or in a
 * folder under it, and nowhere else there. `paths` is the platform's path
 * module.
 */
export function keeperStartDirectories(root: string, cwd?: string, paths: path.PlatformPath = path): string[] {
  const hostRoot = paths.parse(paths.resolve(root)).root;
  if (cwd === undefined) return [hostRoot];
  const directory = paths.resolve(cwd);
  // From a root, `relative` answers an absolute path only for another drive or share.
  return paths.isAbsolute(paths.relative(hostRoot, directory)) ? [hostRoot, directory] : [hostRoot];
}

/** What an agent or a person reads when the worker's keeper refuses to start
 * a command in the remote's working directory (`forbidden_cwd`). */
export function startDirectoryRefusalMessage(cwd: string) {
  return `Nothing was started: this remote's keeper doesn't let commands start in ${cwd}, the remote's working directory, which isn't among the folders it was started for. Stop the remote and start it again to give it a keeper for this working directory; stopping it ends the commands it still runs.`;
}

/** The keeper process that owns a personal client's shells and PTYs, and the
 * authority this worker process holds over it. Shared by a worker with a
 * workspace and a remote: both run every command through it, so its
 * runs outlive the worker process across an update restart. The keeper is
 * started or adopted here; `release` leaves it to the next worker process
 * (or stops a keeper this call started) when the caller's own startup fails.
 * Agents' shells get the worker's bundled CLI in `<root>/bin` as `otti`
 * (`agentOttiWrapper`), and only as `otti`; on
 * Windows also as `otti.cmd` (`agentOttiCmdWrapper`). `cwd`: a remote's
 * working directory, where its commands start (`keeperStartDirectories`). */
export async function openPersonalExecutorHost(options: {
  root: string;
  grant: PersonalWorkerGrant;
  version?: string;
  cliEntrypoint?: string;
  cwd?: string;
}) {
  const grant = PersonalWorkerGrant.parse(options.grant), root = path.resolve(options.root);
  // What the server asks for; the default from a server that predates it.
  let commandSlots = requestedCommandSlots(options.grant) ?? DEFAULT_COMMAND_SLOTS;
  if (
    grant.workerFence.installationId !== grant.installationId ||
    grant.workerHello.installationId !== grant.installationId ||
    grant.workerHello.instanceId !== grant.workerFence.ownerId ||
    grant.workerHello.role !== "worker-adapter"
  )
    throw new Error("Invalid personal worker grant");
  const credentialsRoot = path.join(root, "credentials"), hostRoot = path.parse(root).root;
  // Where commands may start: what every keeper this process starts allows,
  // and what it grants its adapter where the keeper allows it.
  const cwdRoots = keeperStartDirectories(root, options.cwd);
  privateDirectory(credentialsRoot);
  const token = await personalExecutorToken(root, grant),
    controllerId = keeperControllerId(grant.instanceId),
    version = options.version ?? "development";
  const log = (line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`);
  // Fields an older adopted keeper would refuse are sent only once its
  // hello advertises them: each generation's clients ask its own keeper.
  const adapterClient = (generation: Generation, hello: RuntimeHello) =>
    new HostExecutorClient({ socketPath: generation.socketPath, principalId: hello.instanceId, token, hello, timeoutMs: 10000 }, () => generation.keeper.capabilities);
  /** Starts or adopts the keeper of one generation (keeper-generations.ts):
   * the same identity, principals and credentials in its own state directory
   * and socket. A keeper of another release with live runs is adopted, an
   * idle one replaced, a missing one started (keeper.ts). */
  async function openGeneration(name: string): Promise<Generation> {
    const socketPath = keeperSocketPath(root, name);
    // On Windows the socket is beside the state directory, in the root's own private directory, or in this
    // account's folder in %ProgramData% when that path would be too long (keeper-socket.ts).
    prepareKeeperSocketDirectory(socketPath);
    const controller = keeperController(socketPath, { instanceId: grant.instanceId, token }, grant.workerHello);
    const keeper: PersonalKeeper = await openPersonalKeeper({
      version,
      controller,
      executor: {
        installationId: grant.installationId,
        workerId: grant.workerFence.resourceId,
        instanceId: `keeper-${grant.resourceId}`,
        releaseId: "personal-keeper-v1",
        stateDir: path.join(root, name),
        ...(process.platform === "win32" ? { socketPath } : {}),
        productCredentialDirectory: credentialsRoot,
        capacity: { ...PERSONAL_KEEPER_CAPACITY, general: commandSlots },
        principals: [
          {
            id: controllerId,
            role: "controller",
            ownerId: controllerId,
            tokenHash: tokenHash(token),
            userIds: [grant.userId],
            cwdRoots,
            lanes: ["general", "utility"],
            credentialIds: [],
          },
        ],
      },
    });
    return { name, socketPath, controller, keeper, client: null, hello: null, renewal: null, nextGrant: null, refused: null, grantRoots: cwdRoots };
  }

  let generations = readKeeperGenerations(root);
  /** Retired generations' sockets (Windows, where they are outside the
   * generations' directories: keeper-socket.ts) whose deletion failed,
   * tried again every pass. */
  const retiredSockets = new Set<string>();
  /** Deletes a generation's directory, one that is retired or never had a run:
   * renamed aside first (`RETIRED_GENERATION_PREFIX`), so that a deletion that
   * does not finish is finished by a later pass, whichever process makes it.
   * On Windows its socket goes too. */
  function removeGenerationFiles(name: string) {
    const aside = path.join(root, `${RETIRED_GENERATION_PREFIX}${name}-${randomBytes(4).toString("hex")}`);
    try {
      renamePatiently(path.join(root, name), aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (process.platform === "win32") retiredSockets.add(keeperSocketPath(root, name));
    removeRetiredLeftovers(true);
  }
  /** What retirements left behind: directories renamed aside and Windows
   * sockets whose deletion did not finish. `strict` throws the first
   * failure, for the retirement that is under way; a later pass only tries
   * again. */
  function removeRetiredLeftovers(strict = false) {
    let failure: unknown;
    const attempt = (remove: () => void) => {
      try {
        remove();
        return true;
      } catch (error) {
        failure ??= error;
        return false;
      }
    };
    let entries: string[] = [];
    attempt(() => {
      entries = readdirSync(root).filter((entry) => entry.startsWith(RETIRED_GENERATION_PREFIX));
    });
    for (const entry of entries) attempt(() => removePatiently(path.join(root, entry), { recursive: true }));
    for (const socket of [...retiredSockets]) if (attempt(() => removePatiently(socket))) retiredSockets.delete(socket);
    if (strict && failure) throw failure;
  }
  /** Starts the keeper of a new generation, in a state directory of its own,
   * and records it as the current one, durably, before the worker relies on
   * it; `ready` readies it first, for a worker that serves already. One that
   * fails leaves nothing behind: nothing ever ran there. */
  async function startGeneration(ready?: (generation: Generation) => Promise<void>): Promise<Generation> {
    const name = nextKeeperGeneration(generations);
    let started: Generation | undefined;
    try {
      // The name may be one that failed to start before.
      if (process.platform === "win32") retiredSockets.delete(keeperSocketPath(root, name));
      started = await openGeneration(name);
      await ready?.(started);
      const next: KeeperGenerations = { version: 1, current: name, previous: [generations.current, ...generations.previous] };
      writeKeeperGenerations(root, next);
      generations = next;
      return started;
    } catch (error) {
      await started?.keeper.shutdown().catch(() => undefined);
      try {
        removeGenerationFiles(name);
      } catch {
        // A later pass finishes it.
      }
      throw error;
    }
  }
  const previous: Generation[] = [];
  /** Earlier generations whose keeper is not open in this process: it could
   * not be opened at this start (it listens but does not answer, or its store
   * can't be opened), or it is replaced by a keeper of this release. The
   * maintenance pass opens them, one whose keeper ended as it started (`ended`)
   * less and less often (`delay`). */
  const unopened = new Map<string, { ended: boolean; delay: number; retryAt: number }>();
  function leaveUnopened(name: string, error?: unknown) {
    const ended = error instanceof KeeperStartError, last = unopened.get(name);
    const delay = ended ? Math.min(KEEPER_REOPEN_MAX_MS, Math.max(KEEPER_MAINTENANCE_MS, (last?.delay ?? 0) * 2)) : 0;
    unopened.set(name, { ended, delay, retryAt: performance.now() + delay });
  }
  // The generation new runs start in, and the earlier ones the worker keeps
  // (newest first): their keepers run the processes they had, and then
  // answer for their finished runs.
  let current = await openGeneration(generations.current).catch(async (error: unknown) => {
    // A keeper that ends as it starts can't open its store, or no keeper can
    // start here: one with a store of its own tells which.
    if (!(error instanceof KeeperStartError)) throw error;
    const failed = generations.current;
    const started = await startGeneration().catch(() => {
      throw error;
    });
    leaveUnopened(failed, error);
    log(`the keeper of ${failed} could not start (${reasonOf(error)}): started keeper ${started.keeper.pid} (release ${version}) in ${generations.current} for every new command; the finished commands of ${failed} can be read once its keeper starts, which is tried again`);
    return started;
  });
  /** The maintenance pass's timer, set once the host is open, and whether
   * the host stopped (detached, shut down or released). */
  let maintenance: ReturnType<typeof setInterval> | undefined, stopped = false;
  function stopMaintenance() {
    stopped = true;
    clearInterval(maintenance);
  }
  /** When this process last asked for a new epoch for an earlier
   * generation (`needsNewEpoch`). */
  let lastEpochRequest = 0;
  /** A keeper this call started has no runs; an adopted one keeps its
   * predecessor's processes and is left running for the next attempt. */
  async function release() {
    stopMaintenance();
    for (const generation of [current, ...previous]) {
      if (generation.keeper.adopted) generation.keeper.detach();
      else
        await generation.keeper.shutdown().catch((stop: unknown) => {
          log(`personal keeper stop after a failed start: ${stop instanceof Error ? stop.message : String(stop)}`);
        });
    }
  }
  /**
   * Starts a successor generation: a new keeper in a state directory of its
   * own, which every new run starts with from now on, while the keeper of
   * `current` keeps its processes (keeper-generations.ts). Recorded before the
   * worker relies on it (`startGeneration`). Answers whether it started one: a
   * socket path that Windows cannot take is the only reason it does not.
   */
  async function succeed(reason: string, ready?: (successor: Generation) => Promise<void>): Promise<boolean> {
    try {
      keeperSocketPath(root, nextKeeperGeneration(generations));
    } catch (error) {
      log(`${reason}, but no successor can start beside it: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    const successor = await startGeneration(ready);
    log(`${reason}: started keeper ${successor.keeper.pid} (release ${version}) in ${successor.name} for every new command; keeper ${current.keeper.pid ?? "(not answering)"} keeps the ${current.keeper.liveRuns ?? "unknown number of"} process(es) it runs, which are not interrupted, and then answers for its finished commands`);
    previous.unshift(current);
    current = successor;
    return true;
  }
  try {
    // An adopted keeper that lacks what this release requires of a keeper
    // still runs processes (an idle one was replaced): it gets a successor.
    // Where none can start (a disk without room, say) it goes on alone.
    const missing = missingKeeperCapabilities(current.keeper.capabilities);
    if (current.keeper.adopted && missing.length) {
      const why = `keeper ${current.keeper.pid} of release ${current.keeper.version} lacks ${missing.join(", ")}`;
      await succeed(why).catch((error: unknown) => {
        const problem = storeProblem(root);
        log(`${why}, but no keeper could start beside it (${lacksRoom(problem) ? storeProblemReason(problem) : reasonOf(error)}): new commands go on starting with it until the worker starts again`);
      });
    }
    for (const name of generations.previous) {
      if (unopened.has(name) || previous.some((generation) => generation.name === name)) continue;
      try {
        previous.push(await openGeneration(name));
      } catch (error) {
        // Its processes keep running; they are reached again once it answers.
        leaveUnopened(name, error);
        log(`the keeper of ${name} (an earlier generation) could not be opened (${error instanceof Error ? error.message : String(error)}); new commands are unaffected, and it is tried again`);
      }
    }
    let cliDirectory: string | undefined;
    if (options.cliEntrypoint) {
      const cli = await fs.realpath(options.cliEntrypoint),
        executable = await fs.realpath(process.execPath),
        stat = await fs.lstat(cli);
      // The resolver already establishes the package boundary. npm may create
      // package executables as 0775 under a 0002 umask, matching the worker
      // executable itself; reject only a world-writable or foreign file here.
      // Windows' modes say nothing: there, a file others may change.
      if (!stat.isFile() || stat.nlink !== 1 || (process.platform === "win32" ? othersMayChange(cli, stat) : stat.mode & 0o002 || ![0, process.getuid?.()].includes(stat.uid)))
        throw new Error(`Untrusted installed r5dctl entrypoint ${cli}: ${untrustedPackageFile(stat, 0o002, cli)}`);
      cliDirectory = path.join(root, "bin");
      privateDirectory(cliDirectory);
      const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
      // HOME intentionally points at the selected worktree. Disable Bun's
      // runtime transpiler cache for this embedded artifact so invoking otti
      // cannot create .bun files in user source.
      const install = async (name: string, wrapper: string) => {
        const file = path.join(cliDirectory!, name);
        // Unchanged: nothing to replace (on Windows a running otti.cmd holds its file).
        if (await fs.readFile(file, "utf8").then((current) => current === wrapper, () => false)) return;
        const temporary = `${file}.${randomBytes(8).toString("hex")}.next`;
        await fs.writeFile(temporary, wrapper, { mode: 0o700, flag: "wx" });
        try {
          renamePatiently(temporary, file);
        } catch (error) {
          await fs.rm(temporary, { force: true });
          throw error;
        }
      };
      // Git Bash runs the sh wrapper (by its shebang), cmd and PowerShell `otti.cmd`.
      await install("otti", agentOttiWrapper(quote(process.platform === "win32" ? msysPath(executable) : executable), quote(cli), quote(version)));
      if (process.platform === "win32") await install("otti.cmd", agentOttiCmdWrapper(executable, cli, version));
      // Releases of the transition from r5dctl to otti also wrote
      // `bin/r5dctl`, which agents' shells no longer get: every start
      // removes it.
      await fs.rm(path.join(cliDirectory, "r5dctl"), { force: true });
    }
    let current_grant = grant;
    const artifactDigest = createHash("sha256")
      .update(await fs.readFile(new URL(import.meta.url)))
      .digest("hex");
    /** The grant the keeper registers for a lease's adapter: the identity the
     * server minted, the artifact this process attests and the scope `register`
     * gives it: where it may start commands. */
    const adapterGrant = (next: PersonalWorkerGrant, startRoots: string[]): AdapterGrant => ({
      installationId: grant.installationId,
      workerId: grant.workerFence.resourceId,
      hello: next.workerHello,
      artifactDigest,
      principal: {
        id: next.workerHello.instanceId,
        role: "adapter",
        ownerId: next.workerHello.instanceId,
        tokenHash: tokenHash(token),
        userIds: [grant.userId],
        cwdRoots: startRoots,
        lanes: ["general", "utility"],
        credentialIds: [],
      },
    });
    /** Registers the adapter's grant with a generation's keeper, or restates
     * it: every start directory. A keeper that an earlier start of this remote
     * left running for another working directory refuses this one
     * (`grant_scope_exceeded`: its controller was not given it). Its adapter
     * then gets the root's file system alone, which every keeper allows, and
     * answers for the processes it runs, while a successor starts new commands
     * (after the first renewal, below). */
    async function register(generation: Generation, next: PersonalWorkerGrant) {
      try {
        await generation.controller.registerAdapter(adapterGrant(next, cwdRoots));
        generation.grantRoots = cwdRoots;
      } catch (error) {
        if (!(error instanceof ExecutorError && error.code === "grant_scope_exceeded") || cwdRoots.length === 1) throw error;
        await generation.controller.registerAdapter(adapterGrant(next, [hostRoot]));
        generation.grantRoots = [hostRoot];
      }
    }
    /** Gives a generation's keeper the authority of the adapter `next` names.
     *
     * The server mints a worker's adapter from the admitted release, and the
     * keeper binds each release to its one adapter for good: a retired adapter
     * is a permanent tombstone, and no other adapter may take its release. A
     * switch-back (a rollback of the server's release) re-admits the release
     * the last promotion displaced, and the server mints exactly the adapter
     * this worker had for it, which only serves again if it was never retired. So
     * the adapter of the release a worker leaves stays registered, and the
     * worker retires adapters only to make room for a new one (the keeper
     * holds two): every one but the authority's, which leaves the adapter of
     * the release the new one displaced. For a worker that followed the
     * promotions, what it retires belongs to a release the server retired
     * already: it keeps two live generations at most.
     *
     * An adapter the keeper has takes the authority first and is registered
     * again then: only the authority's adapter may restate its grant, and a
     * worker that updated since attests another artifact. A new adapter is
     * registered first, since the keeper gives the authority only to an
     * adapter it knows. Registration, retirement and the authority never stop
     * a run, and each step may be repeated, so a renewal that failed part way
     * is finished by the next one. */
    async function authorize(generation: Generation, next: PersonalWorkerGrant) {
      const { controller } = generation;
      const requested = next.workerHello.instanceId, releaseId = next.workerHello.releaseId;
      const status = (await controller.status()) as ExecutorStatus;
      const adapters = status.adapters ?? [];
      const known = adapters.find((adapter) => adapter.principalId === requested);
      if (known?.state === "retired")
        throw new ExecutorError("adapter_retired", `The keeper retired this worker's adapter of release ${releaseId} when the worker left that release, and a retired adapter never serves again: the worker takes work again once the server admits another release.`);
      if (known) {
        await controller.setAuthority(next.workerFence, next.leaseExpiresAt);
        await register(generation, next);
        return;
      }
      // The keeper would refuse the registration: it never retires anything for it.
      if (adapters.some((adapter) => adapter.ownerId === requested || adapter.releaseId === releaseId))
        throw new ExecutorError("grant_identity_conflict", `The keeper bound release ${releaseId} to another adapter of this worker, so it cannot register the one the server granted: the worker takes work again once the server admits another release.`);
      for (const adapter of adapters)
        if (adapter.state === "registered" && adapter.ownerId !== status.authority?.fence.ownerId) await controller.retireAdapter(adapter.principalId);
      await register(generation, next);
      await controller.setAuthority(next.workerFence, next.leaseExpiresAt);
    }
    /** Renews one generation's authority with `next`: the adapter's grant
     * when its hello changed (or the keeper is new to this process), else the
     * lease alone. */
    async function renewGeneration(generation: Generation, next: PersonalWorkerGrant) {
      const hello = canonicalJson(next.workerHello);
      if (!generation.client || generation.hello !== hello) {
        await authorize(generation, next);
        generation.client = adapterClient(generation, next.workerHello);
        generation.hello = hello;
      } else await generation.controller.setAuthority(next.workerFence, next.leaseExpiresAt);
    }
    /** An earlier generation's renewal runs beside the poll loop, one at a
     * time, with the latest grant: a keeper that is slow to answer delays
     * nothing of the worker's. One that refuses the lease as stale (its
     * authority lapsed while it did not answer) needs a new epoch, which a
     * rotation gives every keeper (`needsNewEpoch`). */
    function renewPrevious(generation: Generation, next: PersonalWorkerGrant) {
      generation.nextGrant = next;
      if (generation.renewal || stopped || generation.retiring) return;
      generation.renewal = (async () => {
        while (generation.nextGrant && !generation.retiring) {
          const grantToApply = generation.nextGrant;
          generation.nextGrant = null;
          try {
            await renewGeneration(generation, grantToApply);
            if (generation.refused?.logged) log(`the keeper of ${generation.name} (an earlier generation) renews its authority again`);
            generation.refused = null;
          } catch (error) {
            // A host that stops (or detaches) ends its renewals: nothing to
            // say; nor about a generation that is being retired.
            if (stopped || generation.retiring) return;
            const reason = error instanceof ExecutorError ? error.code : error instanceof Error ? error.message : String(error);
            // A keeper this process started on an existing store refuses the
            // epoch of the store's lapsed authority until it gets the next one,
            // which `needsNewEpoch` asks for: expected, so not logged.
            const expected = isStaleFence(error) && !generation.keeper.adopted;
            const logged = generation.refused?.reason === reason ? generation.refused.logged : !expected;
            if (generation.refused?.reason !== reason && !expected)
              log(`the keeper of ${generation.name} (an earlier generation) did not renew its authority (${reason}); its processes keep running, new commands are unaffected, and it is tried again with every poll`);
            generation.refused = { reason, since: generation.refused?.since ?? Date.now(), stale: isStaleFence(error), logged };
          }
        }
      })().finally(() => {
        generation.renewal = null;
      });
    }
    async function renew(value: unknown) {
      const next = PersonalWorkerGrant.parse(value);
      if (
        next.instanceId !== grant.instanceId ||
        next.installationId !== grant.installationId ||
        next.resourceId !== grant.resourceId ||
        next.userId !== grant.userId ||
        next.workerFence.installationId !== grant.installationId ||
        next.workerHello.installationId !== grant.installationId ||
        next.workerHello.role !== "worker-adapter" ||
        next.workerFence.resourceId !== grant.workerFence.resourceId ||
        next.workerHello.instanceId !== next.workerFence.ownerId
      )
        throw new Error("Personal worker resource identity changed; inspect retained keeper before rebinding");
      // Only the current generation's renewal decides whether this worker
      // takes work: the keeper new commands start with. One whose store takes
      // no renewal for a while starts nothing either: a successor may.
      try {
        await renewGeneration(current, next);
        storeRefusedAt = null;
      } catch (error) {
        if (!isStoreRefusal(error)) throw error;
        storeRefusedAt ??= performance.now();
        if (performance.now() - storeRefusedAt < STORE_REFUSAL_MS) throw error;
        current_grant = next;
        if (!(await replaceFailingKeeper())) throw error;
        await renewGeneration(current, next);
      }
      current_grant = next;
      for (const generation of previous) renewPrevious(generation, next);
      await applyCommandSlots(value);
    }
    /** Since when the current keeper's store takes no renewal (monotonic). */
    let storeRefusedAt: number | null = null;
    /** The attempt to start a successor beside a keeper whose store fails, in
     * flight, when the next one may be made (monotonic), and what the log last
     * said of it. */
    let replacement: Promise<boolean> | null = null, nextReplacementAt = 0, replacementNote = "";
    /** Why the current keeper can record nothing. */
    const currentProblem = () => storeProblem(root, current.keeper.storeFailure?.code);
    /**
     * New commands start again when the store of the current keeper fails
     * (`degraded`, or it takes no renewal), with nothing that runs touched.
     * With the same keeper, once it says that its store works again
     * (`host-store-recovery-v1`: it tries before it refuses a start). Else
     * with a successor beside it: what fails may be its own files alone, or it
     * is an earlier release's, which stays as it is. On a full disk a
     * successor could save nothing either, so it waits until there is room.
     * Answers whether new commands start. A start that was refused asks for
     * it, as does every maintenance pass; one attempt at a time.
     */
    function replaceFailingKeeper(): Promise<boolean> {
      return (replacement ??= (async () => {
        const failing = current.keeper, giveUpAt = performance.now() + KEEPER_RECOVERY_WAIT_MS;
        for (;;) {
          const status = await failing.status().catch(() => null);
          if (status && !status.degraded && storeRefusedAt === null) return true;
          const waits = failing.capabilities.includes(EXECUTOR_STORE_RECOVERY_CAPABILITY) && !lacksRoom(currentProblem());
          if (!waits || performance.now() >= giveUpAt) break;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (stopped) return false;
        const problem = currentProblem(), why = `keeper ${failing.pid} of release ${failing.version} can't save what commands print or how they end (${storeProblemReason(problem)})`;
        const note = (line: string) => {
          if (line !== replacementNote) log(line);
          replacementNote = line;
        };
        if (lacksRoom(problem)) {
          note(`${why}: no new command starts until there is room`);
          return false;
        }
        if (performance.now() < nextReplacementAt) return false;
        nextReplacementAt = performance.now() + SUCCESSOR_RETRY_MS;
        try {
          const ready = async (successor: Generation) => {
            await renewGeneration(successor, current_grant);
            if (stopped) throw new Error("the worker stops");
          };
          if (!(await succeed(why, ready))) return false;
        } catch (error) {
          if (stopped) return false;
          note(`${why}, and no other keeper could start beside it (${reasonOf(error)}): no new command starts; it is tried again every ${SUCCESSOR_RETRY_MS / 1000} s`);
          return false;
        }
        nextReplacementAt = performance.now() + SUCCESSOR_INTERVAL_MS;
        replacementNote = "";
        storeRefusedAt = null;
        await applyCommandSlots(current_grant);
        return true;
      })().finally(() => {
        replacement = null;
      }));
    }
    let slotsNote = "";
    /** The slots the current keeper admits commands against: the owner's
     * setting less what earlier generations' processes hold. */
    const effectiveSlots = () => {
      let general = commandSlots, terminals: number = TERMINAL_CAPACITY;
      for (const generation of previous) {
        const used = generation.keeper.lanes?.held ?? generation.keeper.lanes?.active;
        general -= used?.general ?? 0;
        terminals -= used?.[TERMINAL_LANE] ?? 0;
      }
      return { general: Math.max(1, general), [TERMINAL_LANE]: Math.max(0, terminals) };
    };
    /** Applies the command slots a register or poll reply asks for to
     * the keeper, which admits the next command against them. Never fails the
     * renewal that carries them: the lease must not depend on it. */
    async function applyCommandSlots(value: unknown) {
      const requested = requestedCommandSlots(value);
      if (requested !== undefined) commandSlots = requested ?? DEFAULT_COMMAND_SLOTS;
      const lanes = current.keeper.lanes?.capacity;
      if (!lanes) return;
      const target = effectiveSlots();
      const changed = (Object.keys(target) as Array<keyof typeof target>).filter((lane) => lanes[lane] !== target[lane]);
      if (!changed.length) return;
      // A keeper that cannot take new slots (an earlier release) keeps its own
      // terminal slots: only the command slots are worth a note.
      if (!changed.includes("general") && !current.keeper.capabilities.includes(EXECUTOR_CAPACITY_CAPABILITY)) return;
      let note: string;
      try {
        note = (await current.keeper.setCapacity(Object.fromEntries(changed.map((lane) => [lane, target[lane]]))))
          ? previous.length && target.general !== commandSlots
            ? `agent commands now run ${target.general} at once: ${commandSlots} less the ${commandSlots - target.general} processes earlier keepers still run`
            : `agent commands now run ${target.general} at once`
          : `${commandSlots} agent command slots apply once the keeper of release ${current.keeper.version ?? "unknown"} is replaced: it keeps its ${lanes.general} until a later start finds it idle`;
      } catch (error) {
        note = `${commandSlots} agent command slots not applied yet (${error instanceof ExecutorError ? error.code : error instanceof Error ? error.message : String(error)}); the next poll retries`;
      }
      if (note !== slotsNote) log(note);
      slotsNote = note;
    }
    /** Stages a conversation's credential snapshot for the keeper, which hands
     * it to the shells that reference it. Their search path is r5d's own
     * directory first (`agentSearchPath`): then AGENT_COMMAND_DIRECTORIES,
     * where the worker's tools are looked up too, or on Windows the
     * host's own Path. A credential an earlier start staged with another
     * search path is restaged with this one: on Windows that path holds the
     * host's own Path, which differs when the remote starts from another
     * console (PowerShell 7 puts its own directory first) or after an install
     * changed it. Any other difference is refused. Every generation's keeper
     * reads the same directory. What needs them has not begun: when the disk
     * takes none, it is refused with that reason. */
    const installCredentials = (values: z.infer<typeof ExecutorCredential>[]) =>
      stageCredentials(values).catch((error: unknown) => {
        const problem = unrecordedProblem(error, root);
        throw problem ? new WorkspaceError("reconciliation_required", storeProblemMessage(problem, true), true) : error;
      });
    async function stageCredentials(values: z.infer<typeof ExecutorCredential>[]) {
      const searchNames = cliDirectory ? Object.keys(agentSearchPath(cliDirectory)).map((name) => name.toLowerCase()) : [];
      const withoutSearchPath = (value: unknown) => {
        const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
        const env = record.env && typeof record.env === "object" ? (record.env as Record<string, unknown>) : {};
        return { ...record, env: Object.fromEntries(Object.entries(env).filter(([name]) => !searchNames.includes(name.toLowerCase()))) };
      };
      for (const source of values) {
        const credential = cliDirectory
          ? { ...source, env: { ...source.env, ...agentSearchPath(cliDirectory) } }
          : source;
        if (
          credential.installationId !== grant.installationId ||
          credential.userId !== grant.userId ||
          !/^product-[a-f0-9]{40}$/.test(credential.id)
        )
          throw new Error("Invalid personal credential scope");
        const destination = path.join(credentialsRoot, `${credential.id}-${credential.generation}.json`);
        const staged = stagedCredential(destination);
        if (staged !== undefined) {
          if (canonicalJson(staged) === canonicalJson(credential)) continue;
          if (!cliDirectory || canonicalJson(withoutSearchPath(staged)) !== canonicalJson(withoutSearchPath(credential)))
            throw Object.assign(new Error("Personal credential snapshot differs from the one staged under its generation"), { code: "EEXIST" });
        }
        // Written beside it and renamed: a disk that fills meanwhile leaves no
        // part of one behind.
        await durableJson(destination, credential);
      }
    }
    /** The credential snapshot staged in a file; undefined where there is none.
     * One that a full disk cut short, written in place by an earlier release,
     * counts as none: it would fail every start that needs it. */
    function stagedCredential(file: string): unknown {
      try {
        return readPrivateJson(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
        throw error;
      }
    }
    /**
     * Every KEEPER_MAINTENANCE_MS, for the earlier generations: a keeper of
     * another release whose processes have all ended is replaced by one of
     * this release in the same state directory, which answers for its
     * finished commands (and reads its store without the older release's
     * costs); a keeper of this release that holds no run any more is retired
     * (`retire`); a generation whose keeper is not open is opened again. New
     * commands never wait for it.
     */
    let maintaining = false;
    const order = (name: string) => generations.previous.indexOf(name);
    /**
     * Retires an earlier generation whose keeper, of this release, runs no
     * process and holds no run any more (`status.runs` 0): every run it had
     * was forgotten once its output was with the server
     * (`personal/command-output.ts`). Its keeper stops, the generations file
     * stops naming it (made durable before anything is deleted), and its
     * directory is deleted (on Windows also its socket).
     * Answers whether it retired it. A keeper that does not stop is opened
     * again by the next pass, and a file that cannot be written leaves the
     * generation named, to be retired by a later pass: nothing of it is
     * deleted before.
     */
    async function retire(generation: Generation): Promise<boolean> {
      const status = await generation.keeper.status().catch(() => null);
      const live = status ? Object.values(status.active ?? {}).reduce((sum, count) => sum + count, 0) : null;
      if (!status || status.keeper?.version !== version || live !== 0 || status.runs !== 0 || status.unknown !== 0) return false;
      generation.retiring = true;
      generation.nextGrant = null;
      await generation.renewal?.catch(() => undefined);
      const keeperName = generation.keeper.pid ? `keeper ${generation.keeper.pid}` : "keeper";
      const drop = () => {
        const index = previous.indexOf(generation);
        if (index >= 0) previous.splice(index, 1);
      };
      try {
        await generation.keeper.shutdown();
      } catch (error) {
        // It may still run: the next pass adopts it again (or starts a
        // keeper there), and tries its retirement again.
        drop();
        leaveUnopened(generation.name);
        throw error;
      }
      drop();
      const next: KeeperGenerations = { ...generations, previous: generations.previous.filter((name) => name !== generation.name) };
      try {
        writeKeeperGenerations(root, next);
      } catch (error) {
        // Still named: the next pass starts a keeper there, and retires it again.
        leaveUnopened(generation.name);
        throw error;
      }
      generations = next;
      let leftover = "";
      try {
        removeGenerationFiles(generation.name);
      } catch (error) {
        leftover = `; deleting its files did not finish (${error instanceof Error ? error.message : String(error)}) and is tried again every ${KEEPER_MAINTENANCE_MS / 1000} s`;
      }
      log(`retired ${generation.name}, an earlier keeper generation that held no command any more: its ${keeperName} stopped and its directory was deleted${leftover}`);
      return true;
    }
    maintenance = setInterval(() => {
      if (maintaining || stopped) return;
      maintaining = true;
      void (async () => {
        if (current.keeper.degraded) await replaceFailingKeeper();
        for (const generation of [...previous]) {
          if (stopped) return;
          if (generation.keeper.version === version || generation.keeper.liveRuns !== 0 || !(await generation.keeper.idle())) continue;
          // Nothing new ever starts there: an idle one stays idle. It is
          // opened again below, where an idle keeper of another release is
          // replaced (keeper.ts).
          log(`keeper ${generation.keeper.pid} of release ${generation.keeper.version} (${generation.name}) has no process left; replacing it with a keeper of this release, which answers for its finished commands`);
          generation.keeper.detach();
          previous.splice(previous.indexOf(generation), 1);
          leaveUnopened(generation.name);
        }
        for (const generation of [...previous]) {
          if (stopped) return;
          if (generation.keeper.version !== version || generation.keeper.liveRuns !== 0) continue;
          await retire(generation).catch((error: unknown) => {
            log(`${generation.name}, an earlier keeper generation that holds no command any more, was not retired (${error instanceof Error ? error.message : String(error)}); it is tried again in ${KEEPER_MAINTENANCE_MS / 1000} s`);
          });
        }
        if (stopped) return;
        removeRetiredLeftovers();
        for (const [name, { retryAt }] of [...unopened]) {
          if (stopped) return;
          if (performance.now() < retryAt) continue;
          try {
            const opened = await openGeneration(name);
            if (stopped) {
              opened.keeper.detach();
              return;
            }
            unopened.delete(name);
            previous.push(opened);
            previous.sort((left, right) => order(left.name) - order(right.name));
            renewPrevious(opened, current_grant);
            log(`keeper ${opened.keeper.pid} (release ${opened.keeper.version}) answers for ${name}, an earlier generation`);
          } catch (error) {
            // Logged when it was found; tried again next time.
            leaveUnopened(name, error);
          }
        }
      })().finally(() => {
        maintaining = false;
      });
    }, KEEPER_MAINTENANCE_MS);
    maintenance.unref?.();
    // An adopted keeper whose store fails keeps what it runs; new commands
    // start with a successor, where one can.
    if (current.keeper.degraded) await replaceFailingKeeper();
    await renew(grant);
    // An adopted keeper that an earlier start left running for another working
    // directory starts no command in this one: a successor does, and it keeps
    // the processes it runs. Where none can start, the remote refuses commands
    // and says why (`startDirectoryRefusalMessage`).
    if (current.grantRoots.length < cwdRoots.length && (await succeed(`keeper ${current.keeper.pid} was started for another working directory than ${options.cwd}`)))
      await renew(grant);
    /** An earlier generation's client once its keeper took this process's
     * authority: right after a start its renewal is still in flight, and a
     * request about one of its runs waits for it, at most
     * EARLIER_KEEPER_READY_WAIT_MS. */
    async function readyClient(generation: Generation): Promise<HostExecutorClient | null> {
      if (generation.client) return generation.client;
      if (!generation.renewal) renewPrevious(generation, current_grant);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        generation.renewal?.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, EARLIER_KEEPER_READY_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      return generation.client;
    }
    const routed = new RoutedExecutorClient(() => ({
      current: current.client!,
      previous: previous.map((generation) => ({ client: () => generation.client, ready: () => readyClient(generation) })),
      unopened: !unopened.size ? "none" : [...unopened.values()].every(({ ended }) => ended) ? "unreadable" : "unanswered",
    }), async (refusal, refusals) => {
      if (refusals > 1 || !(await replaceFailingKeeper())) throw new ExecutorError(refusal.code, degradedKeeperMessage(current.keeper.capabilities, currentProblem()), true);
    });
    /** What the runtime and a remote treat as the keeper: the current
     * generation's, while detaching, stopping and the idle gate cover every
     * generation's. */
    const keeper = {
      get socketPath() {
        return current.keeper.socketPath;
      },
      get pid() {
        return current.keeper.pid;
      },
      get version() {
        return current.keeper.version;
      },
      get startedAt() {
        return current.keeper.startedAt;
      },
      get adopted() {
        return current.keeper.adopted;
      },
      get identity(): KeeperIdentity | null {
        const identity = current.keeper.identity;
        if (!identity) return null;
        const predecessors = previous.flatMap((generation) => {
          const facts = generation.keeper;
          return facts.version && facts.startedAt
            ? [{ version: facts.version, startedAt: facts.startedAt, liveRuns: facts.liveRuns ?? null, renewing: generation.refused === null }]
            : [];
        });
        return predecessors.length ? { ...identity, predecessors } : identity;
      },
      get capabilities() {
        return current.keeper.capabilities;
      },
      get lanes() {
        return current.keeper.lanes;
      },
      get liveRuns() {
        return current.keeper.liveRuns;
      },
      get degraded() {
        return current.keeper.degraded;
      },
      get storeFailure() {
        return current.keeper.storeFailure;
      },
      get answeredAt() {
        return current.keeper.answeredAt;
      },
      setCapacity: (capacity: Parameters<PersonalKeeper["setCapacity"]>[0]) => current.keeper.setCapacity(capacity),
      status: () => current.keeper.status(),
      /** No run is live in any generation's keeper. */
      async idle() {
        return (await Promise.all([current, ...previous].map((generation) => generation.keeper.idle()))).every(Boolean);
      },
      detach() {
        stopMaintenance();
        for (const generation of [current, ...previous]) generation.keeper.detach();
      },
      /** Stops every generation's keeper. */
      async shutdown(timeoutMs?: number) {
        stopMaintenance();
        // A successor that is starting is stopped with the others.
        await replacement?.catch(() => undefined);
        await allStopped([...previous, current].map((generation) => generation.keeper.shutdown(timeoutMs)));
      },
    } satisfies PersonalKeeper;
    return {
      grant,
      keeper,
      get controller() {
        return current.controller;
      },
      hostRoot,
      cliDirectory,
      /** The executor client of the current authority: new runs start with the
       * current generation's keeper, and a run an earlier generation's keeper
       * has is reached there (`RoutedExecutorClient`). */
      get client() {
        return routed;
      },
      /** Why new commands are refused while no keeper of this worker can
       * record them (`status.degraded`). */
      degradedMessage: () => degradedKeeperMessage(current.keeper.capabilities, currentProblem()),
      /** The current lease's grant, renewed by every answered poll. */
      get current() {
        return current_grant;
      },
      /** What the keepers run, for the worker's load report: agent
       * command slots in use, the slots they apply and the slots the server
       * asks for (they differ while an adopted older keeper cannot change
       * them), and terminals. Earlier generations' processes count as theirs.
       * A run whose processes could not be confirmed stopped keeps its slot in
       * use. Null while a dead keeper is being replaced. */
      get slots() {
        const lanes = current.keeper.lanes;
        const used = lanes?.held ?? lanes?.active;
        if (!lanes || !used) return null;
        let commands = used.general, commandTotal = lanes.capacity.general, terminals = used[TERMINAL_LANE], terminalTotal = lanes.capacity[TERMINAL_LANE];
        for (const generation of previous) {
          const earlier = generation.keeper.lanes?.held ?? generation.keeper.lanes?.active;
          commands += earlier?.general ?? 0;
          commandTotal += earlier?.general ?? 0;
          terminals += earlier?.[TERMINAL_LANE] ?? 0;
          terminalTotal += earlier?.[TERMINAL_LANE] ?? 0;
        }
        return {
          commands: { used: commands, total: commandTotal, target: commandSlots },
          terminals: { used: terminals, total: terminalTotal },
        };
      },
      /** The agent commands the keepers run, by their latest statuses. A run
       * whose processes could not be confirmed stopped keeps its slot in use,
       * but isn't one of them. */
      get commands(): number {
        return [current, ...previous].reduce((sum, generation) => sum + (generation.keeper.lanes?.active.general ?? 0), 0);
      },
      /** Why the worker should register a new boot id, whose higher epoch
       * every keeper takes, or null: an earlier generation's keeper refuses
       * its lease as stale. A keeper this process started on an existing
       * store (one it replaced, or one that had died) always does once, since
       * the store's lapsed authority has the current epoch; an adopted one
       * does when its authority lapsed while it did not answer. At most once
       * every KEEPER_EPOCH_RETRY_MS. */
      needsNewEpoch(): string | null {
        const stale = previous.filter((generation) => generation.refused?.stale);
        if (!stale.length || Date.now() - lastEpochRequest < KEEPER_EPOCH_RETRY_MS) return null;
        lastEpochRequest = Date.now();
        return stale.every((generation) => !generation.keeper.adopted)
          ? `the keeper of ${stale.map((generation) => generation.name).join(", ")} (an earlier generation) started anew on its store and takes the next epoch`
          : `the executor authority of the keeper of ${stale.map((generation) => generation.name).join(", ")} (an earlier generation) lapsed while it did not answer`;
      },
      renew,
      installCredentials,
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
