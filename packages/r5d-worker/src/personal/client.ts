import { ARTIFACT_DELETE_CAPABILITY, ARTIFACT_TRANSFER_CHUNK_BYTES, ARTIFACT_TRANSFER_FAST_CHUNKS_CAPABILITY, ARTIFACT_TRANSFER_LARGE_CHUNKS_CAPABILITY } from "@ricsam/r5d-api/artifact-transfer";
import { PersonalActionLifecycle } from "@ricsam/r5d-api/personal-action-lifecycle";
import { reportCliError, createWorkerTelemetryQueue, personalActionTelemetry } from "@ricsam/r5d-api/telemetry-node";
import path from "node:path";
import { RESET_UNFINISHED_CODE, WORKER_BOOT_REPLACED_CODE, WORKER_CHECKOUT_INVENTORY_CAPABILITY, WORKER_FOLDER_GONE_CODE, WORKER_REPORT_NEW_FIELDS, WORKER_RESTORE_LABEL_CAPABILITY, WORKER_HISTORY_PUBLICATION_CAPABILITY, WORKER_PUBLICATION_CAPABILITY, WORKER_PUBLICATION_METADATA_KEY, WORKER_REMEDIATION_EVIDENCE_CAPABILITY, WORKER_REPLACES_BOOT_METADATA_KEY, WORKER_STATE_INTERVAL_MS, WORKER_WORKSPACE_SNAPSHOTS_CAPABILITY, WORKER_WORKSPACE_SNAPSHOTS_ONLY_CAPABILITY, WorkerWorkspaceAnnouncement, type WorkerPublicationState, type WorkerStateReport } from "@ricsam/r5d-api/worker-state";
import { WORKER_COMMAND_SLOTS_CAPABILITY, WORKER_LOAD_METADATA_KEY, type WorkerLoadReport } from "@ricsam/r5d-api/worker-capacity";
import { WORKER_CANNOT_SAVE_CODE, WORKER_EXECUTION_METADATA_KEY, WORKER_EXECUTION_REPORT_CAPABILITY, WORKER_NOT_TAKING_WORK_AFTER_MS, type WorkerExecutionReport } from "@ricsam/r5d-api/worker-execution";
import { WORKER_DATA_DIRECTORY_METADATA_KEY, WORKER_REMOVAL_CAPABILITY, WORKER_REMOVAL_PROBLEMS_SHOWN, WORKER_SHUTDOWN_CAPABILITY, WorkerRemovalRequest, WorkerRemovalResult, type WorkerRemovalReport } from "@ricsam/r5d-api/worker-removal";
import { REMOTE_ACCESS, type RemoteAccess } from "@ricsam/r5d-api/credential-scopes";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs, openSync, closeSync, existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { canonicalJson, RUNTIME_PROTOCOL } from "@ricsam/r5d-api/runtime-protocol";
import { CLIENT_IDENTITY_METADATA_KEY, NUL_INPUT_CAPABILITY, REMOTE_EXECUTION_CAPABILITY, TERMINAL_PIPES_CAPABILITY, clientCapabilityNames, clientPackageIdentity, parseWorkerDescription, type ClientNames, type ClientUpdatePolicy, type KeeperIdentity, type LifeVestIdentity, type WorkerClientIdentity, type WorkerShell, type WorkerTools } from "@ricsam/r5d-api/client-identity";
import { clientNamesReport } from "@ricsam/r5d-api/client-names";
import { privateDirectory, readPrivateJson } from "../runtime/storage";
import { assertNoUnfinishedMove, canonicalPath, DEFAULT_WORKER_ROOT, defaultWorkerRoot, installationDirectory, isWorkerRoot, personalWorkerKey, within, WorkerSettingError } from "./state-paths";
import { mergedStateRoot } from "./merge-links";
import { compactSqliteStore, type SqliteCompaction, type SqliteCompactionLimits } from "../runtime/sqlite-compaction";
import { diskIsSlow, StoreLog } from "../runtime/store-log";
import { START_LEFT_CODE } from "../runtime/waiting-start";
import { EXECUTOR_CAPABILITY, ExecutorError } from "../runtime/protocol";
import { openPersonalWorkerRuntime, PersonalWorkerGrant, type PersonalWorkerRuntime } from "./runtime";
import { openPersonalRemoteRuntime, type PersonalRemoteRuntime } from "./remote";
import { personalExecutorSocketPath } from "./executor-host";
import { inWindowsKeeperFolder, prepareWindowsKeeperFolder } from "./keeper-socket";
import { deleteWorkerData, interruptedRemoval, REMOVAL_MARKER, writeRemovalMarker, type DataDeletion, type RemovalMarker } from "./removal";
import { FRONT_DOOR_UPDATE_COMMANDS, installCliUpdate, R5D_UPDATE_COMMANDS } from "../cli-update";
import { lacksRoom, recorded, refusedByDisk, storeProblem, storeProblemMessage, storeProblemReason, unrecordedProblem, unrecordedRequestMessage } from "../runtime/store-problem";
import { WorkspaceError } from "../runtime/workspace/contracts";
import { GIT_MISSING_CODE, gitProgram } from "../runtime/workspace/git-program";
import { ARCHIVE_WORKSPACE_LOCK_OPTION } from "../runtime/workspace/lock";
import { WORKER_FILE_RANGES_CAPABILITY } from "../runtime/workspace/file-range";
import { askAboutWorkspaceLocks, canAskInTerminal } from "./lock-question";
import { formatBytes, formatCount, isStorageCapacityCode, STORAGE_REFUSAL_CODES, StorageRefusalDetail, StorageRefusalError, storageRefusal } from "../runtime/workspace/storage-refusals";
import { ARTIFACT_ZSTD_SUPPORTED } from "../runtime/workspace/artifacts";
import { PersonalActionScheduler, type PersonalQueuedAction } from "./action-scheduler";
import { isPersonalStart, personalActionClass, isTransientPersonalAction } from "./action-class";
import { resolvePersonalCliEntrypoint } from "./cli-entrypoint";
import { startTerminalStream } from "./terminal-stream";
import { TERMINAL_STREAM_CAPABILITY } from "./terminal-stream-protocol";
import { startForwardStream } from "./forward-stream";
import { PersonalTcpError } from "./tcp";
import { TCP_FORWARD_FLOW_CAPABILITY, TCP_FORWARD_STREAM_CAPABILITY } from "@ricsam/r5d-api/forward-stream-protocol";
import { RUN_OUTPUT_ORDER_CAPABILITY, RUN_RELEASE_CAPABILITY, RUN_REQUESTS_CAPABILITY } from "./run-protocol";
import { startAgentSearchPath } from "./search-path";
import { parseShellOption, resolveWorkerShell, shellFallbackNotice, WindowsShellMissing, windowsShellsNotice } from "./shell";
import { startWorkerToolsCheck } from "./tools";
import { bunStartupRefusal, runningBun } from "./bun-version";
import { prepareHostLoad, sampleHostLoad } from "./host-load";
import { leaseOnThisClock } from "./lease-clock";
import { CLIENT_CUTOVER_CAPABILITY, CLIENT_REGISTRY_CAPABILITY, clientPackageRegistry, GIT_BRANCH_NAMES_CAPABILITY, GIT_REMOTES_CAPABILITY, PROJECT_RENAMES_CAPABILITY, PROJECT_SLUGS_CAPABILITY, type ClientUpdater } from "@ricsam/r5d-api/client-update";
import { createPrivateJson } from "@ricsam/r5d-api/private-access";
import { credentialSwapNotice, swapEarlierFormatCredential } from "@ricsam/r5d-api/client-login";
import { ClientConnectionError, ClientCredentialError, PERSONAL_LABEL_HELD, PERSONAL_RESOURCE_ALREADY_LIVE, clientConfigUsesNewName, clientConfigValues, defaultClientConfigPath, missingClientCredentialMessage, refusedClientCredentialMessage, resolveClientConnection, type ClientCredential } from "@ricsam/r5d-api/client-connection";
import { clientCommandName, currentClientLaunch, reportedClientLaunch } from "@ricsam/r5d-api/client-launch";
import { AGENT_OTTI_CAPABILITY, OTTI_NAMES_CAPABILITY } from "@ricsam/r5d-api/command-names";
import { COMMAND_OUTPUT_POLL_FIELD, COMMAND_OUTPUT_PROTOCOL, COMMAND_OUTPUT_UPLOAD_CAPABILITY } from "@ricsam/r5d-api/command-output";
import { COMMAND_OUTPUT_LEDGER, startCommandOutputUploader, type CommandOutputUploader } from "./command-output";
import { DELETED_SESSIONS_POLL_FIELD } from "@ricsam/r5d-api/deleted-sessions";
import { startDeletedSessionsCleanup } from "./deleted-sessions";
import { COMPUTER_REQUEST_KIND, COMPUTER_USE_CAPABILITY, COMPUTERS_METADATA_KEY } from "@ricsam/r5d-api/computer";
import { COMPUTER_TAKEOVER_CAPABILITY, COMPUTER_TAKEOVER_POLL_FIELD } from "@ricsam/r5d-api/computer-takeover-protocol";
import { KEEP_AWAKE_METADATA_KEY, KeepAwake } from "@ricsam/r5d-api/keep-awake";
import { windowsKeepAwake } from "@ricsam/r5d-api/windows-native";
import { WorkerComputers } from "../computer/requests";
import type { LifeVestLink } from "../life-vest/link";
import { WORKER_COMMAND, WORKER_LOG, workerNamed } from "../log-prefix";
declare const __R5D_CONTENT_DIGEST__: string;
/** Client content digest stamped by the release script; development builds have none. */
const CONTENT_DIGEST = typeof __R5D_CONTENT_DIGEST__ === "string" ? __R5D_CONTENT_DIGEST__ : undefined;
/** Relay refusals that mean the credential this process started with no
 * longer serves it: revoked, or without the access this start needs.
 * Nothing this process does recovers from them. */
const CREDENTIAL_REFUSALS = new Set(["personal_credential_required", "personal_worker_credential_revoked", "personal_credential_scope"]);

export class PersonalResponseError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly rejectedBeforeAdmission: boolean,
    readonly detail?: string,
    /** What a relayed storage refusal measured, unvalidated. */
    readonly storageDetail?: unknown,
    /** Why storage refused a conflict or a missing record (workspace sync engine), unvalidated. */
    readonly storageReason?: unknown,
    /** When the server says to try again, in milliseconds from its answer. */
    readonly retryAfterMs?: number,
  ) {
    super(`Worker request failed (${status})`);
  }
}

/** What a stop cancelled: a request or wait of the worker that it
 * abandons. From `startPersonalWorker`, the stop reached the start: what the
 * start had opened is closed by then, the workspace lock released and the
 * keeper stopped, as at any user stop. */
export class PersonalWorkerStopped extends Error {
  constructor() {
    super("The worker was stopped");
  }
}

/** What `r5d-worker start` does with checkouts that diverged from the server
 * while the worker was away: `merge` integrates them and opens a conflict
 * remediation when needed (the default); `reset` deletes them, before
 * anything of them is sent, and copies them afresh from the server. */
export type PersonalWorkerInitialSync = "merge" | "reset";
export type PersonalWorkerOptions = {
  label: string;
  baseUrl: string;
  credential: string;
  /** Where the credential came from, named when the server refuses it. */
  credentialSource?: ClientCredential;
  root: string;
  /** `--root` or OTTI_WORKER_ROOT as given (resolved, links not followed),
   * when one names the root: a link there is the one a move left (the
   * update floor, `workerStatePathsFloor`). */
  rootGiven?: string;
  /** The link a merge left at this worker's state in the root it was given,
   * which the start followed to `root` (`mergedStateRoot`). */
  stateLink?: string;
  /** Whether the sign-in is in the new default config, which no earlier
   * release reads (`clientConfigUsesNewName`). */
  configUsesNewName?: boolean;
  cliEntrypoint?: string;
  initialSync?: PersonalWorkerInitialSync;
  /** `--shell`: the default shell for terminals and agent commands instead of
   * the login shell. */
  shell?: string;
  /** `--description`: what the machine is for, shown to agents and in every
   * worker list. Reported in the identity; the server keeps it. */
  description?: string;
  /** `--remote`: connect this machine as a remote, which runs commands,
   * terminals and file tools but holds no workspace. */
  remote?: boolean;
  /** `--cwd`: where a remote's commands, terminals and relative paths start;
   * the home directory by default. */
  cwd?: string;
  pollTimeoutMs?: number;
  autoUpdate?: boolean;
  /** `--keep-awake` or `--no-keep-awake`: this computer's setting from this
   * start on, whether it is kept awake while agents work on it. */
  keepAwake?: boolean;
  /** `--archive-workspace-lock`: a workspace lock that cannot tell
   * whether the worker process that took it still runs (one an older release
   * left) is archived instead of refusing the start. A lock whose
   * process provably runs is never archived, and one whose process provably
   * ended always is. */
  archiveWorkspaceLock?: boolean;
  /** Whether the staged update's worker can adopt this worker's keeper process
   * (and with it every running shell and terminal). Defaults to checking the
   * staged package for the keeper entry; tests stage no real package. */
  targetAdoptsKeeper?: (updates: ClientUpdater) => boolean;
};
/** A worker leaving for a staged update, as announced to the web runtime in
 * poll metadata. `switching` is the final poll, which also asks for the
 * lease that carries the keeper's authority across the restart. */
export type PersonalWorkerDrain = { id: string; kind: "update"; targetVersion: string; startedAt: number; phase: "draining" | "switching" };
/** A removal of this worker from its account that the server acknowledged:
 * its operation's id, whether the worker deletes its data directory once
 * it stopped, and whether it is a shutdown, which keeps it on the account's
 * lists (and never deletes anything). */
export type WorkerRemoval = { removalId: string; deleteFiles: boolean; shutdown: boolean };
/** A stop waits this long at most for its last heartbeat, which says so (`phase`): the disk has nearly always had the time
 * that the rest of the stop took. */
const LAST_HEARTBEAT_MS = 5_000;
/** How long a switching worker waits for reads and controls already in flight
 * before leaving them, unacknowledged, to its successor. */
const SWITCH_SETTLE_MS = 5000;
/** A drain that cannot switch within this long (a workspace operation that
 * does not settle) is given up, and tried again after
 * DRAIN_RETRY_MS: the web runtime stops honoring a drain this old, so the
 * worker must not keep holding back the work it admits again. */
const DRAIN_MAX_MS = 9 * 60_000;
const DRAIN_RETRY_MS = 5 * 60_000;
/** A release whose worker package ships the keeper entry adopts a running
 * keeper; an older one (a rollback) would find the executor store locked. */
export function stagedReleaseAdoptsKeeper(updates: ClientUpdater) {
  const directory = updates.stagedPackageDirectory;
  return !!directory && existsSync(path.join(directory, "dist", "mjs", "runtime", "keeper-main.mjs"));
}
/** A poll the web runtime does not answer is retried well inside the
 * 30-second executor lease: the request budget used to equal the lease, so one
 * stalled poll let the local keeper's authority lapse. */
const POLL_TIMEOUT_MS = 10000;
/** A state report without the fields a server of an earlier release refuses; null when it has none of them. */
function withoutNewFields(report: z.infer<typeof WorkerStateReport>): z.infer<typeof WorkerStateReport> | null {
  const workspace = report.snapshot.workspace;
  if (!workspace || !WORKER_REPORT_NEW_FIELDS.some((field) => workspace[field] !== undefined)) return null;
  const known = { ...workspace };
  for (const field of WORKER_REPORT_NEW_FIELDS) delete known[field];
  return { ...report, snapshot: { ...report.snapshot, workspace: known } };
}
/** While another live registration holds its label, a starting worker
 * tries again when the server says that registration's lease ends
 * (`retryAfterMs`), but at least LABEL_WAIT_MIN_MS and at most
 * LABEL_WAIT_MAX_MS later: a registration that ends early, because its worker
 * stopped in order and gave the label up, is noticed within seconds. A holder
 * that kept the label for LABEL_WAIT_PATIENT_AFTER_MS still runs: from then on
 * the worker tries every LABEL_WAIT_PATIENT_MS, and says that it still waits
 * every LABEL_WAIT_NOTICE_MS. */
const LABEL_WAIT_MIN_MS = 1000;
const LABEL_WAIT_MAX_MS = 5000;
const LABEL_WAIT_PATIENT_AFTER_MS = 2 * 60_000;
const LABEL_WAIT_PATIENT_MS = 30_000;
const LABEL_WAIT_NOTICE_MS = 5 * 60_000;
function labelWaitDelay(retryAfterMs: number | undefined, waitedMs: number): number {
  if (waitedMs >= LABEL_WAIT_PATIENT_AFTER_MS) return LABEL_WAIT_PATIENT_MS;
  // An older server says nothing: try again within the maximum.
  return Math.min(LABEL_WAIT_MAX_MS, Math.max(LABEL_WAIT_MIN_MS, (retryAfterMs ?? LABEL_WAIT_MAX_MS) + 250));
}
/** How long a stop waits for one answer of the server before it goes on without
 * the server (`serverSilent`). What stops the worker gives it a limited time,
 * such as 20 s, then ends it by force: the commands it runs would go on, and
 * the server would not hear of the stop. A command that outlives its stop
 * signal needs up to PROCESS_STOP_GRACE_MS (10 s) of that time. */
