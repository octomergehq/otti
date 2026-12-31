import path from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactRequest } from "@ricsam/r5d-api/artifact-transfer";
import { OwnedArtifactStore, ArtifactError } from "../runtime/workspace/owned-artifacts";
import { CHECKOUT_LEAVING_CODE, WORKER_PUBLICATION_MAX_CHECKOUTS, WorkerCheckoutInventory, checkoutInventoryHeads, WorkerStateSnapshot, BRANCH_REPLACED_CODE, RESET_UNFINISHED_CODE, UNHELD_NAMES_CODE, WorkerWorkspaceAnnouncement, type WorkerPublicationState } from "@ricsam/r5d-api/worker-state";
import { isPersonalMutation } from "./action-class";
import { publicationFailureDetail, TRANSIENT_PUBLICATION_CODES } from "./publication-refusal";
import { PersonalTcpManager } from "./tcp";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { z } from "zod";
import { RuntimeId, OperationEnvelope, WorkspacePublicationReport, canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { selectWorkerShell, ShellName, type WorkerShell } from "@ricsam/r5d-api/client-identity";
import type { AgentSearchPath } from "./search-path";
import { resolveWorkerShell } from "./shell";
import { ExecutorCredential, EXECUTOR_PTY_CAPABILITY, EXECUTOR_TERMINAL_CAPABILITY, isDefiniteStartRejection } from "../runtime/protocol";
import { terminalsUnavailableReason } from "../runtime/pty-support";
import { interactiveShellArgv } from "../runtime/shell-command";
import { replaceFile, WINDOWS } from "../runtime/workspace/host-files";
import { privateDirectory, readPrivateJson } from "../runtime/storage";
import { commandLimitMessage, keeperRefusalMessage, openPersonalExecutorHost, PersonalWorkerGrant, TERMINAL_LANE, terminalLimitMessage, terminalOpenPayload } from "./executor-host";
import { refuseUnrunnableShellCommand, remoteProcessHolder } from "./remote";
import { PersonalRunRequest } from "./run-protocol";
import { WorkspaceAuthority, checkoutRelocation, slugRenameTransition, CHECKOUT_NOT_IN_SNAPSHOT_CODE, unheldCheckout, WORKSPACE_SYNC_STARTING_CODE, WORKSPACE_SYNC_UNAVAILABLE_CODE, workspaceSyncStarting, workspaceSyncUnavailable, workspaceSyncUnavailableReason, type WorkspaceSyncFailure } from "../runtime/workspace/authority";
import { settleWorkspaceLock } from "../runtime/workspace/lock";
import { ApprovedWorkbench, WorkspaceError, linkedCheckoutSegments } from "../runtime/workspace/contracts";
import { WorkspaceSearch } from "../runtime/workspace/search";
import { WorkspaceStorageClient, type StorageTransport } from "../runtime/workspace/storage-client";
import { SHORT_PLATFORM_FAILURES, StorageRefusalError } from "../runtime/workspace/storage-refusals";
import { BranchName, GitOid, StorageId } from "../runtime/workspace/storage-wire";
import { gitHistorySupport } from "../runtime/workspace/git-history";
import { GIT_MISSING_CODE, gitDirectoriesTooLongBy } from "../runtime/workspace/git-program";
import { gitVersion } from "../runtime/workspace/git-version";
import { openGitChannel, type GitChannel } from "./git-channel";
import { gitChannelSocketPath, prepareKeeperSocketDirectory } from "./keeper-socket";
import { CHECKOUT_KEPT_CODE, CHECKOUT_KEPT_DETAIL, folderGone, SyncStoppedError, WorkspaceSync } from "../runtime/workspace/sync/engine";
import { checkoutLeaving } from "../runtime/workspace/sync/leaving";
import { Inclusion, probeCaseInsensitive } from "../runtime/workspace/sync/scope";
import { relayWorkspaceStore } from "../runtime/workspace/sync/store-client";
import { workspacePathViolation } from "../runtime/workspace/sync/format";
import { isDiskFailure, unrecordedProblem, unrecordedRequestMessage } from "../runtime/store-problem";
import { msysPath } from "@ricsam/r5d-api/host-paths";
import { WORKER_COMMAND, WORKER_LOG, workerNamed } from "../log-prefix";
import type { WorkerRemovalProblem } from "@ricsam/r5d-api/worker-removal";
import { WORKER_CANNOT_SAVE_CODE } from "@ricsam/r5d-api/worker-execution";
import { installationDirectory, WorkerSettingError } from "./state-paths";
import { repairMovedState } from "./state-repair";
import { RUN_RECORD_COMPACTION, type CommandOutputSource } from "./command-output";
import type { SessionFolders } from "./deleted-sessions";
import { WORKSPACE_STATE_DATABASE } from "../runtime/workspace/state-store";

export { PersonalWorkerGrant } from "./executor-host";
const Workbench = z
  .object({
    id: StorageId,
    repositoryId: StorageId,
    branch: BranchName,
    sessionId: RuntimeId,
    rootProfile: z.enum(["account", "project"]).default("project"),
    slug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/).optional(),
    remoteUrl: z.string().max(2048).optional(),
    baseCommitHash: GitOid.optional(),
  })
  .strict();
export const PersonalWorkspaceRequest = z
  .object({
    protocol: z.literal(1),
    userId: RuntimeId,
    sessionId: RuntimeId,
    workbench: Workbench,
    sharedWorkbenches: z.array(Workbench).max(32).optional(),
    kind: z.enum(["inspect", "terminal", "product", "agent", "tcp"]),
    command: z.record(z.string(), z.unknown()),
    credentials: z.array(ExecutorCredential).max(32).optional(),
    remediation: z.literal(true).optional(),
  })
  .strict();
export type PersonalWorkerRuntime = Awaited<ReturnType<typeof openPersonalWorkerRuntime>>;
/** `publicationCheck`: paths whose state to report (with the exact bytes of a
 * name that is not UTF-8). What a remediation publishes is not part of it:
 * its confirmation answers that (`publishedChanges`). */
const PublicationCheckCommand = z
  .object({
    method: z.literal("publicationCheck"),
    paths: z.array(z.object({ path: z.string().min(1).max(16_400), hex: z.string().regex(/^(?:[0-9a-f]{2}){1,4096}$/).optional() }).strict()).max(50).optional(),
  })
  .strict();
/** The server's `sync` action: a
 * cycle now, answering the base's sequence after it; with `atLeast`, once
 * the base is at least that sequence. */
const SyncCommand = z.object({ method: z.literal("sync"), atLeast: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }).strict();
/** The server's `prepareBranch` action (a branch created on
 * this worker): the source checkout's history published, and with `carry`
 * its directory's tree as this worker's disk holds it, uploaded. */
const PrepareBranchCommand = z.object({ method: z.literal("prepareBranch"), sourceDirectory: z.string().min(1).max(4096), carry: z.boolean() }).strict();
/** `releaseCarry` (workspace snapshots): the server gave up creating a
 * branch from `sourceDirectory` after a carry (its creation failed), so the
 * hold the carry set on this worker's publications ends now. */
const ReleaseCarryCommand = z.object({ method: z.literal("releaseCarry"), sourceDirectory: z.string().min(1).max(4096) }).strict();
/** What `publicationState()` reports; the client adds its boot id. */
export type PublicationCycleState = Omit<WorkerPublicationState, "bootId">;
/** Cycles a transient refusal must persist before it is reported: one
 * that clears itself on the next cycle is not a publication problem. */
const TRANSIENT_REPORT_CYCLES = 3;
/** Another worker published first, and the next cycle publishes again: only a
 * run of those that lasts this long is reported. */
const LOST_RACES_REPORT_MS = 5 * 60_000;
/** A manifest row a request approved this recently is never dropped: the
 * request's next step (hydration, a shell) may still need it. */
const MANIFEST_PRUNE_GRACE_MS = 10 * 60_000;
/** How often a server without the inventory is asked again. */
const INVENTORY_PROBE_MS = 30 * 60_000;
/** Each history run installs missing checkouts for at most this long,
 * starting no more than INSTALLS_PER_CYCLE; the next run goes on at once. */
const INSTALL_BUDGET_MS = 25_000;
const INSTALLS_PER_CYCLE = 20;
/** For how long neither a cycle nor a history run starts by itself, once those
 * under way have ended, so that an update finds a moment without either; how long
 * the pause waits for those to end (a fetch may take minutes, and nothing goes out
 * meanwhile); and how long they go on before the next pause. */
const PAUSE_MS = 30_000;
const PAUSE_WAITS_MS = 60_000;
const PAUSES_APART_MS = 90_000;
/** A failed installation is tried again after this long, doubling, at most
 * an hour apart. */
const INSTALL_RETRY_MS = 2 * 60_000;
/** A checkout without its `.git` that can't get one yet (`reconnectCheckouts`)
 * is looked at again after this long. */
const RECONNECT_RETRY_MS = 65_000;
/** Why a start's reset leaves a checkout as it is (`resetProjectCheckouts`):
 * its branch was deleted, or the server has no copy of it to install. Any
 * other failure may pass. */
const RESET_REFUSALS: ReadonlySet<string> = new Set(["archived", "invalid_input", "conflict", "not_found", "empty_repository", CHECKOUT_NOT_IN_SNAPSHOT_CODE]);
/** How long one storage greeting serves every history request. */
const HISTORY_GREETING_MS = 10_000;
/** A checkout history step that failed is tried again after this long,
 * doubling up to HISTORY_RETRY_MAX_MS: the failure's own recovery, never a
 * periodic sweep. */
const HISTORY_RETRY_MS = 30_000;
const HISTORY_RETRY_MAX_MS = 10 * 60_000;
/** An engine that failed to open is tried again at a poll after this long,
 * doubling up to ACTIVATION_RETRY_MAX_MS. */
const ACTIVATION_RETRY_MS = 5_000;
const ACTIVATION_RETRY_MAX_MS = 5 * 60_000;
/** Why the engine did not open, for its refusals and the publication state:
 * a typed refusal's code, else the error's own (SQLite's `SQLITE_NOTADB`
 * for a damaged state file), with its message. */
function openFailureOf(error: unknown): WorkspaceSyncFailure {
  const own = (error as { code?: unknown } | null)?.code;
  const code = error instanceof WorkspaceError || error instanceof StorageRefusalError ? error.code : typeof own === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(own) ? own : "open_failed";
  const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, 240);
  return { code, ...(detail ? { detail } : {}) };
}
/** How a storage request names its scope: a conversation's checkout, the
 * account's workspace store (`account`), or the account's project
 * history, for the checkout a publication comes from. */
export type StorageScope = { sessionId: string } | { scope: "account" } | { scope: "history"; workbench?: string };
/** The Git proxy wrapper Git runs for a checkout's `otti` remote. */
export const GIT_PROXY_COMMAND = "otti-git-proxy";
/** The wrapper's name before agents' shells took Octomerge's names:
 * removed once no repository's history remote names it any more. */
