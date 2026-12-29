import { z } from "zod";
import { inspectPullCheckout, checkPullAncestry, integratePull } from "./pull";
import { storageCompatibilityErrors, STORAGE_GIT_PROTOCOL_CAPABILITY } from "./storage-requirements";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, OperationEnvelope, operationPayloadHash, RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { HISTORY_DIVERGED_AFTER_RESTORE_CODE, HISTORY_RESTORE_UNKNOWN_CODE, RESET_UNFINISHED_CODE, UNHELD_NAMES_CODE } from "@ricsam/r5d-api/worker-state";
import { RUN_UNREADABLE_CODE } from "@ricsam/r5d-api/worker-execution";
import { foldedPathRelation } from "@ricsam/r5d-api/branch-names";
import { STORAGE_LIMITS, GitOid, BranchName, safeTreePath, StorageId } from "./storage-wire";
import { DISCARD_UNSUPPORTED_MESSAGE, ExecutorError, isDefiniteStartRejection, NUL_INPUT_UNSUPPORTED_MESSAGE, PROCESS_STOP_GRACE_MS, recordedEnd, RELEASE_UNSUPPORTED_MESSAGE, ShellPayload, type DiscardResult, type PollResult, type ReleaseResult, type RunAnswer, type RunIdentity, type RunReceipt, type StopReason, type StreamFrame } from "../protocol";
import type { ExecutorSubscription } from "../client";
import type { SqliteCompaction, SqliteCompactionLimits } from "../sqlite-compaction";
import { recorded, refuseUnrecordedStart } from "../store-problem";
import {
  ApprovedWorkbench,
  WorkspaceConfig,
  WorkspaceError,
  linkedCheckoutConfig,
  linkedCheckoutSegments,
  type ExecutorRoute,
  type WorkspaceIdentity,
  type WorkspaceState,
  type ApprovedWorkbench as ApprovedWorkbenchInput,
} from "./contracts";
import { WorkspaceStateStore, WORKSPACE_STATE_DATABASE, type EndedRunPosition, type EndedRunRecord } from "./state-store";
import { resolveWorkbenchRecord } from "./state-conversion";
import { lockBusyMessage, workspaceLockOwner, WORKSPACE_LOCK } from "./lock";
import { SessionArtifactStore, SessionArtifactChunk, RESERVED_ARTIFACT_ENV, sessionArtifactMetrics } from "./artifacts";
import { FILE_IN_USE_CODE, fileWriteOutcome, WorkspaceFileWrite, WorkspaceFileWriteLookup, writeFileOnce } from "./file-write";
import { CheckoutGate } from "./checkout-gate";
import { readRegularRange, WorkerFileRange } from "./file-range";
import { isPortablePath, PORTABLE_ROOT, portablePath, refuseRetiredPortableRoot } from "./portable-paths";
import { GITHUB_CREDENTIAL_HELPER, migrateRepositoryNames } from "./repository-names";
import { gitProgram, worktreeName } from "./git-program";
import { directlyInside, gitBashPath, gitPath, heldByProgram, insideDirectory, removeDirectory, renameDirectory, WINDOWS } from "./host-files";
import { diskRules, unheldPath } from "./sync/disk-rules";
import { walkDirectoryTree, type WorkspaceWalk, type WorkspaceWalkResult } from "./walk";
import { searchDirectoryTree, type WorkspaceSearch, type WorkspaceSearchResult } from "./search";
import { AgentDirectoryList, AgentFileRead, agentFileError, agentTreePath, listAgentDirectory, readAgentFile } from "./agent-files";
import { WorkspaceStorageClient } from "./storage-client";
import { refusedBeforeAdmission, SHORT_PLATFORM_FAILURES, shortFailureRetryDelay } from "./storage-refusals";
import type { KeepAsideOutcome, KeptAsideTarget, ResetLosses, SyncCheckout, WorkspaceSync } from "./sync/engine";
import { isKeptAsideEntry, KEPT_AFTER_RESTORE_DIRECTORY } from "./sync/format";
import { checkoutLeaving } from "./sync/leaving";
import {
  checkoutFilesAt,
  completeTree,
  configureHistoryRemote,
  connectHistory,
  deepenToMergeBase,
  fetchBranchHead,
  fetchCommit,
  firstParentDeepening,
  gitHistorySupport,
  hasRetiredHistoryRemote,
  HISTORY_REMOTE_TAKEN_CODE,
  localCommit,
  maintainPacks,
  publicationExclusions,
  repackAfterUnbundle,
} from "./git-history";
import { GitIdentity, gitIdentityEnvironment, appendGitCoAuthor } from "./git-identity";
import { refuseGitLfsCommit } from "./git-lfs";
import { classifyPushOutcome } from "./push-outcome";
import { CHECKOUT_SSH_COMMAND, hostKeyChanged, isSshRemoteUrl, validateSshTransport, withSshTransport, type SshTransport } from "./ssh-remote";
import { httpsTransportEnvironment, tlsFailed, validateHttpsTransport, type HttpsTransport } from "./https-remote";
import {
  durableJson,
  ensureAuthorityGitRepositoryLayout,
  git,
  gitResult,
  gitTransportResult,
  inBatches,
  materializeTree,
  noSymlinkAncestors,
  PLATFORM_COMMIT_EMAILS,
  privateRoot,
  reachedPlainly,
  readHostRegular,
  readRegular,
  regularBlobId,
  removeTree,
  selectedTree,
  sha256,
  snapshotTree,
  withGitScratch,
  WORKBENCH_CONFLICT_CODES,
  WORKBENCH_OPERATION_MARKERS,
  type SnapshotOptions,
} from "./files";
import { WORKSPACE_LIMITS } from "./workspace-objects";

/** A request that needs the workspace sync engine before it is open: it
 * opens at the server's first workspace announcement (the registration or
 * a poll answer). Refused before anything changed; retried later. */
export const WORKSPACE_SYNC_STARTING_CODE = "workspace_sync_starting";
export const workspaceSyncStarting = () =>
  new WorkspaceError(WORKSPACE_SYNC_STARTING_CODE, "This worker's workspace synchronization has not started yet: it starts once the server announces the account's workspace (in the worker's registration or poll answer). Nothing was changed; retry in a moment.", true);
/** A request that needs the workspace sync engine after its opening failed:
 * a state it cannot read (damaged, another installation's, a newer
 * release's) or the step before it. The worker tries again at its polls,
 * backing off, and synchronizes nothing meanwhile; a state that cannot be
 * read is never replaced by a first copy. Refused before anything changed. */
export const WORKSPACE_SYNC_UNAVAILABLE_CODE = "workspace_sync_unavailable";
export type WorkspaceSyncFailure = { code: string; detail?: string };
/** Why the engine is not open, as the refusal and the publication state say it. */
export const workspaceSyncUnavailableReason = (failure: WorkspaceSyncFailure) =>
  `This worker's workspace synchronization could not open (${failure.code}${failure.detail ? `: ${failure.detail.slice(0, 120)}` : ""}); it synchronizes nothing until it opens, and tries again by itself, backing off up to 5 minutes.`;
export const workspaceSyncUnavailable = (failure: WorkspaceSyncFailure) =>
  new WorkspaceError(WORKSPACE_SYNC_UNAVAILABLE_CODE, `${workspaceSyncUnavailableReason(failure)} Nothing was changed.`, true);
/** A project checkout whose directory the engine has not delivered from
 * the workspace snapshot (its branch's files have not arrived on this
 * worker): it is never installed, since only a checkout the snapshot lists
 * may hold a checkout's Git data. Refused before anything changed. */
export const CHECKOUT_NOT_IN_SNAPSHOT_CODE = "checkout_not_in_snapshot";
/** The refs that keep the commits of checkouts kept for a restore of the
 * server's database and moved aside: `refs/r5d/kept/<branch>`. */
const KEPT_REFS = "refs/r5d/kept/";
/** Metadata is cached in memory (it is small and read everywhere); run
 * records are only ever read from and written to the workspace database. */
type Bench = { config: ReturnType<typeof ApprovedWorkbench.parse>; state: WorkspaceState; directory: string; repo: string };
/** How long a checkout's `.git` must have been as it is before its content counts as known (`knownGitDirectory`). */
const POINTER_SETTLED_MS = 2000;
/** How a poll, input or stop finds the checkout of its run: the one the
 * conversation's request is approved for (`workbench`), or the one whose
 * record names the run (`record`: a request for a run on a
 * conversation's previous worker names no checkout). */
export type RunLocation = "workbench" | "record";
/** A settled run as its record holds it, for the upload of command output
 * (`WorkspaceAuthority.endedRunsAfter`): its run ID (the keeper's operation
 * ID), where it stands in the order the ends of runs were recorded
 * (`recordedAt`, `seq`), its checkout and conversation, and what the lists
 * show of it. */
export type EndedRunInfo = {
  runId: string;
  seq: number;
  workbenchId: string;
  sessionId: string | null;
  argv: string[] | null;
  cwd: string | null;
  startedAt: string | null;
  recordedAt: string | null;
  completedAt: string | null;
};
/** How a checkout reaches its project's history: `storage` is the
 * history-scoped client when the server offers that scope (any workspace
 * worker, any checkout), else the conversation-scoped one; `gitProtocol`
 * says the repository is a shallow, blobless partial clone fetched over Git's
 * protocol rather than through whole-project bundles. */
type History = { storage: WorkspaceStorageClient; scoped: boolean; gitProtocol: boolean };
/** A Pull's or Push's remote and its one credential: the user's GitHub token,
 * an SSH remote's r5d key and pinned host keys, or an HTTPS remote's
 * username and access token (null: a public repository, no credential).
 * Carried only in the action, never in a receipt or fingerprint. */
type RemoteTransport = { url: string; branch: string; token?: string; ssh?: SshTransport; https?: HttpsTransport };
/** An SSH transfer ends on its own after 60 seconds without an answer (ServerAlive). */
const SSH_TRANSFER_TIMEOUT_MS = 5 * 60_000;
/** An HTTPS transfer's deadline, as an SSH transfer's. */
const HTTPS_TRANSFER_TIMEOUT_MS = 5 * 60_000;
/** Attempts at preparing a checkout while its history download keeps
 * changing (`mirror_advanced`, refused before anything changed). */
const HYDRATION_ATTEMPTS = 3;
/** A refusal of a checkout's preparation that a short failure inside the
 * platform caused, after it was tried again for up to 20 s: its
 * reason, how often and how long it was tried, and that nothing changed.
 * Keeps the code (`storage_unavailable`, `busy`, …), so the caller names it. */
export function shortFailureRefusal(error: WorkspaceError, attempts: number, elapsedMs: number): WorkspaceError {
  const reason = error.message && error.message !== error.code ? error.message.replace(/[.\s]+$/, "") : `A read this preparation needs was refused (${error.code})`;
  return new WorkspaceError(
    error.code,
    `${reason}. Workspace preparation tried ${attempts} times over ${Math.max(1, Math.round(elapsedMs / 1000))} s and changed nothing. Such a failure inside the platform is usually short: retry in a moment.`,
    true,
  );
}
/** How long a step may wait for a queue its own operation holds before
 * `serialKey` refuses it (the re-entrancy guard): a wait the holder never
 * ends would otherwise hang the queue for good. */
const QUEUE_REENTRY_MS = 20_000;
/** Polls, input and stops of runs at once, a terminal's keystrokes among them. The relay's scheduler gives them 16
 * places, and terminals bring theirs beside it. */
const ACTIONS_AT_ONCE = 64;
/** Where a worker deletes the checkouts whose branch was deleted:
 * the removal renames the directory here, out of the workspace in one step,
 * and the deletion in the background removes it. Nothing here is kept. */
const DELETING_DIRECTORY = "deleting";
/** Its entries are named by the SHA-256 of their removal's ID. */
const OPERATION_ENTRY = /^[0-9a-f]{64}$/;
/** The block an installation saves before it changes the checkout: a
 * workbench of the layout before linked checkouts moves files in
 * (`hydrateIdle`), a linked checkout's changes none of its files
 * (`hydrateLinkedIdle`), so one that stopped part way is tried again in
 * place (`installationInterrupted`). */
const HYDRATION_INCOMPLETE_CODE = "hydration_incomplete";
const INSTALLATION_INTERRUPTED_MESSAGE =
  "This checkout's installation stopped before it finished. It changes none of the checkout's files, and the worker carries it out again around them the next time the checkout is used.";
/** The block a user's reset saves before it deletes anything (see `reset`). */
const RESET_UNFINISHED_MESSAGE =
  "A reset is deleting this checkout and copying it afresh from the server, or was interrupted doing so. The worker finishes it by itself: it tries again every few minutes, when the checkout is next used, and when it starts.";
/** Refusals the authenticated executor answers for a run control (input,
 * resize, cancel) before its action journal boundary: nothing was written,
 * resized or signalled, so the control had no effect and leaves nothing to
 * reconcile. Each carries the reason its caller (an agent reads it as
 * its tool error) can act on. A failure after that boundary, or of the
 * transport, stays `action_unknown`.
 *
 * So are the refusals that come before the executor accepts the request at
 * all: `invalid_request`, which the executor answers for a request it
 * cannot parse, and the executor client's own refusals of a request it never
 * sends. Undeliverable input must not block the checkout: an older keeper
 * refused a write with NUL that way, and nothing else could clear the block.
 * (An older keeper also answered `invalid_request` when its store
 * failed to record a control's unknown outcome after the boundary; a current
 * keeper answers `unknown` then.) */
const DEFINITE_CONTROL_REFUSALS: Record<string, string> = {
  stdin_closed:
    "The process's standard input is closed: a noninteractive run's stdin is closed from its start, and EOF closes an interactive run's for good. Nothing was written and the process is unaffected. Cancel the run to stop it.",
  run_not_running: "The process is no longer running; nothing was sent to it.",
  outcome_unknown: "The worker cannot confirm what became of this process (its outcome is unknown), so nothing was sent to it. If its processes are gone, or you accept that they may keep running, otti ps release RUN_ID --confirm releases it and frees its slot.",
  not_a_pty: "The process has no terminal to resize; nothing changed.",
  action_payload_mismatch: "This action ID already belongs to a different input; nothing was sent, and the original action keeps its own outcome.",
  run_not_found: "The executor has no record of this run; nothing was sent to it.",
  executor_unavailable: "The executor is shutting down, or an earlier keeper of this worker that holds the run does not answer yet; nothing was sent to the process. Try again.",
  stale_fence: "The worker's executor authority changed before the control was accepted; nothing was sent to the process.",
  unauthenticated: "The executor refused the worker's credential before accepting the control; nothing was sent to the process.",
  wrong_principal: "The executor refused the worker's identity before accepting the control; nothing was sent to the process.",
  grant_hello_mismatch: "The executor refused the worker's registration before accepting the control; nothing was sent to the process.",
  wrong_resource: "The control named another worker's executor; nothing was sent to the process.",
  forbidden: "The executor refused this run's owner before accepting the control; nothing was sent to the process.",
  invalid_request: "The executor refused the request before accepting it: it was invalid, or the worker can't save anything now (its disk may be full). Nothing was sent to the process.",
  nul_input_unsupported: NUL_INPUT_UNSUPPORTED_MESSAGE,
  request_too_large: "The input is too large for one request to the executor; nothing was sent to the process. Send it in smaller parts.",
};
/** A run control's definite refusal (`DEFINITE_CONTROL_REFUSALS`, or one the
 * worker made itself before it sent anything) as its caller's error, with the
 * reason it can act on; null for any other failure, whose outcome is unknown.
 * A remote's controls answer the same way. */
export function definiteControlRefusal(error: unknown): WorkspaceError | null {
  if (error instanceof WorkspaceError && error.rejectedBeforeAdmission) return error;
  return error instanceof ExecutorError && Object.hasOwn(DEFINITE_CONTROL_REFUSALS, error.code)
    ? new WorkspaceError(error.code, DEFINITE_CONTROL_REFUSALS[error.code]!, true)
    : null;
}
/** Why the executor refused a release; nothing was released. */
const RELEASE_REFUSALS: Record<string, string> = {
  run_not_unresolved: "This process still runs and its worker tracks it, so it was not released; stop it with otti ps stop instead.",
  release_unsupported: RELEASE_UNSUPPORTED_MESSAGE,
  run_not_found: "The executor has no record of this run; nothing was released.",
  stale_fence: "The worker's executor authority changed before the release was accepted; nothing was released. Try again.",
  executor_unavailable: "The executor is shutting down, or an earlier keeper of this worker that holds the run does not answer yet; nothing was released. Try again.",
};
/** A release's refusal by the executor as its caller's error, with the reason it can act on: every refusal is
 * definite, since nothing was released; null for a release whose outcome is unknown. A remote's releases answer the
 * same way. */
export function definiteReleaseRefusal(error: unknown): WorkspaceError | null {
  return error instanceof ExecutorError && error.code !== "transport_outcome_unknown"
    ? new WorkspaceError(error.code, RELEASE_REFUSALS[error.code] ?? `The worker's keeper refused the release (${error.code}); nothing was released.`, true)
    : null;
}
/** What a process list says of a run whose keeper gave no receipt, so that it
 * holds back no other run's report: `unknown` when no keeper has it
 * (`run_not_found`), and when the one that ran it can't open its store
 * (`RUN_UNREADABLE_CODE`), unless its end was recorded; as it was last
 * recorded while that keeper only does not answer yet
 * (`executor_unavailable`). Null for any other failure. A remote's list says
 * the same. */
export function unansweredRun(error: unknown, run: Pick<RunReceipt, "operationId" | "userId" | "sessionId" | "payloadHash"> & { state: string }): RunReceipt | null {
  const unreadable = error instanceof WorkspaceError && error.code === RUN_UNREADABLE_CODE;
  const gone = error instanceof ExecutorError && error.code === "run_not_found";
  if (!unreadable && !gone && !(error instanceof ExecutorError && error.code === "executor_unavailable")) return null;
  const state = gone || (unreadable && !["completed", "cancelled"].includes(run.state)) ? "unknown" : (run.state as RunReceipt["state"]);
  return {
    ...run, state, pid: null, pty: !gone && run.operationId.startsWith("terminal:"), lane: "general",
    stdoutBytes: 0, stderrBytes: 0, stdinClosed: true, exitCode: null, signal: null,
    reason: gone ? "run_not_found" : unreadable && state === "unknown" ? RUN_UNREADABLE_CODE : null,
  };
}
/** `reconcileAction`'s request: the blocked control and, for a write, a
 * receipt of its run recorded before the write was issued. The run itself is
 * the request's run identity. */
export const ControlActionReconciliation = z
  .object({
    actionId: RuntimeId,
    control: z.enum(["write", "resize"]),
    before: z.object({ payloadHash: z.string().regex(/^[a-f0-9]{64}$/), stdinClosed: z.boolean(), pty: z.boolean() }).strict().optional(),
  })
  .strict();
/** Whether `next` names the checkout `previous` describes, moved from the
 * layout before slugs (projects/<namespace>/<name>/<branch>) to
 * projects/<slug>/<branch>. Everything else about the binding is equal. */
export function legacyLayoutTransition(previous: ApprovedWorkbenchInput, next: ApprovedWorkbenchInput): boolean {
  return Boolean(
    previous.namespace && previous.projectName && !previous.slug && next.slug && !next.namespace && !next.projectName &&
    previous.id === next.id && previous.userId === next.userId && previous.repositoryId === next.repositoryId && previous.branch === next.branch &&
    (previous.rootProfile ?? "project") === (next.rootProfile ?? "project") && previous.cwd !== next.cwd,
  );
}
/** Whether `next` names the same project checkout as `previous` after a project
 * rename (`projects/<old-slug>/<branch>` → `projects/<new-slug>/<branch>`).
 * Everything else about the binding is equal. */
export function slugRenameTransition(previous: ApprovedWorkbenchInput, next: ApprovedWorkbenchInput): boolean {
  return Boolean(
    previous.slug && next.slug && !previous.namespace && !previous.projectName && !next.namespace && !next.projectName &&
    previous.slug !== next.slug &&
    previous.id === next.id && previous.userId === next.userId && previous.repositoryId === next.repositoryId && previous.branch === next.branch &&
    (previous.rootProfile ?? "project") === "project" && (next.rootProfile ?? "project") === "project" && previous.cwd !== next.cwd,
  );
}
/** Whether `next` relocates the checkout `previous` describes (legacy layout
 * transition `#395` or project slug rename `!1137`). */
export function checkoutRelocation(previous: ApprovedWorkbenchInput, next: ApprovedWorkbenchInput): boolean {
  return legacyLayoutTransition(previous, next) || slugRenameTransition(previous, next);
}
/** Why the branch `workbench` names has no checkout on this worker: its disk can't hold the checkout's directory
 * (Windows, a branch `fix|x` or a project `con`). Nothing is registered or made for it, since every step for it would
 * fail there. Null for any other. */
export function unheldCheckout(workbench: Pick<ApprovedWorkbenchInput, "slug" | "namespace" | "projectName" | "branch" | "rootProfile">): WorkspaceError | null {
  const segments = workbench.rootProfile === "project" ? linkedCheckoutSegments(workbench) : null;
  if (!segments || !unheldPath(diskRules(), segments.join("/"))) return null;
  const branch = unheldPath(diskRules(), workbench.branch);
  return new WorkspaceError(
    UNHELD_NAMES_CODE,
    `Windows can't hold this ${branch ? `branch's name (${workbench.branch})` : `project's name (${workbench.slug ?? `${workbench.namespace}/${workbench.projectName}`})`} as a directory, so the branch has no checkout on this worker. Use a worker on Linux, macOS or in WSL for it.`,
    true,
  );
}
const fileExists = (file: string) => fs.lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
/** Whether a folder is there, and no link is on the way to it. */
const isPlainFolder = async (directory: string) => {
  const stat = await fs.lstat(directory).catch((error) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; });
  return !!stat?.isDirectory() && (await reachedPlainly(directory, new Map()));
};
/** The empty directory `git checkout` makes for each submodule it does not
 * initialize. A checkout installed around files already there
 * (`--no-checkout`, then `reset --mixed`) has none, and Git then counts each
 * submodule as deleted: `git status` lists it and `git add -A` drops its
 * gitlink (so the checkout's tree no longer matches the server's). Made only
 * where nothing is, through real directories. */
async function createSubmoduleDirectories(cwd: string) {
  const listing = (await git(cwd, ["ls-files", "-z", "--stage"])).toString("utf8");
  for (const record of listing.split("\0")) {
    const match = /^160000 [0-9a-f]+ \d\t(.+)$/s.exec(record);
    if (!match) continue;
    const parts = match[1]!.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) continue;
    if (unheldPath(diskRules(), match[1]!)) continue;
    let current = cwd;
    for (const part of parts) {
      current = path.join(current, part);
      const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));
      if (stat?.isDirectory()) continue;
      // A file or link in the way is left as it is.
      if (stat) break;
      await fs.mkdir(current);
    }
  }
}
/** Windows won't move or delete a directory that a process works in, or that
 * holds a file someone has open. Nothing was changed: it is tried again. */
const heldDirectory = () => new WorkspaceError("busy", "A program on this computer has the checkout's directory, or a file in it, open; it is moved or deleted once that program closes it", true);
async function renameUnlessHeld(from: string, to: string) {
  try {
    await renameDirectory(from, to);
  } catch (error) {
    throw heldByProgram(error) ? heldDirectory() : error;
  }
}
/** Whether anything but directories is left in `directory`. */
async function holdsFiles(directory: string): Promise<boolean> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (!entry.isDirectory() || (await holdsFiles(path.join(directory, entry.name)))) return true;
  return false;
}
/** Deletes `directory` and the directories in it, as long as there is nothing else: never a file. Whether it is gone. */
async function removeEmptyDirectories(directory: string): Promise<boolean> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) await removeEmptyDirectories(path.join(directory, entry.name));
  return fs.rmdir(directory).then(() => true, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
}
/** Windows: how often the empty folder of a deleted checkout that a program works in is tried again. */
const EMPTIED_RETRY_MS = 30_000;
/** Refuses, before anything is installed, a checkout of `commit` on a disk that
 * can't hold a name in it: Git refuses such an index (`core.protectNTFS`), and
 * one it took would count those files as deleted, which the next commit of
 * everything would then delete for good. */
async function refuseUnheldNames(b: Bench, commit: string) {
  const rules = diskRules();
  if (!rules.holdsName) return;
  const listing = await git(b.repo, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit], undefined, undefined, undefined, { timeoutMs: 60_000 });
  const unheld = listing.toString("utf8").split("\0").filter((file) => unheldPath(rules, file));
  if (unheld.length)
    throw new WorkspaceError(
      UNHELD_NAMES_CODE,
      `Windows can't hold ${unheld.length === 1 ? "a file name" : `${unheld.length} file names`} of this branch (${unheld.slice(0, 3).map((file) => JSON.stringify(file)).join(", ")}${unheld.length > 3 ? ", …" : ""}), so Git can't check it out on this worker. Use a worker on Linux, macOS or in WSL for it.`,
      true,
    );
}
const initialWorkspaceState = (config: { rootProfile: "account" | "project" }): WorkspaceState => ({
  initialized: config.rootProfile === "account",
  head: null,
  blocked: null,
});
/** Whether a checkout's block is its own installation, stopped part way:
 * a linked checkout is installed around the files the workspace
 * sync delivered (its worktree registered `--no-checkout`, then only its
 * index written), so its installation changes none of them and is tried
 * again in place (`hydrateLinkedIdle`). A workbench of the layout before
 * linked checkouts moves files in (`hydrateIdle`), and its block stays for
 * review. `config` is the checkout's descriptor. */
function installationInterrupted(config: unknown, state: WorkspaceState) {
  return !state.initialized && state.blocked?.code === HYDRATION_INCOMPLETE_CODE && !!config && typeof config === "object" &&
    linkedCheckoutConfig(config as { slug?: string; namespace?: string; projectName?: string });
}
/** Git on a checkout and one of its index files. */
type RunGit = (args: string[], input?: string) => Promise<Buffer>;
/** A read of the checkout's remotes as the user's own Git sees them, with
 * the user's global and system configuration (where `url.<base>.insteadOf`
 * rewrites usually live; also where `GIT_CONFIG_GLOBAL` or
 * `GIT_CONFIG_SYSTEM` moves them), which the private Git
 * never reads: `git remote` and `git remote get-url` only read
 * configuration, running no program of the repository's. Its output; null
 * when it fails (a malformed global configuration: the private Git's view
 * then). */
function userGitRead(repo: string, args: string[]): Promise<string | null> {
  const moved = Object.fromEntries(
    ["XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"].flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])),
  );
  const program = gitProgram();
  return new Promise((resolve) =>
    execFile(
      program.file,
      ["-C", repo, ...args],
      {
        windowsHide: true,
        env: {
          ...program.env,
          HOME: process.env.HOME || os.homedir(),
          ...moved,
          LANG: "C",
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
        },
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => resolve(error ? null : stdout),
    ),
  );
}
async function remoteRead(repo: string, args: string[]): Promise<string[]> {
  const output = (await userGitRead(repo, args)) ?? (await gitResult(repo, args).then(({ code, stdout }) => (code === 0 ? stdout.toString("utf8") : ""), () => ""));
  return output.split("\n").map((line) => line.trim()).filter(Boolean);
}
/** The checkout's remotes, by name. */
const remoteNames = (repo: string) => remoteRead(repo, ["remote"]);
/** Where remote `name` connects: its URLs and push URLs, rewritten as the
 * user's Git rewrites them (`insteadOf`, `pushInsteadOf`). */
async function remoteUrls(repo: string, name: string): Promise<string[]> {
  const [fetch, push] = await Promise.all([remoteRead(repo, ["remote", "get-url", "--all", name]), remoteRead(repo, ["remote", "get-url", "--push", "--all", name])]);
  return [...new Set([...fetch, ...push])];
}
/** Whether commit `ancestor` is an ancestor of `descendant` (or it) in the
 * repository at `repo`, both held there. In a shallow checkout an ancestor
 * past its boundary reads as none. */
async function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await gitResult(repo, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new WorkspaceError("mirror_ancestry_unknown", `Git could not compare commits ${ancestor.slice(0, 12)} and ${descendant.slice(0, 12)}; retry synchronization`, true);
}
/** Whether the history step `from` -> `to` (an index-only `read-tree -i -m`,
 * then the ref update) ran in the checkout at `cwd`, whose HEAD is `head`: it
 * left `from` and contains `to` (the ref update completed), or its index
 * holds `to`'s version of a path the step changes and `from`'s of none
 * (read-tree ran; a path changed since is the user's). A step that never ran
 * leaves `from`'s versions. */
async function historyStepRan(cwd: string, head: string, from: string, to: string): Promise<boolean> {
  if (head !== from && (await gitResult(cwd, ["merge-base", "--is-ancestor", to, head])).code === 0) return true;
  // `:<mode> <mode> <id> <id> <status>`, then the path, NUL-separated.
  const fields = (await git(cwd, ["diff-tree", "-r", "-z", "--no-renames", from, to], undefined, undefined, undefined, { timeoutMs: 120_000 })).toString("utf8").split("\0");
  const absent = /^0+$/;
  const changes: Array<{ path: string; before: string | null; after: string | null }> = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [A-Z]/.exec(fields[at]!.replace(/^\n+/, ""));
    if (!match) continue;
    changes.push({ path: fields[at + 1]!, before: absent.test(match[3]!) ? null : `${match[1]} ${match[3]}`, after: absent.test(match[4]!) ? null : `${match[2]} ${match[4]}` });
  }
  if (!changes.length) return false;
  const index = new Map<string, string>();
  for (let at = 0; at < changes.length; at += 100) {
    const listed = (await git(cwd, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...changes.slice(at, at + 100).map((change) => change.path)], undefined, undefined, undefined, { timeoutMs: 120_000 })).toString("utf8");
    for (const record of listed.split("\0")) {
      const match = /^([0-7]{6}) ([0-9a-f]{40,64}) [0-3]\t(.+)$/s.exec(record);
      if (match && !index.has(match[3]!)) index.set(match[3]!, `${match[1]} ${match[2]}`);
    }
  }
  const holds = (file: string, entry: string | null) => (index.get(file) ?? null) === entry;
  return changes.some((change) => holds(change.path, change.after)) && !changes.some((change) => holds(change.path, change.before));
}
export interface WorkspaceAuthorityOptions {
  config: WorkspaceConfig;
  storage: (identity: WorkspaceIdentity) => Promise<WorkspaceStorageClient>;
  // Trusted current DB worker ownership resolver; promotion does NOT replace this authority.
  executor: (identity: WorkspaceIdentity) => Promise<ExecutorRoute>;
  /** Trusted catalog authorization; never a client-supplied filesystem path. */
  resolveWorkbench?: (identity: WorkspaceIdentity) => Promise<ApprovedWorkbenchInput | null>;
  /** Trusted author and committer of a project's commits (`repositoryId`): its
   * own, else the account's. GitHub origin and synchronization identities are separate. */
  resolveGitIdentity?: (userId: string, repositoryId: string) => Promise<GitIdentity>;
  /** Optional attribution of a project's commits, applied only to an explicit new commit. */
  resolveGitCoAuthor?: (userId: string, repositoryId: string) => Promise<GitIdentity | null>;
  /** Storage for the account's project history in the `history` scope,
   * for the checkout `workbenchId` names; null while the server does
   * not offer that scope. */
  historyStorage?: (workbenchId: string) => Promise<WorkspaceStorageClient | null>;
  /** The absolute path of the worker's Git proxy (`core.gitProxy` of the
   * `otti` remote), or null while its local Git channel is not listening. */
  gitProxy?: () => string | null;
  /** What the latest checkout inventory says of a checkout: the branch it
   * was created from, for an installation a request starts. */
  checkoutHints?: (workbenchId: string) => { sourceBranch?: string | null } | undefined;
  /** The worker's log, for what background work did or could not do: the
   * deletion of the checkouts whose branch was deleted. Nothing is
   * logged without it. */
  log?: (line: string) => void;
  /** The workspace sync engine (`sync/engine.ts`): it
   * synchronizes the account workspace's files, the account root's and its
   * project checkouts', while each checkout's history is its own
   * repository's (`mirror`). Null until the server's first workspace
   * announcement opens it; what needs it before is refused
   * (`workspace_sync_starting`, or `workspace_sync_unavailable` with
   * `workspaceSyncFailure`'s reason once an opening failed). */
  workspaceSync?: () => WorkspaceSync | null;
  /** Why the engine's last opening failed, while it is not open. */
  workspaceSyncFailure?: () => WorkspaceSyncFailure | null;
}
/** Independent resource owner. Run receipts and workbench never live in replaceable adapters/gateways.
 * Private root is exclusively owned (`./lock.ts`); a crash leaves the lock and
 * the intents it recorded, and the next start takes over once the lock's
 * holder provably no longer runs.
 */