const STOP_ANSWER_MS = 5000;
/** How long a stopping worker waits for the server to take its stop report,
 * and how long once the server didn't answer the stop. */
const STOP_REPORT_TIMEOUT_MS = 5000;
const STOP_REPORT_SILENT_TIMEOUT_MS = 2000;
/** On Windows a console that closes (its window's X, a sign-out) ends every
 * process attached to it about 5 s later (measured 5.06 s), while the keeper
 * gives a command that outlives Ctrl+Break PROCESS_STOP_GRACE_MS (10 s). A
 * worker whose console closes reports its stop this long after the close at
 * the latest, whatever still closes, so that its label is free at once;
 * the keeper, which has no console, finishes stopping the runs by itself, and
 * their ends reach the server with the next start, as after any orderly stop. */
const CONSOLE_CLOSE_REPORT_AFTER_MS = 2500;
/** The stop report itself is sent no later than this after the close. */
const CONSOLE_CLOSE_REPORT_BY_MS = 4500;
/** The longest wait between two polls while the server cannot be reached. */
const RECONNECT_MAX_DELAY_MS = 5000;
/** A removal's acknowledgement and its stop report are sent this many times
 * while no answer comes: the worker removes itself
 * only once the server holds the one, and the server signs it out at once
 * with the other instead of after a long wait. */
const REMOVAL_REQUEST_ATTEMPTS = 3;
/** A relay request that got no answer, or a failure of the server or its edge: worth sending again. */
const unanswered = (error: unknown) => error instanceof PersonalResponseError && (error.status === 0 || error.status >= 500);
/** The longest wait between two polls while the local keeper does not renew
 * the executor authority they grant. A refusal that lasts, such as an
 * adapter the keeper retired, ends only with another release on the server,
 * which polling several times a second brings no sooner. */
const RENEWAL_RETRY_MAX_DELAY_MS = 15_000;
/** The longest wait between two attempts to register a rotation's boot id. */
const ROTATION_RETRY_MAX_DELAY_MS = 15_000;
/** A rotation or a renewal that keeps failing says so again only this often,
 * or when its reason changes: without the limit, a failing loop logged
 * several times a second. */
const ROTATION_LOG_INTERVAL_MS = 5 * 60_000;
/** "250 ms", "8 s", "12 min": a delay or elapsed time in a log line. */
const duration = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
const isStaleFence = (error: unknown) => (error as { code?: unknown } | null)?.code === "stale_fence";
/** The worker's own root variable. `OTTI_ROOT` is an agent shell's managed
 * workspace, which a worker started there must never adopt. */
export const WORKER_ROOT_VARIABLE = "OTTI_WORKER_ROOT";
/** The root variable's name before agents' shells took Octomerge's names
 * (`OTTI_*`), which no release after the rename reads: a start that
 * still sets it, and sets neither `--root` nor OTTI_WORKER_ROOT, is refused
 * rather than started on the default root, another identity with a fresh
 * copy of the workspace, the old root's unpublished work stranded. */
const RETIRED_WORKER_ROOT_VARIABLE = "R5D_WORKER_ROOT";
/** A start that found this worker removed from its account: its last run
 * acknowledged the removal and was
 * stopped before it finished, and this start finished it instead of
 * starting. Like a refused credential it ends `start` with
 * CLIENT_CREDENTIAL_EXIT_CODE, so that neither its life vest nor a service
 * manager starts it again. */
export class WorkerRemoved extends WorkerSettingError {
  override name = "WorkerRemoved";
}
/** `--root`, else `OTTI_WORKER_ROOT`, else the default root that holds this
 * worker's state (`personal/<key>`, `key`): ~/.local/share/r5d for a worker
 * an earlier release set up there, which keeps its state there, else
 * ~/.local/share/otti (`defaultWorkerRoot`) — never `OTTI_ROOT`. The root is used at its real
 * path: a link in it, such as the one a move leaves at the old root, is
 * followed here, since the workspace authority refuses a path through one.
 * Workers may share a root (each keeps its own `personal/<key>`), but a root
 * nested inside another worker's root, or inside an agent shell's managed
 * workspace, would put this worker's private state where another worker
 * keeps and synchronizes its own. A root a move left unfinished is refused
 * (`assertNoUnfinishedMove`). Where a merge moved this worker's state into
 * another worker root, the link it left at `personal/<key>` is followed, and
 * the worker runs on that root (`mergedStateRoot`); `onMergeLink` hears of
 * it, with the link. */
export function resolvePersonalWorkerRoot(flag: string | undefined, environment: Record<string, string | undefined>, key: string, onMergeLink?: (link: string, root: string) => void): string {
  const explicit = flag ?? (environment[WORKER_ROOT_VARIABLE] || undefined);
  if (explicit === undefined && environment[RETIRED_WORKER_ROOT_VARIABLE]) {
    let fallback: string;
    try {
      fallback = defaultWorkerRoot(key);
    } catch {
      fallback = DEFAULT_WORKER_ROOT();
    }
    throw new WorkerSettingError(
      `${RETIRED_WORKER_ROOT_VARIABLE} is set (${environment[RETIRED_WORKER_ROOT_VARIABLE]}), and the worker no longer reads it: rename it ${WORKER_ROOT_VARIABLE} where the worker starts, or pass --root. Without it the worker would start on its default root, ${fallback}, as another worker with a fresh copy of the workspace.`,
    );
  }
  const setting = flag ? "--root" : environment[WORKER_ROOT_VARIABLE] ? WORKER_ROOT_VARIABLE : "the default root";
  // A root this user can't resolve (a directory above it that it may not
  // search) is a setting only the person starting the worker can fix: exit
  // 78, so a service doesn't start it again and again.
  let root: string;
  try {
    root = explicit === undefined ? defaultWorkerRoot(key) : canonicalPath(path.resolve(explicit));
  } catch (error) {
    if (error instanceof WorkerSettingError) throw error;
    throw new WorkerSettingError(`The worker root ${path.resolve(explicit ?? DEFAULT_WORKER_ROOT())} (${setting}) can't be resolved (${(error as NodeJS.ErrnoException).code ?? String(error)}): make the directories above it searchable by this user, or choose another with --root or ${WORKER_ROOT_VARIABLE}.`);
  }
  const given = explicit === undefined || path.resolve(explicit) === root ? root : `${path.resolve(explicit)} (${root})`;
  checkWorkerRoot(root, given, setting, environment);
  // The state a merge moved into another root: the link it left leads there.
  const merged = mergedStateRoot(root, key);
  if (merged === null) return root;
  checkWorkerRoot(merged, `${merged} (the link a merge left at ${path.join(root, "personal", key)} leads there)`, setting, environment);
  onMergeLink?.(path.join(root, "personal", key), merged);
  return merged;
}
/** What a worker root may not be: inside an agent shell's managed workspace
 * or another worker's root, or a root whose move is unfinished. */
function checkWorkerRoot(root: string, given: string, setting: string, environment: Record<string, string | undefined>) {
  const fix = `Choose a directory outside it with --root or ${WORKER_ROOT_VARIABLE}.`;
  const managed = environment.OTTI_ROOT;
  if (managed) {
    let workspace: string;
    try {
      workspace = canonicalPath(path.resolve(managed));
    } catch {
      workspace = path.resolve(managed);
    }
    if (within(root, workspace))
      throw new ClientConnectionError(`The worker root ${given} (${setting}) is inside this agent shell's managed workspace (OTTI_ROOT ${managed}). ${fix}`);
  }
  for (let directory = path.dirname(root); ; directory = path.dirname(directory)) {
    if (isWorkerRoot(directory))
      throw new ClientConnectionError(`The worker root ${given} (${setting}) is inside the root of another worker (${directory} holds worker state under personal/). ${fix}`);
    if (path.dirname(directory) === directory) break;
  }
  assertNoUnfinishedMove(root);
}
export function parsePersonalWorkerOptions(
  args: string[],
  environment: Record<string, string | undefined> = process.env,
): PersonalWorkerOptions {
  const values: Record<string, string> = {};
  let autoUpdate: boolean | undefined, keepAwake: boolean | undefined, remote = false, archiveWorkspaceLock = false;
  const allowed = new Set(["label", "base-url", "token", "api-key", "config", "root", "initial-sync", "shell", "description", "cwd"]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--remote") {
      if (remote) throw new Error("Duplicate worker option");
      remote = true;
      continue;
    }
    if (arg === ARCHIVE_WORKSPACE_LOCK_OPTION) {
      if (archiveWorkspaceLock) throw new Error("Duplicate worker option");
      archiveWorkspaceLock = true;
      continue;
    }
    if (arg === "--auto-update" || arg === "--no-auto-update") {
      if (autoUpdate !== undefined) throw new Error("Specify only one automatic update option");
      autoUpdate = arg === "--auto-update";
      continue;
    }
    if (arg === "--keep-awake" || arg === "--no-keep-awake") {
      if (keepAwake !== undefined) throw new Error("Specify only one of --keep-awake and --no-keep-awake");
      keepAwake = arg === "--keep-awake";
      continue;
    }
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (!match || !allowed.has(match[1]!)) throw new Error("Unknown worker option");
    const key = match[1]!;
    if (key in values) throw new Error("Duplicate worker option");
    const value = match[2] ?? args[++index];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    values[key] = value;
  }
  const configPath = values.config ?? defaultClientConfigPath();
  let saved: unknown = {};
  try {
    saved = readPrivateJson(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const label = values.label;
  if (!label || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(label))
    throw new Error("A worker --label is required (letters, numbers, dots, underscores or hyphens)");
  const connection = resolveClientConnection({
    flags: { baseUrl: values["base-url"], token: values.token, apiKey: values["api-key"] },
    config: { path: configPath, explicit: values.config !== undefined, values: clientConfigValues(saved) },
    environment,
  });
  const origin = new URL(connection.origin);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)))
    throw new ClientConnectionError("Worker base URL must use HTTPS or local loopback");
  // Refused before any request: the credential belongs to another origin.
  if (connection.refusal) throw new ClientCredentialError(connection.refusal);
  // The account's one sign-in per server: r5dctl auth login, r5d-browser
  // auth login or this worker's own alias of it saves the credential the worker
  // starts with.
  if (!connection.credential) throw new ClientCredentialError(missingClientCredentialMessage(connection, "r5d-worker"));
  const initialSync = values["initial-sync"] ?? "merge";
  if (initialSync !== "merge" && initialSync !== "reset") throw new Error("--initial-sync must be merge or reset");
  // A remote has no checkouts to synchronize; --cwd is where its commands run.
  if (remote && values["initial-sync"] !== undefined) throw new Error("--initial-sync applies to a worker with a workspace, not to a remote");
  if (remote && archiveWorkspaceLock) throw new Error(`${ARCHIVE_WORKSPACE_LOCK_OPTION} applies to a worker with a workspace, not to a remote`);
  if (!remote && values.cwd !== undefined) throw new Error("--cwd applies to a remote: start it with --remote");
  const cwd = values.cwd === undefined ? undefined : path.resolve(values.cwd.startsWith("~/") ? path.join(os.homedir(), values.cwd.slice(2)) : values.cwd === "~" ? os.homedir() : values.cwd);
  const shell = values.shell === undefined ? undefined : parseShellOption(values.shell);
  // On Windows every command runs in Git Bash unless --shell names PowerShell
  // or cmd, and a worker with a workspace needs Git for Windows for its own
  // Git: without what it needs it does not start, and says what to install
  // before anything registers.
  if (process.platform === "win32") {
    try {
      resolveWorkerShell({ option: shell });
      if (!remote) gitProgram();
    } catch (error) {
      if (error instanceof WindowsShellMissing || (error instanceof WorkspaceError && error.code === GIT_MISSING_CODE)) throw new WorkerSettingError(error.message);
      throw error;
    }
  }
  const description = values.description === undefined ? undefined : parseWorkerDescription(values.description);
  if (description && !description.ok) throw new Error(`--description: ${description.error}`);
  // Not ~/.r5d: the workspace authority lives beneath this root, and it refuses
  // any path with a `.r5d` segment, which marks a legacy worktree (privateRoot).
  let stateLink: string | undefined;
  const root = resolvePersonalWorkerRoot(values.root, environment, personalWorkerKey(connection.origin, label), (link) => {
    stateLink = link;
  });
  // A Windows keeper's socket takes at most WINDOWS_SOCKET_PATH_MAX bytes of
  // path: `<root>\personal\<key>.sock`, or a socket in this account's folder
  // in %ProgramData% when that is longer (keeper-socket.ts). A socket that fits
  // neither, or a folder there that isn't this account's alone, is refused
  // before anything registers.
  if (process.platform === "win32") {
    try {
      const socketPath = personalExecutorSocketPath(personalWorkerStateDirectory({ baseUrl: connection.origin, label, root }));
      if (inWindowsKeeperFolder(socketPath)) prepareWindowsKeeperFolder();
    } catch (error) {
      throw new WorkerSettingError(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    label,
    baseUrl: connection.origin,
    credential: connection.credential.value,
    credentialSource: connection.credential,
    root,
    ...(values.root ?? environment[WORKER_ROOT_VARIABLE] ? { rootGiven: path.resolve((values.root ?? environment[WORKER_ROOT_VARIABLE])!) } : {}),
    ...(stateLink ? { stateLink } : {}),
    configUsesNewName: clientConfigUsesNewName(configPath, values.config !== undefined),
    initialSync,
    ...(shell ? { shell } : {}),
    ...(description?.ok && description.description ? { description: description.description } : {}),
    ...(remote ? { remote: true, cwd: cwd ?? os.homedir() } : {}),
    ...(archiveWorkspaceLock ? { archiveWorkspaceLock: true } : {}),
    autoUpdate,
    keepAwake,
  };
}
/** A request that never got an answer is a typed, transient transport
 * failure: a timed-out or refused connection is not the platform refusing
 * anything, and the journal names it rather than as a bare
 * `publication_failed`, which names no cause. */
export function transportFailure(error: unknown): PersonalResponseError {
  const name = error instanceof Error ? error.name : "";
  return new PersonalResponseError(name === "TimeoutError" || name === "AbortError" ? "personal_transport_timeout" : "personal_transport_failed", 0, false);
}
/** What a remote receives of the conversation's credentials, as its
 * registration answered: `full` when its sign-in has Full access, `secrets`
 * when it has Remote with secrets (everything but the agent credential),
 * `restricted` when it has Remote alone; undefined from a server that does
 * not say. The server decides it on every request, from the credential's
 * current scopes. */
export function personalRemoteAccess(grant: Record<string, unknown>): RemoteAccess | undefined {
  return (REMOTE_ACCESS as readonly unknown[]).includes(grant.remoteAccess) ? (grant.remoteAccess as RemoteAccess) : undefined;
}
/** Every relay answer is a JSON object: a refusal names its `error` code and
 * whether it was rejected before admission, a success carries the route's own
 * fields. The caller names the fields it reads. */
export type PersonalResponseBody = { [field: string]: unknown };
/** The relay answers JSON; anything else (an edge's error page, an empty body)
 * is a typed transport rejection carrying the status, never a parse error. */
export async function readPersonalResponse<T extends PersonalResponseBody = PersonalResponseBody>(response: Response): Promise<T> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new PersonalResponseError(response.ok ? "personal_transport_invalid" : "personal_transport_rejected", response.status, false);
  }
  const body = data && typeof data === "object" && !Array.isArray(data) ? (data as PersonalResponseBody) : null;
  if (!response.ok) {
    throw new PersonalResponseError(
      typeof body?.error === "string" ? body.error : "personal_transport_rejected",
      response.status,
      body?.rejectedBeforeAdmission === true,
      // The server's reason for a refusal, such as the worker a conversation moved to.
      typeof body?.detail === "string" ? body.detail.slice(0, 1000) : undefined,
      body?.storageDetail,
      body?.storageReason,
      typeof body?.retryAfterMs === "number" && Number.isFinite(body.retryAfterMs) && body.retryAfterMs >= 0 ? body.retryAfterMs : undefined,
    );
  }
  if (!body) throw new PersonalResponseError("personal_transport_invalid", response.status, false);
  return body as T;
}
function safeError(error: unknown) {
  const value = (error as { code?: unknown }).code;
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : "personal_operation_unknown";
}
/** Why a renewal of the executor authority failed, for the worker's log:
 * its code, and the reason the worker found for a refusal it names. */
function renewalFailure(error: unknown) {
  const code = safeError(error);
  return error instanceof ExecutorError && error.message && error.message !== error.code ? `${code} (${error.message})` : code;
}
/** What Settings shows of a failed start besides its code: the
 * worker's own message (`refusalMessage`: a held or unverified workspace lock
 * names its process and what to do), or a file system error's call and path,
 * such as the directory that is missing. */