const RETIRED_GIT_PROXY_COMMAND = "r5d-git-proxy";
const GIT_PROXY_ENTRYPOINT = fileURLToPath(new URL(`./git-proxy-main${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));

/** The host owns this keeper independently of every server generation, any of which may be replaced.
 * The executor runs in a separate keeper process (`./keeper`) so that its
 * shells and PTYs outlive this worker process across an update restart: a
 * handover close leaves them running and the next worker process adopts them. */
export async function openPersonalWorkerRuntime(options: {
  root: string;
  /** Startup renewals retain keeper authority while workspace validation runs. */
  onStartupRenew?: (renew: (value: unknown) => Promise<void>) => void;
  grant: z.infer<typeof PersonalWorkerGrant>;
  /** The relay's storage transport for one scope (`StorageScope`). */
  storage: (scope: StorageScope) => StorageTransport;
  /** The checkout inventory the server keeps for this worker; an
   * older server answers `personal_route_not_found`. `signal` cancels it
   * when the worker stops: it is a read for this process's own cycle. */
  inventory?: (signal: AbortSignal) => Promise<unknown>;
  cliEntrypoint?: string;
  /** Authenticated transport for the engine's stop reports: the server
   * elects one incident per stopped worker. A failed report is sent again by
   * the engine. */
  publicationReport?: (report: z.infer<typeof WorkspacePublicationReport>) => Promise<{ incidentId?: string } | void>;
  /** Worker package version recorded by the keeper this worker starts. */
  version?: string;
  /** The default shell the worker reported; resolved from this
   * process's environment when omitted. */
  shell?: WorkerShell;
  /** Where agents' commands look for programs. */
  searchPath: AgentSearchPath;
  /** `--archive-workspace-lock`, or a yes to the start's question: a
   * workspace lock that cannot tell whether the process that took it still
   * runs is archived. */
  archiveWorkspaceLock?: boolean;
  /** `--initial-sync reset`: this start resets every checkout
   * (`resetProjectCheckouts`), and nothing of them is sent before. */
  resetCheckouts?: boolean;
}) {
  const grant = PersonalWorkerGrant.parse(options.grant),
    root = path.resolve(options.root),
    shell = options.shell ?? resolveWorkerShell();
  privateDirectory(root);
  // An installation's directories are named after its ID without the r5d-
  // prefix (`prod-1a2b3c4d`), or with it where this state already has them
  // (state an earlier release made, until it is moved: `state-paths.ts`).
  const installation = installationDirectory(root, grant.installationId);
  const workspaceRoot = path.join(root, "workspace", installation),
    authorityRoot = path.join(root, "workspace-authority", installation);
  // Refused before anything is made there, with exit code 78: starting again changes nothing.
  const tooLong = gitDirectoriesTooLongBy(path.join(authorityRoot, "repositories"));
  if (tooLong) {
    const given = path.dirname(path.dirname(root));
    throw new WorkerSettingError(`Git for Windows takes no checkout whose Git folder has so long a path: the worker's folder ${given} makes it ${tooLong} characters too long. Start the worker with a --root of at most ${Buffer.byteLength(given) - tooLong} characters, such as ${path.parse(root).root}otti.`);
  }
  privateDirectory(workspaceRoot);
  privateDirectory(authorityRoot);
  const log = (line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`);
  // One worker process per root. The keeper is shared by every worker process
  // that reaches it, so a second process must stop at the workspace lock
  // (taken by WorkspaceAuthority.open below) before it adopts the keeper and
  // re-fences its runs. A lock whose process provably no longer runs (a
  // crash, a kill, a reboot, a disk that moved to another machine) is
  // archived, and this start goes on as after an update's handover.
  const archivedLock = await settleWorkspaceLock(authorityRoot, { archiveUnverified: options.archiveWorkspaceLock, log });
  // A remote on the same root adopts the same keeper.
  const remote = await remoteProcessHolder(root, grant.installationId);
  if (remote !== null) throw new WorkspaceError("authority_busy", `An ${WORKER_COMMAND} --remote process (pid ${remote}) runs on this root; stop it before starting a worker with a workspace here.`);
  // A state that was moved (`r5d-worker move`, or by hand) names its earlier
  // place in its records: they are repaired before anything reads them, and
  // what cannot be repaired is refused below as before (`state-repair.ts`).
  await repairMovedState({ stateDirectory: root, installationId: grant.installationId, log });
  const host = await openPersonalExecutorHost({ root, grant, version: options.version, cliEntrypoint: options.cliEntrypoint, searchPath: options.searchPath });
  const keeper = host.keeper, renew = host.renew;
  /** What a start that fails closes again, the last one opened first: left
   * open, it would keep this process alive with the workspace locked, and the
   * worker down. */
  const opened: Array<() => Promise<unknown>> = [];
  try {
    const manifests = new Map<string, z.infer<typeof ApprovedWorkbench>>(), routes = new Map<string,string>(), publicationSessions = new Map<string,string>();
    /** When a request last brought each workbench row a remote URL. */
    const remoteSeenAt = new Map<string, number>();
    // Workbenches a request is using now, and when a request last approved
    // each: the manifest row of neither is dropped.
    const inUse = new Map<string, number>(), approvedAt = new Map<string, number>();
    const manifestFile = path.join(root, "workbenches.json");
    try {
      const rows = z.array(ApprovedWorkbench).parse(readPrivateJson(manifestFile));
      for (const row of rows) {
        if (row.userId !== grant.userId || (row.cwd !== workspaceRoot && !row.cwd.startsWith(workspaceRoot + path.sep)))
          throw new Error("Invalid retained workbench");
        if (unheldCheckout(row)) continue;
        manifests.set(row.id, row);
        routes.set(row.sessionId,row.id);
        if (row.rootProfile === "project") publicationSessions.set(row.id, row.sessionId);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    options.onStartupRenew?.(renew);
    // One write at a time, each of the manifest as it is when the write runs,
    // so a slower earlier write never lands over a later one.
    let manifestWrite: Promise<void> = Promise.resolve();
    let manifestNext: Promise<void> | null = null;
    /** The last write failed: the next approval makes it again. */
    let manifestBehind = false;
    const persistManifest = () => {
      const write = async () => {
        const tmp = `${manifestFile}.${randomBytes(8).toString("hex")}.next`;
        try {
          const handle = await fs.open(tmp, "wx", 0o600);
          try {
            await handle.writeFile(canonicalJson([...manifests.values()]));
            await handle.sync();
          } finally {
            await handle.close();
          }
          await replaceFile(tmp, manifestFile);
          manifestBehind = false;
        } catch (error) {
          manifestBehind = true;
          await fs.rm(tmp, { force: true }).catch(() => undefined);
          throw error;
        }
      };
      // One that waits for its turn takes along whatever changes until then: many callers at once wait for two writes
      // at most, not for one each. A busy disk may take a second for each.
      manifestNext ??= manifestWrite.catch(() => undefined).then(() => {
        manifestNext = null;
        return write();
      });
      return (manifestWrite = manifestNext);
    };
    const describe = (workbenchId: string) => {
      const row = manifests.get(workbenchId);
      return row ? `${workbenchId} (${row.slug ?? row.repositoryId} ${row.branch})` : workbenchId;
    };
    // Project history over Git's protocol: the server's inventory says
    // whether it offers the history storage scope; the local Git channel
    // carries the checkouts' Git fetches to storage.
    let inventoryServer: "unknown" | "supported" | "absent" = "unknown";
    // Storage requests this process sent through the relay, by scope and
    // method, for the worker's diagnostics (its once-a-minute log line): two
    // readings a cycle apart say what a cycle cost.
    const storageRequests = new Map<string, number>();
    const counted = (scope: StorageScope, transport: StorageTransport): StorageTransport => {
      const kind = "sessionId" in scope ? "session" : scope.scope;
      return (request) => {
        const key = `${kind}:${request.method}`;
        storageRequests.set(key, (storageRequests.get(key) ?? 0) + 1);
        return transport(request);
      };
    };
    // Every history request names the same storage authority: one greeting
    // (its fence, capabilities and limits) serves all of them for a short
    // while, rather than one per checkout and per Git request.
    let historyGreeting: { value: Promise<unknown>; at: number } | null = null;
    const historyTransport = (scope: StorageScope): StorageTransport => {
      const transport = counted(scope, options.storage(scope));
      return (request) => {
        if (request.method !== "hello") return transport(request);
        if (!historyGreeting || Date.now() - historyGreeting.at >= HISTORY_GREETING_MS) {
          const value = transport(request);
          historyGreeting = { value, at: Date.now() };
          value.catch(() => {
            if (historyGreeting?.value === value) historyGreeting = null;
          });
        }
        return historyGreeting.value;
      };
    };
    const scopedClient = (scope: StorageScope) =>
      new WorkspaceStorageClient(grant.installationId, "scope" in scope && scope.scope === "history" ? historyTransport(scope) : counted(scope, options.storage(scope)), async () => host.current.workerFence);
    const diagnostics = () => ({
      ...authority.diagnostics(),
      storageRequests: Object.fromEntries([...storageRequests].sort(([left], [right]) => left.localeCompare(right))),
      // Git requests the local channel answered (each one storage read, or
      // none for a cached capability advertisement).
      gitChannel: gitChannel ? { served: gitChannel.served() } : null,
    });
    let gitChannel: GitChannel | null = null;
    const gitProxy = path.join(root, "bin", GIT_PROXY_COMMAND);
    /** What the latest inventory says of each checkout, for an installation
     * a request starts. */
    const checkoutHints = new Map<string, { sourceBranch: string | null }>();
    let inventoryHeads: Record<string, Record<string, string>> | null = null;
    /** The workspace sync engine, once the server's first
     * workspace announcement opened it; the authority asks it for everything
     * about the workspace's files. */
    let workspaceSync: WorkspaceSync | null = null;
    /** Whether somebody deleted or moved the worker's folder while it runs. */
    const isFolderGone = async () => !!workspaceSync && !(await workspaceSync.hasOwnState());
    /** The latest `workspace` a registration or poll answer announced. */
    let announcedWorkspace: WorkerWorkspaceAnnouncement | null = null;
    const authority = await WorkspaceAuthority.open({
      config: { installationId: grant.installationId, root: authorityRoot, workspaceRoot, dynamicWorkbenches: true, workbenches: [] },
      executor: async () => ({ client: host.client, workerFence: host.current.workerFence }),
      // A project's own choice (`projectGit`), else the account's.
      resolveGitIdentity: async (userId, repositoryId) => {
        if (userId !== grant.userId) throw new Error("Wrong personal worker principal");
        return host.current.projectGit?.[repositoryId]?.identity ?? host.current.gitIdentity;
      },
      // A step of the worker's own names its checkout; a request's is the one its conversation uses now.
      resolveWorkbench: async (identity) => (identity.userId === grant.userId ? (manifests.get(identity.workbenchId ?? routes.get(identity.sessionId) ?? "") ?? null) : null),
      storage: async (identity) => scopedClient({ sessionId: identity.sessionId }),
      // A checkout this worker keeps for no conversation (every checkout)
      // reaches storage through the history scope wherever the server keeps
      // the checkout inventory. Before the first
      // inventory read has told (a reset at start runs before it), that read
      // comes first; the session scope would refuse such
      // a checkout (`personal_storage_session_scope`).
      historyStorage: async (workbenchId) => (
        (await inventoryKnown()) === "supported" ? scopedClient({ scope: "history", workbench: workbenchId }) : null
      ),
      gitProxy: () => (gitChannel ? gitProxy : null),
      checkoutHints: (workbenchId) => checkoutHints.get(workbenchId),
      workspaceSync: () => workspaceSync,
      workspaceSyncFailure: () => (activationFailure ? { code: activationFailure.code, ...(activationFailure.detail ? { detail: activationFailure.detail } : {}) } : null),
      log,
    });
    opened.unshift(() => authority.release());
    // What the process whose lock this start archived left, as it recorded it:
    // its runs' receipts are read again from the keeper as they are needed.
    if (archivedLock) {
      const left = authority.carriedOver();
      log(
        left.runs || left.blocked.length
          ? `carried over from the worker process that stopped without releasing its lock: ${[left.runs ? `${left.runs} run${left.runs === 1 ? "" : "s"} whose outcome is not settled (${workerNamed("r5dctl ps list")} shows them)` : "", left.blocked.length ? `${left.blocked.length} blocked checkout${left.blocked.length === 1 ? "" : "s"} (${left.blocked.slice(0, 5).map((entry) => `${describe(entry.workbenchId)}: ${entry.code}`).join(", ")}${left.blocked.length > 5 ? ", …" : ""})` : ""].filter(Boolean).join(" and ")}`
          : "the worker process that stopped without releasing its lock left no unsettled run and no blocked checkout",
      );
    }
    // The workbenches of the layout before linked checkouts (`workbenches/`),
    // which nothing routes to any more, are retired in the background.
    void authority.retireLegacyWorkbenches().catch((error: unknown) => log(`retiring the workbenches of the layout before linked checkouts deferred: ${publicationFailureDetail(error).code}`));
    // The wrapper Git runs for every checkout's `otti` remote, by absolute
    // path, from any process of this user: `core.gitProxy` names it. It
    // leaves the caller's directory first, since Bun reads a project's
    // bunfig.toml from its working directory.
    const socketPath = gitChannelSocketPath(root);
    let wrapperFailure: unknown = null;
    try {
      privateDirectory(path.dirname(gitProxy));
      const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
      // Git for Windows runs it by its first line too, with its own sh.
      const bun = WINDOWS ? msysPath(process.execPath) : process.execPath;
      const wrapper = `#!/bin/sh\n# The worker's Git proxy: carries Git's fetches from a checkout's otti remote to storage.\ncd / || exit 1\nexport BUN_RUNTIME_TRANSPILER_CACHE_PATH=0\nexec ${quote(bun)} ${quote(GIT_PROXY_ENTRYPOINT)} ${quote(socketPath)} "$@"\n`;
      const temporary = `${gitProxy}.${randomBytes(8).toString("hex")}.next`;
      await fs.writeFile(temporary, wrapper, { mode: 0o700, flag: "wx" });
      await replaceFile(temporary, gitProxy);
    } catch (error) {
      wrapperFailure = error;
    }
    // The rename to Octomerge's names, in every project
    // repository on this worker before the Git channel serves: credential
    // helpers, SSH commands and the history remote `r5d`, renamed `otti` and
    // pointed at the wrapper above. A repository that fails is logged and
    // doesn't stop the start. The earlier wrapper goes once no history remote
    // needs it: until then it carries the fetches of a repository that has
    // not moved yet.
    try {
      const names = await authority.migrateRepositoryNames(gitProxy);
      if (!names.retiredHistoryRemotes) await fs.rm(path.join(root, "bin", RETIRED_GIT_PROXY_COMMAND), { force: true });
      else log(`bin/${RETIRED_GIT_PROXY_COMMAND} stays for ${names.retiredHistoryRemotes} repositor${names.retiredHistoryRemotes === 1 ? "y" : "ies"} whose history remote is still r5d; a later start removes it`);
    } catch (error) {
      log(`moving the project repositories to the new names deferred to the next start: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      if (wrapperFailure) throw wrapperFailure;
      prepareKeeperSocketDirectory(socketPath);
      // Project history travels in the history scope.
      gitChannel = await openGitChannel({
        socketPath,
        storage: async () => (await inventoryKnown()) === "supported" ? scopedClient({ scope: "history" }) : null,
        log,
      });
      opened.unshift(gitChannel.close);
    } catch (error) {
      // Without the channel checkouts keep the bundle path.
      log(`git channel unavailable, project history uses bundles: ${error instanceof Error ? error.message : String(error)}`);
    }
    /** Records the workbench a request, or the checkout inventory,
     * names: its manifest row and its session's route. Every project
     * checkout on this worker publishes its history, whichever conversation
     * used it last and wherever that conversation runs now. Refused for a
     * branch that can't have a checkout here. */
    async function approve(input: z.infer<typeof Workbench>) {
      const unheld = unheldCheckout(input);
      if (unheld) throw unheld;
      const segments = input.rootProfile === "account" ? null : linkedCheckoutSegments(input);
      const cwd = input.rootProfile === "account"
        ? workspaceRoot
        : segments
          ? path.join(workspaceRoot, ...segments)
          : path.join(workspaceRoot, "workbenches", input.id);
      const row = ApprovedWorkbench.parse({
        ...input,
        userId: grant.userId,
        cwd,
      });
      let previous = manifests.get(input.id);
      // A checkout that still waits to move is where the authority has it, also
      // when its row names the new place already.
      const recorded = authority.recordedWorkbench(input.id)?.workbench;
      if (previous && recorded && slugRenameTransition(previous, recorded)) {
        previous = { ...previous, slug: recorded.slug, cwd: recorded.cwd };
        manifests.set(input.id, previous);
        manifestBehind = true;
      }
      // The remote URL follows a renamed repository and never changes which checkout this is.
      const stable = (value: z.infer<typeof ApprovedWorkbench>) => {
        const { sessionId: _sessionId, sharedSessionId: _sharedSessionId, baseCommitHash: _baseCommitHash, remoteUrl: _remoteUrl, ...binding } = value;
        return binding;
      };
      // When a request arrives with a new project slug before the sync engine
      // reconciles the snapshot move, run a sync cycle first so disk,
      // authority and manifests move atomically — and stale requests still
      // naming the old slug after a move do not revert the manifest.
      if (previous && slugRenameTransition(previous, row) && workspaceSync && !workspaceSync.stopped()) {
        await workspaceSync.sync({ directories: [] }).catch(() => undefined);
        previous = manifests.get(input.id);
      }
      const relativePath = (directory: string) => path.relative(workspaceRoot, directory).split(path.sep).join("/");
      const staleRename = Boolean(
        previous && slugRenameTransition(previous, row) &&
        workspaceSync?.staysAt(relativePath(previous.cwd), relativePath(row.cwd), row.repositoryId),
      );
      // A manifest retained from an older release names the legacy layout, or
      // from before a
      // project rename names the old slug; the retained row takes the
      // new binding so the request can reach it.
      const relocated = Boolean(previous && !staleRename && checkoutRelocation(previous, row));
      if (previous && !relocated && !staleRename && canonicalJson(stable(previous)) !== canonicalJson(stable(row)))
        throw new Error("Personal workbench identity changed");
      // The retained row names the session that used the workbench most
      // recently, which is what a restart scopes its publication and reset
      // inventory to. Keeping the first approver would hand a restarted
      // worker a session that may since have been deleted, and the server
      // would refuse every cycle for that checkout until something else
      // dispatched to it.
      if (!previous || relocated || (!staleRename && (previous.sessionId !== row.sessionId || previous.remoteUrl !== row.remoteUrl))) {
        // A remote added or removed later changes `remoteUrl` like a renamed one.
        const { remoteUrl: _previousRemote, ...retained } = previous ?? {};
        manifests.set(input.id, previous && !relocated ? { ...retained, sessionId: row.sessionId, ...(row.sharedSessionId ? { sharedSessionId: row.sharedSessionId } : {}), ...(row.baseCommitHash ? { baseCommitHash: row.baseCommitHash } : {}), ...(row.remoteUrl ? { remoteUrl: row.remoteUrl } : {}) } as z.infer<typeof ApprovedWorkbench> : row);
        // An inventory read begun before this keeps its hands off the URL (`followRemotes`).
        if (!previous || previous.remoteUrl !== row.remoteUrl) remoteSeenAt.set(input.id, performance.now());
        manifestBehind = true;
      }
      // A disk that takes nothing refuses no request for its row, which this
      // process has: a poll or a stop of a run may be what follows. Nor does
      // one wait where only the conversation changed, as with each request
      // where several share a checkout: the file is written beside it.
      if (manifestBehind) {
        const written = persistManifest().catch((error: unknown) => {
          if (!isDiskFailure(error)) throw error;
        });
        if (!previous || relocated) await written;
        else void written.catch((error) => log(`workbench records not saved: ${publicationFailureDetail(error).code}`));
      }
      routes.set(input.sessionId,input.id);
      approvedAt.set(input.id, Date.now());
      if (row.rootProfile === "project") publicationSessions.set(row.id,input.sessionId);
    }
    type SynchronizeResult = { workbenchId: string; head?: string | null; unchanged?: boolean; error?: string; detail?: string };
    let closing = false;
    // Aborted by close: it cancels the checkout inventory read in
    // flight, which only this process's own history steps use.
    const closingReads = new AbortController();
    /** The incident this worker's synchronization pauses for: the incident
     * of the engine's open stop, which outlives a
     * restart. Mirrors must not move under the remediation; its own
     * confirmation is what ends the stop. */
    const pausedFor = () => workspaceSync?.stopped()?.incidentId ?? null;
    /** The checkouts a start with `--initial-sync reset` still has to reset,
     * by workbench, from before the engine's first cycle on: what they got
     * while the worker was stopped is to be deleted, so neither their files
     * (the engine leaves their directories out until the function kept here
     * is called) nor their commits (no history step runs for them) leave this
     * worker before. Null once each was reset, and at any other start. */
    let awaitingReset: Map<string, () => void> | null = options.resetCheckouts ? new Map() : null;
    // The refusal each checkout (and the account workspace, "workspace") met in
    // an unbroken run of cycles and history steps, for `publicationState()`.
    // A success ends the run; a run that skipped a checkout leaves
    // its run as it was.
    const publicationRuns = new Map<string, { code: string; detail?: string; since: string; cycles: number }>();
    let publicationCheckedAt: string | null = null;
    const recordPublicationCycle = (results: SynchronizeResult[]) => {
      const now = new Date().toISOString();
      for (const result of results) {
        if (!result.error) {
          publicationRuns.delete(result.workbenchId);
          continue;
        }
        const previous = publicationRuns.get(result.workbenchId);
        const continued = previous?.code === result.error;
        publicationRuns.set(result.workbenchId, {
          code: result.error,
          ...(result.detail ? { detail: result.detail.slice(0, 300) } : {}),
          since: continued ? previous.since : now,
          cycles: continued ? previous.cycles + 1 : 1,
        });
      }
      // A checkout this worker no longer publishes has nothing left to report.
      for (const workbenchId of publicationRuns.keys())
        if (workbenchId !== "workspace" && !publicationSessions.has(workbenchId)) publicationRuns.delete(workbenchId);
      publicationCheckedAt = now;
    };
    /** Drops a checkout's manifest row: nothing on this worker publishes,
     * routes to or reports it any more. The authority keeps its
     * registration, which a conversation of the branch or the next
     * installation of every checkout reaches again by approving it. */
    const forget = (workbenchId: string) => {
      manifests.delete(workbenchId);
      publicationSessions.delete(workbenchId);
      approvedAt.delete(workbenchId);
      publicationRuns.delete(workbenchId);
      for (const [sessionId, routed] of routes) if (routed === workbenchId) routes.delete(sessionId);
    };
    /** Drops the manifest rows of checkouts that are gone: their branch was
     * deleted, or nothing is checked out (never set up). Rows a request uses
     * or approved lately stay. */
    const pruneManifest = async () => {
      const dropped: string[] = [];
      for (const [workbenchId, row] of [...manifests]) {
        if (closing) break;
        if (row.rootProfile !== "project" || inUse.has(workbenchId) || Date.now() - (approvedAt.get(workbenchId) ?? 0) < MANIFEST_PRUNE_GRACE_MS) continue;
        const gone = await authority.checkoutGone(workbenchId).catch(() => false);
        if (!gone || manifests.get(workbenchId) !== row || inUse.has(workbenchId) || Date.now() - (approvedAt.get(workbenchId) ?? 0) < MANIFEST_PRUNE_GRACE_MS) continue;
        forget(workbenchId);
        dropped.push(workbenchId);
      }
      if (!dropped.length) return;
      await persistManifest();
      log(`dropped ${dropped.length} workbench record${dropped.length === 1 ? "" : "s"} of checkouts that are gone (their branch was deleted, or nothing is checked out): ${dropped.slice(0, 5).join(", ")}${dropped.length > 5 ? `, … and ${dropped.length - 5} more` : ""}`);
    };
    /** The latest checkout inventory, when it was read, the inventory
     * revision announced when it was read, and when a server without one was
     * last asked. */
    let inventory: { readAt: number; value: WorkerCheckoutInventory; revision: number | null } | null = null;
    let inventoryAskedAt = 0;
    /** Whether the latest inventory read failed: the heads a history run then
     * reads on its own come without the restore they were read under. */
    let inventoryFailed = false;
    /** The latest pass of `followRemotes`; each waits for the one before. */
    let remotesFollowing: Promise<void> = Promise.resolve();
    /** When each checkout whose installation failed is tried again; `unheld`:
     * its branch can have none on this disk at commit `head` (Windows), why
     * and since when. */
    const installRetries = new Map<string, { at: number; delayMs: number; unheld?: { head: string | null; detail: string; since: string } }>();
    /** The branch heads storage holds for every project, current as of the
     * latest inventory read: the inventory is read again only when the
     * announced inventory revision moved since it was read, so a history run
     * in which nothing moved anywhere costs no history request at all. Null
     * when the server or storage offers no heads: each checkout then reads
     * its own branch's head. Never throws; concurrent callers share one read. */
    let inventoryRead: Promise<Record<string, Record<string, string>> | null> | null = null;
    function currentHeads() {
      inventoryRead ??= readInventory().finally(() => {
        inventoryRead = null;
      });
      return inventoryRead;
    }
    /** Whether the server keeps the checkout inventory: the first read, or
     * one in flight, is waited for when no read has told yet; after a read
     * that failed it stays unknown until the next one tells (the history
     * steps' reads retry it), never one more read per request. */
    async function inventoryKnown() {
      if (inventoryServer === "unknown" && (inventoryRead || !inventoryAskedAt)) await currentHeads().catch(() => null);
      return inventoryServer;
    }
    async function readInventory(): Promise<Record<string, Record<string, string>> | null> {
      if (!options.inventory || closing) return null;
      const now = Date.now();
      if (inventoryServer === "absent" && now - inventoryAskedAt < INVENTORY_PROBE_MS) return null;
      // The announced inventory revision moves with every change of what the
      // inventory lists: only a new revision reads it
      // again. Before the first announcement every read asks.
      const announced = announcedWorkspace?.inventoryRevision ?? null;
      if (inventory && announced !== null && inventory.revision === announced) {
        inventoryFailed = false;
        return inventoryHeads;
      }
      inventoryAskedAt = now;
      const startedAt = performance.now();
      let value: WorkerCheckoutInventory;
      let heads: Record<string, Record<string, string>> | null;
      try {
        storageRequests.set("relay:inventory", (storageRequests.get("relay:inventory") ?? 0) + 1);
        const read = await options.inventory(closingReads.signal);
        if (read === null) {
          if (inventoryServer !== "absent") log("the server keeps no checkout inventory: a checkout is installed when a conversation uses it, and project history travels as bundles");
          inventoryServer = "absent";
          inventory = null;
          inventoryHeads = null;
          checkoutHints.clear();
          return null;
        }
        value = WorkerCheckoutInventory.parse(read);
        // A copy of the heads: each history run's publications and adoptions
        // update it in place. Read from the raw answer into records without a
        // prototype: the schema's record skips a branch named `__proto__`.
        heads = checkoutInventoryHeads(read);
      } catch (error) {
        // Heads read before are no longer known to be current.
        inventoryFailed = true;
        const failure = publicationFailureDetail(error);
        if (!closing) log(`checkout inventory deferred: ${failure.code}${failure.detail ? ` (${failure.detail})` : ""}`);
        return null;
      }
      inventoryFailed = false;
      if (inventoryServer !== "supported")
        log(`checkout inventory: ${value.branches.length} live branch${value.branches.length === 1 ? "" : "es"}${value.omitted ? ` (and ${value.omitted} more)` : ""}; project history ${value.gitProtocol ? "over Git's protocol" : "as bundles (storage does not serve Git's protocol yet)"}`);
      inventoryServer = "supported";
      inventory = { readAt: now, value, revision: announced };
      inventoryHeads = heads;
      checkoutHints.clear();
      for (const entry of value.branches) checkoutHints.set(entry.workbench.id, { sourceBranch: entry.sourceBranch });
      followRemotes(value, startedAt);
      return inventoryHeads;
    }
    /** Every worker keeps every checkout, and most of them no
     * conversation names for long, whose request would carry its project's
     * remote. So each inventory read gives a checkout registered here the
     * remote the inventory names (connected, renamed or removed since) as
     * its `origin`, and its retained row takes it too, so that a
     * later request resolved through the row never brings the old one back.
     * Nothing else of the checkout's Git configuration changes. The rows at
     * once, the checkouts in the background, one pass at a time. A URL a
     * request brought after the read began (`startedAt`), or meanwhile, is
     * newer than the read's and stays. */
    function followRemotes(value: WorkerCheckoutInventory, startedAt: number) {
      const listed: z.infer<typeof Workbench>[] = [];
      let retained = false;
      for (const entry of value.branches) {
        const parsed = Workbench.safeParse(entry.workbench);
        if (!parsed.success) continue;
        const workbench = parsed.data;
        listed.push(workbench);
        const row = manifests.get(workbench.id);
        if (!row || row.remoteUrl === workbench.remoteUrl || !workbench.slug || !row.slug
          || row.repositoryId !== workbench.repositoryId || row.branch !== workbench.branch || (remoteSeenAt.get(workbench.id) ?? -Infinity) > startedAt) continue;
        const { remoteUrl: _previous, ...rest } = row;
        manifests.set(workbench.id, (workbench.remoteUrl ? { ...rest, remoteUrl: workbench.remoteUrl } : rest) as z.infer<typeof ApprovedWorkbench>);
        retained = true;
      }
      if (retained) void persistManifest().catch((error) => log(`workbench records not saved: ${publicationFailureDetail(error).code}`));
      remotesFollowing = remotesFollowing.then(async () => {
        const followed: string[] = [];
        for (const workbench of listed) {
          if (closing) return;
          // Still the row's URL when its turn comes: no request brought another.
          const latest = () => {
            const row = manifests.get(workbench.id);
            return !row || row.remoteUrl === workbench.remoteUrl;
          };
          const took = await authority.followRemote(workbench, latest).catch((error) => {
            log(`the origin of ${describe(workbench.id)} did not follow its project's remote: ${publicationFailureDetail(error).code}`);
            return false;
          });
          if (took) followed.push(workbench.id);
        }
        if (followed.length)
          log(`the origin of ${followed.length} checkout${followed.length === 1 ? "" : "s"} follows its project's remote now: ${followed.slice(0, 5).map(describe).join(", ")}${followed.length > 5 ? `, … and ${followed.length - 5} more` : ""}`);
      });
    }
    /** Installs the checkouts of live branches this worker lacks, a
     * few each history run and within a time budget: branches made from
     * nothing (a default branch, an import) first, oldest first, whose
     * history the others share, then the newest branches. Only over Git's
     * protocol: through bundles every checkout would cost a whole-project
     * download. A branch storage holds no commit of yet waits for its
     * history, and one whose directory the snapshot does not list yet for
     * the engine to deliver it (`installCheckout`). A failure is tried again
     * later, never failing the run. */
    async function installMissingCheckouts(heads: Record<string, Record<string, string>> | null): Promise<{ more: boolean }> {
      const listed = inventory?.value;
      if (!listed?.gitProtocol || !heads || inventoryServer !== "supported" || !gitChannel || closing || pausedFor()) return { more: false };
      if (!(await gitHistorySupport()).supported) return { more: false };
      const started = Date.now();
      let installed = 0;
      const order = [...listed.branches].sort((left, right) =>
        Number(left.sourceBranch !== null) - Number(right.sourceBranch !== null)
        || (left.sourceBranch === null ? left.createdAt.localeCompare(right.createdAt) : right.createdAt.localeCompare(left.createdAt)));
      // A branch created again where this worker keeps the checkout of the
      // one a restore lost waits until the engine moved that one aside.
      const keptDirectories = new Set((workspaceSync?.keptCheckouts() ?? []).filter((entry) => !entry.aside).map((entry) => entry.directory));
      for (const entry of order) {
        if (closing || pausedFor()) break;
        // The budget ends this round; the next one follows at once.
        if (installed >= INSTALLS_PER_CYCLE || Date.now() - started >= INSTALL_BUDGET_MS || historyHalts) return { more: true };
        const parsed = Workbench.safeParse(entry.workbench);
        // A descriptor this release cannot hold is no checkout here.
        if (!parsed.success) continue;
        const workbench = parsed.data;
        if (authority.checkoutSettled(workbench.id) || unheldCheckout(workbench)) continue;
        const segments = workbench.rootProfile === "project" ? linkedCheckoutSegments(workbench) : null;
        if (segments && keptDirectories.has(segments.join("/"))) continue;
        const repositoryHeads = heads[workbench.repositoryId];
        if (!repositoryHeads || (!Object.hasOwn(repositoryHeads, workbench.branch) && !workbench.baseCommitHash)) continue;
        const head = Object.hasOwn(repositoryHeads, workbench.branch) ? repositoryHeads[workbench.branch]! : null;
        // Another commit may have none of the names this disk can't hold.
        const retry = installRetries.get(workbench.id);
        if (retry && Date.now() < retry.at && !(retry.unheld && retry.unheld.head !== head)) continue;
        hold(workbench.id);
        try {
          // A checkout a conversation already approved keeps its row; the
          // branch's own workspace row names any other.
          if (!manifests.has(workbench.id)) await approve(workbench);
          const row = manifests.get(workbench.id);
          if (!row || row.rootProfile !== "project") continue;
          const result = await authority.installCheckout({ userId: grant.userId, sessionId: row.sessionId, workbenchId: workbench.id }, { sourceBranch: entry.sourceBranch });
          installRetries.delete(workbench.id);
          if (result.installed) {
            installed++;
            log(`installed the checkout of ${describe(workbench.id)} at ${result.head ?? "its base"}`);
            // A cycle reads what its index tracks now.
            workspaceSync?.trigger();
          }
        } catch (error) {
          const delayMs = retry ? Math.min(retry.delayMs * 2, 60 * 60_000) : INSTALL_RETRY_MS;
          const unheld = error instanceof WorkspaceError && error.code === UNHELD_NAMES_CODE ? { head, detail: error.message.slice(0, 300), since: retry?.unheld?.since ?? new Date().toISOString() } : undefined;
          installRetries.set(workbench.id, { at: Date.now() + delayMs, delayMs, ...(unheld ? { unheld } : {}) });
          const failure = publicationFailureDetail(error);
          log(`installing the checkout of ${describe(workbench.id)} deferred for ${Math.round(delayMs / 60_000)} min: ${failure.code}${failure.detail ? ` (${failure.detail})` : ""}`);
        } finally {
          release(workbench.id);
        }
      }
      return { more: false };
    }
    /** Where a path of this workspace sits, relative to its root (`/`-separated). */
    const workspaceRelative = (absolute: string) => path.relative(workspaceRoot, absolute).split(path.sep).join("/");
    /**
     * The checkouts' history steps (after the workspace
     * step, each checkout's history step, then the installation of missing
     * checkouts). They run one at a time beside the
     * engine's cycles and never hold them: a request while one runs joins the
     * next run. `history` names the checkout roots whose Git data changed, or
     * `all` (the inventory revision moved, a start, a reconnection).
     */
    type HistoryRequest = { history: Set<string> | "all"; installs: boolean };
    let historyRequest: HistoryRequest | null = null;
    let historyRun: Promise<void> | null = null;
    /** How many `withoutHistoryRuns` are under way. */
    let historyHalts = 0;
    let historyRetry: { timer: ReturnType<typeof setTimeout>; at: number } | null = null;
    let historyRetryMs = HISTORY_RETRY_MS;
    /** The checkouts whose deferred history step the log named last. */
    const historyDeferred = new Set<string>();
    /** Requests a failure's retry waits with, and those a stop held back. */
    let historyRetrying: HistoryRequest | null = null;
    let historyHeld: HistoryRequest | null = null;
    const mergeHistory = (left: HistoryRequest | null, right: HistoryRequest): HistoryRequest => ({
      history: left?.history === "all" || right.history === "all" ? "all" : new Set([...(left?.history ?? []), ...right.history]),
      installs: !!left?.installs || right.installs,
    });
    function requestHistory(input: { history: ReadonlySet<string> | "all"; installs: boolean }) {
      if (closing || (input.history !== "all" && !input.history.size && !input.installs)) return;
      historyRequest = mergeHistory(historyRequest, { history: input.history === "all" ? "all" : new Set(input.history), installs: input.installs });
      kickHistory();
    }
    function kickHistory() {
      if (historyRun || !historyRequest || closing || historyHalts) return;
      historyRun = runHistory().catch((error) => { log(`checkout history steps deferred: ${publicationFailureDetail(error).code}`); }).finally(() => {
        historyRun = null;
        // A request that arrived as the run ended.
        kickHistory();
      });
    }
    /** No history run starts while `task` runs, and the one under way ends after
     * the checkout it is at: setting up Git in every checkout of a large
     * workspace takes up to an hour. What waited goes on afterwards. */
    async function withoutHistoryRuns<T>(task: () => Promise<T>): Promise<T> {
      historyHalts++;
      try {
        return await task();
      } finally {
        historyHalts--;
        kickHistory();
      }
    }
    /** An update waits for a moment without a cycle and without a history run, and
     * new commands wait for the update. But one cycle follows the other for as long
     * as other workers publish all the time, and setting up Git in all checkouts of
     * a large workspace takes up to an hour. So once nothing else holds the update,
     * both pause. If something holds it all the same, they go on. */
    function pauseForUpdate() {
      if (closing || pausing || performance.now() < pausedAt + PAUSES_APART_MS) return;
      pausing = true;
      const after = (ms: number) => new Promise<"later">((resolve) => void setTimeout(resolve, ms, "later").unref?.());
      void withoutHistoryRuns(async () => {
        const ended = Promise.all([workspaceSync?.pauseCycles(), historyRun]);
        if ((await Promise.race([ended, after(PAUSE_WAITS_MS)])) !== "later") await after(PAUSE_MS);
      }).finally(() => {
        workspaceSync?.resumeCycles();
        pausing = false;
        pausedAt = performance.now();
      });
    }
    let pausing = false, pausedAt = -Infinity;
    /** One retry of failed history steps, at the earliest time one is due. */
    function retryHistory(delayMs: number, request: HistoryRequest) {
      historyRetrying = mergeHistory(historyRetrying, request);
      const at = Date.now() + delayMs;
      // An earlier retry is due already: it takes this request too.
      if (historyRetry && historyRetry.at <= at) return;
      if (historyRetry) clearTimeout(historyRetry.timer);
      const timer = setTimeout(() => {
        historyRetry = null;
        const due = historyRetrying;
        historyRetrying = null;
        if (due) requestHistory(due);
      }, delayMs);
      timer.unref?.();
      historyRetry = { timer, at };
    }
    /** The steps that wait for their retry, now: a sync a person asked for
     * takes them along, such as after a limit was raised. Should they fail
     * again, their retries start over. */
    function retryHistoryNow() {
      const due = historyRetrying;
      if (!due) return;
      if (historyRetry) clearTimeout(historyRetry.timer);
      historyRetry = historyRetrying = null;
      historyRetryMs = HISTORY_RETRY_MS;
      requestHistory(due);
    }
    /** The history step of each project checkout whose directory (relative
     * to the workspace root) `wanted` takes, one at a time: a history run's,
     * and a removal's (`prepareRemoval`), which takes them all. A checkout
     * kept for a restore that lost its branch reports that instead, and one
     * whose branch was deleted stops publishing. The caller records the
     * results, retries the steps that failed (`failed`, by directory) and
     * saves the restore record when a step checked a restore
     * (`restoreChecked`). A refusal's own sentence (`message`, the worker's
     * typed refusals only) is for a removal's problems: the publication
     * state keeps its code and detail. A history run's steps end early where
     * runs are halted (`rest`: those it didn't come to). */
    async function checkoutHistorySteps(wanted: (root: string) => boolean, { halts = false }: { halts?: boolean } = {}) {
      const results: Array<SynchronizeResult & { root: string; message?: string }> = [];
      const failed = new Set<string>(), rest = new Set<string>();
      const heads = await currentHeads();
      // A restore of the server's database since the last run, as
      // the inventory these heads came with names it.
      const restore = await historyRestoreChecks();
      let restoreChecked = false;
      // The checkouts of branches a restore lost keep their history as it
      // is while they are kept in place: their workbench's (the directory's
      // for one kept before workbenches were recorded). One moved aside
      // has its workbench archived, and no history step.
      const kept = (workspaceSync?.keptCheckouts() ?? []).filter((entry) => !entry.aside);
      const keptHere = (workbenchId: string, root: string) => kept.some((entry) => (entry.workbenchId ? entry.workbenchId === workbenchId : entry.directory === root));
      for (const [workbenchId, sessionId] of publicationSessions) {
        if (closing) break;
        const manifest = manifests.get(workbenchId);
        if (!manifest || manifest.rootProfile !== "project") continue;
        const root = workspaceRelative(manifest.cwd);
        if (!wanted(root)) continue;
        if (halts && historyHalts) {
          rest.add(root);
          continue;
        }
        // To be deleted by this start's reset, its commits too.
        if (awaitingReset?.has(workbenchId)) continue;
        if (keptHere(workbenchId, root)) {
          results.push({ workbenchId, root, error: CHECKOUT_KEPT_CODE, detail: CHECKOUT_KEPT_DETAIL });
          // Its history never runs while kept, and its bench goes with the kept directory.
          if (restore.pending?.delete(workbenchId)) restoreChecked = true;
          continue;
        }
        const repositoryHeads = heads?.[manifest.repositoryId];
        try {
          const mode = restore.held ? "hold" : restore.pending?.has(workbenchId) ? "republish" : undefined;
          // By its checkout, never by the conversation that used it last: once that one moved to another branch, this
          // step would synchronize that branch's checkout, and note its head as this branch's.
          const result = await authority.mirror({ userId: grant.userId, sessionId, workbenchId }, repositoryHeads, { rewrites: true, ...(mode ? { restore: mode } : {}) });
          if (restore.pending?.delete(workbenchId)) restoreChecked = true;
          if (repositoryHeads && result.head && !result.unchanged) repositoryHeads[manifest.branch] = result.head;
          results.push({ workbenchId, root, ...result });
        } catch (error) {
          if (error instanceof WorkspaceError && error.code === BRANCH_REPLACED_CODE) {
            publicationSessions.delete(workbenchId);
            log(`stopped publishing ${describe(workbenchId)}: its branch was deleted (${BRANCH_REPLACED_CODE})`);
            continue;
          }
          // Something moved past the heads this run goes by: the step's next try reads them again.
          if (error instanceof WorkspaceError && error.code === "mirror_head_changed" && inventory) inventory.revision = null;
          const { detail } = publicationFailureDetail(error);
          results.push({ workbenchId, root, error: error instanceof WorkspaceError ? error.code : "mirror_failed", ...(detail ? { detail } : {}), ...(error instanceof WorkspaceError ? { message: error.message } : {}) });
          failed.add(root);
        }
      }
      return { results, failed, rest, heads, restoreChecked };
    }
    /** The history step of the checkout a conversation moves with, at once,
     * as a run does it: its commits are published, and what the branch became
     * elsewhere is taken, amended, rebased or reset too. The heads are read
     * for it, with what the server says of a restore: its news of a moved
     * branch may still be on its way here. */
    async function movedConversationHistory(sessionId: string) {
      const own = manifests.get(routes.get(sessionId) ?? "");
      // Mirrors don't move under a remediation, as a history run's don't.
      if (!own || own.rootProfile !== "project" || pausedFor()) return;
      const directory = workspaceRelative(own.cwd);
      for (let attempt = 1; ; attempt++) {
        // A read under way may have begun before the branch moved.
        await inventoryRead;
        if (inventory) inventory.revision = null;
        const { results, restoreChecked } = await checkoutHistorySteps((root) => root === directory);
        if (restoreChecked) await saveHistoryRestore().catch((error) => log(`the history steps' restore record was not saved: ${error instanceof Error ? error.message : String(error)}`));
        const refused = results.find((result) => result.error);
        // The branch moved while the heads were read: once more.
        if (refused?.error === "mirror_head_changed" && attempt === 1) continue;
        if (refused) log(`the history of the checkout a conversation moves with was not synchronized: ${refused.error}${refused.detail ? ` (${refused.detail})` : ""}`);
        return;
      }
    }
    async function runHistory() {
      while (historyRequest && !closing && !historyHalts) {
        const next = historyRequest;
        historyRequest = null;
        try {
          // A paused worker's history waits for the stop to end: mirrors must
          // not move under the remediation. And without the worker's folder
          // there is nothing to do; the next cycle after that asks for it again.
          if (pausedFor() || (await isFolderGone())) {
            historyHeld = mergeHistory(historyHeld, next);
            continue;
          }
          let nextInstall = Infinity;
          const setsUp = next.installs || next.history === "all";
          if (setsUp) {
            // A checkout whose directory went gets its Git again, around the
            // files the engine wrote back (checkout structure follows the
            // server), before its history step.
            const waits = await authority.reconnectCheckouts(grant.userId).catch((error) => {
              log(`setting up Git again in a checkout deferred: ${publicationFailureDetail(error).code}`);
              return false;
            });
            if (waits) nextInstall = RECONNECT_RETRY_MS;
          }
          const { results, failed, rest, heads, restoreChecked } = await checkoutHistorySteps((root) => next.history === "all" || next.history.has(root), { halts: true });
          if (rest.size) requestHistory({ history: rest, installs: false });
          if (setsUp) {
            const installs = await installMissingCheckouts(heads).catch((error) => {
              log(`checkout installation deferred: ${publicationFailureDetail(error).code}`);
              return { more: false };
            });
            if (installs.more) requestHistory({ history: new Set(), installs: true });
            // Failed installations are tried again when due; those of branches
            // no longer listed, or installed meanwhile, are forgotten.
            const listed = new Set((inventory?.value.branches ?? []).map((entry) => entry.workbench.id));
            for (const [workbenchId, retry] of installRetries) {
              if (!listed.has(workbenchId) || authority.checkoutSettled(workbenchId)) installRetries.delete(workbenchId);
              else if (retry.at > Date.now()) nextInstall = Math.min(nextInstall, retry.at - Date.now());
            }
            await pruneManifest().catch((error) => log(`workbench maintenance deferred: ${publicationFailureDetail(error).code}`));
          }
          recordPublicationCycle(results);
          if (restoreChecked) await saveHistoryRestore().catch((error) => log(`the history steps' restore record was not saved: ${error instanceof Error ? error.message : String(error)}`));
          const deferred = results.filter((result) => result.error && !TRANSIENT_PUBLICATION_CODES.has(result.error) && result.error !== CHECKOUT_KEPT_CODE);
          if (deferred.length) log(`checkout history deferred: ${deferred.map((result) => `${result.workbenchId}:${result.error}${result.detail ? ` (${result.detail})` : ""}`).join(", ")}`);
          // Said once it is over, so that a deferral is never the log's last word on a checkout that synchronizes.
          const again = results.filter((result) => !result.error && historyDeferred.delete(result.workbenchId));
          if (again.length) log(`checkout history works again: ${again.map((result) => describe(result.workbenchId)).join(", ")}`);
          for (const result of deferred) historyDeferred.add(result.workbenchId);
          // A failure's own recovery: the failed steps again, later.
          if (failed.size || nextInstall !== Infinity) {
            retryHistory(Math.min(failed.size ? historyRetryMs : Infinity, nextInstall), { history: failed, installs: nextInstall !== Infinity });
            if (failed.size) historyRetryMs = Math.min(historyRetryMs * 2, HISTORY_RETRY_MAX_MS);
          } else historyRetryMs = HISTORY_RETRY_MS;
        } catch (error) {
          // A throw would drop this request until the next one arrives:
          // it is tried again later, as a failed step is.
          log(`checkout history steps deferred: ${publicationFailureDetail(error).code}`);
          retryHistory(historyRetryMs, next);
          historyRetryMs = Math.min(historyRetryMs * 2, HISTORY_RETRY_MAX_MS);
        }
      }
    }
    /** A stop ended (a remediation confirmed, or its checkouts were deleted):
     * the history steps it held back run now. */
    function resumeHistory() {
      const due = historyHeld;
      if (!due || pausedFor()) return;
      historyHeld = null;
      requestHistory(due);
    }
    /**
     * The newest restore of the server's database the history steps saw:
     * the checkout inventory's opaque label (null: none yet), and the
     * checkouts whose history step has not run since it changed. A restore
     * takes branch heads back, so such a checkout's mirrored head may be one
     * the server lost: its step publishes the head again where the server's
     * is an ancestor of it (`republish`) instead of taking the older one.
     * While the inventory could not be read, the heads come without their
     * restore, and a head behind this checkout's waits (`hold`). A worker
     * that records no label yet (its first run on this release, or a server
     * too old to name one) cannot tell, and steps as before.
     */
    const historyRestoreFile = path.join(root, "history-restore.json");
    const HistoryRestoreRecord = z.object({ label: z.string().max(64).nullable(), pending: z.array(z.string().max(512)).max(100_000) }).strict();
    let historyRestore: { label: string | null; pending: Set<string> } | null | undefined;
    async function historyRestoreChecks(): Promise<{ held: boolean; pending: Set<string> | null }> {
      if (inventoryFailed) return { held: true, pending: null };
      const label = inventory?.value.restore;
      if (label === undefined) return { held: false, pending: null };
      if (historyRestore === undefined) {
        try {
          const read = HistoryRestoreRecord.parse(readPrivateJson(historyRestoreFile));
          historyRestore = { label: read.label, pending: new Set(read.pending) };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`the history steps' restore record is unreadable and starts again: ${error instanceof Error ? error.message : String(error)}`);
          historyRestore = null;
        }
      }
      if (!historyRestore || historyRestore.label !== label) {
        const restored = !!historyRestore;
        historyRestore = { label, pending: restored ? new Set(publicationSessions.keys()) : new Set() };
        await saveHistoryRestore();
        if (restored) log(`the server's database was restored: each checkout's next history step publishes its branch head again where the server's is behind it, instead of taking the older one (${historyRestore.pending.size} checkout${historyRestore.pending.size === 1 ? "" : "s"})`);
      }
      return { held: false, pending: historyRestore.pending };
    }
    let historyRestoreWrite: Promise<void> = Promise.resolve();
    function saveHistoryRestore() {
      const write = async () => {
        const state = historyRestore;
        if (!state) return;
        for (const workbenchId of [...state.pending]) if (!publicationSessions.has(workbenchId)) state.pending.delete(workbenchId);
        const tmp = `${historyRestoreFile}.${randomBytes(8).toString("hex")}.next`;
        const handle = await fs.open(tmp, "wx", 0o600);
        try {
          await handle.writeFile(canonicalJson({ label: state.label, pending: [...state.pending].sort() }));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await replaceFile(tmp, historyRestoreFile);
      };
      historyRestoreWrite = historyRestoreWrite.then(write, write);
      return historyRestoreWrite;
    }
    /**
     * Opens the workspace sync engine at the first
     * workspace announcement, in the registration answer or a poll answer:
     * the server announces it to every worker that runs the engine, `{
     * sequence: 0 }` for an account without a snapshot yet. Until then this
     * worker synchronizes nothing, and what needs the engine is refused
     * (`workspace_sync_starting`). A worker without a base copies the
     * workspace first. Concurrent callers share one activation.
     */
    let activation: Promise<void> | null = null;
    /** The last failed activation: why (its code and message, for the
     * refusals of what needs the engine and the publication state), when it
     * may be tried again, and the backoff that led there (5 s doubling to
     * 5 min). */
    let activationFailure: (WorkspaceSyncFailure & { retryAt: number; delayMs: number }) | null = null;
    function activateWorkspaceSync(): Promise<void> {
      activation ??= (async () => {
        // The engine's status names a Git older than the worker supports.
        await gitVersion();
        const stateDirectory = path.join(authorityRoot, "workspace-sync");
        privateDirectory(stateDirectory);
        // Beside the engine's state, on the workspace's file system, never
        // inside the synchronized tree.
        const caseInsensitive = await probeCaseInsensitive(stateDirectory);
        const engine = await WorkspaceSync.open({
          userId: grant.userId,
          installationId: grant.installationId,
          workspaceRoot,
          stateDirectory,
          isRootInPlace: () => authority.isRootInPlace(),
          gitRoot: path.join(authorityRoot, "repositories"),
          store: relayWorkspaceStore(scopedClient({ scope: "account" })),
          host: {
            checkouts: async () => {
              // The inventory names each branch's id: read
              // first when there is none yet. A checkout a complete inventory
              // does not list belongs to a deleted branch (null); while there
              // is no inventory, or it omitted branches, its branch is not
              // known (undefined).
              if (!inventory) await currentHeads().catch(() => null);
              const listing = inventory?.value;
              const ids = new Map((listing?.branches ?? []).map((entry) => [entry.workbench.id, entry.branchId ?? undefined]));
              const complete = !!listing && !listing.omitted;
              return (await authority.syncCheckouts(grant.userId)).map((checkout) => ({
                ...checkout,
                branchId: ids.has(checkout.workbenchId) ? ids.get(checkout.workbenchId) : complete ? null : undefined,
              }));
            },
            lastUsed: () => authority.lastUsed(grant.userId),
            removeCheckout: (directory) => authority.removeSyncedCheckout(grant.userId, directory),
            moveCheckout: async (from, to, arrived, projectId) => {
              const result = await authority.moveSyncedCheckout(grant.userId, from, to, arrived, projectId);
              if (result === "moved") {
                const fromAbs = path.join(workspaceRoot, ...from.split("/"));
                const toAbs = path.join(workspaceRoot, ...to.split("/"));
                const under = (directory: string, root: string) => directory === root || directory.startsWith(`${root}${path.sep}`);
                let updated = false;
                for (const [id, row] of manifests) {
                  if (row.rootProfile !== "project" || !under(row.cwd, fromAbs) || (projectId && row.repositoryId !== projectId)) continue;
                  const nextCwd = path.join(toAbs, path.relative(fromAbs, row.cwd));
                  const segments = path.relative(workspaceRoot, nextCwd).split(path.sep);
                  if (segments[0] !== "projects" || segments.length < 3 || segments.slice(2).join("/") !== row.branch) continue;
                  const { namespace: _namespace, projectName: _projectName, ...rest } = row;
                  manifests.set(id, ApprovedWorkbench.parse({ ...rest, slug: segments[1], cwd: nextCwd }));
                  updated = true;
                }
                if (updated) await persistManifest();
              }
              return result;
            },
            isInUse: (directory) => authority.syncedCheckoutInUse(grant.userId, directory),
            liesAt: (from, to, projectId) => authority.syncedCheckoutLiesAt(from, to, projectId),
            isAnothers: (directory, projectId) => authority.syncedCheckoutIsAnothers(directory, projectId),
            frozen: () => authority.syncFrozen(grant.userId),
            // A checkout kept for a restore whose branch was created again
            // under the same name moves aside; its workbench is
            // archived, never a live branch's (as the inventory says).
            keptAside: (directory) => authority.keptAsideTarget(grant.userId, directory),
            keepAside: (input) => authority.keepSyncedCheckoutAside(grant.userId, {
              ...input,
              live: (workbenchId) => {
                const listing = inventory?.value;
                if (!listing) return undefined;
                if (listing.branches.some((entry) => entry.workbench.id === workbenchId)) return true;
                return listing.omitted ? undefined : false;
              },
            }),
            forgetKept: (input) => authority.forgetKeptCheckout(input),
          },
          inclusion: new Inclusion({ root: workspaceRoot, caseInsensitive }),
          caseInsensitive,
          report: options.publicationReport
            ? async (report) => {
                const parsed = WorkspacePublicationReport.safeParse(report);
                if (!parsed.success) throw new WorkspaceError("invalid_report", `The stop report is invalid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
                return options.publicationReport!(parsed.data);
              }
            : undefined,
          afterCycle: ({ history, setUp, outcome }) => {
            // The workspace's own result, for the publication state.
            recordPublicationCycle([{ workbenchId: "workspace", ...(outcome.error ? { error: outcome.error, ...(outcome.detail ? { detail: outcome.detail } : {}) } : {}) }]);
            if (!outcome.error) resumeHistory();
            requestHistory({ history, installs: setUp });
          },
          log,
        });
        if (closing) {
          await engine.close();
          return;
        }
        // Before the first cycle, which would send what they hold.
        if (awaitingReset) for (const checkout of await authority.syncCheckouts(grant.userId)) awaitingReset.set(checkout.workbenchId, await engine.freeze(checkout.root));
        workspaceSync = engine;
        // An earlier failed opening, shown in the publication state, is over.
        if (activationFailure) recordPublicationCycle([{ workbenchId: "workspace" }]);
        activationFailure = null;
        log(`workspace synchronization opened (snapshot ${announcedWorkspace?.sequence ?? 0}; ${caseInsensitive ? "case-insensitive" : "case-sensitive"} file system)`);
        if (announcedWorkspace) engine.observe(announcedWorkspace);
        void engine.start().catch((error) => log(`workspace synchronization did not start: ${publicationFailureDetail(error).code}`));
      })().catch((error) => {
        activation = null;
        // Tried again at a poll once its backoff passed, logged once per
        // reason. What needs the engine is refused naming it meanwhile
        // (`workspace_sync_unavailable`), and the publication state shows it,
        // so `r5dctl workspace status` does. A state that cannot be read is
        // never replaced: only a missing one makes a first copy.
        const failure = openFailureOf(error);
        const delayMs = activationFailure ? Math.min(activationFailure.delayMs * 2, ACTIVATION_RETRY_MAX_MS) : ACTIVATION_RETRY_MS;
        if (activationFailure?.code !== failure.code) log(`workspace synchronization did not open, tried again later: ${failure.code}${failure.detail ? ` (${failure.detail})` : ""}`);
        activationFailure = { ...failure, retryAt: Date.now() + delayMs, delayMs };
        recordPublicationCycle([{ workbenchId: "workspace", error: WORKSPACE_SYNC_UNAVAILABLE_CODE, detail: workspaceSyncUnavailableReason(failure) }]);
        throw error;
      });
      return activation;
    }
    /** A registration or poll answer's `workspace`. */
    function observeWorkspace(announcement: WorkerWorkspaceAnnouncement) {
      announcedWorkspace = announcement;
      if (closing) return;
      if (workspaceSync) return workspaceSync.observe(announcement);
      if (activationFailure && Date.now() < activationFailure.retryAt) return;
      void activateWorkspaceSync().catch(() => undefined);
    }
    function requireWorkspaceSync() {
      if (!workspaceSync) throw activationFailure ? workspaceSyncUnavailable(activationFailure) : workspaceSyncStarting();
      return workspaceSync;
    }
    /** `prepareBranch`: the source checkout's history published, and with
     * `carry` the tree of its directory as this worker's disk holds it, with
     * the checks a publication applies, its objects uploaded. */
    async function prepareBranch(identity: { userId: string; sessionId: string }, command: z.infer<typeof PrepareBranchCommand>) {
      const engine = requireWorkspaceSync();
      const violation = workspacePathViolation(command.sourceDirectory);
      if (violation) throw new WorkspaceError("invalid_input", `The source directory ${violation}`, true);
      const cwd = path.join(workspaceRoot, ...command.sourceDirectory.split("/"));
      // The request's own checkout when it is the source, else the one at that directory.
      const own = manifests.get(routes.get(identity.sessionId) ?? "");
      const row = own?.rootProfile === "project" && own.cwd === cwd ? own : [...manifests.values()].find((entry) => entry.rootProfile === "project" && entry.cwd === cwd);
      if (!row) throw new WorkspaceError("not_found", `This worker holds no checkout at ${command.sourceDirectory}`, true);
      hold(row.id);
      try {
        const heads = await currentHeads();
        const repositoryHeads = heads?.[row.repositoryId];
        const mirrored = await authority.mirror(row === own ? identity : { userId: grant.userId, sessionId: row.sessionId, workbenchId: row.id }, repositoryHeads);
        if (!mirrored.head) throw new WorkspaceError("not_initialized", `The checkout at ${command.sourceDirectory} has no history on this worker yet`, true);
        if (repositoryHeads && !mirrored.unchanged) repositoryHeads[row.branch] = mirrored.head;
        if (!command.carry) return { head: mirrored.head };
        const { tree } = await engine.prepareCarry(command.sourceDirectory);
        return { head: mirrored.head, tree };
      } finally {
        release(row.id);
      }
    }
    const tcp = new PersonalTcpManager(path.join(root, "tcp"));
    opened.unshift(() => tcp.close());
    const ownedArtifacts = new OwnedArtifactStore(workspaceRoot);
    async function workspaceStatus(identity: { userId: string; sessionId: string }) {
      const workspace = await authority.status(identity);
      const executor = await keeper.status();
      // A keeper that refuses every new command says so in `degraded`: its
      // store failed, or an older one holds an unresolved run. A current
      // keeper lets each such run hold its slot.
      return {
        ...workspace, workerLabel: grant.label ?? grant.resourceId,
        execution: {
          state: executor.degraded ? "reconciliation_required" : "ready",
          unknownRuns: executor.unknown,
          message: executor.degraded
            ? host.degradedMessage()
            : executor.unknown > 0
              ? `${executor.unknown === 1 ? "One process" : `${executor.unknown} processes`} on this worker could not be confirmed stopped; each keeps its slot until it is gone, and other commands still start.`
              : null,
        },
      };
    }
    async function dispatch(raw: unknown) {
      if (raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "artifact") {
        const parsed = ArtifactRequest.safeParse(raw);
        if (!parsed.success) throw new ArtifactError("artifact_invalid_request", "Invalid artifact request");
        const request = parsed.data;
        if (request.userId !== grant.userId) throw new ArtifactError("artifact_wrong_principal", "Wrong personal worker principal");
        return ownedArtifacts.dispatch({ userId: request.userId, sessionId: request.sessionId }, request.command);
      }
      // A poll, input or stop of a run of a conversation that may since have
      // moved to another worker: it names the run, not a workbench, so
      // nothing here is approved, held or published for the conversation.
      if (raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "run") {
        const parsed = PersonalRunRequest.safeParse(raw);
        if (!parsed.success) throw new WorkspaceError("invalid_request", "Invalid run request", true);
        if (parsed.data.userId !== grant.userId) throw new WorkspaceError("forbidden", "Wrong personal worker principal", true);
        return dispatchRun(parsed.data);
      }
      const request = PersonalWorkspaceRequest.parse(raw);
      if (request.userId !== grant.userId)
        throw new Error("Wrong personal worker principal");
      if (request.kind === "tcp") return tcp.dispatch(request.sessionId, request.command);
      // Without its own state nothing new begins on this worker: what a command
      // did here would never leave this computer.
      if (isPersonalMutation(request) && (await isFolderGone())) throw folderGone();
      // The workbenches a request uses keep their manifest rows while it runs.
      const held = [...(request.sharedWorkbenches ?? []), request.workbench].map((workbench) => workbench.id);
      for (const id of held) hold(id);
      try {
        for (const parent of request.sharedWorkbenches ?? []) await approve(parent);
        await approve(request.workbench);
        // The commands it starts get the credentials it carries.
        return await host.withCredentials(request.credentials ?? [], () => dispatchApproved(request));
      } catch (error) {
        // What failed since failed for that.
        throw (await isFolderGone()) ? folderGone(error instanceof WorkspaceError && error.rejectedBeforeAdmission) : error;
      } finally {
        for (const id of held) release(id);
      }
    }
    function hold(workbenchId: string) {
      inUse.set(workbenchId, (inUse.get(workbenchId) ?? 0) + 1);
    }
    /** One run of a conversation, found by its own record: never
     * attached, never through the conversation's approved workbench. */
    function dispatchRun(request: PersonalRunRequest) {
      const identity = { userId: grant.userId, sessionId: request.sessionId }, command = request.command;
      const run = { ...identity, operationId: command.run.operationId, fence: host.current.workerFence };
      if (command.method === "poll")
        return authority.poll(identity, run, command.stdoutOffset, command.stderrOffset, command.maxBytes, { locate: "record", ordered: command.ordered === true, tail: command.tail === true });
      if (command.method === "write") return authority.write(identity, run, command.actionId, command.data, command.eof, "record");
      if (command.method === "release") return authority.releaseRun(identity, run, "record");
      return authority.cancel(identity, run, command.actionId, "record");
    }
    function release(workbenchId: string) {
      const count = (inUse.get(workbenchId) ?? 1) - 1;
      if (count > 0) inUse.set(workbenchId, count);
      else inUse.delete(workbenchId);
    }
    /** Prepares the request's checkout. A disk that takes nothing fails it with
     * why, instead of the failure's bare code. */
    const prepareCheckout = (identity: { userId: string; sessionId: string }) =>
      authority.ensureHydrated(identity).catch((error: unknown) => {
        const problem = unrecordedProblem(error, root);
        throw problem ? new WorkspaceError(WORKER_CANNOT_SAVE_CODE, unrecordedRequestMessage(problem), true) : error;
      });
    async function dispatchApproved(request: z.infer<typeof PersonalWorkspaceRequest>) {
      const identity = { userId: grant.userId, sessionId: request.sessionId },
        command = request.command as any,
        run = (operationId: string) => ({ ...identity, operationId: RuntimeId.parse(operationId), fence: host.current.workerFence });
      if (request.kind === "inspect") {
        if (command.method === "publishResult")
          return authority.publishResult(identity, {
            id: command.id,
            allowLargeDiff: request.remediation === true && command.allowLargeDiff === true,
            allowBlockedConflict: request.remediation === true,
            ...(request.remediation !== true && command.history === true ? { history: true } : {}),
          });
        if (command.method === "fileWriteResult") return authority.fileWriteResult(identity, { id: command.id });
        if (command.method === "processes") return authority.processes(identity, { historyLimit: command.historyLimit, before: command.before, operationId: command.operationId });
        if (command.method === "metadata") return authority.metadata(identity);
        // Which session artifacts this worker already holds (capability
        // `artifactSync`): one read instead of a transfer per file per shell.
        if (command.method === "artifacts") return authority.checkArtifacts(identity, command);
        if (command.method === "diagnostics") return diagnostics();
        if (command.method === "status") return workspaceStatus(identity);
        // The publisher's own rules, run read-only for a remediation.
        if (command.method === "publicationCheck") return authority.publicationCheck(identity, PublicationCheckCommand.parse(command));
        await prepareCheckout(identity);
        if (command.method === "artifactSource") {
          const metadata = await authority.metadata(identity);
          return ownedArtifacts.source(identity, command, { ...metadata, cwd: metadata.workbench.cwd });
        }
        if (command.method === "file") return authority.readFile(identity, command.path);
        if (command.method === "git") return authority.inspectGit(identity, { ...command, method: command.action });
        if (command.method === "fileHistoryDates") return authority.fileHistoryDates(identity, command.path);
        if (command.method === "directory" || command.method === "raw") return authority.inspectFiles(identity, command);
        // The agent file tools' own reads, with host semantics (capability
        // `agentFileReads`); `directory`/`raw` keep the checkout contract.
        if (command.method === "read") return authority.agentRead(identity, command);
        if (command.method === "list") return authority.agentList(identity, command);
        // One operation walks a whole tree; a search no longer pays a network
        // round-trip per directory.
        if (command.method === "walk") return authority.walkFiles(identity, command);
        // ...and one operation searches file contents; reading candidates over
        // the relay one file at a time cost a grep minutes per checkout.
        if (command.method === "search") return authority.searchFiles(identity, WorkspaceSearch.parse(command));
      }
      if (request.kind === "terminal") {
        // Only admission waits for the checkout: a run that exists was admitted
        // into an initialized workbench, so its input, output and cancellation
        // never queue behind synchronization.
        if (command.method === "open" || command.method === "start") {
          // A shell whose checkout cannot be prepared admitted nothing: no PTY
          // exists to inspect, so the refusal is definite whatever failed
          // underneath (a storage 500 during a first-touch hydration would
          // leave the open "unknown" and the page polling a dead id).
          try {
            await prepareCheckout(identity);
          } catch (error) {
            const code = error instanceof WorkspaceError ? error.code : "hydration_failed";
            // What keeps the checkout from being installed says why: a reset
            // that stopped half way (it finishes by itself), files that have
            // not arrived from the snapshot, an engine not open yet or one
            // that could not open, the server writing the account's checkouts,
            // a full disk, a read refused for a short failure inside the
            // platform, and on Windows names it can't hold or no Git.
            const explained = ["mirror_advanced", WORKER_CANNOT_SAVE_CODE, RESET_UNFINISHED_CODE, CHECKOUT_NOT_IN_SNAPSHOT_CODE, WORKSPACE_SYNC_STARTING_CODE, WORKSPACE_SYNC_UNAVAILABLE_CODE, "workspace_checkouts_pending", UNHELD_NAMES_CODE, GIT_MISSING_CODE];
            const detail = error instanceof WorkspaceError && (explained.includes(code) || SHORT_PLATFORM_FAILURES.has(code)) ? `: ${error.message}` : "";
            throw new WorkspaceError(code, `Shell not opened: checkout hydration failed (${code})${detail}`, true);
          }
        }
        if (command.method === "open" || command.method === "start") {
          // An interactive terminal is the user's shell as a terminal window
          // starts it, with their startup files; a command runs in it with
          // `-c`. A request may name a shell; one of a family the worker
          // lacks (PowerShell or cmd outside Windows) runs nowhere.
          const selected = selectWorkerShell(shell, command.method === "open" ? ShellName.safeParse(command.shell).data : undefined);
          if (!selected.ok) throw new WorkspaceError("shell_unavailable", selected.message, true);
          const argv =
            command.method === "open"
              ? command.command ? [selected.path, "-c", command.command] : interactiveShellArgv(selected.path)
              : [shell.path, "-c", command.command];
          refuseUnrunnableShellCommand(argv, keeper.capabilities);
          // A terminal has slots of its own, apart from agent commands.
          // A command opened without a PTY needs no node-pty.
          const terminal = command.method === "open" ? terminalOpenPayload(command, keeper.capabilities) : undefined;
          // A machine node-pty has no binary for opens no terminal, and says why.
          if (terminal?.pty && !keeper.capabilities.includes(EXECUTOR_PTY_CAPABILITY))
            throw new WorkspaceError("pty_unavailable", terminalsUnavailableReason(), true);
          let receipt;
          try {
            receipt = await authority.start(
              identity,
              OperationEnvelope.parse({
                protocol: 1,
                installationId: grant.installationId,
                operationId: `terminal:${command.id}`,
                ...identity,
                kind: "host.shell",
                fence: host.current.workerFence,
                payload: {
                  argv,
                  cwd: manifests.get(routes.get(identity.sessionId)!)!.cwd,
                  ...terminal,
                  credentials: (request.credentials ?? []).map(({ id, generation }) => ({ id, generation })),
                },
              }),
              request.remediation === true,
            );
          } catch (error) {
            if (command.method === "open" && isDefiniteStartRejection(error) && error.code === "capacity_busy")
              throw new WorkspaceError("capacity_busy", terminalLimitMessage(keeper.capabilities.includes(EXECUTOR_TERMINAL_CAPABILITY), keeper.lanes?.unresolved?.[TERMINAL_LANE]), true);
            // A terminal-kind `start` runs in the agent commands' lane.
            if (isDefiniteStartRejection(error) && error.code === "capacity_busy")
              throw new WorkspaceError("capacity_busy", commandLimitMessage(keeper.lanes?.capacity.general, keeper.lanes?.unresolved?.general), true);
            // A keeper that refuses every start says why.
            if (isDefiniteStartRejection(error) && error.code === "reconciliation_required")
              throw new WorkspaceError("reconciliation_required", keeperRefusalMessage(error, keeper.capabilities), true);
            throw error;
          }
          return { ...receipt, workerLabel: grant.label ?? grant.resourceId };
        }
        const ref = run(command.operationId ?? `terminal:${command.runId}`);
        // A Shell view or r5dctl shell reading its screen keeps its terminal
        // attached; a process view or inventory (`processPoll`) does not.
        // `ordered`/`tail`: the output in the order it was written, where the
        // keeper records it (a server sends them to any worker: an older one
        // ignores them and answers without `order`).
        if (command.method === "poll" || command.method === "processPoll")
          return authority.poll(identity, ref, command.stdoutOffset ?? 0, command.stderrOffset ?? 0, command.maxBytes ?? 32768, {
            attach: command.method === "poll",
            ordered: command.ordered === true,
            tail: command.tail === true,
          });
        if (command.method === "write") return authority.write(identity, ref, command.id, command.data, command.eof ?? false);
        if (command.method === "resize") return authority.resize(identity, ref, command.id, command.cols, command.rows);
        if (command.method === "cancel" || command.method === "processCancel") return authority.cancel(identity, ref, command.id);
        // A run whose processes could not be confirmed stopped, released on
        // its user's confirmed request (capability `runRelease`).
        if (command.method === "processRelease") return authority.releaseRun(identity, ref);
      }
      // While the engine is stopped for remediation every synchronization on
      // this worker is paused, including one another session asks for, such
      // as the `sync` of a worker switch into this worker. Only the
      // remediation itself may synchronize (its confirmation ends the stop).
      if (pausedFor() && request.remediation !== true && ["publish", "sync", "prepareBranch"].includes(String(command.method)))
        throw new WorkspaceError("remediation_paused", "This worker's workspace is under remediation; synchronization resumes when it is confirmed", true);
      if (request.kind === "product") {
        // The server's own workspace actions.
        if (command.method === "sync") {
          const { atLeast } = SyncCommand.parse(command);
          // `{ sequence, published }`: what the base reached, and whether this
          // worker sent anything to get there.
          // A conversation that moves waits for its own checkout. After a start, the
          // others are looked at one after the other, for minutes maybe.
          const own = () => manifests.get(routes.get(request.sessionId) ?? ""), place = () => (own()?.rootProfile === "project" ? workspaceRelative(own()!.cwd) : null), directory = place();
          const { sequence, published, leaving } = await requireWorkspaceSync().sync({ ...(atLeast === undefined ? { asked: true } : { atLeast }), ...(directory ? { directories: [directory] } : {}) });
          // What the conversation's own checkout holds isn't in the snapshot then.
          if (directory && leaving?.includes(directory)) throw checkoutLeaving(directory);
          // Nor is what a checkout holds that has to move to its new place first.
          const now = place(), waits = now && atLeast === undefined ? requireWorkspaceSync().waitsFor(now) : null;
          if (waits) throw new WorkspaceError("busy", `What this conversation did last isn't on the server yet: ${waits}`, true);
          // The conversation moves to another worker and commits there next: the worker it leaves publishes its checkout's
          // commits first, and the one it moves to takes them, instead of when a history run comes to the checkout. A
          // commit made on an earlier one would take what came after that off the branch. What keeps the history
          // from synchronizing (another branch checked out by hand, a merge under way) doesn't hold the move.
          await movedConversationHistory(request.sessionId).catch((error) => log(`the history of the checkout a conversation moves with was not synchronized: ${publicationFailureDetail(error).code}`));
          // Not on the worker a chat moves to (`atLeast`): that one only takes in what the other published.
          if (atLeast === undefined) retryHistoryNow();
          return { sequence, published };
        }
        if (command.method === "prepareBranch") return prepareBranch(identity, PrepareBranchCommand.parse(command));
        if (command.method === "releaseCarry") return { released: requireWorkspaceSync().releaseCarry(ReleaseCarryCommand.parse(command).sourceDirectory) };
        if (command.method === "fileWrite") { await prepareCheckout(identity); return authority.fileWrite(identity, command, request.remediation === true); }
        if (command.method === "materializeArtifact") return authority.materializeArtifact(identity, command);
        if (command.method === "reset")
          return authority.reset(identity, command).catch((error) => {
            // What stopped it, such as a file that a program has open, is over sooner or later: the checkout's history
            // step finishes it, also while nobody uses the checkout.
            const own = manifests.get(routes.get(request.sessionId) ?? "");
            if (own && error instanceof WorkspaceError && error.code === RESET_UNFINISHED_CODE) retryHistory(HISTORY_RETRY_MS, { history: new Set([workspaceRelative(own.cwd)]), installs: false });
            throw error;
          });
        // A remediation's publication is its confirmation (it may carry
        // conflicts and large content); one with an `id` is a backend sync's.
        if (command.method === "publish") {
          const backendSync = typeof command.id === "string" && request.remediation !== true;
          try {
            return await authority.publish(identity, {
              allowLargeDiff: request.remediation === true && command.allowLargeDiff === true,
              allowBlockedConflict: request.remediation === true,
              ...(typeof command.id === "string" ? { id: command.id } : {}),
              // A backend sync's checkout after the first: its history alone.
              ...(backendSync && command.history === true ? { history: true } : {}),
            });
          } finally {
            // Its first one synchronizes the workspace: also what no chat of the sync uses.
            if (backendSync && command.history !== true) retryHistoryNow();
          }
        }
      }
      if (request.kind === "agent") {
        // Asked before each command an agent starts.
        if (command.method === "status") return { ...(await authority.commandCheckout(identity)), workerLabel: grant.label ?? grant.resourceId };
        if (command.method === "ensureHydrated") {
          await prepareCheckout(identity);
          return { ready: true };
        }
        if (command.method === "publish") return authority.publish(identity);
        if (command.method === "start") {
          const operation = OperationEnvelope.parse(command.operation);
          if (operation.userId !== grant.userId || operation.sessionId !== identity.sessionId)
            throw new Error("Wrong personal shell principal");
          const { argv } = operation.payload as { argv?: unknown };
          if (Array.isArray(argv)) refuseUnrunnableShellCommand(argv.map(String), keeper.capabilities);
          try {
            return await authority.start(identity, {
              ...operation,
              fence: host.current.workerFence,
              payload: {
                ...(operation.payload as Record<string, unknown>),
                cwd: manifests.get(routes.get(identity.sessionId)!)!.cwd,
                credentials: (request.credentials ?? []).map(({ id, generation }) => ({ id, generation })),
              },
            }, request.remediation === true);
          } catch (error) {
            // Every command slot is in use: the refusal names the limit
            // and who can change it, and the slots unresolved runs keep;
            // nothing was admitted.
            if (isDefiniteStartRejection(error) && error.code === "capacity_busy")
              throw new WorkspaceError("capacity_busy", commandLimitMessage(keeper.lanes?.capacity.general, keeper.lanes?.unresolved?.general), true);
            if (isDefiniteStartRejection(error) && error.code === "reconciliation_required")
              throw new WorkspaceError("reconciliation_required", keeperRefusalMessage(error, keeper.capabilities), true);
            throw error;
          }
        }
        if (command.method === "poll")
          return authority.poll(identity, run(command.run.operationId), command.stdoutOffset, command.stderrOffset, command.maxBytes);
        if (command.method === "write")
          return authority.write(identity, run(command.run.operationId), command.actionId, command.data, command.eof);
        if (command.method === "resize")
          return authority.resize(identity, run(command.run.operationId), command.actionId, command.cols, command.rows);
        if (command.method === "cancel") return authority.cancel(identity, run(command.run.operationId), command.actionId);
        // Settles an `action_unknown` block from its run's receipts and never
        // sends the control again (capability `controlActionReconciliation`).
        if (command.method === "reconcileAction") {
          const { method: _method, run: target, ...reconciliation } = command;
          const runId = RuntimeId.safeParse(target?.operationId);
          if (!runId.success) throw new WorkspaceError("invalid_input", "A reconciliation names the run its control addressed", true);
          return authority.reconcileAction(identity, run(runId.data), reconciliation);
        }
      }
      // Nothing ran: a method this release does not know is refused before admission.
      throw new WorkspaceError("invalid_request", "Unsupported personal workspace operation", true);
    }
    /** Live terminal channel, driven by the stream client rather than by
     * relay actions. The workbench descriptor makes an attach self-sufficient:
     * a worker that restarted still knows the checkout the PTY belongs to. */
    async function subscribeTerminal(
      input: { sessionId: string; workbench?: z.infer<typeof Workbench>; operationId: string; offset: number },
      handlers: Parameters<WorkspaceAuthority["subscribe"]>[3],
    ) {
      if (!input.workbench) throw new WorkspaceError("invalid_request", "A worker's terminal stream names its workbench", true);
      await approve(Workbench.parse(input.workbench));
      const identity = { userId: grant.userId, sessionId: RuntimeId.parse(input.sessionId) };
      return authority.subscribe(identity, { ...identity, operationId: RuntimeId.parse(input.operationId), fence: host.current.workerFence }, input.offset, handlers);
    }
    async function terminalInput(input: { sessionId: string; operationId: string; data?: string; resize?: { cols: number; rows: number } }) {
      const identity = { userId: grant.userId, sessionId: RuntimeId.parse(input.sessionId) };
      return authority.streamInput(identity, { ...identity, operationId: RuntimeId.parse(input.operationId), fence: host.current.workerFence }, input.data, input.resize);
    }
    /** Runs at every start. It finishes
     * each reset an interruption left unfinished and, for `r5d-worker start
     * --initial-sync reset` (`all`), resets every other initialized project
     * checkout: deleted like `rm -rf`, ignored files and changes the server
     * does not have included, and copied afresh from the server, with no
     * copy kept. The account root is never reset this way because it contains
     * the checkouts. A stop (`signal`) ends it before the next checkout.
     *
     * Nothing of a checkout is sent before its reset (`awaitingReset`), nor
     * of those a stop left. One whose reset can't be carried out now, such as
     * while the server doesn't answer, is left to the worker, which finishes
     * it by itself and uses and sends nothing of it before (`deferred`). One
     * that can't be reset at all (its branch has no copy on the server, or
     * another block has to be settled first) stays as it is and synchronizes
     * again. */
    async function resetProjectCheckouts(input: { all: boolean; idPrefix: string; signal?: AbortSignal }) {
      // The checkouts whose history this worker publishes: a checkout the
      // server no longer scopes to this worker (a retired import, a session
      // moved elsewhere) is reported, not merged, and never fails the start.
      const results: Array<{ workbenchId: string; name: string; head: string | null; finished?: true; error?: string; deferred?: true }> = [];
      const release = (workbenchId: string) => {
        awaitingReset?.get(workbenchId)?.();
        awaitingReset?.delete(workbenchId);
      };
      const unfinished = new Set(authority.unfinishedResets());
      for (const [workbenchId, sessionId] of publicationSessions) {
        if (input.signal?.aborted) break;
        const manifest = manifests.get(workbenchId);
        if (!manifest || manifest.rootProfile !== "project" || (!input.all && !unfinished.has(workbenchId))) continue;
        const identity = { userId: grant.userId, sessionId, workbenchId };
        try {
          if (unfinished.has(workbenchId)) {
            const finished = await authority.finishUnfinishedReset(identity);
            results.push({ workbenchId, name: describe(workbenchId), head: finished.head, finished: true });
            continue;
          }
          if (!(await authority.status(identity)).initialized) continue;
          const result = await authority.reset(identity, { id: `${input.idPrefix}-${workbenchId}`, retain: false });
          results.push({ workbenchId, name: describe(workbenchId), head: result.head ?? null });
        } catch (error) {
          const code = error instanceof WorkspaceError ? error.code : error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "reset_failed";
          const deferred = input.all && code !== RESET_UNFINISHED_CODE && !RESET_REFUSALS.has(code) && (await authority.deferReset(identity).catch(() => false));
          results.push({ workbenchId, name: describe(workbenchId), head: null, error: code, ...(deferred ? { deferred } : {}) });
        } finally {
          release(workbenchId);
        }
      }
      if (input.all && !input.signal?.aborted) {
        for (const workbenchId of [...(awaitingReset?.keys() ?? [])]) release(workbenchId);
        awaitingReset = null;
        // The history steps that passed over a checkout until its reset.
        if (workspaceSync) requestHistory({ history: "all", installs: false });
      }
      return results;
    }
    let closed: Promise<void> | undefined;
    // Rows of checkouts that are already gone go before anything reads
    // the manifest: a worker that ran a release before this kept every row.
    await pruneManifest().catch((error) => log(`workbench cleanup deferred: ${publicationFailureDetail(error).code}`));
    // The registration answer announces the account's workspace: the engine
    // opens before the first request, a reset at start (`--initial-sync
    // reset`) included.
    const registered = WorkerWorkspaceAnnouncement.safeParse((grant as { workspace?: unknown }).workspace);
    if (registered.success) {
      announcedWorkspace = registered.data;
      // A failure here never keeps the worker from opening: it was logged,
      // and a poll tries again once its backoff passed.
      await activateWorkspaceSync().catch(() => undefined);
    }
    // Whether the server offers project history over Git's protocol is known
    // from the inventory: read it now, in the background, so requests
    // before the first history run fetch history that way rather than as
    // whole-project bundles.
    void currentHeads().catch((error) => log(`checkout inventory read deferred: ${publicationFailureDetail(error).code}`));
    return {
      grant,
      renew,
      /** An earlier keeper generation needs a new epoch (`needsNewEpoch` of the executor host). */
      needsNewEpoch: () => host.needsNewEpoch(),
      dispatch,
      authority,
      subscribeTerminal,
      terminalInput,
      resetProjectCheckouts,
      /** No remote: this worker holds a workspace. */
      remote: null,
      /** What the upload of agents' command output reads and deletes
       * (`command-output.ts`): the authority's run records, every
       * checkout's, and the keepers' output. */
      commandOutput: {
        endedRunsAfter: (after, limit, through) => authority.endedRunsAfter(after, limit, through),
        endedRunsBefore: (before, limit) => authority.endedRunsBefore(before, limit),
        endedRun: (run) => (run.workbenchId ? authority.endedRun(run.workbenchId, run.runId) : null),
        read: async (run, stdoutOffset, stderrOffset, maxBytes, ordered) => {
          if (!run.workbenchId) throw new WorkspaceError("run_not_found", "The run names no checkout of this worker", true);
          return authority.readRun(run.workbenchId, run.runId, stdoutOffset, stderrOffset, maxBytes, { ordered });
        },
        discard: (runs, forget) => authority.discardRuns(runs.map((run) => ({ operationId: run.runId, userId: grant.userId, sessionId: run.sessionId })), forget),
        forget: (runs) => authority.forgetRuns(runs.flatMap((run) => (run.workbenchId ? [{ workbenchId: run.workbenchId, operationId: run.runId }] : []))),
        compact: () => {
          const result = authority.compactRunRecords(RUN_RECORD_COMPACTION);
          return result && { name: WORKSPACE_STATE_DATABASE, result, limits: RUN_RECORD_COMPACTION };
        },
      } satisfies CommandOutputSource,
      /** The conversations' artifacts folders, which go with a deleted conversation (`deleted-sessions.ts`). */
      sessionFolders: ownedArtifacts satisfies SessionFolders,
      /** The loopback connections of browser port forwards, for their live channel. */
      tcp,
      diagnostics,
      /** A registration or poll answer's `workspace`: the
       * first opens the workspace sync engine, and a newer snapshot or
       * inventory revision starts a cycle. */
      observeWorkspace,
      isFolderGone,
      /** Polls work again after failing: the engine scans the whole workspace. */
      reconnected() {
        workspaceSync?.reconnected();
      },
      async currentState() {
        const workbenches = [];
        // Physical workbenches, not every conversation or historical operation,
        // as the authority's records have them: also where each lies, which
        // its row may not name yet. A report neither registers nor moves one, so
        // one that can't be holds back no other's report, nor the processes'.
        for (const manifest of manifests.values()) {
          const recorded = authority.recordedWorkbench(manifest.id);
          if (!recorded) continue;
          const {workbench,initialized,head,blocked} = recorded;
          workbenches.push({id:manifest.id,sessionId:manifest.sessionId,repositoryId:manifest.repositoryId,branch:manifest.branch,
            rootProfile:manifest.rootProfile,cwd:workbench.cwd,initialized,head,
            blocked:blocked ? {code:blocked.code,message:blocked.message,...(blocked.operationId?{operationId:blocked.operationId}:{}),...(blocked.commit?{commit:blocked.commit}:{})} : null});
        }
        return WorkerStateSnapshot.parse({workbenches,processes:await authority.currentProcesses(),
          // The base, the first copy and the stop, once the engine is open.
          ...(workspaceSync ? { workspace: workspaceSync.report() } : {})});
      },
      /** The latest workspace cycle's and checkout history steps' persisting
       * refusals: what keeps failing to publish and since when, the branches
       * that can have no checkout on this disk, and those whose folder
       * somebody began to move or delete. Null until a cycle or a history run
       * completes. */
      publicationState(): PublicationCycleState | null {
        if (!publicationCheckedAt) return null;
        const problem = (run: { code: string; detail?: string; since: string }) => ({ code: run.code, ...(run.detail ? { detail: run.detail } : {}), since: run.since });
        // One that has to move and can't yet is in the engine's own list, with what it waits for (`waitingCheckouts`).
        const waits = (workbenchId: string) => {
          const cwd = manifests.get(workbenchId)?.cwd;
          return !!cwd && !!workspaceSync?.waits(workspaceRelative(cwd));
        };
        const passes = (workbenchId: string, run: { code: string; since: string; cycles: number }) =>
          workbenchId === "workspace" && run.code === "conflict" ? Date.now() - Date.parse(run.since) < LOST_RACES_REPORT_MS : TRANSIENT_PUBLICATION_CODES.has(run.code) && run.cycles < TRANSIENT_REPORT_CYCLES;
        const persisting = [...publicationRuns].filter(([workbenchId, run]) => !passes(workbenchId, run) && !(run.code === "busy" && waits(workbenchId)));
        const workspace = persisting.find(([workbenchId]) => workbenchId === "workspace");
        const unheld = [...installRetries].flatMap(([workbenchId, retry]) => (retry.unheld ? [[workbenchId, { code: UNHELD_NAMES_CODE, detail: retry.unheld.detail, since: retry.unheld.since }] as const] : []));
        const leaving = (workspaceSync?.stillLeaving() ?? []).flatMap(({ directory, since }) => {
          const row = [...manifests.values()].find((entry) => entry.rootProfile === "project" && workspaceRelative(entry.cwd) === directory);
          return row ? [[row.id, { code: CHECKOUT_LEAVING_CODE, since }] as const] : [];
        });
        const named = new Set([...unheld, ...leaving].map(([workbenchId]) => workbenchId));
        const firstLook = workspaceSync?.firstLookReport();
        const checkouts = [...persisting.filter(([workbenchId]) => workbenchId !== "workspace" && !named.has(workbenchId)), ...unheld, ...leaving]
          .sort(([leftId, left], [rightId, right]) => left.since.localeCompare(right.since) || leftId.localeCompare(rightId));
        return {
          checkedAt: publicationCheckedAt,
          workspace: workspace ? problem(workspace[1]) : null,
          checkouts: checkouts.slice(0, WORKER_PUBLICATION_MAX_CHECKOUTS).map(([workbenchId, run]) => ({ workbenchId, ...problem(run) })),
          omitted: Math.max(0, checkouts.length - WORKER_PUBLICATION_MAX_CHECKOUTS),
          ...(firstLook ? { firstLook } : {}),
        };
      },
      /**
       * What this worker can't publish before its removal, once it
       * published what it can: a workspace
       * cycle now, then the history step of every project checkout. A
       * problem of the workspace as a whole (`directory` null): its
       * synchronization is stopped or paused for a remediation, could not
       * open, or refused the cycle. A checkout's (`projects/<slug>/<branch>`):
       * its history step was refused, or a restore of the server's database
       * lost its branch, so that its files and commits are on this worker
       * alone (kept in place or moved aside). The steps are the
       * background ones', but their results answer the removal alone: the
       * publication state and the retries of failed steps keep their own
       * course. Nothing that fails to publish throws; only a worker that
       * stops meanwhile refuses.
       */
      prepareRemoval: (): Promise<WorkerRemovalProblem[]> => withoutHistoryRuns(async () => {
        const stopping = () => new WorkspaceError("authority_closed", "The worker is stopping, so it was not removed", true);
        if (closing) throw stopping();
        const problems: WorkerRemovalProblem[] = [];
        const problem = (directory: string | null, code: string, detail?: string) => {
          const line = detail?.replace(/\s+/g, " ").trim().slice(0, 1000);
          problems.push({ directory, code: /^[a-zA-Z0-9_-]{1,100}$/.test(code) ? code : "publication_failed", ...(line ? { detail: line } : {}) });
        };
        // An engine that is opening (the first workspace announcement) is waited for.
        if (!workspaceSync) await activation?.catch(() => undefined);
        const engine = workspaceSync;
        if (!engine) {
          if (activationFailure) problem(null, WORKSPACE_SYNC_UNAVAILABLE_CODE, workspaceSyncUnavailableReason(activationFailure));
          else problem(null, WORKSPACE_SYNC_STARTING_CODE, workspaceSyncStarting().message);
        } else {
          // A stopped engine publishes nothing until its stop is resolved:
          // its stop is the problem, as its refusals say it.
          const stop = engine.stopped();
          if (stop) problem(null, new SyncStoppedError(stop).code, stop.message);
          else {
            try {
              for (const directory of (await engine.sync()).leaving ?? []) problem(directory, CHECKOUT_LEAVING_CODE);
            } catch (error) {
              if (error instanceof SyncStoppedError) problem(null, error.code, error.stop.message);
              else {
                const failure = publicationFailureDetail(error);
                problem(null, failure.code, failure.detail ?? (error instanceof WorkspaceError ? error.message : undefined));
              }
            }
          }
        }
        if (closing) throw stopping();
        // Mirrors don't move under a remediation, as a history run's don't.
        if (!pausedFor()) {
          // One under way ends first.
          await historyRun;
          const steps = await checkoutHistorySteps(() => true);
          if (steps.restoreChecked) await saveHistoryRestore().catch((error) => log(`the history steps' restore record was not saved: ${error instanceof Error ? error.message : String(error)}`));
          for (const result of steps.results) if (result.error && result.error !== CHECKOUT_KEPT_CODE) problem(result.root, result.error, result.detail ?? result.message);
        }
        // Every checkout a restore left here, whether its history step ran or not.
        for (const entry of workspaceSync?.keptCheckouts() ?? []) problem(entry.directory, CHECKOUT_KEPT_CODE);
        if (closing) throw stopping();
        return problems;
      }),
      /** Facts about the keeper process that owns this worker's runs. */
      keeper: {
        get pid(): number | null {
          return keeper.pid;
        },
        get version(): string | null {
          return keeper.version;
        },
        get adopted(): boolean {
          return keeper.adopted;
        },
        /** Release, wire protocol and store format of the keeper in use. */
        get identity() {
          return keeper.identity;
        },
        /** Command and terminal slots in use, for the load report. */
        get slots() {
          return host.slots;
        },
        /** The agent commands that run now: they keep this computer awake. */
        get commands() {
          return host.commands;
        },
        /** Whether it opens terminals: node-pty loaded there. */
        get terminals(): boolean {
          return keeper.capabilities.includes(EXECUTOR_PTY_CAPABILITY);
        },
      },
      /** Full-idle gate, for an update target that cannot adopt the keeper:
       * live processes, TCP streams and workspace work all hold it (a
       * remediation doesn't: `prepareForHandover`). A true answer freezes
       * internal work until close. */
      async prepareForUpdate() {
        if (closing || !tcp.idle) return false;
        if (workspaceSync?.busy() || historyRun) {
          // No process holds it, so a moment without a cycle is all it lacks.
          if (await keeper.idle()) {
            pauseForUpdate();
          }
          return false;
        }
        if (!(await keeper.idle()) || !await authority.readyForUpdate()) return false;
        if (closing || workspaceSync?.busy() || historyRun || !tcp.idle || !(await keeper.idle())) return false;
        closing = true;
        workspaceSync?.halt();
        return true;
      },
      /** Handover gate: only a workspace cycle or history run or a workspace
       * mutation holds it. Live shells and PTYs, terminal observers
       * and TCP streams do not: `close({ handover: true })` leaves the runs to
       * the keeper and the next worker process adopts them. Nor does a
       * remediation: the stop it resolves and its incident are in the
       * engine's state, so the next process is stopped for it too, and its
       * agent goes on there. Held by it, the update would wait for that
       * agent, which waits for the update. A true answer
       * freezes internal work until close. */
      async prepareForHandover() {
        if (!(await authority.readyForHandover()) || closing) return false;
        if (workspaceSync?.busy() || historyRun) {
          pauseForUpdate();
          return false;
        }
        closing = true;
        workspaceSync?.halt();
        return true;
      },
      /** The first step of a stop: the commands and terminals end, while the
       * stop goes on. `close` waits for them, and ends those that started since. */
      endRuns(): Promise<void> {
        return authority.endLiveRuns();
      },
      /** `handover: true` cancels nothing: TCP streams close (they become
       * unknown and their peers reconnect), the workspace lock is released
       * with every run, blocked and unknown state carried over, and the keeper
       * is left running for the next worker process. Otherwise the worker
       * stops: the engine finishes its cycle in progress, live runs are
       * cancelled through the keeper, then the keeper shuts down. */
      close(closeOptions: { handover?: boolean } = {}): Promise<void> {
        return (closed ??= (async () => {
          closing = true;
          closingReads.abort();
          if (historyRetry) clearTimeout(historyRetry.timer);
          // The engine finishes the cycle and the history steps in progress
          // and closes its state; the next process takes them up. A cycle
          // that fails while the worker stops has already recorded its
          // deferral; it must not stop the keeper from ending its runs and
          // releasing its lock.
          await historyRun?.catch(() => undefined);
          await activation?.catch(() => undefined);
          await workspaceSync?.close().catch((error: unknown) => {
            process.stderr.write(`${WORKER_LOG} workspace synchronization did not close cleanly: ${error instanceof Error ? error.message : String(error)}\n`);
          });
          // Git commands of checkouts reach storage through this process
          // only; the next worker process listens again.
          await gitChannel?.close().catch(() => undefined);
          await manifestWrite.catch(() => undefined);
          if (closeOptions.handover) {
            try {
              // The successor needs the workspace lock more than a clean stream close.
              await tcp.close().catch((error: unknown) => {
                process.stderr.write(`${WORKER_LOG} TCP streams did not close cleanly for the handover: ${error instanceof Error ? error.message : String(error)}\n`);
              });
              await authority.release();
            } finally {
              try { await ownedArtifacts.close(); } finally { keeper.detach(); }
            }
            return;
          }
          try {
            await tcp.close();
            await authority.close();
          } finally {
            try { await ownedArtifacts.close(); } finally { await keeper.shutdown(); }
          }
        })());
      },
    };
  } catch (error) {
    for (const close of opened) await Promise.race([close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    // A keeper this call started has no runs; an adopted one keeps its
    // predecessor's processes and is left running for the next attempt.
    await host.release();
    throw error;
  }
}
