import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { z } from "zod";
import { RuntimeHello, RuntimeId, OwnershipFence, canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { AGENT_COMMAND_DIRECTORIES } from "@ricsam/r5d-api/client-identity";
import { CommandSlots, DEFAULT_COMMAND_SLOTS } from "@ricsam/r5d-api/worker-capacity";
import { HostExecutorClient } from "../runtime/client";
import { tokenHash } from "../runtime/executor";
import { EXECUTOR_CAPABILITY, EXECUTOR_PIPE_TERMINAL_CAPABILITY, EXECUTOR_RELEASE_CAPABILITY, ExecutorCredential, ExecutorError, WINDOWS_SOCKET_PATH_MAX, type AdapterGrant, type ExecutorStatus } from "../runtime/protocol";
import { privateDirectory, readPrivateJson, renamePatiently } from "../runtime/storage";
import { environmentName } from "../runtime/host-environment";
import { othersMayChange } from "@ricsam/r5d-api/private-access";
import { GitIdentity, ProjectGitAttribution } from "../runtime/workspace/git-identity";
import { openPersonalKeeper, type PersonalKeeper } from "./keeper";
import { untrustedPackageFile } from "./cli-entrypoint";
import { WORKER_LOG } from "../log-prefix";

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

async function personalExecutorToken(root: string, grant: PersonalWorkerGrant): Promise<string> {
  const identity = { installationId: grant.installationId, userId: grant.userId, resourceId: grant.resourceId, instanceId: grant.instanceId, workerId: grant.workerFence.resourceId };
  const file = path.join(root, "executor-identity.json");
  try {
    const handle = await fs.open(file, "wx", 0o600);
    try {
      await handle.writeFile(canonicalJson({ version: 1, ...identity, token: randomBytes(32).toString("hex") }));
      await handle.sync();
    } finally { await handle.close(); }
    // Windows opens no directory for an fsync, and NTFS journals its directories.
    if (process.platform !== "win32") {
      const directory = await fs.open(root, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await fs.lstat(file);
  if (stat.nlink !== 1) throw new Error("Personal executor identity must be a private single-link file");
  const stored = z.object({ version: z.literal(1), installationId: RuntimeId, userId: RuntimeId, resourceId: RuntimeId, instanceId: RuntimeId, workerId: RuntimeId, token: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(readPrivateJson(file));
  const { token, version: _, ...bound } = stored;
  if (canonicalJson(bound) !== canonicalJson(identity)) throw new Error("Personal executor identity changed; retain the original keeper");
  return token;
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
/** Why a keeper refuses every start (`reconciliation_required`): a current
 * keeper refuses only when its store failed, and its refusal says
 * so; an older one, which the worker keeps while its processes run, also
 * refuses while one of its runs could not be confirmed stopped. */
export function keeperRefusalMessage(error: ExecutorError, keeperCapabilities: readonly string[]) {
  if (keeperCapabilities.includes(EXECUTOR_RELEASE_CAPABILITY) && error.message && error.message !== error.code) return error.message;
  return "This worker's keeper, of an earlier release that the worker keeps while its processes run, starts no new process while one of its processes could not be confirmed stopped: otti ps list shows that process as unresolved. It starts processes again once that process has ended, and the worker replaces the keeper the next time it starts with no process running.";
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
 * it names the CLI's command in the CLI's launch record (`R5D_CLIENT_LAUNCH`)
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
    `export R5D_CLIENT_LAUNCH='{"package":"@ricsam/r5dctl","method":"package","registry":null,"command":"otti"}'`,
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
    `set "R5D_CLIENT_LAUNCH={"package":"@ricsam/r5dctl","method":"package","registry":null,"command":"otti"}"`,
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

/** Where a personal keeper listens. On macOS and Linux, `<state>/executor/
 * executor.sock`. On Windows AF_UNIX takes at most 107 bytes of path, which
 * that layout exceeds for many roots (117 for a root in `%LOCALAPPDATA%\…`),
 * so the socket is `<root>\personal\<worker key>.sock` beside the worker's
 * state directory, in the root's private directory as well. */
export function personalExecutorSocketPath(stateRoot: string): string {
  if (process.platform !== "win32") return path.join(stateRoot, "executor", "executor.sock");
  const socketPath = path.join(path.dirname(stateRoot), `${path.basename(stateRoot)}.sock`);
  if (Buffer.byteLength(socketPath) > WINDOWS_SOCKET_PATH_MAX)
    throw new Error(
      `The keeper's socket ${socketPath} is ${Buffer.byteLength(socketPath)} bytes long, and Windows takes at most ${WINDOWS_SOCKET_PATH_MAX}: start the remote with a shorter --root (at most ${WINDOWS_SOCKET_PATH_MAX - (Buffer.byteLength(socketPath) - Buffer.byteLength(path.dirname(path.dirname(stateRoot))))} bytes).`,
    );
  return socketPath;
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

/** The keeper process that owns a personal client's shells and PTYs, and the
 * authority this worker process holds over it. Shared by a worker with a
 * workspace and a remote: both run every command through it, so its
 * runs outlive the worker process across an update restart. The keeper is
 * started or adopted here; `release` leaves it to the next worker process
 * (or stops a keeper this call started) when the caller's own startup fails.
 * Agents' shells get the worker's bundled CLI in `<root>/bin` as `otti`
 * (`agentOttiWrapper`), and only as `otti`; on
 * Windows also as `otti.cmd` (`agentOttiCmdWrapper`). `cwd`: a remote's
 * working directory, whose drive commands may start on too (Windows). */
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
  // Where commands may start: anywhere on the host, which on Windows is each
  // drive's root, the root's and the remote's working directory's.
  const cwdRoots = [...new Set([hostRoot, ...(options.cwd ? [path.parse(path.resolve(options.cwd)).root] : [])])];
  privateDirectory(credentialsRoot);
  const token = await personalExecutorToken(root, grant),
    controllerId = `controller-${createHash("sha256").update(grant.instanceId).digest("hex").slice(0, 24)}`,
    stateDir = path.join(root, "executor"),
    socketPath = personalExecutorSocketPath(root);
  // The Windows socket sits beside the state directory, in the root's own private directory.
  if (process.platform === "win32") privateDirectory(path.dirname(socketPath));
  const controller = new HostExecutorClient({
    socketPath,
    principalId: controllerId,
    token,
    hello: { ...grant.workerHello, instanceId: controllerId, role: "scheduler", capabilities: [EXECUTOR_CAPABILITY] },
    timeoutMs: 10000,
  });
  const keeper: PersonalKeeper = await openPersonalKeeper({
    version: options.version ?? "development",
    controller,
    executor: {
      installationId: grant.installationId,
      workerId: grant.workerFence.resourceId,
      instanceId: `keeper-${grant.resourceId}`,
      releaseId: "personal-keeper-v1",
      stateDir,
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
  /** A keeper this call started has no runs; an adopted one keeps its
   * predecessor's processes and is left running for the next attempt. */
  async function release() {
    if (keeper.adopted) keeper.detach();
    else
      await keeper.shutdown().catch((stop: unknown) => {
        process.stderr.write(`${WORKER_LOG} personal keeper stop after a failed start: ${stop instanceof Error ? stop.message : String(stop)}\n`);
      });
  }
  try {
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
      await install("otti", agentOttiWrapper(quote(process.platform === "win32" ? msysPath(executable) : executable), quote(cli), quote(options.version ?? "development")));
      if (process.platform === "win32") await install("otti.cmd", agentOttiCmdWrapper(executable, cli, options.version ?? "development"));
      // Releases of the transition from r5dctl to otti also wrote
      // `bin/r5dctl`, which agents' shells no longer get: every start
      // removes it.
      await fs.rm(path.join(cliDirectory, "r5dctl"), { force: true });
    }
    // Fields an older adopted keeper would refuse are sent only once its
    // hello advertises them.
    const capabilities = () => keeper.capabilities;
    let client = new HostExecutorClient({
      socketPath,
      principalId: grant.workerHello.instanceId,
      token,
      hello: grant.workerHello,
      timeoutMs: 10000,
    }, capabilities);
    let current = grant, installed = false;
    const artifactDigest = createHash("sha256")
      .update(await fs.readFile(new URL(import.meta.url)))
      .digest("hex");
    /** The grant the keeper registers for a lease's adapter: the identity the
     * server minted, the artifact this process attests and the controller's
     * own scope. */
    const adapterGrant = (next: PersonalWorkerGrant): AdapterGrant => ({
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
        cwdRoots: [hostRoot],
        lanes: ["general", "utility"],
        credentialIds: [],
      },
    });
    /** Gives the keeper's authority to the adapter `next` names.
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
    async function authorize(next: PersonalWorkerGrant) {
      const requested = next.workerHello.instanceId, releaseId = next.workerHello.releaseId;
      const status = (await controller.status()) as ExecutorStatus;
      const adapters = status.adapters ?? [];
      const known = adapters.find((adapter) => adapter.principalId === requested);
      if (known?.state === "retired")
        throw new ExecutorError("adapter_retired", `The keeper retired this worker's adapter of release ${releaseId} when the worker left that release, and a retired adapter never serves again: the worker takes work again once the server admits another release.`);
      if (known) {
        await controller.setAuthority(next.workerFence, next.leaseExpiresAt);
        await controller.registerAdapter(adapterGrant(next));
        return;
      }
      // The keeper would refuse the registration: it never retires anything for it.
      if (adapters.some((adapter) => adapter.ownerId === requested || adapter.releaseId === releaseId))
        throw new ExecutorError("grant_identity_conflict", `The keeper bound release ${releaseId} to another adapter of this worker, so it cannot register the one the server granted: the worker takes work again once the server admits another release.`);
      for (const adapter of adapters)
        if (adapter.state === "registered" && adapter.ownerId !== status.authority?.fence.ownerId) await controller.retireAdapter(adapter.principalId);
      await controller.registerAdapter(adapterGrant(next));
      await controller.setAuthority(next.workerFence, next.leaseExpiresAt);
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
      let successor = client;
      if (!installed || canonicalJson(next.workerHello) !== canonicalJson(current.workerHello)) {
        await authorize(next);
        successor = new HostExecutorClient({
          socketPath,
          principalId: next.workerHello.instanceId,
          token,
          hello: next.workerHello,
          timeoutMs: 10000,
        }, capabilities);
      } else await controller.setAuthority(next.workerFence, next.leaseExpiresAt);
      client = successor;
      current = next;
      installed = true;
      await applyCommandSlots(value);
    }
    let slotsNote = "";
    /** Applies the command slots a register or poll reply asks for to
     * the keeper, which admits the next command against them. Never fails the
     * renewal that carries them: the lease must not depend on it. */
    async function applyCommandSlots(value: unknown) {
      const requested = requestedCommandSlots(value);
      if (requested !== undefined) commandSlots = requested ?? DEFAULT_COMMAND_SLOTS;
      const applied = keeper.lanes?.capacity.general;
      if (applied === undefined || applied === commandSlots) return;
      let note: string;
      try {
        note = (await keeper.setCapacity({ general: commandSlots }))
          ? `agent commands now run ${commandSlots} at once`
          : `${commandSlots} agent command slots apply once the keeper of release ${keeper.version ?? "unknown"} is replaced: it keeps its ${applied} until a later start finds it idle`;
      } catch (error) {
        note = `${commandSlots} agent command slots not applied yet (${error instanceof ExecutorError ? error.code : error instanceof Error ? error.message : String(error)}); the next poll retries`;
      }
      if (note !== slotsNote) process.stderr.write(`${WORKER_LOG} ${note}\n`);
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
     * changed it. Any other difference is refused. */
    async function installCredentials(values: z.infer<typeof ExecutorCredential>[]) {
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
        const destination = path.join(credentialsRoot, `${credential.id}-${credential.generation}.json`),
          data = canonicalJson(credential);
        try {
          const handle = await fs.open(destination, "wx", 0o600);
          try {
            await handle.writeFile(data);
            await handle.sync();
          } finally {
            await handle.close();
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const staged = readPrivateJson(destination);
          if (canonicalJson(staged) === data) continue;
          if (!cliDirectory || canonicalJson(withoutSearchPath(staged)) !== canonicalJson(withoutSearchPath(credential))) throw error;
          const temporary = `${destination}.${randomBytes(8).toString("hex")}.next`;
          await fs.writeFile(temporary, data, { mode: 0o600, flag: "wx" });
          try {
            renamePatiently(temporary, destination);
          } catch (rename) {
            await fs.rm(temporary, { force: true });
            throw rename;
          }
        }
      }
    }
    await renew(grant);
    return {
      grant,
      keeper,
      controller,
      hostRoot,
      cliDirectory,
      /** The executor client of the current authority. */
      get client() { return client; },
      /** The current lease's grant, renewed by every answered poll. */
      get current() { return current; },
      /** What the keeper runs, for the worker's load report: agent
       * command slots in use, the slots it applies and the slots the server
       * asks for (they differ while an adopted older keeper cannot change
       * them), and terminals. A run whose processes could not be confirmed
       * stopped keeps its slot in use. Null while a dead keeper is
       * being replaced. */
      get slots() {
        const lanes = keeper.lanes;
        const used = lanes?.held ?? lanes?.active;
        return lanes && used
          ? {
              commands: { used: used.general, total: lanes.capacity.general, target: commandSlots },
              terminals: { used: used[TERMINAL_LANE], total: lanes.capacity[TERMINAL_LANE] },
            }
          : null;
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