function startupFailureDetail(error: unknown): { detail?: string } {
  const message = refusalMessage(error);
  if (message) return { detail: message };
  const failure = error as NodeJS.ErrnoException | null;
  if (failure && typeof failure.code === "string" && typeof failure.syscall === "string" && typeof failure.path === "string")
    return { detail: [...`${failure.syscall} ${failure.path}`].map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char)).join("").slice(0, 1000) };
  return {};
}
/** The reason a typed refusal gives, for whoever acted on it (an agent reads
 * it as its tool error). Only the worker's own `WorkspaceError` messages are
 * forwarded — platform-authored text naming a path or a limit — never an
 * arbitrary exception's message; bounded and single-line. So is the reason a
 * port forward's connection failed (`PersonalTcpError`'s detail). */
export function refusalMessage(error: unknown): string | undefined {
  const message = error instanceof WorkspaceError ? error.message : error instanceof PersonalTcpError ? error.detail : undefined;
  if (message === undefined) return undefined;
  const text = [...message].map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char)).join("").replace(/ {2,}/g, " ").trim().slice(0, 1000);
  return text && text !== (error as { code?: unknown }).code ? text : undefined;
}
/** What storage measured for a capacity refusal the worker passes on (storage's
 * own, or a workspace synchronization stopped by one), as storage sent it:
 * the server words it, with its remedy, for whoever acted. */
export function refusalStorageDetail(error: unknown): StorageRefusalDetail | undefined {
  if (!(error instanceof WorkspaceError) || !isStorageCapacityCode(error.code)) return undefined;
  const parsed = StorageRefusalDetail.safeParse(error instanceof StorageRefusalError ? error.detail : (error as { storageDetail?: unknown }).storageDetail);
  return parsed.success ? parsed.data : undefined;
}
const resetBatchId = (instanceId: string) => `${instanceId.slice(0, 16)}-${Date.now().toString(36)}`;
const rejectedBeforeAdmission = (error: unknown) => (error as { rejectedBeforeAdmission?: unknown } | null)?.rejectedBeforeAdmission === true;
/** Input, an EOF or a resize that reached a terminal after its command had
 * ended or its input had: `r5dctl shell` sends the end of its own
 * input when that ends, which can cross a short command's exit. The executor
 * refused it before sending anything, and the terminal's client expects that
 * answer: it is how a terminal ends, not a failure to report. The same
 * refusal of an agent's `shell_write` still is. */
const TERMINAL_END_REFUSALS = new Set(["run_not_running", "stdin_closed"]);
function terminalInputAfterEnd(request: unknown, error: unknown): boolean {
  if (!rejectedBeforeAdmission(error) || !TERMINAL_END_REFUSALS.has(safeError(error))) return false;
  const value = request as { kind?: unknown; command?: { method?: unknown; run?: { operationId?: unknown } } } | null;
  const command = value?.command;
  if (!command || (command.method !== "write" && command.method !== "resize")) return false;
  // A remote's terminal is a run of the `terminal:` operations; its other runs are agents' commands.
  const operationId = command.run?.operationId;
  return value?.kind === "terminal" || (value?.kind === "remote" && typeof operationId === "string" && operationId.startsWith("terminal:"));
}
/** Every `inspect` method only reads: a status, a process list, a file, a
 * directory, a history, a walk, a search. Recording a failed read `unknown`
 * claimed an effect it cannot have had and masked the real ones: a client
 * that polls a directory that need not exist, each answer a definite
 * `not_found`, left hundreds of unknown rows in the ledger within the hour. */
const readOnlyRequest = (request: unknown) => (request as { kind?: unknown } | null)?.kind === "inspect";
/** A checkout's preparation for an agent's shell (`agent` `ensureHydrated`)
 * admits no command: the shell is its own `start` afterwards. It runs
 * the same steps an `inspect` read runs first, and its outcome is as
 * definite: the worker knows what it did, preparation is repeated before
 * every call that needs the checkout, and what an interrupted one left
 * blocks the checkout with its own reason (`hydration_incomplete`,
 * `reset_unfinished`), which the next preparation reports or finishes.
 * Recording its failure `unknown` left a record nothing settles while the
 * runner had already refused the shell before admission. */
const preparationRequest = (request: unknown) => {
  const value = request as { kind?: unknown; command?: { method?: unknown } } | null;
  return value?.kind === "agent" && value.command?.method === "ensureHydrated";
};
/** A durable action that begun twice does nothing more than once: a read, a
 * run's control (the keeper knows it by its ID), a checkout's preparation, and
 * this worker's removal, which is answered again until the server has it. */
const repeatableRequest = (request: unknown) => unrecordedRequest(request) || (request as { kind?: unknown } | null)?.kind === "remove";
/** One of these that is never recorded at all: once its answer is lost, the
 * same is simply done again. (A removal's is kept: the worker stops for good
 * once the server has it.) A checkout is prepared before each of an agent's
 * commands, and every record is a write to the disk. */
const unrecordedRequest = (request: unknown) => personalActionClass(request) !== "mutation" || preparationRequest(request);
/** What nothing but its record keeps from being begun a second time: an
 * installation, and steps on a computer's screen. Any other action has a
 * receipt of its own where it takes effect, which a second delivery meets. */
const onceByRecord = (request: unknown) => ["update-clis", COMPUTER_REQUEST_KIND].includes(String((request as { kind?: unknown } | null)?.kind));
/** What a read or a run control gets from the keeper when the executor's
 * authority rotated while it ran: a release handoff no longer waits for them.
 * The keeper checks the fence and the principal before any effect, so
 * such an action is run again, under the rotated authority. A refusal that
 * persists (an authority that really lapsed) is reported as before. */
const ROTATION_REFUSALS = new Set(["stale_fence", "unauthenticated", "wrong_principal", "grant_hello_mismatch"]);
const ROTATION_RETRY_DELAYS_MS = [100, 400, 1000];
const CliUpdateRequest = z.object({ kind: z.literal("update-clis"), userId: z.string(), command: z.object({ version: z.string(), workerPackageSpec: z.string().optional(), r5dctlPackageSpec: z.string().optional() }).passthrough() }).passthrough();
/** The relay ledger keeps a row only until the server retires its action, but
 * SQLite keeps the pages of deleted rows in the file, which never shrinks by
 * itself: one worker's ledger kept the 26 GB it reached before rows were
 * deleted, all of it free pages. The worker compacts the ledger when it opens
 * it, before it takes actions, and then every RELAY_LEDGER_COMPACTION_INTERVAL_MS:
 * once at least 16 MiB and half of the file are free pages, and at most 16 MiB
 * are rows, which `VACUUM` copies while it holds the event loop (about 0.2 s
 * on a Linux x64 server). */
const RELAY_LEDGER_COMPACTION: SqliteCompactionLimits = { minFreeBytes: 16 * 1024 * 1024, maxLiveBytes: 16 * 1024 * 1024 };
const RELAY_LEDGER_COMPACTION_INTERVAL_MS = 5 * 60_000;
const formatDuration = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
/** Compacts the relay ledger when it is worth it and logs what that did. A
 * failure (a full disk, another connection writing) leaves the ledger as it
 * was, every row kept, and the next check tries again. `deferred` remembers
 * that this process already said why a ledger of many rows waits. */