export class WorkspaceAuthority {
  readonly config: ReturnType<typeof WorkspaceConfig.parse>;
  private readonly benches = new Map<string, Bench>();
  /** Workspace metadata and run records. */
  private store!: WorkspaceStateStore;
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Who uses each checkout now, by its ID. A command's start and a file tool's write wait for nothing else (`beside`);
   * a step of the queue that changes the checkout as a whole takes it alone too (`changing`). */
  private readonly gate = new CheckoutGate(() => this.sync()?.queueDrained());
  private readonly lockId = randomUUID();
  private closing = false;
  private closed = false;
  private closeTask?: Promise<void>;
  private readonly actions = new Set<Promise<unknown>>();
  /** Starts and file writes under way, or waiting for their checkout (`beside`). */
  private readonly uses = new Set<Promise<unknown>>();
  private readonly subscriptions = new Set<ExecutorSubscription>();
  private readonly repositoryInitializations = new Map<string, Promise<string>>();
  private pending = 0;
  /** Queued or running checkout work; see `readyForHandover`. */
  private mutations = 0;
  private constructor(private readonly options: WorkspaceAuthorityOptions) {
    this.config = WorkspaceConfig.parse(options.config);
  }
  /** The workspace sync engine, once it is open. */
  private sync(): WorkspaceSync | null {
    return this.options.workspaceSync?.() ?? null;
  }
  /** The workspace sync engine for a step that needs it: refused before
   * anything changed while it is not open yet, naming why its opening
   * failed when it did. */
  private engine(): WorkspaceSync {
    const sync = this.sync();
    if (sync) return sync;
    const failure = this.options.workspaceSyncFailure?.();
    throw failure ? workspaceSyncUnavailable(failure) : workspaceSyncStarting();
  }
  /** Whether the workbench is the account workspace's: the account root, or
   * a project checkout linked beneath it (`projects/<slug>/<branch>`), whose
   * files the engine synchronizes and whose history is its own repository's.
   * Any other project workbench is one of the layout before linked
   * checkouts (`workbenches/<id>`, its own repository), which hydrates and
   * commits per project. */
  private inWorkspace(b: Bench) {
    return b.config.rootProfile === "account" || this.linkedWorkbench(b);
  }
  /** The account workspace as the engine holds it, for the account root's
   * state: copied here once its first copy is complete (never before the
   * engine opens), and blocked by the engine's stop. */
  private accountState(): Pick<WorkspaceState, "initialized" | "head" | "blocked"> {
    const sync = this.sync();
    const stop = sync?.stopped();
    return { initialized: sync?.report().hydrated ?? false, head: null, blocked: stop ? { code: stop.code, message: stop.message } : null };
  }
  /** Refuses (before anything changed) to install a project checkout whose
   * directory the engine has not delivered from the snapshot. `why` says
   * what kept its files away. */
  private assertDelivered(b: Bench, sync: WorkspaceSync, why?: string) {
    const root = this.workspaceRelative(b);
    if (root && sync.delivered(root)) return;
    const stop = sync.stopped();
    throw new WorkspaceError(
      CHECKOUT_NOT_IN_SNAPSHOT_CODE,
      why ?? (stop
        ? `This branch's files have not arrived on this worker, so its checkout is not installed here: the worker's workspace synchronization is stopped for review (${stop.code}) and delivers no files until the stop is resolved. Nothing was changed.`
        : "This branch's files have not arrived on this worker yet, so it does not install the branch's checkout: either this worker has not taken them from the workspace snapshot yet (its first copy may be in progress), or the snapshot does not list the branch's directory yet (the server writes the checkouts of an account whose branches existed before its first snapshot one branch at a time). Nothing was changed; retry in a moment."),
      true,
    );
  }
  /** Refuses to reset a project checkout whose directory the current
   * snapshot does not list. A reset writes the directory's files from that
   * snapshot itself (`restoreDirectory`), so it needs no delivery: this
   * worker may not have taken them yet (its first copy is still running,
   * after its sync state was lost) or never will while the directory stays
   * frozen by an unfinished reset. */
  private async assertListed(b: Bench, sync: WorkspaceSync) {
    const root = this.workspaceRelative(b);
    if (root && (await sync.listsCheckout(root))) return;
    throw new WorkspaceError(
      CHECKOUT_NOT_IN_SNAPSHOT_CODE,
      "This branch's directory is not in the workspace snapshot, so this worker cannot write the branch's files from it: the server has not written the branch's checkout into the snapshot yet (it writes the checkouts of an account whose branches existed before its first snapshot one branch at a time). Retry in a moment.",
      true,
    );
  }
  /** Refuses to synchronize the history of a checkout that waits to move: its
   * files aren't synchronized meanwhile, and a commit that comes or goes
   * without them reads as undone where it arrives. */
  private assertInPlace(b: Bench) {
    if (this.sync()?.waits(this.workspaceRelative(b) ?? ""))
      throw new WorkspaceError("busy", "This checkout has to move to its new directory first and is synchronized after that; the worker's log says what it waits for", true);
  }
  /** A checkout was installed since the engine last listed them. */
  private syncCheckoutsChanged = false;
  private expectedCwd(config: ReturnType<typeof ApprovedWorkbench.parse>) {
    const workspaceRoot = this.config.workspaceRoot ?? this.config.root;
    if (config.rootProfile === "account") return workspaceRoot;
    const segments = linkedCheckoutSegments(config);
    if (segments) return path.join(workspaceRoot, ...segments);
    return path.join(workspaceRoot, "workbenches", config.id);
  }
  /** What makes a workbench the same checkout. The session using it, its
   * recorded base and its remote URL (which follows a renamed repository) are not part of it. */
  private stableBinding(config: ReturnType<typeof ApprovedWorkbench.parse>) {
    const { sessionId: _sessionId, sharedSessionId: _sharedSessionId, baseCommitHash: _baseCommitHash, remoteUrl: _remoteUrl, ...binding } = config;
    return binding;
  }
  private repositoryPath(config: ReturnType<typeof ApprovedWorkbench.parse>, directory: string) {
    return linkedCheckoutConfig(config)
      ? path.join(this.config.root, "repositories", config.repositoryId)
      : path.join(directory, "repo");
  }
  private async ensureRepository(config: ReturnType<typeof ApprovedWorkbench.parse>, directory: string) {
    const repo = this.repositoryPath(config, directory);
    let task = this.repositoryInitializations.get(repo);
    if (!task) {
      task = (async () => {
        const exists = await fs.lstat(repo).then(() => true, (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
        if (!exists) {
          await fs.mkdir(repo, { recursive: true, mode: 0o700 });
          await git(repo, ["init", "--bare", "--template=", "."]);
        }
        await ensureAuthorityGitRepositoryLayout(repo);
        return repo;
      })();
      this.repositoryInitializations.set(repo, task);
      void task.finally(() => this.repositoryInitializations.delete(repo)).catch(() => {});
    }
    return task;
  }
  /** Refuses a project checkout whose path contains another's or lies inside
   * it; on a disk that ignores case (the engine probed it), also where the
   * paths only differ in case or Unicode form, which the disk would make one
   * directory. The server refuses such branch names first. */
  private assertNonOverlappingCheckout(config: ReturnType<typeof ApprovedWorkbench.parse>) {
    if (config.rootProfile !== "project") return;
    const folded = this.sync()?.ignoresCase() ?? false;
    for (const bench of this.benches.values()) {
      if (bench.config.rootProfile !== "project" || bench.config.id === config.id || bench.state.blocked?.code === "archived") continue;
      const relative = path.relative(bench.config.cwd, config.cwd), reverse = path.relative(config.cwd, bench.config.cwd);
      if ((!relative.startsWith("..") && !path.isAbsolute(relative)) || (!reverse.startsWith("..") && !path.isAbsolute(reverse))
        || (folded && foldedPathRelation(bench.config.cwd, config.cwd))) {
        // The checkout of the branch of this name a restore of the server's
        // database lost, which the engine moves aside first.
        const directory = bench.config.cwd === config.cwd ? this.workspacePath(config.cwd) : null;
        if (directory && this.sync()?.keptCheckouts().some((entry) => !entry.aside && entry.directory === directory))
          throw new WorkspaceError(
            CHECKOUT_NOT_IN_SNAPSHOT_CODE,
            `This worker still keeps, at this branch's directory, the checkout of the earlier branch of this name that a restore of the server's database lost: it moves that checkout aside to ${directory.split("/").slice(0, 2).join("/")}/${KEPT_AFTER_RESTORE_DIRECTORY}/ first, then installs this branch's checkout here (the worker's log says what the move waits for). Nothing was changed; retry in a moment.`,
            true,
          );
        throw new WorkspaceError("overlapping_branch_path", "Branch worktree paths may not contain one another");
      }
    }
  }
  private linkedWorkbench(b: Bench) {
    return linkedCheckoutConfig(b.config);
  }
  /** The checkout's `origin`: the project's identifying remote, or null
   * for a project without a remote. A manifest from before slugs names
   * the GitHub repository by owner and name. */
  private origin(b: Bench): string | null {
    if (b.config.remoteUrl) return b.config.remoteUrl;
    if (b.config.namespace && b.config.projectName) return `https://github.com/${b.config.namespace}/${b.config.projectName}.git`;
    return null;
  }
  private canonicalRef(b: Bench) {
    return `refs/r5d/canonical/${b.config.branch}`;
  }
  /** A host path as an agent's file tool names it: `$OTTI_ROOT/…`, `~/…` or
   * absolute. One starting with `$R5D_ROOT` is refused (`portable-paths.ts`). */
  private resolveHostPath(value: string) {
    refuseRetiredPortableRoot(value);
    if (isPortablePath(value)) {
      if (value.includes("\\") || /[\x00-\x1f\x7f]/.test(value) || value.split("/").includes(".."))
        throw new WorkspaceError("unsafe_path", "Invalid portable worker path");
      const root = path.resolve(this.config.workspaceRoot ?? this.config.root);
      const target = path.resolve(root, value.slice(PORTABLE_ROOT.length).replace(/^\//, ""));
      if (portablePath(root, target) === null) throw new WorkspaceError("unsafe_path", "Portable path escapes OTTI_ROOT");
      return target;
    }
    // On Windows also as Git Bash writes it: `/c/…` for `C:\…`, `/tmp/…`.
    const expanded = value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : (gitBashPath(value) ?? value);
    if (!path.isAbsolute(expanded) || expanded.includes("\0")) throw new WorkspaceError("unsafe_path", "Host path must be absolute or home-relative");
    return path.normalize(expanded);
  }
  private portableHostPath(value: string) {
    return portablePath(path.resolve(this.config.workspaceRoot ?? this.config.root), value) ?? value;
  }
  /** An authorized session's `$OTTI_ROOT/memory/<session-id>/` exists on this
   * worker before it lists, walks, searches or writes host paths, and before its
   * shells start (see SessionArtifactStore). Checkout-relative browsing and
   * single-file reads do not create it. */
  private ensureSessionMemory(identity: WorkspaceIdentity) {
    return new SessionArtifactStore(this.config.workspaceRoot ?? this.config.root).ensureMemory(identity);
  }
  static async open(options: WorkspaceAuthorityOptions) {
    const authority = new WorkspaceAuthority(options);
    const { config } = authority;
    await privateRoot(config.root, config.installationId);
    const contents = await fs.readdir(config.root);
    const binding = { installationId: config.installationId, workbenches: config.workbenches, ...(config.dynamicWorkbenches ? { dynamicWorkbenches: true } : {}) };
    if (Boolean(config.dynamicWorkbenches) !== Boolean(options.resolveWorkbench)) throw new WorkspaceError("invalid_config", "Dynamic workspace requires catalog authorization");
    if (
      new Set(config.workbenches.map((b) => b.id)).size !== config.workbenches.length ||
      new Set(config.workbenches.map((b) => `${b.userId}:${b.sessionId}`)).size !== config.workbenches.length
    )
      throw new WorkspaceError("invalid_config", "Duplicate workbench or session route");
    for (const b of config.workbenches)
      if (b.cwd !== authority.expectedCwd(b)) throw new WorkspaceError("unsafe_root", "Approved cwd does not match its managed worktree path");
    if (contents.length) {
      const existing = JSON.parse((await readRegular(path.join(config.root, "installation.json"), 128 * 1024)).toString());
      if (canonicalJson(existing) !== canonicalJson(binding))
        throw new WorkspaceError("wrong_binding", "Existing root binding cannot be changed");
    }
    // One authority per root: the exclusive create of the lock refuses a
    // second one. What a start does with a lock a crash left (`./lock.ts`)
    // is its caller's to settle before it opens anything; a lock found
    // here belongs to a start that raced this one.
    const lock = path.join(config.root, WORKSPACE_LOCK);
    await fs.mkdir(lock, { mode: 0o700 }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      throw new WorkspaceError("authority_busy", await lockBusyMessage(config.root));
    });
    try {
      await durableJson(path.join(lock, "owner.json"), workspaceLockOwner(authority.lockId));
    } catch (error) {
      // A full disk, say: a lock that names no process would keep every later
      // start waiting for a person to say that none holds it.
      await removeDirectory(lock, { force: true });
      throw error;
    }
    try {
      await authority.initialize(contents.length === 0, binding);
    } catch (error) {
      // A failed open admitted nothing, and its next open redoes whatever it
      // did (claims the database, loads and converts records, creates missing
      // repositories): it releases the lock it took, so the next start meets
      // this error again, not a lock.
      authority.store?.close();
      await authority.releaseLock().catch(() => undefined);
      throw error;
    }
    return authority;
  }
  private validateDurableWorkbench(b: ReturnType<typeof ApprovedWorkbench.parse>, id: string) {
    if (b.id !== id || b.cwd !== this.expectedCwd(b)) throw new WorkspaceError("wrong_binding", "Invalid durable dynamic workbench");
  }
  /** Registration creates a workbench's directories before it commits its
   * record. A crash in between leaves them empty but for an authority
   * repository, which a later registration adopts. Anything else without a
   * record is state this release cannot account for. */
  private async registrationRemnant(directory: string) {
    const names = await fs.readdir(directory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return names.every((name) => name === "repo");
  }
  private async initialize(fresh: boolean, binding: unknown) {
    const { config } = this;
    const stateRoot = path.join(config.root, "state");
    if (fresh) {
      await durableJson(path.join(config.root, "installation.json"), binding);
      await fs.mkdir(path.join(config.root, "workbenches"), { mode: 0o700 });
      await fs.mkdir(stateRoot, { mode: 0o700 });
      await fs.mkdir(path.join(config.root, "repositories"), { mode: 0o700 });
    }
    // The first open of a root written by an earlier release creates the
    // database and converts that root's JSON state into it (`state-conversion.ts`).
    await noSymlinkAncestors(stateRoot);
    this.store = WorkspaceStateStore.open(path.join(stateRoot, WORKSPACE_STATE_DATABASE), config.installationId);
    this.store.claim(this.lockId);
    if (fresh) {
      for (const b of config.workbenches) {
        await fs.mkdir(b.cwd, { recursive: true, mode: 0o700 });
        const directory = path.join(stateRoot, b.id);
        await fs.mkdir(directory, { mode: 0o700 });
        await this.ensureRepository(b, directory);
      }
      this.store.transaction((tx) => {
        for (const b of config.workbenches) tx.insertWorkbench(b.id, null, initialWorkspaceState(b));
      });
    }
    for (const b of config.workbenches) {
      await noSymlinkAncestors(b.cwd);
      const directory = path.join(stateRoot, b.id);
      await noSymlinkAncestors(directory);
      const record = await resolveWorkbenchRecord(this.store, config.root, b.id, { dynamic: false });
      if (!record) throw new WorkspaceError("invalid_state", "Invalid durable workspace state; maintenance required");
      const repo = await this.ensureRepository(b, directory);
      this.benches.set(b.id, { config: b, state: record.state, directory, repo });
    }
    if (config.dynamicWorkbenches) {
      const missingLegacy: string[] = [];
      // Workbench directories without a database record: a root written before
      // the database, or a registration interrupted before its record.
      for (const id of await fs.readdir(stateRoot)) {
        if (this.benches.has(id) || this.store.workbench(id)) continue;
        const directory = path.join(stateRoot, id);
        // Only workbench directories are enumerated here. The state directory
        // also holds files (the database, retained pre-database JSON, a former
        // durable write's temporary), and a restart must not mistake them for a workbench.
        if (!(await fs.lstat(directory)).isDirectory()) continue;
        await noSymlinkAncestors(directory);
        const converted = await resolveWorkbenchRecord(this.store, config.root, id, {
          dynamic: true,
          validateManifest: (b) => this.validateDurableWorkbench(b, id),
        });
        if (converted || (await this.registrationRemnant(directory))) continue;
        throw new WorkspaceError("invalid_state", "Workbench state is missing from the workspace database; preserve it for review");
      }
      for (const { id, manifest } of this.store.dynamicWorkbenches()) {
        if (this.benches.has(id)) continue;
        const directory = path.join(stateRoot, id);
        await noSymlinkAncestors(directory);
        const approved = ApprovedWorkbench.safeParse(manifest);
        if (!approved.success) throw new WorkspaceError("wrong_binding", "Invalid durable dynamic workbench");
        const b = approved.data;
        this.validateDurableWorkbench(b, id);
        const { state } = (await resolveWorkbenchRecord(this.store, config.root, id, { dynamic: true }))!;
        // Catalog inspection registers a linked checkout before hydration. A
        // removal of its branch's directory can remove that placeholder
        // without ever installing Git metadata. Loading its inert
        // registration must not prevent every other workspace from starting,
        // nor recreate the deleted directory. A copy an older release
        // retired is the same registration with its run history.
        const unusedLinkedCheckout = b.rootProfile === "project" && linkedCheckoutConfig(b)
          && !state.initialized && state.head === null && state.blocked === null
          && !state.publishedMetadata && !state.mirroredHead && !state.mirrorAdoption;
        // A workbench of the layout before linked checkouts
        // (`workbenches/<id>`): the server routes no request to that layout
        // any more and nothing on this worker uses its directory, so one
        // deleted by hand never stops a start. Its record loads
        // without it, as an archived one does, with its runs.
        const legacyLayout = b.rootProfile === "project" && !linkedCheckoutConfig(b);
        const linkedProject = b.rootProfile === "project" && linkedCheckoutConfig(b);
        await noSymlinkAncestors(b.cwd).catch((error) => {
          // A linked checkout's folder may be gone, at another place already
          // (its move was interrupted before it was recorded), or somewhere
          // else, with a link or a file that somebody left in its place. The
          // engine finds that out and says it: it is no reason not to start.
          if (linkedProject && (["ENOENT", "ENOTDIR"].includes(error.code) || error instanceof WorkspaceError)) return;
          // A reset interrupted after deleting the checkout installs it again.
          if (error.code !== "ENOENT") throw error;
          if (state.blocked?.code !== "archived" && state.blocked?.code !== RESET_UNFINISHED_CODE && !unusedLinkedCheckout && !legacyLayout) throw error;
          if (legacyLayout && state.blocked?.code !== "archived") missingLegacy.push(id);
        });
        const repo = await this.ensureRepository(b, directory);
        this.benches.set(id, { config: b, state, directory, repo });
      }
      if (missingLegacy.length)
        this.options.log?.(
          `${missingLegacy.length} workbench${missingLegacy.length === 1 ? "" : "es"} of the layout before linked checkouts ha${missingLegacy.length === 1 ? "s" : "ve"} no directory under workbenches/ (deleted by hand); nothing routes to that layout any more, and ${missingLegacy.length === 1 ? "its record stays" : "their records stay"}: ${missingLegacy.slice(0, 5).join(", ")}${missingLegacy.length > 5 ? `, … and ${missingLegacy.length - 5} more` : ""}`,
        );
    }
    // Earlier releases blocked a checkout for a file write whose outcome they didn't know, for good. A write blocks
    // nothing any more (`file-write.ts`).
    const unblocked = [...this.benches.values()].filter((b) => b.state.blocked?.code === "file_write_unknown");
    for (const b of unblocked) b.state.blocked = null;
    if (unblocked.length) {
      await this.saveAll(unblocked);
      this.options.log?.(`${unblocked.length} checkout${unblocked.length === 1 ? "" : "s"} blocked by a file write of an earlier release take${unblocked.length === 1 ? "s" : ""} commands and file changes again: ${unblocked.slice(0, 5).map((b) => b.config.cwd).join(", ")}${unblocked.length > 5 ? ", …" : ""}`);
    }
    const pushPolicies = new Set<string>();
    for (const b of this.benches.values()) {
      if (!b.state.initialized || b.state.blocked?.code === "archived") continue;
      await this.configureGitIdentity(b);
      // Once per repository, best effort: a shell's concurrent git command
      // may hold the config lock; the next start or checkout installation
      // sets it.
      if (!this.linkedWorkbench(b) || pushPolicies.has(b.repo)) continue;
      pushPolicies.add(b.repo);
      await this.configurePushPolicy(b).catch((error: unknown) =>
        this.options.log?.(`The push policy of ${b.repo} could not be set (${error instanceof Error ? error.message : String(error)}); the next start or checkout installation sets it`));
    }
  }
  private readonly registrations = new Map<string, Promise<Bench>>();
  private async bench(identity: WorkspaceIdentity,visited:ReadonlySet<string>=new Set(), readOnly = false): Promise<Bench> {
    if(visited.has(identity.sessionId)||visited.size>=16)throw new WorkspaceError("wrong_binding","Shared workspace cycle or depth exceeded");
    const fixed = this.config.workbenches.find(b => b.userId === identity.userId && (identity.workbenchId === undefined ? b.sessionId === identity.sessionId : b.id === identity.workbenchId));
    const approved = fixed ?? await this.options.resolveWorkbench?.(identity);
    if (!approved) throw new WorkspaceError("forbidden", "No approved workbench for authenticated user/session");
    const config = ApprovedWorkbench.parse(approved);
    if (config.userId !== identity.userId || config.cwd !== this.expectedCwd(config))
      throw new WorkspaceError("unsafe_root", "Catalog returned an invalid workspace identity");
    if(config.sharedSessionId){
      const parent=await this.bench({userId:identity.userId,sessionId:config.sharedSessionId},new Set([...visited,identity.sessionId]), readOnly);
      if(parent.config.userId!==config.userId||parent.config.id!==config.id||parent.config.repositoryId!==config.repositoryId||parent.config.branch!==config.branch||parent.config.cwd!==config.cwd)throw new WorkspaceError('wrong_binding','Shared workspace does not match its authorized parent');
      return parent;
    }
    const existing = this.benches.get(config.id);
    if (existing) {
      if (canonicalJson(this.stableBinding(existing.config)) !== canonicalJson(this.stableBinding(config))) {
        // A request that still names the legacy layout of a checkout this
        // authority already moved to its slug directory (the runtime's retained
        // manifest lags behind the applied move operation) reaches that checkout.
        if (legacyLayoutTransition(config, existing.config)) return existing;
        // The same checkout, now under a slug directory or renamed to a
        // new project slug.
        if (!checkoutRelocation(existing.config, config)) throw new WorkspaceError("wrong_binding", "Workbench identity is immutable");
        await this.relocateBench(existing, config);
      }
      await this.adoptRemoteUrl(existing, config.remoteUrl);
      return existing;
    }
    if (readOnly) throw new WorkspaceError("not_found", "No registered workspace receipt exists on this worker");
    // A new checkout registers once the workspace's files are here: the
    // engine's first copy. Before the engine opens, registration waits for
    // nothing; what needs the engine is refused until it is open.
    const sync = this.sync();
    if (sync && config.rootProfile === "project") await sync.whenReady();
    // Another first request may have finished registration while this one
    // waited for the first copy. Keep the same state object: hydration
    // can already be updating it even though its last saved state is uninitialized.
    const registeredWhileSynchronizing = this.benches.get(config.id);
    if (registeredWhileSynchronizing) {
      if (canonicalJson(this.stableBinding(registeredWhileSynchronizing.config)) !== canonicalJson(this.stableBinding(config))) {
        if (legacyLayoutTransition(config, registeredWhileSynchronizing.config)) return registeredWhileSynchronizing;
        if (!checkoutRelocation(registeredWhileSynchronizing.config, config)) throw new WorkspaceError("wrong_binding", "Workbench identity is immutable");
        await this.relocateBench(registeredWhileSynchronizing, config);
      }
      await this.adoptRemoteUrl(registeredWhileSynchronizing, config.remoteUrl);
      return registeredWhileSynchronizing;
    }
    const unheld = unheldCheckout(config);
    if (unheld) throw unheld;
    this.assertNonOverlappingCheckout(config);
    let task = this.registrations.get(config.id);
    if (!task) {
      task = (async () => {
        await this.owned();
        const directory = path.join(this.config.root, "state", config.id);
        const record = await resolveWorkbenchRecord(this.store, this.config.root, config.id, {
          dynamic: true,
          validateManifest: (b) => this.validateDurableWorkbench(b, config.id),
        });
        let state: WorkspaceState;
        if (record) {
          const persisted = ApprovedWorkbench.safeParse(record.manifest);
          if (!persisted.success || (canonicalJson(this.stableBinding(persisted.data)) !== canonicalJson(this.stableBinding(config))
            && !checkoutRelocation(persisted.data, config) && !legacyLayoutTransition(config, persisted.data)))
            throw new WorkspaceError("wrong_binding", "Persisted workbench identity changed");
          state = record.state;
          // A record already moved to its slug directory, requested under the
          // legacy layout it had: the record names the checkout's directory.
          if (legacyLayoutTransition(config, persisted.data)) {
            const moved = { config: persisted.data, state, directory, repo: await this.ensureRepository(persisted.data, directory) };
            this.benches.set(config.id, moved);
            return moved;
          }
          // A record of the legacy layout or prior project slug joins the
          // registry under its old binding; the relocation below moves it like a loaded one.
          if (checkoutRelocation(persisted.data, config)) {
            const prior = { config: persisted.data, state, directory, repo: await this.ensureRepository(persisted.data, directory) };
            this.benches.set(config.id, prior);
            await this.relocateBench(prior, config);
            await this.adoptRemoteUrl(prior, config.remoteUrl);
            return prior;
          }
        } else {
          if (!(await this.registrationRemnant(directory)))
            throw new WorkspaceError("invalid_state", "Workbench state is missing from the workspace database; preserve it for review");
          // Directories first, record last: see `registrationRemnant`.
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          await noSymlinkAncestors(directory);
          await fs.mkdir(config.cwd, { recursive: true, mode: 0o700 });
          await this.ensureRepository(config, directory);
          const initial = initialWorkspaceState(config);
          this.store.transaction((tx) => tx.insertWorkbench(config.id, config, initial));
          state = initial;
        }
        await noSymlinkAncestors(config.cwd);
        const repo=await this.ensureRepository(config,directory);
        const bench = { config, state, directory, repo };
        this.benches.set(config.id, bench);
        return bench;
      })();
      this.registrations.set(config.id, task);
      void task.finally(() => this.registrations.delete(config.id)).catch(() => {});
    }
    return task;
  }
  private readonly hydrations=new Map<string,Promise<void>>();
  async ensureHydrated(identity: WorkspaceIdentity): Promise<void> {
    // Retry preparation only, never the tool that follows it, and only a
    // refusal before preparation changed anything:
    // - a checkout's history download that kept changing (`mirror_advanced`)
    //   is tried again a few times;
    // - a read refused for a short failure inside the platform (storage
    //   busy, the server unable to reach storage or its database, a dropped
    //   connection: SHORT_PLATFORM_FAILURES) is tried again for up to 20 s,
    //   so such a moment does not fail the call that needs the
    //   checkout; past that its refusal says what failed and to retry.
    const started = Date.now();
    let mirrorAttempts = 0, retries = 0;
    for (;;) {
      try {
        return await this.ensureHydratedOnce(identity);
      } catch (error) {
        if (!(error instanceof WorkspaceError) || !error.rejectedBeforeAdmission) throw error;
        if (error.code === "mirror_advanced") {
          if (++mirrorAttempts >= HYDRATION_ATTEMPTS)
            throw new WorkspaceError(
              "mirror_advanced",
              `Workspace preparation stopped after ${HYDRATION_ATTEMPTS} attempts because the checkout's history download kept changing. No requested tool was dispatched; local state is retained. Retry in a moment.`,
              true,
            );
          continue;
        }
        if (!SHORT_PLATFORM_FAILURES.has(error.code)) throw error;
        const delay = shortFailureRetryDelay(retries, Date.now() - started);
        if (delay === null) throw shortFailureRefusal(error, retries + 1, Date.now() - started);
        // A worker that is closing starts nothing more: the refusal stands.
        if (this.closing) throw error;
        // The code only: a reason may name a request id, never content.
        if (!retries) this.options.log?.(`checkout preparation refused for a short failure inside the platform (${error.code}); trying again for up to 20 s`);
        retries++;
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (this.closing) throw error;
      }
    }
  }
  private async ensureHydratedOnce(identity:WorkspaceIdentity):Promise<void> {
    const b=await this.bench(identity);
    // The account workspace is ready once the engine's first copy is here.
    if (b.config.rootProfile === "account") return this.engine().whenReady();
    // An unfinished reset is finished by `hydrate`.
    if(b.state.initialized && b.state.blocked?.code !== RESET_UNFINISHED_CODE)return;
    let task=this.hydrations.get(b.config.id);
    if(!task){task=this.hydrate(b, identity);this.hydrations.set(b.config.id,task);void task.finally(()=>this.hydrations.delete(b.config.id)).catch(()=>{});}
    await task;
  }
  async readFile(identity: WorkspaceIdentity, file: string) {
    const b = await this.bench(identity);
    if (!file || file.length > 4096 || file.includes("\\") || file.split("/").some(part => !part || part === "." || part === ".." || part === ".git"))
      throw new WorkspaceError("unsafe_path", "Invalid file path");
    const target = path.join(b.config.cwd, file);
    await noSymlinkAncestors(target);
    const bytes = await readRegular(target, 1024 * 1024);
    return { path: file, content: bytes.toString("utf8"), bytes: bytes.length };
  }
  /** Path preparation never inventories files, refreshes processes or joins the mutation queue. */
  async metadata(identity: WorkspaceIdentity) {
    const b = await this.bench(identity);
    return { workbench: { ...b.config, sessionId: identity.sessionId }, r5dRoot: path.resolve(this.config.workspaceRoot ?? this.config.root), ...structuredClone(b.state) };
  }
  async currentWorkbench(identity: WorkspaceIdentity) {
    const metadata=await this.metadata(identity);
    // The account workspace is the engine's copy.
    return metadata.workbench.rootProfile === "account" ? { ...metadata, ...this.accountState() } : metadata;
  }
  /** A registered checkout as its record has it, wherever it lies: nothing is
   * registered or moved for it, and nothing waited for. */
  recordedWorkbench(workbenchId: string) {
    const b = this.benches.get(workbenchId);
    if (!b) return null;
    const { initialized, head, blocked } = b.config.rootProfile === "account" ? this.accountState() : b.state;
    return { workbench: b.config, initialized, head, blocked };
  }
  /** What a call needs to know of its checkout before it starts a command
   * there: where it is, and what blocks it. Answered as it is now. The start
   * itself waits while a step changes the checkout (`changing`), and is
   * refused then if it has to be. */
  async commandCheckout(identity: WorkspaceIdentity) {
    const b = await this.bench(identity), workbench = await this.currentWorkbench(identity);
    return { ...workbench, ...(b.config.rootProfile === "account" && b.state.blocked ? { workbenchBlocked: structuredClone(b.state.blocked) } : {}) };
  }
  diagnostics() {
    return {
      state: this.store.diagnostics(), inspections: { ...this.inspectionCounts }, artifacts: sessionArtifactMetrics(),
      deletions: { running: this.deletion !== null, deleted: this.deletedCount, failure: this.deletionFailure },
    };
  }
  private readonly inspectionCounts = { requests: 0, coalesced: 0, executorPolls: 0, retainedReceipts: 0 };
  private readonly processInspections = new Map<string, ReturnType<WorkspaceAuthority["inspectProcesses"]>>();
  async processes(identity: WorkspaceIdentity, input: { historyLimit?: number; before?: string; operationId?: string } = {}) {
    const options = z.object({ historyLimit: z.number().int().min(0).max(200).default(100), before: RuntimeId.optional(), operationId: RuntimeId.optional() }).strict().parse(input);
    const key = JSON.stringify([identity.userId, identity.sessionId, options]);
    this.inspectionCounts.requests++;
    const pending = this.processInspections.get(key);
    if (pending) { this.inspectionCounts.coalesced++; return structuredClone(await pending); }
    const task = this.inspectProcesses(identity, options);
    this.processInspections.set(key, task);
    try { return structuredClone(await task); }
    finally { this.processInspections.delete(key); }
  }
  private async inspectProcesses(identity: WorkspaceIdentity, options: { historyLimit: number; before?: string; operationId?: string }) {
    const b = await this.bench(identity), route = await this.route(b, identity);
    const result = [];
    for (const [operationId, metadata] of this.store.processRuns(b.config.id, identity.sessionId, identity.sessionId === b.config.sessionId, options)) {
      const retained = this.store.retainedReceipt(b.config.id, operationId);
      if (retained) {
        this.inspectionCounts.retainedReceipts++;
        result.push({ ...metadata, ...retained, workerLabel: route.workerFence.resourceId });
        continue;
      }
      // Legacy terminal records acquire their original final receipt once; no
      // output is cached, and output reads still go to the executor.
      try {
        this.inspectionCounts.executorPolls++;
        const poll = await this.poll(identity, { userId: identity.userId, sessionId: identity.sessionId, operationId, fence: route.workerFence }, 0, 0, 1);
        result.push({ ...metadata, ...poll.receipt, ...(poll.endedAt ? { completedAt: poll.endedAt } : {}), workerLabel: route.workerFence.resourceId });
      } catch (error) {
        const receipt = unansweredRun(error, { operationId, userId: identity.userId, sessionId: identity.sessionId, payloadHash: metadata.payloadHash, state: metadata.state });
        if (!receipt) throw error;
        result.push({ ...metadata, ...receipt, workerLabel: route.workerFence.resourceId });
      }
    }
    return result;
  }

  /** The worker publishes this compact inventory on its own cadence. Native
   * receipts remain authoritative; historical bodies and file lists are absent.
   * Every run belongs to a registered workbench, including one the runtime no
   * longer keeps a manifest row for (its branch was deleted): its own
   * registration names it. */
  async currentProcesses() {
    this.settleRefusedStarts();
    const boundedText = (value: string | null, max: number) => (typeof value === "string" ? value.slice(0, max) : null);
    const result = [];
    for (const entry of this.store.currentProcessRuns()) {
      const b = this.benches.get(entry.workbenchId);
      if (!b) throw new WorkspaceError("invalid_state", "Process has no retained workbench identity");
      const manifest = b.config;
      // A retained workbench may have been used by many conversations. Restore
      // each process's original route instead of attributing it to the last chat.
      const sessionId = entry.run.sessionId ?? manifest.sessionId;
      const identity = {userId:manifest.userId,sessionId};
      let receipt = this.store.retainedReceipt(entry.workbenchId,entry.operationId), endedAt: string | undefined;
      if (!receipt) {
        const route = await this.route(b,identity);
        try {
          const polled = await route.client.poll({operationId:entry.operationId,userId:manifest.userId,sessionId,fence:route.workerFence},0,0,1);
          receipt = polled.receipt;
          endedAt = await this.recordRunState(b,entry.operationId,polled);
        } catch (error) {
          receipt = unansweredRun(error, { operationId: entry.operationId, userId: manifest.userId, sessionId, payloadHash: entry.run.payloadHash, state: entry.run.state });
          if (!receipt) throw error;
        }
      }
      const metadata = this.store.run(entry.workbenchId,entry.operationId);
      // Deleted while this report was read (its output is with the server,
      // personal/command-output.ts): it is simply no longer reported.
      if (!metadata) continue;
      const completedAt = metadata.completedAt ?? endedAt;
      const argv = (metadata.argv ?? ["[command metadata unavailable]"]).slice(0,128).map(value => value.slice(0,4096));
      result.push({operationId:entry.operationId,sessionId,workbenchId:entry.workbenchId,state:receipt.state,argv,
        commandTruncated:!!metadata.argv && (metadata.argv.length>128 || metadata.argv.some(value => value.length>4096)),
        cwd:metadata.cwd??manifest.cwd,startedAt:metadata.startedAt??"1970-01-01T00:00:00.000Z",updatedAt:metadata.updatedAt??metadata.startedAt??"1970-01-01T00:00:00.000Z",
        ...(completedAt ? {completedAt} : {}),pid:receipt.pid,pty:receipt.pty,exitCode:receipt.exitCode,signal:boundedText(receipt.signal,32),reason:boundedText(receipt.reason,100),
        stdoutBytes:receipt.stdoutBytes,stderrBytes:receipt.stderrBytes});
    }
    return result;
  }

  /**
   * Settled runs of every checkout in the order their ends were recorded,
   * after `after` (up to `through` when it is given) or, with
   * `endedRunsBefore`, before a position, the latest first: what the upload of
   * command output takes on
   * (`personal/command-output.ts`). Each names its conversation (a record from
   * before runs carried their session belongs to its workbench's; null when
   * neither is known), command line, directory and times.
   */
  endedRunsAfter(after: { at: string; seq: number }, limit: number, through?: { at: string; seq: number }): EndedRunInfo[] {
    return this.store.endedRunsAfter(after, limit, through).map((record) => this.endedRunInfo(record));
  }
  endedRunsBefore(before: EndedRunPosition, limit: number): EndedRunInfo[] {
    return this.store.endedRunsBefore(before, limit).map((record) => this.endedRunInfo(record));
  }
  /** One run's record, as `endedRunsAfter` gives it; null when it has none. */
  endedRun(workbenchId: string, operationId: string): EndedRunInfo | null {
    const record = this.store.endedRun(workbenchId, operationId);
    return record ? this.endedRunInfo(record) : null;
  }
  private endedRunInfo({ seq, workbenchId, operationId, run }: EndedRunRecord): EndedRunInfo {
    const manifest = this.benches.get(workbenchId)?.config;
    return {
      runId: operationId, seq, workbenchId, sessionId: run.sessionId ?? manifest?.sessionId ?? null, argv: run.argv ?? null, cwd: run.cwd ?? manifest?.cwd ?? null,
      startedAt: run.startedAt ?? null, recordedAt: run.updatedAt ?? null, completedAt: run.completedAt ?? null,
    };
  }
  /** Reads a run's output by its own record, for the upload of command
   * output: a `poll` with the route's fence, from its checkout's record
   * whichever conversation it belongs to. It never attaches a terminal and
   * records nothing of the run. */
  async readRun(workbenchId: string, operationId: string, stdoutOffset: number, stderrOffset: number, maxBytes: number, options: { ordered?: boolean } = {}): Promise<PollResult> {
    return this.action(async () => {
      const b = this.benches.get(workbenchId), record = b ? this.store.run(workbenchId, operationId) : null;
      if (!b || !record) throw new WorkspaceError("run_not_found", "No run with this operation id was admitted on this worker", true);
      const identity = { userId: b.config.userId, sessionId: record.sessionId ?? b.config.sessionId };
      await this.owned();
      const route = await this.route(b, identity);
      return route.client.poll({ operationId, ...identity, fence: route.workerFence }, stdoutOffset, stderrOffset, maxBytes, { ordered: options.ordered });
    });
  }
  /** Deletes settled runs' output in the keeper, and with `forget` their
   * receipts (`HostExecutorClient.discard`), with the route's fence: their
   * output is with the server. Every keeper generation is asked
   * (`RoutedExecutorClient.discard`). */
  async discardRuns(runs: Array<{ operationId: string; userId: string; sessionId: string }>, forget: boolean): Promise<DiscardResult> {
    return this.action(async () => {
      if (!runs.length) return { discarded: [], missing: [], refused: [] };
      await this.owned();
      const route = await this.options.executor({ userId: runs[0]!.userId, sessionId: runs[0]!.sessionId });
      if (route.workerFence.installationId !== this.config.installationId)
        throw new WorkspaceError("wrong_installation", "Executor route is for another installation");
      if (!route.client.discard) throw new WorkspaceError("discard_unsupported", DISCARD_UNSUPPORTED_MESSAGE, true);
      return route.client.discard(runs.map((run) => ({ ...run, fence: route.workerFence })), forget);
    });
  }
  /** Deletes settled runs' records and the receipts retained with them, once
   * the keeper forgot them: each workbench's in one transaction, on its runs'
   * queue. A live or unresolved record stays. */
  async forgetRuns(runs: Array<{ workbenchId: string; operationId: string }>): Promise<void> {
    const byWorkbench = new Map<string, string[]>();
    for (const run of runs) byWorkbench.set(run.workbenchId, [...(byWorkbench.get(run.workbenchId) ?? []), run.operationId]);
    for (const [workbenchId, operationIds] of byWorkbench)
      await this.serialKey(`runs:${workbenchId}`, async () => {
        this.store.transaction((tx) => {
          for (const operationId of operationIds) tx.forgetRun(workbenchId, operationId);
        });
      }, false, false);
  }
  /** Returns the state database's free pages to the file system once enough
   * of it is free, after deleted run records: null while the authority
   * closes. Synchronous, so between its transactions. */
  compactRunRecords(limits: SqliteCompactionLimits): SqliteCompaction | null {
    if (this.closing || this.closed) return null;
    return this.store.compact(limits);
  }

  async fileHistoryDates(identity: WorkspaceIdentity, file: string) {
    safeTreePath(file);
    const b = await this.bench(identity);
    return this.serialKey(`inspect:${b.config.id}`, async () => {
      if (!b.state.initialized || !b.state.head) throw new WorkspaceError("not_initialized", "Initialize workspace first");
      const target = path.join(b.config.cwd, file);
      await noSymlinkAncestors(target);
      const stat = await fs.stat(target);
      if (!stat.isFile() || stat.nlink !== 1) throw new WorkspaceError("unsafe_file", "Expected a single-link regular file");
      const dates = (await git(b.repo, ["log", "--max-count=10000", "--format=%cI", b.state.head, "--", file])).toString().trim().split("\n").filter(Boolean);
      if (dates.length >= 10000) throw new WorkspaceError("too_large", "File history exceeds date inspection budget");
      if (dates.some(value => !Number.isFinite(Date.parse(value)))) throw new WorkspaceError("invalid_state", "Invalid file history timestamp");
      if (dates.length) return { createdAt: new Date(dates.at(-1)!).toISOString(), updatedAt: new Date(dates[0]!).toISOString() };
      return { createdAt: stat.birthtimeMs > 0 ? stat.birthtime.toISOString() : null, updatedAt: stat.mtime.toISOString() };
    }, false, false);
  }
  /** Bounded file browsing through the same catalog-authorized workbench as tools.
   * A `raw` read that names `offset` and `length` reads that slice of a file of
   * any size (`./file-range`); without them, the whole file of at most 8 MiB. */
  async inspectFiles(identity: WorkspaceIdentity, command: { method: "directory" | "raw"; path: string; hostPath?: boolean; offset?: unknown; length?: unknown; version?: unknown }) {
    refuseRetiredPortableRoot(command.path, !command.hostPath);
    const b = await this.bench(identity);
    if (command.hostPath && command.method === "directory") await this.ensureSessionMemory(identity);
    const relative = command.hostPath ? "" : command.path.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!command.hostPath && relative) safeTreePath(relative);
    if (!command.hostPath && !relative && command.method === "raw") throw new WorkspaceError("unsafe_path", "A file path is required");
    const target = command.hostPath ? this.resolveHostPath(command.path) : path.join(b.config.cwd, relative);
    const display = command.hostPath ? this.portableHostPath(target) : `/${relative}`;
    const inspect = command.hostPath ? fs.lstat(target).then(stat => {
      if (stat.isSymbolicLink()) throw new WorkspaceError("unsafe_path", "Final symlink paths are not inspected");
    }) : noSymlinkAncestors(target);
    await inspect.catch(error => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new WorkspaceError("not_found", "File or directory not found");
      throw error;
    });
    const stat = await fs.stat(target);
    if (command.method === "raw" && command.offset !== undefined) {
      const range = WorkerFileRange.safeParse({ offset: command.offset, length: command.length, ...(command.version !== undefined ? { version: command.version } : {}) });
      if (!range.success) throw new WorkspaceError("invalid_range", "A ranged read names an offset, a length of at most 8 MiB and optionally a version", true);
      if (!command.hostPath) await noSymlinkAncestors(target);
      return { path: display, ...(await readRegularRange(target, range.data)) };
    }
    if (command.method === "raw") {
      const bytes = await (command.hostPath ? readHostRegular : readRegular)(target, 8 * 1024 * 1024);
      return { path: display, base64: bytes.toString("base64"), size: bytes.length, modifiedAt: stat.mtime.toISOString() };
    }
    if (!stat.isDirectory()) throw new WorkspaceError("not_found", "Directory not found");
    const names = await fs.readdir(target, { withFileTypes: true });
    if (names.length > STORAGE_LIMITS.treeEntries) throw new WorkspaceError("too_large", "Directory exceeds entry budget");
    const entries = await Promise.all(names.filter(entry => entry.name !== ".git" && !entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory())).map(async entry => {
      const nested = await fs.stat(path.join(target, entry.name));
      return { name: entry.name, path: command.hostPath ? this.portableHostPath(path.join(target, entry.name)) : `/${path.posix.join(relative, entry.name)}`, type: entry.isDirectory() ? "directory" : "file",
        size: entry.isDirectory() ? null : nested.size, modifiedAt: nested.mtime.toISOString() };
    }));
    return { directory: display, entries };
  }
  /** Walks a directory tree locally in one operation for the agent's `find`.
   * Paths are reported relative to the walked directory; the shared ignore list
   * and bounds live in `./walk` so the server's fallback agrees with them. The
   * walked path itself is reached with host semantics (see `./agent-files`). */
  async walkFiles(identity: WorkspaceIdentity, command: WorkspaceWalk): Promise<WorkspaceWalkResult> {
    const b = await this.bench(identity);
    if (command.hostPath) await this.ensureSessionMemory(identity);
    const selected = this.agentTarget(b, command.path, command.hostPath);
    const stat = await fs.stat(selected.target).catch(error => { throw agentFileError(error, selected.label); });
    if (!stat.isDirectory()) throw new WorkspaceError("not_found", `${selected.label} is not a directory`);
    const walked = await walkDirectoryTree(selected.target);
    return { directory: selected.display, ...walked };
  }
  /** Searches a tree (or one file) locally in one operation: the walk, every
   * bounded file read and the thread-isolated match all happen here, so a
   * search costs one round-trip however many files it touches. */
  async searchFiles(identity: WorkspaceIdentity, command: WorkspaceSearch): Promise<WorkspaceSearchResult> {
    const b = await this.bench(identity);
    if (command.hostPath) await this.ensureSessionMemory(identity);
    const selected = this.agentTarget(b, command.path, command.hostPath);
    const searched = await searchDirectoryTree(selected.target, { pattern: command.pattern, caseSensitive: command.caseSensitive, glob: command.glob, limit: command.limit, label: selected.label });
    return { directory: selected.display, ...searched };
  }
  /** The agent's `read`: any regular file the worker account can read, with
   * host semantics — never the synchronization contract (`./agent-files`). */
  async agentRead(identity: WorkspaceIdentity, raw: AgentFileRead) {
    const command = AgentFileRead.parse(raw), b = await this.bench(identity);
    const selected = this.agentTarget(b, command.path, command.hostPath);
    return readAgentFile(selected.target, selected.display, { label: selected.label, offset: command.offset, limit: command.limit });
  }
  /** The agent's `ls`: one directory, symlinks shown with their targets. */
  async agentList(identity: WorkspaceIdentity, raw: AgentDirectoryList) {
    const command = AgentDirectoryList.parse(raw), b = await this.bench(identity);
    if (command.hostPath) await this.ensureSessionMemory(identity);
    const selected = this.agentTarget(b, command.path, command.hostPath);
    return listAgentDirectory(selected.target, selected.display, selected.child, { label: selected.label });
  }
  /** Where an agent file tool's path points. Host paths resolve as for every
   * host tool; checkout paths are relative to the checkout and, unlike the
   * synchronization contract, may name `.git` and pass through symlinks.
   * `display` is the protocol path, `label` the path as the agent wrote it. */
  private agentTarget(b: Bench, value: string, hostPath?: boolean) {
    if (hostPath) {
      const target = this.resolveHostPath(value), display = this.portableHostPath(target);
      return { target, display, label: display, child: (name: string) => this.portableHostPath(path.join(target, name)) };
    }
    refuseRetiredPortableRoot(value, true);
    const relative = value.replace(/^\/+/, "").replace(/\/+$/, "");
    if (relative) agentTreePath(relative);
    return {
      target: relative ? path.join(b.config.cwd, relative) : b.config.cwd,
      display: `/${relative}`,
      label: relative || ".",
      child: (name: string) => `/${path.posix.join(relative, name)}`,
    };
  }

  /** What a checkout's Git says: its files against its HEAD or `base`, or its
   * last commits. A read of its own: it waits only for another one of the same
   * checkout, never for the Git work its project's queue runs for others, and
   * holds none of it up. It sees the checkout as it is, as Git in a shell
   * there would. */
  async inspectGit(identity: WorkspaceIdentity, command: { method: "status" | "diff" | "history" | "fileDiff"; path?: string; base?: string }) {
    const b = await this.bench(identity);
    return this.serialKey(`inspect:${b.config.id}`, async () => {
      if (!b.state.initialized) throw new WorkspaceError("not_initialized", "Initialize workspace first");
      // A project checkout is inspected against its own HEAD; a checkout with
      // no commit yet is inspected against the empty tree.
      const innerHead = this.linkedWorkbench(b) ? await this.innerHead(b) : undefined;
      const head = innerHead === undefined
        ? b.state.head
        : innerHead ?? (await git(b.repo, ["hash-object", "-t", "tree", "--stdin"], "")).toString().trim();
      if (!head) throw new WorkspaceError("not_initialized", "Initialize workspace first");
      if (command.method === "history") {
        if (innerHead === null) return { head, commits: [] };
        const history = (await git(b.repo, ["log", "-100", "--format=%H%x00%P%x00%s%x00%an%x00%ae%x00%aI%x00%cI", head])).toString();
        return { head, commits: history.trimEnd().split("\n").filter(Boolean).map(line => {
          const [hash, parents, subject, authorName, authorEmail, authoredAt, committedAt] = line.split("\0");
          return { hash, parents: parents?.split(" ").filter(Boolean) ?? [], subject, authorName, authorEmail, authoredAt, committedAt };
        }) };
      }
      const base = command.base ? GitOid.parse(command.base) : head;
      return withGitScratch(b.repo, async (scratch) => {
        const run = (args: string[]) => git(b.repo, args, undefined, undefined, undefined, { env: scratch.env });
        const treeHash = await snapshotTree(b.repo, b.config.cwd, innerHead === undefined ? head : innerHead, undefined, { accepted: () => this.acceptedPaths(b), engine: await this.snapshotEngine(b), scratch });
        if (command.method === "fileDiff") {
          safeTreePath(command.path!);
          const side = async (tree: string) => {
            const listing = (await run(["ls-tree", "-z", tree, "--", command.path!])).toString().replace(/\0$/, "");
            if (!listing) return { kind: "missing", objectType: null, mode: null, byteSize: null, content: null };
            const [mode, objectType, oid] = listing.split(/[\s\t]/);
            if (objectType !== "blob") return { kind: "unsupported", objectType, mode, byteSize: null, content: null };
            const size = Number((await run(["cat-file", "-s", oid!])).toString());
            if (size > 1024 * 1024) return { kind: "oversized", objectType, mode, byteSize: size, content: null };
            const bytes = await run(["cat-file", "blob", oid!]);
            const binary = bytes.includes(0);
            return { kind: binary ? "binary" : "text", objectType, mode, byteSize: size, content: binary ? null : bytes.toString("utf8") };
          };
          return { head, treeHash, original: await side(base), modified: await side(treeHash) };
        }
        const statuses = (await run(["diff", "--no-renames", "--name-status", "-z", base, treeHash])).toString().split("\0");
        const changes: Array<{path:string;status:string;additions:number|null;deletions:number|null;binary:boolean}> = [];
        for (let index=0; index+1<statuses.length; index+=2) {
          const status = ({ A:"added", M:"modified", D:"deleted", T:"type_changed", U:"unmerged" } as Record<string,string>)[statuses[index]!] ?? "unknown";
          changes.push({ path:statuses[index+1]!, status, additions:null, deletions:null, binary:false });
        }
        const nums = (await run(["diff", "--no-renames", "--numstat", "-z", base, treeHash])).toString().split("\0");
        for (const line of nums.filter(Boolean)) {
          const [added, removed, ...name] = line.split("\t");
          const file = changes.find(item => item.path === name.join("\t"));
          if (file) Object.assign(file, { additions:added === "-" ? null : Number(added), deletions:removed === "-" ? null : Number(removed), binary:added === "-" });
        }
        const patch = command.method === "diff" ? (await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, treeHash])).toString() : undefined;
        return { head, treeHash, files:changes, ...(patch === undefined ? {} : {patch}) };
      });
    }, false, false);
  }

  /** A workbench's metadata is one in-memory object that several queues
   * update (checkout work, publication, remediation). A save writes all of it
   * in one transaction; if that fails, the object is reloaded from the
   * database, so memory never claims a state that was not made durable. Run
   * records never pass through here: each is its own row (`state-store.ts`). */
  private async save(b: Bench): Promise<void> {
    return this.saveAll([b]);
  }
  /** Related transitions of several workbenches commit together or not at all. */
  private async saveAll(benches: Bench[]): Promise<void> {
    try {
      this.store.transaction((tx) => {
        for (const b of benches) tx.saveWorkbench(b.config.id, b.state);
      });
    } catch (error) {
      for (const b of benches) this.reloadState(b);
      throw error;
    }
  }
  private reloadState(b: Bench) {
    try {
      const stored = this.store.workbench(b.config.id);
      if (!stored) return;
      for (const key of Object.keys(b.state)) delete (b.state as Record<string, unknown>)[key];
      Object.assign(b.state, stored.state);
    } catch {
      // The database itself failed: the caller reports the original error.
    }
  }
  private async owned(admitted = false) {
    if (this.closing && !admitted) throw new WorkspaceError("authority_closed", "Workspace authority is closing", true);
    const owner = JSON.parse((await readRegular(path.join(this.config.root, WORKSPACE_LOCK, "owner.json"), 4096)).toString());
    if (owner.lockId !== this.lockId) throw new WorkspaceError("authority_lost", "Workspace authority lock changed");
  }
  /** Removes the lock this authority took; never a successor's. */
  private async releaseLock() {
    const lock = path.join(this.config.root, WORKSPACE_LOCK);
    const owner = JSON.parse((await readRegular(path.join(lock, "owner.json"), 4096)).toString());
    if (owner.lockId !== this.lockId) throw new WorkspaceError("authority_lost", "Never release a successor's lock");
    await removeDirectory(lock);
  }
  /** Git work on a checkout, one after the other with that of its project's other checkouts: they share a repository.
   * `mutation` is false only for work that changes no checkout: inspection
   * and run-state recording still queue here for ordering, but never hold a
   * process handover (`readyForHandover`). */
  private serial<T>(b: Bench, fn: () => Promise<T>, admitted = false, mutation = true): Promise<T> {
    return this.serialKey(this.linkedWorkbench(b) ? b.repo : b.config.id, fn, admitted, mutation);
  }
  /** Such work that changes the checkout as a whole: an installation, a reset, a pull. No command starts in it and no
   * file tool writes there meanwhile. */
  private changing<T>(b: Bench, fn: () => Promise<T>): Promise<T> {
    return this.serial(b, () => this.gate.alone(b.config.id, fn));
  }
  /** A command's start or a file tool's write: beside the others of its checkout, and never behind the Git work of the
   * project's queue. That can last a minute on a busy machine, for branches this one has nothing to do with. Nothing
   * in it may wait for that queue: a step there may be waiting for this one (`changing`). */
  private beside<T>(b: Bench, fn: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new WorkspaceError("authority_closed", "Workspace authority is closing", true));
    this.mutations++;
    const task = this.gate.beside(b.config.id, async () => {
      await this.owned();
      return fn();
    });
    this.uses.add(task);
    void task.finally(() => {
      this.mutations--;
      this.uses.delete(task);
    }).catch(() => {});
    return task;
  }
  private serialKey<T>(queueKey: string, fn: () => Promise<T>, admitted = false, mutation = true): Promise<T> {
    // A refusal while closing precedes every effect: the caller may retry it
    // against the successor.
    if (this.closing && !admitted) return Promise.reject(new WorkspaceError("authority_closed", "Workspace authority is closing", true));
    if (this.pending >= 32 && !admitted) return Promise.reject(new WorkspaceError("busy", "Too much work is waiting on this worker already. Nothing was started; repeat the call in a moment.", true));
    this.pending++;
    if (mutation) this.mutations++;
    // The re-entrancy guard: a task waiting for a queue that the task it runs
    // in holds (`held`, carried by AsyncLocalStorage) may be waiting for
    // itself. A checkout's queue is its repository's, shared by its
    // branches. Such a wait that the same holder still blocks after
    // QUEUE_REENTRY_MS is a definite internal error instead of a hang: the
    // waiting step never runs, so nothing was changed. Work the holder only
    // started without awaiting it (history steps after a cycle the holder
    // ran) waits for the holder to finish as any other; it is refused, and
    // retried by its caller, only if the holder still runs by then.
    const holder = this.held.getStore()?.get(queueKey);
    const reentrant = holder !== undefined && this.running.get(queueKey) === holder;
    const id = ++this.taskIds;
    let abandoned = false;
    const task = (this.queues.get(queueKey) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (abandoned) return undefined as T;
        this.running.set(queueKey, id);
        try {
          await this.owned(admitted);
          const held = new Map(this.held.getStore() ?? []);
          held.set(queueKey, id);
          return await this.held.run(held, fn);
        } finally {
          if (this.running.get(queueKey) === id) this.running.delete(queueKey);
        }
      });
    this.queues.set(queueKey, task);
    void task
      .finally(() => {
        this.pending--;
        if (mutation) this.mutations--;
        if (this.queues.get(queueKey) === task) {
          this.queues.delete(queueKey);
          // A checkout installed meanwhile, or a checkout removal or move the
          // sync engine deferred for this queue.
          if (this.syncCheckoutsChanged) {
            this.syncCheckoutsChanged = false;
            this.sync()?.trigger();
          } else this.sync()?.queueDrained();
        }
      })
      .catch(() => {});
    if (!reentrant) return task;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.running.get(queueKey) !== holder) return;
        abandoned = true;
        this.log(`workspace queue ${queueKey}: a step waited for the queue its own operation holds; refused instead of waiting for itself`);
        reject(new WorkspaceError("queue_reentered", "An internal workspace step waited for the queue its own operation holds; it was refused before it changed anything", true));
      }, QUEUE_REENTRY_MS);
      timer.unref?.();
      task.then((value) => {
        clearTimeout(timer);
        resolve(value);
      }, (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }
  /** The queue keys the running task holds, with the task each was taken by
   * (`serialKey`'s re-entrancy guard). */
  private readonly held = new AsyncLocalStorage<ReadonlyMap<string, number>>();
  /** Each queue key's running task. */
  private readonly running = new Map<string, number>();
  private taskIds = 0;
  private async route(b: Bench,identity:WorkspaceIdentity=b.config) {
    const route = await this.options.executor(identity);
    if (route.workerFence.installationId !== this.config.installationId)
      throw new WorkspaceError("wrong_installation", "Executor route is for another installation");
    return route;
  }
  private async storage(b: Bench, identity: WorkspaceIdentity) {
    const storage = await this.options.storage(identity);
    if (storage.installationId !== this.config.installationId)
      throw new WorkspaceError("wrong_installation", "Storage client is for another installation");
    return storage;
  }
  /** Repositories whose `otti` remote this process has set. */
  private readonly historyRemotes = new Map<string, string>();
  /** How a checkout reaches its project's history (`History`). A checkout
   * uses Git's protocol when the server offers the history scope, the worker's
   * Git channel listens, this host's Git can, and storage serves it. */
  private async history(b: Bench, identity: WorkspaceIdentity): Promise<History> {
    const scoped = this.linkedWorkbench(b) ? ((await this.options.historyStorage?.(b.config.id)) ?? null) : null;
    if (scoped && scoped.installationId !== this.config.installationId)
      throw new WorkspaceError("wrong_installation", "Storage client is for another installation");
    const storage = scoped ?? (await this.storage(b, identity));
    const proxy = scoped ? (this.options.gitProxy?.() ?? null) : null;
    const gitProtocol = !!proxy && (await gitHistorySupport()).supported && (await storage.hello()).capabilities.includes(STORAGE_GIT_PROTOCOL_CAPABILITY);
    if (gitProtocol && this.historyRemotes.get(b.repo) !== proxy) {
      await configureHistoryRemote(b.repo, b.config.repositoryId, proxy!);
      this.historyRemotes.set(b.repo, proxy!);
    }
    return { storage, scoped: !!scoped, gitProtocol };
  }
  /** Re-reads every unsettled run from the executor. Only unsettled records
   * are read (an index serves them), and every changed observation commits in
   * one transaction. Returns the receipts the executor gave. */
  private async refresh(b: Bench): Promise<Map<string, RunReceipt>> {
    const receipts = new Map<string, RunReceipt>();
    this.settleRefusedStarts();
    const unsettled = this.store.unsettledRuns(b.config.id);
    if (!unsettled.length) return receipts;
    const observed: Array<{ operationId: string; state: string; startedAt: string | undefined; answer: RunAnswer | undefined }> = [];
    for (const [operationId, run] of unsettled) {
      let state: string;
      let answer: RunAnswer | undefined;
      try {
        const route=await this.route(b,{userId:b.config.userId,sessionId:run.sessionId??b.config.sessionId});
        answer = await route.client.poll(
          { operationId, userId: b.config.userId, sessionId: run.sessionId??b.config.sessionId, fence: route.workerFence },
          0,
          0,
          1,
        );
        state = answer.receipt.state;
        receipts.set(operationId, answer.receipt);
      } catch {
        state = "unknown";
      }
      if (state !== run.state) observed.push({ operationId, state, startedAt: run.startedAt, answer });
    }
    // What the disk does not take now is observed again next time.
    if (observed.length)
      recorded(() =>
        this.store.transaction((tx) => {
          const now = new Date().toISOString();
          for (const { operationId, state, startedAt, answer } of observed) {
            tx.setRunState(b.config.id, operationId, state, { updatedAt: now, ...(["completed", "cancelled"].includes(state) ? { completedAt: recordedEnd(answer?.endedAt, startedAt, now) } : {}) });
            if (answer) tx.retainReceipt(b.config.id, answer.receipt);
          }
        }),
      );
    return receipts;
  }
  /** A checkout's live runs after a refresh: its terminals (a running PTY,
   * someone's own shell) and everything else. A run whose receipt the executor
   * did not give is never taken for a terminal. */
  private async liveRuns(b: Bench) {
    const receipts = await this.refresh(b);
    const terminals: Array<{ operationId: string; sessionId: string }> = [], others: Array<{ operationId: string; sessionId: string }> = [];
    for (const [operationId, run] of this.store.unsettledRuns(b.config.id)) {
      const receipt = receipts.get(operationId);
      const entry = { operationId, sessionId: run.sessionId ?? b.config.sessionId };
      if (receipt?.pty && receipt.state === "running") terminals.push(entry);
      else others.push(entry);
    }
    return { terminals, others };
  }
  /** Stops the runs of checkouts a maintenance step removes or moves, and
   * waits until they ended: their terminals, hung up as a dropped
   * connection would, and with `everything` (a deletion) every other run
   * started there too, as a deleted conversation's processes go with it. True
   * once none of them runs; whatever else still runs is the caller's to
   * refuse for. `step` names the maintenance step, so a repeated step sends no
   * second stop. */
  private async hangUpTerminals(benches: Bench[], reason: StopReason, step: string, everything = false): Promise<boolean> {
    const deadline = Date.now() + PROCESS_STOP_GRACE_MS + 5_000;
    const signalled = new Set<string>();
    for (;;) {
      let running = 0;
      for (const b of benches) {
        const live = await this.liveRuns(b);
        for (const terminal of everything ? [...live.terminals, ...live.others] : live.terminals) {
          running++;
          if (signalled.has(terminal.operationId)) continue;
          signalled.add(terminal.operationId);
          try {
            const identity = { userId: b.config.userId, sessionId: terminal.sessionId };
            const route = await this.route(b, identity);
            await route.client.cancel({ ...identity, operationId: terminal.operationId, fence: route.workerFence }, `hangup-${sha256(`${step}:${terminal.operationId}`).slice(0, 40)}`, reason);
          } catch {
            // The executor may have ended it meanwhile; the wait decides.
          }
        }
      }
      if (!running) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  /** Workspace synchronization is independent of process lifetime. The serial
   * authority queue excludes other authority mutations, while shells and
   * agents remain ordinary concurrent filesystem writers whose later changes
   * the workspace sync engine takes as they settle. */
  private async assertAvailable(b: Bench, allowBlocked = false) {
    if (b.state.blocked && !allowBlocked) throw new WorkspaceError(b.state.blocked.code, b.state.blocked.message);
  }
  /** Whether any run on this physical workbench is still live, across every
   * session sharing it. An in-progress Git operation marker belongs to such a
   * run, so publication defers to it instead of electing an incident over it. */
  async workbenchHasLiveRun(identity: WorkspaceIdentity) {
    const b = await this.bench(identity);
    return this.store.hasUnsettledRun(b.config.id);
  }
  /** A read like `inspectGit`: it waits for no Git work of the project's queue. */
  async status(identity: WorkspaceIdentity) {
    const b = await this.bench(identity);
    return this.serialKey(`status:${b.config.id}`, async () => {
      await this.refresh(b);
      let files: string[] | null = null;
      if (b.state.initialized) {
        try {
          const output = await git(b.config.cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
          const names = output.toString("utf8").split("\0").filter(Boolean);
          if (names.length <= 10_000) files = [...new Set(names)].sort();
        } catch {
          // A damaged workbench Git directory must not hide the original run or
          // blocking receipt needed for recovery. Unavailable is not an empty tree.
        }
      }
      // Only this session's records are read, in admission order.
      const state = {
        ...structuredClone(b.state),
        runs: Object.fromEntries(this.store.sessionRuns(b.config.id, identity.sessionId, identity.sessionId === b.config.sessionId)),
      };
      // An account row reports the engine's copy and its stop, but shells
      // and file writes are refused by the workbench's own block: name it
      // too. Every row shows the engine's state.
      const account = b.config.rootProfile === "account";
      const workbenchBlocked = b.state.blocked;
      if (account) Object.assign(state, this.accountState());
      const sync = this.sync();
      return { workbench: { ...b.config, sessionId: identity.sessionId }, r5dRoot: path.resolve(this.config.workspaceRoot ?? this.config.root), ...state, files,
        ...(sync ? { sync: sync.status() } : {}), ...(account && workbenchBlocked ? { workbenchBlocked: structuredClone(workbenchBlocked) } : {}) };
    }, false, false);
  }
  /** Prepares a project checkout for its first use (`ensureHydrated`). A
   * reset that began deleting the checkout is finished first: the checkout
   * is copied afresh from the server. A checkout of the account workspace is
   * installed around the files the engine delivered from the snapshot; a
   * workbench of the layout before linked checkouts is hydrated from its
   * branch. Process and PTY liveness never gate it. */
  private async hydrate(b: Bench, identity: WorkspaceIdentity): Promise<void> {
    if (b.state.blocked?.code === RESET_UNFINISHED_CODE) return this.finishReset(b, identity);
    if (!this.inWorkspace(b)) {
      await this.changing(b, () => this.hydrateIdle(b, identity));
      return;
    }
    if (b.state.initialized) return;
    // The checkout's files are the snapshot's, and the snapshot lists the
    // branch's directory from its creation on: a cycle integrates the
    // current snapshot first (a stopped engine runs none and delivers
    // nothing). A checkout whose directory the engine did not deliver is not
    // installed (`hydrateLinkedIdle`).
    const sync = this.engine();
    const root = this.workspaceRelative(b);
    let failure: unknown = null;
    if (root && !sync.delivered(root) && !sync.stopped()) await sync.sync().catch((error: unknown) => { failure = error; });
    if (failure !== null && !sync.stopped() && !(root && sync.delivered(root))) {
      const reason = failure instanceof WorkspaceError ? `${failure.code}: ${failure.message}` : failure instanceof Error ? failure.message : String(failure);
      this.assertDelivered(b, sync, `This branch's files have not arrived on this worker yet, so its checkout is not installed here: the workspace synchronization that brings them did not complete (${reason.replace(/\s+/g, " ").slice(0, 400)}). Nothing was changed; retry in a moment.`);
    }
    await this.changing(b, () => this.hydrateLinkedIdle(b, identity, undefined, true));
  }
  /** Hydrates a workbench of the layout before linked checkouts
   * (`workbenches/<id>`): its canonical branch's tree, from the bundle of its
   * own repository, into its empty directory. `resetting`: a destructive
   * reset installs the deleted workbench afresh and keeps its own block
   * (`reset_unfinished`) until the copy is complete. */
  private async hydrateIdle(b: Bench, identity: WorkspaceIdentity, resetting = false) {
      await this.assertAvailable(b, resetting && b.state.blocked?.code === RESET_UNFINISHED_CODE);
      if (b.state.initialized || (await fs.readdir(b.config.cwd)).length)
        throw new WorkspaceError(
          "nonempty_workbench",
          "Hydration requires initially empty approved workbench; preserve/import existing work explicitly",
        );
      const storage = await this.storage(b, identity);
      const readHead = () => storage.read<{ head: string | null }>({method:"repository.get",repositoryId:b.config.repositoryId,branch:b.config.branch});
      const { head } = await readHead();
      if (!head) throw new WorkspaceError("empty_repository", "The branch has no commit on storage to hydrate this workbench from");
      GitOid.parse(head);
      if (!resetting) {
        b.state.blocked = {
          code: HYDRATION_INCOMPLETE_CODE,
          message: "Source synchronization interrupted; preserve workbench and inspect staged tree/retained originals before maintenance",
        };
        await this.save(b);
      }
      const bundle = await storage.downloadBundle(b.config.repositoryId);
      const file = path.join(b.directory, `${randomUUID()}.bundle`);
      await fs.writeFile(file, bundle, { mode: 0o600, flag: "wx" });
      await git(b.repo, ["bundle", "unbundle", file]);
      // Validate the selected exact tip, not bundle's arbitrary other history/refs.
      const entries = await selectedTree(b.repo, head);
      const staged = path.join(b.directory, `hydrate-${randomUUID()}`);
      await fs.mkdir(staged, { mode: 0o700 });
      await materializeTree(b.repo, staged, entries, 128 * 1024 * 1024, "Hydrated tree exceeds limit");
      // If canonical changed while downloading, do not extract an unexpected tip.
      if ((await readHead()).head !== head)
        throw new WorkspaceError("conflict", "Canonical head changed during hydration; staged tree retained for review");
      if ((await fs.readdir(b.config.cwd)).length)
        throw new WorkspaceError("nonempty_workbench", "Workbench changed during hydration; no overwrite");
      for (const name of await fs.readdir(staged)) await fs.rename(path.join(staged, name), path.join(b.config.cwd, name));
      await this.installGitPolicy(b, head);
      b.state.initialized = true;
      b.state.head = head;
      delete b.state.publishedMetadata;
      if (!resetting) b.state.blocked = null;
      await this.save(b);
      return { head };
  }
  /** The Git metadata of a workbench of the layout before linked checkouts:
   * a copy of its authority repository at `head`. */
  private async installGitPolicy(b: Bench, head: string) {
    delete b.state.publishedMetadata;
    const destination = path.join(b.config.cwd, ".git");
    await git(b.repo, ["read-tree", head]);
    await fs.mkdir(destination, { mode: 0o700 }); // refuses pre-existing metadata
    await fs.cp(b.repo, destination, { recursive: true, errorOnExist: true });
    // No imported upstream config. This URL deliberately has no transport implementation.
    const remote = `r5d-canonical://${this.config.installationId}/${b.config.userId}/${b.config.repositoryId}`;
    await fs.writeFile(
      path.join(destination, "config"),
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\thooksPath = /dev/null\n[protocol]\n\tallow = never\n[remote "canonical"]\n\turl = ${remote}\n\tpushurl = ${remote}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(path.join(destination, "HEAD"), `ref: refs/heads/${b.config.branch}\n`, { mode: 0o600 });
    const ref = path.join(destination, "refs", "heads", b.config.branch);
    await fs.mkdir(path.dirname(ref), { recursive: true, mode: 0o700 });
    await fs.writeFile(ref, `${head}\n`, { mode: 0o600 });
    // Index is deliberately not rewritten on later sync: user staged/dirty state belongs to the workbench.
  }
  /** This repository is also the common Git directory for the visible project
   * worktrees. Keep their ordinary Git topology pointed at the project's
   * identifying remote; mirroring is performed by WorkspaceAuthority directly
   * and must never be exposed as the checkout's origin.
   *
   * The branch tracks `origin/<branch>` so a plain `git push` targets it
   * (`configurePushPolicy`), but
   * that remote-tracking ref only ever holds a head seen on the remote: what
   * a Pull fetched or a push wrote (`recordOriginHead`). The branch's
   * recorded base is not one; a branch
   * created here has never been pushed. Without an observation the checkout
   * gets no ref, so `git status` reports the upstream as gone and
   * `git branch -a` lists no `origin/<branch>` until a fetch, Pull or push
   * finds the branch on the remote. A ref an earlier fetch left in this shared
   * repository is kept. A project without a remote has no origin. */
  private async configureLinkedRemote(b: Bench) {
      const origin = this.origin(b);
      const localConfig = (await readRegular(path.join(b.repo, "config"), 128 * 1024)).toString("utf8");
      if (/^\[remote "canonical"\]\s*$/m.test(localConfig))
        await git(b.repo, ["config", "--local", "--remove-section", "remote.canonical"]);
      await this.configureWindowsCheckout(b);
      await this.applyOriginConfig(b, origin);
      await this.configurePushPolicy(b);
      await git(b.repo, ["config", "--local", "--replace-all", "credential.helper", ""]);
      await git(b.repo, ["config", "--local", "--add", "credential.helper", GITHUB_CREDENTIAL_HELPER]);
      await git(b.repo, ["config", "--local", "--replace-all", "credential.useHttpPath", "false"]);
      await this.configureGitIdentity(b);
  }
  /** The checkout's `origin` and the transports its git commands may use:
   * https for a GitHub origin; SSH through r5d's wrapper
   * (`core.sshCommand`, which picks the project's or the account's key and
   * runs plain ssh for anything else) for an SSH origin and for a project
   * without a remote, where a remote the user adds in a shell connects with
   * their own SSH setup. Shared by every branch of the project.
   *
   * Only what the platform owns changes, so the user's own remote setup
   * stays: origin's URL; its fetch refspec where it has none; the
   * branch's tracking where it tracks origin or nothing (a branch tracking
   * the user's `upstream` keeps it); the transport policy where none is set;
   * and the SSH keys only where no SSH of the user's needs them: another
   * remote, origin's push URL, or a `url.<base>.insteadOf` rewriting origin
   * to SSH, each as the user's own Git resolves it; SSH is
   * allowed for those. A key Git could not write (a shell's Git holding
   * the configuration's lock) fails the call, Git's exit codes telling an
   * absent key apart, so the URL is not recorded as taken. */
  private async applyOriginConfig(b: Bench, origin: string | null) {
    const branch = b.config.branch;
    const config = async (args: string[], absent: readonly number[] = []) => {
      const { code } = await gitResult(b.repo, ["config", "--local", ...args]);
      if (code !== 0 && !absent.includes(code)) throw new WorkspaceError("git_failed", `The checkout's Git configuration could not be written (git config ${args[0]}: exit ${code}); it is tried again`);
    };
    const read = async (key: string) => {
      const { code, stdout } = await gitResult(b.repo, ["config", "--local", "--get", key]);
      return code === 0 ? stdout.toString("utf8").trim() : null;
    };
    if (origin) {
      await config(["--replace-all", "remote.origin.url", origin]);
      if ((await read("remote.origin.fetch")) === null) await config(["--add", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      const tracking = await read(`branch.${branch}.remote`);
      if (tracking === null || tracking === "origin") {
        if (tracking === null) await config(["--replace-all", `branch.${branch}.remote`, "origin"]);
        if (tracking === null || (await read(`branch.${branch}.merge`)) === null) await config(["--replace-all", `branch.${branch}.merge`, `refs/heads/${branch}`]);
      }
    } else {
      // `git remote remove` also drops origin's remote-tracking refs and the
      // tracking of every branch that tracked it. Absent: exit 2 (128 when
      // the configuration is locked).
      const removed = await gitResult(b.repo, ["remote", "remove", "origin"]);
      if (removed.code !== 0 && removed.code !== 2) throw new WorkspaceError("git_failed", `The checkout's origin could not be removed (git remote remove: exit ${removed.code}); it is tried again`);
      // A section without a URL; absent: 128 (255 when locked).
      await config(["--remove-section", "remote.origin"], [128]);
      if ((await read(`branch.${branch}.remote`)) === "origin") {
        // Absent: 5 (255 when locked).
        await config(["--unset-all", `branch.${branch}.remote`], [5]);
        await config(["--unset-all", `branch.${branch}.merge`], [5]);
      }
      if ((await read("remote.origin.url")) !== null) throw new WorkspaceError("git_failed", "The checkout's origin is still configured; it is tried again");
    }
    if ((await read("protocol.allow")) === null) await config(["protocol.allow", "never"]);
    if ((await read("protocol.https.allow")) === null) await config(["protocol.https.allow", "always"]);
    // Where the remotes really connect, as the user's own Git resolves them
    // (`git remote get-url`, the user's `url.<base>.insteadOf` and
    // `pushInsteadOf` applied). SSH that the user's own setup
    // needs is theirs: a remote of theirs, or origin's push URL or a rewrite
    // of origin's URL that reaches SSH. Its keys (`core.sshCommand`,
    // `ssh.variant`) stay as they are, and SSH is allowed for it (the policy
    // above would refuse it), which takes nothing from another remote.
    const platformSsh = !origin || isSshRemoteUrl(origin);
    let userSsh = !!origin && (await remoteUrls(b.repo, "origin")).some((url) => url !== origin && isSshRemoteUrl(url));
    if (!userSsh)
      for (const name of await remoteNames(b.repo))
        if (name !== "origin" && (await remoteUrls(b.repo, name)).some(isSshRemoteUrl)) {
          userSsh = true;
          break;
        }
    if (platformSsh) {
      if ((await read("protocol.ssh.allow")) !== "always") await config(["--replace-all", "protocol.ssh.allow", "always"]);
      if (userSsh) return;
      await config(["--replace-all", "core.sshCommand", CHECKOUT_SSH_COMMAND]);
      await config(["--replace-all", "ssh.variant", "ssh"]);
    } else if (userSsh) {
      if ((await read("protocol.ssh.allow")) === null) await config(["protocol.ssh.allow", "always"]);
    } else {
      await config(["--unset-all", "protocol.ssh.allow"], [5]);
      await config(["--unset-all", "core.sshCommand"], [5]);
      await config(["--unset-all", "ssh.variant"], [5]);
    }
  }
  /** Whether `url` names this project checkout's `origin`. GitHub URLs compare
   * without case or `.git`; an SSH URL compares exactly but for `.git`. */
  private isOrigin(b: Bench, url: string) {
    const origin = this.origin(b);
    if (!origin || !this.linkedWorkbench(b)) return false;
    const normalized = (value: string) => (isSshRemoteUrl(value) ? value.trim().replace(/\.git$/, "") : value.replace(/\.git$/, "").toLowerCase());
    return normalized(url) === normalized(origin);
  }
  /** Record a head this worker has just seen the remote hold for a branch of
   * the checkout's `origin` (fetched by a Pull, written by a push) as that
   * branch's remote-tracking ref, as a shell `git fetch` or `git push` would.
   * Git does not do it for these operations because they name the repository
   * by URL rather than as `origin`. Best effort: the ref is only a local view
   * of the remote, a shell's concurrent Git command may hold its lock, and the
   * fetch or push it reflects has already happened, so failing to record it
   * must never change that operation's outcome. */
  private async recordOriginHead(b: Bench, url: string, branch: string, head: string) {
    if (!this.isOrigin(b, url)) return;
    await git(b.repo, ["update-ref", `refs/remotes/origin/${branch}`, head]).catch(() => undefined);
  }
  /** Windows: how a checkout's files are, in the project's own Git
   * configuration, which wins over the user's and the install's. The
   * workspace's synchronization copies files byte for byte, so Git must not
   * rewrite their line endings at a checkout (Git for Windows' installer sets
   * `core.autocrlf` for everyone), and keeps their modes and links as
   * `core.fileMode` and `core.symlinks` false do (`sync/disk-rules.ts`). Paths
   * past Windows' old limit of 260 characters need `core.longpaths`. */
  private async configureWindowsCheckout(b: Bench) {
    if (!WINDOWS || !this.linkedWorkbench(b) || this.configuredWindowsCheckouts.has(b.repo)) return;
    for (const [key, value] of [["core.autocrlf", "false"], ["core.eol", "lf"], ["core.fileMode", "false"], ["core.symlinks", "false"], ["core.longpaths", "true"]] as const)
      await git(b.repo, ["config", "--local", "--replace-all", key, value]);
    this.configuredWindowsCheckouts.add(b.repo);
  }
  private readonly configuredWindowsCheckouts = new Set<string>();
  /** `push.default=simple`, Git's own default, set in the project's Git
   * metadata so that no host's global setting decides where a checkout's
   * push goes: a push publishes a branch under its own name. A plain
   * `git push` publishes the checkout's branch to the same-named branch it
   * tracks (`configureLinkedRemote`); from a branch that tracks another
   * name, such as one made from `origin/main`, Git refuses it, and
   * `git push -u origin <new-branch>` creates `<new-branch>` on the remote.
   * (Earlier releases set `upstream`, which sent that push to the branch's
   * upstream: to main.) Also repairs retained checkouts when a keeper
   * restarts after an upgrade. Call on the repo queue. */
  private async configurePushPolicy(b: Bench) {
    if (!this.linkedWorkbench(b)) return;
    await git(b.repo, ["config", "--local", "--replace-all", "push.default", "simple"]);
  }
  private readonly configuredGitIdentities = new Map<string, string>();
  private async projectGitEnvironment(b: Bench) {
    if (!this.options.resolveGitIdentity) throw new WorkspaceError("git_identity_unavailable", "Configure the authenticated user's Git identity before committing", true);
    return gitIdentityEnvironment(await this.options.resolveGitIdentity(b.config.userId, b.config.repositoryId));
  }
  /** Configure only the project's Git metadata, never the host user's global
   * config. Also repairs retained
   * checkouts when a keeper restarts after an upgrade. Call on the repo queue. */
  private async configureGitIdentity(b: Bench) {
    const identity = await this.newGitIdentity(b);
    if (!identity) return;
    await git(b.repo, ["config", "--local", "--replace-all", "user.name", identity.name]);
    await git(b.repo, ["config", "--local", "--replace-all", "user.email", identity.email]);
    this.configuredGitIdentities.set(b.repo, canonicalJson(identity));
  }
  /** The identity that the project's Git metadata does not have yet, or null. */
  private async newGitIdentity(b: Bench): Promise<GitIdentity | null> {
    if (!this.linkedWorkbench(b) || !this.options.resolveGitIdentity) return null;
    const identity = GitIdentity.parse(await this.options.resolveGitIdentity(b.config.userId, b.config.repositoryId));
    return this.configuredGitIdentities.get(b.repo) === canonicalJson(identity) ? null : identity;
  }
  /** Persist a changed manifest of a dynamic workbench; a fixed one lives in the process configuration. */
  private saveManifest(b: Bench) {
    if (this.store.workbench(b.config.id)?.manifest) this.store.transaction((tx) => tx.updateWorkbenchManifest(b.config.id, b.config));
  }
  /** The identifying remote's URL follows a renamed repository: the
   * checkout keeps its identity and its `origin` is pointed at the new URL. A
   * project whose remote was added or removed gets or loses its origin.
   * The new URL is recorded once the checkout's configuration took it (an
   * uninstalled checkout's at once: its installation configures it), so a
   * failed attempt is repeated by the next request or inventory read; one
   * adoption at a time per checkout, so what is recorded is what its
   * configuration holds. `latest`: whether `remoteUrl` is still the newest
   * URL known for the checkout, asked when its turn comes (an inventory
   * read's pass never takes back a URL a request brought meanwhile). */
  private adoptRemoteUrl(b: Bench, remoteUrl: string | undefined, latest?: () => boolean): Promise<void> {
    const key = b.config.id;
    if (b.config.remoteUrl === remoteUrl && !this.remoteAdoptions.has(key)) return Promise.resolve();
    const next = (this.remoteAdoptions.get(key) ?? Promise.resolve()).then(() => this.adoptRemoteUrlNow(b, remoteUrl, latest));
    this.remoteAdoptions.set(key, next);
    void next.finally(() => {
      if (this.remoteAdoptions.get(key) === next) this.remoteAdoptions.delete(key);
    }).catch(() => undefined);
    return next;
  }
  private readonly remoteAdoptions = new Map<string, Promise<void>>();
  private async adoptRemoteUrlNow(b: Bench, remoteUrl: string | undefined, latest?: () => boolean) {
    if (b.config.remoteUrl === remoteUrl || !this.linkedWorkbench(b)) return;
    // A manifest from before slugs names its GitHub origin without a URL.
    if (!remoteUrl && !b.config.slug) return;
    if (latest && !latest()) return;
    // Only the URL changes: the rest of the manifest is read when it is set.
    const withUrl = (config: Bench["config"]) => {
      const { remoteUrl: _previous, ...rest } = config;
      return remoteUrl ? { ...rest, remoteUrl } : rest;
    };
    if (b.state.initialized && b.state.blocked?.code !== "archived") {
      // Best effort: a shell's concurrent git command may hold the config lock.
      const applied = await this.applyOriginConfig(b, this.origin({ ...b, config: withUrl(b.config) })).then(() => true, () => false);
      if (!applied) return;
    }
    b.config = withUrl(b.config);
    this.saveManifest(b);
  }
  /** The checkout inventory's descriptor of a checkout registered here:
   * every worker keeps every checkout, most of which no
   * conversation names for long, so each inventory read points the
   * checkout's `origin` at the remote it names (connected, renamed or
   * removed since), as a request naming the checkout does. Only
   * the origin and the transports it allows change (`applyOriginConfig`). A
   * descriptor naming the checkout under another binding (a layout the
   * server's move operation still relocates) is left to that. `latest`: as
   * `adoptRemoteUrl`'s. Answers whether the checkout took a new URL. */
  async followRemote(descriptor: { id: string; repositoryId: string; branch: string; slug?: string; remoteUrl?: string }, latest?: () => boolean): Promise<boolean> {
    const b = this.benches.get(descriptor.id);
    if (this.closing || !b || b.config.repositoryId !== descriptor.repositoryId || b.config.branch !== descriptor.branch || !descriptor.slug || !b.config.slug) return false;
    if (b.config.remoteUrl === descriptor.remoteUrl) return false;
    await this.adoptRemoteUrl(b, descriptor.remoteUrl, latest);
    return b.config.remoteUrl === descriptor.remoteUrl;
  }
  /**
   * Relocates a workbench whose checkout moved to a new slug directory (legacy
   * `#395` layout transition or project slug rename `!1137`). For a slug-to-slug
   * rename while the workspace sync engine is active, syncs first so the engine
   * reconciles the canonical move atomically and avoids treating a stale request
   * as a reverse rename. Relocations run one at a time on their own queue.
   */
  private async relocateBench(b: Bench, config: ReturnType<typeof ApprovedWorkbench.parse>) {
    if (!checkoutRelocation(b.config, config)) return;
    const workTree = path.resolve(this.config.workspaceRoot ?? this.config.root);
    const relative = (cwd: string) => path.relative(workTree, cwd).split(path.sep).join("/");
    const sync = this.sync();
    if (slugRenameTransition(b.config, config) && sync && !sync.stopped()) {
      await sync.sync().catch(() => undefined);
      if (!checkoutRelocation(b.config, config)) return;
      // Stale request naming an earlier slug after sync already moved `b` to
      // the snapshot's current directory: keep `b` where the snapshot has it.
      if (sync.delivered(relative(b.config.cwd)) && !sync.delivered(relative(config.cwd))) return;
    }
    await this.serialKey("relocations", async () => {
      if (!checkoutRelocation(b.config, config)) return;
      if (slugRenameTransition(b.config, config) && sync?.delivered(relative(b.config.cwd)) && !sync.delivered(relative(config.cwd))) return;
      await this.applyDirectoryMove(config.userId, relative(b.config.cwd), relative(config.cwd));
    });
    if (checkoutRelocation(b.config, config) && !(slugRenameTransition(b.config, config) && sync?.delivered(relative(b.config.cwd)) && !sync.delivered(relative(config.cwd))))
      throw new WorkspaceError("invalid_state", "The checkout could not be moved to its slug directory; inspect the worker");
  }
  /**
   * Moves a workspace directory (`from` → `to`, relative to the workspace
   * root) on this worker: the directory with everything in it, the linked
   * worktrees beneath it (`git worktree repair`) and their records. A worker
   * that never held `from` only rebinds its records. So does one whose
   * directory is at `to` already (`arrived`), whatever is left at `from`: the
   * engine knows that. Whoever doesn't goes by the `.git` at `from`.
   */
  private async applyDirectoryMove(userId: string, from: string, to: string, arrived?: boolean) {
    const workTree = path.resolve(this.config.workspaceRoot ?? this.config.root);
    const fromAbs = path.join(workTree, ...from.split("/")), toAbs = path.join(workTree, ...to.split("/"));
    const under = (cwd: string, root: string) => cwd === root || cwd.startsWith(`${root}${path.sep}`);
    const affected = [...this.benches.values()].filter((b) => b.config.userId === userId && under(b.config.cwd, fromAbs));
    // Do not compete with another local Git operation or a running command:
    // refused (`busy`) before any file change, and moved once it ended.
    // Terminals in the directory are hung up instead.
    const done = await this.clearForDirectoryChange(affected, "checkout_moved", `move:${from}:${to}`, "move");
    try {
      const moved = (b: Bench) => path.join(toAbs, path.relative(fromAbs, b.config.cwd)), hasPointer = async (cwd: string) => (await isPlainFolder(cwd)) && (await fileExists(path.join(cwd, ".git")));
      // Git finds a worktree at its new place by the pointer in it (`rebindCheckout`). One that is there already was moved
      // by a worker that ended before it recorded that.
      for (const b of affected) {
        if (!b.state.initialized || b.state.blocked || !this.linkedWorkbench(b) || (await hasPointer(b.config.cwd)) || (await hasPointer(moved(b)))) continue;
        const relative = (cwd: string) => path.relative(workTree, cwd).split(path.sep).join("/");
        // Somebody moves or deletes the folder, or has: with a `.git` again, what is gone would count as deleted for everyone.
        const from = relative(b.config.cwd), isThere = !arrived && (await isPlainFolder(b.config.cwd));
        if (this.sync()?.movesWithoutGit(from, relative(moved(b))) === false) throw new WorkspaceError("busy", "The checkout has no .git at the moment, so somebody may be moving or deleting its folder", true);
        await this.reconnectLinked(b, !isThere || !!this.sync()?.isWrittenAgain(from), isThere ? b.config.cwd : moved(b));
      }
      if (!arrived) await this.moveDirectory(workTree, fromAbs, toAbs, from, to, arrived === false);
      for (const b of affected) await this.rebindCheckout(b, moved(b));
    } finally {
      done();
    }
  }
  private async moveDirectory(workTree: string, fromAbs: string, toAbs: string, from: string, to: string, joins: boolean) {
    if (await fileExists(fromAbs)) {
      await noSymlinkAncestors(fromAbs);
      await fs.mkdir(path.dirname(toAbs), { recursive: true, mode: 0o700 });
      if (await fileExists(toAbs)) {
        // Git isn't at the old place: an earlier release began to join the two
        // and had carried it over, so the checkout is at the new one. Only its
        // record follows, and what is left at the old place stays there.
        if (!joins && !(await fileExists(path.join(fromAbs, ".git")))) return;
        // The destination exists already (a checkout of the new layout was
        // created first): the old entries join it, nothing is replaced. All of
        // them or none, else each place has half a checkout.
        await noSymlinkAncestors(toAbs);
        const entries = await fs.readdir(fromAbs);
        for (const entry of entries)
          if (await fileExists(path.join(toAbs, entry))) throw new WorkspaceError("conflict", `Cannot move ${from} to ${to}: ${to}/${entry} already exists`, true);
        // Git goes last: until then the checkout is at the old place. On Windows an entry that a program has open stops
        // the move there, and the next try takes the rest.
        for (const entry of [...entries.filter((name) => name !== ".git"), ...entries.filter((name) => name === ".git")]) await renameUnlessHeld(path.join(fromAbs, entry), path.join(toAbs, entry));
        await fs.rmdir(fromAbs);
      } else await renameUnlessHeld(fromAbs, toAbs);
      // Remove empty parent directories under `projects/` (e.g. `projects/<old-slug>/feat` and `projects/<old-slug>`).
      const projectsRoot = path.join(workTree, "projects");
      for (
        let parent = path.dirname(fromAbs);
        parent !== workTree && parent !== projectsRoot && parent.startsWith(`${projectsRoot}${path.sep}`);
        parent = path.dirname(parent)
      ) {
        if (await fs.rmdir(parent).then(() => false, () => true)) break;
      }
    }
  }
  /** Clears the checkouts a directory move or deletion affects: it
   * waits for no other local Git operation and hangs up their terminals.
   * A deletion stops everything else started from them too;
   * a move refuses with a transient `busy`, before any file changes, while
   * anything else started from them still runs. From then on nothing starts in
   * them and no file tool writes there, until the caller says that the change
   * is done (the answer). */
  private async clearForDirectoryChange(affected: Bench[], reason: StopReason, step: string, change: "move" | "deletion"): Promise<() => void> {
    const busy = () => new WorkspaceError("busy", `A local process must finish before the checkout's directory can be ${change === "move" ? "moved" : "deleted"}`, true);
    if (affected.some((b) => this.queues.has(b.repo))) throw busy();
    const done = this.gate.tryAlone(affected.map((b) => b.config.id));
    if (!done) throw busy();
    try {
      const live = affected.filter((b) => this.store.hasUnsettledRun(b.config.id));
      if (!live.length) return done;
      const everything = change === "deletion";
      if (!everything) for (const b of live) if ((await this.liveRuns(b)).others.length) throw busy();
      if (!(await this.hangUpTerminals(live, reason, step, everything)) || affected.some((b) => this.queues.has(b.repo) || this.store.hasUnsettledRun(b.config.id))) throw busy();
      return done;
    } catch (error) {
      done();
      throw error;
    }
  }
  /** Rebind a linked checkout to the path it now has: the common repository's
   * worktree record (`git worktree repair`) and the manifest (slug layout). */
  private async rebindCheckout(b: Bench, cwd: string) {
    const workTree = path.resolve(this.config.workspaceRoot ?? this.config.root);
    const segments = path.relative(workTree, cwd).split(path.sep);
    if (segments[0] !== "projects" || segments.length < 3 || segments.slice(2).join("/") !== b.config.branch)
      throw new WorkspaceError("invalid_state", `Checkout ${cwd} does not follow the projects/<slug>/<branch> layout`);
    // Another repository there (`git clone`) is somebody's own, and Git would refuse to repair it.
    const pointer = await fs.lstat(path.join(cwd, ".git")).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (b.state.initialized && b.state.blocked?.code !== "archived" && pointer?.isFile())
      await git(b.repo, ["worktree", "repair", cwd]);
    const { namespace, projectName, ...rest } = b.config;
    const remoteUrl = rest.remoteUrl ?? (namespace && projectName ? `https://github.com/${namespace}/${projectName}.git` : undefined);
    b.config = ApprovedWorkbench.parse({ ...rest, slug: segments[1], cwd, ...(remoteUrl ? { remoteUrl } : {}) });
    this.saveManifest(b);
  }
  /** What became of a conversation's file write, by its ID (`fileWriteOutcome`). */
  async fileWriteResult(identity: WorkspaceIdentity, input: { id: string }) {
    WorkspaceFileWriteLookup.parse({ method: "fileWriteResult", ...input });
    const b = await this.bench(identity);
    // After every write that came before.
    return this.action(() => this.gate.alone(b.config.id, () => fileWriteOutcome(path.join(b.directory, `product-${sha256(input.id)}.json`), identity)));
  }
  /** A file tool's write (`writeFileOnce`): of a file of the checkout, or of any path of the host. */
  async fileWrite(identity: WorkspaceIdentity, raw: WorkspaceFileWrite, allowBlockedConflict = false) {
    // Refused with its reason before the input is parsed, host path or not.
    if (typeof raw?.path === "string") refuseRetiredPortableRoot(raw.path, !raw.hostPath);
    const request = WorkspaceFileWrite.parse(raw);
    const b = await this.bench(identity);
    if (request.hostPath) await this.ensureSessionMemory(identity);
    return this.beside(b, async () => {
      const file = request.hostPath ? this.resolveHostPath(request.path) : path.join(b.config.cwd, request.path);
      const result = await writeFileOnce({
        receipt: path.join(b.directory, `product-${sha256(request.id)}.json`), request, userId: identity.userId, sessionId: identity.sessionId,
        target: { file, label: request.path, checkout: request.hostPath ? null : b.config.cwd },
        admit: () => {
          // A remediation writes on through the conflict it resolves.
          if (b.state.blocked && !(allowBlockedConflict && WORKBENCH_CONFLICT_CODES.has(b.state.blocked.code))) throw new WorkspaceError(b.state.blocked.code, b.state.blocked.message);
          if (!b.state.initialized) throw new WorkspaceError("uninitialized", "Hydrate this workspace before writing files");
        },
      });
      // The worker's own file tools' writes are synchronized at once: no
      // quiet period.
      const written = this.workspacePath(file);
      if (written) this.sync()?.wrote([written]);
      return result;
    });
  }
  /** `repeatable`: an action whose every step may run again, so running it
   * twice has the effect of running it once (a user's destructive reset). An
   * interrupted one, whose receipt is still pending when its request comes
   * again (the relay delivers it anew after a worker restart), is carried out
   * again instead of being reported as unknown. */
  private async productAction<T>(b: Bench, id: string, input: unknown, action: () => Promise<T>, prepare?:()=>Promise<void>, options: { repeatable?: boolean } = {}): Promise<T> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id)) throw new WorkspaceError("invalid_input", "Invalid product action ID");
    const binding = (input as { method?: string; sessionId?: string });
    // Pull, commit and push keep definite refusals in their receipt. Pull and
    // session-bound (durable Git page) commit/push also bind the receipt to
    // the conversation and record preflight refusals, so inspection can prove
    // what happened without executing anything.
    const recordsOutcome = binding.method === "pull" || binding.method === "commit" || binding.method === "push";
    const bound = binding.method === "pull" || (recordsOutcome && typeof binding.sessionId === "string");
    const receiptBinding = bound ? { method: binding.method, sessionId: binding.sessionId } : {};
    const hash = sha256(canonicalJson(input));
    const file = path.join(b.directory, `product-${sha256(id)}.json`);
    const previous = await readRegular(file, 1024*1024).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (previous) {
      const receipt = JSON.parse(previous.toString());
      if (receipt.hash !== hash) throw new WorkspaceError("operation_payload_mismatch", "Action ID already bound to different input");
      if (receipt.state === "completed") return receipt.result;
      if (receipt.state === "failed" && recordsOutcome) throw new WorkspaceError(receipt.error.code, receipt.error.message, true);
      if (!(receipt.state === "pending" && options.repeatable))
        throw new WorkspaceError("product_action_unknown", "Inspect the original product action; its outcome is not yet proven");
    }
    // Read-only preconditions precede admission, so a busy request can safely
    // reuse its public request ID when no effect has been admitted.
    try { await prepare?.(); } catch(error) {
      if (bound) {
        const failure = error instanceof WorkspaceError
          ? { code: error.code, message: error.message }
          : binding.method === "pull"
            ? { code: "pull_preflight_failed", message: "Pull preflight failed; inspect worker availability and retry with a new request" }
            : { code: `${binding.method}_preflight_failed`, message: "Preflight failed; inspect worker availability and retry with a new request" };
        await durableJson(file, { id, hash, state: "failed", error: failure, ...receiptBinding });
        throw new WorkspaceError(failure.code, failure.message, true);
      }
      if(error instanceof WorkspaceError)throw new WorkspaceError(error.code,error.message,true);
      throw error;
    }
    await durableJson(file, { id, hash, state: "pending", ...receiptBinding });
    let result: T;
    try {
      result = await action();
    } catch (error) {
      // A commit or push refused before its effect (files differed from the
      // review, GitHub rejected the push) is as definite as a preflight
      // refusal. Anything else may have half-happened and stays unknown.
      if ((binding.method === "commit" || binding.method === "push") && error instanceof WorkspaceError && error.rejectedBeforeAdmission)
        await durableJson(file, { id, hash, state: "failed", error: { code: error.code, message: error.message }, ...receiptBinding });
      throw error;
    }
    await durableJson(file, { id, hash, state: "completed", result, ...receiptBinding });
    return result;
  }
  private validateGithubRemote(remote: { url: string; token: string; branch: string }) {
    const url = new URL(remote.url);
    if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(url.pathname) || !remote.token || remote.token.length > 8192)
      throw new WorkspaceError("invalid_remote", "Expected an authorized GitHub repository");
    BranchName.parse(remote.branch);
  }
  /** A Pull's or Push's remote: a GitHub repository with the user's
   * token, an SSH remote with its r5d key and pinned host keys, or an HTTPS
   * remote with the project's username and token (or none). */
  private validateRemote(remote: RemoteTransport) {
    if (remote.https !== undefined) {
      if (remote.token !== undefined || remote.ssh !== undefined) throw new WorkspaceError("invalid_remote", "A remote has one credential");
      validateHttpsTransport(remote.url, remote.https);
      BranchName.parse(remote.branch);
      return;
    }
    if (remote.ssh !== undefined) {
      if (remote.token !== undefined) throw new WorkspaceError("invalid_remote", "A remote has one credential");
      validateSshTransport(remote.url, remote.ssh);
      BranchName.parse(remote.branch);
      return;
    }
    this.validateGithubRemote({ url: remote.url, token: remote.token ?? "", branch: remote.branch });
  }
  /** One transfer against a Pull's or Push's remote with its credential: the
   * GitHub token in a private header, the SSH key in a private file for
   * this command only, or the HTTPS remote's credential in a private header
   * for its origin only. */
  private remoteTransfer(b: Bench, remote: RemoteTransport, args: string[]) {
    if (remote.https !== undefined)
      return gitTransportResult(b.repo, ["-c", "protocol.https.allow=always", ...args], null, { env: httpsTransportEnvironment(remote.url, remote.https), timeoutMs: HTTPS_TRANSFER_TIMEOUT_MS });
    if (remote.ssh)
      return withSshTransport(b.directory, remote.url, remote.ssh, (env) =>
        gitTransportResult(b.repo, ["-c", "protocol.ssh.allow=always", ...args], null, { env, timeoutMs: SSH_TRANSFER_TIMEOUT_MS }));
    return gitTransportResult(b.repo, ["-c", "protocol.https.allow=always", ...args], { token: remote.token! });
  }
  async commit(identity: WorkspaceIdentity, input: { id: string; expectedHead?: string; expectedTreeHash?: string; message: string; sessionId?: string }) {
    const b = await this.bench(identity);
    if (input.sessionId !== undefined && input.sessionId !== identity.sessionId) throw new WorkspaceError("invalid_input", "The commit belongs to another conversation", true);
    if (!input.message.trim() || input.message.length>10000) throw new WorkspaceError("invalid_input", "Commit message is required", true);
    const fingerprint = { method: "commit", message: input.message,
      ...(input.expectedHead !== undefined ? { expectedHead: input.expectedHead } : {}),
      ...(input.expectedTreeHash !== undefined ? { expectedTreeHash: input.expectedTreeHash } : {}),
      // Durable Git page commits bind their receipt to the conversation.
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    };
    let message = input.message;
    return this.changing(b, () => this.productAction(b,input.id,fingerprint,async()=>{
      if (this.inWorkspace(b)) {
        const result = await this.commitInnerIdle(b, identity, message, input.expectedTreeHash);
        return {...result,treeHash:(await git(b.repo,["rev-parse",`${result.head}^{tree}`])).toString().trim()};
      }
      // A workbench of the layout before linked checkouts publishes its
      // canonical branch with the commit.
      const result = await this.publishIdle(b, identity, message, false, true);
      // Explicit Commit all updates terminal Git too; ordinary publication
      // preserves the user's staging. Retain the complete previous metadata.
      const metadata=path.join(b.config.cwd,".git");
      await noSymlinkAncestors(metadata);
      const retained=path.join(b.directory,`commit-retained-${randomUUID()}`);
      await fs.mkdir(retained,{mode:0o700});
      await fs.rename(metadata,path.join(retained,"git"));
      await this.installGitPolicy(b,result.head);
      return {...result,treeHash:(await git(b.repo,["rev-parse",`${result.head}^{tree}`])).toString().trim()};
    },async()=>{
      await this.assertAvailable(b);
      await this.projectGitEnvironment(b);
      // Resolve only before a fresh admission. Receipt replay keeps its original
      // fingerprint and result even if the account preference has since changed.
      message = appendGitCoAuthor(input.message, await this.options.resolveGitCoAuthor?.(b.config.userId, b.config.repositoryId) ?? null);
      if(input.expectedHead!==undefined && (input.expectedTreeHash ? (await this.innerHead(b)) !== input.expectedHead : !(await this.headMatches(b,input.expectedHead)))) throw new WorkspaceError("conflict","Workbench head changed",true);
      const gitDirectory = this.inWorkspace(b) && b.state.initialized ? await this.linkedGitDirectory(b) : null;
      if (gitDirectory) await refuseGitLfsCommit(b.config.cwd, gitDirectory);
      if(input.expectedTreeHash && !(await this.asReviewed(b, input.expectedTreeHash)))
        throw new WorkspaceError("conflict","Worker files differ from the reviewed server snapshot; synchronize and refresh before committing",true);
    }));
  }
  /** Inspect only durable evidence. Never fetch, merge, or publish on lookup. */
  async pullResult(identity: WorkspaceIdentity, input: { id: string }) {
    const b = await this.bench(identity, new Set(), true);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(input.id)) throw new WorkspaceError("invalid_input", "Invalid product action ID");
    return this.serial(b, async () => {
      const bytes = await readRegular(path.join(b.directory, `product-${sha256(input.id)}.json`), 1024*1024).catch(error => {
        if (error.code === "ENOENT") throw new WorkspaceError("not_found", "No Pull receipt exists on this worker");
        throw error;
      });
      const receipt = JSON.parse(bytes.toString());
      // Pull admission records this binding before it can touch the checkout.
      if (receipt.method !== "pull" || receipt.sessionId !== identity.sessionId)
        throw new WorkspaceError("operation_payload_mismatch", "Pull belongs to another operation or conversation");
      if (receipt.state === "failed") return { state: "failed" as const, result: null, error: receipt.error as { code: string; message: string } };
      return receipt.state === "completed" ? { state: "completed" as const, result: receipt.result as { head: string; previousHead: string; unchanged: boolean } } : { state: "unknown" as const, result: null };
    });
  }
  /** Inspect a durable commit/push receipt without executing anything. Commit
   * inspections also report the checkout's HEAD, its parent and tree, so an
   * interrupted commit can be proven created or not created. */
  async gitReceipt(identity: WorkspaceIdentity, input: { receiptId: string; operation: string }) {
    const b = await this.bench(identity, new Set(), true);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(input.receiptId) || (input.operation !== "commit" && input.operation !== "push"))
      throw new WorkspaceError("invalid_input", "Invalid Git receipt lookup");
    return this.serial(b, async () => {
      const evidence = input.operation === "commit" ? await this.commitEvidence(b) : null;
      const bytes = await readRegular(path.join(b.directory, `product-${sha256(input.receiptId)}.json`), 1024*1024).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!bytes) return { state: "missing" as const, result: null, error: null, evidence };
      const receipt = JSON.parse(bytes.toString());
      if (receipt.method !== input.operation || receipt.sessionId !== identity.sessionId)
        throw new WorkspaceError("operation_payload_mismatch", "The receipt belongs to another operation or conversation");
      if (receipt.state === "completed") return { state: "completed" as const, result: receipt.result as { head: string }, error: null, evidence };
      if (receipt.state === "failed") return { state: "failed" as const, result: null, error: receipt.error as { code: string; message: string }, evidence };
      return { state: "unknown" as const, result: null, error: null, evidence };
    });
  }
  private async commitEvidence(b: Bench) {
    if (!this.inWorkspace(b) || !b.state.initialized) return null;
    try {
      const head = await this.innerHead(b);
      if (!head) return { head: null, parent: null, tree: null };
      const parent = await gitResult(b.config.cwd, ["rev-parse", "--verify", "--quiet", `${head}^`]);
      const tree = (await git(b.config.cwd, ["rev-parse", `${head}^{tree}`])).toString("utf8").trim();
      return { head, parent: parent.code === 0 ? parent.stdout.toString("utf8").trim() : null, tree };
    } catch {
      return null;
    }
  }
  async pull(identity: WorkspaceIdentity, input: { id: string; expectedHead?: string; remote: RemoteTransport }) {
    const b = await this.bench(identity);
    try { this.validateRemote(input.remote); }
    catch { throw new WorkspaceError("invalid_remote", "Configure the project's remote and branch before pulling", true); }
    if (!this.isOrigin(b, input.remote.url) || !this.inWorkspace(b) || b.config.rootProfile === "account" || input.remote.branch !== b.config.branch)
      throw new WorkspaceError("invalid_remote", "Pull requires the project's remote and selected project branch", true);
    const fingerprint = { method: "pull", sessionId: identity.sessionId, expectedHead: input.expectedHead ?? null, url: input.remote.url, branch: input.remote.branch };
    let previousHead = "", target = "";
    // The shared project repository's queue is held throughout preflight,
    // integration and the history publication.
    return this.changing(b, () => this.productAction(b, input.id, fingerprint, async () => {
      const head = await integratePull(b.config.cwd, b.config.branch, previousHead, target);
      // Local HEAD is authoritative for this explicit action, including no-op
      // pulls: do not let background mirror adoption substitute another head.
      b.state.mirroredHead = null;
      await this.save(b);
      // The history goes out through the history scope; the engine takes the
      // files the merge wrote, as after any Git write in a checkout.
      await this.mirrorInnerIdle(b, identity, undefined, { alone: true });
      if ((await this.innerHead(b)) !== head) throw new WorkspaceError("product_action_unknown", "Project HEAD changed during Pull publication; inspect the original action");
      // Do not claim a clean completed Pull if the checkout changed meanwhile.
      await inspectPullCheckout(b.config.cwd, b.config.branch, head);
      return { head, previousHead, unchanged: head === previousHead };
    }, async () => {
      await this.assertAvailable(b);
      if (!b.state.initialized) throw new WorkspaceError("not_initialized", "Hydrate this project before pulling");
      for (const sibling of this.benches.values()) {
        if (sibling.repo !== b.repo) continue;
        // Open terminals do not hold a Pull: like a fast-forward in
        // a terminal of your own, their shells see the new files. Commands
        // and agents still running in the project do.
        if (this.store.hasUnsettledRun(sibling.config.id) && (await this.liveRuns(sibling)).others.length)
          throw new WorkspaceError("pull_busy", "Wait for this project's running commands and agents on this worker to finish, or stop them, before pulling; open Shell terminals do not block a Pull");
      }
      previousHead = await inspectPullCheckout(b.config.cwd, b.config.branch, input.expectedHead);
      let fetched: { code: number; stderr: Buffer };
      try {
        fetched = await this.remoteTransfer(b, input.remote, ["fetch", "--no-tags", "--no-recurse-submodules", "--", input.remote.url, `refs/heads/${input.remote.branch}`]);
      } catch { throw new WorkspaceError("pull_remote_failed", "Could not fetch the selected branch from the remote; check that it exists and the remote is reachable"); }
      if (fetched.code !== 0) {
        // The SSH host presented another key than the pinned one.
        if (input.remote.ssh && hostKeyChanged(fetched.stderr.toString("utf8")))
          throw new WorkspaceError("pull_host_key_changed", "The remote host's SSH key does not match the pinned one");
        // The HTTPS host's certificate could not be verified.
        if (input.remote.https !== undefined && tlsFailed(fetched.stderr.toString("utf8")))
          throw new WorkspaceError("pull_tls_failed", "The remote host's TLS certificate could not be verified");
        throw new WorkspaceError("pull_remote_failed", "Could not fetch the selected branch from the remote; check that it exists and the remote is reachable");
      }
      target = GitOid.parse((await git(b.repo, ["rev-parse", "FETCH_HEAD"])).toString().trim());
      // The remote holds this head whether or not it integrates, as after `git pull`.
      await this.recordOriginHead(b, input.remote.url, input.remote.branch, target);
      await inspectPullCheckout(b.config.cwd, b.config.branch, previousHead);
      await checkPullAncestry(b.config.cwd, previousHead, target);
    }));
  }
  async push(identity: WorkspaceIdentity, input: { id: string; expectedHead?: string; sessionId?: string; remote: RemoteTransport & { expectedHead?: string|null } }) {
    const b = await this.bench(identity);
    if (input.sessionId !== undefined && input.sessionId !== identity.sessionId) throw new WorkspaceError("invalid_input", "The push belongs to another conversation", true);
    // Absent optional fields are omitted (canonical JSON has no undefined), so
    // fingerprints of receipts written by earlier versions stay identical.
    const fingerprint = { method: "push", url: input.remote.url, branch: input.remote.branch,
      ...(input.expectedHead !== undefined ? { expectedHead: input.expectedHead } : {}),
      ...(input.remote.expectedHead !== undefined ? { expectedRemoteHead: input.remote.expectedHead } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}) };
    return this.serial(b,()=>this.productAction(b,input.id,fingerprint,async()=>{
      // A project checkout pushes its own history; a legacy workbench pushes its canonical head.
      const head = this.inWorkspace(b) ? await this.innerHead(b) : b.state.head;
      if (!head) throw new WorkspaceError("conflict", "The checkout has no commit to push", true);
      if(input.remote.expectedHead) {
        if (!GitOid.safeParse(input.remote.expectedHead).success) throw new WorkspaceError("invalid_input", "Invalid expected remote head", true);
        // A lease alone can force a rewind. Require ancestry before using its atomic remote CAS.
        if ((await gitResult(b.repo, ["merge-base", "--is-ancestor", input.remote.expectedHead, head])).code !== 0)
          throw new WorkspaceError("push_diverged", "The remote branch has commits this checkout does not have", true);
      }
      const ref = `refs/heads/${input.remote.branch}`;
      const pushed = await this.remoteTransfer(b, input.remote, ["push","--porcelain",...(input.remote.expectedHead!==undefined?[`--force-with-lease=${ref}:${input.remote.expectedHead??""}`]:[]),"--",input.remote.url,`${head}:${ref}`]);
      // Only proven refusals are definite; an interrupted transfer stays unknown
      // so its outcome is reconciled from the remote ref, never pushed again blindly.
      const outcome = classifyPushOutcome({ code: pushed.code, stdout: pushed.stdout.toString("utf8"), stderr: pushed.stderr.toString("utf8") }, ref);
      if (outcome.kind === "failed") throw new WorkspaceError(outcome.code, outcome.message, true);
      if (outcome.kind === "uncertain") throw new WorkspaceError("push_unconfirmed", "The push outcome is not proven; inspect the remote branch before retrying");
      // The remote now holds `head` for this branch; show it as a shell push would.
      await this.recordOriginHead(b, input.remote.url, input.remote.branch, head);
      return {head,pushed:true};
    },async()=>{
      try { this.validateRemote(input.remote); }
      catch { throw new WorkspaceError("invalid_remote", "Configure the project's remote before pushing", true); }
      await this.assertAvailable(b);
      if(input.expectedHead!==undefined&&(this.inWorkspace(b) ? (await this.innerHead(b)) !== input.expectedHead : !(await this.headMatches(b,input.expectedHead)))) throw new WorkspaceError("conflict","Workbench head changed");
    }));
  }
  /** Resets a project checkout to the server's published state. Both kinds
   * hold the checkout's queue; on the account workspace the engine leaves
   * the directory alone while it is deleted and copied afresh (`freeze`), so
   * no cycle sees the checkout half gone.
   *
   * - `retain: false` is a user's reset (`r5dctl workspace reset`,
   *   `r5d-worker start --initial-sync reset`). It is destructive on purpose,
   *   like `rm -rf` on the checkout followed by a fresh copy of what the
   *   server has, whatever the files' names: changes the server does not
   *   have yet and what the worker never synchronizes (what the project's
   *   ignore rules exclude, submodules) are deleted, and nothing of the old
   *   checkout is kept. Its receipt says what it lost (`losses`).
   * - `retain: true` is hydration recovery (`r5dctl workspace
   *   recover-hydration`). It keeps the complete old tree under
   *   `reset-retained-<id>/source` with a `recovery.json` first. */
  async reset(identity: WorkspaceIdentity, input: { id: string; expectedHead?: string|null; retain: boolean }) {
    if (typeof input.retain !== "boolean") throw new WorkspaceError("invalid_input", "A reset states whether it keeps a copy of the checkout (retain)", true);
    const b=await this.bench(identity);
    return input.retain ? this.retainedReset(b, identity, input) : this.destructiveReset(b, identity, input);
  }
  private retainedReset(b: Bench, identity: WorkspaceIdentity, input: { id: string; expectedHead?: string|null }) {
    // On the account workspace the checkout's fresh copy is the snapshot's
    // files, installed around them.
    const inWorkspace = this.inWorkspace(b);
    // A caller that states no expected head still needs a lossless receipt
    // payload: an omitted head is recorded as no precondition, not as undefined.
    return this.changing(b,()=>this.productAction(b,input.id,{method:"reset",expectedHead:input.expectedHead??null,retain:true},async()=>{
      await this.assertAvailable(b,true);
      if(input.expectedHead!==undefined&&input.expectedHead!==b.state.head) throw new WorkspaceError("conflict","Workbench base changed before reset");
      if(b.state.blocked?.code==="archived") throw new WorkspaceError("archived","A deleted branch cannot be reset");
      const storage=await this.storage(b, identity);
      if(b.state.blocked?.operationId) {
        const receipt=await storage.read<{state:string;result:{head?:string}|null}>({method:"operation.get",lookupId:b.state.blocked.operationId});
        if(receipt.state!=="completed"||(b.state.blocked.commit&&receipt.result?.head!==b.state.blocked.commit)) throw new WorkspaceError("publication_unknown","Reconcile the original publication before resetting");
      }
      const canonical=await storage.read<{head:string|null}>({method:"repository.get",repositoryId:b.config.repositoryId,branch:b.config.branch}).catch(error=>{
        if(inWorkspace&&error instanceof WorkspaceError&&error.code==="not_found")return {head:null};
        throw error;
      });
      if(!canonical.head&&!inWorkspace)throw new WorkspaceError("empty_repository","No canonical source exists to restore");
      const retained=path.join(b.directory,`reset-retained-${randomUUID()}`);
      await fs.mkdir(retained,{mode:0o700});
      await durableJson(path.join(retained,"recovery.json"),{workbench:b.config,previousState:b.state,resetId:input.id,targetHead:canonical.head});
      b.state.blocked={code:"reset_incomplete",message:"Reset source retained; complete hydration after inspection"};
      await this.save(b);
      // The engine leaves the directory alone from here until its files are
      // back (and, after a restart, while the block stays: `syncFrozen`), so
      // the move never publishes them as deleted.
      const sync = inWorkspace ? this.engine() : null, root = sync ? this.workspaceRelative(b) : null;
      const thaw = sync && root ? await sync.freeze(root) : null;
      try {
        await noSymlinkAncestors(b.config.cwd);
        if (this.linkedWorkbench(b)) {
          await fs.cp(b.config.cwd, path.join(retained, "source"), { recursive: true, dereference: false, verbatimSymlinks: true, filter: source => path.basename(source) !== ".git" });
          await git(b.repo, ["worktree", "remove", "--force", b.config.cwd]);
          await git(b.repo, ["branch", "-D", b.config.branch]);
        } else await fs.rename(b.config.cwd,path.join(retained,"source"));
        await fs.mkdir(b.config.cwd,{mode:0o700});
        // The snapshot's files come back before the block clears.
        if (sync && root) await sync.restoreDirectory(root);
        b.state.initialized=false;b.state.head=null;b.state.blocked=null;b.state.mirroredHead=null;
        await this.save(b);
      } finally {
        thaw?.();
      }
      const result=inWorkspace?await this.hydrateLinkedIdle(b, identity, { ...(this.options.checkoutHints?.(b.config.id) ?? {}), restored: true }):await this.hydrateIdle(b, identity);
      return {...result,reset:true,retained:true};
    },async()=>{
      if (b.config.rootProfile !== "project") throw new WorkspaceError("invalid_input", "Only a project checkout can be reset");
      // A checkout whose destructive reset began has nothing left to keep.
      if (b.state.blocked?.code === RESET_UNFINISHED_CODE)
        throw new WorkspaceError(RESET_UNFINISHED_CODE, "This checkout's reset began deleting it, so nothing is left to keep; the worker finishes that reset by itself", true);
      // Its fresh copy comes from the current snapshot, which must list it.
      if (inWorkspace) await this.assertListed(b, this.engine());
    }));
  }
  /** The commit point is the `reset_unfinished` block, saved before the first
   * deletion: every refusal precedes it and is definite, and every step after
   * it can be repeated. A reset that stops after it (the worker was killed, a
   * file could not be deleted, the server could not be reached) is finished
   * by `finishReset`: when the checkout is next used, when its checkouts'
   * history is next synchronized, when the worker starts, or when the reset
   * runs again. */
  private destructiveReset(b: Bench, identity: WorkspaceIdentity, input: { id: string; expectedHead?: string|null }) {
    return this.changing(b, () => this.productAction(b, input.id, { method: "reset", expectedHead: input.expectedHead ?? null, retain: false }, async () =>
      ({ ...(await this.resetCheckoutIdle(b, identity, input.id)), reset: true, retained: false }), async () => {
      if (b.config.rootProfile !== "project") throw new WorkspaceError("invalid_input", "Only a project checkout can be reset");
      if (b.state.blocked?.code === "archived") throw new WorkspaceError("archived", "A deleted branch cannot be reset");
      if (input.expectedHead !== undefined && input.expectedHead !== b.state.head) throw new WorkspaceError("conflict", "Workbench base changed before reset");
      // Its fresh copy comes from the current snapshot, which must list it.
      const inWorkspace = this.inWorkspace(b);
      if (inWorkspace) await this.assertListed(b, this.engine());
      // A checkout this worker keeps for no conversation of its branch
      // reaches storage through the history scope.
      const history = inWorkspace ? await this.history(b, identity) : null;
      const storage = history?.storage ?? (await this.storage(b, identity));
      // A block that names an operation settles from that operation's
      // receipt; an unfinished reset names its own, and this reset finishes it.
      const blocked = b.state.blocked;
      if (blocked?.operationId && blocked.code !== RESET_UNFINISHED_CODE) {
        const receipt = await storage.read<{ state: string; result: { head?: string } | null }>({ method: "operation.get", lookupId: blocked.operationId }).catch((error) => {
          if (error instanceof WorkspaceError && error.code === "not_found") return null;
          throw error;
        });
        if (receipt?.state !== "completed" || (blocked.commit && receipt.result?.head !== blocked.commit))
          throw new WorkspaceError(blocked.code, `Settle this checkout's block before resetting it: ${blocked.message}`);
      }
      // The fresh copy must exist before anything is deleted, and be one this
      // disk can hold.
      if (history) await refuseUnheldNames(b, (await this.linkedInstallSource(b, history)).visible);
      else {
        const canonical = await storage.read<{ head: string | null }>({ method: "repository.get", repositoryId: b.config.repositoryId, branch: b.config.branch });
        if (!canonical.head) throw new WorkspaceError("empty_repository", "No canonical source exists to restore");
      }
    }, { repeatable: true }));
  }
  /** The reset's commit point, repeated by every attempt: the checkout is
   * recorded as not set up and blocked until its fresh copy is installed.
   * Until then the engine leaves the directory as the snapshot holds it
   * (`syncFrozen`), never publishing what the reset deletes. The block names
   * the reset's receipt (`operationId`) when it has one. The caller holds
   * the checkout's queue. */
  private async markResetUnfinished(b: Bench, operationId?: string) {
    b.state.blocked = { code: RESET_UNFINISHED_CODE, message: RESET_UNFINISHED_MESSAGE, ...(operationId ? { operationId } : {}) };
    b.state.initialized = false;
    b.state.head = null;
    b.state.mirroredHead = null;
    delete b.state.publishedMetadata;
    delete b.state.mirrorAdoption;
    await this.save(b);
  }
  /** The checkout's directory relative to the workspace root, or null when it
   * is not beneath it. */
  private workspaceRelative(b: Bench): string | null {
    return this.workspacePath(b.config.cwd) || null;
  }
  /** An absolute path relative to the workspace root (`""` for the root),
   * or null outside it. */
  private workspacePath(absolute: string): string | null {
    const workTree = this.config.workspaceRoot;
    if (!workTree) return null;
    const relative = path.relative(workTree, absolute);
    return !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : null;
  }
  /** Deletes the checkout and installs it afresh: on the account workspace
   * its files as the current snapshot holds them, with the checkout
   * installed around them at its branch head. The caller holds the
   * checkout's queue, and the checkout is blocked `reset_unfinished`; the
   * block is cleared only once the copy is complete. A failure keeps the
   * block, naming what stopped it, for the next attempt. `id` is the receipt
   * of the reset this attempt carries out; without one it finishes the reset
   * an earlier attempt began. */
  private async resetCheckoutIdle(b: Bench, identity: WorkspaceIdentity, id?: string): Promise<{ head: string; losses?: ResetLosses }> {
    // The reset an earlier attempt began and this one finishes.
    const earlier = b.state.blocked?.code === RESET_UNFINISHED_CODE ? b.state.blocked.operationId : undefined;
    const operationId = id ?? earlier;
    // On the account workspace the engine leaves the checkout directory
    // alone from before its deletion until its fresh copy is in (once no
    // cycle runs), and after a restart for as long as the reset stays
    // unfinished (`syncFrozen`): what the reset deletes is never published
    // as deleted.
    const sync = this.inWorkspace(b) ? this.engine() : null, root = sync ? this.workspaceRelative(b) : null;
    const thaw = sync && root ? await sync.freeze(root) : null;
    try {
      return await this.resetCheckoutFrozen(b, identity, operationId, earlier, id);
    } finally {
      thaw?.();
    }
  }
  private async resetCheckoutFrozen(b: Bench, identity: WorkspaceIdentity, operationId: string | undefined, earlier: string | undefined, id?: string): Promise<{ head: string; losses?: ResetLosses }> {
    // What the reset loses, read before anything is deleted, by the attempt
    // that deletes it: after an earlier attempt that began deleting the
    // checkout, nothing is left to compare. Its receipt reports it.
    const losses = b.state.blocked?.code === RESET_UNFINISHED_CODE ? undefined : await this.resetLosses(b);
    // A failure before the commit point is saved has deleted nothing.
    await this.markResetUnfinished(b, operationId);
    let head: string;
    try {
      // The worker finishes a reset by itself (no `id`): one that was left to
      // it had no check yet that a fresh copy exists, and what the checkout
      // holds stays until there is one.
      if (id === undefined && this.inWorkspace(b)) {
        await this.assertListed(b, this.engine());
        await this.linkedInstallSource(b, await this.history(b, identity));
      }
      await this.removeCheckout(b);
      if (this.inWorkspace(b)) {
        // The checkout's files come back first, as the current snapshot
        // holds them, and the checkout is installed around them: only one
        // the snapshot lists (its directory stays frozen, so the engine
        // never delivers it meanwhile; the reset writes it itself).
        const sync = this.engine();
        await this.assertListed(b, sync);
        const history = await this.history(b, identity);
        const source = await this.linkedInstallSource(b, history);
        const root = this.workspaceRelative(b);
        if (root) await sync.restoreDirectory(root);
        await this.installLinkedWorktree(b, source.visible);
        await this.configureLinkedRemote(b);
        await this.settleInstalledIndex(b, history.gitProtocol);
        head = source.mirror ?? source.visible;
        b.state.initialized = true;
        b.state.head = head;
        b.state.mirroredHead = source.mirror;
      } else head = (await this.hydrateIdle(b, identity, true)).head;
      b.state.blocked = null;
      await this.save(b);
    } catch (error) {
      // The files are back, and the branch can have no checkout here since a
      // name in it changed: nothing is left to finish.
      if (error instanceof WorkspaceError && error.code === UNHELD_NAMES_CODE) {
        b.state.blocked = null;
        await this.save(b);
        throw error;
      }
      const message = `${RESET_UNFINISHED_MESSAGE} Its last attempt stopped at ${this.resetFailure(b, error)}; once that is fixed, the next attempt finishes it.`;
      b.state.blocked = { code: RESET_UNFINISHED_CODE, message, ...(operationId ? { operationId } : {}) };
      await this.save(b).catch(() => undefined);
      throw new WorkspaceError(RESET_UNFINISHED_CODE, message);
    }
    // The earlier reset is done too: its receipt says so, and a request for
    // it that comes again returns this result rather than resetting again.
    // Should that record fail, such a request only resets once more.
    if (earlier && earlier !== id) await this.completePendingReceipt(b, earlier, { head, reset: true, retained: false }).catch(() => undefined);
    return { head, ...(losses ? { losses } : {}) };
  }
  /** What a reset of the checkout loses (`WorkspaceSync.resetLosses`), on
   * the account workspace; undefined elsewhere, or when it cannot be read:
   * the reset goes ahead, and its receipt says nothing of it. */
  private async resetLosses(b: Bench): Promise<ResetLosses | undefined> {
    const root = this.inWorkspace(b) ? this.workspaceRelative(b) : null;
    if (!root) return undefined;
    try {
      return await this.engine().resetLosses(root);
    } catch {
      return undefined;
    }
  }
  /** Records a product action that another attempt carried out as completed,
   * when its receipt is still pending. */
  private async completePendingReceipt(b: Bench, id: string, result: unknown) {
    const file = path.join(b.directory, `product-${sha256(id)}.json`);
    const bytes = await readRegular(file, 1024 * 1024).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!bytes) return;
    const receipt = JSON.parse(bytes.toString());
    if (receipt.id === id && receipt.state === "pending") await durableJson(file, { ...receipt, state: "completed", result });
  }
  /** What stopped a reset, for its block: a refusal's code and reason, or a
   * file system error's code and the path it names inside the checkout; on
   * Windows, the file that another program has open. */
  private resetFailure(b: Bench, error: unknown): string {
    if (error instanceof WorkspaceError) return `${error.code} (${error.message})`.slice(0, 600);
    const failure = error as NodeJS.ErrnoException | undefined;
    const relative = typeof failure?.path === "string" ? path.relative(b.config.cwd, failure.path) : null;
    const inside = relative === null || relative.startsWith("..") || path.isAbsolute(relative) ? null : relative || "the checkout directory";
    if (inside && failure?.code === "EBUSY" && heldByProgram(error)) return `${inside}, which another program on this computer has open`.slice(0, 600);
    const where = inside ? ` on ${inside}` : "";
    return `${typeof failure?.code === "string" ? failure.code : "an unexpected error"}${where}`.slice(0, 600);
  }
  /** Deletes a project checkout's directory with everything in it, ignored
   * files and nested repositories included, as `rm -rf` does: a symlink is
   * removed, never followed. A linked checkout's Git registration and branch
   * ref go with it. Every step can be repeated; an empty directory is left. */
  private async removeCheckout(b: Bench) {
    // A symlinked ancestor would delete somewhere else; a missing one leaves nothing to delete.
    const present = await noSymlinkAncestors(path.dirname(b.config.cwd)).then(() => true, (error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    });
    // Windows keeps a directory some process works in: an empty one is as good.
    if (present)
      await removeTree(b.config.cwd).catch(async (error: unknown) => {
        if (!heldByProgram(error) || (await holdsFiles(b.config.cwd))) throw error;
      });
    if (this.linkedWorkbench(b)) await this.forgetLinkedCheckout(b);
    await fs.mkdir(b.config.cwd, { recursive: true, mode: 0o700 });
  }
  /** A linked checkout's Git metadata in its project's repository, once its
   * files are gone: the administrative directory of its worktree (only this
   * checkout's, never another branch's that is merely missing), its branch
   * and its mirror ref. A deleted branch's settings (`branch.<name>`, such as
   * its upstream) go too; a reset keeps them for the branch it installs
   * again. Every step can be repeated. */
  private async forgetLinkedCheckout(b: Bench, deleted = false) {
    for (const registration of await this.linkedRegistrations(b)) await removeDirectory(registration, { force: true });
    for (const ref of [`refs/heads/${b.config.branch}`, `refs/r5d/mirror/${b.config.branch}`])
      if ((await gitResult(b.repo, ["show-ref", "--verify", "--quiet", ref])).code === 0) await git(b.repo, ["update-ref", "-d", ref]);
    // The branch's section, `branch.<name>`, header and all. Git can't name
    // the section of a branch whose name holds "]" ("no such section"), and
    // answers so too when it is gone: then each of the branch's own keys,
    // `branch.<name>.<key>`, one by one (a key of a branch whose name only
    // begins like this one's, `a.b` for `a`, has a dot after the prefix; a
    // key gone meanwhile exits 5: nothing to remove).
    if (deleted && (await gitResult(b.repo, ["config", "--local", "--remove-section", `branch.${b.config.branch}`])).code !== 0) {
      const listed = await gitResult(b.repo, ["config", "--local", "--list", "-z"]);
      const prefix = `branch.${b.config.branch}.`;
      const keys = new Set(listed.code !== 0 ? [] : listed.stdout.toString("utf8").split("\0").map((entry) => entry.split("\n", 1)[0]!)
        .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes(".")));
      for (const key of keys) await gitResult(b.repo, ["config", "--local", "--unset-all", key]);
    }
  }
  /** Finishes a reset that began deleting the checkout, under the queue the
   * reset holds. Nothing happens once another caller finished it. */
  private finishReset(b: Bench, identity: WorkspaceIdentity) {
    return this.changing(b, async () => {
      if (b.state.blocked?.code === RESET_UNFINISHED_CODE) await this.resetCheckoutIdle(b, identity);
    });
  }
  /** Finishes this checkout's reset if one began deleting it and stopped
   * (`reset_unfinished`); `finished` is false when there was none. */
  async finishUnfinishedReset(identity: WorkspaceIdentity): Promise<{ finished: boolean; head: string | null }> {
    const b = await this.bench(identity);
    if (b.state.blocked?.code !== RESET_UNFINISHED_CODE) return { finished: false, head: b.state.head };
    await this.finishReset(b, identity);
    return { finished: true, head: b.state.head };
  }
  /** Leaves a reset that can't be carried out now (the server doesn't answer)
   * to the worker: the checkout is blocked as by a reset that stopped part
   * way (`reset_unfinished`), so nothing of it is used or published before
   * the worker finishes the reset. False where the checkout stays as it is:
   * it isn't set up, or another block has to be settled first. */
  async deferReset(identity: WorkspaceIdentity): Promise<boolean> {
    const b = await this.bench(identity);
    return this.changing(b, async () => {
      if (b.state.blocked) return b.state.blocked.code === RESET_UNFINISHED_CODE;
      if (!b.state.initialized) return false;
      await this.markResetUnfinished(b);
      return true;
    });
  }
  /** Workbench ids of the checkouts whose reset began deleting them and has
   * not installed their fresh copy yet. */
  unfinishedResets(): string[] {
    return [...this.benches.values()].filter((b) => b.state.blocked?.code === RESET_UNFINISHED_CODE).map((b) => b.config.id);
  }
  /** Work-tree-relative directories of those checkouts. The engine leaves
   * them as the snapshot holds them, so what a reset deleted is never
   * published as a deletion to other workers before its fresh copy is in. */
  private resettingRoots(userId: string): string[] {
    const roots: string[] = [];
    for (const b of this.benches.values()) {
      if (b.config.userId !== userId || b.state.blocked?.code !== RESET_UNFINISHED_CODE) continue;
      const root = this.workspaceRelative(b);
      if (root) roots.push(root);
    }
    return roots;
  }
  /** The checkout directories the sync engine leaves alone: those of
   * resets that began deleting or moving them and are unfinished. */
  syncFrozen(userId: string): string[] {
    const roots = this.resettingRoots(userId);
    for (const b of this.benches.values())
      if (b.config.userId === userId && b.state.blocked?.code === "reset_incomplete") {
        const root = this.workspaceRelative(b);
        if (root) roots.push(root);
      }
    return roots;
  }

  // ---- Workspace snapshots: what the sync engine asks of the authority ------

  /** The project checkouts installed beneath the workspace root, with the
   * Git directories that hold their index and `info/exclude` (for the
   * walk's tracked paths and submodules). Every cycle asks for them, so for
   * every changed file: reading each pointer again took 0.25 s of processor
   * time for 546 checkouts, 17 calls each, most for the same directories. */
  async syncCheckouts(userId: string): Promise<SyncCheckout[]> {
    const installed: Array<{ b: Bench; root: string }> = [];
    for (const b of this.benches.values()) {
      if (b.config.userId !== userId || !this.linkedWorkbench(b) || !b.state.initialized || b.state.blocked?.code === "archived" || b.state.blocked?.code === RESET_UNFINISHED_CODE) continue;
      const root = this.workspaceRelative(b);
      if (root) installed.push({ b, root });
    }
    const looked = new Map<string, Promise<boolean>>();
    const result = await inBatches(installed, async ({ b, root }): Promise<SyncCheckout> => {
      const gitDir = await this.knownGitDirectory(b, looked).catch(() => null);
      return { root, workbenchId: b.config.id, gitDir, commonDir: gitDir ? b.repo : null };
    }, 64);
    return result.sort((left, right) => (left.root < right.root ? -1 : 1));
  }
  /** Where the checkouts' `.git` pointed when they were read last, and which
   * file that was. */
  private readonly pointers = new WeakMap<Bench, { cwd: string; repo: string; file: string; gitDirectory: string }>();
  /** `linkedGitDirectory`, read again only where `.git` is another file than
   * the one read last, or changed. The directories above it are looked at
   * every time, once for all that share `looked`. */
  private async knownGitDirectory(b: Bench, looked: Map<string, Promise<boolean>>): Promise<string | null> {
    const { cwd } = b.config, { repo } = b, stat = await fs.lstat(path.join(cwd, ".git"), { bigint: true }).catch(() => null);
    const file = stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), known = this.pointers.get(b);
    if (known && known.file === file && known.cwd === cwd && known.repo === repo && (await reachedPlainly(cwd, looked).catch(() => false))) return known.gitDirectory;
    const gitDirectory = await this.linkedGitDirectory(b);
    // A change so soon after another one can leave the same times.
    if (file && gitDirectory && Date.now() - Number(stat.ctimeMs) > POINTER_SETTLED_MS) this.pointers.set(b, { cwd, repo, file, gitDirectory });
    return gitDirectory;
  }
  /** Removes the checkout directory `directory` (workspace-relative) whose
   * branch the snapshot no longer lists, as a server deletion did:
   * its terminals hung up, its workbenches archived, the directory moved into
   * `deleting/` and deleted in the background, its Git registration gone.
   * `busy` before any change while another process started from it runs:
   * only this removal waits. Repeatable. */
  async removeSyncedCheckout(userId: string, directory: string): Promise<"removed" | "busy"> {
    safeTreePath(directory);
    const cwd = path.join(this.config.workspaceRoot!, ...directory.split("/"));
    const affected = [...this.benches.values()].filter((b) => b.config.userId === userId && (b.config.cwd === cwd || b.config.cwd.startsWith(`${cwd}${path.sep}`)));
    let done: () => void;
    try {
      done = await this.clearForDirectoryChange(affected, "checkout_deleted", `sync-remove:${directory}`, "deletion");
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "busy") return "busy";
      throw error;
    }
    try {
      const live = affected.filter((b) => b.state.blocked?.code !== "archived");
      for (const b of live) b.state.blocked = { code: "archived", message: "The branch was deleted, and this worker deleted its checkout" };
      if (live.length) await this.saveAll(live);
      // A fresh entry each time: a later incarnation of the directory is another removal.
      try {
        await this.discardDirectory(cwd, `sync-remove:${directory}:${randomUUID()}`);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "busy") return "busy";
        throw error;
      }
      for (const b of affected) if (this.linkedWorkbench(b)) await this.forgetLinkedCheckout(b, true);
    } finally {
      done();
    }
    await this.scheduleDeletion();
    return "removed";
  }
  /** Moves a checkout directory with its registrations (a project renamed:
   * the snapshot lists its branch at another directory). `busy` before
   * any change while a process started from it runs. A move an interruption
   * left done (nothing at `from`, the directory at `to`), or that somebody made
   * (`arrived`), only rebinds. */
  async moveSyncedCheckout(userId: string, from: string, to: string, arrived: boolean): Promise<"moved" | "busy"> {
    safeTreePath(from);
    safeTreePath(to);
    try {
      await this.applyDirectoryMove(userId, from, to, arrived);
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "busy") return "busy";
      throw error;
    }
    return "moved";
  }
  /** Whether the `.git` of the checkout that is recorded at `from` is at `to`:
   * it names a worktree of its project that is registered for either place
   * (`git worktree repair` comes after a move). */
  async syncedCheckoutLiesAt(from: string, to: string, projectId: string): Promise<boolean> {
    const at = (directory: string) => path.join(this.config.workspaceRoot!, ...directory.split("/"));
    // Behind a link it isn't the workspace's folder.
    const registration = await this.linkedRegistrationAt(at(to)).catch((error) => {
      if (error instanceof WorkspaceError) return null;
      throw error;
    });
    if (registration?.repositoryId !== projectId) return false;
    const place = await readRegular(path.join(registration.gitDirectory, "gitdir"), 4096).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return !!place && [from, to].some((directory) => path.normalize(place.toString("utf8").trim()) === path.join(at(directory), ".git"));
  }

  // ---- Checkouts kept after a restore, moved aside ---------------------------

  /** The authority repository and worktree administrative directory that a
   * linked checkout's `.git` pointer at `cwd` names, or null: no pointer, or
   * one naming a directory outside this authority's repositories. */
  private async linkedRegistrationAt(cwd: string): Promise<{ repo: string; repositoryId: string; gitDirectory: string } | null> {
    const destination = path.join(cwd, ".git");
    const stat = await fs.lstat(destination).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!stat?.isFile()) return null;
    const pointer = /^gitdir: (.+?)\s*$/.exec((await readRegular(destination, 4096)).toString("utf8"));
    const gitDirectory = pointer && path.isAbsolute(pointer[1]!) ? path.normalize(pointer[1]!) : null;
    const repositories = path.join(this.config.root, "repositories");
    const parts = gitDirectory ? path.relative(repositories, gitDirectory).split(path.sep) : [];
    if (!gitDirectory || parts.length !== 3 || parts[1] !== "worktrees" || parts.some((part) => !part || part === "..")) return null;
    return { repo: path.join(repositories, parts[0]!), repositoryId: parts[0]!, gitDirectory };
  }
  /** Where the checkout kept for a restore of the server's database at
   * `directory` (`projects/<slug>/<branch>`) moves aside once its branch is
   * created again under the same name: `projects/<slug>/.kept-after-restore/
   * <branch>`, keeping the branch's sub-path, and the ref
   * `refs/r5d/kept/<branch>` that keeps its commits in the project's
   * repository. Where either is taken (an earlier kept copy of the name, or a
   * path inside one), both take the same numeric suffix, `<branch>-2`, `-3`,
   * …: on the last component, or on one above it where a kept copy holds
   * the path. `repositoryId`: the repository its commits are in (null: it has
   * no Git registration); `workbenchId`: its workbench, the one registered at
   * the directory now (the new branch's cannot be while it is there). Changes
   * nothing. */
  async keptAsideTarget(userId: string, directory: string): Promise<KeptAsideTarget> {
    safeTreePath(directory);
    const parts = directory.split("/");
    if (parts[0] !== "projects" || parts.length < 3 || isKeptAsideEntry(parts.slice(0, 2).join("/"), parts[2]!))
      throw new WorkspaceError("invalid_input", `${directory} is no branch checkout's directory`);
    const workTree = path.resolve(this.config.workspaceRoot ?? this.config.root);
    const cwd = path.join(workTree, ...parts);
    const registration = await this.linkedRegistrationAt(cwd);
    const bench = [...this.benches.values()].find((b) => b.config.userId === userId && b.config.rootProfile === "project" && b.config.cwd === cwd && b.state.blocked?.code !== "archived");
    const refs = registration ? (await git(registration.repo, ["for-each-ref", "--format=%(refname)", KEPT_REFS.slice(0, -1)])).toString("utf8").split("\n").filter(Boolean) : [];
    // A ref name is free when no kept ref is it, holds it or lies beneath it
    // (Git keeps no ref beneath another's name).
    const refFree = (ref: string) => !refs.some((other) => other === ref || other.startsWith(`${ref}/`) || ref.startsWith(`${other}/`));
    // A directory is free when nothing is there, and no directory on the way
    // is a file or a kept checkout.
    const base = path.join(workTree, "projects", parts[1]!, KEPT_AFTER_RESTORE_DIRECTORY);
    const directoryFree = async (segments: string[]) => {
      let current = base;
      for (const [index, segment] of segments.entries()) {
        current = path.join(current, segment);
        const stat = await fs.lstat(current).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!stat) return true;
        if (index === segments.length - 1 || !stat.isDirectory() || (await fileExists(path.join(current, ".git")))) return false;
      }
      return false;
    };
    const branch = parts.slice(2);
    for (let n = 1; n <= 1000; n++) {
      const candidates = n === 1 ? [branch] : branch.map((_, from) => branch.map((segment, at) => (at === branch.length - 1 - from ? `${segment}-${n}` : segment)));
      for (const segments of candidates) {
        const ref = `${KEPT_REFS}${segments.join("/")}`;
        if (!refFree(ref) || (registration && (await gitResult(registration.repo, ["check-ref-format", ref])).code !== 0) || !(await directoryFree(segments))) continue;
        return { directory: ["projects", parts[1]!, KEPT_AFTER_RESTORE_DIRECTORY, ...segments].join("/"), ref, repositoryId: registration?.repositoryId ?? null, ...(bench ? { workbenchId: bench.config.id } : {}) };
      }
    }
    throw new WorkspaceError("conflict", `No free name under projects/${parts[1]}/${KEPT_AFTER_RESTORE_DIRECTORY} for ${directory}`);
  }
  /**
   * Moves the checkout kept for a restore of the server's database at
   * `from` aside to `to`, with `ref` (`keptAsideTarget` chose them), once its
   * branch was created again under the same name:
   * - nothing changes (`busy`, with what it waits for) while this worker's
   *   Git work runs in its repository, a Git operation is in progress in it
   *   (a merge, a rebase, a running command's index lock) or a process
   *   started from it runs; its terminals are hung up, as for a checkout's
   *   move. Nor while both directories exist: both stay as they are until
   *   one of them is gone, as for a checkout's move;
   * - `ref` keeps its commits: those of its HEAD, or of its branch's ref when
   *   HEAD is elsewhere (HEAD keeps its own as the worktree's); its HEAD is
   *   detached there, and its branch's ref (and mirror ref) freed, so the new
   *   branch's checkout installs as on any worker;
   * - its workbench (`workbenchId`, and any installed one there) is archived,
   *   its record and runs kept: a workbench's directory is its branch's
   *   (`expectedCwd`), and the new branch's registers at the same one. Never
   *   a live branch's (`live`, from the checkout inventory: true for a live
   *   branch's workbench);
   * - then the directory moves, and its worktree registration follows (`git
   *   worktree repair`).
   * A move an interruption left done on disk (nothing at `from`, the
   * directory at `to`) is finished; `gone` when neither is there. Answers
   * where its commits end (null: none) and its worktree registration.
   */
  async keepSyncedCheckoutAside(userId: string, input: { from: string; to: string; ref: string; workbenchId?: string; live?: (workbenchId: string) => boolean | undefined }): Promise<KeepAsideOutcome> {
    const { from, to, ref } = input;
    safeTreePath(from);
    safeTreePath(to);
    const fromParts = from.split("/"), toParts = to.split("/");
    if (fromParts[0] !== "projects" || fromParts.length < 3 || toParts.length < 4 || toParts[0] !== "projects" || toParts[1] !== fromParts[1] || toParts[2] !== KEPT_AFTER_RESTORE_DIRECTORY || !ref.startsWith(KEPT_REFS))
      throw new WorkspaceError("invalid_input", `Cannot move ${from} aside to ${to} with ${ref}`);
    const workTree = path.resolve(this.config.workspaceRoot ?? this.config.root);
    const fromAbs = path.join(workTree, ...fromParts), toAbs = path.join(workTree, ...toParts);
    const [fromThere, toThere] = [await fileExists(fromAbs), await fileExists(toAbs)];
    if (!fromThere && !toThere) return { outcome: "gone" };
    if (fromThere && toThere) return { outcome: "busy", reason: `${to} exists already; both stay as they are until one of them is gone` };
    const here = fromThere ? fromAbs : toAbs;
    await noSymlinkAncestors(here);
    const registration = await this.linkedRegistrationAt(here);
    const affected = [...this.benches.values()].filter((b) => b.config.userId === userId && (b.config.cwd === fromAbs || b.config.cwd.startsWith(`${fromAbs}${path.sep}`)));
    let done: (() => void) | null = null;
    if (fromThere) {
      if (registration && this.queues.has(registration.repo)) return { outcome: "busy", reason: "this worker's Git work in its project's repository is running" };
      for (const marker of registration ? WORKBENCH_OPERATION_MARKERS : [])
        if (await fileExists(path.join(registration!.gitDirectory, marker))) return { outcome: "busy", reason: `a Git operation is in progress in it (${marker})` };
      try {
        done = await this.clearForDirectoryChange(affected, "checkout_moved", `kept-aside:${from}`, "move");
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "busy") return { outcome: "busy", reason: "a process started from it is running" };
        throw error;
      }
    }
    try {
      return await this.moveCheckoutAside({ ...input, here, fromThere, fromAbs, toAbs, registration, affected });
    } finally {
      done?.();
    }
  }
  private async moveCheckoutAside(input: {
    from: string; to: string; ref: string; workbenchId?: string; live?: (workbenchId: string) => boolean | undefined;
    here: string; fromThere: boolean; fromAbs: string; toAbs: string; affected: Bench[];
    registration: { repo: string; repositoryId: string; gitDirectory: string } | null;
  }): Promise<KeepAsideOutcome> {
    const { from, to, ref, here, fromThere, fromAbs, toAbs, registration, affected } = input;
    let commit: string | null = null;
    if (registration) {
      const branch = from.split("/").slice(2).join("/"), branchRef = `refs/heads/${branch}`, reason = "worker: kept after a restore of the server's database";
      const resolve = async (cwd: string, name: string) => {
        const { code, stdout } = await gitResult(cwd, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
        return code === 0 ? GitOid.parse(stdout.toString("utf8").trim()) : null;
      };
      const head = await resolve(here, "HEAD");
      const symbolic = await gitResult(here, ["symbolic-ref", "--quiet", "HEAD"]);
      const onBranch = symbolic.code === 0 && symbolic.stdout.toString("utf8").trim() === branchRef;
      // Once the directory moved, the branch's name may be the new branch's:
      // its ref is freed only by the move itself, or while HEAD is on it.
      const branchCommit = fromThere || onBranch ? await resolve(registration.repo, branchRef) : null;
      commit = (onBranch || !branchCommit ? head : branchCommit) ?? (await resolve(registration.repo, ref));
      if (commit) {
        if ((await gitResult(registration.repo, ["check-ref-format", ref])).code !== 0) throw new WorkspaceError("invalid_input", `${ref} is no valid ref name`);
        await git(registration.repo, ["update-ref", "-m", reason, ref, commit]);
      }
      if (onBranch && head) await git(here, ["update-ref", "--no-deref", "-m", reason, "HEAD", head]);
      if (branchCommit) await git(registration.repo, ["update-ref", "-d", branchRef, branchCommit]);
      const mirror = `refs/r5d/mirror/${branch}`;
      if (fromThere && (await gitResult(registration.repo, ["show-ref", "--verify", "--quiet", mirror])).code === 0) await git(registration.repo, ["update-ref", "-d", mirror]);
    }
    // Archived before the directory moves: a workbench whose directory lost
    // its Git pointer would otherwise get one again
    // (`reconnectCheckouts`). Only the kept checkout's: the
    // new branch's may have registered at the directory since an interrupted
    // attempt archived the old one.
    const archived = affected.filter((b) => b.config.rootProfile === "project" && b.config.cwd === fromAbs && b.state.blocked?.code !== "archived" && input.live?.(b.config.id) !== true
      && (b.config.id === input.workbenchId || b.state.initialized));
    for (const b of archived) b.state.blocked = { code: "archived", message: `Its branch was lost in a restore of the server's database and created again under its name: this worker moved its checkout to ${to}` };
    if (archived.length) await this.saveAll(archived);
    if (fromThere) {
      await fs.mkdir(path.dirname(toAbs), { recursive: true, mode: 0o700 });
      await noSymlinkAncestors(path.dirname(toAbs));
      await renameUnlessHeld(fromAbs, toAbs);
    }
    if (registration) await git(registration.repo, ["worktree", "repair", toAbs]);
    return { outcome: "moved", commit, repositoryId: registration?.repositoryId ?? null, worktree: registration ? path.basename(registration.gitDirectory) : null };
  }
  /** A moved-aside copy of a kept checkout is gone from disk (the user
   * deleted it): the ref that kept its commits and its worktree
   * registration (`worktree`, its administrative directory's name; one
   * whose `gitdir` names a path that is gone) go too, so its commits go as
   * its notice said. Nothing while its directory is there. Repeatable. */
  async forgetKeptCheckout(input: { directory: string; ref: string | null; repositoryId: string | null; worktree: string | null }): Promise<void> {
    safeTreePath(input.directory);
    const workTree = path.resolve(this.config.workspaceRoot ?? this.config.root);
    const directory = path.join(workTree, ...input.directory.split("/"));
    const name = (value: string | null) => !!value && /^[^/\\]+$/.test(value) && value !== "." && value !== "..";
    if (!name(input.repositoryId) || (await fileExists(directory))) return;
    const repo = path.join(this.config.root, "repositories", input.repositoryId!);
    if (!(await fileExists(repo))) return;
    if (name(input.worktree)) {
      const administrative = path.join(repo, "worktrees", input.worktree!);
      const gitdir = await readRegular(path.join(administrative, "gitdir"), 4096).catch(() => null);
      const target = gitdir ? path.normalize(gitdir.toString("utf8").trim()) : null;
      if (target && path.isAbsolute(target) && !(await fileExists(target))) await removeDirectory(administrative, { force: true });
    }
    if (input.ref?.startsWith(KEPT_REFS) && (await gitResult(repo, ["show-ref", "--verify", "--quiet", input.ref])).code === 0) await git(repo, ["update-ref", "-d", input.ref]);
  }
  /** The project checkouts without their Git pointer, or with one to a worktree
   * that is gone: the directory was moved away or deleted here, and the engine
   * wrote it again; or the old copy was moved back over that. Each is connected
   * with its worktree again, so its commits and its index are as they were.
   * One whose worktree is gone, too, is recorded as not installed, and the next
   * installation installs it around the files. Whoever moves a directory away
   * takes the pointer among the first, so where it is missing, not before the
   * engine says that the rest is there (`isWhole`). Answers whether one waits
   * for that. */
  async reconnectCheckouts(userId: string): Promise<boolean> {
    const sync = this.sync();
    if (!sync) return false;
    const problemOf = async (b: Bench): Promise<"missing" | "stale" | null> => {
      if (b.config.userId !== userId || !this.linkedWorkbench(b) || !b.state.initialized || b.state.blocked) return null;
      // Another `.git` there is somebody's own.
      const worktree = await this.linkedGitDirectory(b).catch(() => undefined);
      return worktree === null ? "missing" : worktree !== undefined && !(await fileExists(worktree)) ? "stale" : null;
    };
    const now = Date.now();
    let waits = false;
    for (const b of [...this.benches.values()]) {
      const problem = await problemOf(b);
      if (!problem) {
        this.withoutPointer.delete(b.config.id);
        continue;
      }
      const root = this.workspaceRelative(b), since = this.withoutPointer.get(b.config.id) ?? now, ms = problem === "stale" ? Infinity : now - since;
      this.withoutPointer.set(b.config.id, since);
      if (!root || !sync.isWhole(root, ms)) {
        waits = true;
        continue;
      }
      await this.changing(b, async () => {
        if ((await problemOf(b)) !== problem || !sync.isWhole(root, ms)) return;
        const isAgain = await this.reconnectLinked(b, sync.isWrittenAgain(root));
        if (!isAgain) await this.uninstallLinked(b);
        this.withoutPointer.delete(b.config.id);
        this.log(`checkout ${b.config.id} lost its .git; it is ${isAgain ? "connected with its worktree" : "installed"} again around the workspace's files`);
      }).catch((error: unknown) => {
        waits = true;
        this.log(`checkout ${b.config.id} lost its .git and can't be connected with its worktree yet: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return waits;
  }
  /** Since when a checkout has no Git pointer, by workbench. */
  private readonly withoutPointer = new Map<string, number>();
  /** Connects a linked checkout with its worktree again, the one whose
   * registration names this directory as its own. False when the repository has
   * none. A pointer that is still there says what the registration is called:
   * whoever moved the folder's old copy back has that one. Else it is written
   * again, and the name stays, since the folder's submodules have it. `isNew`:
   * all of the folder was written again. Then it gets a new one, so that a commit
   * in a copy that somebody moved away doesn't move the branch. `place`: where
   * the folder is, when it moves. */
  private async reconnectLinked(b: Bench, isNew: boolean, place = b.config.cwd): Promise<boolean> {
    const destination = path.join(place, ".git");
    const registration = (await this.linkedRegistrations(b))[0];
    if (!registration || !(await fileExists(path.join(registration, "HEAD")))) return false;
    await fs.mkdir(place, { recursive: true, mode: 0o700 });
    await noSymlinkAncestors(place);
    const named = place === b.config.cwd ? await this.linkedGitDirectory(b) : null, gitDirectory = named ?? (isNew ? path.join(path.dirname(registration), worktreeName()) : registration);
    if (gitDirectory !== registration) await renameDirectory(registration, gitDirectory);
    if (!named) await fs.writeFile(destination, `gitdir: ${gitPath(gitDirectory)}\n`, { mode: 0o600, flag: "wx" });
    // Git counts a submodule without its directory as deleted.
    await createSubmoduleDirectories(place).catch(() => undefined);
    this.syncCheckoutsChanged = true;
    return true;
  }
  /** The worktrees of the checkout's repository that name its directory. */
  private async linkedRegistrations(b: Bench): Promise<string[]> {
    const pointer = path.join(b.config.cwd, ".git"), worktrees = path.join(b.repo, "worktrees"), found: string[] = [];
    for (const name of await fs.readdir(worktrees).catch((error) => { if (error.code === "ENOENT") return []; throw error; })) {
      const gitdir = await readRegular(path.join(worktrees, name, "gitdir"), 4096).catch(() => null);
      if (gitdir && path.normalize(gitdir.toString("utf8").trim()) === pointer) found.push(path.join(worktrees, name));
    }
    return found;
  }
  /** Takes a linked checkout away from Git and leaves its files: it counts as
   * not installed from here on. With `head`, only while its branch is there: a
   * commit made meanwhile is nowhere else yet, so the checkout stays. */
  private async uninstallLinked(b: Bench, head?: string) {
    const installed = { ...b.state };
    b.state.initialized = false;
    b.state.head = null;
    b.state.mirroredHead = null;
    delete b.state.publishedMetadata;
    delete b.state.mirrorAdoption;
    // Saved first: an installation finishes what a crash leaves of the rest.
    await this.save(b);
    if (head && (await gitResult(b.repo, ["update-ref", "-d", `refs/heads/${b.config.branch}`, head])).code !== 0) {
      Object.assign(b.state, installed);
      await this.save(b);
      throw new WorkspaceError("mirror_head_changed", "The checkout got a commit meanwhile; retry synchronization", true);
    }
    await this.forgetLinkedCheckout(b);
    await fs.rm(path.join(b.config.cwd, ".git"), { force: true });
    this.syncCheckoutsChanged = true;
  }

  // ---- Project history and storage -----------------------------------------
  private log(line: string) {
    this.options.log?.(line);
  }
  /** What a publication of this worker's workspace would refuse right now,
   * with its evidence, and what the workspace holds at the named paths,
   * without publishing anything: the engine's own rules, run read-only
   * for a remediation's `recheck_workspace` and its confirmation. It also
   * copies each conflict's base and theirs versions into the asking
   * session's artifacts. */
  async publicationCheck(identity: WorkspaceIdentity, input: { paths?: ReadonlyArray<{ path: string; hex?: string }> } = {}) {
    await this.bench(identity);
    return this.engine().recheck({ sessionId: identity.sessionId, paths: input.paths ?? [] });
  }
  private provisionId(repositoryId: string) {
    return `provision-${sha256(repositoryId).slice(0, 48)}`;
  }
  /** Never fetches: in a partial clone Git would fetch a missing commit, with
   * its whole history, to answer `cat-file -e`. */
  private async hasCommit(repo: string, commit: string) {
    return localCommit(repo, GitOid.parse(commit));
  }
  private async innerHead(b: Bench): Promise<string | null> {
    const { code, stdout } = await gitResult(b.config.cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (code === 1) return null;
    if (code !== 0) throw new WorkspaceError("unsafe_git", "Project checkout HEAD is unreadable");
    return GitOid.parse(stdout.toString("utf8").trim());
  }
  private async headMatches(b: Bench, expected: string) {
    if (!this.inWorkspace(b)) return expected === b.state.head;
    // The web view reports the mirrored head; a commit the agent made since is
    // equally the checkout's current state.
    return expected === b.state.mirroredHead || expected === (await this.innerHead(b));
  }
  /** The engine's view of a checkout for its snapshot tree: blob
   * ids and modes the engine knows, and the engine's limits (files up to the
   * file limit, the workspace's bytes). Undefined before the engine opens. */
  private async snapshotEngine(b: Bench): Promise<SnapshotOptions["engine"]> {
    const sync = this.sync();
    const root = sync && this.linkedWorkbench(b) ? this.workspaceRelative(b) : null;
    if (!sync || !root) return undefined;
    const format = (await git(b.repo, ["rev-parse", "--show-object-format"])).toString().trim() === "sha256" ? "sha256" : "sha1";
    return {
      blob: (file, st) => sync.knownBlob(`${root}/${file}`, st, format),
      mode: (file) => sync.knownMode(`${root}/${file}`),
      fileBytes: WORKSPACE_LIMITS.fileBytes,
      totalBytes: WORKSPACE_LIMITS.bytes,
    };
  }
  /** The tree of a checkout's files as they are, byte for byte, which the
   * server's snapshot of it holds (`snapshotTree`). */
  private async checkoutTree(b: Bench) {
    return snapshotTree(b.repo, b.config.cwd, await this.innerHead(b), undefined, { accepted: () => this.acceptedPaths(b), engine: await this.snapshotEngine(b) });
  }
  /** Whether the checkout holds what was reviewed, tree `expected`, before
   * anything is staged: byte for byte, or as `git add` stores it where a
   * line-ending rule in .gitattributes has it store other bytes (CRLF in the
   * file, LF in the commit). The checkout's own index stays as it is. */
  private async asReviewed(b: Bench, expected: string): Promise<boolean> {
    const whole = await this.checkoutTree(b).catch((error: NodeJS.ErrnoException) => {
      // Windows: a program may keep a file to itself, so that nobody can read it.
      if (!heldByProgram(error) || error.code !== "EBUSY") throw error;
      throw new WorkspaceError(FILE_IN_USE_CODE, `${typeof error.path === "string" ? JSON.stringify(path.relative(b.config.cwd, error.path)) : "A file"} is open in another program on this computer that lets nobody read it. Nothing was committed.`, true);
    });
    if (whole === expected) return true;
    const directory = await this.linkedGitDirectory(b);
    if (!directory) return false;
    return withGitScratch(b.repo, async (scratch) => {
      const index = path.join(scratch.directory, "index");
      await fs.copyFile(path.join(directory, "index"), index);
      return (await this.stageAll(b, (args, input) => git(b.repo, [`--work-tree=${b.config.cwd}`, ...args], input, index, undefined, { env: scratch.env }), expected)) === expected;
    });
  }
  /** Stages the checkout's files as the Git page shows them, and answers the
   * index's tree. */
  private async stageAll(b: Bench, run: RunGit, expected?: string): Promise<string> {
    const tree = async () => (await run(["write-tree"])).toString().trim();
    await this.addAll(run);
    await this.settleIndexModes(b, run);
    const staged = await tree();
    if (expected === undefined || staged === expected || !(await this.keepCommitted(b, run))) return staged;
    return tree();
  }
  /** Takes back what `git add` staged of files that hold the commit's own
   * bytes, and are unchanged on the page: today's rules in .gitattributes would
   * store such a file otherwise (a script committed with CRLF under `text`).
   * Whether there were any. */
  private async keepCommitted(b: Bench, run: RunGit): Promise<boolean> {
    const head = await this.innerHead(b);
    if (!head) return false;
    const records: string[] = [];
    // `:<mode> <mode> <id> <id> <status>`, then the path.
    const fields = (await run(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", head, "--"])).toString("utf8").split("\0");
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const changed = /^:(100644|100755) (100644|100755) ([0-9a-f]{40}) [0-9a-f]{40} M$/.exec(fields[at]!), file = fields[at + 1]!;
      if (changed && (await regularBlobId(path.join(b.config.cwd, file), WORKSPACE_LIMITS.fileBytes).catch(() => null)) === changed[3]) records.push(`${changed[2]} ${changed[3]} 0\t${file}\0`);
    }
    if (records.length) await run(["update-index", "-z", "--index-info"], records.join(""));
    return records.length > 0;
  }
  /** `git add -A`, without the names this disk can't hold: Git for Windows
   * can't read a file `nul`, which `echo x > nul` in Git Bash makes, and adds
   * nothing at all when there is one, in a new folder too. */
  private async addAll(run: RunGit) {
    const rules = diskRules();
    const stray = rules.holdsName ? (await run(["ls-files", "--others", "--exclude-standard", "-z"])).toString("utf8").split("\0").filter((file) => file && unheldPath(rules, file)) : [];
    if (!stray.length) await run(["add", "-A"]);
    else await run(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], [".", ...stray.map((file) => `:(exclude,literal)${file}`)].join("\0"));
  }
  /** Where the disk keeps no modes (Windows), `git add` takes every new file
   * as an ordinary one: one that another worker made executable, or a link
   * made there, gets in the index the mode the workspace has for it. */
  private async settleIndexModes(b: Bench, run: RunGit) {
    const engine = diskRules().executableBit ? undefined : await this.snapshotEngine(b);
    if (!engine) return;
    const records: string[] = [];
    for (const record of (await run(["ls-files", "--stage", "-z"])).toString("utf8").split("\0")) {
      const listed = /^(100644|100755|120000) ([0-9a-f]+) 0\t(.+)$/s.exec(record);
      const mode = listed && (await engine.mode(listed[3]!));
      if (mode && mode !== listed[1]) records.push(`${mode} ${listed[2]} 0\t${listed[3]}\0`);
    }
    if (records.length) await run(["update-index", "-z", "--index-info"], records.join(""));
  }
  /** What the account workspace's sync holds of a linked checkout, which its
   * snapshot does not measure again; none before the engine opens.
   * An index it cannot read only makes the snapshot measure everything: a
   * reset reads the diff too, and must not fail on it. */
  private async acceptedPaths(b: Bench): Promise<ReadonlySet<string> | undefined> {
    const sync = this.sync();
    const root = sync && this.linkedWorkbench(b) ? this.workspaceRelative(b) : null;
    if (!sync || !root) return undefined;
    try {
      return await sync.basePaths(root);
    } catch {
      return undefined;
    }
  }
  /** Platform snapshot commits from the per-project model sit on top of the
   * GitHub tip. Hydration peels them so a checkout's history is its own. */
  private async platformSnapshot(repo: string, commit: string) {
    const header = (await git(repo, ["cat-file", "commit", commit])).toString("utf8").split("\n\n")[0] ?? "";
    const committer = /^committer .*<([^>]+)>/m.exec(header)?.[1];
    return committer !== undefined && PLATFORM_COMMIT_EMAILS.includes(committer);
  }
  private async firstParent(repo: string, commit: string): Promise<string | null> {
    const parents = (await git(repo, ["rev-list", "--parents", "-n", "1", commit])).toString("utf8").trim().split(/\s+/).slice(1);
    return parents[0] ? GitOid.parse(parents[0]) : null;
  }
  /** The mirror's head for a branch, or null when it has none. Only a caller
   * that owns the repository's existence provisions it. */
  private async remoteHead(storage: WorkspaceStorageClient, repositoryId: string, branch: string, provision = false): Promise<string | null> {
    try {
      return (await storage.read<{ head: string | null }>({ method: "repository.get", repositoryId, branch })).head;
    } catch (error) {
      if (!(error instanceof WorkspaceError) || error.code !== "not_found") throw error;
      if (provision) await storage.mutate({ method: "repository.provision", operationId: this.provisionId(repositoryId), repositoryId });
      return null;
    }
  }
  private async uploadBundle(storage: WorkspaceStorageClient, bytes: Buffer, blobId: string, operationId: string) {
    await storage.appendBlob(bytes, blobId, operationId);
  }
  /** The bundle path (storage without `storage-git-protocol-v1`): a
   * whole-project download, consolidated with what the repository held so
   * that each one does not stay on disk as another full pack. */
  private async unbundleInto(b: Bench, bytes: Buffer) {
    const file = path.join(b.directory, `${randomUUID()}.bundle`);
    await fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
    try {
      await git(b.repo, ["bundle", "unbundle", file]);
    } finally {
      await fs.rm(file, { force: true });
    }
    await repackAfterUnbundle(b.repo);
  }
  private async forcePublishSupported(storage: WorkspaceStorageClient) {
    const hello = await storage.hello();
    const missing = storageCompatibilityErrors(hello);
    if (missing.length) throw new WorkspaceError("incompatible_storage", `Storage foundation needs a supervised upgrade: ${missing.join(", ")}`, true);
    return true;
  }

  // ---- Deleting the checkouts whose branch was deleted -----------------------

  /** The deletion running in the background, if any (`startDeletion`). */
  private deletion: Promise<void> | null = null;
  /** Entries deleted since this authority opened, for diagnostics. */
  private deletedCount = 0;
  /** The last entry a deletion could not delete entirely and why, for
   * diagnostics; cleared by a deletion that deletes everything it lists. */
  private deletionFailure: { path: string; code: string; at: string } | null = null;
  /** Takes a checkout directory out of the workspace: one rename into the
   * private `deleting/` area, which the deletion in the background empties
   * (`startDeletion`). A large tree therefore never holds up the cycle, and
   * a file this worker may not delete never stops synchronization. A
   * directory this removal already took there is not taken again: what
   * stands at the path now is a later incarnation. Across file systems the
   * directory is deleted where it is; so is one that Windows won't move,
   * because some process works in it or has a file of it open: what can be
   * deleted goes, and it is `busy` while anything but empty directories stays. */
  private async discardDirectory(cwd: string, operationId: string) {
    const entry = sha256(operationId);
    const deleting = path.join(this.config.root, DELETING_DIRECTORY), taken = path.join(deleting, entry);
    if (!(await fileExists(cwd)) || (await fileExists(taken))) return;
    await noSymlinkAncestors(cwd);
    await fs.mkdir(deleting, { recursive: true, mode: 0o700 });
    await noSymlinkAncestors(deleting);
    try {
      await renameDirectory(cwd, taken);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV" && !heldByProgram(error)) throw error;
      await removeTree(cwd).catch(async (failure: unknown) => {
        if (!heldByProgram(failure)) throw failure;
        if (await holdsFiles(cwd)) throw heldDirectory();
        this.emptied.add(cwd);
        this.sweepEmptied();
      });
    }
  }
  /** Windows: the folders of deleted checkouts that are empty and stay only
   * because a program works in them (a terminal, an editor). Nothing tells
   * when it leaves, so they are tried again now and then. */
  private readonly emptied = new Set<string>();
  private emptiedTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepEmptied() {
    if (this.emptiedTimer || this.closed || !this.emptied.size) return;
    this.emptiedTimer = setTimeout(async () => {
      for (const directory of this.closing ? [] : [...this.emptied]) {
        // A checkout of a branch created again, or files someone put there.
        const taken = [...this.benches.values()].some((b) => b.config.cwd === directory && b.state.blocked?.code !== "archived") || (await holdsFiles(directory));
        if (!taken && !(await removeEmptyDirectories(directory))) continue;
        this.emptied.delete(directory);
        if (taken) continue;
        // The folders above it that it leaves empty, below `projects/`.
        const projects = path.join(this.config.workspaceRoot ?? this.config.root, "projects");
        for (let parent = path.dirname(directory); parent !== projects && insideDirectory(parent, projects); parent = path.dirname(parent))
          if (!(await fs.rmdir(parent).then(() => true, () => false))) break;
      }
      this.emptiedTimer = null;
      this.sweepEmptied();
    }, EMPTIED_RETRY_MS);
    this.emptiedTimer.unref?.();
  }
  /** What is left to delete: the directories removals took into
   * `deleting/`, oldest first. */
  private async deletionTargets(): Promise<string[]> {
    const directory = path.join(this.config.root, DELETING_DIRECTORY);
    const names = await fs.readdir(directory).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (!names) return [];
    await noSymlinkAncestors(directory);
    const found = [];
    for (const name of names.filter((value) => OPERATION_ENTRY.test(value))) {
      const entry = path.join(directory, name), stat = await fs.lstat(entry);
      found.push({ entry, stat });
    }
    return found.sort((left, right) => left.stat.mtimeMs - right.stat.mtimeMs).map(({ entry }) => entry);
  }
  /** Lists what is left to delete and starts deleting it, unless a deletion
   * still runs. Never fails the removal that calls it. */
  private async scheduleDeletion() {
    if (this.deletion || this.closing) return;
    try {
      this.startDeletion(await this.deletionTargets());
    } catch (error) {
      this.deletionFailed(this.config.root, error);
    }
  }
  /** Deletes `targets` in the background, one after the other and outside
   * every queue, so that no synchronization, request or handover waits for
   * it. What a target keeps (a file this user may not delete) is logged and
   * listed again after a later removal; a stop leaves the rest to the first
   * removal after the next start. */
  private startDeletion(targets: string[]) {
    if (!targets.length || this.deletion || this.closing) return;
    const task = (async () => {
      let deleted = 0, failed = false;
      for (const target of targets) {
        if (this.closing) break;
        try {
          await removeTree(target);
          deleted++;
          this.deletedCount++;
        } catch (error) {
          failed = true;
          this.deletionFailed(target, error);
        }
      }
      if (deleted) this.options.log?.(`deleted ${deleted} director${deleted === 1 ? "y" : "ies"} taken out of the workspace (checkouts of deleted branches, retired workbenches)`);
      if (!failed && !this.closing) this.deletionFailure = null;
    })();
    this.deletion = task;
    void task.finally(() => { if (this.deletion === task) this.deletion = null; }).catch(() => {});
  }
  /** Records and logs (once per path and cause) what a deletion could not
   * delete: the first path that stayed, relative to the authority root. */
  private deletionFailed(target: string, error: unknown) {
    const failure = error as NodeJS.ErrnoException | undefined;
    const code = error instanceof WorkspaceError ? error.code : typeof failure?.code === "string" ? failure.code : "delete_failed";
    const where = path.relative(this.config.root, typeof failure?.path === "string" ? failure.path : target) || ".";
    if (this.deletionFailure?.path !== where || this.deletionFailure.code !== code)
      this.options.log?.(`could not delete ${where}: ${code}; the deletion after a later removal tries again`);
    this.deletionFailure = { path: where, code, at: new Date().toISOString() };
  }

  // ---- Retiring the workbenches of the layout before linked checkouts --------

  /** The workspace's `workbenches/` directory, where the layout before linked
   * checkouts kept one workbench per conversation or worktree. */
  private legacyWorkbenchesDirectory() {
    return path.join(this.config.workspaceRoot ?? this.config.root, "workbenches");
  }
  /**
   * Retires the workbenches of the layout before linked checkouts
   * (`workbenches/<id>`, each with its own repository). The server routes no
   * request to that layout any more: every checkout is `projects/<slug>/<branch>`.
   * Each one nothing runs in any more (no run whose outcome is not settled,
   * after its runs' receipts are read again) is archived, its record and runs
   * kept, and its directory is taken into `deleting/` and deleted in the
   * background, as a deleted branch's checkout is, without a copy. A directory
   * there that no record names goes the same way, and `workbenches/` itself
   * once it is empty. One something still runs in, or whose outcome is not
   * known, waits for a later start. The directory goes before the record is
   * archived, so an interrupted retirement is finished by the next one.
   * Repeatable; one pass at a time.
   */
  retireLegacyWorkbenches(): Promise<{ retired: string[]; waiting: string[] }> {
    this.legacyRetirement ??= this.retireLegacy().finally(() => {
      this.legacyRetirement = null;
    });
    return this.legacyRetirement;
  }
  /**
   * The agent-facing rename in every project
   * repository on this worker (`repositories/<id>`, which every checkout of
   * the project shares): its credential helper reads OTTI_GIT_CREDENTIAL, its
   * SSH command OTTI_GIT_SSH, and its history remote `r5d` becomes `otti`,
   * pointed at storage through `proxy` (`repository-names.ts`). Run once at
   * the start, before the worker's Git channel serves. Each repository on its
   * queue, one after another; a repository that fails (a shell's Git command
   * holding a lock the step needs) is tried once more half a second later,
   * then logged, and the start goes on: its history remote moves at its next
   * history step (`configureHistoryRemote`), the rest at the next start.
   * Answers how many repositories changed, and how many still have the
   * history remote under its old name (their fetches still go through the
   * old proxy).
   */
  async migrateRepositoryNames(proxy: string): Promise<{ changed: number; retiredHistoryRemotes: number }> {
    const repositories = path.join(this.config.root, "repositories");
    const names = await fs.readdir(repositories).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    let changed = 0, retiredHistoryRemotes = 0;
    const reason = (error: unknown) =>
      (error instanceof WorkspaceError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 600);
    for (const name of names.sort()) {
      if (this.closing) break;
      const repo = path.join(repositories, name);
      if (!StorageId.safeParse(name).success || !(await fs.lstat(repo).then((stat) => stat.isDirectory(), () => false))) continue;
      let outcome: Awaited<ReturnType<typeof migrateRepositoryNames>> | null = null, failure: unknown = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          outcome = await this.serialKey(repo, () => migrateRepositoryNames(repo, name, proxy));
          failure = outcome.historyRemoteFailure ?? null;
        } catch (error) {
          failure = error;
        }
        // A remote `otti` of the user's stays as it is: trying again changes nothing.
        if (!failure || (failure instanceof WorkspaceError && failure.code === HISTORY_REMOTE_TAKEN_CODE) || this.closing || attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (outcome?.changes.length) {
        changed++;
        this.options.log?.(`repository ${name} moved to the new names: ${outcome.changes.join(", ")}`);
      }
      if (!failure) {
        // Set up here: the first history step needs no second look.
        if (outcome?.historyRemote) this.historyRemotes.set(repo, proxy);
        continue;
      }
      if (await this.serialKey(repo, async () => hasRetiredHistoryRemote(repo)).catch(() => false)) retiredHistoryRemotes++;
      this.options.log?.(failure instanceof WorkspaceError && failure.code === HISTORY_REMOTE_TAKEN_CODE
        ? `repository ${name} keeps its history remote r5d: ${reason(failure)}`
        : `repository ${name} could not move to the new names entirely (${reason(failure)}); its next history step or the next start tries again`);
    }
    return { changed, retiredHistoryRemotes };
  }
  private legacyRetirement: Promise<{ retired: string[]; waiting: string[] }> | null = null;
  private async retireLegacy(): Promise<{ retired: string[]; waiting: string[] }> {
    const retired: string[] = [], waiting: string[] = [];
    const directory = this.legacyWorkbenchesDirectory();
    for (const b of [...this.benches.values()]) {
      if (this.closing) break;
      if (b.config.rootProfile !== "project" || this.linkedWorkbench(b)) continue;
      const archived = b.state.blocked?.code === "archived";
      // An archived one is done once its directory is gone.
      if (archived && !(await fileExists(b.config.cwd))) continue;
      const done = await this.changing(b, async () => {
        if (this.store.hasUnsettledRun(b.config.id)) await this.refresh(b);
        if (this.store.hasUnsettledRun(b.config.id)) return false;
        await this.discardDirectory(b.config.cwd, `retire-legacy-workbench:${b.config.id}`);
        if (b.state.blocked?.code !== "archived") {
          b.state.blocked = { code: "archived", message: "A workbench of the layout before linked checkouts, which nothing routes to any more: this worker retired it and deleted its directory" };
          await this.save(b);
        }
        return true;
      }).catch((error) => {
        // Closing, or the directory could not be taken: a later start tries again.
        if (!this.closing) this.options.log?.(`could not retire workbench ${b.config.id}: ${error instanceof WorkspaceError ? error.code : (error as NodeJS.ErrnoException)?.code ?? "failed"}`);
        return false;
      });
      (done ? retired : waiting).push(b.config.id);
    }
    // What no record names: an interrupted registration's directory, or a
    // record dropped before this release.
    const names = this.closing ? [] : await fs.readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (this.benches.has(name)) continue;
      try {
        await this.discardDirectory(path.join(directory, name), `retire-legacy-workbench:${name}`);
        retired.push(name);
      } catch (error) {
        this.options.log?.(`could not retire ${path.join("workbenches", name)}: ${(error as NodeJS.ErrnoException)?.code ?? "failed"}`);
      }
    }
    if (retired.length) {
      this.options.log?.(
        `retired ${retired.length} workbench${retired.length === 1 ? "" : "es"} of the layout before linked checkouts (workbenches/), which nothing routes to any more: ${retired.length === 1 ? "its directory is" : "their directories are"} deleted in the background, without a copy, and ${retired.length === 1 ? "its record stays" : "their records stay"}, archived: ${retired.slice(0, 5).join(", ")}${retired.length > 5 ? `, … and ${retired.length - 5} more` : ""}`,
      );
      await this.scheduleDeletion();
    }
    if (waiting.length)
      this.options.log?.(`${waiting.length} workbench${waiting.length === 1 ? "" : "es"} of the layout before linked checkouts ${waiting.length === 1 ? "stays" : "stay"} until ${waiting.length === 1 ? "its runs settle" : "their runs settle"} (a later start retires ${waiting.length === 1 ? "it" : "them"}): ${waiting.slice(0, 5).join(", ")}${waiting.length > 5 ? ", …" : ""}`);
    // Gone once empty; nothing creates it again.
    await fs.rmdir(directory).catch(() => undefined);
    return { retired, waiting };
  }
  /** Synchronize project history independently of working files. A changed
   * local HEAD wins, including rewrites; an unchanged HEAD follows the mirror.
   * `heads` are the branch heads storage held for the checkout's repository
   * when the caller read them (one read for the whole worker, none when
   * nothing moved). They only tell where nothing moved: by the time this step
   * runs, this checkout or another worker may have published since, so what
   * does move is decided on the branch's head as storage holds it now, read
   * in the checkout's queue. It can't be older than what this checkout last
   * published or adopted.
   *
   * A head that builds on the unchanged local one is taken at any time. One
   * that doesn't (the branch was amended, rebased or reset elsewhere, or a
   * restore of the server's database took it back) leaves out commits this
   * checkout has: only a history run, or a conversation's move, takes it
   * (`rewrites`), and only while it still is the one its `heads` name, which
   * came with what the server says of a restore; any other caller leaves it to
   * the next run. `restore`: a restore of the server's database may have taken
   * the branch back since this checkout recorded its head. With `republish`, a
   * server's head that is an ancestor of the unchanged local one is the
   * restore's: the local head is published again rather than the older one
   * adopted; one that moved on from it is adopted; one that diverged from it
   * is neither, and the step is refused (`history_diverged_after_restore`)
   * until the checkout's head moves (a commit publishes it) or meets the
   * server's. With `hold` (the restore is not known this time), one that
   * doesn't build on the local head waits. `alone`: the caller has the
   * checkout alone already (`changing`). */
  private async mirrorInnerIdle(b: Bench, identity: WorkspaceIdentity, heads?: Readonly<Record<string, string>>, options: { rewrites?: boolean; restore?: "republish" | "hold"; alone?: true } = {}): Promise<{ head: string | null; unchanged: boolean }> {
    if (!b.state.initialized || !this.linkedWorkbench(b) || b.state.blocked?.code === "archived" || b.state.blocked?.code === RESET_UNFINISHED_CODE) return { head: b.state.head, unchanged: true };
    const root = this.workspaceRelative(b);
    if (root && this.sync()?.isLeaving(root)) throw checkoutLeaving(root);
    // Without its pointer, Git would look for a repository above the checkout.
    const gitDirectory = await this.linkedGitDirectory(b);
    if (!gitDirectory || !(await fileExists(gitDirectory))) throw new WorkspaceError("not_initialized", "The checkout has no .git at the moment", true);
    const known = heads && Object.hasOwn(heads, b.config.branch) ? heads[b.config.branch]! : null;
    this.assertInPlace(b);
    // Nothing moved on either side: no request at all, and no Git process
    // either where the checkout's files say so. Whenever a branch moves
    // anywhere in the account, every checkout comes here, and two processes
    // for each took seconds where starting one is slow (macOS, Windows).
    if (known && known === b.state.mirroredHead && !b.state.mirrorAdoption && (await checkoutFilesAt(b.repo, gitDirectory, b.config.branch, known))) return { head: known, unchanged: true };
    const head = await this.innerHead(b);
    if (!head) return { head, unchanged: true };
    const branchRef = `refs/heads/${b.config.branch}`;
    const symbolic = await gitResult(b.config.cwd, ["symbolic-ref", "--quiet", "HEAD"]);
    if (symbolic.code !== 0 || symbolic.stdout.toString().trim() !== branchRef)
      throw new WorkspaceError("mirror_branch_changed", "Switch back to the platform branch to synchronize its history", true);
    const noOperation = async () => {
      for (const marker of WORKBENCH_OPERATION_MARKERS) {
        const location = (await git(b.config.cwd, ["rev-parse", "--git-path", marker])).toString().trim();
        if (await fs.lstat(path.resolve(b.config.cwd, location)).then(() => true, (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        })) throw new WorkspaceError("mirror_git_busy", "Finish the local Git operation before adopting remote history", true);
      }
    };
    const adopt = async (from: string, to: string, why: string) => {
      await noOperation();
      // Merge the index only. The workspace's files are the engine's:
      // checkout/reset --hard here would destroy the changes the checkout
      // holds. Git preserves unrelated staged edits and refuses overlapping ones.
      // The engine is told what this step changes of
      // the files it has from this checkout's own Git (tracked files over
      // the file limit, Git LFS pointers), which no snapshot carries: it
      // writes and deletes those as `git pull` would, and only for this step.
      // It records the step's start durably before the index moves, so a
      // crash anywhere in between is carried out after it too.
      await this.historyHook(b, "start", from, to);
      const move = async () => {
        const index = await gitResult(b.config.cwd, ["read-tree", "-i", "-m", from, to]);
        if (index.code !== 0)
          throw new WorkspaceError("mirror_index_conflict", "Remote history overlaps the local index; commit or unstage local staged changes and retry synchronization", true);
        // The reflog says why the branch moved under whoever works in the checkout, and so does the log.
        await git(b.config.cwd, ["update-ref", "-m", `worker: ${why}`, branchRef, to, from]);
      };
      // No command starts between the two: a `git commit` there would put what others changed into a commit on the old head.
      await (options.alone ? move() : this.gate.alone(b.config.id, move));
      this.options.log?.(`the branch of ${JSON.stringify(this.workspaceRelative(b) ?? b.config.branch)} moved from ${from.slice(0, 12)} to ${to.slice(0, 12)}: ${why}`);
      await this.historyHook(b, "done", from, to);
      b.state.head = to;
      b.state.mirroredHead = to;
      delete b.state.mirrorAdoption;
      await this.save(b);
      return { head: to, unchanged: false };
    };
    if (b.state.mirrorAdoption) {
      const { from, to } = b.state.mirrorAdoption;
      const ran = await historyStepRan(b.config.cwd, head, from, to);
      // The index is at `to` already, and only the branch is left to follow
      // it (a crash between read-tree and the ref update).
      if (ran && head === from) return adopt(from, to, "finishes a move to the server's head that a restart interrupted");
      // The ref update completed before a restart, or the user made another
      // commit since. `to` is the last adopted baseline only where the step
      // ran: the branch holds `to`, or the index holds its versions of what
      // the step changed (a crash between read-tree and the ref update). A
      // step that did not get that far (a crash before read-tree, a merge or
      // staged changes in its way) is undone: `from` stays the baseline, and
      // what the server holds now is decided on below, since `to` may have
      // been replaced there meanwhile. The engine carries out what reached
      // the index (its start recorded).
      await this.historyHook(b, "done", from, to);
      b.state.mirroredHead = ran ? to : from;
      b.state.head = head;
      delete b.state.mirrorAdoption;
      await this.save(b);
    }
    // The same as Git says it, or after a move that a restart interrupted.
    if (head === b.state.mirroredHead && known === head) return { head, unchanged: true };
    const history = await this.history(b, identity);
    // The history scope never provisions: a project's repository exists
    // before any of its branches does.
    const remote = await this.remoteHead(history.storage, b.config.repositoryId, b.config.branch, !history.scoped);
    const fetchRemote = async (commit: string) => {
      // The commits and directory listings it lacks, never the whole project,
      // but down to the local head: what follows compares the two. Answers
      // whether it got that far.
      let comparable = true;
      if (history.gitProtocol) {
        await fetchBranchHead(b.repo, b.config.branch, commit);
        comparable = await connectHistory(b.repo, b.config.branch, head, commit);
      } else if (!(await this.hasCommit(b.repo, commit))) await this.unbundleInto(b, await history.storage.downloadBundle(b.config.repositoryId));
      // Downloading may take time: never replace a commit made meanwhile.
      if ((await this.innerHead(b)) !== head)
        throw new WorkspaceError("mirror_head_changed", "Checkout changed while fetching history; retry synchronization", true);
      return comparable;
    };
    const take = async (commit: string, why: string) => {
      // Git takes no index here with a name this disk can't hold (Windows). A
      // checkout that stayed at its older commit would publish the next one
      // made in it over the newer ones: it is taken away from Git, as if the
      // branch had never been installed here. Its files stay.
      await refuseUnheldNames(b, commit).catch(async (error: unknown) => {
        if (!(error instanceof WorkspaceError && error.code === UNHELD_NAMES_CODE)) throw error;
        await noOperation();
        await this.uninstallLinked(b, head);
        this.log(`${JSON.stringify(this.workspaceRelative(b) ?? b.config.branch)} is no checkout any more, its files stay: ${error.message}`);
        throw error;
      });
      // The file versions the new head changed: from the synced files where
      // they hold them, else from storage. The index-only merge and the
      // checkout's `git diff` then need nothing from the network.
      if (history.gitProtocol) await completeTree(b.repo, b.config.cwd, commit, head);
      b.state.mirrorAdoption = { from: head, to: commit };
      await this.save(b);
      const adopted = await adopt(head, commit, why);
      if (history.gitProtocol) this.consolidatePacks(b.repo);
      return adopted;
    };
    const mirrored = b.state.mirroredHead;
    if (head === mirrored) {
      if (!remote || remote === head) return { head, unchanged: true };
      const comparable = await fetchRemote(remote);
      if (await isAncestor(b.repo, head, remote)) return take(remote, "the server has newer commits of this branch");
      if (!options.rewrites) return { head, unchanged: true };
      if (options.restore === "hold")
        throw new WorkspaceError(HISTORY_RESTORE_UNKNOWN_CODE, `The server's head of ${b.config.branch} leaves out commits this checkout has, and whether a restore of the server's database took it back is not known yet: tried again once the checkout inventory is read`, true);
      if (heads && known !== remote)
        throw new WorkspaceError("mirror_head_changed", `The server's head of ${b.config.branch} changed while the checkouts' history was synchronized; retry synchronization`, true);
      if (options.restore !== "republish")
        return take(remote, comparable ? "the branch was rewritten elsewhere, without some of the commits it had here" : "the server's head is far ahead, or the branch was rewritten elsewhere");
      // A server's head behind this checkout's after a restore of the
      // server's database is the restore's: published again below.
      if (!(await isAncestor(b.repo, remote, head)))
        throw new WorkspaceError(HISTORY_DIVERGED_AFTER_RESTORE_CODE, `The server's database was restored, and the server's head of ${b.config.branch} (${remote.slice(0, 12)}) diverged from this checkout's (${head.slice(0, 12)}) since: this checkout keeps its commits and takes neither side; merge the server's branch (or reset to it) and commit to publish`, true);
      this.options.log?.(`the server's head of ${b.config.branch} (${remote.slice(0, 12)}) is behind this checkout's (${head.slice(0, 12)}) after a restore of the server's database: this checkout publishes its head again`);
    } else if (remote && remote !== head && mirrored && remote !== mirrored) {
      // Both sides moved since the last step. A server's head that holds this
      // checkout's new commits already has others on top of them: this
      // checkout published them and never learned it (the answer was lost, the
      // worker or its machine stopped), and someone went on from there.
      // Publishing them again would take those later commits off the branch.
      // Going back to a commit this checkout had before is its user's own
      // rewind, which is published like any other change.
      const comparable = await fetchRemote(remote);
      const rewound = !(await this.hasCommit(b.repo, mirrored)) || (await isAncestor(b.repo, head, mirrored));
      if (!rewound && (await isAncestor(b.repo, head, remote))) return take(remote, "the server has newer commits of this branch");
      // So far ahead that it can't be told yet: nothing is published over it
      // meanwhile, and the next try fetches further back.
      if (!rewound && !comparable)
        throw new WorkspaceError("mirror_ancestry_unknown", `The server's head of ${b.config.branch} (${remote.slice(0, 12)}) is too far ahead to tell yet whether it has this checkout's commits (${head.slice(0, 12)}); retry synchronization, which fetches more of its history`, true);
    }
    if (remote !== head) {
      const ref = `refs/r5d/mirror/${b.config.branch}`;
      await git(b.repo, ["update-ref", ref, head]);
      const file = path.join(b.directory, `mirror-${randomUUID()}.bundle`);
      // Only what storage lacks: every head it holds that this repository
      // has, and the shallow boundary, are left out.
      const exclude = await publicationExclusions(b.repo, head, [...Object.values(heads ?? {}), ...(remote ? [remote] : [])]);
      await git(b.repo, ["bundle", "create", file, ref, ...exclude.map((oid) => `^${oid}`)]);
      const bytes = await readRegular(file, STORAGE_LIMITS.blobBytes);
      await fs.rm(file, { force: true });
      const operationId = `mirror-${randomUUID()}`;
      const force = await this.forcePublishSupported(history.storage);
      await this.uploadBundle(history.storage, bytes, operationId, operationId);
      const result = await history.storage.mutate<{ head: string }>({
        method: "repository.publish",
        operationId,
        repositoryId: b.config.repositoryId,
        branch: b.config.branch,
        expectedHead: remote,
        commit: head,
        bundleId: operationId,
        ...(force ? { force: true } : {}),
      });
      if (result.head !== head) throw new WorkspaceError("invalid_response", "Mirror receipt head mismatch");
    }
    b.state.mirroredHead = head;
    b.state.head = head;
    await this.save(b);
    return { head, unchanged: false };
  }
  /** The repositories whose packs are being consolidated, and whether one was asked for again meanwhile. */
  private readonly packing = new Map<string, { again: boolean; task: Promise<void> }>();
  /** Consolidates a repository's packs where it's time (`maintainPacks`), beside everything else that Git does there. */
  private consolidatePacks(repo: string) {
    const running = this.packing.get(repo);
    if (running) running.again = true;
    if (running || this.closing) return;
    const entry = { again: false, task: Promise.resolve() };
    this.packing.set(repo, entry);
    entry.task = maintainPacks(repo, this.ending.signal).catch(() => undefined).then(() => {
      this.packing.delete(repo);
      if (entry.again) this.consolidatePacks(repo);
    });
  }
  /** Ends what runs in the background, with the authority. */
  private readonly ending = new AbortController();
  private async endBackground() {
    this.ending.abort();
    await Promise.allSettled([...this.packing.values()].map((entry) => entry.task));
  }
  /** Tells the workspace engine that this checkout's history step from
   * `from` to `to` starts or is done (`historyStepStarting`,
   * `historyStepDone`); a failure is logged, never the step's. */
  private async historyHook(b: Bench, moment: "start" | "done", from: string, to: string) {
    const sync = this.sync(), root = sync ? this.workspaceRelative(b) : null;
    if (!sync || !root) return;
    try {
      if (moment === "start") await sync.historyStepStarting(root, from, to);
      else await sync.historyStepDone(root, from, to);
    } catch (error) {
      this.options.log?.(`the files ${JSON.stringify(root)} has from its own Git do not follow the history step ${from.slice(0, 12)}..${to.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /** Synchronizes one project checkout's history now (its history step). A
   * checkout whose reset stopped half way is finished here first (the
   * history steps of every checkout, after a changed inventory revision, a
   * start or a reconnection, try it again). `heads` and `options`: see
   * mirrorInnerIdle. */
  async mirror(identity: WorkspaceIdentity, heads?: Readonly<Record<string, string>>, options?: { rewrites?: boolean; restore?: "republish" | "hold" }) {
    const b = await this.bench(identity);
    if (!this.linkedWorkbench(b)) return { head: b.state.head, unchanged: true };
    if (b.state.blocked?.code === RESET_UNFINISHED_CODE) {
      await this.finishReset(b, identity);
      return { head: b.state.head, unchanged: false };
    }
    return this.serial(b, () => this.mirrorInnerIdle(b, identity, heads, options));
  }
  /** Installs the checkout `identity` names unless it is installed:
   * every live branch gets a checkout on every worker that holds a workspace,
   * in the background, around the files the engine delivered for it from the
   * snapshot. A checkout the snapshot does not list (yet) is never
   * installed: its Git data would be published as ordinary files.
   * `sourceBranch` is the branch whose merge base a shallow checkout keeps. */
  async installCheckout(identity: WorkspaceIdentity, install: { sourceBranch?: string | null } = {}) {
    const b = await this.bench(identity);
    if (!this.linkedWorkbench(b) || b.state.blocked?.code === "archived") return { installed: false, head: b.state.head };
    if (b.state.blocked?.code === RESET_UNFINISHED_CODE) {
      await this.finishReset(b, identity);
      return { installed: true, head: b.state.head };
    }
    if (b.state.initialized) return { installed: false, head: b.state.head };
    const sync = this.sync(), root = this.workspaceRelative(b);
    if (!sync || !root || !sync.delivered(root)) return { installed: false, head: b.state.head };
    const result = await this.changing(b, () => this.hydrateLinkedIdle(b, identity, install));
    return { installed: true, head: result.head };
  }
  /** Whether the checkout `workbenchId` names is installed, or cannot be:
   * its branch was deleted (archived) or it is blocked. An installation that
   * stopped part way is not settled: it is tried again. A checkout
   * this process has not registered yet is read from the store, without
   * registering it (registration waits for the engine's first copy). */
  checkoutSettled(workbenchId: string): boolean {
    let record: { config: unknown; state: WorkspaceState } | undefined;
    const b = this.benches.get(workbenchId);
    if (b) record = { config: b.config, state: b.state };
    else {
      try {
        const stored = this.store.workbench(workbenchId);
        if (stored) record = { config: stored.manifest, state: stored.state };
      } catch {
        // An unreadable record is the registration's to report.
        return false;
      }
    }
    if (!record) return false;
    const { config, state } = record;
    return state.initialized || (!!state.blocked && !installationInterrupted(config, state));
  }
  /** Commit the checkout's working tree to its own history on the user's behalf. The caller has the checkout alone. */
  private async commitInnerIdle(b: Bench, identity: WorkspaceIdentity, message: string, expectedTreeHash?: string): Promise<{ head: string; unchanged?: boolean }> {
    if (!b.state.initialized) throw new WorkspaceError("not_initialized", "Hydrate first", true);
    // What is committed is the index: it must hold what was reviewed.
    const staged = await this.stageAll(b, (args, input) => git(b.config.cwd, args, input), expectedTreeHash);
    if (expectedTreeHash && staged !== expectedTreeHash)
      throw new WorkspaceError("conflict", "Worker files differ from the reviewed server snapshot; synchronize and refresh before committing", true);
    const before = await this.innerHead(b);
    if (before && staged === (await git(b.config.cwd, ["rev-parse", `${before}^{tree}`])).toString().trim()) return { head: before, unchanged: true };
    await git(b.config.cwd, ["commit", "--quiet", "--allow-empty", "-m", message], undefined, undefined, undefined, { env: await this.projectGitEnvironment(b) });
    const head = (await this.innerHead(b))!;
    await this.mirrorInnerIdle(b, identity, undefined, { alone: true });
    return { head };
  }
  /** Installs a project checkout of the account workspace from its mirror,
   * around the files the engine delivered from the snapshot: never with the
   * branch head's files, so what differs from the head shows as ordinary
   * changes. A checkout whose directory the engine has not delivered is
   * refused before anything changed; after a reset (`restored`), which wrote
   * the directory's files from the current snapshot itself, one the snapshot
   * lists. Over Git's protocol the checkout is a shallow, blobless
   * partial clone whose current file versions come from those files.
   * `preparation`: it installs the checkout for a call that needs it
   * (`ensureHydrated`); a refusal before the checkout changed is then one
   * before admission, so that call is refused definitely. An
   * installation that stopped part way (the worker stopped, a step failed)
   * keeps its block and is carried out again here, around the same files
   * (`installationInterrupted`). */
  private async hydrateLinkedIdle(b: Bench, identity: WorkspaceIdentity, install: { sourceBranch?: string | null; restored?: boolean } = this.options.checkoutHints?.(b.config.id) ?? {}, preparation = false): Promise<{ head: string }> {
    await this.assertAvailable(b, installationInterrupted(b.config, b.state));
    if (b.state.initialized) return { head: b.state.head ?? "" };
    if (install.restored) await this.assertListed(b, this.engine());
    else this.assertDelivered(b, this.engine());
    // Up to the block below nothing of the checkout changes: these only read
    // storage and fetch history into the repository. What stops them (a read
    // storage or the server refused, a history download) changed nothing.
    const { history, source } = await (async () => {
      const history = await this.history(b, identity);
      return { history, source: await this.linkedInstallSource(b, history) };
    })().catch((error: unknown) => {
      throw preparation ? refusedBeforeAdmission(error) : error;
    });
    b.state.blocked = { code: HYDRATION_INCOMPLETE_CODE, message: INSTALLATION_INTERRUPTED_MESSAGE };
    await this.save(b);
    await this.installLinkedWorktree(b, source.visible);
    await this.configureLinkedRemote(b);
    await this.settleInstalledIndex(b, history.gitProtocol);
    if (history.gitProtocol) {
      // So `git merge <source>` works in a shallow checkout. Best effort: the
      // checkout is complete without it.
      if (install.sourceBranch) await deepenToMergeBase(b.repo, b.config.branch, install.sourceBranch).catch(() => undefined);
      this.consolidatePacks(b.repo);
    }
    b.state.initialized = true;
    b.state.head = source.mirror ?? source.visible;
    b.state.mirroredHead = source.mirror;
    b.state.blocked = null;
    delete b.state.publishedMetadata;
    await this.save(b);
    return { head: b.state.head ?? "" };
  }
  /** Every file version of the checkout's HEAD in its repository: the synced
   * files supply those they hold exactly, storage the rest. */
  private async completeCheckout(b: Bench) {
    const head = await this.innerHead(b);
    if (head) await completeTree(b.repo, b.config.cwd, head);
  }
  /** What a checkout `installLinkedWorktree` just installed still lacks:
   * every file version of its HEAD in the repository (a bundle brought them
   * all; over Git's protocol the synced files supply them, storage the rest),
   * then the index's stat data, which needs them (`refreshIndex`). Best
   * effort: Git fetches a version a command needs that this left out. */
  private async settleInstalledIndex(b: Bench, gitProtocol: boolean) {
    const complete = gitProtocol ? await this.completeCheckout(b).then(() => true, () => false) : true;
    if (complete) await this.refreshIndex(b);
  }
  /** Records the stat data of each file in the checkout's index that holds
   * its index version, as `git status` does before it compares anything: a
   * file matched once is not read again. Comparing a file whose attributes
   * ask for line-ending normalization (`text=auto`) reads its index version,
   * which a blobless repository fetches on its own, one request per file,
   * so this runs only once every version of the index is here.
   * Best effort: Git refreshes the index at the checkout's next `git status`.
   * Changes none of the checkout's files; one deleted or changed stays so. */
  private async refreshIndex(b: Bench) {
    await gitResult(b.config.cwd, ["update-index", "-q", "--ignore-missing", "--refresh"], undefined, { timeoutMs: 120_000 }).catch(() => undefined);
  }
  /** What a linked checkout is installed at: the branch's mirrored head as
   * storage holds it now (whoever works in the checkout next commits on it),
   * with its history fetched, peeled to the branch's own history. */
  private async linkedInstallSource(b: Bench, history: History): Promise<{ visible: string; mirror: string | null }> {
    const mirror = await this.remoteHead(history.storage, b.config.repositoryId, b.config.branch);
    if (mirror) {
      // Shallow for a branch new to a shallow repository, else only what the
      // repository lacks; never a whole-project download.
      if (history.gitProtocol) await fetchBranchHead(b.repo, b.config.branch, mirror);
      else if (!(await this.hasCommit(b.repo, mirror))) await this.unbundleInto(b, await history.storage.downloadBundle(b.config.repositoryId));
    }
    let visible = mirror;
    // Platform snapshots above the branch's recorded base are leftovers of an
    // earlier per-project workspace model and peel away. The base itself is
    // the branch's own history whoever committed it: a "Branch working tree"
    // commit an older release carried from the source checkout is what such
    // a branch was created from, and installing
    // below it would leave this worker at another head than the one that
    // created the branch, with the base's content as dirty files, and its next
    // mirror push would rewind the branch for everyone. A shallow boundary
    // reached while peeling is deepened. (A branch a current release carries
    // starts at the source's head, its base; the carried files are
    // uncommitted changes in its workspace directory.)
    while (visible && visible !== b.config.baseCommitHash && (await this.platformSnapshot(b.repo, visible))) {
      const parent = history.gitProtocol ? await firstParentDeepening(b.repo, b.config.branch, visible) : await this.firstParent(b.repo, visible);
      if (!parent) break;
      visible = parent;
    }
    if (!visible && b.config.baseCommitHash) {
      if (history.gitProtocol) await fetchCommit(b.repo, b.config.baseCommitHash).catch(() => undefined);
      if (await this.hasCommit(b.repo, b.config.baseCommitHash)) visible = b.config.baseCommitHash;
    }
    // A branch with neither a mirrored head nor a reachable base has no history
    // yet; it is never installed empty.
    if (!visible) throw new WorkspaceError("empty_repository", "The branch has no history on storage yet, so its checkout cannot be installed");
    return { visible, mirror };
  }
  /** Installs the checkout around the files its directory holds (the
   * snapshot's, never the branch head's): its branch at `visible`, the
   * worktree registered with `--no-checkout`, the index read from `visible`
   * (its stat data comes once the file versions are here: `refreshIndex`),
   * and the empty directory of each submodule it does not initialize. Writes
   * none of the checkout's files, so an installation that stopped part way
   * is carried out again here: its registration is removed first, as a
   * leftover one is. */
  private async installLinkedWorktree(b: Bench, visible: string) {
    const destination = path.join(b.config.cwd, ".git");
    if (await fs.lstat(destination).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; })) {
      // A registration an interrupted removal left behind (a deleted
      // checkout's, or one an older release retired) is this worktree's own:
      // installing around it would keep its old branch head under a newer
      // recorded head, so it is finished here and the checkout installed
      // afresh at `visible`. Any other `.git` is left as it was.
      const leftover = await this.linkedGitDirectory(b).catch(() => null);
      if (!leftover) return;
      await this.removeLinkedRegistration(b, leftover);
    }
    await refuseUnheldNames(b, visible);
    await fs.mkdir(b.config.cwd, { recursive: true, mode: 0o700 });
    await noSymlinkAncestors(b.config.cwd);
    // A branch of this name that someone made in the project's repository
    // before (`git branch`, `git worktree add -b`) moves to the server's head;
    // its reflog and the log say so.
    const branchRef = `refs/heads/${b.config.branch}`, earlier = await gitResult(b.repo, ["rev-parse", "--verify", "--quiet", branchRef]);
    await git(b.repo, ["update-ref", "-m", "worker: the branch's checkout is set up here, at the server's head", branchRef, visible]);
    const before = earlier.code === 0 ? earlier.stdout.toString("utf8").trim() : visible;
    if (before !== visible) this.options.log?.(`the branch of ${JSON.stringify(this.workspaceRelative(b) ?? b.config.branch)} moved from ${before.slice(0, 12)} to ${visible.slice(0, 12)}: its checkout is set up here, at the server's head`);
    // The sync engine learns of the checkout (its index, tracked paths and
    // Git directories) once the queue that installs it drains.
    this.syncCheckoutsChanged = true;
    const staging = path.join(b.directory, worktreeName());
    await git(b.repo, ["worktree", "add", "--no-checkout", "--force", staging, b.config.branch]);
    const pointer = /^gitdir: (.+?)\s*$/.exec((await readRegular(path.join(staging, ".git"), 4096)).toString("utf8"));
    if (!pointer || !path.isAbsolute(pointer[1]!)) throw new WorkspaceError("unsafe_git", "Invalid linked worktree pointer");
    const gitDirectory = path.normalize(pointer[1]!);
    if (!directlyInside(gitDirectory, path.join(b.repo, "worktrees"))) throw new WorkspaceError("unsafe_git", "Linked worktree belongs to another repository");
    await fs.writeFile(destination, `gitdir: ${gitPath(gitDirectory)}\n`, { mode: 0o600, flag: "wx" });
    await fs.writeFile(path.join(gitDirectory, "gitdir"), `${gitPath(destination)}\n`, { mode: 0o600 });
    await removeDirectory(staging);
    // The index alone: `git reset --mixed` would also refresh its stat data,
    // comparing every file with its index version, and in a blobless
    // repository a file whose attributes ask for line-ending normalization
    // (`* text=auto`) then fetches its version on its own: 10,170 requests
    // one at a time for a large repository, past this command's bound.
    // `read-tree` reads no file version.
    await git(b.config.cwd, ["read-tree", visible], undefined, undefined, undefined, { timeoutMs: 120_000 });
    await createSubmoduleDirectories(b.config.cwd);
  }

  // ---- A linked checkout's Git registration ----------------------------------

  /** The administrative directory a linked checkout's `.git` pointer names,
   * or null when the checkout has no `.git`. Anything else is refused. */
  private async linkedGitDirectory(b: Bench): Promise<string | null> {
    const destination = path.join(b.config.cwd, ".git");
    const stat = await fs.lstat(destination).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!stat) return null;
    if (!stat.isFile()) throw new WorkspaceError("unsafe_git", "The checkout's .git is not a linked worktree pointer", true);
    const pointer = /^gitdir: (.+?)\s*$/.exec((await readRegular(destination, 4096)).toString("utf8"));
    const gitDirectory = pointer && path.isAbsolute(pointer[1]!) ? path.normalize(pointer[1]!) : null;
    if (!gitDirectory || !directlyInside(gitDirectory, path.join(b.repo, "worktrees")))
      throw new WorkspaceError("unsafe_git", "The checkout's .git names another repository", true);
    return gitDirectory;
  }
  /** Removes an installed linked checkout's Git registration and leaves its
   * files. Each step can be repeated, and the `.git` pointer goes last: it is
   * what names the rest, so an interrupted removal is found and finished by
   * the next. Only a checkout whose own pointer names `gitDirectory` is
   * passed here, so the branch ref removed with it is that checkout's. */
  private async removeLinkedRegistration(b: Bench, gitDirectory: string) {
    await removeDirectory(gitDirectory, { force: true });
    for (const ref of [`refs/heads/${b.config.branch}`, `refs/r5d/mirror/${b.config.branch}`])
      if ((await gitResult(b.repo, ["show-ref", "--verify", "--quiet", ref])).code === 0) await git(b.repo, ["update-ref", "-d", ref]);
    await fs.rm(path.join(b.config.cwd, ".git"), { force: true });
  }
  /** Whether a project checkout's manifest row can go: its branch was
   * deleted (its checkout archived), or nothing is checked out (a linked
   * checkout never set up; its directory may hold the branch's workspace
   * files, which are not a checkout), and no process started from it still
   * runs. A removal an interruption left half done is finished. A workbench
   * of the layout before linked checkouts is gone only once its directory
   * is. The authority keeps every registration: a conversation that approves
   * one again, or the next installation of every checkout, reaches it. */
  async checkoutGone(workbenchId: string): Promise<boolean> {
    const b = this.benches.get(workbenchId);
    // A row the authority has not registered yet belongs to a request in flight.
    if (!b || b.config.rootProfile !== "project" || this.registrations.has(workbenchId) || this.hydrations.has(workbenchId)) return false;
    const archived = b.state.blocked?.code === "archived";
    let leftover: string | null = null;
    if (!archived) {
      if (b.state.initialized || b.state.blocked || b.state.head !== null) return false;
      if (this.linkedWorkbench(b)) leftover = await this.linkedGitDirectory(b).catch(() => null);
      else if (await fileExists(b.config.cwd)) return false;
    }
    if (!leftover && !this.store.hasUnsettledRun(b.config.id)) return true;
    return this.changing(b, async () => {
      if (this.store.hasUnsettledRun(b.config.id)) await this.refresh(b);
      if (this.store.hasUnsettledRun(b.config.id)) return false;
      if (b.state.blocked?.code === "archived") return true;
      // A request may have set the checkout up while this waited for it.
      if (b.state.initialized || b.state.blocked || b.state.head !== null) return false;
      const registration = this.linkedWorkbench(b) ? await this.linkedGitDirectory(b).catch(() => null) : null;
      if (registration) await this.removeLinkedRegistration(b, registration);
      return true;
    });
  }
  async publish(identity: WorkspaceIdentity, options: { allowLargeDiff?: boolean; allowBlockedConflict?: boolean; id?: string; history?: boolean } = {}) {
    const b = await this.bench(identity);
    // An identified publication (one worktree step of a backend worker
    // operation) records a durable receipt under its ID. Its replay returns the
    // original result, so an interrupted operation reconciles the worktree
    // instead of publishing it again.
    if (options.id !== undefined) return this.publishWithReceipt(b, identity, options.id, options);
    return this.publishSnapshots(this.engine(), b, identity, options);
  }
  /** A publish receipt is bound to its conversation and to the options that
   * shaped it; the same ID with other input is refused, never replayed. */
  private publishFingerprint(identity: WorkspaceIdentity, options: { allowLargeDiff?: boolean; allowBlockedConflict?: boolean; history?: boolean }) {
    return {
      method: "publish", sessionId: identity.sessionId, allowLargeDiff: options.allowLargeDiff === true, allowBlockedConflict: options.allowBlockedConflict === true,
      ...(options.history === true ? { history: true } : {}),
    };
  }
  /** The same effects as an anonymous publication, under the checkout's
   * queue, admitted once per receipt ID. `history` publishes the checkout's
   * own history alone: a backend sync publishes the workspace with
   * its first checkout and then each other checkout's history, instead of a
   * whole workspace cycle per checkout. Before the engine opens nothing is
   * admitted. */
  private publishWithReceipt(b: Bench, identity: WorkspaceIdentity, id: string, options: { allowLargeDiff?: boolean; allowBlockedConflict?: boolean; history?: boolean }) {
    const fingerprint = this.publishFingerprint(identity, options);
    if (this.inWorkspace(b) && options.history === true)
      return this.serial(b, () => this.productAction(b, id, fingerprint, () => this.mirrorInnerIdle(b, identity)));
    // The checkout's queue is held for the receipt: the checkout's own
    // history step runs under it directly (`queueHeld`).
    return this.serial(b, () => this.productAction(b, id, fingerprint, () => this.publishSnapshots(this.engine(), b, identity, { ...options, asked: true }, true), async () => {
      this.engine();
    }));
  }
  /** A publication: a cycle now, or a remediation's
   * confirmation (`allowBlockedConflict`, with `allowLargeDiff` for large
   * content), then a project checkout's own history. `head` is null: the
   * base's `sequence` is what was integrated. A confirmation also answers
   * what its publication changes in the workspace (`publishedChanges`).
   * `queueHeld`: the caller holds
   * the checkout's queue (a publication with a receipt), so its history step
   * must not queue behind it (it would wait for itself). Neither the cycle
   * nor the confirmation waits for a checkout queue: a removal or move the
   * cycle meets for a busy queue is deferred until the queue drains. `asked`:
   * a person asked for the synchronization. */
  private async publishSnapshots(sync: WorkspaceSync, b: Bench, identity: WorkspaceIdentity, options: { allowLargeDiff?: boolean; allowBlockedConflict?: boolean; asked?: boolean }, queueHeld = false) {
    // A remediation's publication is its confirmation, from
    // whichever of its rows it comes. `unchanged` says whether the cycle it
    // ran sent nothing (`r5dctl workspace sync`'s `no_change`).
    const outcome = options.allowBlockedConflict === true
      ? await sync.confirm({ largeContent: options.allowLargeDiff === true })
      : await sync.sync({ asked: options.asked });
    const root = this.linkedWorkbench(b) ? this.workspaceRelative(b) : null;
    if (root && outcome.leaving?.includes(root)) throw checkoutLeaving(root);
    if (this.linkedWorkbench(b))
      await (queueHeld ? this.mirrorInnerIdle(b, identity) : this.serial(b, () => this.mirrorInnerIdle(b, identity)));
    return { head: null, unchanged: !outcome.published, sequence: outcome.sequence, ...(outcome.publishedChanges ? { publishedChanges: outcome.publishedChanges } : {}) };
  }
  /** Inspect only a durable publish receipt: never publishes on lookup. A
   * pending receipt is an admitted publication whose outcome is not proven. */
  async publishResult(identity: WorkspaceIdentity, input: { id: string; allowLargeDiff?: boolean; allowBlockedConflict?: boolean; history?: boolean }) {
    const b = await this.bench(identity, new Set(), true);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(input.id)) throw new WorkspaceError("invalid_input", "Invalid product action ID");
    return this.serial(b, async () => {
      const bytes = await readRegular(path.join(b.directory, `product-${sha256(input.id)}.json`), 1024 * 1024).catch(error => {
        if (error.code === "ENOENT") throw new WorkspaceError("not_found", "No publish receipt exists on this worker");
        throw error;
      });
      const receipt = JSON.parse(bytes.toString());
      if (receipt.hash !== sha256(canonicalJson(this.publishFingerprint(identity, input))))
        throw new WorkspaceError("operation_payload_mismatch", "Publish receipt belongs to another operation or conversation");
      return receipt.state === "completed"
        ? { state: "completed" as const, result: receipt.result as { head: string | null; unchanged?: boolean } }
        : { state: "unknown" as const, result: null };
    });
  }
  private async publishIdle(b: Bench, identity: WorkspaceIdentity, message = "Destination workspace snapshot", allowLargeDiff = false, projectIdentity = false): Promise<{ head: string; unchanged?: boolean }> {
    if (!b.state.initialized) throw new WorkspaceError("not_initialized", "Hydrate or explicitly seed first");
    const storage = await this.storage(b, identity);
    const latest = await storage.read<{ head: string | null }>({
      method: "repository.get",
      repositoryId: b.config.repositoryId,
      branch: b.config.branch,
    });
    if (latest.head !== b.state.head) {
      b.state.blocked = {
        code: "conflict",
        message: `Canonical head differs from workbench base ${b.state.head ?? "empty"}; dirty files/index retained. Review and reconcile manually.`,
      };
      await this.save(b);
      throw new WorkspaceError("conflict", b.state.blocked.message);
    }
    // A confirmed large publication carries what the size rule would refuse.
    const tree = await snapshotTree(b.repo, b.config.cwd, b.state.head, undefined, allowLargeDiff ? { unexplainedLimitBytes: Number.POSITIVE_INFINITY } : {});
    if (b.state.head && tree === (await git(b.repo, ["rev-parse", `${b.state.head}^{tree}`])).toString().trim())
      return { head: b.state.head, unchanged: true };
    if (!allowLargeDiff) {
      const base = b.state.head ?? (await git(b.repo, ["hash-object", "-t", "tree", "--stdin"], "")).toString().trim();
      let diff: Buffer;
      try {
        diff = await git(b.repo, ["diff", "--binary", "--no-ext-diff", "--no-textconv", base, tree]);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "git_failed")
          throw new WorkspaceError("too_large", "Source diff exceeds the 5242880-byte automatic publication limit");
        throw error;
      }
      if (diff.length > 5 * 1024 * 1024)
        throw new WorkspaceError("too_large", "Source diff exceeds the 5242880-byte automatic publication limit");
    }
    const commit = (
      await git(b.repo, ["commit-tree", tree, ...(b.state.head ? ["-p", b.state.head] : [])], `${message}\n`, undefined, undefined, projectIdentity ? { env: await this.projectGitEnvironment(b) } : {})
    )
      .toString()
      .trim();
    await git(b.repo, ["update-ref", this.canonicalRef(b), commit]);
    const bundleFile = path.join(b.directory, `${randomUUID()}.bundle`);
    await git(b.repo, ["bundle", "create", bundleFile, this.canonicalRef(b)]);
    const bytes = await readRegular(bundleFile, STORAGE_LIMITS.blobBytes);
    const operationId = `ws-${randomUUID()}`,
      blobId = `ws-${randomUUID()}`;
    // Automatic publication deliberately leaves the user's checkout metadata
    // alone. Record proof of an unchanged clean index so a later worker transfer
    // may refresh it, while refusing any staged/ref edits after publication.
    try {
      if (this.linkedWorkbench(b)) {
        delete b.state.publishedMetadata;
        throw new Error("linked_worktree_metadata_is_owned_by_git");
      }
      const metadata = path.join(b.config.cwd, ".git"), ref = `refs/heads/${b.config.branch}`;
      const localHead = (await readRegular(path.join(metadata, ref), 1024)).toString().trim();
      const index = await readRegular(path.join(metadata, "index"), 8 * 1024 * 1024);
      if ((await readRegular(path.join(metadata, "HEAD"), 1024)).toString() !== `ref: ${ref}\n`) throw new Error("modified_head");
      const previous = b.state.publishedMetadata;
      if (!previous || previous.head !== localHead || previous.indexHash !== sha256(index)) {
        if (!b.state.head || localHead !== b.state.head) throw new Error("modified_ref");
        const inspect = path.join(b.repo, "publication-inspection-index");
        await fs.writeFile(inspect, index, {mode:0o600});
        if ((await git(b.repo,["write-tree"],undefined,inspect)).toString().trim() !== (await git(b.repo,["rev-parse",`${localHead}^{tree}`])).toString().trim()) throw new Error("staged_changes");
        b.state.publishedMetadata = {head:localHead,indexHash:sha256(index)};
      }
    } catch { delete b.state.publishedMetadata; }
    b.state.blocked = {
      code: "publication_unknown",
      operationId,
      commit,
      message:
        "Publication attempt is in progress/unknown. Inspect original storage operation; NEVER retry under a new ID. Workbench and prepared commit retained.",
    };
    await this.save(b);
    await this.uploadBundle(storage, bytes, blobId, operationId);
    const result = await storage.mutate<{ head: string }>({
      method: "repository.publish",
      operationId,
      repositoryId: b.config.repositoryId,
      branch: b.config.branch,
      expectedHead: b.state.head,
      commit,
      bundleId: blobId,
    });
    if (result.head !== commit)
      throw new WorkspaceError("invalid_response", "Publication receipt head mismatch; inspect original operation");
    b.state.head = commit;
    b.state.blocked = null;
    await this.save(b);
    return { head: commit };
  }
  /** Session artifacts live beside the checkouts, never in them, so their
   * transfer does not queue behind a checkout's synchronization: the store
   * serializes per content object itself. The bench lookup is the
   * authorization that this session is routed to this worker. */
  private artifactStore() {
    return new SessionArtifactStore(this.config.workspaceRoot ?? this.config.root, path.join(this.config.root, "artifact-cache"));
  }
  /** One bounded read answering which manifest objects this worker holds. */
  async checkArtifacts(identity: WorkspaceIdentity, input: unknown) {
    await this.bench(identity);
    return this.artifactStore().check(identity, input);
  }
  async materializeArtifact(identity: WorkspaceIdentity, input: SessionArtifactChunk) {
    await this.bench(identity);
    return this.artifactStore().materialize(identity, input);
  }
  /** Shell admission is independent of workspace synchronization, and of the Git work of the project's other branches
   * (`beside`). A start that
   * the disk fails before anything of it reached the keeper is refused
   * definitely, with why (a full disk records none). */
  async start(identity: WorkspaceIdentity, input: OperationEnvelope, allowBlockedConflict = false) {
    const delivery = { begun: false };
    try {
      return await this.admit(identity, input, allowBlockedConflict, delivery);
    } catch (error) {
      throw delivery.begun ? error : refuseUnrecordedStart(error, this.config.root);
    }
  }
  /** `delivery.begun`: from here on this start, or an earlier delivery of it,
   * may have reached the keeper. */
  private async admit(identity: WorkspaceIdentity, input: OperationEnvelope, allowBlockedConflict: boolean, delivery: { begun: boolean }) {
    const b = await this.bench(identity);
    const operation = OperationEnvelope.parse(JSON.parse(canonicalJson(input)));
    // Commits made by the command carry the user's identity. A new one is written on the repository's queue, so before
    // the start has its place beside the others (`beside`); a start that is delivered again needs none.
    if (!this.store.run(b.config.id, operation.operationId) && (await this.newGitIdentity(b))) await this.serial(b, () => this.configureGitIdentity(b));
    return this.beside(b, async () => {
      delivery.begun = !!this.store.run(b.config.id, operation.operationId);
      const conflictBlocked = !!b.state.blocked && WORKBENCH_CONFLICT_CODES.has(b.state.blocked.code);
      if (!b.state.initialized || (b.state.blocked && !(allowBlockedConflict && conflictBlocked)))
        // A fresh command has not reached the executor. An existing command's
        // receipt still owns its outcome, even if the checkout is now blocked.
        throw new WorkspaceError("workbench_blocked", b.state.blocked?.message ?? "Initialize workbench first", !this.store.run(b.config.id, operation.operationId));
      if (
        operation.installationId !== this.config.installationId ||
        operation.userId !== identity.userId ||
        operation.sessionId !== identity.sessionId ||
        operation.kind !== "host.shell"
      )
        throw new WorkspaceError("forbidden", "Shell identity does not match approved workbench");
      const payload = ShellPayload.parse(operation.payload);
      if(RESERVED_ARTIFACT_ENV.some(name=>name in payload.env))throw new WorkspaceError('reserved_environment','OTTI_ROOT and OTTI_SESSION_ID are set by the workspace authority');
      const requestedEnv=payload.env,prior=this.store.run(b.config.id, operation.operationId);
      if(!prior||prior.artifactEnvironment){payload.env={...payload.env,...await new SessionArtifactStore(this.config.workspaceRoot ?? this.config.root).environment(identity)};operation.payload=payload;}
      // Its directory may have moved while the start waited (a project renamed).
      if (payload.cwd !== b.config.cwd) throw new WorkspaceError("forbidden_cwd", `The command's directory is not its checkout's, which is ${b.config.cwd}. Nothing was started; repeat the call.`, !prior);
      let route = await this.route(b,identity);
      if (
        operation.fence.installationId !== this.config.installationId ||
        operation.fence.resourceType !== route.workerFence.resourceType ||
        operation.fence.resourceId !== route.workerFence.resourceId
      )
        throw new WorkspaceError("wrong_resource", "Wrong worker resource");
      // Authenticated service request has already checked its current caller fence.
      // Resolve execution ownership here, not in a replaceable gateway's stale route snapshot.
      operation.fence = route.workerFence;
      const hash = await operationPayloadHash(operation);
      this.settleRefusedStarts();
      const previous = this.store.run(b.config.id, operation.operationId);
      if (previous) {
        if (previous.payloadHash !== hash)
          throw new WorkspaceError("operation_payload_mismatch", "Run ID is already bound to another command");
        const refused = this.refusedStarts.get(operation.operationId), state = refused ? refused.state ?? "rejected_reconciliation" : previous.state;
        if (state === "rejected_capacity" || state === "rejected_reconciliation")
          throw new ExecutorError(
            state === "rejected_capacity" ? "capacity_busy" : "reconciliation_required",
            "Original attempt definitively rejected before admission; choose a new operation ID",
            true,
          );
        // Receipt query only, no duplicate start even after unknown delivery.
        const answer = await route.client.poll({ operationId: operation.operationId, userId: identity.userId, sessionId: identity.sessionId, fence: route.workerFence }, 0, 0, 1);
        this.recordStart(b, operation.operationId, previous.startedAt, answer);
        return answer.receipt;
      }
      const admittedAt = new Date().toISOString();
      // Persist same-ID intent before the executor can spawn. A write that
      // fails commits nothing, so no record of an unadmitted run remains.
      this.store.transaction((tx) =>
        tx.insertRun(b.config.id, operation.operationId, { artifactEnvironment: true, sessionId: identity.sessionId, payloadHash: hash, mutating: true, state: "unknown", argv: payload.argv, cwd: payload.cwd, startedAt: admittedAt, updatedAt: admittedAt }),
      );
      delivery.begun = true;
      for (let attempt = 0; ; attempt++) {
        try {
          const receipt = await route.client.start(operation);
          this.recordStart(b, operation.operationId, admittedAt, { receipt });
          return receipt;
        } catch (error) {
          if (!isDefiniteStartRejection(error)) throw error;
          if (error.code !== "stale_fence") {
            // Durable negative receipt, not an absent receipt inferred from polling.
            // Preserve ID/hash so redelivery cannot silently admit after capacity frees.
            this.refusedStart(b, operation.operationId, error.code === "capacity_busy" ? "rejected_capacity" : "rejected_reconciliation");
            throw error; // no retry: later work must be explicitly chosen by the caller
          }
          if (attempt === 2) {
            this.refusedStart(b, operation.operationId, null);
            throw error;
          }
          route = await this.route(b,identity);
          operation.fence = route.workerFence; // same stable ID and payload only, definitive non-admission
        }
      }
    });
  }
  /** Records the state a start's run is in, as its keeper answered. It may
   * have ended already: it could not be started, or it is a repeated start of
   * one that ran while its worker was away. The record says `unknown` where the
   * disk does not take this: `refresh` reads the keeper's receipt. */
  private recordStart(b: Bench, operationId: string, startedAt: string | undefined, { receipt, endedAt }: RunAnswer) {
    const now = new Date().toISOString();
    const stamp = ["completed", "cancelled"].includes(receipt.state) ? { updatedAt: now, completedAt: recordedEnd(endedAt, startedAt, now) } : undefined;
    recorded(() => this.store.transaction((tx) => tx.setRunState(b.config.id, operationId, receipt.state, stamp)));
  }
  /** Starts the keeper refused whose records do not say so yet, since the
   * disk did not take it: what each becomes, or null for one that is deleted
   * (it may be sent again). Until then the record says `unknown`. */
  private readonly refusedStarts = new Map<string, { workbenchId: string; state: "rejected_capacity" | "rejected_reconciliation" | null }>();
  private refusedStart(b: Bench, operationId: string, state: "rejected_capacity" | "rejected_reconciliation" | null) {
    this.refusedStarts.set(operationId, { workbenchId: b.config.id, state });
    this.settleRefusedStarts();
  }
  private settleRefusedStarts() {
    const refused = [...this.refusedStarts];
    if (!refused.length) return;
    const settled = recorded(() =>
      this.store.transaction((tx) => {
        for (const [operationId, { workbenchId, state }] of refused)
          if (state) tx.setRunState(workbenchId, operationId, state);
          else tx.deleteRun(workbenchId, operationId);
      }),
    );
    if (settled) this.refusedStarts.clear();
  }
  /** The registered checkout whose record names a run, whichever
   * conversation approved it last: a conversation that moved to another
   * worker reaches the runs it left here by their ID alone. */
  private recordedBench(operationId: string): Bench {
    for (const b of this.benches.values()) if (this.store.run(b.config.id, operationId)) return b;
    throw new WorkspaceError("run_not_found", "No run with this operation id was admitted on this worker", true);
  }
  /** `locate` says how the run's checkout is found: `workbench`, the one
   * the request's conversation is approved for here; `record`, the
   * one whose record names the run, for a request that names no checkout
   * (`kind: "run"`). Either way the run must belong to the conversation. */
  private async runRoute(identity: WorkspaceIdentity, run: RunIdentity, locate: RunLocation = "workbench") {
    const b = locate === "record" ? this.recordedBench(run.operationId) : await this.bench(identity);
    // A run this workbench never admitted answers not-found, definitively: a
    // client probing an open whose acknowledgement was lost learns that no
    // PTY exists and may open a replacement. Forbidden stays for a run that
    // exists but belongs to another user or session.
    if (run.userId !== identity.userId || run.sessionId !== identity.sessionId)
      throw new WorkspaceError("forbidden", "Run does not belong to this workbench", true);
    const record = this.store.run(b.config.id, run.operationId);
    if (!record)
      throw new WorkspaceError("run_not_found", "No run with this operation id was admitted into this workbench", true);
    if ((record.sessionId??b.config.sessionId)!==identity.sessionId)
      throw new WorkspaceError("forbidden", "Run does not belong to this workbench", true);
    if (record.state === "rejected_capacity" || record.state === "rejected_reconciliation")
      throw new WorkspaceError("run_not_admitted", "This operation was definitively rejected; no executor run exists", true);
    await this.owned();
    const route = await this.route(b,identity);
    if (
      run.fence.installationId !== this.config.installationId ||
      run.fence.resourceType !== route.workerFence.resourceType ||
      run.fence.resourceId !== route.workerFence.resourceId
    )
      throw new WorkspaceError("wrong_resource", "Wrong worker resource", true);
    return { b, route };
  }
  private action<T>(fn: () => Promise<T>): Promise<T> {
    // Register synchronously before any route/auth await; close freezes admission
    // and cannot miss an action which might still invoke the old executor client.
    if (this.closing) return Promise.reject(new WorkspaceError("authority_closed", "Workspace authority is closing", true));
    if (this.actions.size >= ACTIONS_AT_ONCE) return Promise.reject(new WorkspaceError("busy", "This worker has too many requests at once. Nothing was done; repeat the call in a moment.", true));
    const task = Promise.resolve().then(fn);
    this.actions.add(task);
    void task.finally(() => this.actions.delete(task)).catch(() => {});
    return task;
  }
  /** `attach`: the caller is a terminal client reading its screen, which
   * keeps the terminal attached. Inventories never set it. `locate`:
   * see `runRoute`. `ordered` and `tail`: the output in the order it was
   * written, for a keeper that records it (`HostExecutorClient.poll`). */
  async poll(identity: WorkspaceIdentity, run: RunIdentity, stdoutOffset = 0, stderrOffset = 0, maxBytes = 32768, options: { attach?: boolean; locate?: RunLocation; ordered?: boolean; tail?: boolean } = {}): Promise<PollResult> {
    return this.action(async () => {
      const { b, route } = await this.runRoute(identity, run, options.locate);
      // Its durable receipt update belongs to this admitted action and must
      // finish even during shutdown.
      const result = await route.client.poll({ ...run, fence: route.workerFence }, stdoutOffset, stderrOffset, maxBytes, { attach: options.attach, ordered: options.ordered, tail: options.tail });
      return this.withRecordedEnd(b, run.operationId, result);
    });
  }
  /** A keeper's answer about a run, once it is recorded (`recordRunState`):
   * with the end the record gives it, which every list says too. */
  private async withRecordedEnd<T extends RunAnswer>(b: Bench, operationId: string, answer: T): Promise<T> {
    const endedAt = await this.recordRunState(b, operationId, answer);
    return endedAt === undefined ? answer : { ...answer, endedAt };
  }
  /** Run liveness is process state observed from the executor, not a workspace
   * mutation: it is recorded on its own short queue, never behind the checkout's
   * hydration, commit or publication work. Each observation updates only its
   * own record, and a settled outcome is never replaced by a stale one. A crash
   * between observations loses nothing lasting: `refresh` re-reads every
   * unsettled run from the executor. Answers when a settled run ended, as its
   * record says (`recordedEnd`). */
  private recordRunState(b: Bench, operationId: string, { receipt, endedAt }: RunAnswer): Promise<string | undefined> {
    const state = receipt.state;
    return this.serialKey(
      `runs:${b.config.id}`,
      async () => {
        const previous = this.store.run(b.config.id, operationId);
        const terminal = ["completed", "cancelled"].includes(state);
        const unchanged = previous?.state === state || ["completed", "cancelled", "rejected_capacity", "rejected_reconciliation"].includes(previous?.state ?? "");
        const retain = terminal && (!unchanged || previous?.state === state) && !this.store.retainedReceipt(b.config.id, operationId);
        const now = new Date().toISOString();
        const end = !terminal ? undefined : unchanged ? previous?.completedAt : recordedEnd(endedAt, previous?.startedAt, now);
        if (unchanged && !retain) return end;
        // A disk that takes nothing fails no read of a run: the next
        // observation records it. Until then a run whose keeper gives no end
        // has none: `now` would be another one each time.
        const kept = recorded(() => this.store.transaction(tx => {
          if (!unchanged) tx.setRunState(b.config.id, operationId, state, { updatedAt: now, ...(end ? { completedAt: end } : {}) });
          if (retain) tx.retainReceipt(b.config.id, receipt);
        }));
        if (!kept) return unchanged || endedAt ? end : undefined;
        // A shell or terminal run that ended: what it wrote in its checkout
        // (or the workspace root) settled.
        if (terminal && !unchanged) this.sync()?.runEnded(b.config.cwd);
        return end;
      },
      true,
      false,
    );
  }
  /** Live terminal channel. The subscription is not an admitted action: it
   * lives as long as its transport, outlives the request budget, and is torn
   * down on close. Its exit frame is the only durable-state effect. */
  async subscribe(
    identity: WorkspaceIdentity,
    run: RunIdentity,
    offset: number,
    handlers: { frame(frame: StreamFrame): void; close(error?: ExecutorError): void },
  ): Promise<ExecutorSubscription> {
    if (this.closing) throw new WorkspaceError("authority_closed", "Workspace authority is closing", true);
    const { b, route } = await this.runRoute(identity, run);
    if (!route.client.subscribe) throw new WorkspaceError("stream_unavailable", "Executor does not advertise terminal streaming", true);
    const holder: { subscription?: ExecutorSubscription } = {};
    holder.subscription = await route.client.subscribe({ ...run, fence: route.workerFence }, offset, {
      frame: (frame) => {
        if (frame.event === "exit") void this.recordRunState(b, run.operationId, frame).catch(() => {});
        handlers.frame(frame);
      },
      close: (error) => {
        if (holder.subscription) this.subscriptions.delete(holder.subscription);
        handlers.close(error);
      },
    });
    // Attached while the authority closed or handed over: end it at once, the
    // way close ends every other observer, so it re-attaches to the successor.
    if (this.closing) holder.subscription.close();
    else this.subscriptions.add(holder.subscription);
    return holder.subscription;
  }
  /** Live PTY input: fenced and owned like a write, but with no action receipt
   * and no queue in front of it. */
  async streamInput(identity: WorkspaceIdentity, run: RunIdentity, data?: string, resize?: { cols: number; rows: number }) {
    return this.action(async () => {
      const { route } = await this.runRoute(identity, run);
      if (!route.client.input) throw new WorkspaceError("stream_unavailable", "Executor does not advertise terminal streaming", true);
      return route.client.input({ ...run, fence: route.workerFence }, data, resize);
    });
  }
  private async actionOutcome<T extends { state: string }>(b: Bench, actionId: string, invoke: () => Promise<T>): Promise<T> {
    try {
      const result = await invoke();
      if (result.state !== "completed") throw new WorkspaceError("action_unknown", "Executor action receipt is unsettled");
      return result;
    } catch (error) {
      // The authenticated executor answers these before its action journal
      // boundary: the control was never accepted, so it had no effect. Surface
      // a durable negative result without poisoning unrelated future work on
      // the same workbench (EOF to a noninteractive run's closed stdin once
      // blocked a shared checkout until it was reconciled by hand; so did a
      // write with NUL to a keeper that refused it as invalid).
      const refusal = definiteControlRefusal(error);
      if (refusal) throw refusal;
      // A terminal process is not proof of an input/cancel action's outcome. Keep
      // maintenance blocked even when refreshing that process reports terminal.
      await this.serial(
        b,
        async () => {
          b.state.blocked ??= {
            code: "action_unknown",
            operationId: actionId,
            message: "Inspect original executor action receipt before maintenance; never replay input/cancellation automatically",
          };
          await this.save(b);
        },
        true,
      );
      throw error;
    }
  }
  async write(identity: WorkspaceIdentity, run: RunIdentity, actionId: string, data: string, eof = false, locate: RunLocation = "workbench") {
    return this.action(async () => {
      const { b, route } = await this.runRoute(identity, run, locate);
      return this.actionOutcome(b, actionId, () => route.client.write({ ...run, fence: route.workerFence }, actionId, data, eof));
    });
  }
  async resize(identity: WorkspaceIdentity, run: RunIdentity, actionId: string, cols: number, rows: number) {
    return this.action(async () => {
      const { b, route } = await this.runRoute(identity, run);
      if (!route.client.resize) throw new WorkspaceError("pty_unavailable", "Executor does not advertise terminal resizing");
      return this.actionOutcome(b, actionId, () => route.client.resize!({ ...run, fence: route.workerFence }, actionId, cols, rows));
    });
  }
  async cancel(identity: WorkspaceIdentity, run: RunIdentity, actionId: string, locate: RunLocation = "workbench") {
    return this.action(async () => {
      const { b, route } = await this.runRoute(identity, run, locate);
      return this.actionOutcome(b, actionId, () => route.client.cancel({ ...run, fence: route.workerFence }, actionId));
    });
  }
  /** Releases a run of this checkout whose processes could not be
   * confirmed stopped, on its user's explicit request
   * (`HostExecutor.release`): it frees its slot, and its record settles like
   * any ended run's. A release changes nothing a repeat would undo, so it
   * keeps no action record: a lost answer is simply asked again. Every
   * refusal is definite. `locate`: see `runRoute`. */
  async releaseRun(identity: WorkspaceIdentity, run: RunIdentity, locate: RunLocation = "workbench"): Promise<ReleaseResult> {
    return this.action(async () => {
      const { b, route } = await this.runRoute(identity, run, locate);
      if (!route.client.release) throw new WorkspaceError("release_unsupported", RELEASE_UNSUPPORTED_MESSAGE, true);
      let result: ReleaseResult;
      try {
        result = await route.client.release({ ...run, fence: route.workerFence });
      } catch (error) {
        throw definiteReleaseRefusal(error) ?? error;
      }
      return this.withRecordedEnd(b, run.operationId, result);
    });
  }
  /** Settles this workbench's `action_unknown` block for one exact run
   * control whose lack of effect its run's receipts prove, never by sending
   * the control again. `before` is a receipt of the run that the caller
   * recorded before the control was issued (the run's own start result): a
   * stdin it shows closed could not take the write, because a closed stdin
   * never reopens. Resizing a run without a terminal has no effect either.
   * The executor's current receipt must describe the same admission. Anything
   * else, cancellation included, keeps the block and is refused definitively;
   * a workbench that no longer carries this block answers `not_blocked`, so a
   * lost answer can be asked again. */
  async reconcileAction(identity: WorkspaceIdentity, run: RunIdentity, input: unknown) {
    const parsed = ControlActionReconciliation.safeParse(input);
    if (!parsed.success) throw new WorkspaceError("invalid_input", "Invalid control reconciliation", true);
    const request = parsed.data;
    return this.action(async () => {
      const { b, route } = await this.runRoute(identity, run);
      return this.serial(b, async () => {
        const blocked = b.state.blocked;
        if (blocked?.code !== "action_unknown" || blocked.operationId !== request.actionId)
          return { actionId: request.actionId, state: "not_blocked" as const, blocked: blocked?.code ?? null };
        const record = this.store.run(b.config.id, run.operationId);
        // Only a read so far: an unanswered poll leaves the block as it was.
        const receipt = await route.client.poll({ ...run, fence: route.workerFence }, 0, 0, 1).then(
          (result) => result.receipt,
          () => { throw new WorkspaceError("reconciliation_unavailable", "The executor did not answer for the run's receipt; the block stays", true); },
        );
        const sameAdmission = !!record && receipt.operationId === run.operationId && receipt.userId === identity.userId &&
          receipt.sessionId === identity.sessionId && receipt.payloadHash === record.payloadHash &&
          (!request.before || request.before.payloadHash === receipt.payloadHash);
        const evidence = !sameAdmission
          ? null
          : request.control === "write"
            ? request.before?.stdinClosed === true && receipt.stdinClosed ? "the run's stdin was already closed when the write was issued" : null
            : !receipt.pty && request.before?.pty !== true ? "the run has no terminal to resize" : null;
        if (!evidence)
          throw new WorkspaceError("reconciliation_unproven", "The run's receipts do not prove that the blocked control had no effect; the workbench stays blocked for review", true);
        // The evidence stays beside the workbench state, like a reset's retained recovery record.
        await durableJson(path.join(b.directory, `action-reconciliation-${sha256(request.actionId)}.json`), {
          ...request, run: run.operationId, receipt, evidence, previousBlock: blocked, reconciledAt: new Date().toISOString(),
        });
        b.state.blocked = null;
        await this.save(b);
        return { actionId: request.actionId, state: "reconciled" as const, control: request.control, evidence };
      });
    });
  }
  private working() {
    return this.closing || !!this.actions.size || !!this.uses.size || !!this.queues.size;
  }
  /** Read/refresh only. Automatic maintenance must never cancel live runs. An
   * unfinished reset does not hold it: the next start finishes it. */
  async readyForUpdate(): Promise<boolean> {
    if (this.working()) return false;
    for (const b of this.benches.values()) await this.refresh(b);
    return !this.working() && ![...this.benches.values()].some(b => this.holdsUpdate(b));
  }
  /** What holds an update whose release cannot adopt the keeper (its keeper
   * ends every process): a run or sync intent whose outcome is not settled,
   * or a blocked checkout. A deleted branch's archive is settled, and a reset
   * that stopped half way only waits for the next start to finish it. */
  private holdsUpdate(b: Bench) {
    return (b.state.blocked !== null && b.state.blocked.code !== "archived" && b.state.blocked.code !== RESET_UNFINISHED_CODE) || this.store.hasUnsettledRun(b.config.id);
  }
  /** What a stop or a handover leaves for the next process to open this root:
   * runs whose outcome is not settled (live ones a handover leaves
   * running, ones whose outcome is unknown) and blocked checkouts. All stay
   * recorded; the next process reads the runs' receipts again (`refresh`). */
  carriedOver(): { runs: number; blocked: Array<{ workbenchId: string; code: string }> } {
    let runs = 0;
    const blocked: Array<{ workbenchId: string; code: string }> = [];
    for (const b of this.benches.values()) {
      runs += this.store.unsettledRuns(b.config.id).length;
      if (b.state.blocked && b.state.blocked.code !== "archived") blocked.push({ workbenchId: b.config.id, code: b.state.blocked.code });
    }
    return { runs, blocked };
  }
  /** Whether a process handover may begin now: no checkout mutation is
   * queued or running, and no workbench is registering or
   * hydrating. Observation never holds it: run polls, run control
   * (write/resize/cancel/stream input), run-state recording, status and Git
   * inspection. Neither do live runs, blocked or unknown states, or terminal
   * subscriptions: `release` carries all of them over to the successor. */
  async readyForHandover(): Promise<boolean> {
    return !this.closing && this.mutations === 0 && !this.registrations.size && !this.hydrations.size;
  }
  /** The handover close. Admissions freeze as for `close`, terminal observers
   * are ended (they re-attach to the successor), admitted actions and queued
   * work finish and their state writes land, and the lock is released so the
   * next worker process can open this root. It never cancels a run and never
   * refuses over live, blocked or unknown state: the keeper keeps the runs and
   * the successor re-reads their receipts from it (`refresh`). */
  release(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closeTask) return this.closeTask;
    this.closing = true;
    const task = this.finishRelease();
    this.closeTask = task;
    void task
      .finally(() => {
        if (!this.closed) this.closeTask = undefined;
      })
      .catch(() => {});
    return task;
  }
  private async finishRelease() {
    for (const subscription of this.subscriptions) subscription.close();
    // Settling work may admit follow-ups (run-state recording, a blocked
    // action receipt); wait until nothing is left in flight.
    while (this.actions.size || this.uses.size || this.queues.size || this.registrations.size || this.hydrations.size)
      await Promise.allSettled([...this.actions, ...this.uses, ...this.queues.values(), ...this.registrations.values(), ...this.hydrations.values()]);
    await this.endBackground();
    await this.releaseLock();
    this.closed = true;
    this.store.close();
  }
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closeTask) return this.closeTask;
    this.closing = true;
    const task = this.finishClose();
    this.closeTask = task;
    // A failed close may be retried; it never reopens admissions. Concurrent
    // callers share the original attempt.
    void task
      .finally(() => {
        if (!this.closed) this.closeTask = undefined;
      })
      .catch(() => {});
    return task;
  }
  /** An orderly stop. Live runs are cancelled and waited for
   * (`endLiveRuns`); then the lock is released as at a handover:
   * whatever is not settled (a run whose outcome stayed unknown, a blocked
   * checkout) stays recorded and carries over to the next start, which reads
   * it again. A stop that kept the lock for it would keep it at every later
   * stop too, since nothing settles an outcome no keeper knows. */
  private async finishClose() {
    for (const subscription of this.subscriptions) subscription.close();
    await Promise.allSettled([...this.actions, ...this.uses]);
    await Promise.allSettled([...this.queues.values()]);
    for (const b of this.benches.values()) await this.refresh(b);
    await this.endLiveRuns();
    const left = this.carriedOver();
    if (left.runs || left.blocked.length)
      this.options.log?.(
        `stopping with ${[left.runs ? `${left.runs} run${left.runs === 1 ? "" : "s"} whose outcome is not settled` : "", left.blocked.length ? `${left.blocked.length} blocked checkout${left.blocked.length === 1 ? "" : "s"} (${left.blocked.slice(0, 5).map((entry) => `${entry.workbenchId}: ${entry.code}`).join(", ")}${left.blocked.length > 5 ? ", …" : ""})` : ""].filter(Boolean).join(" and ")}; they stay recorded for the next start`,
      );
    await this.endBackground();
    await this.releaseLock();
    this.closed = true;
    this.store.close();
  }
  private endingRuns: Promise<void> | null = null;
  /** Ends what the keeper tracks because this worker stops. Live runs (an open
   * shell, an agent command) are cancelled through the executor and waited
   * for, the way a supervisor drain would, so that an orderly stop leaves
   * cancelled receipts behind. Each run gets its full shutdown grace period
   * before it is killed. Outcomes that stay unknown after the drain carry over
   * to the next start. A stop begins with it, so that nothing else it waits
   * for, such as the server's answer, keeps the runs going, and `close` does
   * it again for those that started since. */
  endLiveRuns(): Promise<void> {
    const before = this.endingRuns;
    return (this.endingRuns = (async () => {
      await before?.catch(() => undefined);
      await this.drainLiveRuns();
    })());
  }
  private async drainLiveRuns() {
    const live = (b: Bench) => this.store.unsettledRuns(b.config.id).filter(([, run]) => run.state !== "unknown");
    const told = new Set<string>();
    let deadline = 0;
    for (;;) {
      const ending = [...this.benches.values()].flatMap((b) =>
        live(b).filter(([operationId]) => !told.has(operationId)).map(([operationId, run]) => ({ b, operationId, sessionId: run.sessionId ?? b.config.sessionId })),
      );
      if (ending.length) {
        // Whose processes this stop ends, for the log: the server tells
        // their agents once this worker reports them ended again.
        const conversations = new Set(ending.map(({ sessionId }) => sessionId)).size;
        this.options.log?.(
          `stopping: ending ${ending.length} running process${ending.length === 1 ? "" : "es"} (agents' commands and terminals of ${conversations} conversation${conversations === 1 ? "" : "s"}), as worker_stopped`,
        );
        // The grace period, SIGKILL and the final receipt, with room to spare.
        deadline = Date.now() + PROCESS_STOP_GRACE_MS + 10_000;
      }
      for (const { b, operationId, sessionId } of ending) {
        told.add(operationId);
        try {
          const identity = { userId: b.config.userId, sessionId };
          const route = await this.route(b, identity);
          await route.client.cancel({ ...identity, operationId, fence: route.workerFence }, `drain-${this.lockId.slice(0, 8)}-${sha256(operationId).slice(0, 16)}`, "worker_stopped");
        } catch {
          // The executor may already be gone; the refresh below records what it can prove.
        }
      }
      let running = false;
      for (const b of this.benches.values()) {
        // A run its keeper says ended is waited for no longer, whether or not
        // the disk took the record of it.
        const receipts = await this.refresh(b);
        running ||= live(b).some(([operationId]) => !["completed", "cancelled"].includes(receipts.get(operationId)?.state ?? ""));
      }
      if (!running || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}