export function compactRelayLedger(ledger: Database, file: string, logged: { deferred?: boolean } = {}): SqliteCompaction | null {
  const log = (line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`);
  let result: SqliteCompaction;
  try {
    result = compactSqliteStore(ledger, file, RELAY_LEDGER_COMPACTION);
  } catch (error) {
    const reason = error instanceof Error && error.name === "SQLiteError" ? `${safeError(error)}: ${error.message.replace(/\s+/g, " ").slice(0, 200)}` : safeError(error);
    log(`relay ledger compaction failed (${reason}); it is unchanged, and the worker tries again in ${RELAY_LEDGER_COMPACTION_INTERVAL_MS / 60_000} minutes`);
    return null;
  }
  if (result.state === "kept") {
    const { size } = result, live = (size.pages - size.freePages) * size.pageSize;
    if (result.reason === "live" && !logged.deferred) {
      logged.deferred = true;
      log(`relay ledger compaction deferred: relay.sqlite holds ${formatBytes(live)} of rows beside ${formatBytes(size.freePages * size.pageSize)} of free pages, and one compaction copies at most ${formatBytes(RELAY_LEDGER_COMPACTION.maxLiveBytes)} of rows; it runs once retired actions bring them below that`);
    }
    return result;
  }
  const { before, after } = result;
  if (!result.vacuumed && after.fileBytes >= before.fileBytes) return result;
  const took = `relay ledger compacted in ${formatDuration(result.durationMs)}`;
  const free = ` (${formatCount(before.freePages)} of its ${formatCount(before.pages)} pages were free)`;
  log(!result.checkpointed
    ? `${took} to ${formatBytes(after.pages * after.pageSize)}${free}; relay.sqlite stays at ${formatBytes(after.fileBytes)} until a checkpoint completes, which another connection to it holds back`
    : `${took}: relay.sqlite went from ${formatBytes(before.fileBytes)} to ${formatBytes(after.fileBytes)}${result.vacuumed ? free : ", finishing an earlier compaction that no checkpoint had completed"}`);
  return result;
}
export function personalWorkerStateDirectory(options: Pick<PersonalWorkerOptions, "baseUrl" | "label" | "root">) {
  return path.join(options.root, "personal", personalWorkerKey(options.baseUrl, options.label));
}
/** The typed identity this worker process reports beside its free-form
 * metadata: the running package, the keeper it adopted or started (none
 * before the keeper is open), the hello its executor adapter speaks, its
 * update policy, its shells, the description it was started with,
 * how it was started and installed, the tools agents'
 * commands find on it (none until its first check finishes), the Bun it
 * runs on (bun-version.ts), the life vest it runs under (none until its
 * report is read), which of the earlier names it still uses (`names`), its
 * host and its capability flags. */
export function personalWorkerIdentity(input: {
  version: string;
  keeper: KeeperIdentity | null;
  updatePolicy: ClientUpdatePolicy | null;
  shell?: WorkerShell;
  description?: string;
  /** False for a remote. */
  workspace?: boolean;
  tools?: WorkerTools;
  lifeVest?: LifeVestIdentity | null;
  names?: ClientNames;
  capabilities: Record<string, unknown>;
}): WorkerClientIdentity {
  const runtime = runningBun();
  return {
    kind: "worker",
    package: clientPackageIdentity("@ricsam/r5d-worker", input.version),
    keeper: input.keeper,
    adapter: { protocol: { min: RUNTIME_PROTOCOL, max: RUNTIME_PROTOCOL }, capabilities: [EXECUTOR_CAPABILITY] },
    updatePolicy: input.updatePolicy,
    ...(input.shell ? { shell: input.shell } : {}),
    description: input.description ?? null,
    workspace: input.workspace ?? true,
    // With who installed the r5d-worker its PATH runs, for Settings' manual update.
    launch: reportedClientLaunch("r5d-worker"),
    ...(input.tools ? { tools: input.tools } : {}),
    ...(runtime ? { runtime } : {}),
    ...(input.lifeVest ? { lifeVest: input.lifeVest } : {}),
    ...(input.names ? { names: input.names } : {}),
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    capabilities: clientCapabilityNames(input.capabilities),
  };
}
/** Which of the earlier names this worker still uses (`ClientNames`): its
 * root as given and where it is, its installation's directory once it
 * registered (`installation`), and the file its sign-in came from. */
export function personalWorkerNames(options: Pick<PersonalWorkerOptions, "root" | "rootGiven" | "stateLink" | "remote" | "credentialSource">, stateDirectory: string, installationId: string | null): ClientNames {
  let installation: string | null = null;
  if (installationId)
    try {
      installation = path.join(stateDirectory, options.remote ? "remote" : "workspace", installationDirectory(stateDirectory, installationId));
    } catch {
      // Under two names, which the start refused: nothing to report.
    }
  const source = options.credentialSource?.source;
  return clientNamesReport({
    client: "r5d-worker",
    stateDirectory,
    paths: [
      { kind: "root", path: options.rootGiven },
      { kind: "root", path: options.root },
      // The root whose merge link the start followed: removing it would strand this worker.
      { kind: "root", path: options.stateLink ? path.dirname(path.dirname(options.stateLink)) : null },
      { kind: "installation", path: installation },
      { kind: "signIn", path: source?.kind === "config" ? source.path : null },
    ],
  });
}
/** HTTP reconnects never replace the local source/PTY keeper. `stop` is the
 * user's stop: the start notices it at its waits (registration, the
 * keeper and workspace opening, the initial resets, the ready poll), closes
 * what it opened and throws `PersonalWorkerStopped`. `lifeVest` is the link
 * to the life vest that runs this worker, if any: the worker names its
 * keeper and its poll loop's turns in its heartbeat, and reports the life
 * vest in its identity. */
export async function startPersonalWorker(options: PersonalWorkerOptions, version: string, updates?: ClientUpdater, stop?: AbortSignal, lifeVest?: LifeVestLink | null) {
  // A saved sign-in of the earlier format is swapped for the current one first, once the server issues it: the same
  // sign-in, so the worker keeps its identity and its running commands their credentials.
  if (options.credentialSource) {
    const swap = await swapEarlierFormatCredential({ origin: options.baseUrl, credential: options.credentialSource });
    const notice = credentialSwapNotice(swap);
    if (notice) process.stderr.write(`${WORKER_LOG} ${notice}\n`);
    if (swap.connection.credential) {
      options.credential = swap.connection.credential.value;
      options.credentialSource = swap.connection.credential;
    }
  }
  const root = personalWorkerStateDirectory(options);
  // Started on a root a merge left a link in: the state is where the link leads.
  if (options.stateLink)
    process.stderr.write(
      `${WORKER_LOG} its state is in ${options.root}, where a merge moved it: the link the merge left at ${options.stateLink} leads there. Start it with --root ${options.root} (or OTTI_WORKER_ROOT), so that it no longer needs that link\n`,
    );
  // A removal an earlier process of this worker acknowledged and did not
  // finish: it was killed, or crashed, while it
  // stopped or deleted its files. This start finishes it, before anything
  // here makes the data directory or an identity again, and starts nothing.
  const interrupted = interruptedRemoval(root);
  if (interrupted) await finishInterruptedRemoval(interrupted);
  /** Deletes what the interrupted removal left, reports the deletion as the
   * removal's stop (the server takes that report from any process of the
   * registration that acknowledged the removal) and ends the start as a
   * refused sign-in does (`WorkerRemoved`). */
  async function finishInterruptedRemoval(marker: RemovalMarker): Promise<never> {
    const log = (line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`);
    const subject = options.remote ? "remote" : "worker";
    log(`removal: this ${subject} was removed from your account, and its last run stopped before it had deleted its files: deleting its data directory ${root}`);
    // Its heartbeat would write there again.
    await lifeVest?.close();
    const files = await deleteWorkerData(root);
    const report: WorkerRemovalReport = { removalId: marker.removalId, files: files.files, directory: root, leftover: files.leftover, ...(files.files === "partial" ? { detail: files.detail } : {}) };
    try {
      await send(`/api/personal/resources/worker/${encodeURIComponent(marker.resourceId)}/stopped`, { instanceId: marker.instanceId, bootId: randomUUID(), removal: report }, AbortSignal.timeout(STOP_REPORT_TIMEOUT_MS));
      log("removal: reported to the server");
    } catch (error) {
      // Signed out or forgotten already, or no answer: the server finished, or finishes, the removal without it.
      log(`removal: could not report it (${safeError(error)})`);
    }
    throw new WorkerRemoved(
      files.files === "deleted"
        ? `This ${subject} was removed from your account, and its last run stopped before it had deleted its files: they are deleted now (${root}). It doesn't start again; to connect this machine again, sign in with r5d-worker auth and start it.`
        : `This ${subject} was removed from your account, and its last run stopped before it had deleted its files, nor could this start delete all of them: ${files.leftover} is left (${files.detail}). Delete it yourself; to connect this machine again, sign in with r5d-worker auth and start it.`,
    );
  }
  // Aborted by a user stop, during the start (`stop`) or later (`close`): it
  // cancels what a stop may abandon, the poll in flight and the poll
  // loop's pauses, and starts nothing new. Results of what already ran are
  // still acknowledged.
  const halt = new AbortController();
  const halted = () => halt.signal.aborted;
  if (stop?.aborted) halt.abort();
  else stop?.addEventListener("abort", () => halt.abort(), { once: true });
  const checkStop = () => {
    if (halted()) throw new PersonalWorkerStopped();
  };
  /** Waits `ms`, or until a stop. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (halted()) return resolve();
      const done = () => {
        clearTimeout(timer);
        halt.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      halt.signal.addEventListener("abort", done, { once: true });
    });
  privateDirectory(root);
  const identityFile = path.join(root, "identity.json");
  let identity: { resourceId: string; instanceId: string };
  try {
    identity = readPrivateJson(identityFile) as typeof identity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    identity = { resourceId: `worker-${randomUUID()}`, instanceId: `host-${randomUUID()}` };
    createPrivateJson(identityFile, identity, { durable: true });
  }
  const endpoint = `/api/personal/resources/worker/${encodeURIComponent(identity.resourceId)}`;
  /** The requests on their way that a stop waits for. */
  const awaited = new Set<AbortController>();
  /** A stop found that the server doesn't answer: one request of the stop, or
   * one on its way when it began, got no answer for STOP_ANSWER_MS. The stop
   * then goes on without the server: every request on its way ends and any
   * further one fails at once, both as when their time runs out. What they
   * were for waits for the next start, as after a connection that broke: an
   * acknowledgement in the ledger, a publication in the sync engine's state. */
  let serverSilent = false;
  const unansweredStop = () => new DOMException("The server did not answer while the worker stopped", "TimeoutError");
  const limitAnswer = (answer: AbortController) => {
    setTimeout(() => {
      if (serverSilent || !awaited.has(answer)) return;
      serverSilent = true;
      process.stderr.write(`${WORKER_LOG} stopping without the server, which didn't answer for ${duration(STOP_ANSWER_MS)}: what it didn't take yet is sent again at the next start\n`);
      for (const each of awaited) each.abort(unansweredStop());
    }, STOP_ANSWER_MS).unref?.();
  };
  halt.signal.addEventListener("abort", () => awaited.forEach(limitAnswer), { once: true });
  /** `signal` (the stop) may cancel the request: it then throws
   * `PersonalWorkerStopped`, whatever the server had answered. A stop waits
   * for any other request only while the server answers (`serverSilent`). */
  async function request<T extends PersonalResponseBody = PersonalResponseBody>(pathname: string, body: unknown, timeoutMs = 30000, signal?: AbortSignal): Promise<T> {
    if (serverSilent) throw transportFailure(unansweredStop());
    const answer = new AbortController();
    awaited.add(answer);
    if (halted()) limitAnswer(answer);
    try {
      return await send<T>(pathname, body, AbortSignal.any([answer.signal, AbortSignal.timeout(timeoutMs)]), signal);
    } finally {
      awaited.delete(answer);
    }
  }
  /** The worker's authority ends by this computer's clock, also where that is wrong. */
  const byThisClock = leaseOnThisClock((by) =>
    void process.stderr.write(`${WORKER_LOG} this computer's clock is ${by} the server's. The worker works all the same, but where this clock is the wrong one, the times of commands, files and commits are wrong until it is set\n`));
  /** One request, answered before `limit` ends it. The reports of a stop go
   * out this way: they are sent whether the server answered the stop or not. */
  async function send<T extends PersonalResponseBody = PersonalResponseBody>(pathname: string, body: unknown, limit: AbortSignal, signal?: AbortSignal): Promise<T> {
    let response: Response;
    const sentAt = Date.now();
    try {
      response = await fetch(options.baseUrl + pathname, {
        method: "POST",
        headers: { authorization: `Bearer ${options.credential}`, "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
    } catch (error) {
      if (signal?.aborted) throw new PersonalWorkerStopped();
      throw transportFailure(error);
    }
    try {
      return byThisClock(await readPersonalResponse<T>(response), sentAt);
    } catch (error) {
      if (signal?.aborted) throw new PersonalWorkerStopped();
      // It began to answer and didn't finish in time.
      if (limit.aborted) throw transportFailure(limit.reason);
      throw error;
    }
  }
  /** What the person starting the worker reads when the server refuses its
   * credential: where it came from, why, and the commands that fix it with this
   * start's server, configuration and label. */
  const credentialRefusalMessage = (error: PersonalResponseError, credential: ClientCredential) =>
    refusedClientCredentialMessage({ client: "r5d-worker", origin: options.baseUrl, credential, status: error.status, code: error.code, detail: error.detail, label: options.label, remote: options.remote });
  const cli = await resolvePersonalCliEntrypoint(options.cliEntrypoint, version);
  // macOS's memory reader, loaded before registration reports the load.
  await prepareHostLoad();
  // Resolved once per process, before registration reports it.
  const shell = resolveWorkerShell({ option: options.shell });
  const shellNotice = shellFallbackNotice(shell);
  if (shellNotice) process.stderr.write(`${WORKER_LOG} ${shellNotice}\n`);
  const windowsShells = windowsShellsNotice(shell);
  if (windowsShells) process.stderr.write(`${WORKER_LOG} ${windowsShells}\n`);
  // Where agents' commands look for programs, asked of the person's own shell
  // in the background, and the tools they find there: the identity names them
  // once the first check finishes, and a reconnect checks again. A stop ends
  // both.
  const searchPath = startAgentSearchPath({ root, shell, signal: halt.signal, log: (line) => process.stderr.write(`${WORKER_LOG} ${line}\n`) });
  const tools = startWorkerToolsCheck(searchPath, halt.signal);
  // One id per process: the web runtime rotates this worker's executor
  // authority when it sees a new one, since a restarted keeper's executor
  // refuses the epoch its predecessor held. A keeper whose authority lapsed
  // in place takes a new one for the same reason (a rotation). `bootId` is the
  // one this process reports, a rotation's from the rotation's start;
  // `registeredBootId` is the one the server holds for it, which every poll
  // names.
  let bootId: string = randomUUID();
  let registeredBootId = bootId;
  // A staged update this process is leaving for. Always reported (null when
  // not draining) so that a new process's registration clears its predecessor's.
  let drain: PersonalWorkerDrain | null = null;
  /** When `drain` began (`performance.now()`); its own `startedAt` is for people. */
  let drainingSince = 0;
  // Consecutive polls refused for the credential; one is checked again, two are definite.
  let credentialRefusals = 0;
  let startup: { state: "initializing" | "ready" | "failed"; code?: string; detail?: string } = { state: "initializing" };
  let runtime: PersonalWorkerRuntime | PersonalRemoteRuntime | undefined;
  /** Set once the keeper has not renewed the executor authority the polls
   * grant for WORKER_NOT_TAKING_WORK_AFTER_MS: the worker takes no work
   * meanwhile, and reports it (`WORKER_EXECUTION_METADATA_KEY`). */
  let notTakingWork: WorkerExecutionReport["notTakingWork"] = null;
  // A remote reports none of the workspace capabilities: it takes
  // commands, terminals, file tools and artifact transfers only.
  const capabilities = options.remote ? {
    [ARTIFACT_TRANSFER_FAST_CHUNKS_CAPABILITY]: true, [ARTIFACT_TRANSFER_LARGE_CHUNKS_CAPABILITY]: true, transientReads: true, workerState: true, updateClis: true,
    workerDrain: true, [CLIENT_CUTOVER_CAPABILITY]: true, [CLIENT_REGISTRY_CAPABILITY]: true, [TERMINAL_STREAM_CAPABILITY]: true, artifactTransfers: true, ownedArtifacts: true, [REMOTE_EXECUTION_CAPABILITY]: true,
    [ARTIFACT_DELETE_CAPABILITY]: true,
    // Applies the command slots its owner chooses and reports its load.
    [WORKER_COMMAND_SLOTS_CAPABILITY]: true,
    // Reports whether it takes work: its keeper renews the executor authority.
    [WORKER_EXECUTION_REPORT_CAPABILITY]: true,
    // Terminal commands without a PTY.
    [TERMINAL_PIPES_CAPABILITY]: true,
    // Input with NUL is delivered, or refused definitely.
    [NUL_INPUT_CAPABILITY]: true,
    // Agents' shells have `otti`, the bundled CLI by Octomerge's name.
    [AGENT_OTTI_CAPABILITY]: true,
    // Octomerge's names: OTTI_ROOT and OTTI_SESSION_ID in shells, `$OTTI_ROOT`
    // paths. The client contract requires it.
    [OTTI_NAMES_CAPABILITY]: true,
    // `remove`: it stops for good and deletes its data directory when asked.
    [WORKER_REMOVAL_CAPABILITY]: true,
    // `remove` with `shutdown`: it says it was shut down, not removed.
    [WORKER_SHUTDOWN_CAPABILITY]: true,
    // Uploads its agents' command output once a command ended, while the
    // server announces that it keeps it (`commandOutput`).
    [COMMAND_OUTPUT_UPLOAD_CAPABILITY]: true,
    // A remote request's `release`: a run whose processes could not be
    // confirmed stopped is released on request (`otti ps release`).
    [RUN_RELEASE_CAPABILITY]: true,
    // Answers requests for the screens it reaches (`COMPUTERS_METADATA_KEY`),
    // and streams them to the web app.
    [COMPUTER_USE_CAPABILITY]: true,
    [COMPUTER_TAKEOVER_CAPABILITY]: true,
  } as Record<string, boolean> : { [ARTIFACT_TRANSFER_FAST_CHUNKS_CAPABILITY]: true, [ARTIFACT_TRANSFER_LARGE_CHUNKS_CAPABILITY]: true, transientReads: true, workerState: true, updateClis: true, durableWorkspace: true, fileWalk: true, fileSearch: true, agentFileReads: true, publishReceipts: true, workerDrain: true, [CLIENT_CUTOVER_CAPABILITY]: true, [CLIENT_REGISTRY_CAPABILITY]: true, [TERMINAL_STREAM_CAPABILITY]: true, artifactTransfers: true, ownedArtifacts: true, artifactSource: true, artifactSync: true, artifactZstd: ARTIFACT_ZSTD_SUPPORTED,
    // Applies the command slots its owner chooses and reports its load.
    [WORKER_COMMAND_SLOTS_CAPABILITY]: true,
    // Reports whether it takes work: its keeper renews the executor authority.
    [WORKER_EXECUTION_REPORT_CAPABILITY]: true,
    // Terminal commands without a PTY.
    [TERMINAL_PIPES_CAPABILITY]: true,
    // Input with NUL is delivered, or refused definitely without blocking the checkout.
    [NUL_INPUT_CAPABILITY]: true,
    // Agents' shells have `otti`, the bundled CLI by Octomerge's name.
    [AGENT_OTTI_CAPABILITY]: true,
    // Octomerge's names: OTTI_ROOT and OTTI_SESSION_ID in shells, `$OTTI_ROOT`
    // paths, the git remote `otti`. The client contract requires it.
    [OTTI_NAMES_CAPABILITY]: true,
    // Port forwards: larger and overlapping operations, and the live channel (`forward-stream.ts`).
    [TCP_FORWARD_FLOW_CAPABILITY]: true,
    [TCP_FORWARD_STREAM_CAPABILITY]: true,
    // `op: "delete"` of a session's artifact: the user deletes a file they uploaded.
    [ARTIFACT_DELETE_CAPABILITY]: true,
    // Checkouts at projects/<slug>/<branch> and the `remoteUrl` origin.
    [PROJECT_SLUGS_CAPABILITY]: true,
    // Project slug renames relocate checkouts and manifests in place.
    [PROJECT_RENAMES_CAPABILITY]: true,
    // Branches by any name the server accepts.
    [GIT_BRANCH_NAMES_CAPABILITY]: true,
    // Projects without a remote and SSH remotes: their checkouts' configuration.
    [GIT_REMOTES_CAPABILITY]: true,
    // `reconcileAction`: an `action_unknown` block settled from its run's receipts.
    controlActionReconciliation: true,
    // `inspect raw` reads a byte range of a file of any size: the chat's previews and downloads.
    [WORKER_FILE_RANGES_CAPABILITY]: true,
    // `kind: "run"`: a conversation that moved to another worker polls,
    // writes to and stops the runs it left here, by their own record.
    [RUN_REQUESTS_CAPABILITY]: true,
    // `processRelease` and a run request's `release`: a run whose processes
    // could not be confirmed stopped is released on request.
    [RUN_RELEASE_CAPABILITY]: true,
    // A run request's `poll` takes `ordered` and `tail`: the output in the
    // order it was written (`host-output-order-v1`).
    [RUN_OUTPUT_ORDER_CAPABILITY]: true,
    // The workspace's and the history steps' persisting refusals, in poll metadata.
    [WORKER_PUBLICATION_CAPABILITY]: true,
    // Copies left behind are gone: every worker keeps a checkout of
    // every live branch, installed from the server's inventory, and carries
    // project history over Git's protocol through the `history` scope.
    [WORKER_CHECKOUT_INVENTORY_CAPABILITY]: true,
    // The inventory names the newest restore of the server's database with
    // its heads: a head a restore took back is published again.
    [WORKER_RESTORE_LABEL_CAPABILITY]: true,
    // Publication refusals carry their evidence, and `publicationCheck` runs
    // the publisher's rules read-only for a remediation.
    [WORKER_REMEDIATION_EVIDENCE_CAPABILITY]: true,
    // An identified publication of a checkout's history alone, for a backend
    // sync's checkouts after the one that published the workspace.
    [WORKER_HISTORY_PUBLICATION_CAPABILITY]: true,
    // The workspace sync engine: it opens once the server's registration or
    // poll answer carries `workspace`.
    [WORKER_WORKSPACE_SNAPSHOTS_CAPABILITY]: true,
    // No account Git repository: only the storage requests and fields that
    // workspace snapshots use.
    [WORKER_WORKSPACE_SNAPSHOTS_ONLY_CAPABILITY]: true,
    // `remove`: it publishes what it can, stops for good and deletes its data
    // directory when asked.
    [WORKER_REMOVAL_CAPABILITY]: true,
    // `remove` with `shutdown`: it says it was shut down, not removed.
    [WORKER_SHUTDOWN_CAPABILITY]: true,
    // Uploads its agents' command output once a command ended, while the
    // server announces that it keeps it (`commandOutput`).
    [COMMAND_OUTPUT_UPLOAD_CAPABILITY]: true,
    // Answers requests for the screens it reaches (`COMPUTERS_METADATA_KEY`),
    // and streams them to the web app.
    [COMPUTER_USE_CAPABILITY]: true,
    [COMPUTER_TAKEOVER_CAPABILITY]: true };
  /** The latest publication cycle's state for the poll metadata, bound
   * to this process's boot id; null until a cycle completes. */
  const publicationState = (): WorkerPublicationState | null => {
    const state = runtime?.publicationState();
    return state ? { bootId, ...state } : null;
  };
  /** The installation this worker registered with, once it did: the names
   * report names its directory. */
  let registeredInstallation: string | null = null;
  /** The screen this worker reaches, when it runs in a macOS VM whose window
   * offers it (`computer/`). */
  let computers: WorkerComputers | null = null;
  /** Keeps this computer from going to sleep by itself while agents work on
   * it: while a keeper runs one of their commands, or, as the poll answers
   * say, their chats are in the middle of a step here or read a terminal of
   * theirs. A person's own terminal doesn't. */
  const keepAwake = new KeepAwake({
    program: "otti-worker",
    working() {
      const commands = runtime?.keeper.commands ?? 0;
      return commands ? `${commands} ${commands === 1 ? "command runs" : "commands run"}` : null;
    },
    log: (line) => process.stderr.write(`${WORKER_LOG} ${line}\n`),
    setting: options.keepAwake,
    windowsHold: windowsKeepAwake,
  });
  void keepAwake.start();
  // The legacy keys stay beside the typed identity: a server release that
  // predates it reads them.
  const metadata = () => ({
    startup,
    version,
    ...(CONTENT_DIGEST ? { contentDigest: CONTENT_DIGEST } : {}),
    bootId,
    r5dctlVersion: cli.version,
    r5dctlSource: cli.source,
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    autoUpdate: updates?.status,
    drain,
    capabilities,
    // Where its data is: what a removal deletes, and what the server names
    // for it once it is offline.
    [WORKER_DATA_DIRECTORY_METADATA_KEY]: root,
    // Always sent by a worker with a workspace, so a new process replaces the
    // report of the one before it even before its own first cycle completes.
    ...(options.remote ? {} : { [WORKER_PUBLICATION_METADATA_KEY]: publicationState() }),
    // Where a remote runs commands and resolves relative and ~ paths.
    ...(options.remote ? { remote: { cwd: runtime?.remote?.cwd ?? options.cwd ?? os.homedir(), home: os.homedir() } } : {}),
    // What it runs and the load of its host: measured now.
    [WORKER_LOAD_METADATA_KEY]: { sampledAt: new Date().toISOString(), slots: runtime?.keeper.slots ?? null, ...sampleHostLoad(root) } satisfies WorkerLoadReport,
    // Whether it takes work: the server holds its work and says why while it does not.
    [WORKER_EXECUTION_METADATA_KEY]: { notTakingWork } satisfies WorkerExecutionReport,
    // Always sent, so that an empty list replaces what an earlier process reported.
    [COMPUTERS_METADATA_KEY]: computers?.reported() ?? [],
    // Whether this computer is kept awake while agents work; null for one that needs nothing.
    [KEEP_AWAKE_METADATA_KEY]: keepAwake.report,
    [CLIENT_IDENTITY_METADATA_KEY]: personalWorkerIdentity({ version, keeper: runtime?.keeper.identity ?? null, updatePolicy: updates?.policy ?? null, shell, description: options.description, workspace: !options.remote, tools: tools.current(), lifeVest: lifeVest?.report() ?? null, names: personalWorkerNames(options, root, registeredInstallation), capabilities }),
  });
  /** Tells the server that this process stopped in order, as its last
   * request: a worker that starts with the label under another identity (the
   * Pod that replaces this one, another machine) takes the label over at once
   * instead of waiting for this registration's lease to end. Never sent for an
   * update's restart, after which this identity registers again. Best effort:
   * without it the lease ends 45 s after the last check-in, as after a crash.
   * It names the boot id the server holds for this process, not that of
   * a rotation still pending. */
  async function reportStop(timeoutMs = serverSilent ? STOP_REPORT_SILENT_TIMEOUT_MS : STOP_REPORT_TIMEOUT_MS) {
    try {
      await send(`${endpoint}/stopped`, { instanceId: identity.instanceId, bootId: registeredBootId }, AbortSignal.timeout(timeoutMs));
      process.stderr.write(`${WORKER_LOG} stopped: the label ${options.label} is free for a worker that replaces this one\n`);
    } catch (error) {
      // Nothing of this process to give up: it never registered, a newer
      // process replaced it, its sign-in is refused, or the server is too old
      // to take stop reports.
      if (error instanceof PersonalResponseError && [401, 403, 404, 409].includes(error.status)) return;
      process.stderr.write(`${WORKER_LOG} could not report the stop (${safeError(error)}): a worker that replaces this one connects as ${options.label} once this registration's lease ends, 45 s after its last check-in\n`);
    }
  }
  /** Registers this process. While another live registration holds the label,
   * it waits for it in-process instead of failing the start, saying
   * once which registration and until when: the worker this one replaces (a
   * new Pod, a reinstalled machine) that did not stop in order and whose lease
   * has not ended, or another worker that still runs with this label. A stop
   * ends the wait. */
  async function register(): Promise<PersonalResponseBody> {
    const started = Date.now();
    let noticedAt: number | null = null;
    for (;;) {
      try {
        const registered = await request("/api/personal/resources/register", { kind: "worker", ...identity, label: options.label, metadata: metadata() }, 30000, halt.signal);
        if (noticedAt !== null) process.stderr.write(`${WORKER_LOG} the label ${options.label} is free after ${Math.round((Date.now() - started) / 1000)} s of waiting; connecting\n`);
        return registered;
      } catch (error) {
        if (!(error instanceof PersonalResponseError) || error.code !== PERSONAL_RESOURCE_ALREADY_LIVE) throw error;
        const waited = Date.now() - started;
        // An older server names no registration.
        const holder = error.detail ?? `Another registration holds the label ${options.label}: the worker this one replaces, until it stops or 45 s after its last check-in, or another worker that still runs with this label.`;
        if (noticedAt === null) {
          noticedAt = Date.now();
          process.stderr.write(`${WORKER_LOG} waiting to connect as ${options.label}: ${holder} This worker connects then, checking every few seconds. If both should run, stop this one and start it with another --label.\n`);
        } else if (Date.now() - noticedAt >= LABEL_WAIT_NOTICE_MS) {
          noticedAt = Date.now();
          process.stderr.write(`${WORKER_LOG} still waiting to connect as ${options.label} (${Math.round(waited / 60_000)} min): ${holder}\n`);
        }
        await pause(labelWaitDelay(error.retryAfterMs, waited));
        checkStop();
      }
    }
  }
  // A workspace lock that cannot tell whether the process that took it still
  // runs (one an older release left) is asked about now, in the terminal
  // this worker was started from, before anything registers.
  if (!options.remote && !options.archiveWorkspaceLock && canAskInTerminal()) {
    await askAboutWorkspaceLocks(root, halt.signal, (line) => process.stderr.write(`${WORKER_LOG} ${line}\n`));
    checkStop();
  }
  const grant = PersonalWorkerGrant.parse(
    await register().catch(async (error: unknown) => {
      // A stop while the registration was sent may have left it made: its
      // label is given up as at any stop.
      if (error instanceof PersonalWorkerStopped) await reportStop();
      // A refused credential names where it came from and what to use instead;
      // one without the access this start needs, or a label another
      // sign-in's worker holds, says why and what to do.
      if (error instanceof PersonalResponseError && (error.status === 401 || error.status === 403 || error.code === PERSONAL_LABEL_HELD) && options.credentialSource)
        throw new ClientCredentialError(credentialRefusalMessage(error, options.credentialSource), { cause: error });
      throw error;
    }),
  );
  // Stopped while it registered: nothing is open yet, and the label is given up.
  if (halted()) {
    await reportStop();
    throw new PersonalWorkerStopped();
  }
  registeredInstallation = grant.installationId;
  // Whether this remote is restricted, as its registration answered.
  const remoteAccess = options.remote ? personalRemoteAccess(grant) : undefined;
  let ledger: Database | undefined;
  const ledgerFile = path.join(root, "relay.sqlite");
  // Whether this process already logged why compaction waits for rows to retire.
  const ledgerCompactionLog: { deferred?: boolean } = {};
  let renewStartup: ((value: unknown) => Promise<void>) | undefined;
  let startupPoll: Promise<void> | undefined;
  const startupTimer = setInterval(() => {
    if (startupPoll || !renewStartup || halted()) return;
    startupPoll = request(`${endpoint}/poll`, { instanceId: identity.instanceId, metadata: metadata() }, POLL_TIMEOUT_MS, halt.signal)
      .then(response => renewStartup?.({ ...grant, ...response }))
      .catch(error => { if (!halted()) process.stderr.write(`${WORKER_LOG} startup authority renewal: ${safeError(error)}\n`); })
      .finally(() => { startupPoll = undefined; });
  }, 5000);
  startupTimer.unref?.();
  try {
    // A Bun older than the worker's minimum fails the start here, once the
    // registration can report it: Settings and the server's refusals then
    // name the Bun and what to do (bun-version.ts).
    const unsupportedBun = bunStartupRefusal();
    if (unsupportedBun) throw unsupportedBun;
    if (options.remote) runtime = await openPersonalRemoteRuntime({
      onStartupRenew: renew => { renewStartup = renew; },
      root,
      cwd: options.cwd ?? os.homedir(),
      version,
      shell,
      searchPath,
      cliEntrypoint: cli.entrypoint,
      grant,
      log: (line) => process.stderr.write(`${WORKER_LOG} ${line}\n`),
    });
    else runtime = await openPersonalWorkerRuntime({
      onStartupRenew: renew => { renewStartup = renew; },
      root,
      version,
      shell,
      searchPath,
      cliEntrypoint: cli.entrypoint,
      grant,
      archiveWorkspaceLock: options.archiveWorkspaceLock,
      resetCheckouts: options.initialSync === "reset",
      storage: (scope) => async (storageRequest) => {
        try {
          // The workspace's snapshots belong to the account, project history
          // to the account's projects; a session scope names the
          // checkout a conversation is bound to.
          const response = await request<{ result?: unknown }>(`${endpoint}/storage`, {
            instanceId: identity.instanceId,
            request: { ...scope, envelope: { protocol: 1, installationId: grant.installationId, request: storageRequest } },
          });
          if (!response || !("result" in response)) throw new Error("Invalid scoped storage response");
          return response.result;
        } catch (error) {
          // Every relay answer is a typed workspace error under its own code, so
          // the journal names it. Only a genuine storage code may carry a
          // definite refusal: a transport failure or an untyped storage error
          // never becomes a missing repository or a safe retry (otherwise a
          // forwarded internal_error falls through as an untyped
          // `publication_failed` and no log names the cause). Storage's reason
          // and measurements travel with it.
          if (error instanceof PersonalResponseError)
            throw storageRefusal({
              code: error.code,
              message: error.detail,
              detail: error.storageDetail,
              reason: error.storageReason,
              rejectedBeforeAdmission: error.rejectedBeforeAdmission && STORAGE_REFUSAL_CODES.has(error.code),
              request: storageRequest,
            });
          throw error;
        }
      },
      // The checkout inventory. A server from before it has no such
      // route: null, and checkouts keep being installed on first use.
      inventory: async (signal) => {
        try {
          const response = await request<{ result?: unknown }>(`${endpoint}/inventory`, { instanceId: identity.instanceId, request: {} }, undefined, signal);
          if (!response || !("result" in response)) throw new Error("Invalid checkout inventory response");
          return response.result;
        } catch (error) {
          if (error instanceof PersonalResponseError && error.status === 404 && (error.code === "personal_route_not_found" || error.code === "personal_inventory_unavailable")) return null;
          if (error instanceof PersonalResponseError) throw new WorkspaceError(error.code, error.detail ?? "The server did not answer the checkout inventory");
          throw error;
        }
      },
      publicationReport: async (report) => {
        // The reply names the elected incident, which is what pauses this
        // worker's own synchronization for the remediation's duration.
        const response = await request<{ result?: { incidentId?: unknown } | null }>(`${endpoint}/publication`, { instanceId: identity.instanceId, report });
        const result = response.result;
        return result && typeof result === "object" && typeof result.incidentId === "string" ? { incidentId: result.incidentId } : undefined;
      },
    });
    // A stop while the keeper and the workspace opened: they close again below.
    checkStop();
    // The life vest resumes this keeper when a signal stops it.
    const opened = runtime;
    lifeVest?.keeper(() => opened.keeper.pid);
    if (runtime.remote === null) {
      // Once the workspace is open: a reset an interruption left unfinished
      // is finished, and with `--initial-sync reset` every initialized
      // project checkout is deleted and copied afresh from the server, its
      // local divergence and ignored files gone rather than integrated.
      // Nothing of a checkout is sent before its reset: neither the engine,
      // whose first cycle runs meanwhile, nor a history step takes it.
      // A stop ends it before the next checkout; the one in progress finishes.
      const all = options.initialSync === "reset";
      const results = await runtime.resetProjectCheckouts({ all, idPrefix: `initial-sync-${resetBatchId(identity.instanceId)}`, signal: halt.signal });
      const reset = results.filter((entry) => !entry.error && !entry.finished), finished = results.filter((entry) => !entry.error && entry.finished);
      const names = (entries: typeof results) => entries.map((entry) => entry.name).join(", ");
      if (all)
        process.stderr.write(`${WORKER_LOG} initial sync reset: ${reset.length} checkout(s) deleted and copied afresh from the server${reset.length ? ` (${names(reset)}); what the server had came back, whatever its name, and their changes not published yet and what the project's ignore rules exclude were deleted, with no copy kept` : ""}\n`);
      if (finished.length) process.stderr.write(`${WORKER_LOG} finished ${finished.length} interrupted reset(s): ${names(finished)} deleted and copied afresh from the server\n`);
      for (const entry of results.filter((entry) => entry.error)) {
        const again = "the worker tries again by itself (every few minutes, when the checkout is next used, and when it starts)";
        const then = entry.error === RESET_UNFINISHED_CODE
          ? workerNamed(`; ${again}, and \`r5dctl workspace status\` names what stopped it`)
          : entry.deferred
            ? `; ${again}, and nothing of the checkout is used or sent before`
            : all
              ? "; its changes stay, and are synchronized as after any other start"
              : "";
        process.stderr.write(`${WORKER_LOG} ${all ? "initial sync reset" : "finishing an interrupted reset"} skipped ${entry.name}: ${entry.error}${then}\n`);
      }
      checkStop();
    }
    try {
      closeSync(openSync(ledgerFile, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    ledger = new Database(ledgerFile);
    // Waits up to 5 s for a lock another process holds for a moment (someone
    // reading the ledger), as the worker's other databases do, rather than
    // failing an action with SQLITE_BUSY.
    ledger.exec(
      "PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY,hash TEXT NOT NULL,state TEXT NOT NULL,result TEXT)",
    );
    // A ledger that grew before it was last compacted, or before its rows were
    // deleted at all, shrinks before it serves an action.
    compactRelayLedger(ledger, ledgerFile, ledgerCompactionLog);
    clearInterval(startupTimer);
    await startupPoll;
    checkStop();
    startup = { state: "ready" };
    // Do not expose readiness until the workspace, keeper and relay ledger are open.
    const ready = await request(`${endpoint}/poll`, { instanceId: identity.instanceId, metadata: metadata() }, POLL_TIMEOUT_MS, halt.signal);
    await runtime.renew({ ...grant, ...ready });
    checkStop();
  } catch (error) {
    clearInterval(startupTimer);
    await startupPoll;
    if (error instanceof PersonalWorkerStopped) {
      // A stop while the worker started unwinds like a user stop: what
      // it opened closes (runs an adopted keeper carried end, as at any stop),
      // the workspace lock is released and the keeper stops. It is no failure:
      // only the stop is reported, which gives the label up.
      try {
        await runtime?.close();
      } finally {
        ledger?.close();
      }
      await reportStop();
      throw error;
    }
    startup = { state: "failed", code: safeError(error), ...startupFailureDetail(error) };
    await request(`${endpoint}/poll`, { instanceId: identity.instanceId, metadata: metadata() }, POLL_TIMEOUT_MS)
      .catch(reportError => { process.stderr.write(`${WORKER_LOG} failed to report startup failure: ${safeError(reportError)}\n`); });
    // An initialized keeper may contain adopted runs. Never kill them to clean up a failed startup.
    await runtime?.close({ handover: true }).catch(() => undefined);
    ledger?.close();
    // A credential refused while the worker started explains itself like one
    // refused at registration.
    if (error instanceof PersonalResponseError && CREDENTIAL_REFUSALS.has(error.code) && options.credentialSource)
      throw new ClientCredentialError(credentialRefusalMessage(error, options.credentialSource), { cause: error });
    throw error;
  }
  const activeRuntime = runtime, activeLedger = ledger;
  const ledgerLog = new StoreLog(activeLedger, ledgerFile, refusedByDisk("relay.sqlite", (line) => process.stderr.write(`${WORKER_LOG} ${line}\n`)));
  const telemetry = createWorkerTelemetryQueue();
  let stopped = false,
    metadataAt = -Infinity;
  let reportedStatus = "";
  // Set once this process has decided to hand over: reads and controls still
  // in flight are then left unacknowledged and pending, so the successor
  // answers them instead of this process reporting a failure it caused by leaving.
  let switching = false;
  let requestRestart!: (value: { handover: boolean }) => void;
  const updateReady = new Promise<{ handover: boolean }>(resolve => { requestRestart = resolve; });
  // Resolves once the credential this process started with was refused by two
  // polls in a row: it was revoked by `auth logout` on any r5d client
  // that shared it, or under Settings → CLI & API, and nothing here recovers
  // from that. The process then stops like a user stop, after naming the
  // sign-in, so a supervisor's next start asks for it.
  let reportCredentialRefusal!: (refusal: { status: number; code: string }) => void;
  const credentialRefused = new Promise<{ status: number; code: string }>(resolve => { reportCredentialRefusal = resolve; });
  // Resolves, with the server's reason, once another process registered as
  // this worker after this one: see `supersede`.
  let reportSuperseded!: (detail: string | undefined) => void;
  const superseded = new Promise<string | undefined>(resolve => { reportSuperseded = resolve; });
  // Set with it: a process another one replaced removes nothing, since that
  // one serves the worker now from the same data.
  let replaced = false;
  // The removal of this worker that the server acknowledged: from then on
  // the process takes no new action,
  // and its close stops it for good (`finishRemoval`). `removalReady`
  // resolves with it.
  let removing: WorkerRemoval | null = null;
  let reportRemoval!: (removal: WorkerRemoval) => void;
  const removalReady = new Promise<WorkerRemoval>(resolve => { reportRemoval = resolve; });
  const log = (line: string) => process.stderr.write(`${WORKER_LOG} ${line}\n`);
  /** Counts a refusal of the credential this process started with, by a poll
   * or a rotation's registration: it no longer signs in, or no longer
   * allows what this worker registered as. One is checked again after
   * 15 seconds; a second in a row is definite: the sign-in and why are named,
   * and the process stops (main.ts). Returns whether `error` was one; any
   * other failure starts the count again. */
  function credentialRefusal(error: unknown): boolean {
    if (!(error instanceof PersonalResponseError) || !CREDENTIAL_REFUSALS.has(error.code)) {
      credentialRefusals = 0;
      return false;
    }
    credentialRefusals += 1;
    if (credentialRefusals === 1) log(`${error.code}; checking the credential again in 15 seconds`);
    else if (credentialRefusals === 2) {
      const reason = options.credentialSource
        ? credentialRefusalMessage(error, options.credentialSource)
        : `${options.baseUrl} refused this worker's credential: ${error.status} ${error.code}.${error.detail ? `\n${error.detail}` : ""}`;
      process.stderr.write(`${WORKER_LOG} ${workerNamed(reason)}\n${WORKER_LOG} Stopping; start the worker again ${error.code === "personal_credential_scope" ? "once its sign-in allows it" : "after signing in"}.\n`);
      reportCredentialRefusal({ status: error.status, code: error.code });
    }
    return true;
  }
  const adoptsKeeper = () => !!updates && (options.targetAdoptsKeeper ?? stagedReleaseAdoptsKeeper)(updates);
  // After a drain that could not switch in time, the next one waits.
  let drainRetryAt = -Infinity;
  /** Whether a staged update may be applied now. It restarts this worker,
   * whose next start has to write (its locks, its records) and might fail on a
   * disk without room: the update waits then, which the log says once, and this
   * process goes on serving what runs. */
  let heldUpdate: string | undefined;
  const updateFits = (): boolean => {
    if (!updates?.ready) return false;
    const problem = storeProblem(root), held = lacksRoom(problem) ? updates.stagedVersion : undefined;
    if (held && held !== heldUpdate) log(`update ${held} waits for room: ${storeProblemReason(problem)}, and the worker might not start again on it`);
    heldUpdate = held;
    return !held;
  };
  // Intervals go by a clock that nobody sets: a computer whose clock was fast by hours, until somebody or its time server
  // set it right, would else wait for all of them to pass once more.
  let stateDirty = true, stateStartedAt = -Infinity, stateSequence = 0, stateSent = 0;
  let stateReport: ReturnType<typeof WorkerStateReport.parse> | undefined, stateCollection: Promise<void> | undefined;
  function collectState() {
    const now = performance.now();
    if (stateCollection || now-stateStartedAt<500 || (!stateDirty && now-stateStartedAt<WORKER_STATE_INTERVAL_MS)) return;
    stateStartedAt=now; stateDirty=false;
    const collectionBoot=bootId;
    stateCollection=activeRuntime.currentState().then(snapshot => {
      if (bootId===collectionBoot) stateReport={bootId:collectionBoot,sequence:++stateSequence,snapshot};
    }).catch(error => { log(`state synchronization deferred: ${safeError(error)}`); })
      .finally(() => { stateCollection=undefined; });
  }
  computers = new WorkerComputers({
    label: options.label,
    userId: grant.userId,
    log,
    // As if the server had sent it: the same folder, the same checks.
    async saveArtifact(sessionId, filename, bytes) {
      const transferId = `computer-${randomUUID()}`, sha256 = createHash("sha256").update(bytes).digest("hex");
      const artifact = (command: Record<string, unknown>) => activeRuntime.dispatch({ kind: "artifact", userId: grant.userId, sessionId, command });
      await artifact({ op: "begin", transferId, filename, size: bytes.length, sha256 });
      for (let offset = 0; offset < bytes.length; offset += ARTIFACT_TRANSFER_CHUNK_BYTES)
        await artifact({ op: "write", transferId, offset, base64: bytes.subarray(offset, offset + ARTIFACT_TRANSFER_CHUNK_BYTES).toString("base64") });
      await artifact({ op: "finish", transferId, sha256 });
    },
  });
  const activeComputers = computers;
  activeComputers.start();
  async function dispatch(request: unknown) {
    if ((request as { kind?: unknown } | null)?.kind === COMPUTER_REQUEST_KIND) return activeComputers.answer(request);
    for (let attempt = 0; ; attempt++) {
      try {
        try { return await activeRuntime.dispatch(request); } finally { if (personalActionClass(request)!=="read") stateDirty=true; }
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (attempt >= ROTATION_RETRY_DELAYS_MS.length || typeof code !== "string" || !ROTATION_REFUSALS.has(code) || personalActionClass(request) === "mutation") throw error;
        await Bun.sleep(ROTATION_RETRY_DELAYS_MS[attempt]!);
      }
    }
  }
  let receiptCursor = "";
  /** Records of actions the server is done with. They go with the next record,
   * or before the next look at what the ledger holds: a write of its own for
   * each would be one more for every command. A stop leaves them to the next
   * start, which asks the server about them. */
  const settledActions = new Set<string>();
  function withoutSettled(write?: () => void) {
    if (!settledActions.size) return write && ledgerLog.unwaited(write);
    const ids = [...settledActions];
    ledgerLog.unwaited(() =>
      activeLedger.transaction(() => {
        for (const id of ids) activeLedger.query("DELETE FROM actions WHERE id=?").run(id);
        write?.();
      }).immediate(),
    );
    for (const id of ids) settledActions.delete(id);
  }
  const deliveryLifetime = new PersonalActionLifecycle({
    // A stop cancels an admission in flight: what it admits is not started any
    // more, and an admission is repeatable while the action is pending.
    admit: input => request<{ execute: boolean; retired: boolean }>(`${endpoint}/admit`, { instanceId: identity.instanceId, ...input }, undefined, halt.signal),
    candidates: () => {
      // What the disk does not take now is retired again later.
      recorded(() => withoutSettled());
      const ids = (activeLedger.query("SELECT id FROM actions WHERE id > ? ORDER BY id LIMIT 256").all(receiptCursor) as { id: string }[]).map(row => row.id);
      receiptCursor = ids.at(-1) ?? "";
      return ids;
    },
    retired: async ids => (await request<{ retiredIds: string[] }>(`${endpoint}/retire`, { instanceId: identity.instanceId, ids }, undefined, halt.signal)).retiredIds,
    remove: id => { settledActions.add(id); },
  });
  let lastReceiptReconciliation = -Infinity, lastLedgerCompaction = performance.now();
  async function action(input: { id: string; requestHash: string; transient?: boolean; request: unknown }) {
    if (createHash("sha256").update(canonicalJson(input.request)).digest("hex") !== input.requestHash)
      throw new Error("Worker action digest mismatch");
    // A user stop starts nothing new. A durable action not begun yet
    // stays pending at the server, which offers it to the next start; a read
    // or control not answered yet is offered again until its caller's deadline.
    if (halted()) return;
    if (input.transient) {
      if (!isTransientPersonalAction(input.request)) throw new Error("Transient delivery requires a read or owned control");
      let state: "completed" | "rejected" | "unknown" = "completed", result: unknown;
      try { result = await dispatch(input.request); }
      catch (error) {
        const beforeAdmission=rejectedBeforeAdmission(error), storageDetail = refusalStorageDetail(error);
        state = beforeAdmission || personalActionClass(input.request)==="read" ? "rejected" : "unknown";
        if (!terminalInputAfterEnd(input.request, error))
          telemetry.emit("personal_action_failed", { ...personalActionTelemetry(input.request), actionId: input.id, actionState: state, admissionState: beforeAdmission ? "not_admitted" : "admitted", errorCode: safeError(error) });
        result = { error: safeError(error), message: refusalMessage(error), ...(beforeAdmission ? {rejectedBeforeAdmission:true} : {}), ...(storageDetail ? { storageDetail } : {}) };
      }
      if (!switching) await request(`${endpoint}/read-result`, { instanceId: identity.instanceId, id: input.id, requestHash: input.requestHash, state, result });
      return;
    }
    try {
      return await deliveryLifetime.run(input, () => durableAction(input));
    } catch (error) {
      // Its admission was cancelled by a stop: it stays pending at the server.
      if (error instanceof PersonalWorkerStopped) return;
      throw error;
    }
  }
  /** Records an action before it begins, so that it is not begun again as if
   * for the first time, unless that does no harm (`unrecordedRequest`). It
   * waits for the disk only where nothing else would tell after a power
   * failure (`onceByRecord`), beside the worker's thread. When the disk takes
   * no record, one that may be repeated goes on without (`repeatableRequest`),
   * and any other is refused with why: nothing of it began, and it does not
   * wait at the server for room. */
  async function recordAction(input: { id: string; requestHash: string; request: unknown }): Promise<WorkspaceError | null> {
    if (unrecordedRequest(input.request)) return null;
    try {
      withoutSettled(() => { activeLedger.query("INSERT INTO actions VALUES(?,?,'pending',NULL)").run(input.id, input.requestHash); });
      if (onceByRecord(input.request)) await ledgerLog.durable();
      return null;
    } catch (error) {
      const problem = unrecordedProblem(error, root);
      if (!problem) throw error;
      if (repeatableRequest(input.request)) return null;
      return isPersonalStart(input.request)
        ? new WorkspaceError("reconciliation_required", storeProblemMessage(problem, true), true)
        : new WorkspaceError(WORKER_CANNOT_SAVE_CODE, unrecordedRequestMessage(problem), true);
    }
  }
  async function durableAction(input: { id: string; requestHash: string; request: unknown }): Promise<boolean> {
    const previous = activeLedger.query("SELECT * FROM actions WHERE id=?").get(input.id) as {
      hash: string;
      state: string;
      result: string | null;
    } | null;
    if (previous && previous.hash !== input.requestHash) throw new Error("Personal action identity changed");
    // Admitted while the worker stops: left pending, for the next start
    // to run. A result this ledger already holds is still acknowledged.
    if (halted() && (!previous || previous.state === "pending")) return false;
    const kind = (input.request as { kind?: unknown } | null)?.kind;
    let state = previous?.state,
      result = previous?.result ? JSON.parse(previous.result) : undefined;
    if (!previous || state === "pending") {
      const refusal = previous ? null : await recordAction(input);
      // The stop came while it waited for its record: nothing of it began, and the next start gets it.
      if (!previous && halted()) {
        recorded(() => ledgerLog.unwaited(() => activeLedger.query("DELETE FROM actions WHERE id=?").run(input.id)));
        return false;
      }
      try {
        if (refusal) throw refusal;
        if (kind === "update-clis") {
          const update = CliUpdateRequest.safeParse(input.request);
          if (!update.success || update.data.userId !== grant.userId || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(update.data.command.version))
            throw new Error("Invalid CLI update");
          const command = update.data.command;
          // A worker a front door started gets the front doors to install
          // (`@octomerge/otti-worker` and `@octomerge/otti`): exactly these
          // two, at the version.
          const frontDoors = command.workerPackageSpec !== undefined || command.r5dctlPackageSpec !== undefined;
          if (frontDoors && (command.workerPackageSpec !== `@octomerge/otti-worker@${command.version}` || command.r5dctlPackageSpec !== `@octomerge/otti@${command.version}`))
            throw new Error("Invalid CLI update");
          if (previous) throw new Error("Inspect interrupted CLI installation before retrying");
          // npx's copy is not the global install this would update:
          // the worker moves to one by a start of the installed CLI.
          if (currentClientLaunch("r5d-worker").method === "npx")
            throw new WorkspaceError(
              "cli_update_npx",
              `This worker runs from npx's cache, so a global install would not update it: install the CLIs with the command Settings → Workers shows, then stop the worker and start the installed ${clientCommandName("r5d-worker")}`,
              true,
            );
          result = await installCliUpdate({
            workerPackageSpec: frontDoors ? `@octomerge/otti-worker@${command.version}` : `@ricsam/r5d-worker@${command.version}`,
            r5dctlPackageSpec: frontDoors ? `@octomerge/otti@${command.version}` : `@ricsam/r5dctl@${command.version}`,
            targetWorkerVersion: command.version,
            targetR5dctlVersion: command.version,
            // The registry the server names; a server before it names none.
            registry: clientPackageRegistry(command.registry) ?? undefined,
            commands: frontDoors ? FRONT_DOOR_UPDATE_COMMANDS : R5D_UPDATE_COMMANDS,
          });
        } else if (kind === "remove") result = await answerRemoval(input.request);
        // The steps for a computer's screen run once: the row keeps what ran
        // so far, and a delivery that finds it pending answers from that.
        else if (kind === COMPUTER_REQUEST_KIND)
          result = previous
            ? activeComputers.interrupted(input.request, result)
            : await activeComputers.act(input.request, receipt => { ledgerLog.unwaited(() => activeLedger.query("UPDATE actions SET result=? WHERE id=? AND state='pending'").run(canonicalJson(receipt), input.id)); });
        else result = await dispatch(input.request);
        state = "completed";
      } catch (error) {
        // The stop came before it began: like an action that arrives then, it
        // stays pending at the server, for the next start.
        if (error instanceof ExecutorError && error.code === START_LEFT_CODE) return false;
        // `unknown` is how a worker says "this may have half-happened", and the
        // server turns it into `action_unknown` for the caller. A read cannot
        // half-happen, so an inspect failure is always a definite refusal that
        // keeps its own code; so is a failed preparation.
        const beforeAdmission = rejectedBeforeAdmission(error), message = refusalMessage(error), storageDetail = refusalStorageDetail(error);
        state = beforeAdmission || readOnlyRequest(input.request) || preparationRequest(input.request) ? "rejected" : "unknown";
        telemetry.emit("personal_action_failed", { ...personalActionTelemetry(input.request), actionId: input.id, actionState: state, admissionState: beforeAdmission ? "not_admitted" : "admitted", errorCode: safeError(error) });
        result = { error: safeError(error), ...(message ? { message } : {}), ...(beforeAdmission ? { rejectedBeforeAdmission: true } : {}), ...(storageDetail ? { storageDetail } : {}) };
      }
      // A switch never begins while a mutation runs, so only reads and
      // controls can still be here. Re-running them is harmless (the keeper
      // deduplicates controls by action id), whereas a failure caused by this
      // process closing underneath them would be reported as their outcome.
      if (switching && personalActionClass(input.request) !== "mutation") return false;
      // The server gets the result all the same when the disk does not take it:
      // offered again, the action would be done a second time. It gets it at
      // once: from then on it asks for it no more.
      if (!unrecordedRequest(input.request))
        recorded(() => ledgerLog.unwaited(() => activeLedger.query("UPDATE actions SET state=?,result=? WHERE id=?").run(state!, canonicalJson(result), input.id)));
    }
    if (switching && personalActionClass(input.request) !== "mutation") return false;
    const acknowledge = () => request<{ retired?: boolean }>(`${endpoint}/ack`, { instanceId: identity.instanceId, id: input.id, requestHash: input.requestHash, state, result });
    // A removal's `stopping` answer, this process's or one its ledger kept
    // from a process that stopped before the server had it: the worker stops
    // for good once the server holds it, and only then.
    const removal = kind === "remove" && state === "completed" ? stoppingRemoval(input.request, result) : null;
    if (!removal) return (await acknowledge()).retired === true;
    const acknowledgement = await acknowledgeRemoval(acknowledge);
    await beginRemoval(removal);
    return acknowledgement.retired === true;
  }
  /** The `remove` action: the worker publishes what it can now, and answers
   * what it could not publish. A removal that deletes the files and was not
   * forced pauses there (`unpublished`): nothing else
   * happens, and the worker goes on as before. Any other answers `stopping`,
   * and the worker stops for good once the server holds that answer
   * (`beginRemoval`): a shutdown (`shutdown`) too, which deletes nothing and
   * keeps it on the account's lists. A request it can't take is refused
   * definitely. */
  async function answerRemoval(raw: unknown): Promise<WorkerRemovalResult> {
    const parsed = WorkerRemovalRequest.safeParse(raw);
    if (!parsed.success || parsed.data.userId !== grant.userId) throw new WorkspaceError("invalid_request", "Invalid worker removal", true);
    const { removalId, deleteFiles, force } = parsed.data.command;
    const what = parsed.data.command.shutdown ? "shutdown" : "removal";
    // Removals run one at a time (one lane), and none starts once one began.
    if (removing) throw new WorkspaceError("worker_removal_under_way", `This worker is being ${removing.shutdown ? "shut down" : "removed"} already (${removing.shutdown ? "shutdown" : "removal"} ${removing.removalId})`, true);
    // A remote holds no workspace: it has nothing to publish.
    if (!options.remote) log(`${what} ${removalId}: publishing what it has not published yet`);
    const problems = await activeRuntime.prepareRemoval();
    // A user stop meanwhile: the worker stops, and is not removed.
    if (halted()) throw new WorkspaceError("worker_stopping", `The worker was stopped while it prepared its ${what}, so it was not ${what === "shutdown" ? "shut down from your account" : "removed"}`, true);
    const shown = problems.slice(0, WORKER_REMOVAL_PROBLEMS_SHOWN), more = problems.length - shown.length;
    const paused = deleteFiles && !force && problems.length > 0;
    if (problems.length) {
      const listed = problems.slice(0, 5).map((problem) => `${problem.directory ?? "the workspace"} (${problem.code})`).join(", ");
      log(`${what} ${removalId}: ${problems.length === 1 ? "one thing" : `${problems.length} things`} could not be published: ${listed}${problems.length > 5 ? ", …" : ""}; ${paused ? "it pauses, and the worker goes on as before" : deleteFiles ? "it goes on all the same, as asked: they are deleted with the files" : "they stay on this machine with its files"}`);
    }
    if (paused) return { outcome: "unpublished", problems: shown, more };
    return { outcome: "stopping", deleteFiles, directory: root, problems: shown, more };
  }
  /** The removal a `remove` action's result begins: its `stopping` answer. */
  function stoppingRemoval(request: unknown, result: unknown): WorkerRemoval | null {
    const parsed = WorkerRemovalRequest.safeParse(request), answer = WorkerRemovalResult.safeParse(result);
    if (!parsed.success || !answer.success || answer.data.outcome !== "stopping") return null;
    return { removalId: parsed.data.command.removalId, deleteFiles: answer.data.deleteFiles, shutdown: parsed.data.command.shutdown === true };
  }
  /** A removal's acknowledgement, sent again while no answer comes: a server
   * that took it offers the action no more, and this process would go on
   * while the server waits for its stop. A repeated acknowledgement only
   * confirms the first. */
  async function acknowledgeRemoval<T>(acknowledge: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await acknowledge();
      } catch (error) {
        if (attempt >= REMOVAL_REQUEST_ATTEMPTS || !unanswered(error)) throw error;
        log(`removal: its acknowledgement got no answer (${safeError(error)}); sending it again`);
        await Bun.sleep(1000 * attempt);
      }
    }
  }
  /** The server holds the removal's `stopping` answer: like a user stop,
   * nothing new starts from now on, the poll in flight ends and what
   * was delivered and not begun stays pending. The marker that a removal
   * deleting the files writes lets a start finish it if this process is
   * killed before it did (`interruptedRemoval`). main.ts then closes the
   * worker (`removalReady`), which finishes the removal (`finishRemoval`). */
  async function beginRemoval(removal: WorkerRemoval) {
    // Once: a replayed answer begins nothing more, and a process another one
    // replaced leaves the worker, and its data, to that one.
    if (removing || replaced) return;
    removing = removal;
    stopped = true;
    halt.abort();
    if (removal.deleteFiles)
      await writeRemovalMarker(root, { removalId: removal.removalId, deleteFiles: true, resourceId: identity.resourceId, instanceId: identity.instanceId }).catch((error: unknown) => {
        log(`removal: ${path.join(root, REMOVAL_MARKER)} was not written (${safeError(error)}): if this process is stopped before it deleted its files, they stay`);
      });
    log(`${removal.shutdown ? "shutdown" : "removal"} ${removal.removalId}: acknowledged; it takes no new work`);
    reportRemoval(removal);
  }
  /** The end of a removal, once the worker stopped like a user stop (its
   * commands and terminals ended, its keeper stopped, its ledger closed; a
   * part that failed to close goes with it): the updater and the heartbeat
   * stop writing into the data directory, which is deleted when the removal
   * asks, and the removal's stop report says what became of it instead of
   * the plain one (`reportStop`). */
  async function finishRemoval(removal: WorkerRemoval, failure: { error: unknown } | null): Promise<WorkerRemovalReport> {
    if (failure) log(`removal: the ${options.remote ? "remote" : "worker"} did not stop cleanly (${safeError(failure.error)}); its removal goes on`);
    // The updater's releases and status are in the data directory (`cli-updates`).
    await updates?.close().catch((error: unknown) => log(`removal: the updater did not stop cleanly (${safeError(error)})`));
    await lifeVest?.close();
    let files: DataDeletion | { files: "kept"; leftover: null } = { files: "kept", leftover: null };
    if (removal.deleteFiles) {
      log(`removal: deleting its data directory ${root}`);
      files = await deleteWorkerData(root);
      log(files.files === "deleted" ? `removal: deleted its data directory ${root}` : `removal: could not delete all of its data directory: ${files.leftover} is left (${files.detail})`);
    }
    const report: WorkerRemovalReport = { removalId: removal.removalId, files: files.files, directory: root, leftover: files.leftover, ...(files.files === "partial" ? { detail: files.detail } : {}) };
    await reportRemovalStop(report, removal.shutdown);
    return report;
  }
  /** The removal's stop report: the server ends the registration's lease
   * with it, then changes its sign-in as its owner chose and, for a removal,
   * forgets it. Sent again while no
   * answer comes; without it the server goes on after a while all the same,
   * not knowing what became of the files. */
  async function reportRemovalStop(report: WorkerRemovalReport, shutdown: boolean) {
    for (let attempt = 1; ; attempt++) {
      try {
        await send(`${endpoint}/stopped`, { instanceId: identity.instanceId, bootId: registeredBootId, removal: report }, AbortSignal.timeout(STOP_REPORT_TIMEOUT_MS));
        // The server changes its sign-in as its owner chose, which this worker isn't told: it may keep it.
        log(shutdown ? "shutdown: reported to the server" : "removal: reported to the server, which takes this worker off your lists");
        return;
      } catch (error) {
        if (attempt < REMOVAL_REQUEST_ATTEMPTS && unanswered(error)) {
          await Bun.sleep(1000 * attempt);
          continue;
        }
        log(`removal: could not report it (${safeError(error)}); the server finishes the removal without the report within 20 minutes`);
        return;
      }
    }
  }
  const scheduler = new PersonalActionScheduler(action, error => {
    reportCliError(error, "worker_reconnect");
    process.stderr.write(`${WORKER_LOG} ${safeError(error)}; retaining original action for reconnect\n`);
  });
  // The live terminal channel: one socket, opened beside the relay poll loop,
  // that shells ride instead of the action ledger. Its absence (an older web
  // runtime, a proxy without upgrades) leaves shells on the durable transport.
  const streamUrl = new URL(`${endpoint}/stream`, options.baseUrl);
  streamUrl.protocol = streamUrl.protocol === "http:" ? "ws:" : "wss:";
  streamUrl.searchParams.set("instanceId", identity.instanceId);
  // Each connect names the boot id the server holds for this process, like a
  // poll: a process another one replaced is refused instead of taking
  // the channel from it, and a server before it ignores the parameter.
  const terminalStream = startTerminalStream({
    url: () => {
      streamUrl.searchParams.set("bootId", registeredBootId);
      return streamUrl.toString();
    },
    credential: options.credential,
    version,
    runtime,
  });
  // The live channel of browser port forwards (`forward-stream.ts`): its
  // socket opens once a poll answer says the server relays it (`forwardStream`).
  // A remote holds no port forwards.
  let forwardStream: ReturnType<typeof startForwardStream> | undefined;
  const startForwards = () => {
    if (forwardStream || stopped || activeRuntime.remote !== null) return;
    const forwardUrl = new URL(`${endpoint}/forward-stream`, options.baseUrl);
    forwardUrl.protocol = forwardUrl.protocol === "http:" ? "ws:" : "wss:";
    forwardUrl.searchParams.set("instanceId", identity.instanceId);
    forwardStream = startForwardStream({
      url: () => {
        forwardUrl.searchParams.set("bootId", registeredBootId);
        return forwardUrl.toString();
      },
      credential: options.credential,
      version,
      tcp: activeRuntime.tcp,
    });
  };
  // The live channel of the screens this worker reaches (`computer/screens.ts`):
  // opened once it reaches one and a poll answer says the server relays it.
  let screensOpened = false;
  const startScreens = () => {
    if (screensOpened || stopped || !activeComputers.reported().length) return;
    screensOpened = true;
    const screenUrl = new URL(`${endpoint}/screen-stream`, options.baseUrl);
    screenUrl.protocol = screenUrl.protocol === "http:" ? "ws:" : "wss:";
    screenUrl.searchParams.set("instanceId", identity.instanceId);
    activeComputers.screens.connect({
      url: () => {
        screenUrl.searchParams.set("bootId", registeredBootId);
        return screenUrl.toString();
      },
      credential: options.credential,
      version,
    });
  };
  type PollResponse = { actions?: PersonalQueuedAction[]; clientRelease?: unknown; clientCutover?: unknown; clientRegistry?: unknown; workspace?: unknown; forwardStream?: unknown; [COMPUTER_TAKEOVER_POLL_FIELD]?: unknown; [COMMAND_OUTPUT_POLL_FIELD]?: unknown; [DELETED_SESSIONS_POLL_FIELD]?: unknown };
  /** The upload of agents' command output (`command-output.ts`): started
   * once a poll answer announces that the server keeps it, and told every
   * answer's announcement, without which it uploads and deletes nothing. A
   * ledger that cannot be opened is tried again 10 minutes later; one a later
   * release wrote is left alone. */
  let commandOutput: CommandOutputUploader | null = null, commandOutputFailedAt = -Infinity;
  const observeCommandOutput = (announced: boolean) => {
    if (announced && !commandOutput && !stopped && performance.now() - commandOutputFailedAt >= 10 * 60_000) {
      try {
        commandOutput = startCommandOutputUploader({
          file: path.join(root, COMMAND_OUTPUT_LEDGER),
          source: activeRuntime.commandOutput,
          post: async (body, signal, timeoutMs) =>
            (await request<{ result?: unknown }>(`${endpoint}/output`, { instanceId: identity.instanceId, ...body }, timeoutMs, AbortSignal.any([signal, halt.signal]))).result,
          log,
        });
        if (!commandOutput) commandOutputFailedAt = Number.POSITIVE_INFINITY;
      } catch (error) {
        commandOutputFailedAt = performance.now();
        log(`uploading command output could not start (${safeError(error)}${error instanceof Error && error.message ? `: ${error.message.replace(/\s+/g, " ").slice(0, 200)}` : ""}); it is tried again in 10 minutes`);
      }
    }
    commandOutput?.observe(announced);
  };
  /** The files of deleted conversations go from this machine
   * (`deleted-sessions.ts`): it is told every poll answer's announcement. */
  const deletedSessions = startDeletedSessionsCleanup({
    folders: activeRuntime.sessionFolders,
    ask: async (body, signal, timeoutMs) =>
      (await request<{ result?: unknown }>(`${endpoint}/deleted-sessions`, { instanceId: identity.instanceId, ...body }, timeoutMs, AbortSignal.any([signal, halt.signal]))).result,
    log,
  });
  const poll = async () => {
    if (performance.now() - lastReceiptReconciliation >= 5000) {
      lastReceiptReconciliation = performance.now();
      void deliveryLifetime.reconcile().catch(error => { if (!halted()) log(`receipt retirement deferred: ${safeError(error)}`); });
    }
    // Synchronous, between the ledger's other statements, which never span an await. It waits for the disk in the thread.
    if (performance.now() - lastLedgerCompaction >= RELAY_LEDGER_COMPACTION_INTERVAL_MS && !diskIsSlow()) {
      lastLedgerCompaction = performance.now();
      compactRelayLedger(activeLedger, ledgerFile, ledgerCompactionLog);
    }
    collectState();
    const workerState = stateReport?.bootId===bootId && stateReport.sequence>stateSent ? stateReport : undefined;
    // A replaced keeper changes the identity: report it at once. So does a
    // change in what publication keeps refusing, in the command and
    // terminal slots in use, which the keeper's heartbeat refreshes,
    // in the tools a check found, in the screens it reaches, and in whether
    // this computer is kept awake; the cycle time and host load alone refresh
    // with the regular metadata, and how far the first look since the start is
    // every 10 s.
    const publication = publicationState();
    const status = JSON.stringify([updates?.status ?? null, drain, activeRuntime.keeper.identity, publication && { ...publication, checkedAt: null, ...(publication.firstLook ? { firstLook: Math.floor(Date.now() / 10_000) } : {}) }, activeRuntime.keeper.slots, tools.current() ?? null, lifeVest?.revision ?? null,
      // A change of whether it takes work is reported at once; its count of attempts goes with the next report.
      notTakingWork && { since: notTakingWork.since, reason: notTakingWork.reason }, activeComputers.reported(), keepAwake.report]);
    const sendMetadata = performance.now() - metadataAt > 60000 || status !== reportedStatus;
    // A stop cancels it: a poll delivers nothing that is lost when its
    // answer is not read, because the server offers every pending action and
    // queued read or control again on each poll until it is acknowledged,
    // answered or expires. Between full reports, the poll still names the
    // registered boot id: a report of that key alone, which the server merges
    // like any report. So its boot check fences every poll, and a
    // process another one replaced receives nothing from it.
    const body = { instanceId: identity.instanceId, telemetry: telemetry.take(), metadata: sendMetadata ? metadata() : { bootId: registeredBootId }, ...(updates?.checkRequested() ? { checkForUpdates: true } : {}) };
    const send = (report: typeof workerState) =>
      request<PollResponse>(`${endpoint}/poll`, { ...body, ...(report ? { workerState: report } : {}) }, options.pollTimeoutMs ?? POLL_TIMEOUT_MS, halt.signal);
    const response = await send(workerState).catch((error: unknown) => {
      const reduced = workerState && error instanceof PersonalResponseError && error.code === "invalid_personal_request" ? withoutNewFields(workerState) : null;
      if (!reduced) throw error;
      return send(reduced);
    });
    if (workerState) stateSent=workerState.sequence;
    if (sendMetadata) {
      if (performance.now() - metadataAt > 60_000) {
        const { samples: _, ...diagnostics } = scheduler.diagnostics();
        telemetry.emit("personal_action_scheduler", { queued: diagnostics.pending, running: diagnostics.active });
        process.stderr.write(JSON.stringify({ event: "personal_action_scheduler", ...diagnostics, workspace: activeRuntime.diagnostics() }) + "\n");
      }
      metadataAt = performance.now(); reportedStatus = status;
    }
    return response;
  };
  /** A rotation: the keeper let the executor authority lapse, so this
   * process registers again with a new boot id, which makes the web runtime
   * rotate the authority to a new epoch. Until the server has answered that
   * registration, this process sends no poll: one naming the new boot id is
   * refused while the server still holds the old one (a
   * `personal_worker_boot_replaced` loop), and the keeper takes no work under
   * the old epoch anyway. Every attempt registers the same new boot id, so a
   * retry after an answer that was lost only confirms what the server holds,
   * and names the boot id it replaces: the server refuses it once another
   * process holds the worker, which this process then never takes back. */
  let rotation: { bootId: string; replaces: string; startedAt: number; attempts: number; logged: { code: string; at: number } | null; cause: string } | null = null;
  /** `cause` says why, in the log lines of its attempts: by default the
   * keeper let the executor authority lapse. */
  function startRotation(cause = "executor authority lapsed locally") {
    bootId = randomUUID();
    // A state report belongs to its boot id.
    stateDirty = true; stateReport = undefined;
    rotation = { bootId, replaces: registeredBootId, startedAt: Date.now(), attempts: 0, logged: null, cause };
  }
  /** One attempt to register the rotation's boot id: `rotated` once the server
   * holds it, `superseded` (with the server's reason) when another process
   * holds the worker, else how long to wait before the next attempt. */
  async function rotate(): Promise<{ outcome: "rotated" } | { outcome: "superseded"; detail?: string } | { outcome: "retry"; delayMs: number }> {
    const current = rotation!;
    current.attempts += 1;
    let rotated: PersonalWorkerGrant;
    try {
      rotated = PersonalWorkerGrant.parse(
        await request("/api/personal/resources/register", { kind: "worker", ...identity, label: options.label, metadata: { ...metadata(), [WORKER_REPLACES_BOOT_METADATA_KEY]: current.replaces } }, 30000, halt.signal),
      );
    } catch (error) {
      if (halted()) return { outcome: "retry", delayMs: 0 };
      if (error instanceof PersonalResponseError && error.code === WORKER_BOOT_REPLACED_CODE) return { outcome: "superseded", detail: error.detail };
      if (credentialRefusal(error)) return { outcome: "retry", delayMs: 15_000 };
      const code = safeError(error), now = Date.now();
      const delayMs = Math.min(ROTATION_RETRY_MAX_DELAY_MS, 1000 * 2 ** Math.min(current.attempts - 1, 4));
      // The first failure, a new reason, and then every few minutes.
      if (!current.logged || current.logged.code !== code || now - current.logged.at >= ROTATION_LOG_INTERVAL_MS) {
        const reason = `${code}${error instanceof PersonalResponseError && error.detail ? ` (${error.detail})` : ""}`;
        log(current.logged
          ? `still registering a new boot id after ${current.attempts} attempts in ${duration(now - current.startedAt)}: ${reason}; retrying at least every ${duration(ROTATION_RETRY_MAX_DELAY_MS)}, and taking no work until it is registered`
          : `${current.cause}; registering a new boot id failed: ${reason}; retrying in ${duration(delayMs)}, and taking no work until it is registered`);
        current.logged = { code, at: now };
      }
      return { outcome: "retry", delayMs };
    }
    registeredBootId = current.bootId;
    rotation = null;
    credentialRefusals = 0;
    metadataAt = performance.now();
    log(`${current.cause}; re-registered with a new boot id (epoch ${rotated.workerFence.epoch})${current.attempts > 1 ? ` after ${current.attempts} attempts in ${duration(Date.now() - current.startedAt)}` : ""}`);
    tools.recheck();
    // The server holds the new boot id whatever the keeper answers now: a
    // renewal that fails here is tried again with the next poll's grant.
    await activeRuntime.renew(rotated).catch((error: unknown) => {
      if (!halted()) log(`${safeError(error)}; the next poll renews the executor authority`);
    });
    return { outcome: "rotated" };
  }
  /** Another process registered as this worker after this one: the
   * server refuses this process's polls and rotations, which name an older
   * boot id. Two processes run from the same worker state (a copy of its
   * root, or a second start of it), and registering again would take the
   * worker back from the other process, which would then do the same. So this
   * one stops serving the worker: its loop ends, and main.ts closes it and
   * waits for a stop. */
  function supersede(detail: string | undefined) {
    stopped = true;
    replaced = true;
    log(`${detail ?? `Another ${WORKER_COMMAND} process registered as this worker after this one, and serves it now.`} This process no longer serves the worker and does not take it back by itself: two processes run from the same worker state (a copy of its root, or a second start of it). Stop one of them; a worker that is started again takes the worker over.`);
    reportSuperseded(detail);
  }
  /** The update switch: the executor's processes stay with the keeper,
   * which the next worker process adopts. The final poll announces the switch,
   * which the web runtime answers with a lease long enough to carry the
   * keeper's authority across the restart; nothing it delivers is started. */
  async function switchOver() {
    stopped = true;
    drain = { ...drain!, phase: "switching" };
    telemetry.emit("personal_worker_drain", { drainPhase: "switching", targetVersion: drain.targetVersion, durationMs: performance.now() - drainingSince });
    try {
      const response = await poll();
      await activeRuntime.renew({ ...grant, ...response });
    } catch (error) {
      // The lease renewed by the previous poll still covers a prompt restart.
      if (!halted()) log(`${safeError(error)}; switching on the current lease`);
    }
    log(`switching to ${drain!.targetVersion}; running processes stay with the keeper`);
    requestRestart({ handover: true });
  }
  const loop = (async () => {
    // Set while polls fail; the first that succeeds again is a reconnect, which
    // checks the tools again, at most every few minutes.
    let reconnecting = false;
    // Polls that failed in a row: the next attempt waits longer each time,
    // from 250 ms up to RECONNECT_MAX_DELAY_MS. A lost server ends no
    // run (the keeper keeps them), so retrying several times a second gains
    // nothing.
    let failedPolls = 0;
    // Whether this process pruned its releases: once, after its first answered poll.
    let pruneStarted = false;
    const reconnectDelay = () => Math.min(RECONNECT_MAX_DELAY_MS, 250 * 2 ** Math.min(failedPolls - 1, 8));
    // Answered polls whose executor authority the keeper did not renew, in a
    // row: since when, and what the log last said. The next poll waits
    // longer each time, from 250 ms up to RENEWAL_RETRY_MAX_DELAY_MS, and the
    // log says it once, when the reason changes, and every few minutes.
    let refusedRenewals: { count: number; since: string; startedAt: number; logged: { reason: string; at: number } | null } | null = null;
    const begun = lifeVest?.phase("running");
    // As long as the heartbeat says `starting`, the life vest starts a worker that crashed with the person's own options,
    // and a reset would delete every checkout once more, with what was made in it since.
    if (options.initialSync === "reset") await begun;
    while (!stopped) {
      // Each turn counts in the life vest's heartbeat: a loop that
      // stops turning while the worker runs is a hung worker.
      lifeVest?.loop();
      // A staged update whose worker adopts the keeper drains: new mutations
      // wait for the successor, everything else is still answered here. An
      // activation that the operator approved to end this worker's shells
      // (a cutover that replaces the keeper) does not hand them over.
      const fits = updateFits();
      if (!drain && fits && updates && performance.now() >= drainRetryAt && adoptsKeeper() && !updates.activationTerminatesShells) {
        drain = { id: randomUUID(), kind: "update", targetVersion: updates.stagedVersion!, startedAt: Date.now(), phase: "draining" };
        drainingSince = performance.now();
        telemetry.emit("personal_worker_update", { targetVersion: drain.targetVersion, drainPhase: "draining" });
        log(`update ${drain.targetVersion} ready; draining: new shells and workspace operations wait for the updated worker, running processes move to it`);
      } else if (drain && !fits) {
        telemetry.emit("personal_worker_drain", { drainPhase: "cancelled", targetVersion: drain.targetVersion, durationMs: performance.now() - drainingSince });
        log(updates?.ready ? "drain cancelled" : "staged update withdrawn or stale; drain cancelled");
        drain = null;
      } else if (drain && performance.now() - drainingSince >= DRAIN_MAX_MS) {
        telemetry.emit("personal_worker_drain", { drainPhase: "expired", targetVersion: drain.targetVersion, durationMs: performance.now() - drainingSince });
        log(`could not switch to ${drain.targetVersion} within ${Math.round(DRAIN_MAX_MS / 60_000)} minutes (workspace operations still running); resuming normal work and retrying later`);
        drain = null;
        drainRetryAt = performance.now() + DRAIN_RETRY_MS;
      }
      // A rotation goes first: no poll until the server holds its boot id.
      if (rotation) {
        const attempt = await rotate();
        if (halted()) break;
        if (attempt.outcome === "superseded") {
          supersede(attempt.detail);
          break;
        }
        if (attempt.outcome === "retry") {
          await pause(attempt.delayMs);
          continue;
        }
      }
      let response: PollResponse;
      try {
        response = await poll();
        credentialRefusals = 0;
        failedPolls = 0;
        if (reconnecting) {
          reconnecting = false;
          tools.recheck();
          // Synchronizes what changed while the relay was unreachable.
          if (activeRuntime.remote === null) activeRuntime.reconnected();
        }
      } catch (error) {
        // A stop cancelled the poll in flight.
        if (stopped || halted()) break;
        // The server holds another process's boot id for this worker:
        // this process registered no other, so it was replaced.
        if (error instanceof PersonalResponseError && error.code === WORKER_BOOT_REPLACED_CODE) {
          supersede(error.detail);
          break;
        }
        if (credentialRefusal(error)) {
          await pause(15_000);
          continue;
        }
        reconnecting = true;
        failedPolls += 1;
        const delay = reconnectDelay();
        process.stderr.write(`${WORKER_LOG} ${safeError(error)}; reconnecting in ${delay < 1000 ? `${delay} ms` : `${delay / 1000} s`} without replacing the local keeper\n`);
        await pause(delay);
        continue;
      }
      // A stop while the poll was answered takes nothing it delivered: the
      // server offers it again to the next start.
      if (halted()) break;
      // Whether chats work here now, and what this computer's switch in the settings asked for.
      keepAwake.observe(response);
      try {
        await activeRuntime.renew({ ...grant, ...response });
      } catch (error) {
        if (!isStaleFence(error)) {
          // Nothing this poll delivered starts: the server offers it again.
          const now = performance.now(), isFolderGone = activeRuntime.remote === null && (await activeRuntime.isFolderGone()), reason = isFolderGone ? WORKER_FOLDER_GONE_CODE : renewalFailure(error);
          if (refusedRenewals) refusedRenewals.count += 1;
          else refusedRenewals = { count: 1, since: new Date().toISOString(), startedAt: now, logged: null };
          const refused = refusedRenewals;
          // Reported with the next poll once it has lasted a while: the server
          // holds this worker's work and says why, instead of waiting for each
          // request to time out. A shorter failure is a passing moment.
          if (now - refused.startedAt >= WORKER_NOT_TAKING_WORK_AFTER_MS)
            notTakingWork = { since: refused.since, reason, attempts: refused.count, keeperPid: activeRuntime.keeper.pid ?? null };
          const delay = Math.min(RENEWAL_RETRY_MAX_DELAY_MS, 250 * 2 ** Math.min(refused.count - 1, 6));
          if (!refused.logged || refused.logged.reason !== reason || now - refused.logged.at >= ROTATION_LOG_INTERVAL_MS) {
            log(refused.logged?.reason === reason
              ? `still not renewing the executor authority after ${refused.count} attempts in ${duration(now - refused.startedAt)}: ${reason}; polling every ${duration(delay)}, taking no work until it renews`
              : `executor authority not renewed: ${reason}; polling again in ${duration(delay)} and less often while it fails, up to ${duration(RENEWAL_RETRY_MAX_DELAY_MS)} apart, taking no work until it renews`);
            refused.logged = { reason, at: now };
          }
          await pause(delay);
          continue;
        }
        // No poll was answered within the lease: the local keeper let its
        // authority lapse (an older keeper ended what it tracked; a current
        // one keeps its runs) and now refuses the epoch it expired. The web
        // runtime's lease, renewed by every poll it handled, stays live, so it
        // would hand that same epoch back forever. A new boot id makes it
        // rotate, exactly as for a restarted keeper; the runs stay with the
        // keeper and its new authority. The next turn registers it; what this
        // poll delivered is offered again once it is registered.
        startRotation();
        continue;
      }
      if (refusedRenewals) {
        log(`renewed the executor authority after ${refusedRenewals.count} failed attempt(s) in ${duration(performance.now() - refusedRenewals.startedAt)}`);
        refusedRenewals = null;
      }
      notTakingWork = null;
      // A keeper of an earlier generation, which still runs processes, let
      // its authority lapse and refuses this epoch: a new boot id gives every
      // keeper a higher one (keeper-generations.ts). This worker's own work
      // goes on with the current keeper meanwhile.
      const epochWanted = activeRuntime.needsNewEpoch();
      if (epochWanted) {
        startRotation(epochWanted);
        continue;
      }
      // An operator-led cutover first: stage its build, and activate it
      // only when the new server generation says so. While it holds this
      // worker, ordinary target advice is ignored. Both download from the
      // registry the server names.
      if ("clientCutover" in response) updates?.observeCutover(response.clientCutover, grant.installationId, response.clientRegistry);
      if ("clientRelease" in response) updates?.observe(response.clientRelease, grant.installationId, response.clientRegistry);
      if (response.forwardStream === true) startForwards();
      if (response[COMPUTER_TAKEOVER_POLL_FIELD] === true) startScreens();
      // Agents' command output goes to the server while it says it keeps it.
      observeCommandOutput(response[COMMAND_OUTPUT_POLL_FIELD] === COMMAND_OUTPUT_PROTOCOL);
      // The files of deleted conversations go, from a server that says which those are.
      const deletions = response[DELETED_SESSIONS_POLL_FIELD];
      deletedSessions.observe(typeof deletions === "string" ? deletions : null);
      // Once the first answer named the release the environment wants (and
      // any cutover), which the updater then keeps, with the keeper settled
      // (started, adopted or replaced): the releases nothing needs any more
      // are deleted, in the background.
      if (!pruneStarted) {
        pruneStarted = true;
        void updates?.prune();
      }
      // The account's workspace snapshot (workspace sync engine): its presence
      // switches this worker to the engine; its sequence and inventory
      // revision start cycles.
      if (activeRuntime.remote === null && "workspace" in response) {
        const announced = WorkerWorkspaceAnnouncement.safeParse(response.workspace);
        if (announced.success) activeRuntime.observeWorkspace(announced.data);
      }
      const actions = response.actions ?? [];
      if (drain) {
        // Reads, run controls and forward traffic never hold a switch.
        // Mutations admitted before the web runtime saw the drain stay
        // pending for the successor; one that already runs is waited for.
        scheduler.accept(actions.filter((item) => personalActionClass(item.request) !== "mutation"));
        if (!stopped && !scheduler.running("mutation") && (await activeRuntime.prepareForHandover().catch(() => false))) {
          await switchOver();
          break;
        }
      } else if (!stopped && updates && updateFits() && (updates.activationTerminatesShells || !adoptsKeeper())) {
        // A target that cannot adopt the keeper (a rollback to a release
        // without one) is applied the old way, once no process runs. Reads
        // still never hold it. An operator-approved cutover activation that
        // ends the shells does not wait for them: the close stops the
        // keeper, and the new release starts a fresh one.
        const terminate = updates.activationTerminatesShells;
        if (!scheduler.running("mutation") && !actions.some((item) => personalActionClass(item.request) === "mutation") && (terminate || (await activeRuntime.prepareForUpdate().catch(() => false)))) {
          if (terminate) log(`activating ${updates.stagedVersion} and ending this worker's shells, as the operator approved for the cutover`);
          stopped = true;
          requestRestart({ handover: false });
          break;
        }
        scheduler.accept(actions);
      } else scheduler.accept(actions);
      await pause(250);
    }
  })();
  return {
    resourceId: identity.resourceId,
    root,
    /** For a remote: whether it receives the conversation's credentials,
     * as its sign-in allowed at startup; undefined when unknown. */
    remoteAccess,
    /** Resolves once a staged update may be applied; `handover` says whether
     * the updated worker adopts the running keeper and its processes. */
    updateReady,
    /** Resolves once the server definitely refuses this process's credential. */
    credentialRefused,
    /** Resolves, with the server's reason when it gave one, once another
     * process registered as this worker after this one: this process no
     * longer serves it, and `close({ keepRuns: true })` closes it. */
    superseded,
    /** Resolves once the server acknowledged this worker's removal: it takes
     * no new action from then on, and
     * its close (an orderly one) stops it for good, deletes its data
     * directory when asked and reports what became of it. */
    removalReady,
    /** The removal or shutdown the server acknowledged, once it did; null before. */
    acknowledgedRemoval: (): WorkerRemoval | null => removing,
    keeper: activeRuntime.keeper,
    /** `handover: true` leaves every running process with the keeper for the
     * next worker process; a plain close (a user stop) ends them. `update`
     * says that the process restarts into an update (with or without a
     * handover): this identity registers again, so it keeps the label.
     * `keepRuns` stops like a user stop, but leaves them with the keeper like
     * a handover, for the next worker process started here to adopt: the
     * close of a process another one replaced, which gives up no label,
     * since the process that replaced it holds it. Any other close that
     * finishes is an orderly stop, which gives the label up.
     * `consoleClosed` resolves when the console closes on Windows: the stop
     * is then reported by CONSOLE_CLOSE_REPORT_AFTER_MS after the close,
     * whatever still closes, before Windows ends the process. An orderly
     * close of a worker whose removal the server acknowledged
     * (`removalReady`) finishes that removal, and answers what became of its
     * data directory, as it reported it; any other close answers null. */
    async close(closeOptions: { handover?: boolean; update?: boolean; keepRuns?: boolean; consoleClosed?: Promise<number> } = {}): Promise<WorkerRemovalReport | null> {
      stopped = true;
      // The upload of command output never holds a stop: one in flight is
      // abandoned, and the next start goes on from its ledger.
      commandOutput?.close();
      // Nor does the deletion of deleted conversations' files: the next start finds what is left.
      deletedSessions.close();
      // Its poll loop ends now: the life vest stops expecting it to turn, and goes by this once the process ended.
      const told = lifeVest?.phase("stopping");
      // Steps under way on a screen stop after the current one, and are acknowledged.
      activeComputers.stop();
      // A user stop cancels the poll in flight and the loop's pauses at once,
      // and starts no action that has not begun: what remains to wait
      // for is what already runs and its acknowledgement, a publication cycle
      // in flight and the keeper's stop. An update's switch already left the loop.
      if (!closeOptions.handover) halt.abort();
      const orderly = !closeOptions.handover && !closeOptions.update && !closeOptions.keepRuns;
      // A question about nothing, so that a server that doesn't answer is found
      // out while the commands end (`serverSilent`), and not only after that:
      // together the two waits last nearly as long as what stops the worker
      // gives it.
      if (orderly) void request(`${endpoint}/retire`, { instanceId: identity.instanceId, ids: [] }).catch(() => undefined);
      let closedAt: number | null = null;
      const deadline = orderly && closeOptions.consoleClosed
        ? closeOptions.consoleClosed.then((at) => {
            closedAt = at;
            return new Promise<"deadline">((resolve) => setTimeout(() => resolve("deadline"), Math.max(0, at + CONSOLE_CLOSE_REPORT_AFTER_MS - Date.now())).unref?.());
          })
        : null;
      const closing = (async () => {
        try {
          await terminalStream.close();
          await forwardStream?.close();
          // The commands and terminals end first, whatever the stop still
          // waits for. A remote's end with its keeper, but for those that
          // haven't begun.
          if (orderly) void activeRuntime.endRuns().catch((error: unknown) => log(`stopping: ${safeError(error)}`));
          await loop;
          await stateCollection;
          // A handover never waits on a read that the successor can answer:
          // what settles in time is acknowledged here, the rest is left pending.
          if (closeOptions.handover) {
            if (!(await scheduler.settle(SWITCH_SETTLE_MS))) log("leaving unanswered reads to the updated worker process");
            switching = true;
          } else await scheduler.drain();
        } finally {
          // Whatever the relay side leaves unsettled, the keeper still ends its
          // runs and releases its lock so that the next start can take it.
          try {
            await activeComputers.close();
            await activeRuntime.close(closeOptions.handover || closeOptions.keepRuns ? { handover: true } : {});
          } finally {
            ledgerLog.close();
            activeLedger.close();
            // Nothing works here any more, or the updated worker goes on in seconds.
            keepAwake.stop({ restarting: closeOptions.update });
          }
        }
      })();
      let failure: { error: unknown } | null = null;
      try {
        if (!deadline) await closing;
        else if ((await Promise.race([closing.then(() => "closed" as const), deadline])) === "deadline") {
          // Windows ends this process soon: what still closes (the keeper's
          // stop of a command that outlives Ctrl+Break) goes on without it.
          closing.catch((error: unknown) => log(`closing after the console closed: ${safeError(error)}`));
          log("the console closed: reporting the stop now; the keeper finishes stopping what still runs by itself");
        }
      } catch (error) {
        // What went with the worker's folder can't be closed, and needn't be.
        if (activeRuntime.remote === null && (await activeRuntime.isFolderGone())) log(`stopping without the worker's folder: ${safeError(error)}`);
        else failure = { error };
      }
      // A superseded worker stays until it is stopped, and its heartbeat goes on. Any other ends now: a heartbeat on its way
      // would keep an update waiting.
      const patience = new Promise((resolve) => setTimeout(resolve, LAST_HEARTBEAT_MS).unref?.());
      await Promise.race([closeOptions.keepRuns ? told : Promise.resolve(told).then(() => lifeVest?.close()), patience, deadline ?? patience]);
      // A removal the server acknowledged, before this close or while it
      // waited for the actions under way (a user stop meanwhile changes
      // nothing then), ends this stop whatever failed to close: the server
      // waits for it.
      if (orderly && removing) return finishRemoval(removing, failure);
      if (failure) throw failure.error;
      // Last, once nothing of this process runs any more (or its console closed).
      if (orderly) await reportStop(closedAt === null ? undefined : Math.max(500, closedAt + CONSOLE_CLOSE_REPORT_BY_MS - Date.now()));
      return null;
    },
  };
}
