/** A session's mode: agent, or the fixed mode of a workspace remediation session. */
export type ChatMode = "agent" | "large_diff_remediation";
import type { ModelEffort } from "./model-efforts";
import type { ModelRunOptions, ModelSpeed } from "./model-options";
import type { CredentialClient, CredentialScope, RemoteAccess } from "./credential-scopes";
import type { WorkerTools } from "./client-identity";
import type { SessionCompactionReceipt } from "./context-compaction";
import type { AgentMessageKind } from "./message-kind";
import type { EnvLifetimeFields, EnvLifetimeState } from "./env-lifetime";
import type { KeepAwakeState } from "./keep-awake";
import type { ImportProgress } from "./import-progress";
import { requiredApproval, type ApprovalReference } from "./approvals";
/**
 * How a prompt reaches a busy session: `steer` lands after the agent's next tool
 * result (the server default for r5dctl prompts), `queue` waits for the current
 * turn to finish, `force` replaces the agent's current tool round.
 */
export type R5dctlPromptDelivery = "queue" | "steer" | "force";
/** Where a new branch starts: another r5d branch, or a branch of the project's identifying remote (always `clean`). */
export type R5dctlWorktreeSource = { type: "worktree" | "remote"; branchName: string };
/** From a `worktree` source, r5d's copy of the branch as last synchronized from its checkout (within seconds of a change): `carry` takes its commit and uncommitted changes; `clean` checks out its commit only. */
export type R5dctlWorkingTreeMode = "carry" | "clean";

export type R5dctlScheduleTiming =
  | { kind: "delay"; delay: string }
  | { kind: "once"; at: string }
  | { kind: "cron"; expression: string; timezone: string };

export type R5dctlScheduleCreateInput = {
  requestId: string;
  worker: string;
  worktree: string;
  /** A model ID (`models.list`), resolved once; omitted, each occurrence runs on the branch's default model. */
  model?: string;
  /** One of the model's efforts; omitted, its default effort. */
  effort?: ModelEffort;
  /** `fast` for a model that offers it (`models.list`); omitted, Standard. */
  speed?: ModelSpeed;
  /** OpenAI's Daybreak, for a model that offers it (`models.list`); omitted, off. */
  daybreak?: boolean;
  /** The provider, needed only when two enabled providers offer the model's ID. */
  provider?: string;
  prompt: string;
  parentSessionId?: string;
  timing: R5dctlScheduleTiming;
};

export type R5dctlSchedule = {
  id: string;
  projectId: string;
  projectPath: string;
  worker: string;
  worktree: string;
  model?: string;
  effort?: ModelEffort;
  speed?: ModelSpeed;
  daybreak?: boolean;
  provider?: string;
  prompt: string;
  parentSessionId?: string;
  timing: R5dctlScheduleTiming;
  timezone: string;
  /** `paused` while the schedule's branch is archived: unarchiving it resumes the schedule. */
  status: "active" | "paused" | "completed" | "failed" | "removed";
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastResult: string | null;
  lastSessionId: string | null;
  createdAt: string;
};

/** Who did something in a work queue: the account's owner, one of its agents (its session), or the server itself. */
export type R5dctlQueueActor = { kind: "user" } | { kind: "agent"; sessionId: string; sessionName?: string } | { kind: "platform" };

/** Where a waiting job goes in line; `job` is the number of another waiting job of the same queue. */
export type R5dctlQueuePlacement = { at: "front" } | { at: "back" } | { at: "ahead"; job: number } | { at: "behind"; job: number };

/**
 * A job in a work queue: a turn that wakes a session with an optional message (`wake`), or starts a session from a
 * prompt (`start`). It waits in line, is `in_progress` while its session holds the queue, and ends only when someone
 * marks it `done`, which hands the queue to the next job. A waiting job taken out of the queue is `removed`.
 */
export type R5dctlQueueJob = {
  id: string;
  /** `<queue>#<number>`, such as `release#12`: never reused. */
  ref: string;
  queue: string;
  number: number;
  state: "waiting" | "in_progress" | "done" | "removed";
  note: string;
  /** 1 for the next waiting job; null once it no longer waits. */
  position: number | null;
  kind: "wake" | "start";
  /** The session a wake job wakes, or the session a start job starts (reserved when the job was added). */
  sessionId: string;
  sessionName: string | null;
  message: string | null;
  messageKind: AgentMessageKind | null;
  start: {
    projectId: string; projectPath: string; worker: string; worktree: string;
    model?: string; effort?: ModelEffort; speed?: ModelSpeed; daybreak?: boolean; provider?: string; parentSessionId?: string;
    prompt: string;
  } | null;
  ttlSeconds: number;
  addedAt: string;
  addedBy: R5dctlQueueActor;
  startedAt: string | null;
  renewedAt: string | null;
  expiresAt: string | null;
  /** In progress past its lease: it still holds its queue. */
  overdue: boolean;
  turn: { deliveredAt: string | null; result: string | null } | null;
  lastError: string | null;
  retryAt: string | null;
  /** Why a waiting job can't come in progress now: it keeps its place, and the next job that can goes first. */
  blocker: {
    reason: "session_deleted" | "session_archived" | "session_stopped" | "session_paused" | "worker_offline" | "worker_removed" | "worktree_archived" | "worktree_unavailable" | "project_unavailable" | "retrying";
    detail: string;
  } | null;
  doneAt: string | null;
  doneBy: R5dctlQueueActor | null;
  doneNote: string | null;
  removedAt: string | null;
  removedBy: R5dctlQueueActor | null;
  removedReason: string | null;
  history: Array<{ at: string; action: string; by?: R5dctlQueueActor; note?: string }>;
};

/** A work queue: the job in progress, the waiting jobs in order, and the latest finished jobs (done or removed). */
export type R5dctlQueue = {
  id: string;
  name: string;
  note: string | null;
  /** A new job's lease unless the job names its own. */
  ttlSeconds: number;
  createdAt: string;
  createdBy: R5dctlQueueActor;
  inProgress: R5dctlQueueJob | null;
  waiting: R5dctlQueueJob[];
  finished: R5dctlQueueJob[];
  finishedCount: number;
};

/** A session a queue list names (a job's, or whoever acted), with where its chat is: a project branch, or the
 * account workspace (no project). */
export type R5dctlQueueSession = { id: string; name: string | null; projectId: string | null; branchName: string | null; deleted: boolean };

/** A job to add: one that wakes a session (with an optional message), or one that starts a session, as
 * `session start` names it. */
export type R5dctlQueueJobAddInput = {
  requestId: string;
  note: string;
  ttlSeconds?: number;
  placement?: R5dctlQueuePlacement;
  target:
    | { kind: "wake"; sessionId: string; message?: string; messageKind?: AgentMessageKind }
    | ({ kind: "start"; project: string; worker: string; worktree: string; model?: string; provider?: string; parentSessionId?: string; prompt: string } & ModelRunOptions);
};

/** A folder's icon, as its owner chose it: a color of `ICON_COLORS`, and an emoji in the folder's place. What is absent is
 * automatic. */
export type R5dctlFolderIcon = { color?: string; emoji?: string };

/** A folder of the user's sidebar, for chats, projects and folders. */
export type R5dctlFolder = {
  id: string;
  name: string;
  /** Null: all of it is automatic. */
  icon: R5dctlFolderIcon | null;
  /** The folder it is in; null at the top level, or for one directly in its project. */
  parentId: string | null;
  /** The project it is in, also through other folders; null outside one. A project's folders hold its chats alone. */
  projectId: string | null;
};

/** The folders, each parent's in their order, and the projects that are in one: a project by its ID, a team project by
 * `repo:<repository key>`. */
export type R5dctlFolders = { folders: R5dctlFolder[]; projects: Array<{ projectId: string; folderId: string }> };

/** Where a folder goes: into a folder, into a project (by its ID or slug), or to the top level. */
export type R5dctlFolderParent = { folderId: string } | { projectId: string } | null;

/** What a change moved: each chat by its main session, with the folder it was in (null: none), without those that were
 * there already. `missing`: the chats it named that are gone, or that the user can't see. */
export type R5dctlFolderMoved = { moved: Array<{ id: string; from: string | null }>; missing: string[] };

/** The folder a chat is in: its path is the names of the folders around it and its own (`Launch week/Press`), after the
 * project's slug where it is in one (`storefront/Webhooks`). */
export type R5dctlChatFolder = { id: string; name: string; path: string };

/** A chat in a folder, by its main session, with the latest activity of any of its sessions. A teammate's has its
 * `owner`, and their project's slug as `projectPath`. `projectPath` is null for a chat without a project. */
export type R5dctlFolderChat = {
  id: string;
  name: string | null;
  projectId: string | null;
  projectPath: string | null;
  branchName: string | null;
  lastActivityAt: string;
  owner?: { handle: string };
};

/** What the folders hold, as the sidebar lists it: without archived chats and projects. `chatCount` counts the chats in a folder or a project itself, not those
 * of its folders and projects. */
export type R5dctlFolderContents = {
  /** Each folder before those in it. `chats`, with `chats: true`: the latest first. */
  folders: Array<R5dctlFolder & { path: string; projectPath: string | null; chatCount: number; chats?: R5dctlFolderChat[] }>;
  /** The projects that are in a folder or have folders. `projectPath`: a project's slug, a team project as `teamProjectName`
   * has it. */
  projects: Array<{ projectId: string; projectPath: string; folderId: string | null; chatCount: number }>;
  /** The user's own chats that are in no folder, those of a project in a folder too; absent with `within`. */
  chatsInNoFolder?: number;
};

/** A section of the user's own sidebar: its name, and the rule that says which chats are in it. */
export type R5dctlSidebarSection = { id: string; name: string; rule: string };

/** The sections of a sidebar in their order: a chat is in the first whose rule it fits. `rest`: what stands after them for
 * the chats no rule fits, under a name, in their folders and projects (`project`) or as one list (`time`); null: those chats
 * are not in the sidebar. */
export type R5dctlSidebarSections = { sections: R5dctlSidebarSection[]; rest: { by: "project" | "time"; name: string } | null };

/** Sections to keep: one without an ID gets one from its name, and the rest without a name is "Everything else". */
export type R5dctlSidebarSectionsInput = {
  sections: Array<{ id?: string; name: string; rule: string }>;
  rest: { by: "project" | "time"; name?: string } | null;
};

/** What the layout My own of the user's sidebar shows. */
export type R5dctlSidebar = {
  /** Null until there are some: the layout shows the `initial` ones then. */
  sections: R5dctlSidebarSections | null;
  /** What they were before the last change: null, there were none, or nothing was changed yet. */
  before: R5dctlSidebarSections | null;
  initial: R5dctlSidebarSections;
  /** Those of the layout Inbox. */
  inbox: R5dctlSidebarSections;
  /** Of the sections that show, how many chats are in each now, by its ID, and by `rest` how many no rule fits. */
  chats: Record<string, number>;
  /** The sections without a chat whose rule some fit all the same, by ID: those chats are in sections above them. */
  taken: string[];
  /** Of the sections that show, by ID, the words of its rule that are looked for in the chats' names. */
  inNames: Record<string, string[]>;
};

/** A project's icon, as its owner chose it: a color of `ICON_COLORS`, and one or two letters or an emoji. What is absent
 * is automatic. */
export type R5dctlProjectIcon = { color?: string; text?: string };

export type R5dctlProject = {
  id: string;
  /** The project's name within the account: what `-p` and `@<slug>/<branch>` references use. */
  slug: string;
  /** The repository's name when the project was added. */
  name: string;
  /** Set while the project is archived, or its branches are being archived. */
  archive?: R5dctlProjectArchive | null;
  /** The project's own Git author and committer; null: the account's. A server from before Git identities sends none. */
  gitIdentity?: R5dctlGitIdentity | null;
  /** Whether the project's commits credit the installation's co-author; null: as the account chose. */
  gitCoAuthorEnabled?: boolean | null;
  /** Its icon; null: all of it is automatic. A server from before project icons sends none. */
  icon?: R5dctlProjectIcon | null;
  createdAt: string;
  updatedAt: string;
};

/** A Git author and committer: the name and email commits are made with. */
export type R5dctlGitIdentity = { name: string; email: string };

/**
 * The account's Git identity (Settings → Git): the identity it chose (`custom`, null: none) and the sign-in's name
 * and verified email, which commits use without one (`signIn`, null without a verified email); and its co-author
 * credit: whether it is on, and the installation's co-author it credits (`identity`, null: the installation has
 * none, so there is nothing to turn on).
 */
export type R5dctlAccountGitIdentity = {
  custom: R5dctlGitIdentity | null;
  signIn: R5dctlGitIdentity | null;
  coAuthor: { enabled: boolean; identity: R5dctlGitIdentity | null };
};

/** A project's archive: `pending` while its branches are archived, `archived` once every one is. */
export type R5dctlProjectArchive = { status: "pending" | "archived"; requestedAt: string; archivedAt: string | null };

export type R5dctlProjectDescription = R5dctlProject;

export type R5dctlProjectRemoteInput =
  | { type: "none" }
  | { type: "ssh"; url: string; key: "deploy" | "account" }
  | { type: "https"; url: string; username?: string; token?: string }
  | { type: "repository"; provider: string; repositoryId: string };

export type R5dctlProjectCreateInput = {
  slug: string;
  remote: R5dctlProjectRemoteInput;
};

export type R5dctlProjectRepositoryConnectionSummary = {
  connected: boolean;
  provider: string | null;
  status: "connecting" | "active" | "invalid" | "disconnected";
};

export type R5dctlProjectCreateResponse = {
  id: string;
  slug: string;
  name: string;
  folderPath: string | null;
  agentRunning: boolean;
  repositoryConnectionSummary: R5dctlProjectRepositoryConnectionSummary;
  archive?: R5dctlProjectArchive | null;
  createdAt: string;
  updatedAt: string;
};

export type R5dctlProjectRepositoryConnection = {
  id: string;
  projectId: string;
  provider: string;
  status: "connecting" | "active" | "invalid";
  transitionId: string | null;
  url: string;
  identity: string;
  providerRepoId: string | null;
  defaultBranch: string;
  invalidReason: string | null;
  sshKey: "deploy" | "account" | null;
  /** How a provider-backed remote's URL and its repository ID part, or null while they lead to one repository.
   * Absent from servers before it, and from a connect request's answer. */
  repositoryMatch?: R5dctlRepositoryMatch | null;
};

/** A repository as a check of a provider-backed remote found it: the provider's ID of it, its `owner/name` and its
 * clone URL, as the provider has them now. */
export type R5dctlMatchedRepository = { id: string; fullName: string; url: string };

/**
 * Whether a provider-backed remote's URL and its repository ID still lead to one repository, when they don't:
 * `renamed`, the repository has another name now and the URL still leads to it (`remote sync` takes the new name);
 * `split`, the URL leads to another repository (`atUrl`) or to none the account can see (`atUrl` null), or the
 * repository with the ID is gone (`byId` null). While split, the server reads nothing by the ID: `remote sync` with
 * `use` chooses one of the two. `since`: when a check first found it so.
 */
export type R5dctlRepositoryMatch = {
  state: "renamed" | "split";
  since: string;
  byId: R5dctlMatchedRepository | null;
  atUrl: R5dctlMatchedRepository | null;
};

export type R5dctlGitSshKey = {
  id: string;
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  lastUsedAt: string | null;
};

export type R5dctlGitSshHostKey = {
  host: string;
  port: number;
  source: "published" | "confirmed" | null;
  fingerprints: string[];
  confirmedAt: string | null;
  observed: { fingerprint: string; observedAt: string } | null;
};

export type R5dctlRemoteAccessResult = {
  ok: boolean;
  message: string | null;
};

export type R5dctlRemoteAccessCheck = {
  checkedAt: string;
  keyFingerprint: string | null;
  read: R5dctlRemoteAccessResult;
  write: R5dctlRemoteAccessResult | null;
};

export type R5dctlProjectSshRemote = {
  host: string;
  port: number;
  path: string;
  keyKind: "deploy" | "account" | null;
  deployKey: R5dctlGitSshKey | null;
  pendingDeployKey: R5dctlGitSshKey | null;
  accountKey: R5dctlGitSshKey | null;
  hostKey: R5dctlGitSshHostKey;
  connect: { host: string; port: number } | null;
  accessCheck: R5dctlRemoteAccessCheck | null;
};

export type R5dctlHttpsCredentialView = {
  username: string;
  createdAt: string;
  lastUsedAt: string | null;
};

export type R5dctlProjectHttpsRemote = {
  host: string;
  port: number;
  path: string;
  credential: (R5dctlHttpsCredentialView & { source: "project" | "account" }) | null;
  accountCredential: R5dctlHttpsCredentialView | null;
  accessCheck: R5dctlRemoteAccessCheck | null;
};

export type R5dctlProjectRepositoryView = {
  connected: boolean;
  initialized: boolean;
  importRunning: boolean;
  /** Where the running import is (import-progress.ts); null while none runs. Absent from servers before it. */
  importProgress?: ImportProgress | null;
  connection: R5dctlProjectRepositoryConnection | null;
  ssh: R5dctlProjectSshRemote | null;
  https: R5dctlProjectHttpsRemote | null;
};

export type R5dctlProjectRepositorySyncResponse = {
  synced: boolean;
  changed: boolean;
  previousUrl: string | null;
  previousIdentity: string | null;
  previousName: string | null;
  /** The repository ID the connection had before (a switch changes it). Absent from servers before it. */
  previousRepositoryId?: string | null;
  repository: R5dctlProjectRepositoryView;
};

export type R5dctlProjectRepositoryRemoveResponse = {
  removed: boolean;
  url: string | null;
  deployKey: { fingerprint: string; publicKey: string } | null;
  httpsCredential: boolean;
};

export type R5dctlProviderRepository = {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string | null;
  cloneUrl: string;
  webUrl: string | null;
  permissions: "read" | "write" | "admin" | "unknown";
};

/** What an unfinished deletion attempt left of the branch, in the
 * order a deletion removes it: its history, its checkout folder, the branch
 * with its chats. */
export type R5dctlBranchDeletionRemains = "history" | "checkout" | "branch";

/** Durable deletion state of a managed branch incarnation; listed only while pending or failed. */
export type R5dctlBranchDeletionState = {
  status: "pending" | "failed";
  workerLabel: string;
  requestedAt: string;
  updatedAt: string;
  attempts: number;
  /** Who asked for the deletion (describeRequester); absent when the deletion recorded none. */
  requester?: string;
  retryReason?: string;
  error?: string;
  failedAt?: string;
  remaining?: R5dctlBranchDeletionRemains[];
};

/**
 * Who asked for an operation, as records keep it: an agent session's
 * ID, `user:<id>` for a person, `launch:<session id>` for a launch link and
 * `r5d` for r5d itself. In words, for output.
 */
export function describeRequester(requester: string | null | undefined): string | null {
  if (!requester) return null;
  if (requester === "r5d") return "the server itself";
  if (requester.startsWith("user:")) return `a person (user ${requester.slice("user:".length)})`;
  if (requester.startsWith("launch:")) return `a launch link (session ${requester.slice("launch:".length)})`;
  return `agent session ${requester}`;
}

export type R5dctlBranch = {
  branchName: string;
  /** The managed branch incarnation; null for a name that only has sessions. */
  branchId: string | null;
  sessionCount: number;
  lastSessionAt: string | null;
  deletion?: R5dctlBranchDeletionState | null;
  /** Set for an archived branch (listed with `archived: "include" | "only"`); `branchId` is then its archived incarnation. */
  archived?: R5dctlArchivedBranch | null;
  /** The branch's stored state (an archived branch keeps its last one); null for a name that only has sessions. */
  state?: R5dctlBranchState | null;
};

/** A branch of the project's remote that r5d has no branch of: its head, its last commit
 * (null until known: an SSH or HTTPS remote's commits are fetched a few at a time), whether its commits are all in
 * the primary branch (null: unknown), its newest review where the remote's provider has reviews, whether r5d
 * accepts its name today, and its page on the host. */
export type R5dctlRemoteBranch = {
  name: string;
  head: string;
  commit: { author: string | null; login: string | null; date: string | null; message: string | null } | null;
  merged: boolean | null;
  review: Omit<R5dctlBranchReview, "source" | "checkedAt"> | null;
  nameAccepted: boolean;
  url: string | null;
  /** False: found by name past the branches the list describes; its last commit isn't read. */
  described: boolean;
};
export type R5dctlRemoteBranchCounts = { notMerged: number; review: number; all: number };
/** A project's remote branches as the server last read them: `filter` and `q` matches, newest first (`matched` of
 * them; `branches` the first `limit`); `reading` while a read is due or runs; `error` while the latest read failed. */
export type R5dctlRemoteBranchList = {
  remote: { provider: string; name: string; reviewNoun: string; url: string | null; reviews: boolean } | null;
  primaryBranch: string | null;
  readAt: string | null;
  error: { message: string; at: string; retryAt: string | null } | null;
  reading: boolean;
  total: number;
  kept: number;
  counts: R5dctlRemoteBranchCounts;
  pending: number;
  /** While the list hasn't read every branch's last commit: how many of `of` it has read; null once it has. */
  progress: { read: number; of: number } | null;
  matched: number;
  branches: R5dctlRemoteBranch[];
  queryCounts: R5dctlRemoteBranchCounts | null;
};

/** A branch's review: the host's request to merge it (a pull request, a
 * merge request), with the host's own noun and label. `source`: who says it
 * is the branch's (the project's git host provider, or a session that
 * attached its link); `state` is null for a review known only by its link. */
export type R5dctlBranchReview = {
  source: "provider" | "session" | "reported";
  provider: string | null;
  noun: string;
  label: string;
  url: string;
  title: string | null;
  state: "draft" | "open" | "merged" | "closed" | null;
  target: string | null;
  head: string | null;
  checkedAt: string | null;
};
/**
 * A branch's state, computed by the server when heads change: whether it is
 * the project's primary branch, whether its own commits reached it
 * (`merged`), its commits past it and whether its checkout has uncommitted
 * files (`ownWork`), how it stands against the remote's branch of its name
 * (null for a project without a remote; `new_commits`: the remote has
 * commits the branch doesn't have, which r5d couldn't fetch without file
 * contents to count, so `ahead` and `behind` are null) and its review. Null
 * values are unknown.
 */
export type R5dctlBranchState = {
  primary: boolean;
  merged: boolean | null;
  ownWork: { commits: number | null; uncommitted: boolean | null };
  remote: {
    state: "missing" | "in_step" | "ahead" | "behind" | "diverged" | "new_commits" | "unknown";
    ahead: number | null;
    behind: number | null;
    checkedAt: string | null;
    error: string | null;
  } | null;
  review: R5dctlBranchReview | null;
  computedAt: string | null;
};

/**
 * An archived branch: it has no checkout on any worker; its synchronized
 * files are kept on the server (an archive record), its commits in the
 * project's history store (its ref at `head`), and its conversations stay,
 * read-only. Its name stays reserved. `files` and `bytes` are its
 * synchronized files when archived, by path.
 */
export type R5dctlArchivedBranch = {
  sourceBranchName: string | null;
  createdAt: string;
  archivedAt: string;
  /** The person (`user:<id>`) or agent session that archived it. */
  archivedBy: string;
  /** Archived with its project: unarchiving the project restores it. */
  withProject: boolean;
  files: number;
  bytes: number;
  head: string | null;
  restoring: boolean;
  deleting: boolean;
};

/**
 * One requested branch's archive, which runs in the request. `archived`
 * (also when it already was), with the files and bytes it freed. An archive
 * waits for no worker: it keeps the files as the server held them, and what a
 * worker never synchronized is lost when it removes the checkout. `refused`:
 * left as it was, with the reason and its code (`primary_branch`,
 * `own_conversation_branch`, `sessions_running`, `archive_too_large`,
 * `storage_upgrade_required`, ...). `failed`: a step did not finish;
 * archiving it again finishes it. `queued`: a wait for a conversation of the
 * branch to stop outlasted the request.
 */
export type R5dctlBranchArchiveAnswer =
  | { status: "archived"; branchId: string; branchName: string; files: number; bytes: number }
  | { status: "refused"; branchId: string; branchName: string; error: string; code?: string }
  | { status: "failed"; branchId: string; branchName: string; error: string }
  | { status: "queued"; branchId: string; branchName: string; operationId: string; condition: R5dctlOperationCondition; message: string };
export type R5dctlBranchArchivesResponse = { results: R5dctlBranchArchiveAnswer[] };

/** What archiving branches would do, changing nothing. */
export type R5dctlBranchArchivePreview = {
  branches: Array<{
    branchId: string;
    branchName: string;
    refusal: { error: string; code: string } | null;
    /** What its archive would wait for (a running conversation), in words. */
    waitsFor: string | null;
    /** Its synchronized files and their bytes as the server holds them now, by path (null: unknown). */
    files: number | null;
    bytes: number | null;
    /** What only its checkout holds, each file once (absent from an older server): what archiving it alone takes out
     * of the workspace's limits and adds to the archive quota. Null until storage has measured the account. */
    own?: { files: number; bytes: number } | null;
    sessions: number;
    /** Schedules that would pause. */
    schedules: number;
    /** The processes still running in its checkouts, which archiving stops
     * (deleting a checkout stops every process started there); `stale`: as a
     * worker that is not connected last reported them, stopped when it
     * reconnects. */
    processes: Array<{ runId: string; sessionId: string; sessionName?: string; workerLabel: string; command: string; description?: string; stale: boolean }>;
  }>;
  /** What only the requested branches' checkouts hold, all of them together, each file once (absent from an older
   * server): what archiving them takes out of the workspace's limits and adds to the archive quota, as the workspace is
   * now. A file two of them share is in neither's `own`, but in this. Null until storage has measured the account. */
  own?: { files: number; bytes: number } | null;
  /** The workers that are not connected: what they changed in these branches
   * and never synchronized is lost when they reconnect. */
  offlineWorkers: string[];
  /** The archive quota: what counts toward it, and the most it may hold. `counted` (absent from an older server):
   * `distinct`, the files only archived branches keep, each once; `path`, the archived branches' files by path, until
   * storage has measured the account. */
  quota: { usedBytes: number | null; maxBytes: number; counted?: "distinct" | "path" };
};

/** One requested branch's unarchive: `restored` as a new incarnation
 * (`restoredBranchId`), with the memory folders it left out because something
 * was at their place; `refused` (the workspace limits, something at the
 * checkout's directory); `failed`: unarchive it again. */
export type R5dctlBranchRestoreAnswer =
  | { status: "restored"; branchId: string; branchName: string; restoredBranchId: string; skipped: string[] }
  | { status: "refused"; branchId: string; branchName: string; error: string; code?: string }
  | { status: "failed"; branchId: string; branchName: string; error: string };
export type R5dctlBranchRestoresResponse = { results: R5dctlBranchRestoreAnswer[] };

export type R5dctlProjectArchiveResponse =
  | { status: "archived"; branches: R5dctlBranchArchiveAnswer[] }
  | { status: "refused"; error: string; code: string; branches?: R5dctlBranchArchiveAnswer[] }
  | R5dctlOperationQueued;
export type R5dctlProjectUnarchiveResponse = { status: "restored" | "refused"; error?: string; code?: string; branches: R5dctlBranchRestoreAnswer[] };

/** A directory of a branch's files as the server holds them (live: the current snapshot; archived: its archive record). */
export type R5dctlBranchFiles = {
  path: string;
  archived: boolean;
  entries: Array<{ name: string; type: "file" | "directory" | "symlink"; size: number | null }>;
  next: string | null;
};
/** One file of a branch as the server holds it: UTF-8 text, or base64. */
export type R5dctlBranchFileContent = { path: string; archived: boolean; size: number; encoding: "utf8" | "base64"; content: string; truncated: boolean };

/** A branch creation as r5dctl sees it, never a commit hash. The creation
 * runs in the request and answers with the ready branch (or its refusal);
 * every worker receives the branch's files and installs its checkout by
 * itself. */
export type R5dctlBranchOperation = {
  id: string;
  branchName: string;
  source: R5dctlWorktreeSource;
  workingTree: R5dctlWorkingTreeMode;
  status: "ready";
  createdAt: string;
  updatedAt: string;
  readyAt?: string;
  sessionPath: string;
  /** Tracked files over the file limit the new checkout left to Git (never synchronized). */
  leftToGit?: { count: number; files: Array<{ path: string; size: number }> };
};

/**
 * What happens when a precondition that clears by itself does not hold (a
 * conversation still running, a worker offline or stopped for remediation,
 * storage restarting): `false` refuses at once with the reason, `true` waits
 * for it. Omitted, the credential decides: a person's is refused at once, an
 * agent's token (a `product:worker:` scope) waits.
 */
export type R5dctlOperationWait = boolean;

/** The condition a waiting operation waits for, in words. `release_handover`:
 * r5d was switching to a new release, which runs the operation. */
export type R5dctlOperationCondition = { kind: "sessions_idle" | "worker_ready" | "storage_reachable" | "source_synchronized" | "creation_undone" | "release_handover"; message: string };

/**
 * The answer (202) when the wait outlasted the request: the operation runs as
 * soon as its condition clears. `operations.wait(operationId)` waits for its
 * outcome, and `operations.cancel(operationId)` cancels it while it waits;
 * an agent's session also receives the outcome as a wake (wake_reason
 * operation_completed). Repeating the request continues the same operation.
 */
export type R5dctlOperationQueued = { status: "queued"; operationId: string; condition: R5dctlOperationCondition; message: string };

export function isR5dctlOperationQueued(value: unknown): value is R5dctlOperationQueued {
  return !!value && typeof value === "object" && (value as { status?: unknown }).status === "queued" && typeof (value as { operationId?: unknown }).operationId === "string";
}

/** A queued operation's state: still `waiting` for its condition, or settled
 * (a settled outcome is handed over once). */
export type R5dctlOperationStatus =
  | { status: "waiting"; operationId: string; condition: { kind: string; message: string } }
  | { status: "completed"; operationId: string; result: unknown }
  | { status: "failed"; operationId: string; error: string; code?: string };

/**
 * 5xx codes that are a definite refusal: the server recorded and changed
 * nothing (storage did not answer or was busy before anything was written, or
 * r5d was switching releases before the operation started). Shown at once and
 * never repeated. Any other 5xx (`operation_continues`: the operation was
 * recorded and continues on a new release; `creation_in_progress`,
 * `operation_in_progress`; or none) leaves the outcome open, like a lost
 * answer: repeating the request with the same identity answers it. The server's
 * own list and the web app's are kept identical to this one.
 */
export const DEFINITE_SERVER_REFUSAL_CODES: ReadonlySet<string> = new Set(["storage_unavailable", "storage_busy", "server_handover", "storage_upgrade_required"]);

/** The stable `code` an API refusal carries next to its `error`, if any. */
export function r5dctlErrorCode(error: unknown): string | null {
  if (!(error instanceof R5dctlApiError)) return null;
  const code = (error.body as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : null;
}

/**
 * Whether a failed request's answer was lost, so the operation may have run
 * or still run: a network failure, or a 5xx from the server or the edge in
 * front of it (a 502 or 504, also after its 100 s response limit) that does
 * not say nothing changed. A 4xx, a 5xx with a code of
 * DEFINITE_SERVER_REFUSAL_CODES, or one refused before admission is a
 * definite refusal.
 */
export function r5dctlAnswerLost(error: unknown): boolean {
  if (error instanceof R5dctlApiError) {
    if (error.status < 500) return false;
    const body = error.body as { code?: unknown; rejectedBeforeAdmission?: unknown } | null;
    return !(body?.rejectedBeforeAdmission === true || (typeof body?.code === "string" && DEFINITE_SERVER_REFUSAL_CODES.has(body.code)));
  }
  // fetch rejects with a TypeError when the request or its answer did not
  // make it (a refused or reset connection, a failed name lookup); an abort
  // is the caller's own.
  return error instanceof TypeError;
}

export type R5dctlBranchCreateInput = {
  requestId: string;
  branchName: string;
  source: R5dctlWorktreeSource;
  workingTree: R5dctlWorkingTreeMode;
  wait?: R5dctlOperationWait;
};

/** A branch incarnation to delete, as `branches.list` names it; a same-name replacement is never deleted for it. */
export type R5dctlBranchDeletionTarget = { branchName: string; branchId: string };

/** One request deletes 1 to 100 branches of a project, each branch id at most once; deleting one branch is a selection of one. */
export type R5dctlBranchDeletionsInput = { branches: R5dctlBranchDeletionTarget[]; wait?: R5dctlOperationWait };

/**
 * The answer for one requested branch; the deletion runs in the request.
 * `deleted`: gone (also when the incarnation was already gone), with the
 * sessions it deleted. `refused`: left as it was, with the reason and its
 * code (the primary branch, the caller's own conversation's branch, a running
 * conversation, a pending worker switch or launch). `failed`: a storage step
 * failed, with what remains; requesting the deletion again repeats what
 * remains. `queued`: a wait for a conversation of the branch to stop
 * outlasted the request; the deletion runs when it stops
 * (`operations.wait`). `pending`: another request deletes it and had not
 * finished when this one stopped waiting for it.
 */
export type R5dctlBranchDeletionAnswer =
  | { status: "deleted"; branchId: string; branchName: string; sessionIds: string[] }
  | { status: "refused"; branchId: string; branchName: string; error: string; code?: string }
  | { status: "failed"; branchId: string; branchName: string; error: string; remaining?: R5dctlBranchDeletionRemains[] }
  | { status: "queued"; branchId: string; branchName: string; operationId: string; condition: R5dctlOperationCondition; message: string }
  | { status: "pending"; branchId: string; branchName: string; error: string };

/**
 * One answer per requested branch, in request order (200). A request-level
 * 503 `{ error, status: "unknown" }` leaves the outcome unknown: the request
 * may still be running, so ask again (a repeat continues the same deletion
 * and answers `deleted` for an incarnation that is gone).
 */
export type R5dctlBranchDeletionsResponse = { results: R5dctlBranchDeletionAnswer[] };

/** Deletion status keyed by branch incarnation; `completed` also answers an id that no longer exists. */
export type R5dctlBranchDeletionStatus = {
  branchId: string;
  branchName: string | null;
  status: "pending" | "failed" | "completed";
  workerLabel?: string;
  requestedAt?: string;
  updatedAt?: string;
  attempts?: number;
  /** Who asked for the deletion (describeRequester). */
  requester?: string;
  retryReason?: string;
  error?: string;
  failedAt?: string;
  remaining?: R5dctlBranchDeletionRemains[];
};

/** Durable execution state shared by CLI listings and status. `recovering`: a run interrupted by a platform failure
 * is checked and continued automatically; `paused` once that recovery stopped and needs the user. */
export type R5dctlSessionRunState = "waiting" | "failed" | "completed" | "running" | "recovering" | "stopping" | "paused" | "stopped" | "provisioning" | "queued" | "idle";

/** Atomic coordination ownership of a topic within a project branch: the acting session's own, or a sibling checkout named by scope. */
export type R5dctlSessionClaim = {
  topic: string;
  projectId: string;
  /** The slug of the scope project; older servers omit it. */
  projectPath?: string;
  branchName: string;
  holderSessionId: string;
  holderSessionName: string | null;
  /** The holder session's own project branch; a holder native to another branch is foreign to this scope. Older servers omit both. */
  holderProjectId?: string | null;
  holderBranchName?: string | null;
  holderUserId: string;
  /** Bumped on every change of holder; renew and release must present the generation they observed. */
  generation: number;
  note: string | null;
  acquiredAt: string;
  renewedAt: string;
  /** Null only for an implicit `checkout` holder: a session native to the branch holds it until it is idle. */
  expiresAt: string | null;
  expired: boolean;
  /** A synthetic record for a busy native session (running, queued or waiting); nothing is stored for it. */
  implicit?: boolean;
  /** What an implicit holder is doing: `running`, `queued`, `waiting`, `recovering` (an interrupted run recovering
   * automatically) or `paused` (its recovery stopped). Older servers omit it; their implicit holders were running. */
  holderRunState?: R5dctlSessionRunState;
  /** Whether the acting session of the request holds it. */
  heldByActor: boolean;
};

/** A sibling checkout to act on instead of the acting session's own branch; `projectId` is an id or slug. */
export type R5dctlSessionClaimScope = { projectId: string; branchName: string };
/**
 * Whether commands the acting session starts while holding a cross-scope
 * `checkout` claim fence the claimed checkout on its bound worker: no worker
 * does, and `fenceDetail` says what that means. Sent only with an acquired or
 * renewed cross-scope `checkout` claim (older servers sent it with
 * every acquire and renew answer). The claim coordinates between sessions
 * either way.
 */
export type R5dctlSessionClaimFence = {
  fenceExtended?: false;
  fenceDetail?: string;
  /** With an acquired or renewed cross-scope `checkout` claim: the busy sessions native to the claimed branch, each holding its checkout implicitly. Omitted when there are none, and by older servers. */
  nativeHolders?: R5dctlSessionClaim[];
};

export type R5dctlSessionClaimAcquireInput = {
  topic: string;
  sessionId?: string;
  scope?: R5dctlSessionClaimScope;
  /** Lifetime in seconds; 30 minutes when omitted. */
  ttlSeconds?: number;
  note?: string;
  /** On `held_by_other`, register the acting session to be woken when the claim frees up. */
  notify?: boolean;
};
export type R5dctlSessionClaimRenewInput = {
  topic: string;
  sessionId?: string;
  scope?: R5dctlSessionClaimScope;
  generation: number;
  /** New lifetime in seconds from now; 30 minutes when omitted. */
  ttlSeconds?: number;
};
export type R5dctlSessionClaimReleaseInput = { topic: string; sessionId?: string; scope?: R5dctlSessionClaimScope; generation: number };
export type R5dctlSessionClaimListInput = { sessionId?: string; topic?: string; scope?: R5dctlSessionClaimScope };
export type R5dctlSessionClaimAcquireResponse = R5dctlSessionClaimFence & {
  outcome: "acquired" | "renewed" | "held_by_other";
  actorSessionId: string;
  claim: R5dctlSessionClaim;
  /** Present when `notify` registered the acting session as a waiter: a `claim_released` wake follows when the claim frees up. Older servers omit it. `worker` says the acting session has no usable worker: its agent runs the wake only once it has one (`offline`, or `not_taking_work`: connected but taking no work) or once the user selects one (`missing`). */
  waiter?: { registered: true; expiresAt: string; worker?: { label: string | null; state: "offline" | "not_taking_work" | "missing" } };
};
export type R5dctlSessionClaimRenewResponse = R5dctlSessionClaimFence & {
  outcome: "renewed" | "not_holder" | "stale_generation" | "expired" | "missing";
  actorSessionId: string;
  claim: R5dctlSessionClaim | null;
};
export type R5dctlSessionClaimReleaseResponse = {
  outcome: "released" | "not_holder" | "stale_generation" | "missing";
  actorSessionId: string;
  claim: R5dctlSessionClaim | null;
};
export type R5dctlSessionClaimListResponse = {
  actorSessionId: string;
  projectId: string;
  projectPath?: string;
  branchName: string;
  claims: R5dctlSessionClaim[];
};

/** The absolute path of a project branch checkout on the acting session's bound worker. */
export type R5dctlCheckoutPathInput = { sessionId?: string; projectId: string; branchName: string };
export type R5dctlCheckoutPathResponse = {
  actorSessionId: string;
  worker: string;
  projectId: string;
  projectPath: string;
  branchName: string;
  path: string;
};

export type R5dctlSessionSummary = {
  id: string;
  name: string | null;
  branchName: string;
  createdAt: string;
  updatedAt: string;
  /** Live agent state when listed; older servers omit it. */
  runState?: R5dctlSessionRunState;
  /** Time of the last conversation write; absent when no conversation exists yet or on an older server. */
  lastActivityAt?: string;
};

/** One catalog navigation entry; workspace children have null project/branch fields. */
export type R5dctlSessionListEntry = {
  id: string;
  name: string | null;
  projectId: string | null;
  projectPath: string | null;
  branchName: string | null;
  parentSessionId: string | null;
  childCount: number;
  createdAt: string;
  updatedAt: string;
  runState: R5dctlSessionRunState;
  lastActivityAt?: string;
  /** Someone else's session you read: whose it is. `shared`: you read it through a team, with its page there
   * (`/t/<team>/s/<id>`); `published`: it is published to the web and you read it as anyone does,
   * on its page (`/p/<id>`). Its project (`projectPath`) is theirs, `projectId` is null,
   * and `projectPath` and `branchName` are null for their account workspace chat. */
  owner?: { id: string; name: string; handle: string; avatarUrl: string | null };
  shared?: { team: { slug: string; name: string }; path: string };
  published?: { path: string };
  /** `projects.sessions.list`: the folder of your sidebar the chat is in; null for none. */
  folder?: R5dctlChatFolder | null;
};

/** A conversation its owner archived: its main session, when, and who archived it (the
 * person `user:<id>`, or an agent's session `session:<id>`). An archived conversation is off its owner's lists,
 * quiet and read-only until it is unarchived. */
export type R5dctlSessionArchive = { sessionId: string; archivedAt: string; archivedBy: string };

/** A session of the conversation at work, which archiving it stops. */
export type R5dctlArchiveWorkingSession = { id: string; name: string | null; status: string };

/** What archiving a session's conversation would do, changing nothing: what stops (its main session's turn, its
 * sub-agents at work, its processes, each process given 10 seconds) and pauses (its schedules), and the questions
 * and requests that stay open, silent. */
export type R5dctlSessionArchivePreview = {
  sessionId: string;
  /** The conversation's main session. */
  conversationId: string;
  name: string | null;
  sessions: number;
  archived: R5dctlSessionArchive | null;
  refusal: { error: string; code: string } | null;
  atWork: boolean;
  turn: R5dctlArchiveWorkingSession | null;
  subagents: R5dctlArchiveWorkingSession[];
  processes: Array<{ runId: string; sessionId: string; sessionName?: string; workerLabel: string; command: string; description?: string; stale: boolean }>;
  schedules: Array<{ id: string; prompt: string; timing: unknown; timezone: string; nextRunAt: string | null }>;
  requests: number;
  /** Your teams that read it, and whether each archived it for the team already: archiving it is yours alone. */
  teams: Array<{ slug: string; name: string; archived: boolean }>;
};

/** `archive session`: your own conversation archived (with what "Stop and archive" stopped; `teams`: your teams that read
 * it, which still list it, frozen, until they archive it too), or at work: nothing changed without `confirm`. Someone
 * else's, read through a team, is archived for you (`archived_for_you`: out of your lists only); with `team`, for that
 * team (`archived_for_team`: its admins and the conversation's owner). A refusal is an R5dctlApiError
 * (`own_conversation`, `branch_archived`, `team_session_forbidden`, ...). */
export type R5dctlSessionArchiveResult =
  | {
      sessionId: string; conversationId: string; status: "archived"; archive: R5dctlSessionArchive;
      /** The conversation's main session's name, and how many sessions it holds with its sub-agents. */
      name: string | null; sessions: number;
      stopped: { sessions: number; processes: number; unreachable: number };
      teams?: Array<{ slug: string; name: string; archived: boolean }>;
    }
  | { sessionId: string; conversationId: string; status: "at_work"; preview: R5dctlSessionArchivePreview }
  | { sessionId: string; conversationId: string; status: "archived_for_you"; name: string | null; owner: R5dctlTeamPerson }
  | {
      sessionId: string; conversationId: string; status: "archived_for_team"; name: string | null; team: { slug: string; name: string }; created: boolean;
      teamArchive: { sessionId: string; archivedAt: string; archivedBy: R5dctlTeamPerson | null };
    };

/** `unarchive session`: your own comes back (refused, an R5dctlApiError `branch_archived`, while its branch is archived
 * too); someone else's comes back to your lists (`unarchived_for_you`; `choice` is `kept` where a team of yours archived
 * it: it stays in the team's archive for everyone else); with `team`, it comes back for that team. */
export type R5dctlSessionUnarchiveResult =
  | { sessionId: string; conversationId: string; status: "unarchived"; name: string | null }
  | { sessionId: string; conversationId: string; status: "unarchived_for_you"; name: string | null; owner: R5dctlTeamPerson; choice: "archived" | "kept" | null }
  | { sessionId: string; conversationId: string; status: "unarchived_for_team"; name: string | null; team: { slug: string; name: string }; unarchived: boolean };

/** An archived conversation, as `get sessions --archived` lists it: who and when, its last activity and where it is. */
export type R5dctlArchivedSession = R5dctlSessionArchive & {
  name: string | null;
  target: { type: "project"; projectId: string; projectSlug: string; branchName: string } | { type: "workspace" };
  lastActiveAt: string;
  createdAt: string;
  subagents: number;
  asks: { kind: string; text: string } | null;
  branchArchived: { archivedBranchId: string } | null;
};

/** Why a teammate's conversation is archived for you (`get sessions --archived`): your own choice (`you`: Archive for me,
 * or Archive branch for me with `scope: "branch"`), or every team you read it through archived it (`team`). */
export type R5dctlReaderPlace = {
  archived: boolean;
  reason: "you" | "team" | null;
  choice: { choice: "archived" | "kept"; scope: "session" | "branch"; at: string } | null;
  kept: boolean;
  teamArchives: Array<{ team: { slug: string; name: string }; scope: "session" | "branch"; archivedAt: string; archivedBy: R5dctlTeamPerson | null }>;
};
/** A teammate's conversation archived for you, by its main session (`projectSlug` and `branchName` null, `workspace`,
 * for their account workspace chat). */
export type R5dctlArchivedTeammateSession = {
  session: {
    id: string; name: string | null; projectSlug: string | null; branchName: string | null; workspace: boolean; repositoryKey: string; owner: R5dctlTeamPerson; path: string;
    team: R5dctlReadingTeam; teams: R5dctlReadingTeam[]; place: R5dctlReaderPlace;
  };
  /** Your project for its repository; null where you have none, for one shared with you and not with the team. */
  readerProjectId: string | null;
  subagents: number;
  lastActiveAt: string;
};

/** What `r5dctl search` searches: `message`, a prompt or an agent's
 * reply; `tool`, a tool call's name and input; `error`, a tool's error or a
 * model failure; `output`, a tool's output (when the index holds outputs). */
export type R5dctlSearchKind = "message" | "tool" | "error" | "output";

/** Whose messages a search keeps: `me`, only your own. */
export type R5dctlSearchFrom = "me";

export type R5dctlSearchInput = {
  q: string;
  /** A project's slug or ID. */
  project?: string;
  branch?: string;
  session?: string;
  /** An ISO time, or a duration back from now: 30m, 12h, 7d, 2w. */
  since?: string;
  until?: string;
  kinds?: R5dctlSearchKind[];
  /** Only your own conversations, not those shared with your teams, or with you as a member of one. */
  mine?: boolean;
  /** `me`: only your own messages, what you typed or answered a question with in your own conversations (the search page's From me). */
  from?: R5dctlSearchFrom;
  /** False leaves sub-agents out: sessions another session started, while they keep their parent (the search page's Without sub-agents). */
  subagents?: boolean;
  limit?: number;
  cursor?: string;
};

/** A conversation someone shares with one of your teams, or with you as a member of it: its page there. */
export type R5dctlSearchShared = { teamSlug: string; ownerHandle: string; path: string };

export type R5dctlSearchHit = {
  sessionId: string;
  sessionName: string | null;
  projectId: string | null;
  projectSlug: string | null;
  branchName: string | null;
  /** Open it with `r5dctl conversation inspect-node <sessionId> <nodeId>`. */
  nodeId: string;
  /** `text` (or `text:<n>`), `call:<toolCallId>` or `error`. */
  part: string;
  kind: R5dctlSearchKind;
  /** A message's writer: user, agent (authorSessionId), worker or assistant. */
  author: string | null;
  authorSessionId: string | null;
  toolName: string | null;
  createdAt: string;
  /** UTF-16 offsets of the match in `snippet`. */
  snippet: string;
  matchStart: number;
  matchEnd: number;
  shared: R5dctlSearchShared | null;
  /** Its conversation is archived: search still finds it. Older servers omit it. */
  archived?: boolean;
  /** The session its conversation is a sub-agent of, when you read that one too. Older servers omit it. */
  parentSessionId?: string | null;
};

export type R5dctlSearchPage = {
  results: R5dctlSearchHit[];
  /** First page only: the session whose ID is the query and, as the search page finds them, sessions whose name holds
   * every word, each at the start of a word in the name (none with `kinds` or `from`; with `since` or `until`, only
   * those that changed in that time); `parentSessionId` as a hit's. */
  sessions: Array<{ id: string; name: string | null; projectId: string | null; projectSlug: string | null; branchName: string | null; updatedAt: string; shared: R5dctlSearchShared | null; archived?: boolean; parentSessionId?: string | null }>;
  nextCursor: string | null;
  /** Your conversations whose newest nodes the index does not hold yet. */
  pendingSessions: number;
  /** The filters the server applied: `me` for only your own messages, else null; false when it left sub-agents out. Older servers omit them. */
  from?: R5dctlSearchFrom | null;
  subagents?: boolean;
};

export type R5dctlBranchDescription = {
  project: R5dctlProject;
  branchName: string;
  /** The managed branch incarnation; null when only sessions carry the name. */
  branchId: string | null;
  /** Who asked for the branch (describeRequester); null when its creation recorded none. Older servers omit it. */
  createdBy?: string | null;
  deletion: R5dctlBranchDeletionState | null;
  /** Set when the branch is archived; `branchId` is then its archived incarnation. */
  archived?: (R5dctlArchivedBranch & { id: string; branchName: string; sessionCount?: number; lastSessionAt?: string | null }) | null;
  sessions: R5dctlSessionSummary[];
};

export type R5dctlSessionDescription = {
  id: string;
  projectId: string;
  projectPath: string;
  projectName: string;
  branchName: string;
  name: string | null;
  fixedMode?: ChatMode | null;
  createdAt: string;
  updatedAt: string;
  /** `describe` and `recent`: the worker the session runs on, or null when unassigned. */
  workerLabel?: string | null;
  /** `recent`: the session's current execution status. */
  runState?: R5dctlSessionRunState;
  /** `recent`: the latest of session update, run activity, and input timestamps; without sub-agents, the latest activity
   * of any of the chat's sessions. */
  lastActivityAt?: string;
  /** `describe` and `recent`: the session that started this one; null for a chat's main session. */
  parentSessionId?: string | null;
  /** `describe` and `recent`: the folder of your sidebar its chat is in; null for none. */
  folder?: R5dctlChatFolder | null;
  /** `describe` only: the model, effort and provider the session's current input runs on, or its scope's default; its
   * speed and Daybreak only when they aren't the default (Standard, off). */
  model?: string | null;
  effort?: ModelEffort | null;
  speed?: ModelSpeed;
  daybreak?: boolean;
  provider?: string | null;
};

export type R5dctlPendingQuestionOption = {
  id: string;
  label: string;
  description?: string;
};

export type R5dctlPendingQuestion = {
  id: string;
  question: string;
  allowMultiple?: boolean;
  options: R5dctlPendingQuestionOption[];
};

export type R5dctlRequestedEnv = {
  name: string;
  description: string;
};

/** How `sessions.conversation()` renders `agentText`: human-readable text
 * (the default) or every message part as JSON, with the request's tool
 * definitions and system prompt only when asked for. */
export type R5dctlConversationRenderOptions = {
  format?: "human" | "raw";
  includeTools?: boolean;
  includeSystem?: boolean;
  /** Which items come with the text, in `conversation` and `thread`: all (the default), which are many in a long
   * conversation, those of its end, or none. A server that predates the option sends all. */
  items?: "all" | "end" | "none";
};

export type R5dctlConversationResponse = {
  session: R5dctlSessionDescription;
  /** The conversation, with every item of every branch and its complete body (`items`: with those asked for). */
  conversation: unknown;
  /** The active branch: its nodes from the first to the head (`items`: those asked for). */
  thread: unknown[];
  /** The transcript of the active branch as the agent's model sees it,
   * rendered with the requested options: its latest model request, then what
   * came after it (under `## After the request`). */
  agentText: string;
  pendingQuestions: R5dctlPendingQuestion[];
  requestedEnvs: R5dctlRequestedEnv[];
};

export type R5dctlSessionEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_use_start"; toolCallId: string; toolName: string }
  | { type: "input_json_delta"; toolCallId: string; partial_json: string }
  | { type: "stream_reset"; attempt: number; maxAttempts: number }
  | { type: "tool_call"; data: unknown }
  | { type: "tool_progress"; toolCallId: string; progress: unknown }
  | { type: "response"; data: { node: unknown; optimisticResponseId?: string; conversationRevision: number } }
  | { type: "session"; data: unknown }
  | { type: "status"; status: unknown; statusVersion: number }
  | { type: "files_updated"; files: unknown[] }
  | { type: "token_usage"; input: number; output: number; contextWindow?: number }
  | { type: "queue_updated"; queue: unknown; queueVersion: unknown }
  | { type: "done" }
  | { type: "stopped" }
  | { type: "error"; message: string }
  | { type: "agent_running"; running: boolean }
  | { type: "fresh_context_failed"; message: string }
  | { type: "shell_result"; stdout: string; stderr: string; exitCode: number; fileChanges: unknown[]; cwd: string }
  | { type: string; [key: string]: unknown };

export type R5dctlConversationWorkDetail = "compact" | "summary" | "full";

export type R5dctlConversationOverviewView = "standard" | "skeleton";

export type R5dctlConversationWorkPolls = "fold" | "include";

export type R5dctlConversationWorkMetadata = {
  id: string;
  callCount: number;
  thinkingCount: number;
};

export type R5dctlConversationTurnInProgress = {
  state: "pending_user_message" | "pending_tools" | "pending_tool_results";
  pendingCallCount: number;
  lastNodeTimestamp: string;
  lastNodeId: string;
};

export type R5dctlConversationOverviewResponse = {
  session: R5dctlSessionDescription;
  overviewText: string;
  view?: R5dctlConversationOverviewView;
  /** Which active-thread turns the text covers; a turn is one user-role message plus the agent work after it. */
  range: {
    totalTurns: number;
    firstTurn: number;
    lastTurn: number;
    earlierTurnsOmitted: number;
    /** Start nodes of the omitted prefix, for inspect-node or a file-redirected full overview. */
    omittedTurns?: { firstStartNodeId: string; lastStartNodeId: string };
    textTruncated: boolean;
  };
  turnInProgress?: R5dctlConversationTurnInProgress | null;
  works: R5dctlConversationWorkMetadata[];
  pendingQuestions: R5dctlPendingQuestion[];
  requestedEnvs: R5dctlRequestedEnv[];
};

export type R5dctlConversationNodeResponse = {
  session: R5dctlSessionDescription;
  nodeId: string;
  node: unknown;
  previousNodeId: string | null;
  nextNodeIds: string[];
  activeNextNodeId: string | null;
  onActiveBranch: boolean;
  workId: string | null;
};

export type R5dctlConversationLastMessageResponse = {
  session: R5dctlSessionDescription;
  /** The session's execution status, as `session status` reports it. */
  status: R5dctlSessionRunStatus;
  /** The agent's newest message with text on the active thread; null before it has written any. */
  message: {
    nodeId: string;
    timestamp: string;
    content: string;
    /** The agent's turn ended with this message: it calls no tools and nothing follows it on the thread. */
    final: boolean;
  } | null;
};

export type R5dctlConversationWorkResponse = {
  session: R5dctlSessionDescription;
  work: R5dctlConversationWorkMetadata;
  detail: R5dctlConversationWorkDetail;
  calls?: { first: number; last: number };
  workText: string;
};

export type R5dctlConversationHeadResponse = {
  session: R5dctlSessionDescription;
  head: string;
  revision: number;
};

export type R5dctlConversationForkResponse = {
  session: R5dctlSessionDescription;
  sourceSessionId: string;
  forkedFromNodeId: string;
  copiedNodeCount: number;
};

/** A session's execution status, as `session status` reports it; `recovering` as in `R5dctlSessionRunState`. */
export type R5dctlSessionRunStatus = "stopping" | "idle" | "provisioning" | "queued" | "running" | "recovering" | "waiting" | "paused" | "completed" | "failed" | "stopped";

/**
 * The model, effort and provider a conversation's head runs on: what
 * the latest input on the path that ends at its selected head chose (a
 * message's selection, or a Resume's), else the default model of its project
 * and branch (the account's, for a workspace conversation). Its next model
 * step runs on it, unless a queued input changes it first (that input's
 * `model`). It follows the head: a message that changes the model, a Resume
 * that chooses one, or a head moved back to an earlier turn changes it.
 */
export type R5dctlSessionModel = {
  /**
   * `resolved`: it runs on `id` at `effort` on `provider`; a null `effort`
   * means the model takes no effort. `unavailable`: what the head selects
   * can't run (a deleted provider or model, an effort the model doesn't take,
   * no provider set up), so its next model step is refused; `reason` says why;
   * `id`, `effort` and `provider` are what it names, null where they can't be
   * determined. `unknown`: the conversation's history can't be read right now
   * (`reason`); nothing is known.
   */
  state: "resolved" | "unavailable" | "unknown";
  /** The model ID. */
  id: string | null;
  effort: ModelEffort | null;
  /** Only when it isn't Standard: `fast`. */
  speed?: ModelSpeed;
  /** Only when it runs with OpenAI's Daybreak. */
  daybreak?: boolean;
  /** The provider: its connection's name. Absent on a teammate's or a published session, whose reader never sees the owner's connections. */
  provider?: string | null;
  /** `input`: an input on the head's path chose the model; `default`: none did, so the default model runs (at the effort an input chose, else that model's default) and follows that default; null when unknown. */
  source: "input" | "default" | null;
  /** Why it is unavailable or unknown. */
  reason?: string;
};

/** What a queued message changes the model to once it is delivered, when that differs from what the
 * conversation runs on before it: messages are delivered in order, each from what the one before it left. */
export type R5dctlQueuedInputModel = {
  id: string;
  effort: ModelEffort | null;
  /** As in `R5dctlSessionModel`. */
  speed?: ModelSpeed;
  daybreak?: boolean;
  /** Absent on a teammate's or a published session. */
  provider?: string | null;
};

/** Recorded execution facts, not a claim that the assigned task succeeded. */
export type R5dctlSessionObservation = {
  pendingBrowserAction?: { id: string; action: string; hostname: string; resourceId: string; instanceId: string; state: "pending" | "unknown"; startedAt: string; ageMs: number; message: string } | null;
  pendingWorker?: {
    id: string;
    phase: "publish" | "hydrate" | "confirmed" | "unknown";
    target: string | null;
    previousWorker: string | null;
    deliveries: { step: "publish" | "hydrate"; actionId: string; delivery: "not_recorded" | "queued" | "delivered" | "admitted" | "acknowledged"; state: "not_recorded" | "pending" | "completed" | "rejected" | "unknown" }[];
  } | null;
  execution: { phase: string; runId: string | null; generationState: "running" | "completed" | "cancelled" | "waiting" | "unknown" | null };
  taskOutcome: "unknown";
  progress: { transcript: R5dctlSessionProgress | null; model: R5dctlSessionProgress | null; tool: R5dctlSessionProgress | null };
  wait: { kind: "durable" | "provider" | "interactive"; reason: string | null; until: string | null; wakeConditions: string[] } | null;
  blockers: {
    kind:
      | "manual_stop"
      | "model_failure"
      | "interrupted"
      | "stop_pending"
      | "workspace_remediation"
      /** The session's worker is switching releases; it continues automatically. */
      | "worker_update"
      /** An operator's maintenance pause covers the session; it continues automatically. */
      | "maintenance"
      /** The session's worker is offline; it continues once the worker reconnects. */
      | "worker_offline"
      /** The session's worker is connected but takes no work (its keeper doesn't renew its authority): its requests
       * are refused, and the session continues once the worker takes work again. */
      | "worker_not_taking_work"
      /** The session stopped without a usable worker; selecting one continues it. */
      | "worker_required"
      /** The computer that the session's own agent (Claude Code, Codex, Antigravity) runs on isn't connected; the
       * session continues once it is back. */
      | "agent_host_away"
      /** The session waits until another agent finishes: its account, or the server, runs as many at once as it may.
       * It starts by itself. */
      | "agents_at_once"
      | "receipt_reconciliation"
      | "interactive_input"
      | "passive";
    action: string;
    /** `model_failure`: the model provider's safety check stopped the last response, with its token for the policy area
     * and its explanation, each null when it gave none. A message continues the session; after any other failure
     * messages wait for a resume. */
    refusal?: { category: string | null; explanation: string | null };
    incidentId?: string;
    remediationSessionId?: string;
    incidentKind?: string;
    /** `maintenance`: the pause, since when, and its announced end (null when none was announced).
     * `worker_not_taking_work`: since when the worker has taken no work, on its clock. */
    pauseId?: string;
    since?: string;
    until?: string | null;
    /** `worker_offline`, `worker_not_taking_work` and `worker_required`: the worker the session is bound to, null when
     * none is selected. */
    workerLabel?: string | null;
  }[];
  queuedInputs: {
    total: number;
    items: {
      id: string;
      kind: string;
      sequence: number;
      acceptedAt: string;
      /** A message's sender (prompt, steer or force) as its attribution header names it; absent for wakes and Stop. */
      from?: string;
      /** The model the conversation runs on once this input is delivered, when that changes it; absent otherwise. */
      model?: R5dctlQueuedInputModel;
    }[];
    truncated: boolean;
  };
  childSessions: {
    total: number;
    active: number;
    items: { sessionId: string; name: string | null; status: string; updatedAt: string }[];
    truncated: boolean;
  };
};
export type R5dctlSessionProgress = { nodeId: string; type: string; at: string; toolName?: string };

export type R5dctlSessionRunResponse = Partial<R5dctlSessionObservation> & {
  sessionId: string;
  branchName: string;
  /** Launch-time worktree origin of a new-worktree run; null on an existing worktree. Never a commit hash. */
  sourceBranch: string | null;
  workingTree: R5dctlWorkingTreeMode | null;
  baselineCommit: string | null;
  workspaceHead: string | null;
  worker: string;
  status: R5dctlSessionRunStatus;
  runStatus: R5dctlSessionRunStatus;
  generation: number;
  createdAt: string;
  updatedAt: string;
  queuedAt?: string;
  startedAt?: string;
  completedAt?: string;
  failedAt?: string;
  stoppedAt?: string;
  error?: string;
  /** Worker queue state of a new worktree's creation: only while provisioning, and only from a worker that receipts it. */
  provisioningQueuePosition?: number;
  provisioningQueuedAt?: string;
  /** Legacy, no longer sent: read branch state with git in the worker checkout. */
  headCommit?: string | null;
  headCommitError?: string;
  summary: string;
  diffSummary: string;
  sessionPath: string;
  sessionUrl?: string;
  parentSessionId?: string;
  /** A subagent detached from the session that started it (`sessions.detach`): that session and when. */
  detachedFrom?: { sessionId: string; at: string };
  /** The model, effort and provider its conversation's head runs on (`R5dctlSessionModel`); older servers omit it. */
  model?: R5dctlSessionModel;
  /** `sessions.status` only: what a Stop and a continuation of the session need (`R5dctlSessionChoices`); older
   * servers omit it. */
  choices?: R5dctlSessionChoices;
};

/**
 * Stop and continue choices. A Stop, and every input that continues a
 * stopped session (a prompt, an answer, a dismissal that tells the agent, a
 * resume, a move of the conversation's head), can mean more than one thing in
 * an orchestration of agents. Wherever it does, the request says which:
 * nothing is chosen by default, and a request that leaves a choice open is
 * refused before anything happens (409 `stop_choice_required` or
 * `continue_choice_required`, `R5dctlChoiceRefusal`), as is one whose sessions
 * changed since they were seen (`continue_choices_changed`). A choice that
 * doesn't apply is accepted and ignored. `sessions.status` says which choices
 * a Stop and a continuation of a session need (`choices`).
 */
/** What happens to subagents: when stopping, those at work under the session; when the conversation's head moves back
 * to an earlier node, those started after that node. `stop`: they stop too (quietly, after a move). `continue`: they
 * keep working, or continue when they were stopped. */
export const R5DCTL_SUBAGENT_CHOICES = ["stop", "continue"] as const;
export type R5dctlSubagentChoice = (typeof R5DCTL_SUBAGENT_CHOICES)[number];
/** Whether the agent that started a stopped subagent is told: `tell`, with the user's reason if they give one;
 * `quiet`, never. */
export const R5DCTL_PARENT_CHOICES = ["tell", "quiet"] as const;
export type R5dctlParentChoice = (typeof R5DCTL_PARENT_CHOICES)[number];
/** A session stopped together with other sessions: `all` of them continue (the stop notices they left are removed),
 * or only `this` one (it reads the notices of those that stay stopped). */
export const R5DCTL_GROUP_CHOICES = ["all", "this"] as const;
export type R5dctlGroupChoice = (typeof R5DCTL_GROUP_CHOICES)[number];
/** A move back to a node where the conversation was on another branch: `switch` back to that branch, or `stay` on the
 * current one. Only the conversation's branch changes; commits and files are never touched. */
export const R5DCTL_BRANCH_CHOICES = ["switch", "stay"] as const;
export type R5dctlBranchChoice = (typeof R5DCTL_BRANCH_CHOICES)[number];
/** The longest reason for a Stop the user can give, in characters (the server's STOP_REASON_MAX_CHARS). */
export const R5DCTL_STOP_REASON_MAX_CHARS = 2_000;

/** The codes of a refusal for a choice left open, or for sessions that changed since they were seen. */
export const R5DCTL_CHOICE_REFUSAL_CODES = ["stop_choice_required", "continue_choice_required", "continue_choices_changed"] as const;

/** A session a choice concerns. */
export type R5dctlChoiceSession = {
  id: string;
  name: string | null;
  branchName: string | null;
  projectId: string | null;
  /** 1 for a direct subagent of the session the choice is about, +1 per level below it; 0 for its parent. */
  depth: number;
  /** queued, running, waiting, blocked, stopped or idle. */
  state: string;
};

/** What a Stop of a session asks. */
export type R5dctlStopChoicePlan = {
  sessionId: string;
  /** The main session of the job it belongs to. */
  rootSessionId: string;
  /** The subagents a Stop with `subagents: "stop"` reaches below it: every working one at any depth, and the idle ones
   * between the session and them. Empty: no `subagents` choice. */
  workingSubagents: R5dctlChoiceSession[];
  /** The agent that started the session, which a Stop of it tells unless it is `quiet`. Null: no `parent` choice (no
   * parent, or the parent is the one stopping it). */
  parent: R5dctlChoiceSession | null;
};

/** Why sessions stopped together: a model failure that spread from a subagent to the sessions above it, a Stop that
 * reached a family, or a database restore's Stop. */
export type R5dctlStoppedGroupKind = "model_failure" | "family_stop" | "restore_stop";

/** A session of a group stopped together, and what continuing them all does to it. */
export type R5dctlStoppedGroupSession = {
  id: string;
  name: string | null;
  branchName: string | null;
  projectId: string | null;
  parentSessionId: string | null;
  /** 0 for the topmost session of the group, +1 per level below it. */
  depth: number;
  workerLabel: string | null;
  stopReason: R5dctlStoppedGroupKind;
  /** `resume`: it resumes; `restore_waiting`: back to waiting; `restore_idle`: back to idle. */
  action: "resume" | "restore_waiting" | "restore_idle";
  /** The stop notices on it that continuing them all removes. */
  removedStopNotices: number;
  /** Continuing it runs interrupted tool calls again (`pendingToolNames`). */
  requiresToolReplayConfirmation: boolean;
  pendingToolNames?: string[];
  hasQueuedMessages: boolean;
  modelId: string | null;
  /** Why it can't continue now (an offline worker, a worker move, an archived branch, …); null when it can. */
  blocker: string | null;
};

/** The sessions stopped together with a session, which `group: "all"` continues. */
export type R5dctlStoppedGroup = {
  available: boolean;
  kind: R5dctlStoppedGroupKind | null;
  rootSessionId: string | null;
  sessions: R5dctlStoppedGroupSession[];
  removedStopNoticesCount: number;
  requiresToolReplayConfirmation: boolean;
  canResumeAll: boolean;
};

/** What continuing a session asks. */
export type R5dctlContinueChoicePlan = {
  /** The sessions stopped together with it; null: no `group` choice. */
  group: R5dctlStoppedGroup | null;
  /** Subagents started after the node a move goes back to, still working or stopped; null: no `subagents` choice.
   * Continuing the stopped ones may run their interrupted tool calls again. */
  subagents: { nodeId: string; sessions: R5dctlChoiceSession[]; requiresToolReplayConfirmation: boolean; pendingToolNames: string[] } | null;
  /** The conversation was on another branch at that node; null: no `branch` choice. A branch that isn't live
   * (`branchStatus`) offers only to stay, and the request needs no choice. */
  branch: { currentBranch: string; nodeBranch: string; branchStatus: "live" | "archived" | "archiving" | "deleting" | "deleted" } | null;
};

/** What a Stop and a continuation of a session need (`sessions.status`): the choices each leaves open name the inputs
 * its refusal asks for. */
export type R5dctlSessionChoices = {
  stop: R5dctlStopChoicePlan;
  /** While it is stopped: what continuing it asks, as a resume does. */
  continue?: R5dctlContinueChoicePlan;
  /** The user stopped it without telling the agent that started it (`parent: "quiet"`). */
  pausedQuietly?: boolean;
};

/** A Stop or a continuation refused for a choice it left open, or for sessions that changed since they were seen: the
 * body of its 409 (`R5dctlApiError.body`). `error` says what to choose; `required` names the choices and `choices`
 * what each concerns. Nothing was recorded (`rejectedBeforeAdmission`). */
export type R5dctlChoiceRefusal =
  | { error: string; code: "stop_choice_required"; required: ("subagents" | "parent")[]; choices: R5dctlStopChoicePlan; rejectedBeforeAdmission?: true }
  | {
      error: string;
      code: "continue_choice_required" | "continue_choices_changed";
      required: ("group" | "subagents" | "branch" | "confirmPendingToolReplay")[];
      choices: R5dctlContinueChoicePlan;
      rejectedBeforeAdmission?: true;
    };

/** The refusal `error` carries when it is one for a choice left open; null otherwise. */
export function r5dctlChoiceRefusal(error: unknown): R5dctlChoiceRefusal | null {
  if (!(error instanceof R5dctlApiError) || error.status !== 409) return null;
  const code = r5dctlErrorCode(error);
  return code && (R5DCTL_CHOICE_REFUSAL_CODES as readonly string[]).includes(code) ? (error.body as R5dctlChoiceRefusal) : null;
}

/** What `group: "all"` continued: each session of the group resumed, went back to waiting or back to idle, and the
 * stop notices the group left were removed. */
export type R5dctlGroupContinueResult = {
  success: true;
  resumedSessionIds: string[];
  restoredWaitingSessionIds: string[];
  restoredIdleSessionIds: string[];
  removedStopNoticesCount: number;
};

export type R5dctlSessionStartResponse = (R5dctlSessionRunResponse | R5dctlSessionStatusUnavailable) & {
  /** A start with `draft: true`: the draft its prompt became. Nothing runs until the conversation's owner sends it. */
  draft?: R5dctlStartDraft;
};
export type R5dctlSessionStatusResponse = R5dctlSessionRunResponse;
/**
 * Sent in place of the run status when a request was accepted but the session
 * status could not be read afterwards. The request's own receipt beside it
 * (message delivery, resume, or the started session) is authoritative: the
 * input was accepted, so do not send it again. Check `session status` later.
 */
export type R5dctlSessionStatusUnavailable = {
  sessionId: string;
  sessionPath?: string;
  sessionUrl?: string;
  statusUnavailable: { error: string };
};
export type R5dctlMessageBlocker =
  | { reason: "pending_tool_replay"; pendingToolNames: string[] }
  | { reason: "manual_stop" }
  | { reason: "model_failure" }
  | { reason: "worker_recovery" }
  | { reason: "interactive_input"; questionIds: string[]; environmentRequest: boolean }
  | { reason: "explicit_continuation_required" }
  /** `needsUser`: what that remediation needs the user for, as `R5dctlWorkspaceIncident` says it. */
  | { reason: "workspace_remediation"; needsUser?: "question" | "unanswered" | "stopped" | "ended" | null }
  | { reason: "superseded_message" };

/** Acknowledgement of the original input, separate from the recipient's durable run status.
 * `quiet`: a quiet dismissal, which closes its request and reaches no one. */
export type R5dctlMessageDelivery = {
  messageId: string;
  queueId: string | null;
  status: "queued" | "starting" | "started" | "steered" | "forced" | "blocked" | "recorded" | "quiet";
  blocker: R5dctlMessageBlocker | null;
  /** The worker the input was accepted on, where the recipient reads it. */
  worker?: string;
  /** The move to another worker the input made before it was accepted
   * (`moveTo`); null when it moved nothing. `from` is null when the session had no worker. */
  move?: { from: string | null; to: string } | null;
};
/**
 * Where an input to an existing session is delivered. With neither,
 * on the worker the session runs on now; it never moves the session.
 * `worker` only checks: on another worker the input is refused (409
 * `recipient_on_another_worker`), nothing delivered or moved. `moveTo` moves
 * an idle or stopped session there first; the receipt's `move` and the
 * recipient's message header say so. At most one of them.
 */
export type R5dctlInputWorker = { worker?: string; moveTo?: string };
export type R5dctlSessionPromptResponse = (R5dctlSessionRunResponse | R5dctlSessionStatusUnavailable) & {
  messageDelivery: R5dctlMessageDelivery;
};
/** A dismissal's receipt also names the request it dismissed: its
 * call, the tool that asked and, for a new dismissal, what it asked, and
 * whether it was quiet (closed without telling the asking agent). */
export type R5dctlSessionDismissResponse = R5dctlSessionPromptResponse & {
  dismissed: { toolCallId: string; toolName: string; summary?: string; quiet?: boolean };
};
/** What became of one of a session's requests to the user (`sessions.requests`):
 * `open` waits for the user; `reply_queued` has an answer, or a dismissal
 * that tells the agent, on its way to it; `answered` and `dismissed` were
 * closed by a reply or by the asking agent itself (`by: "asking_agent"`, with
 * its `reason`); `quiet` marks a dismissal the asking agent was not told
 * about; `closed` was closed without a reply the branch records. */
export type R5dctlUserRequestStatus = {
  toolCallId: string;
  toolName: "ask_user_questions" | "request_env_variables";
  kind: "question" | "credentials";
  summary: string;
  askedAt: string;
  state: "open" | "reply_queued" | "answered" | "dismissed" | "closed";
  quiet?: true;
  by?: "user" | "agent" | "asking_agent";
  agent?: { sessionId: string; sessionName?: string; workerLabel: string };
  reason?: string;
  closedAt?: string;
};
export type R5dctlSessionRequestsResponse = { session: R5dctlSessionDescription; requests: R5dctlUserRequestStatus[] };

/** The agent session that saved a draft with its credential, as that credential names it (never what the caller says). */
export type R5dctlSessionDraftAuthor = { kind: "agent"; sessionId: string; sessionName?: string; workerLabel?: string };

/**
 * One of a conversation's drafts (`sessions.drafts`): a message saved instead of sent, by the conversation's owner (in
 * the chat, or with their own credential), by a teammate with the owner's prompt access, or by an agent with its
 * credential. The chat shows a conversation's drafts as chips above its composer, where the owner, and a teammate with
 * prompt access, reads, edits, sends or discards each one. Nothing runs until one of them sends a draft, also one an
 * agent saved: it is then their message, whose input ID is the draft's `id`.
 */
export type R5dctlSessionDraft = {
  /** The draft's identity: it stays across saves and is its message's input ID once it is sent. */
  id: string;
  /** Increases with every save: a replacement names the revision it replaces. */
  revision: number;
  message: string;
  /** Files attached in the chat, each with the worker that holds it: the API attaches none, and its replacement of a
   * draft keeps the draft's. */
  attachments: { filename: string; worker?: { label: string; resourceId: string } }[];
  /** The model the message is sent with: its provider connection (`provider` is the connection's kind), model ID and
   * options; empty when the draft names none. */
  context: { connection?: { provider: string; connectionId: string }; model?: string } & ModelRunOptions;
  /** The worker the message is sent to; null: the conversation's. */
  workerLabel: string | null;
  /** The agent session that saved it; null: a person wrote it. */
  author: R5dctlSessionDraftAuthor | null;
  /** The owner changed an agent's draft since that agent saved it: the draft is the owner's now, and the agent may no
   * longer replace or withdraw it. */
  editedByOwner: boolean;
  /** The teammate who saved it last, with the owner's prompt access: it is theirs until the owner saves it, and the agent
   * that wrote it may no longer replace or withdraw it. Null, or absent from an older server: nobody but the owner and
   * the agent did. */
  savedBy?: { userId: string; name: string; handle: string } | null;
  /** The teammate with the owner's prompt access who took it out of the conversation's queue, where it waited as a
   * message, until the owner saves, sends or discards it. Null, or absent from an older server, for any other draft. */
  takenOutBy?: { userId: string; name: string; handle: string } | null;
  createdAt: string;
  updatedAt: string;
};

/** The most drafts a conversation holds: a save beyond them is refused until one is sent or discarded (the server's
 * SESSION_DRAFTS_MAX). */
export const R5DCTL_SESSION_DRAFTS_MAX = 50;

/** A conversation's drafts, newest first (`sessions.drafts`). */
export type R5dctlSessionDraftsResponse = { session: R5dctlSessionDescription; drafts: R5dctlSessionDraft[] };

/**
 * What `sessions.saveDraft` saves. `id` is the draft's identity (a UUID), which becomes its message's input ID once the
 * owner sends it. With `expectedRevision` null it creates draft `id`: a retry with the same `id` and content answers
 * the draft it created (`created: false`), and the same `id` with other content is refused. A number replaces exactly
 * that revision of draft `id`, and a revision that moved meanwhile is refused (409); a retry whose first answer was
 * lost answers the draft it saved. `model`, `effort`, `speed`, `daybreak` and `provider` choose the model the message
 * is sent with, resolved as for `sessions.prompt`; `worker` the worker it is sent to (null: the conversation's). What a save leaves out, a new
 * draft doesn't name, and a replacement keeps from the draft, its files too. A draft saved with the API carries text
 * only.
 */
export type R5dctlSessionDraftSaveInput = {
  id: string;
  expectedRevision: number | null;
  /** Its text, at most `MESSAGE_MAX_CHARACTERS` long, as the message it becomes. */
  message: string;
  /** A model ID (`models.list`). */
  model?: string;
  /** One of the model's efforts; alone, the model the conversation runs on now, at that effort. */
  effort?: ModelEffort;
  /** The speed and OpenAI's Daybreak, for a model that offers them; alone, as the effort. */
  speed?: ModelSpeed;
  daybreak?: boolean;
  /** The provider, needed only when two enabled providers offer the model's ID. */
  provider?: string;
  /** The worker the message is sent to: sending it to another worker than the conversation's moves the conversation
   * there, as the chat's worker menu does. Null: the conversation's; omitted: as the draft has it (a new draft: the
   * conversation's). */
  worker?: string | null;
};

/** The draft `sessions.saveDraft` saved; `created` is false for a replacement and for a retry that found the draft. */
export type R5dctlSessionDraftSaveResponse = { session: R5dctlSessionDescription; draft: R5dctlSessionDraft; created: boolean };

/** What `sessions.discardDraft` did: `discarded` false when the draft was gone already (sent or discarded). */
export type R5dctlSessionDraftDiscardResponse = { session: R5dctlSessionDescription; draftId: string; discarded: boolean };

/** The draft a start with `draft: true` saved its prompt as: the new conversation's draft, at its first revision. */
export type R5dctlStartDraft = { id: string; revision: number };
export type R5dctlSessionResumeResponse = (R5dctlSessionRunResponse | R5dctlSessionStatusUnavailable) & {
  /** `restored`: with `group: "all"`, the session went back to waiting or to idle at once, without a run, and the
   * resume is `applied`; its status's generation is then still the one its Stop ended. */
  resume: { requestId: string; status: "queued" | "applied" | "blocked"; restored?: "waiting" | "idle" };
  /** With `group: "all"`: what each session stopped together with it did. */
  group?: R5dctlGroupContinueResult;
};
export type R5dctlSessionStopResponse = { sessionId: string; status: "stopped" };
export type R5dctlSessionSetWorkerResponse = { sessionId: string; worker: string; previousWorker: string | null };
/** What `sessions.detach` did: the session it was detached from (its name, null
 * once deleted), `changed` false for a retry of an accepted detach,
 * `parentNotified` whether that session was busy and was told, and
 * `sharedWith` the teams, and `sharedWithMembers` the members of a team it was
 * shared with (absent from a server that predates them), that read it through
 * a session above it and now read it through a share of its own. */
export type R5dctlSessionDetachResponse = {
  sessionId: string;
  detachedFrom: { sessionId: string; name: string | null; at: string };
  changed: boolean;
  parentNotified: boolean;
  sharedWith: Array<{ id: string; slug: string; name: string }>;
  sharedWithMembers?: R5dctlTeamPerson[];
};

type R5dctlSessionStartBaseInput = {
  worker: string;
  /** A model ID (`models.list`); omitted, the branch's default model. */
  model?: string;
  /** One of the model's efforts; omitted, its default effort. */
  effort?: ModelEffort;
  /** `fast` for a model that offers it (`models.list`); omitted, Standard. */
  speed?: ModelSpeed;
  /** OpenAI's Daybreak, for a model that offers it (`models.list`); omitted, off. */
  daybreak?: boolean;
  /** The provider, needed only when two enabled providers offer the model's ID. */
  provider?: string;
  prompt: string;
  requestId: string;
  /** Session that launched this run; it is notified when the run reaches a terminal status. */
  parentSessionId?: string;
  /** Saves the prompt as the new conversation's draft instead of sending it: nothing runs until the conversation's owner
   * sends it from the chat. The receipt names the draft (`draft`). */
  draft?: boolean;
};

/** A model one of the account's enabled providers offers, by its ID, with the efforts it accepts and what else it offers. */
export type R5dctlModel = {
  model: string;
  /** The provider's (connection's) name, with its kind when another provider has the same name. */
  provider: string;
  providerType: "anthropic_api_key" | "openai_api_key" | "bedrock" | "openai_compatible";
  connectionId: string;
  displayName?: string;
  /** What the model is for, written for agents. */
  description?: string;
  efforts: ModelEffort[];
  defaultEffort?: ModelEffort;
  /** The speeds it runs at beside Standard; absent: none. */
  speeds?: ModelSpeed[];
  /** OpenAI's Daybreak: `choice`, a session turns it on or off; `always`, OpenAI keeps it on; absent: not offered. */
  daybreak?: "choice" | "always";
  contextWindow: number;
  /** The default model of the project and branch asked about (or the account's): what a session there runs on without a model. */
  default: boolean;
  /** Offered by that scope's default provider. */
  defaultProvider: boolean;
};
export type R5dctlModelList = { default: { provider: string; model: string; effort?: ModelEffort } | null; models: R5dctlModel[] };

/** A skill a conversation can use: its scope, name and description from its front matter, and its SKILL.md path under `$OTTI_ROOT/`. A skill with invalid front matter says why (`error`). */
export type R5dctlSkill = { scope: "account" | "project"; name: string; description: string; path: string; valid: boolean; error?: string };
/** The skills of a conversation, or of a project branch, or the account's alone (`project` null); project skills first. `projectUnreadable`: the project's could not be read, so only the account's are listed. */
export type R5dctlSkillList = { project: { id: string; slug: string } | null; branch: string | null; skills: R5dctlSkill[]; projectUnreadable: boolean };

/**
 * An MCP server a conversation's MCP tools reach, as `lookup_mcp` lists it from the cached tool
 * list: its name (`slug`, the server call_mcp takes), status as last checked, the names of the tools it offers, the
 * tools the run's bound left out or whose schema is unsupported, and its own bounded instructions, which are
 * third-party text.
 */
export type R5dctlMcpServer = {
  id: string;
  name: string;
  slug: string;
  status: "ok" | "auth_required" | "error" | "unknown";
  detail: string | null;
  stale: boolean;
  tools: string[];
  omitted: string[];
  unavailable: Array<{ name: string; reason: string }>;
  instructions: string | null;
};
/** The MCP servers of a conversation, a project's conversations, or account workspace conversations (`project` null). */
export type R5dctlMcpServerList = { project: { id: string; slug: string } | null; servers: R5dctlMcpServer[] };

export type R5dctlWorkspaceSessionStartInput = {
  prompt: string;
  worker?: string;
  /** A model ID (`models.list`); omitted, the account's default model. */
  model?: string;
  /** One of the model's efforts; omitted, its default effort. */
  effort?: ModelEffort;
  /** `fast` for a model that offers it (`models.list`); omitted, Standard. */
  speed?: ModelSpeed;
  /** OpenAI's Daybreak, for a model that offers it (`models.list`); omitted, off. */
  daybreak?: boolean;
  /** The provider, needed only when two enabled providers offer the model's ID. */
  provider?: string;
  requestId?: string;
  /** Session that launched this run; it is notified when the run reaches a terminal status. */
  parentSessionId?: string;
  /** Saves the prompt as the new conversation's draft instead of sending it: nothing runs until the conversation's owner
   * sends it from the chat. The receipt names the draft (`draft`) and no input. */
  draft?: boolean;
};

export type R5dctlWorkspaceSessionStartResponse = R5dctlSessionStartResponse & {
  session: {
    id: string;
    name: string | null;
    projectId: null;
    branchName: null;
    workerLabel: string;
    createdAt: string;
    updatedAt: string;
  };
  /** The prompt's input; absent for a draft start, which sent nothing. */
  input?: {
    id: string;
    delivery: "immediate" | "queued";
    execution: "started" | "starting" | "blocked" | "queued" | "steered" | "forced" | "quiet";
  };
  url: string;
};

export type R5dctlSessionStartInput = R5dctlSessionStartBaseInput &
  (
    | {
        worktree: string;
        newWorktree?: never;
        source?: never;
        workingTree?: never;
        wait?: never;
      }
    | {
        worktree?: never;
        newWorktree: string;
        source: R5dctlWorktreeSource;
        workingTree: R5dctlWorkingTreeMode;
        /** Whether the new worktree's branch creation waits for a precondition that clears by itself. */
        wait?: R5dctlOperationWait;
      }
  );

export type DeviceAuthorizationStartResponse = {
  requestId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  intervalMs: number;
};

export type DeviceAuthorizationPollResponse =
  | {
      status: "pending";
      expiresAt: string;
      intervalMs: number;
    }
  | {
      status: "approved";
      credentialId: string;
      /** What the approved sign-in allows. */
      scopes?: CredentialScope[];
      /** A new credential's token. Absent when the sign-in was added to the
       * machine's own credential in place (`upgraded`): its token stays. */
      token?: string;
      upgraded?: true;
    }
  | {
      status: "denied" | "expired" | "consumed";
    };

/** A device sign-in or an API key as the approval page shows the one a
 * sign-in adds to in place. */
export type R5dctlCredentialSummary = {
  credentialId: string;
  type: "device" | "api_key";
  name: string;
  scopes: CredentialScope[];
  createdAt: string;
  lastUsedAt: string | null;
};

export type DeviceAuthorizationRequestDetails = {
  requestId: string;
  userCode: string;
  deviceName: string;
  expiresAt: string;
  /** The client that started the sign-in and what it asked for; null
   * from a client that predates scopes. */
  client: CredentialClient | null;
  requestedScopes: CredentialScope[] | null;
  /** The machine's credential this sign-in adds to, when it holds one of yours. */
  upgrade: R5dctlCredentialSummary | null;
};

/** A browser, worker or remote registered with a credential: what narrowing
 * or revoking it disconnects. */
export type R5dctlCredentialUse = { kind: "browser" | "worker" | "remote"; label: string; live: boolean };

export type AuthorizedDevice = {
  id: string;
  deviceName: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** An enrollment's sign-in: the one worker label it connects. */
  workerLabel: string | null;
  /** What the sign-in allows. */
  scopes: CredentialScope[];
  usedBy: R5dctlCredentialUse[];
};

/** The credential's account and what the credential may do. A device sign-in
 * and an API key are the one kind of account credential, shared by
 * r5dctl, r5d-worker and r5d-browser; its scopes are what the person
 * approving granted. */
export type R5dctlAuthStatusResponse = {
  authenticated: true;
  source: "session" | "device" | "api_key";
  credentialId: string | null;
  credentialType: "device" | "api_key" | null;
  /** A browser session has Full access. */
  scopes: CredentialScope[];
  user: {
    id: string;
    email: string;
    name: string | null;
  };
};

export type R5dctlApiKey = {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** What the key allows. */
  scopes: CredentialScope[];
  usedBy: R5dctlCredentialUse[];
};

/** `unresolved`: its worker cannot confirm what became of the
 * process (a stop that could not be confirmed, a keeper restart); its
 * `error` says why. A server that predates this status reports such a run as `starting`. */
export type R5dctlProcessRunStatus = "starting" | "running" | "unresolved" | "exited" | "cancelled" | "failed";

export type R5dctlProcessTarget =
  | { type: "project"; projectId: string; branchName: string }
  | { type: "workspace"; ownerUserId: string; rootProfile: "visible_projects" | "canonical_sync" };

export type R5dctlWorkspaceHydrationRecovery = {
  transactionId: string;
  transactionPath: string;
  mountIds: string[];
  previousHeads: Record<string, string>;
  retainedPaths?: string[];
};

export type R5dctlWorkspaceSyncResult = {
  hydrationRecovery?: R5dctlWorkspaceHydrationRecovery;
  mountSkipReasons?: Record<
    string,
    {
      reason: "hydration_merge_conflict" | "hydration_target_changed" | "stale_rewrite_detected" | "projection_conflict_deferred";
      paths: string[];
      retainedPaths?: string[];
    }
  >;
  failureReason?: "unsafe_hydration" | "hydration_recovery_required";
  type: "workspace_sync";
  attemptId: string;
  workerLabel: string;
  trigger: {
    type: string;
    sessionId?: string;
    processRunId?: string;
    toolCallId?: string;
    projectId?: string;
    branchName?: string;
    detail?: string;
  };
  outcome: "no_change" | "published" | "updated" | "conflict_reset" | "large_diff_blocked" | "conflict_blocked" | "reset" | "failed";
  startingHead: string | null;
  localHead?: string;
  publishedHead?: string;
  rebaseCount: number;
  diffSizeBytes: number;
  gitStatus: string;
  affectedProjects: string[];
  affectedSessionIds?: string[];
  affectedPaths: string[];
  conflictKind?: "integration_rebase" | "projection_merge";
  conflictPaths?: string[];
  conflictSnapshotRefs?: { local: string; remote: string };
  verifiedAncestorHeads?: string[];
  /** A reset: the paths it is known to have deleted on the worker (what
   * `resetLosses` lists); what the server had came back as it was. */
  discardedPaths: string[];
  /** A reset deleted something local, or, on a worker that did not say what
   * it deleted (`resetLosses.unreported`), may have. */
  localChangesDiscarded: boolean;
  /** A user's reset: what it deleted on the worker (earlier servers don't
   * say), each path `<project>/<branch>/<path>` (a directory ends in `/`).
   * `unpublished`: changes no cycle had published yet (`added`: deleted for
   * good; `modified`, `deleted`: the server's version is back);
   * `unsynchronized`: what the worker never synchronizes (what the
   * project's ignore rules exclude, submodules), deleted for good;
   * `unreported`: worktrees whose worker did not say (one before this
   * report, or a reset that stopped part way and was finished later), with
   * what their checkout had changed or untracked before it. */
  resetLosses?: {
    unpublished: Array<{ path: string; change: "added" | "modified" | "deleted"; bytes?: number }>;
    unsynchronized: Array<{ path: string; directory: boolean; files: number; bytes: number; reason: "ignored" | "submodule" | "gitfile" | "other" }>;
    omitted?: number;
    unreported: Array<{ worktree: string; changedPaths: string[] }>;
  };
  dirtyGeneration?: number;
  telemetry?: {
    totalMs: number;
    queueMs: number;
    prepareMs: number;
    synchronizeMs: number;
  };
  error?: string;
};

/** What a personal worker or browser runs: its own typed identity
 * (`reported`), or what an older client's metadata shows (`legacy`). */
export type R5dctlClientIdentity = {
  source: "reported" | "legacy";
  packageName: string | null;
  packageVersion: string | null;
  baseVersion: string | null;
  sourceRevision: string | null;
  keeper: {
    version: string;
    protocol: { min: number; max: number };
    storeFormat: number | null;
    adopted: boolean;
    startedAt: string;
    matchesWorker: boolean;
    /** Earlier keepers beside it, newest first: each keeps the processes it runs until they end, while this one runs
     * every new command. `liveRuns` is null when unknown; `renewing` is false for one that doesn't answer the worker. */
    predecessors?: Array<{ version: string; startedAt: string; liveRuns: number | null; renewing: boolean }>;
  } | null;
  chromiumVersion: string | null;
  updatePolicy: {
    enabled: boolean;
    state: "disabled" | "current" | "downloading" | "waiting" | "failed";
    selectedVersion: string | null;
    source: "explicit" | "saved" | "default" | null;
  } | null;
  platform: string | null;
  arch: string | null;
  hostname: string | null;
  capabilities: string[];
};

export type R5dctlBrowserSummary = {
  id: string;
  label: string;
  /** The account's default browser: chats that have
   * not chosen one use it. */
  default: boolean;
  /** For an agent's credential: whether its conversation uses this browser. */
  current?: boolean;
  instanceId: string;
  live: boolean;
  liveness: "connected" | "stale" | "disconnected";
  heartbeatAt: string;
  expiresAt: string;
  hostInfo: Record<string, unknown> | null;
  /** Absent from servers that predate it. */
  identity?: R5dctlClientIdentity;
  /** Whether its release stops when it is asked to shut down (`account.browsers.shutdown`); absent from servers that
   * predate shutdowns. */
  shutdownSupported?: boolean;
  /** The shutdown asked of the connected browser while it is under way: null once that process reported its stop or
   * another one registered, and absent from servers that predate shutdowns. */
  shutdown?: { id: string; requestedAt: string } | null;
  /** Whether its computer is kept awake while agents work there; null and absent as for a worker. */
  keepAwake?: KeepAwakeState | null;
};

export type R5dctlWorkerSummary = {
  id: string;
  label: string;
  /** The owner's one-line description of what the machine is for;
   * null when none, absent from servers that predate it. */
  description?: string | null;
  /** A remote: runs commands and file tools, holds no workspace; null
   * for a worker with one, absent from servers that predate it. `access`,
   * by the sign-in it registered with: `full` when its commands get
   * the conversation's credentials as on a worker, `secrets` when they get
   * them without the agent credential (`OTTI_TOKEN`), `restricted` when they
   * get none. */
  remote?: { cwd: string | null; access?: RemoteAccess } | null;
  status: "connected" | "disconnected";
  live: boolean;
  liveness?: "connected" | "stale" | "disconnected";
  /** Connected but taking no work: its keeper (the process that runs its commands) has not renewed the worker's
   * authority since `since` (ISO time, the worker's clock), so its requests are refused and the conversations on it
   * wait until it takes work again. `reason` is the worker's short code (`transport_outcome_unknown`: the keeper did
   * not answer in time), `attempts` the renewals that failed, `keeperPid` the keeper's process when known,
   * `reasonText` the reason in words and `message` the state in words. Null while it takes work and for a worker
   * that doesn't report it; absent from servers that predate it. */
  notTakingWork?: WorkerNotTakingWorkStatus | null;
  /** Connected, and not synchronizing everything yet after its start; null once it does, and for a remote; absent from
   * servers that predate it. */
  notSyncingYet?: WorkerNotSyncingYet | null;
  lastSeenAt: string | null;
  runningWorkerVersion: string | null;
  targetWorkerVersion: string;
  /** Absent from servers that predate it; `shell` and `tools` from those
   * that predate each of them, and null for a worker that doesn't report them
   * (unknown, not missing). */
  identity?: R5dctlClientIdentity & { shell?: { name: "bash" | "zsh" | "sh"; path: string } | null; tools?: WorkerTools | null };
  /** What it runs at once: agent command and terminal slots in use as
   * it last reported them (null without a report), and its owner's choice of
   * command slots (null: the default). Absent from servers that predate it. */
  capacity?: {
    commands: { used: number; total: number } | null;
    terminals: { used: number; total: number } | null;
    configuredCommandSlots: number | null;
    defaultCommandSlots: number;
    configurable: boolean;
    pendingCommandSlots: number | null;
    reportedAt: string | null;
  };
  /** The load of its host as it last reported it; null without a report. */
  load?: {
    sampledAt: string;
    cpu: { cores: number; load1: number; load5: number; load15: number } | null;
    memory: { totalBytes: number; availableBytes: number } | null;
    disk: { totalBytes: number; availableBytes: number } | null;
  } | null;
  /** Where it keeps its data, as it last reported it: what its removal deletes; null for a
   * release that doesn't report it, absent from servers that predate it. */
  dataDirectory?: string | null;
  /** Whether its release takes the removal while connected: it stops when asked (so it can be shut down, or removed
   * keeping its sign-in) and deletes its files when asked. */
  filesDeletable?: boolean;
  /** Its removal or shutdown in progress, or one that ended without doing it in the last 10 minutes. */
  removal?: R5dctlWorkerRemoval | null;
  /** The screens it reaches now, which agents see and use with their `computer` tool: that of the macOS VM it runs in.
   * `name` is what the tool calls it. Absent from servers that predate it. */
  computers?: Array<{ name: string; kind: string; screen: { width: number; height: number } }>;
  /** Whether its computer is kept awake while agents work there: the computer's own setting, which all its programs
   * follow, and since when it is kept awake now. Null for a computer that doesn't go to sleep by itself, a worker that
   * isn't connected and a release that predates it; absent from servers that predate it. */
  keepAwake?: KeepAwakeState | null;
};

/** A worker that is connected but takes no work, as `account workers list` and `workspace status` report it. */
export type WorkerNotTakingWorkStatus = {
  /** Since when (ISO, the worker's clock). */
  since: string;
  /** The worker's short reason, such as `transport_outcome_unknown`. */
  reason: string;
  attempts: number;
  keeperPid: number | null;
  /** The reason in words, such as "its keeper doesn't answer". */
  reasonText: string;
  /** The state in one sentence, with the time in UTC. */
  message: string;
};

/** A connected worker that doesn't synchronize everything yet after its start, as `account workers list` and `workspace
 * status` report it: it compares all its files with what it knew before, and a branch it isn't through with neither
 * sends nor takes in changes. */
export type WorkerNotSyncingYet = {
  /** When its process started; null when unknown. */
  since: string | null;
  /** It makes its first copy of the workspace instead: commands on it wait for that. */
  firstCopy: boolean;
  /** How far it is; null for a worker that doesn't say: then no branch synchronizes yet. */
  branches: { checked: number; total: number } | null;
};

/** A client of a sign-in, by kind and label. */
export type R5dctlSignInClient = { kind: string; label: string };

/**
 * A worker's or remote's removal or shutdown (`action`), as
 * `account.workers.remove` and `account.workers.shutdown` start it and
 * `account.workers.removal` reads it: pending or running while it goes on,
 * succeeded once it is removed (`phase` `removed`) or shut down (`shut-down`,
 * still listed), failed when it ended without that (`phase` `paused`: it
 * couldn't publish everything, `unpublished` says what, and nothing changed).
 * `files`: what became of its data directory. `signInChange`: what its sign-in
 * lost and who else it signed out.
 */
export type R5dctlWorkerRemoval = {
  id: string;
  workerLabel: string;
  kind: "worker" | "remote";
  /** Absent from servers that predate shutdowns: a removal. */
  action?: "remove" | "shutdown";
  status: "pending" | "running" | "succeeded" | "failed";
  phase: "queued" | "publishing" | "stopping" | "deleting" | "signing-out" | "removed" | "shut-down" | "paused" | "failed";
  message: string;
  connected: boolean;
  /** How it is removed: by the worker itself, by its sign-in (a connected one whose release doesn't take it), or
   * forgotten offline. Absent from servers that predate it. */
  path?: "worker" | "sign-in" | "offline";
  /** It went offline before it answered, and the removal went on without it: its files stay on it. Absent from
   * servers that predate it. */
  wentOffline?: boolean;
  deleteFiles: boolean;
  force: boolean;
  signIn: "only" | "whole" | "keep";
  unpublished: Array<{ directory: string | null; code: string; message: string }>;
  unpublishedMore: number;
  files: { state: "deleted" | "partial" | "kept" | "unknown"; directory: string | null; leftover: string | null } | null;
  signInChange: {
    change: "narrowed" | "revoked" | "kept" | "not_found";
    name: string | null;
    lost: string[];
    signedOut: R5dctlSignInClient[];
    id?: string | null;
    keeps?: string[];
    staySignedIn?: R5dctlSignInClient[];
    restricted?: R5dctlSignInClient[];
    keepSecrets?: R5dctlSignInClient[];
    otti?: "stays" | "signed_out" | null;
  } | null;
  error: { code: string; message: string } | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

/** A finished workspace sync: when it ran, how its worktrees ended,
 * and each one it could not publish with the reason. */
export type R5dctlWorkspaceSyncSummary = {
  operationId: string;
  /** Who asked for it (describeRequester); null when the sync recorded none. Older servers omit it. */
  requester?: string | null;
  status: "succeeded" | "failed";
  startedAt: string | null;
  completedAt: string | null;
  worktrees: { total: number; succeeded: number; failed: number; unknown: number; skipped: number };
  /** The snapshot it reached; null where it reached none. Older servers omit it. */
  snapshot?: number | null;
  failures: Array<{ projectId: string; projectPath: string; branchName: string; status: "failed" | "unknown"; code: string; message: string }>;
  /** Why the sync failed before or beside any worktree, such as a removed worker. */
  error: { code: string; message: string } | null;
};

/** A refusal a worker's workspace cycles keep meeting, since when.
 * `actionNeeded` is false for one that is expected to end by itself or to stay
 * harmlessly, such as a copy left behind by conversations that moved away.
 * `commands` names what settles it, when a command does. */
export type R5dctlPublicationProblem = { code: string; message: string; since: string; actionNeeded: boolean; commands?: string[] };

export type R5dctlWorkerPublication = {
  /** `reported`: the worker's latest completed cycle; `awaiting`: no cycle of
   * its current process completed yet; `unsupported`: an older worker release. */
  state: "reported" | "awaiting" | "unsupported";
  checkedAt: string | null;
  /** The account workspace, which carries every checkout's files. */
  workspace: R5dctlPublicationProblem | null;
  /** Checkouts whose own history the cycle could not publish. */
  checkouts: Array<R5dctlPublicationProblem & { workbenchId: string; projectId: string | null; projectPath: string | null; branchName: string | null; path: string | null }>;
  /** Further refused checkouts the worker did not name. */
  omitted: number;
};

export type R5dctlWorkspaceWorkerStatus = {
  workerLabel: string;
  connection: "connected" | "stale" | "disconnected";
  /** Connected but taking no work: since when and why, as the workers list reports it; null while it takes work,
   * absent from servers that predate it. */
  notTakingWork?: WorkerNotTakingWorkStatus | null;
  /** Connected, and not synchronizing everything yet after its start, as the workers list reports it; null once it does,
   * absent from servers that predate it. */
  notSyncingYet?: WorkerNotSyncingYet | null;
  /** A remote holds no workspace. */
  remote: boolean;
  observedAt: string | null;
  /** The checkout inventory is not current (the worker has not reported it recently). */
  stale: boolean;
  /** Null when it cannot be known: the worker is disconnected or reported no inventory. */
  needsAction: boolean | null;
  /** Checkout records by what they need; `retired` belong to deleted branches,
   * `unused` are placeholders that were never set up. */
  checkouts: { ready: number; pending: number; blocked: number; retired: number; unused: number };
  /** Branches with a conversation on this worker and no checkout set up there
   * yet: the worker sets one up on first use. `sessionId` is the branch's
   * latest conversation on this worker. */
  /** Checkouts the worker sets up without being asked: in the background on a
   * worker that keeps every checkout (`sessionId` null when no
   * conversation of the branch runs there), else on first use. */
  pendingCheckouts: Array<{ projectId: string; projectPath: string; branchName: string; sessionId: string | null }>;
  /** Every blocked checkout of a current branch with its actual block;
   * `transactionId` is present only for an interrupted hydration. */
  blockedWorkbenches: Array<{
    projectId: string;
    projectPath: string;
    branchName: string;
    path: string;
    code: string;
    message: string;
    operationId?: string;
    hydrationRecovery: boolean;
    transactionId?: string;
  }>;
  /** Null for a remote. */
  publication: R5dctlWorkerPublication | null;
  /** The worker's most recent finished workspace sync. */
  latestSync: R5dctlWorkspaceSyncSummary | null;
  /** What the worker reports of its copy of the workspace (the workspace
   * sync engine); null before it reported one. */
  workspaceSync: R5dctlWorkerWorkspaceSync | null;
  /** This worker's release cannot take part in the workspace sync engine:
   * it takes no new work until it updates. */
  workspaceUpdateRequired: boolean;
};

/** A worker's copy of the account workspace. */
export type R5dctlWorkerWorkspaceSync = {
  baseSequence: number;
  hydrated: boolean;
  stopped: "sync_conflict" | "large_diff" | "unsafe_content" | null;
  /** What stopped it: the refusal's code and message, and its incident. */
  stop?: { code: string; message: string; since: string; incidentId: string | null } | null;
  currentSequence?: number;
  dirty?: { paths: number; scans: number };
  lastPublish?: { sequence: number; at: string } | null;
  watcher?: {
    mode: "directories" | "recursive" | "none";
    directories: number;
    error: string | null;
    /** A Linux watcher past its limit: the subtrees of synchronized directories
     * it leaves unwatched (they are scanned instead), and the most directories
     * it watches: half of the machine's `fs.inotify.max_user_watches`
     * (`half`), `OTTI_WORKSPACE_WATCH_LIMIT` (`setting`), 4,096 where that
     * cannot be read (`unknown`), or as many as inotify allowed (`exhausted`,
     * with its refusal's `code`). */
    unwatched?: { subtrees: number; limit: number; source: "half" | "setting" | "unknown" | "exhausted"; maxUserWatches: number | null; code?: string };
    /** The stat scans that stand in for watching (of what it leaves unwatched,
     * or of the whole workspace without a watcher): the next one's time and
     * the last one, with the directories and files beneath what it scanned. */
    scans?: { next: string | null; last: { at: string; seconds: number; directories: number | null; files: number | null } | null };
  };
  lastError?: { code: string; message: string; at: string } | null;
  /** Tracked files over the file limit, per checkout: never synchronized;
   * each worker has them from its own Git checkout. */
  oversized?: Array<{ checkout: string; files: number; paths: string[]; missing: number }>;
  /** Git LFS pointers this worker holds in tracked files' places, per
   * checkout: neither published from it nor written over. `gitLfs`: whether
   * its Git runs Git LFS (then Git LFS did not download them). */
  lfsPointers?: Array<{ checkout: string; files: number; paths: string[]; gitLfs: boolean }>;
  /** Checkouts whose `git check-attr` fails: the files that may be Git LFS
   * files (all of them: `allFiles`) are held back until it works again. */
  lfsAttributesUnknown?: Array<{ checkout: string; since: string; error: string; allFiles: boolean; files: number; paths: string[] }>;
  /** Files a history step stopped tracking that this worker changed, over
   * the file limit, per checkout: kept as local files, never synchronized. */
  localFiles?: Array<{ checkout: string; files: number; paths: string[] }>;
  /** On a case-insensitive file system: names of one directory that differ
   * only in case, the one this worker holds, the others left to the others. */
  caseCollisions?: Array<{ directory: string; names: string[]; held: string | null }>;
  /** Windows: paths whose name Windows can't hold (`a:b`, `nul`), left to the
   * other workers with everything beneath them: how many, and the first. */
  unheldNames?: { count: number; paths: string[] };
  /** Windows: files other programs have open, or a virus scanner blocks, that
   * this worker could not read, replace or delete yet, and tries again: how
   * many, and the first. */
  heldFiles?: { count: number; paths: string[] };
  /** Checkouts whose directory this worker can't move (`to`: where to) or
   * delete (null) yet, since a command or another program uses it, or for
   * another reason (`message`, the log's words), or can't move at all, since
   * Windows can't hold the new name (`unheld`), or whose folder somebody moves
   * or deletes there (`leaving`); not synchronized meanwhile. */
  waitingCheckouts?: Array<{ directory: string; to: string | null; unheld?: true; leaving?: true; message?: string }>;
  /** Checkouts of branches a restore of the server's database lost that the
   * worker moved aside when their branch was created again under the same
   * name: where each is, the branch's directory it came from, the commit its
   * commits end at (null: none), since when, `otherProject` when the branch
   * was made again in another project (under the same slug), and what to do.
   * Never synchronized. */
  keptAside?: Array<{ directory: string; checkout: string; commit: string | null; since: string; otherProject?: true; message: string }>;
  /** This worker's Git is older than the worker supports: it does not handle
   * tracked files over the file limit or Git LFS pointers. */
  gitTooOld?: { version: string; minimum: string };
};

export type R5dctlWorkspaceStatus = {
  /** The account workspace's current snapshot (0 before its first write)
   * and when it was made. `checkoutProblems` (absent from an older server):
   * live branches the server could not give their checkout in it (an
   * account whose branches existed before its checkouts, such as a seeded
   * one), each with the reason as the server logs it, what it needs
   * (`message`) and since when. `files` and `bytes` (absent from an older
   * server): what the account's workspace limits count of the snapshot,
   * against `limits`, the account's workspace limits as storage applies them,
   * each from its plan, an administrator or the installation's default. Once
   * storage has measured the account (`measured`), each file counts once,
   * however many branches' checkouts hold it; before that, and from an older
   * server, every path. `byPath` (absent from an older server): the
   * snapshot's files and bytes by path, every branch's copy counted. */
  accountWorkspace: {
    sequence: number;
    publishedAt: string | null;
    checkoutProblems?: Array<{ directory: string; reason: string; message: string; since: string }>;
    files?: number;
    bytes?: number;
    measured?: boolean;
    byPath?: { files: number; bytes: number };
    limits?: { files: number; bytes: number; source: { files: "plan" | "admin" | "default"; bytes: "plan" | "admin" | "default" } };
  };
  /** The account's archived branches: what counts toward the archive quota
   * (`quotaBytes`) and toward no workspace limit. Once storage has measured
   * the account, the files only they keep, each once (a file a live branch
   * also holds counts toward the workspace); before that, and from an older
   * server, their files by path. `byPath` (absent from an older server):
   * their files and bytes by path. */
  archive?: { branches: number; files: number; bytes: number; quotaBytes: number; byPath?: { files: number; bytes: number } };
  /** What the account's live conversations hold (absent from an older
   * server): their transcripts and the images and files stored for their
   * models, uncompressed, wherever their history is; `pending` conversations
   * are not measured yet. */
  conversations?: { conversations: number; bytes: number; pending: number };
  /** What counts toward the account's storage (absent from an older server):
   * the workspace and, where they share its bytes limit (`shared`: a limit its
   * plan or an administrator sets), the conversations. Once they hold it,
   * agents take no new work and the workspace can't grow. */
  storage?: { shared: boolean; limitBytes: number; source: "plan" | "admin" | "default"; workspaceBytes: number; conversationBytes: number; usedBytes: number };
  workers: R5dctlWorkspaceWorkerStatus[];
  /** The newest active workspace remediation, or null: the first of
   * `incidents`. */
  incident: R5dctlWorkspaceIncident | null;
  /** Every active workspace remediation, newest first: at most one per
   * worker, and each holds that worker alone. Absent from an older server. */
  incidents?: R5dctlWorkspaceIncident[];
  /** Active worker operations. */
  operations: R5dctlWorkerOperation[];
};

/** An active workspace remediation: the worker it repairs and its chat. */
export type R5dctlWorkspaceIncident = {
  id: string;
  kind: "large_diff" | "unsafe_content" | "sync_conflict";
  originWorkerLabel: string;
  remediationSessionId: string;
  status: "remediating" | "waiting_for_worker";
  /** Whether that worker is connected. While it is away its remediation waits
   * for it: it goes on once the worker is back, and ends once it is removed.
   * Absent from an older server. */
  workerConnected?: boolean;
  /** What it needs the user for while no agent works on it: its agent asks
   * something (`question`), it still waits for the answer to a question that
   * was dismissed without telling it (`unanswered`), it stopped (`stopped`), or
   * it ended its turn and left the remediation open (`ended`). The other
   * sessions on its worker wait until the user goes on with it in its session.
   * Null while an agent works on it or it goes on by itself, and while its
   * worker is away. Absent from an older server. */
  needsUser?: "question" | "unanswered" | "stopped" | "ended" | null;
  /** What the publisher refused: its code, and a line naming the paths and
   * rules. Absent from older servers. */
  error?: string | null;
  summary?: string | null;
};

export type R5dctlWorkerOperationKind = "workspace-sync" | "workspace-reset" | "workspace-recover-hydration" | "cli-update";

/** pending, running and unknown are still active; succeeded and failed are terminal. */
export type R5dctlWorkerOperationStatus = "pending" | "running" | "succeeded" | "failed" | "unknown";

export type R5dctlWorkerOperationPhase =
  | "queued"
  | "inspecting"
  | "publishing"
  | "resetting"
  | "waiting-for-worker"
  | "completed"
  | "failed"
  | "installing"
  | "reconnecting"
  | "restart-required"
  | "active";

export type R5dctlWorkerOperationWorktree = {
  key: string;
  projectId: string;
  projectPath: string;
  branchName: string;
  status: "pending" | "running" | "succeeded" | "failed" | "unknown" | "skipped";
  receiptId: string | null;
  head: string | null;
  changedPaths: number | null;
  /** Why the worktree failed, or a note on one that succeeded, such as a
   * reset that went ahead without listing the changes it deleted. */
  message: string | null;
};

/** A durable per-worker operation: a workspace sync, reset or hydration recovery, or a CLI update. */
export type R5dctlWorkerOperation = {
  id: string;
  kind: R5dctlWorkerOperationKind;
  workerLabel: string;
  requestId: string;
  /** Who asked for it (describeRequester); null when the operation recorded none (older servers omit it). */
  requester?: string | null;
  status: R5dctlWorkerOperationStatus;
  phase: R5dctlWorkerOperationPhase;
  /** Safe human progress text, such as "Publishing 3/7: alice/app main". */
  message: string;
  /** Orders snapshots of one operation. */
  revision: number;
  progress: { total: number; completed: number; failed: number } | null;
  worktrees: R5dctlWorkerOperationWorktree[];
  cliUpdate: {
    targetVersion: string;
    personalActionId: string;
    actionState: "pending" | "completed" | "unknown" | "rejected" | null;
    installedWorkerVersion: string | null;
    installedR5dctlVersion: string | null;
    runningWorkerVersion: string | null;
    runningR5dctlVersion: string | null;
    activation: "installing" | "reconnecting" | "restart-required" | "active";
  } | null;
  /** The terminal workspace summary, in the shape the synchronous workspace routes return. */
  result: R5dctlWorkspaceSyncResult | null;
  error: { code: string; message: string } | null;
  /** Why active work is not progressing, explained at read time. */
  stalled: {
    reason: "worker_disconnected" | "not_started" | "no_progress" | "install_slow";
    message: string;
    since: string;
  } | null;
  workerLive: boolean;
  createdAt: string;
  updatedAt: string;
  heartbeatAt: string | null;
  completedAt: string | null;
};

/** Starts a durable workspace operation; `requestId` makes a retried start idempotent. */
export type R5dctlWorkspaceOperationStartInput =
  | { action: "sync"; requestId: string; worker?: string }
  | { action: "reset"; requestId: string; worker?: string; confirmed: true }
  | { action: "recover-hydration"; requestId: string; worker: string; transactionId: string; confirmed: true };

/** `deduplicated` is true when the start joined an identical operation already active on that worker. */
export type R5dctlWorkspaceOperationStartResponse = { operation: R5dctlWorkerOperation; deduplicated: boolean };

export type R5dctlWorkspaceOperationResponse = { operation: R5dctlWorkerOperation };

export type R5dctlProcessRun = {
  /** When its worker last reported it. */
  observedAt?: string | null;
  /** Its worker isn't reporting now (disconnected, restarting, not responding): the run is as it was at `observedAt`,
   * so one that ran then may have ended since. How an ended run ended stays true. */
  stale?: boolean;
  revision?: number;
  commandTruncated?: boolean;
  runId: string;
  target: R5dctlProcessTarget;
  projectPath: string;
  sessionId: string;
  /** The conversation that started it. */
  sessionName?: string;
  workerLabel: string;
  /** The platform of the worker that reports the process, such as `linux`
   * and `x64`; absent when the worker reports none. */
  platform?: string;
  arch?: string;
  mode: "foreground" | "detached";
  pid?: number;
  argv: string[];
  command: string;
  /** An agent shell command's short description; terminals have none. */
  description?: string;
  cwd?: string;
  status: R5dctlProcessRunStatus;
  startedAt: string;
  /** When its worker recorded its latest state: for a run that ended, its end, which it may have learned of later. */
  updatedAt: string;
  /** When it ended, also while its worker was away. */
  completedAt?: string;
  /** 128 + the signal for a run a signal ended; never 0 for a run its worker ended. */
  exitCode?: number;
  /** The signal that ended the run, such as SIGHUP. */
  signal?: string;
  /** Its worker ended it because its machine's memory was running out: its output ends with how much was left. */
  outOfMemory?: true;
  logPath: string;
  stdoutBytes: number;
  stderrBytes: number;
  cancelRequested: boolean;
  error?: string;
};
/** A `ps release`: the process afterwards, and whether this request
 * released it (false: it had ended already, by itself or by an earlier
 * release). */
export type R5dctlProcessRelease = R5dctlProcessRun & { released: boolean };

export type R5dctlTransferProgress = {
  operationId: string; sessionId?: string; toolCallId?: string; transferId?: string; filename: string;
  acknowledged: number; total: number | null; state: "running" | "completed" | "failed" | "cancelled";
  direction: string; source: string; destination: string; bytesPerSecond: number | null; etaSeconds: number | null;
  updatedAt: string; cancelRequested?: boolean; result?: unknown; error?: string; resumeOperationId?: string;
};
export type R5dctlProcessInventory = {
  transfers?: R5dctlTransferProgress[];
  processes: R5dctlProcessRun[];
  /** False while a worker isn't reporting (`unavailableWorkers`): its processes are `stale`. */
  complete: boolean;
  /** The workers that aren't reporting their processes now: disconnected, connected again without a report since
   * (`inspection_pending`), or connected but not heard from (`service_unavailable`). `observedAt`: when it last
   * reported; null if it never did, absent from a server that predates it. */
  unavailableWorkers: Array<{ workerLabel: string | null; sessionIds: string[]; reason: "disconnected" | "inspection_pending" | "service_unavailable"; observedAt?: string | null }>;
};

export type R5dctlProcessListInput = {
  project?: string;
  branch?: string;
  session?: string;
  /** With `session`: its subagents' processes too. */
  subagents?: boolean;
  worker?: string;
  limit?: number;
};

/** What a stop of a conversation's processes did: the processes that
 * got their stop signal (still within their shutdown grace period), those
 * whose stop failed, and those on a worker that is not connected. */
export type R5dctlSessionProcessesStop = {
  stopped: R5dctlProcessRun[];
  failed: Array<{ runId: string; error: string }>;
  unreachable: Array<{ runId: string; workerLabel: string }>;
  unavailableWorkers: R5dctlProcessInventory["unavailableWorkers"];
};

export type R5dctlProcessInspection = R5dctlProcessRun & {
  stdoutTail: string;
  stderrTail: string;
  outputTailMaxBytes: number;
  stdoutTailTruncated: boolean;
  stderrTailTruncated: boolean;
  /** Why its worker could not be asked about it (only with `includeUnavailable`): the run is as the worker last
   * reported it, and the tails are empty. */
  outputError?: string;
};

export type R5dctlProcessLogStream = {
  text: string;
  totalBytes: number;
  returnedBytes: number;
  /** Lines that were asked for may be missing: the stream is longer than the last `maxBytesPerStream` bytes of it that
   * were read. False for `tail` lines that are all there. */
  truncated: boolean;
};

export type R5dctlProcessLogInput = {
  /** Keep only the last n lines (of the matches, when combined with grep). */
  tail?: number;
  /** JavaScript regular expression; only matching lines are returned. */
  grep?: string;
};

export type R5dctlProcessLog = {
  runId: string;
  target: R5dctlProcessTarget;
  sessionId: string;
  workerLabel: string;
  command: string;
  status: R5dctlProcessRunStatus;
  exitCode?: number;
  tailLines?: number;
  grep?: string;
  maxBytesPerStream: number;
  stdout: R5dctlProcessLogStream;
  stderr: R5dctlProcessLogStream;
};

export type R5dctlProjectUpdateInput = {
  /** The project's own Git identity; null goes back to the account's. */
  gitIdentity?: R5dctlGitIdentity | null;
  /** The project's co-author credit; null goes back to the account's choice. */
  gitCoAuthorEnabled?: boolean | null;
  /** Its icon, all of it: what is left out is automatic, and null makes all of it so. */
  icon?: R5dctlProjectIcon | null;
};

export type { EnvLifetimeFields, EnvLifetimeState } from "./env-lifetime";
export type { KeepAwakeState } from "./keep-awake";

/**
 * A project environment variable's value and lifetime (`./env-lifetime`):
 * the three lifetime keys are null when unset and missing from a server that
 * predates lifetimes.
 */
export type R5dctlEnvValue = {
  description: string;
  /** True for secrets (masked in Settings, otti, shell output and search); false for plain environment variables. Older servers omit it (read as true). */
  secret?: boolean;
  value: string | null;
} & Partial<EnvLifetimeState>;

export type R5dctlEnvData = Record<string, R5dctlEnvValue>;
/** Naming none of expiresAt, deleteAfter and ttl keeps a variable's lifetime; naming any sets it, null for all three removes it. */
export type R5dctlEnvUpdate = Record<string, { description: string; secret?: boolean; value?: string | null } & EnvLifetimeFields>;

export type R5dctlSessionCreateInput = {
  name?: string;
  branchName: string;
};

export type R5dctlSessionUpdateInput = {
  name: string | null;
};

/** Reusable account instructions: the account AGENTS.md. Environment values and secret-file contents are never returned here. */
export type R5dctlAccountInstructions = {
  /** The file's content; empty when there is no file. */
  content: string;
  updatedAt: string | null;
  /** Whether the account has an AGENTS.md: false before one is saved and once it is deleted. */
  exists: boolean;
};

/** A project's private AGENTS.md: the user's instructions for the project that its repository must not hold,
 * outside every checkout (`$OTTI_ROOT/project-instructions/<project ID>/AGENTS.md`). Every conversation in the project
 * receives it; it is private from the repository, not secret. */
export type R5dctlProjectInstructions = {
  /** The file's content; empty when there is no file. */
  content: string;
  updatedAt: string | null;
  /** Whether the project has a private AGENTS.md: false before one is saved and once it is deleted. */
  exists: boolean;
};

/** A save of agent files (`POST /api/agent-files`): it runs in the request and answers the saved state. */
export type R5dctlAgentFileOperation = { id: string; status: "completed"; head: string | null };

/** Safe to display: contains only a locally generated UUID, never response bodies/content. */
export class R5dctlAccountInstructionsError extends Error {
  constructor(readonly requestId: string, detail: string) {
    super(`Account instructions ${detail}. Read them again (account.instructions.get) before changing them again; request ID ${requestId}`);
    this.name = "R5dctlAccountInstructionsError";
  }
}

/** As `R5dctlAccountInstructionsError`, for a project's private AGENTS.md: safe to display. */
export class R5dctlProjectInstructionsError extends Error {
  constructor(readonly requestId: string, detail: string) {
    super(`The project's private AGENTS.md ${detail}. Read it again (projects.instructions.get) before changing it again; request ID ${requestId}`);
    this.name = "R5dctlProjectInstructionsError";
  }
}

/** Where `POST /api/agent-files` saves an AGENTS.md that is managed as one file: the account's, or a project's private one. */
type InstructionsScope = { type: "account" } | { type: "project-private"; projectId: string };

/** Account environment entry metadata; plain (`secret: false`) non-admin entries may also include their value. Secrets never include a value. */
export type R5dctlAccountEnvironmentEntry = {
  id: string;
  name: string;
  description: string;
  kind: "env" | "file";
  /** True for secrets (hidden & masked); false for plain environment variables (visible). Older servers omit it (read as true). */
  secret?: boolean;
  configured: boolean;
  /** Present only for plain (`secret: false`), non-administrator entries. Never returned for secrets. */
  value?: string | null;
  updatedAt: string;
  /**
   * An administrator set it through the admin API: Settings → Secrets shows it
   * read-only, and saving, revoking or deleting it is refused (409
   * `admin_managed_entry`). A server that predates it answers none.
   */
  setByAdministrator?: boolean;
} & Partial<EnvLifetimeState>;

export type R5dctlAccountEnvironmentUpdate = {
  id?: string;
  name: string;
  description: string;
  kind: "env" | "file";
  /** True for secrets (default on create); false for plain environment variables. Omitted preserves existing setting on update. */
  secret?: boolean;
  /** Omit to preserve an existing value; null revokes it. */
  value?: string | null;
} & EnvLifetimeFields;

export type R5dctlAccountWorkspaceSettings = {
  entries: R5dctlAccountEnvironmentEntry[];
};

export type R5dctlAccountStatus = {
  account: {
    id: string;
    handle: string;
    name: string | null;
    origin: string;
  };
  auth: {
    scopes: CredentialScope[];
    credentialType: "device" | "api_key" | "agent" | "session";
  };
  models: {
    ready: boolean;
    defaultProvider: string | null;
    defaultModelId: string | null;
    connections: Array<{
      id: string;
      name: string;
      kind: "anthropic_api_key" | "openai_api_key" | "bedrock" | "openai_compatible" | "open_llm_router" | "your_agents";
      enabled: boolean;
      isDefault: boolean;
      modelCount: number;
    }>;
    agentHosts: Array<{
      id: string;
      label: string;
      live: boolean;
      agents: Array<{
        kind: "claude-code" | "codex" | "antigravity";
        signedIn: boolean | null;
      }>;
    }>;
    routerOffered: boolean;
    connectCommand: string;
  };
  workers: {
    ready: boolean;
    defaultWorkerLabel: string | null;
    workspaceWorkers: Array<{
      label: string;
      live: boolean;
      liveness: "connected" | "stale" | "disconnected";
      /** Connected but taking no work, as the workers list says it; absent from servers that predate it. */
      notTakingWork?: WorkerNotTakingWorkStatus | null;
      platform: string | null;
      description: string | null;
    }>;
    remotes: Array<{
      label: string;
      live: boolean;
      liveness: "connected" | "stale" | "disconnected";
      notTakingWork?: WorkerNotTakingWorkStatus | null;
      access: RemoteAccess;
    }>;
  };
  browsers: {
    ready: boolean;
    count: number;
    liveCount: number;
    defaultBrowser: string | null;
  };
  plan: {
    billingOn: boolean;
    /** Always true: every account runs agents, on the Free plan without another one. */
    ready: boolean;
    /** The account's plan, such as `Free` or `Standard`; null without billing and for an administrator, and absent
     * from a server from before the Free plan. */
    name?: string | null;
    reason: string;
    status: string | null;
    trialAvailable: boolean;
  };
  access: {
    connectedGitProviders: string[];
    gitHostsCount: number;
    secretsCount: number;
    hasInstructions: boolean;
  };
  chats: {
    count: number;
    hasChat: boolean;
  };
  ready: boolean;
  urls: {
    app: string;
    models: string;
    agents: string;
    plans: string;
    git: string;
    secrets: string;
    workers: string;
    browser: string;
  };
};

/**
 * Team integrations. A team API key (`otti_team_…`, created by a team
 * admin in the team's settings) reads exactly what a member of its team
 * reads, through `client.teams.*`, and nothing else; members can use their
 * own credentials too. Every write refuses a team key with 403.
 */
export type R5dctlTeamSessionStatus = "provisioning" | "running" | "waiting_for_input" | "completed" | "failed" | "stopped" | "idle";
export type R5dctlTeamRef = { id: string; slug: string; name: string };
/** A person by their name and unique handle. */
export type R5dctlTeamPerson = { id: string; name: string; handle: string; avatarUrl: string | null };
/** A repository by its identifying remote (`github.com/acme/api`), `~owner/project` for a project without one, or
 * `~owner` for an owner's account workspace. */
export type R5dctlTeamRepository = { key: string; label: string; webUrl: string | null; remote: boolean };
/**
 * A tracker item a session works on, as r5d draws it (a badge linking the
 * item): `url` (its identity), `label` (`acme/api#42`, `acme-workspace!358`),
 * `shortLabel` for compact rows (`#42`; `label` when absent), `title`, and
 * `icon` (`issue`, `pull-request` or `link`, the default). It never says which
 * tracker it comes from.
 */
export type R5dctlWorkItemIcon = "issue" | "pull-request" | "link";
export type R5dctlWorkItem = { url: string; label: string; shortLabel?: string; title?: string; icon?: R5dctlWorkItemIcon };
/** A work item to add: without a `label`, r5d labels its URL by the account's host rules (`owner/repo#42`, a GitLab
 * merge request's `!12`), or by its host and path. */
export type R5dctlWorkItemInput = Omit<R5dctlWorkItem, "label"> & { label?: string };
/** A session's work items: `sessions.workItems.*`. */
export type R5dctlSessionWorkItems = { sessionId: string; workItems: R5dctlWorkItem[] };
/** A branch archived for the whole team: when, and who archived it (null once their account is gone). The team page and members' sidebars list it in the team archive; members' own branches and sessions stay live. */
export type R5dctlTeamBranchArchive = { archivedAt: string; archivedBy: R5dctlTeamPerson | null };
/** What the team archived of a session: its conversation (`scope: "session"`) or its branch (`scope: "branch"`), when and by whom. Its owner's own archive is no team archive. */
export type R5dctlTeamArchive = R5dctlTeamBranchArchive & { scope: "session" | "branch" };
export type R5dctlTeamSession = {
  id: string;
  name: string | null;
  status: R5dctlTeamSessionStatus;
  /** The sequence of the event that last reported the status: compare to order status events. Null until reported. */
  statusVersion: number | null;
  execution: { status: string; waitKind?: string; pauseReason?: string; busy?: boolean };
  /** Null for an account workspace conversation, which works in no project and on no branch (its `repository` is its
   * owner's workspace, `~<handle>`). */
  projectSlug: string | null;
  branchName: string | null;
  repository: R5dctlTeamRepository;
  owner: R5dctlTeamPerson;
  parentSessionId: string | null;
  workItems: R5dctlWorkItem[];
  /** `remedy`: what to do before opening the launch link again can succeed. */
  launch: { status: "queued" | "started" | "failed"; error?: string; remedy?: string; retryReason?: string } | null;
  /** Archived for the team (its conversation, or its branch); null while it isn't. */
  teamArchive: R5dctlTeamArchive | null;
  createdAt: string;
  updatedAt: string;
  /** `session`: the read-only page team members open; `branch`: the branch's permanent team page, null for an account
   * workspace conversation. */
  links: { session: string; branch: string | null };
};
/** A branch's review as integrations read it: the review record with the
 * fields integrations have read from the start. A review known only by a session's
 * link (`source: "session"`) has no `provider`, `status`, `draft` or
 * `number`. */
export type R5dctlTeamReviewRequest = R5dctlBranchReview & {
  number: string | null;
  status: "open" | "merged" | "closed" | null;
  draft: boolean | null;
  sourceBranch: string;
  targetBranch: string | null;
  headSha: string | null;
};
export type R5dctlTeamBranch = {
  repository: R5dctlTeamRepository;
  branchName: string;
  /** The most significant status of its sessions. */
  status: R5dctlTeamSessionStatus;
  lastActivityAt: string;
  sessions: R5dctlTeamSession[];
  workItems: R5dctlWorkItem[];
  reviewRequest: R5dctlTeamReviewRequest | null;
  /** Archived for the team; null while it isn't. */
  teamArchive: R5dctlTeamBranchArchive | null;
  links: { branch: string };
};
/** List filters: `remote` (a remote URL or identity), `branch`, `workItem` (a work item's URL, for example `https://github.com/acme/api/issues/42`) and `status`. */
export type R5dctlTeamListFilters = {
  remote?: string;
  branch?: string;
  workItem?: string;
  status?: R5dctlTeamSessionStatus | readonly R5dctlTeamSessionStatus[];
};
type R5dctlTeamEventOf<Type extends string, Data> = { id: string; type: Type; sequence: number; createdAt: string; team: R5dctlTeamRef; data: Data };
export type R5dctlTeamShare = { id: string; scope: "session" | "branch" | "project"; sharedBy: R5dctlTeamPerson | null; sharedAt: string; sharedSessionId: string | null };
export type R5dctlTeamRevokedShare = { id: string; scope: "session" | "branch" | "project"; owner: R5dctlTeamPerson | null; projectSlug: string | null; branchName: string | null; sessionId: string | null };
/** A session the team can now read: shared directly, on a shared branch or project, or a subagent of one. */
export type R5dctlTeamSessionSharedEvent = R5dctlTeamEventOf<"session.shared", { session: R5dctlTeamSession; share: R5dctlTeamShare | null }>;
/** Sessions the team can no longer read, and why: a revoked share, a member who left or was removed, deleted sessions, or another reason (`unavailable`). */
export type R5dctlTeamShareRevokedEvent = R5dctlTeamEventOf<"share.revoked", {
  reason: "revoked" | "member_removed" | "deleted" | "unavailable";
  shares: R5dctlTeamRevokedShare[];
  member: R5dctlTeamPerson | null;
  sessionIds: string[];
}>;
/** A shared session's status changed. `version` grows with each change: ignore a status event older than the last one applied. */
export type R5dctlTeamSessionStatusEvent = R5dctlTeamEventOf<"session.status", {
  sessionId: string;
  status: R5dctlTeamSessionStatus;
  previousStatus: R5dctlTeamSessionStatus;
  version: number;
  session: R5dctlTeamSession;
}>;
/** A shared session's work items or name changed without a new status. `session.statusVersion` is its current status version: ignore the event when a newer status version was applied. */
export type R5dctlTeamSessionUpdatedEvent = R5dctlTeamEventOf<"session.updated", { sessionId: string; session: R5dctlTeamSession }>;
/** A branch the team reads has a new review, or its review was updated (new commits, title, draft state), reopened, closed or merged. A review a session linked on a host without a provider is only `opened` and `updated`: r5d doesn't know its state. */
export type R5dctlTeamReviewRequestEvent = R5dctlTeamEventOf<"branch.review_request", {
  action: "opened" | "updated" | "reopened" | "closed" | "merged";
  repository: R5dctlTeamRepository;
  branchName: string;
  reviewRequest: R5dctlTeamReviewRequest;
  previousStatus: "open" | "merged" | "closed" | null;
  sessionIds: string[];
  links: { branch: string };
}>;
/** A team admin, or a member whose work on the branch the team reads, archived it for the team. Members' own branches and sessions stay live; `sessionIds` are the sessions on it the team reads. */
export type R5dctlTeamBranchArchivedEvent = R5dctlTeamEventOf<"branch.archived", {
  repository: R5dctlTeamRepository;
  branchName: string;
  archivedAt: string;
  archivedBy: R5dctlTeamPerson | null;
  sessionIds: string[];
  links: { branch: string };
}>;
/** The branch was unarchived for the team: it is back with the live branches. */
export type R5dctlTeamBranchUnarchivedEvent = R5dctlTeamEventOf<"branch.unarchived", {
  repository: R5dctlTeamRepository;
  branchName: string;
  unarchivedBy: R5dctlTeamPerson | null;
  sessionIds: string[];
  links: { branch: string };
}>;
/** A team admin, or the conversation's owner, archived a conversation for the team: off the team page's Active and, by default, out of members' lists; its owner's own lists and work don't change. `session` is its main session as the team reads it (null if it went meanwhile), `sessionIds` the conversation's sessions the team reads; `links.branch` is null for an account workspace conversation. */
export type R5dctlTeamSessionArchivedEvent = R5dctlTeamEventOf<"session.archived", {
  session: R5dctlTeamSession | null;
  sessionIds: string[];
  archivedAt: string;
  archivedBy: R5dctlTeamPerson | null;
  links: { session: string; branch: string | null };
}>;
/** The conversation was unarchived for the team: it is back on the team page's Active. */
export type R5dctlTeamSessionUnarchivedEvent = R5dctlTeamEventOf<"session.unarchived", {
  session: R5dctlTeamSession | null;
  sessionIds: string[];
  unarchivedBy: R5dctlTeamPerson | null;
  links: { session: string; branch: string | null };
}>;
export type R5dctlTeamEvent =
  | R5dctlTeamSessionSharedEvent
  | R5dctlTeamShareRevokedEvent
  | R5dctlTeamSessionStatusEvent
  | R5dctlTeamSessionUpdatedEvent
  | R5dctlTeamReviewRequestEvent
  | R5dctlTeamBranchArchivedEvent
  | R5dctlTeamBranchUnarchivedEvent
  | R5dctlTeamSessionArchivedEvent
  | R5dctlTeamSessionUnarchivedEvent;
/** One page of the feed. Pass `cursor` as the next `after`; with `hasMore`, ask again at once. `truncated`: events after `after` were older than the retention window and are gone. */
export type R5dctlTeamEventsPage = { events: R5dctlTeamEvent[]; cursor: string; hasMore: boolean; truncated: boolean };

/** One of your teams through which you read another member's session. `wholeTeam`: the team reads it; false: its owner
 * shares it there with you, not with the team. A server that predates such shares omits it: the team reads it. */
export type R5dctlReadingTeam = { slug: string; name: string; wholeTeam?: boolean };

/**
 * Another member's session you read through your teams, as
 * `teams.sessions.find` answers. `team` is the team of the nearest share: its
 * routes read the session (`teams.sessions.conversationOverview` and the
 * others), and `path` (`/t/<team>/s/<id>`) opens it there, as your sidebar
 * does. `teams` names every team of yours you read it through, nearest first.
 * Their account workspace chat (`workspace`) has no project or branch
 * (`projectSlug` and `branchName` null).
 */
export type R5dctlSharedSession = {
  id: string;
  name: string | null;
  projectSlug: string | null;
  branchName: string | null;
  workspace: boolean;
  /** The project's identifying remote (`github.com/acme/api`), `~owner/project` without one, or `~owner` for their workspace. */
  repositoryKey: string;
  owner: R5dctlTeamPerson;
  parentSessionId: string | null;
  status: R5dctlTeamSessionStatus;
  workItems: R5dctlWorkItem[];
  /** Its owner archived its branch. */
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  path: string;
  team: R5dctlReadingTeam;
  teams: R5dctlReadingTeam[];
};

/**
 * Read-only shares with a team: a session (with the subagents it
 * starts), every session of a branch, or every session of a project. Their
 * members read the whole transcript, including tool output. An agent's own
 * credential shares only its own session, its branch and its project, and
 * lists only their shares.
 */
export type R5dctlShareScope = "session" | "branch" | "project";
export type R5dctlShareCreateInput =
  | { scope: "session"; team: string; sessionId: string }
  | { scope: "branch"; team: string; projectId: string; branchName: string }
  | { scope: "project"; team: string; projectId: string };
/** `created`: false when the share already existed (nothing was added). */
export type R5dctlShareCreateResponse = { id: string; kind: R5dctlShareScope; team: R5dctlTeamRef; created: boolean };
/** A share that makes a session readable: on itself (`depth` 0) or on the session that started it, directly, through its branch or through its project. */
export type R5dctlShareCoverage = {
  id: string;
  kind: R5dctlShareScope;
  team: R5dctlTeamRef;
  sharedSessionId: string | null;
  sharedSessionName: string | null;
  branchName: string | null;
  depth: number;
  sharedBy: R5dctlTeamPerson | null;
  createdAt: string;
};
/** A member of one of your teams (`team`) your session is shared with, instead of the whole team: the session itself
 * (`depth` 0), or the one that started it. `emailDelivery` is what became of the email that told them, null where none
 * was asked for. */
export type R5dctlSharedMember = {
  id: string;
  team: R5dctlTeamRef;
  member: R5dctlTeamPerson;
  sharedSessionId: string;
  sharedSessionName: string | null;
  depth: number;
  sharedBy: R5dctlTeamPerson;
  createdAt: string;
  emailDelivery: { status: "queued" | "sent" | "unknown" | "failed" | "not_sent"; reason: string | null; requestedAt: string; finishedAt: string | null } | null;
};
/** Specific members of the user's teams to share a session with, each by the team (its URL name or ID) and their handle
 * or account ID. `email`: tell those it is newly shared with by email, unless they turned these emails off. */
export type R5dctlShareWithMembersInput = { sessionId: string; members: Array<{ team: string; member: string }>; email: boolean };
/** Each member's share, as asked for. `created`: false for one that existed already, which emails nobody. */
export type R5dctlShareWithMembersResponse = { shares: Array<R5dctlSharedMember & { created: boolean }> };
/** Who may prompt a session now with its owner's prompt access: everyone in a team, or one member, until when (null:
 * until its owner revokes it). */
export type R5dctlPrompter =
  | { kind: "team"; team: { slug: string; name: string }; expiresAt: string | null }
  | { kind: "member"; person: R5dctlTeamPerson; expiresAt: string | null };
export type R5dctlShareList = {
  /** `repositoryKey` names the project in team paths. Null for an account workspace conversation, which has no project
   * or branch and is shared by session alone. */
  project: { id: string; slug: string; repositoryKey: string } | null;
  branch: { id: string; name: string } | null;
  /** Those with whole teams. */
  shares: R5dctlShareCoverage[];
  /** The members of your teams a session is shared with instead, nearest first; none for a project or branch, and
   * absent from a server that predates them. */
  members?: R5dctlSharedMember[];
  /** Who of a session's readers has prompt access now: they also send it messages, stop it and answer its agent's
   * questions. None for a project or branch, and absent from a server that predates it. */
  prompters?: R5dctlPrompter[];
  /** The branch's page on each team the shares name, which a pull request description links; none without a branch. */
  branchPages: Array<{ team: R5dctlTeamRef; url: string }>;
};

/**
 * A conversation published to the web: anyone with its link (`/p/<id>`) reads it, with its
 * subagents, read-only and without signing in, through `public.sessions.*`, which sends no credential. Its owner
 * publishes it, reads its publication and unpublishes it with `sessions.publication.*`. A conversation that isn't
 * published answers 404 `conversation_not_found`, as one that doesn't exist; too many reads from one address answer
 * 429 `rate_limited`.
 */
export type R5dctlPublicSession = {
  id: string;
  name: string | null;
  /** Where it works, as a team member reads it: its owner's project and branch, null for an account workspace
   * conversation (`workspace`), whose repository is its owner's workspace (`~<handle>`). */
  projectSlug: string | null;
  branchName: string | null;
  workspace: boolean;
  repositoryKey: string;
  owner: R5dctlTeamPerson;
  parentSessionId: string | null;
  execution: { status: string; waitKind?: string; pauseReason?: string; busy?: boolean };
  status: R5dctlTeamSessionStatus;
  agentRunning: boolean;
  agentWaiting: boolean;
  workItems: R5dctlWorkItem[];
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  /** Its page, `/p/<id>`. */
  path: string;
};
/** A published conversation's page head (`public.sessions.info`), as a team's shared session's: the session, the
 * publication that publishes it (its own, `depth` 0, or that of the session `depth` levels above it that started it),
 * its parent and direct subagents a publication covers, how many other direct subagents it has, and its branch's
 * review. */
export type R5dctlPublicSessionInfo = {
  session: R5dctlPublicSession;
  publication: { sessionId: string; sessionName: string | null; depth: number; publishedAt: string; code?: boolean };
  parent: R5dctlPublicSession | null;
  subagents: R5dctlPublicSession[];
  unreadableSubagents: number;
  review: R5dctlBranchReview | null;
  /** The address a reader writes to about the page; null where the installation names none, absent from a server that
   * predates it. */
  reportTo?: string | null;
};
/** A conversation's publication as its owner reads it (`sessions.publication.*`): whether anyone with `url` reads it,
 * by its own publication (`publication`) or by that of a session above it that started it (`inherited`, the nearest).
 * `code`: they read its branch's code and Git too (absent from a server that always shows them). */
export type R5dctlSessionPublication = {
  sessionId: string;
  published: boolean;
  /** Its page, `<origin>/p/<id>`, which answers only while it is published. */
  url: string;
  publication: { id: string; publishedAt: string; code?: boolean } | null;
  inherited: { sessionId: string; sessionName: string | null; depth: number; publishedAt: string; code?: boolean } | null;
  /** An administrator took it off the web, itself or with the session above it that started it (`inherited`, which
   * `sessionName` names): why, and since when. While this is set, `publish` answers 403 `publication_removed`. Absent
   * from a server that predates it. */
  removal?: { reason: string; removedAt: string; inherited: boolean; sessionName: string | null } | null;
};
/** One of a team's projects as a member's sidebar choice lists it: a repository the team reads other members' sessions
 * on (`key`, the team paths' repository key: its identifying remote, or `~<owner>/<project>`), its name (its members'
 * project's, in the case the key loses), whether the member's
 * sidebar shows it, the member's own project for it, who works on it, how many of their conversations the team reads
 * there and their latest activity. */
export type R5dctlTeamSidebarProject = {
  key: string;
  label: string;
  name: string;
  webUrl: string | null;
  remote: boolean;
  readerProjectId: string | null;
  shown: boolean;
  members: Array<{ id: string; name: string; handle: string; avatarUrl: string | null }>;
  conversations: number;
  activeAt: string | null;
};
/** A member's own choice of a team's projects in their sidebar, the team's latest activity first. */
export type R5dctlTeamSidebar = { team: { slug: string; name: string }; projects: R5dctlTeamSidebarProject[] };

/** How a file came into a conversation: a message's link or image, a message's attachment, the file a browser download or a page export saved, or a file of the conversation's artifacts folder a browser upload sent. */
export type R5dctlConversationFileKind = "link" | "image" | "attachment" | "download" | "export" | "upload";
/** What recording found at the path: a file, with its size and SHA-256; nothing; a folder; a file it couldn't read; or a file outside the conversation's own files, never hashed. */
export type R5dctlConversationFileState = "recorded" | "missing" | "folder" | "unreadable" | "outside";
/** The conversation's own files, which its teammates may open: an artifacts folder, its checkout's synchronized files, plans and memory notes. */
export type R5dctlConversationFileScope = "artifacts" | "checkout" | "plans" | "memory";
/** The owner's choice for one file: the rule (shared when it is in scope), withdrawn (Stop sharing), or shared by hand (Share file). */
export type R5dctlConversationFileSharing = "rule" | "withdrawn" | "shared";
/**
 * A file a conversation recorded when a message linked it, attached
 * it, a browser transfer saved it or a browser upload sent it: its
 * size and SHA-256 as they were then.
 * Its bytes are read by its record (`id`) or by its `path` and `nodeId`, and
 * only ever those recorded bytes.
 */
export type R5dctlConversationFile = {
  id: string;
  /** The message or result it belongs to. */
  nodeId: string | null;
  kind: R5dctlConversationFileKind;
  /** The path as the conversation links it: rooted (`$OTTI_ROOT/…`, `/…`, `~/…`). */
  path: string;
  name: string;
  size: number | null;
  sha256: string | null;
  recordedAt: string;
  state: R5dctlConversationFileState;
  scope: R5dctlConversationFileScope | null;
  sharing: R5dctlConversationFileSharing;
  /** Whether the conversation's teammates may open it. */
  shared: boolean;
  /** Whether the server's file cache holds its bytes now. */
  cached: boolean;
};
/** A page of a conversation's recorded files, newest first; `nextCursor` reads the next. */
export type R5dctlConversationFilesPage = { files: R5dctlConversationFile[]; nextCursor: string | null };
/** Why a recorded file can't be read: the content routes' `code`, with `error`, the sentence a reader sees. */
export type R5dctlConversationFileUnavailable =
  | "not_recorded" | "not_shared" | "withdrawn" | "folder" | "unreadable" | "deleted" | "changed" | "owner_offline" | "not_synchronized" | "holds_key";
/** A recorded file: by its record, or by the link that names it, its path and a node of the message that shows it (without one, the newest record of the path). */
export type R5dctlConversationFileTarget = { id: string } | { path: string; nodeId?: string };
/**
 * A recorded file's bytes as the server answers them, its body unread.
 * `version` (`sha256:<hex>`, `x-r5d-file-version`) is the hash every byte is
 * pinned to and `size` the recorded size (`x-r5d-file-size`); `source` says
 * where the server read them: `cache`, `synchronized` or `worker`.
 */
export type R5dctlConversationFileContent = {
  body: ReadableStream<Uint8Array> | null;
  version: string | null;
  size: number | null;
  source: string | null;
  /** The file's name, from its Content-Disposition. */
  filename: string | null;
};

export type R5dctlClientOptions = {
  baseUrl?: string;
  token?: string;
  apiKey?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  authMode?: "bearer" | "headers";
  /** What gives lasting access waits for the account's owner: called with the request that waits, it resolves once they
   * approved it, and the request is sent again, once. Without it the refusal is thrown (`R5dctlApiError`, its body's code
   * `approval_required`). `approvals.status` says where it stands. */
  onApprovalRequired?: (approval: ApprovalReference) => Promise<void>;
};

export class R5dctlApiError extends Error {
  readonly status: number;
  readonly path: string;
  readonly body: unknown;

  constructor(message: string, input: { status: number; path: string; body: unknown }) {
    super(message);
    this.name = "R5dctlApiError";
    this.status = input.status;
    this.path = input.path;
    this.body = input.body;
  }
}

/** `teams.events.follow` found that events after `after` are older than the
 * feed's retention window and gone: list the team's sessions again, then
 * follow from that list's `cursor`. */
export class R5dctlTeamEventsTruncatedError extends Error {
  readonly team: string;
  readonly after: string;

  constructor(team: string, after: string) {
    super(`Events of team ${team} after ${after} are gone: list the team's sessions again and follow from that list's cursor`);
    this.name = "R5dctlTeamEventsTruncatedError";
    this.team = team;
    this.after = after;
  }
}

function normalizeBaseUrl(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function withQuery(path: string, query?: Record<string, string | undefined>): string {
  if (!query) {
    return path;
  }

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.set(key, value);
  }

  const queryString = params.toString();
  return queryString.length > 0 ? `${path}?${queryString}` : path;
}

function parseSseFrame(frame: string): R5dctlSessionEvent | null {
  const dataLines: string[] = [];
  let eventType: string | undefined;
  for (const line of frame.split(/\r?\n/)) {
    if (line.length === 0 || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event") eventType = value;
    if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0 || eventType === "heartbeat") return null;

  const parsed = safeJsonParse(dataLines.join("\n"));
  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    if (typeof record.type !== "string" && eventType) record.type = eventType;
    if (typeof record.type === "string") return record as R5dctlSessionEvent;
  }
  return eventType ? ({ type: eventType, data: parsed } as R5dctlSessionEvent) : null;
}

async function* parseSseStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<R5dctlSessionEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? "\n\n";
        buffer = buffer.slice(boundary + separator.length);
        const event = parseSseFrame(frame);
        if (event) yield event;
        boundary = buffer.search(/\r?\n\r?\n/);
      }
      if (done) {
        completed = true;
        break;
      }
    }
    const event = parseSseFrame(buffer);
    if (event) yield event;
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** The account's Git identity out of its settings (`GET /api/settings`), or null when the server has none to offer. */
function accountGitIdentityOf(settings: unknown): R5dctlAccountGitIdentity | null {
  const identity = (value: unknown): R5dctlGitIdentity | null => {
    if (!value || typeof value !== "object") return null;
    const { name, email } = value as { name?: unknown; email?: unknown };
    return typeof name === "string" && typeof email === "string" ? { name, email } : null;
  };
  const view = settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {};
  const git = view.gitIdentity;
  if (!git || typeof git !== "object") return null;
  const installation = view.installation && typeof view.installation === "object" ? (view.installation as Record<string, unknown>) : {};
  return {
    custom: identity((git as Record<string, unknown>).custom),
    signIn: identity((git as Record<string, unknown>).signIn),
    coAuthor: { enabled: view.r5dCoAuthorEnabled === true, identity: identity(installation.gitCoAuthor) },
  };
}

export class R5dctlClient {
  private readonly fetchImpl: typeof fetch;
  private baseUrl: string;
  private token?: string;
  private apiKey?: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly authMode: "bearer" | "headers";
  private readonly onApprovalRequired?: (approval: ApprovalReference) => Promise<void>;

  constructor(options: R5dctlClientOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? "https://octomerge.dev");
    this.token = options.token;
    this.apiKey = options.apiKey;
    this.extraHeaders = options.headers ?? {};
    this.authMode = options.authMode ?? "bearer";
    this.onApprovalRequired = options.onApprovalRequired;
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = normalizeBaseUrl(baseUrl);
  }

  setToken(token?: string): void {
    this.token = token;
  }

  setApiKey(apiKey?: string): void {
    this.apiKey = apiKey;
  }

  private resolveBearerToken(): string | undefined {
    return this.token ?? this.apiKey;
  }

  private authHeaders(path: string, accept: string, auth: "none" | "auto" = "auto"): Record<string, string> {
    const headers: Record<string, string> = { ...this.extraHeaders, Accept: accept };
    if (auth === "none") return headers;

    const bearerToken = this.resolveBearerToken();
    if (!bearerToken) {
      if (this.authMode !== "headers") {
        throw new R5dctlApiError("Authentication required. Set token or apiKey in R5dctlClient.", {
          status: 401,
          path,
          body: { error: "Missing credentials" },
        });
      }
    } else {
      headers.Authorization = `Bearer ${bearerToken}`;
    }
    return headers;
  }

  private async request<T>(input: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    auth?: "none" | "auto";
    query?: Record<string, string | undefined>;
    body?: unknown;
    signal?: AbortSignal;
    /** Sent again after its owner approved it: refused once more, it isn't asked about again. */
    approved?: boolean;
  }): Promise<T> {
    const headers = this.authHeaders(input.path, "application/json", input.auth ?? "auto");

    const hasBody = input.body !== undefined;
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }

    const pathWithQuery = withQuery(input.path, input.query);
    const response = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
      method: input.method,
      headers,
      body: hasBody ? JSON.stringify(input.body) : undefined,
      signal: input.signal,
    });

    const text = await response.text();
    const payload = text.length > 0 ? safeJsonParse(text) : null;

    if (!response.ok) {
      const approval = this.onApprovalRequired && !input.approved ? requiredApproval(response.status, payload) : null;
      if (approval) {
        await this.onApprovalRequired!(approval);
        return this.request<T>({ ...input, approved: true });
      }
      const message =
        typeof payload === "object" && payload && "error" in payload && typeof (payload as { error?: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `Request failed (${response.status})`;
      throw new R5dctlApiError(message, {
        status: response.status,
        path: pathWithQuery,
        body: payload,
      });
    }

    return payload as T;
  }

  private async *events(sessionId: string, input: { signal?: AbortSignal } = {}): AsyncGenerator<R5dctlSessionEvent> {
    yield* this.sessionEventStream(`/api/sessions/${encodeURIComponent(sessionId)}/events`, input);
  }

  /** A session's live stream of snapshots: the owner's, a team's of a shared session, or anyone's of a published
   * one (`auth: "none"`, no credential sent). */
  private async *sessionEventStream(path: string, input: { signal?: AbortSignal; auth?: "none" | "auto" } = {}): AsyncGenerator<R5dctlSessionEvent> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: this.authHeaders(path, "text/event-stream", input.auth),
      signal: input.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      const payload = text.length > 0 ? safeJsonParse(text) : null;
      const message =
        typeof payload === "object" && payload && "error" in payload && typeof (payload as { error?: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `Request failed (${response.status})`;
      throw new R5dctlApiError(message, { status: response.status, path, body: payload });
    }
    if (!response.body) {
      throw new R5dctlApiError("Session event stream returned no body", { status: response.status, path, body: null });
    }
    yield* parseSseStream(response.body);
  }

  /** A recorded conversation file's bytes, at the owner's, a team's or a published conversation's content route (`auth: "none"`: no credential sent): the answer with its body unread, or the refusal (`{ error, code }`) as an R5dctlApiError. */
  private async readConversationFile(path: string, target: R5dctlConversationFileTarget, signal?: AbortSignal, auth: "none" | "auto" = "auto"): Promise<R5dctlConversationFileContent> {
    const pathWithQuery = withQuery(path, "id" in target ? { id: target.id } : { path: target.path, node: target.nodeId });
    const response = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
      method: "GET",
      headers: this.authHeaders(path, "application/octet-stream, application/json;q=0.9", auth),
      signal,
    });
    if (!response.ok) {
      const text = await response.text();
      const payload = text.length > 0 ? safeJsonParse(text) : null;
      const message =
        typeof payload === "object" && payload && "error" in payload && typeof (payload as { error?: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `Request failed (${response.status})`;
      throw new R5dctlApiError(message, { status: response.status, path: pathWithQuery, body: payload });
    }
    const size = response.headers.get("x-r5d-file-size");
    return {
      body: response.body,
      version: response.headers.get("x-r5d-file-version"),
      size: size !== null && /^\d+$/.test(size) && Number.isSafeInteger(Number(size)) ? Number(size) : null,
      source: response.headers.get("x-r5d-file-source"),
      filename: contentDispositionFilename(response.headers.get("content-disposition")),
    };
  }

  /** Follows a team's event feed from `after` (omitted: the oldest kept event), long-polling until `signal` aborts.
   * Throws R5dctlTeamEventsTruncatedError when events after the cursor are gone. */
  private async *followTeamEvents(team: string, input: { after?: string; wait?: number; signal?: AbortSignal } = {}): AsyncGenerator<R5dctlTeamEvent> {
    let cursor = input.after;
    let more = false;
    while (!input.signal?.aborted) {
      const page = await this.teams.events.list(team, { after: cursor, wait: more ? 0 : (input.wait ?? 30), signal: input.signal });
      if (page.truncated) throw new R5dctlTeamEventsTruncatedError(team, cursor ?? "0");
      for (const event of page.events) yield event;
      cursor = page.cursor;
      more = page.hasMore;
    }
  }

  readonly auth = {
    /** `client` and `scopes`: who signs in and what it asks for. With
     * `upgrade`, the start carries this client's own credential, a device
     * sign-in of this environment, so that approval adds to it in place. */
    deviceStart: (input: { deviceName: string; client?: CredentialClient; scopes?: CredentialScope[] }, options: { upgrade?: boolean } = {}) =>
      this.request<DeviceAuthorizationStartResponse>({
        method: "POST",
        path: "/api/auth/device/start",
        auth: options.upgrade ? "auto" : "none",
        body: input,
      }),

    devicePoll: (requestId: string, input: { deviceCode: string }) =>
      this.request<DeviceAuthorizationPollResponse>({
        method: "POST",
        path: `/api/auth/device/poll/${encodeURIComponent(requestId)}`,
        auth: "none",
        body: input,
      }),

    deviceVerify: (input: { userCode: string }) =>
      this.request<DeviceAuthorizationRequestDetails>({
        method: "POST",
        path: "/api/auth/device/verify",
        body: input,
      }),

    /** `scopes`: what the person approving grants; the request's own
     * ask when omitted. */
    deviceApprove: (input: { userCode: string; scopes?: CredentialScope[] }) =>
      this.request<{ approved: true }>({
        method: "POST",
        path: "/api/auth/device/approve",
        body: input,
      }),

    deviceDeny: (input: { userCode: string }) =>
      this.request<{ denied: true }>({
        method: "POST",
        path: "/api/auth/device/deny",
        body: input,
      }),

    devices: {
      list: () => this.request<{ devices: AuthorizedDevice[] }>({ method: "GET", path: "/api/auth/devices" }),
      revoke: (id: string) => this.request<{ success: true }>({ method: "DELETE", path: `/api/auth/devices/${encodeURIComponent(id)}` }),
    },

    /** Revokes the current credential: every r5d client that signed in with it
     * (r5dctl, r5d-worker, r5d-browser) must sign in again. */
    logout: () =>
      this.request<{ success: boolean; revokedCredential: boolean }>({
        method: "POST",
        path: "/api/otti/auth/logout",
        body: {},
      }),

    status: () =>
      this.request<R5dctlAuthStatusResponse>({
        method: "GET",
        path: "/api/otti/auth/status",
      }),

    apiKeys: {
      /** `scopes`: what the key allows; r5dctl (read and write) when omitted. */
      create: (input: { name: string; scopes?: CredentialScope[] }) =>
        this.request<{ id: string; apiKey: string; name: string; createdAt: string; scopes: CredentialScope[] }>({
          method: "POST",
          path: "/api/otti/auth/api-keys",
          body: input,
        }),

      list: () =>
        this.request<R5dctlApiKey[]>({
          method: "GET",
          path: "/api/otti/auth/api-keys",
        }),

      revoke: (keyId: string) =>
        this.request<{ success: boolean }>({
          method: "DELETE",
          path: `/api/otti/auth/api-keys/${encodeURIComponent(keyId)}`,
        }),
    },

    credentials: {
      /** Narrow a device sign-in or an API key to `scopes`: only taking
       * access away; adding it is a sign-in on the machine that holds it. */
      update: (id: string, input: { scopes: CredentialScope[] }) =>
        this.request<{ id: string; scopes: CredentialScope[] }>({
          method: "PATCH",
          path: `/api/otti/auth/credentials/${encodeURIComponent(id)}`,
          body: input,
        }),
    },
  };

  readonly approvals = {
    /** Where a request that waits for the account's owner stands, and what it asks (`what`: "create the API key …"). */
    status: (approvalId: string) =>
      this.request<ApprovalReference & { what: string }>({ method: "GET", path: `/api/otti/approvals/${encodeURIComponent(approvalId)}` }),
  };

  readonly agentFiles = {
    readAccountInstructions: () => this.request<{ head: string | null; file: { path: string; content: string; sha256: string; updatedAt: string | null } | null }>({
      method: "GET", path: "/api/agent-files/file", query: { scope: "account", path: "AGENTS.md" },
    }),
    /** A project's private AGENTS.md, by the project's slug or ID. */
    readProjectInstructions: (projectRef: string) => this.request<{ head: string | null; file: { path: string; content: string; sha256: string; updatedAt: string | null } | null }>({
      method: "GET", path: "/api/agent-files/file", query: { scope: "project-private", projectId: projectRef, path: "AGENTS.md" },
    }),
  };

  /** Writes the AGENTS.md of `scope` (the account's, or a project's private
   * one) over the version `expectedSha256` (`absent`: no file), in the
   * request; null content deletes it. A lost answer is asked for again with
   * the same request ID, which answers that write's outcome and never applies
   * it twice. A file that changed since is refused (nothing is written), as
   * `failure` describes it. Answers the request ID. */
  private async writeInstructionsFile(scope: InstructionsScope, expectedSha256: string, content: string | null, failure: (requestId: string, detail: string) => Error): Promise<string> {
    const requestId = crypto.randomUUID();
    const body = { requestId, scope, files: [{ path: "AGENTS.md", expectedSha256, content }] };
    // The account's instructions are "they", a project's AGENTS.md "it".
    const plural = scope.type === "account";
    for (let attempt = 0; ; attempt++) {
      try {
        await this.request<R5dctlAgentFileOperation>({ method: "POST", path: "/api/agent-files", body });
        return requestId;
      } catch (error) {
        if (r5dctlAnswerLost(error) && attempt < 4) {
          await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
          continue;
        }
        if (error instanceof R5dctlApiError && error.status === 409 && (error.body as { code?: unknown } | null)?.code === "file_changed")
          throw failure(requestId, `changed since ${plural ? "they were" : "it was"} read, so nothing was ${content === null ? "deleted" : "saved"}`);
        // A definite refusal (a 4xx, or a 5xx that changed nothing) keeps
        // its own status and code for the caller.
        if (!r5dctlAnswerLost(error)) throw error;
        throw failure(requestId, `${content === null ? "deletion" : "save"} outcome is unconfirmed`);
      }
    }
  }

  /** Writes a project's private AGENTS.md (`writeInstructionsFile`). */
  private writeProjectInstructions(projectRef: string, expectedSha256: string, content: string | null): Promise<string> {
    return this.writeInstructionsFile({ type: "project-private", projectId: projectRef }, expectedSha256, content, (requestId, detail) => new R5dctlProjectInstructionsError(requestId, detail));
  }

  /** Writes the account AGENTS.md (`writeInstructionsFile`). */
  private writeAccountInstructions(expectedSha256: string, content: string | null): Promise<string> {
    return this.writeInstructionsFile({ type: "account" }, expectedSha256, content, (requestId, detail) => new R5dctlAccountInstructionsError(requestId, detail));
  }

  readonly account = {
    status: () => this.request<R5dctlAccountStatus>({ method: "GET", path: "/api/otti/account/status" }),
    browsers: {
      list: () => this.request<{ browsers: R5dctlBrowserSummary[]; serverTime: string }>({ method: "GET", path: "/api/user/browsers" }),
      /** Makes a browser, by its id or label, the account's default: the browser of the chats that haven't chosen one. */
      setDefault: (browser: string) => this.request<R5dctlBrowserSummary>({
        method: "POST", path: `/api/user/browsers/${encodeURIComponent(browser)}/default`, body: {},
      }),
      /** Forget a browser that is offline, by its id or label: it leaves
       * the account's lists until it registers again, its registration history is deleted, and
       * chats that chose it follow the default again. Forgetting the default browser while
       * others remain needs `defaultBrowser`, the one that becomes the default (409
       * `default_browser_required` names them). Refused while it is connected (409,
       * `client_live`). Its sign-in stays: revoke it under Settings → CLI & API, or it can come back. */
      forget: (browser: string, defaultBrowser?: string) => this.request<{ kind: "browser"; id: string; label: string; forgottenAt: string; defaultBrowser: { id: string; label: string } | null }>({
        method: "POST", path: `/api/user/clients/browser/${encodeURIComponent(browser)}/forget`, body: defaultBrowser ? { defaultBrowserId: defaultBrowser } : {},
      }),
      /** Asks a connected browser, by its id or label, to shut down: it takes the request with its next poll, stops
       * after its current browser action as Ctrl+C stops it, and exits with code 78; it stays on the account's lists,
       * disconnected. Nothing else changes: its sign-in stays, and a removal forgets it (`forget`) once it is
       * offline. Asking again before it took the request answers the same request. Refused (409 `code`):
       * `client_offline`, `shutdown_needs_update` (its release can't be asked to stop); 404 `browser_not_found`. */
      shutdown: (browser: string) => this.request<{ browserId: string; label: string; shutdown: { id: string; requestedAt: string } }>({
        method: "POST", path: `/api/user/browsers/${encodeURIComponent(browser)}/shutdown`, body: {},
      }),
    },
    workers: {
      list: () => this.request<{ workers: R5dctlWorkerSummary[]; targetVersion: string; serverTime?: string }>({ method: "GET", path: "/api/user/workers" }),
      /** The owner's one-line description; an empty one clears it. */
      setDescription: (label: string, description: string) => this.request<{ label: string; description: string | null; updatedAt: string }>({
        method: "PUT", path: `/api/user/workers/${encodeURIComponent(label)}/description`, body: { description },
      }),
      /** How many agent commands the worker runs at once; null restores the default. */
      setCommandSlots: (label: string, commandSlots: number | null) => this.request<{ label: string; commandSlots: number | null; defaultCommandSlots: number; updatedAt: string }>({
        method: "PUT", path: `/api/user/workers/${encodeURIComponent(label)}/command-slots`, body: { commandSlots },
      }),
      /** Turns on or off that a connected worker's or remote's computer is kept awake while agents work there: the
       * computer's own setting, which all its programs follow, taken with the worker's next poll. 409 `code`:
       * `client_offline`, `keep_awake_needs_update` (its release predates it), `keep_awake_not_needed` (its computer
       * doesn't go to sleep by itself). */
      setKeepAwake: (label: string, on: boolean) => this.request<{ kind: "worker"; id: string; label: string; keepAwake: KeepAwakeState }>({
        method: "PUT", path: `/api/user/clients/worker/${encodeURIComponent(label)}/keep-awake`, body: { on },
      }),
      /** Removes a worker or remote: its sign-in
       * changes as `signIn` says (only this machine's access, the whole
       * machine's, or nothing), it leaves the account's lists, and a connected
       * one that takes it first publishes, stops for good and with
       * `deleteFiles` deletes its data directory. `force` goes on although it
       * couldn't publish everything. Answers once the removal is persisted;
       * follow it with `removal`. 409 `code`: `keep_needs_update` (connected,
       * and its release can't be asked to stop), `files_need_connection`,
       * `files_need_update`, `removal_active`. */
      remove: (label: string, input: { requestId: string; signIn: "only" | "whole" | "keep"; deleteFiles: boolean; force?: boolean }) =>
        this.request<{ removal: R5dctlWorkerRemoval; deduplicated: boolean }>({ method: "POST", path: `/api/user/workers/${encodeURIComponent(label)}/remove`, body: input }),
      /** Shuts a connected worker or remote down: it publishes what it can, stops for good (exit code 78) and stays on
       * the account's lists, disconnected, until it starts again; its sign-in then changes as `signIn` says (`keep`
       * changes nothing). One whose release can't be asked to stop stops once its sign-in changes, so it can't keep
       * it. Answers once the shutdown is persisted; follow it with `removal`. 409 `code`: `shutdown_needs_connection`,
       * `keep_needs_update`, `removal_active`. */
      shutdown: (label: string, input: { requestId: string; signIn: "only" | "whole" | "keep" }) =>
        this.request<{ removal: R5dctlWorkerRemoval; deduplicated: boolean }>({ method: "POST", path: `/api/user/workers/${encodeURIComponent(label)}/shutdown`, body: input }),
      /** One removal or shutdown by its id, also once its worker left the lists. */
      removal: (id: string) => this.request<{ removal: R5dctlWorkerRemoval }>({ method: "GET", path: `/api/user/worker-removals/${encodeURIComponent(id)}` }),
    },
    getSettings: (): Promise<R5dctlAccountWorkspaceSettings> =>
      this.request<R5dctlAccountWorkspaceSettings>({ method: "GET", path: "/api/settings/workspace" }),

    /** The account's Git identity and co-author credit (Settings → Git); null from a server without Git identities. */
    gitIdentity: {
      get: async (): Promise<R5dctlAccountGitIdentity | null> =>
        accountGitIdentityOf(await this.request<unknown>({ method: "GET", path: "/api/settings" })),
      /** Saves what `input` names: the identity (null: back to the sign-in's) and co-author credit. Answers the
       * result, null from a server without Git identities (which saved no identity). */
      set: async (input: { identity?: R5dctlGitIdentity | null; coAuthor?: boolean }): Promise<R5dctlAccountGitIdentity | null> =>
        accountGitIdentityOf(await this.request<unknown>({
          method: "PUT",
          path: "/api/settings",
          body: {
            ...(input.identity !== undefined ? { gitIdentity: input.identity } : {}),
            ...(input.coAuthor !== undefined ? { r5dCoAuthorEnabled: input.coAuthor } : {}),
          },
        })),
    },

    instructions: {
      get: async (): Promise<R5dctlAccountInstructions> => {
        const { file } = await this.agentFiles.readAccountInstructions();
        return { content: file?.content ?? "", updatedAt: file?.updatedAt ?? null, exists: file !== null };
      },
      /** Saves the account AGENTS.md over the version read just before, in
       * the request. A lost answer is asked for again with the same request
       * ID, which answers that save's outcome and never saves twice. A file
       * that changed in between refuses the save (nothing is written). Empty
       * content saves an empty file, which gives agents nothing; `delete`
       * removes the file. */
      set: async (content: string): Promise<R5dctlAccountInstructions> => {
        const { file } = await this.agentFiles.readAccountInstructions();
        const requestId = await this.writeAccountInstructions(file?.sha256 ?? "absent", content);
        const saved = await this.account.instructions.get();
        if (!saved.exists || saved.content !== content) throw new R5dctlAccountInstructionsError(requestId, "were saved but changed concurrently since");
        return saved;
      },
      /** Deletes the account AGENTS.md over the version read just
       * before, as `set` saves: in the request, a lost answer asked for again
       * with the same request ID, and a file that changed in between kept
       * (nothing is deleted). `deleted` is false when there was no file. */
      delete: async (): Promise<{ deleted: boolean }> => {
        const { file } = await this.agentFiles.readAccountInstructions();
        if (!file) return { deleted: false };
        const requestId = await this.writeAccountInstructions(file.sha256, null);
        if ((await this.account.instructions.get()).exists) throw new R5dctlAccountInstructionsError(requestId, "were deleted but saved again concurrently since");
        return { deleted: true };
      },
    },

    environment: {
      save: (input: R5dctlAccountEnvironmentUpdate) =>
        this.request<{ success: boolean }>({ method: "PUT", path: "/api/settings/workspace/environment", body: input }),
      revoke: (id: string) =>
        this.request<{ success: boolean }>({
          method: "DELETE",
          path: `/api/settings/workspace/environment/${encodeURIComponent(id)}/value`,
        }),
      delete: (id: string) =>
        this.request<{ success: boolean }>({
          method: "DELETE",
          path: `/api/settings/workspace/environment/${encodeURIComponent(id)}`,
        }),
    },
  };

  readonly transfers = {
    list: (sessionId: string) => this.request<{ transfers: R5dctlTransferProgress[] }>({ method: "GET", path: `/api/sessions/${encodeURIComponent(sessionId)}/transfers` }),
    cancel: (sessionId: string, operationId: string) => this.request<R5dctlTransferProgress>({ method: "POST", path: `/api/sessions/${encodeURIComponent(sessionId)}/transfers/${encodeURIComponent(operationId)}/cancel`, body: {} }),
  };

  readonly processes = {
    /** What runs, also while a worker isn't reporting: its processes are as it last reported them (`stale`), and
     * `complete` is false. `list` refuses then. Missing workers never imply zero active effects. */
    inventory: (input: R5dctlProcessListInput = {}) =>
      this.request<R5dctlProcessInventory>({ method: "GET", path: "/api/otti/processes", query: { project: input.project, branch: input.branch, session: input.session, ...(input.subagents ? { subagents: "true" } : {}), worker: input.worker, includeUnavailable: "true" } }),
    historyInventory: (input: R5dctlProcessListInput = {}) =>
      this.request<R5dctlProcessInventory>({ method: "GET", path: "/api/otti/processes/history", query: { project: input.project, branch: input.branch, session: input.session, worker: input.worker, limit: input.limit?.toString(), includeUnavailable: "true" } }),

    list: (input: R5dctlProcessListInput = {}) =>
      this.request<R5dctlProcessRun[]>({
        method: "GET",
        path: "/api/otti/processes",
        query: {
          project: input.project,
          branch: input.branch,
          session: input.session,
          ...(input.subagents ? { subagents: "true" } : {}),
          worker: input.worker,
        },
      }),

    history: (input: R5dctlProcessListInput = {}) =>
      this.request<R5dctlProcessRun[]>({
        method: "GET",
        path: "/api/otti/processes/history",
        query: {
          project: input.project,
          branch: input.branch,
          session: input.session,
          worker: input.worker,
          limit: input.limit?.toString(),
        },
      }),

    /** A run's details and the ends of its output, from its worker: refused while that worker can't be asked. With
     * `includeUnavailable` the run is then answered as its worker last reported it, without output (`outputError`). */
    inspect: (runId: string, input: { includeUnavailable?: boolean } = {}) =>
      this.request<R5dctlProcessInspection>({
        method: "GET",
        path: `/api/otti/processes/${encodeURIComponent(runId)}`,
        ...(input.includeUnavailable ? { query: { includeUnavailable: "true" } } : {}),
      }),

    log: (runId: string, input: R5dctlProcessLogInput = {}) =>
      this.request<R5dctlProcessLog>({
        method: "GET",
        path: `/api/otti/processes/${encodeURIComponent(runId)}/log`,
        query: {
          tail: input.tail?.toString(),
          grep: input.grep,
        },
      }),

    stop: (runId: string) =>
      this.request<R5dctlProcessRun>({
        method: "POST",
        path: `/api/otti/processes/${encodeURIComponent(runId)}/stop`,
        body: {},
      }),

    /** Releases a process whose worker could not confirm that its processes
     * stopped: the worker stops tracking and signalling them, which
     * may still run, and frees its slot. */
    release: (runId: string) =>
      this.request<R5dctlProcessRelease>({
        method: "POST",
        path: `/api/otti/processes/${encodeURIComponent(runId)}/release`,
        body: { confirm: true },
      }),

    /** Stops every running process of a conversation, and with `subagents`
     * of its subagents too. */
    stopSession: (sessionId: string, input: { subagents?: boolean } = {}) =>
      this.request<R5dctlSessionProcessesStop>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/processes/stop`,
        body: input.subagents ? { subagents: true } : {},
      }),
  };

  readonly workspace = {
    status: () =>
      this.request<R5dctlWorkspaceStatus>({
        method: "GET",
        path: "/api/otti/workspace",
      }),

    sync: (input: { worker?: string } = {}) =>
      this.request<R5dctlWorkspaceSyncResult>({
        method: "POST",
        path: "/api/otti/workspace/sync",
        body: input,
      }),

    recoverHydration: (input: { worker: string; transactionId: string; confirmed: true }) =>
      this.request<R5dctlWorkspaceSyncResult>({
        method: "POST",
        path: "/api/otti/workspace/recover-hydration",
        body: input,
      }),

    reset: (input: { worker?: string; confirmed: true }) =>
      this.request<R5dctlWorkspaceSyncResult>({
        method: "POST",
        path: "/api/otti/workspace/reset",
        body: input,
      }),

    /**
     * Start a durable workspace sync, reset or hydration recovery (answered 202
     * at once); follow it with `operation`. Servers that predate durable
     * operations answer 404, so callers fall back to `sync`, `reset` or
     * `recoverHydration`. A 409 is a definite refusal carrying the reason.
     */
    startOperation: (input: R5dctlWorkspaceOperationStartInput) =>
      this.request<R5dctlWorkspaceOperationStartResponse>({
        method: "POST",
        path: "/api/otti/workspace/operations",
        body: input,
      }),

    operation: (operationId: string) =>
      this.request<R5dctlWorkspaceOperationResponse>({
        method: "GET",
        path: `/api/otti/workspace/operations/${encodeURIComponent(operationId)}`,
      }),

    sessions: {
      start: (input: R5dctlWorkspaceSessionStartInput) =>
        this.request<R5dctlWorkspaceSessionStartResponse>({
          method: "POST",
          path: "/api/otti/workspace/sessions/start",
          body: input,
        }),
    },
  };

  readonly projects = {
    list: () =>
      this.request<R5dctlProject[]>({
        method: "GET",
        path: "/api/otti/projects",
      }),

    create: (input: R5dctlProjectCreateInput) =>
      this.request<R5dctlProjectCreateResponse>({
        method: "POST",
        path: "/api/projects",
        body: input,
      }),

    describe: (projectRef: string) =>
      this.request<R5dctlProjectDescription>({
        method: "GET",
        path: `/api/otti/projects/${encodeURIComponent(projectRef)}`,
      }),

    /** The project's private AGENTS.md, by the project's slug or ID, as `account.instructions` manages the
     * account's: in the request, over the version read just before, with no worker needed. */
    instructions: {
      get: async (projectRef: string): Promise<R5dctlProjectInstructions> => {
        const { file } = await this.agentFiles.readProjectInstructions(projectRef);
        return { content: file?.content ?? "", updatedAt: file?.updatedAt ?? null, exists: file !== null };
      },
      /** Saves the project's private AGENTS.md over the version read just before, in the request. A lost answer is
       * asked for again with the same request ID, which answers that save's outcome and never saves twice. A file that
       * changed in between refuses the save (nothing is written). At most 32 KiB of UTF-8 (400
       * `private_instructions_too_large`). Empty content saves an empty file, which gives agents nothing; `delete`
       * removes the file. */
      set: async (projectRef: string, content: string): Promise<R5dctlProjectInstructions> => {
        const { file } = await this.agentFiles.readProjectInstructions(projectRef);
        const requestId = await this.writeProjectInstructions(projectRef, file?.sha256 ?? "absent", content);
        const saved = await this.projects.instructions.get(projectRef);
        if (!saved.exists || saved.content !== content) throw new R5dctlProjectInstructionsError(requestId, "was saved but changed concurrently since");
        return saved;
      },
      /** Deletes the project's private AGENTS.md over the version read just before, as `set` saves. `deleted` is false
       * when there was no file. */
      delete: async (projectRef: string): Promise<{ deleted: boolean }> => {
        const { file } = await this.agentFiles.readProjectInstructions(projectRef);
        if (!file) return { deleted: false };
        const requestId = await this.writeProjectInstructions(projectRef, file.sha256, null);
        if ((await this.projects.instructions.get(projectRef)).exists) throw new R5dctlProjectInstructionsError(requestId, "was deleted but saved again concurrently since");
        return { deleted: true };
      },
    },

    update: (projectRef: string, input: R5dctlProjectUpdateInput) =>
      this.request<R5dctlProjectDescription>({
        method: "PUT",
        path: `/api/otti/projects/${encodeURIComponent(projectRef)}`,
        body: input,
      }),

    rename: (projectRef: string, input: { slug: string; wait?: R5dctlOperationWait }) =>
      this.request<R5dctlProjectDescription | R5dctlOperationQueued>({
        method: "POST",
        path: `/api/otti/projects/${encodeURIComponent(projectRef)}/rename`,
        body: input,
      }),

    delete: (projectRef: string, input: { wait?: R5dctlOperationWait } = {}) =>
      this.request<{ success: boolean } | R5dctlOperationQueued>({
        method: "DELETE",
        path: `/api/otti/projects/${encodeURIComponent(projectRef)}`,
        query: { wait: input.wait === undefined ? undefined : String(input.wait) },
      }),

    /** Archives the whole project (every branch, the primary one included), in the request. */
    archive: (projectRef: string, input: { wait?: R5dctlOperationWait } = {}) =>
      this.request<R5dctlProjectArchiveResponse>({
        method: "POST",
        path: `/api/otti/projects/${encodeURIComponent(projectRef)}/archive`,
        body: input,
      }),

    /** Unarchives the project: its primary branch and the branches archived with it (`onlyPrimary`: the primary alone). */
    unarchive: (projectRef: string, input: { onlyPrimary?: boolean; branches?: R5dctlBranchDeletionTarget[] } = {}) =>
      this.request<R5dctlProjectUnarchiveResponse>({
        method: "POST",
        path: `/api/otti/projects/${encodeURIComponent(projectRef)}/unarchive`,
        body: input,
      }),

    remote: {
      get: (projectRef: string) =>
        this.request<R5dctlProjectRepositoryView>({
          method: "GET",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository`,
        }),

      connect: (projectRef: string, input: { remote: R5dctlProjectRemoteInput }) =>
        this.request<R5dctlProjectRepositoryConnection>({
          method: "POST",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository/connect`,
          body: input,
        }),

      /** Syncs a provider-backed remote with its provider. Where another repository has its URL now (`repository_split`),
       * `use` chooses: `id` follows the rename to the repository with the ID, `url` switches the project to the
       * repository at its URL. */
      sync: (projectRef: string, input: { use?: "id" | "url" } = {}) =>
        this.request<R5dctlProjectRepositorySyncResponse>({
          method: "POST",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository/sync`,
          body: input.use ? { use: input.use } : {},
        }),

      /** Check access: reads the project's remote and tests write access with a dry-run push, and records what it
       * found. It starts no import (`importRepository` does). A provider-backed remote is checked by its repository ID. */
      checkAccess: (projectRef: string) =>
        this.request<R5dctlProjectRepositoryView>({
          method: "POST",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository/check-access`,
          body: {},
        }),

      /** Import repository: imports the repository of the project's SSH or HTTPS remote being set up, after checking
       * access as `checkAccess` does. A check that can't read the repository starts nothing (409
       * `remote_unreadable`). The import runs in the request and goes on in the background past its wait. */
      importRepository: (projectRef: string) =>
        this.request<R5dctlProjectRepositoryView>({
          method: "POST",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository/import`,
          body: {},
        }),

      retryImport: (projectRef: string) =>
        this.request<R5dctlProjectRepositoryView>({
          method: "POST",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository/retry-import`,
          body: {},
        }),

      /** Changes the URL of the project's SSH or HTTPS remote while its import hasn't started (a mistyped host, port,
       * user or path), keeping its key or token. An HTTPS remote is checked again at once; neither starts the import. */
      setUrl: (projectRef: string, url: string) =>
        this.request<R5dctlProjectRepositoryView>({
          method: "PUT",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository/url`,
          body: { url },
        }),

      remove: (projectRef: string) =>
        this.request<R5dctlProjectRepositoryRemoveResponse>({
          method: "DELETE",
          path: `/api/projects/${encodeURIComponent(projectRef)}/repository`,
        }),
    },

    branches: {
      /** Live branches; `archived: "include"` adds the archived ones, `"only"` lists those alone. */
      list: (projectRef: string, input: { archived?: "exclude" | "include" | "only" } = {}) =>
        this.request<R5dctlBranch[]>({
          method: "GET",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches`,
          query: { archived: input.archived },
        }),

      describe: (projectRef: string, branch: string) =>
        this.request<R5dctlBranchDescription>({
          method: "GET",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/${encodeURIComponent(branch)}`,
        }),

      /** The branches of the project's remote r5d has no branch of, as the server last read them:
       * `not_merged` by default (commits the primary branch lacks and no merged or closed
       * review), `review`, or `all`; `q` finds them by name. Reads what is stored: `readRemote` asks for a read. */
      remote: (projectRef: string, input: { filter?: "not_merged" | "review" | "all"; q?: string; limit?: number } = {}) =>
        this.request<R5dctlRemoteBranchList>({
          method: "GET",
          path: `/api/projects/${encodeURIComponent(projectRef)}/remote-branches`,
          query: { filter: input.filter, q: input.q, limit: input.limit === undefined ? undefined : String(input.limit) },
        }),

      /** Asks for a read of the remote's branches: at once unless one runs or one succeeded in the last three
       * minutes (ten seconds with `force`). `reading`: a read is due or runs. */
      readRemote: (projectRef: string, input: { force?: boolean } = {}) =>
        this.request<{ reading: boolean }>({
          method: "POST",
          path: `/api/projects/${encodeURIComponent(projectRef)}/remote-branches/read`,
          body: input,
        }),

      /** What a branch name (`name`) or a pasted link (`url`) names on the project's remote: the branch, whether r5d has
       * it, or why there is none (`problem`). A name past those the list describes is found here, on the remote. */
      resolveRemote: (projectRef: string, input: { name?: string; url?: string }) =>
        this.request<{ kind: string; branch: { name: string; head: string | null; inR5d: "live" | "archived" | null } | null; problem: string | null }>({
          method: "GET",
          path: `/api/projects/${encodeURIComponent(projectRef)}/remote-branches/resolve`,
          query: { name: input.name, url: input.url },
        }),

      /** Creates the branch in the request: the ready branch, or 202 `queued` when a wait outlasted it. */
      create: (projectRef: string, input: R5dctlBranchCreateInput) =>
        this.request<R5dctlBranchOperation | R5dctlOperationQueued>({
          method: "POST",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches`,
          body: input,
        }),

      /** Deletes the selected branches and their sessions with one request; see R5dctlBranchDeletionsResponse. */
      delete: (projectRef: string, input: R5dctlBranchDeletionsInput) =>
        this.request<R5dctlBranchDeletionsResponse>({
          method: "POST",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/deletions`,
          body: input,
        }),

      describeDeletion: (projectRef: string, branchId: string) =>
        this.request<R5dctlBranchDeletionStatus>({
          method: "GET",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/deletions/${encodeURIComponent(branchId)}`,
        }),

      /** Archives the selected branches with one request, in the request; see R5dctlBranchArchiveAnswer. */
      archive: (projectRef: string, input: R5dctlBranchDeletionsInput) =>
        this.request<R5dctlBranchArchivesResponse>({
          method: "POST",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/archives`,
          body: input,
        }),

      /** What archiving the selected branches would do; changes nothing. */
      previewArchive: (projectRef: string, input: R5dctlBranchDeletionsInput) =>
        this.request<R5dctlBranchArchivePreview>({
          method: "POST",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/archives/preview`,
          body: input,
        }),

      /** Unarchives archived branches (their archived incarnations, as `list` with `archived` names them). */
      unarchive: (projectRef: string, input: { branches: R5dctlBranchDeletionTarget[] }) =>
        this.request<R5dctlBranchRestoresResponse>({
          method: "POST",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/archives/restore`,
          body: input,
        }),

      /** A directory of the branch's files as the server holds them, live or archived. */
      files: (projectRef: string, branch: string, input: { path?: string } = {}) =>
        this.request<R5dctlBranchFiles>({
          method: "GET",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/${encodeURIComponent(branch)}/files`,
          query: { path: input.path },
        }),

      /** One file of the branch as the server holds it, live or archived (up to 8 MiB). */
      fileContent: (projectRef: string, branch: string, path: string) =>
        this.request<R5dctlBranchFileContent>({
          method: "GET",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/branches/${encodeURIComponent(branch)}/files/content`,
          query: { path },
        }),
    },

    env: {
      get: (projectId: string) =>
        this.request<R5dctlEnvData>({
          method: "GET",
          path: `/api/projects/${encodeURIComponent(projectId)}/env`,
        }),

      update: (projectId: string, input: R5dctlEnvUpdate) =>
        this.request<{ success: boolean }>({
          method: "PUT",
          path: `/api/projects/${encodeURIComponent(projectId)}/env`,
          body: input,
        }),

      remove: (projectId: string, names: string[]) =>
        this.request<{ success: boolean }>({
          method: "DELETE",
          path: `/api/projects/${encodeURIComponent(projectId)}/env`,
          body: { names },
        }),
    },

    sessions: {
      list: (projectRef: string, input?: { branch?: string; mine?: boolean }) =>
        this.request<R5dctlSessionListEntry[]>({
          method: "GET",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/sessions`,
          query: {
            branch: input?.branch,
            // Without it, teammates' top-level sessions on the project's repository come too.
            mine: input?.mine ? "true" : undefined,
          },
        }),

      create: (projectRef: string, input: R5dctlSessionCreateInput) =>
        this.request<R5dctlSessionDescription>({
          method: "POST",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/sessions`,
          body: input,
        }),

      start: (projectRef: string, input: R5dctlSessionStartInput) =>
        this.request<R5dctlSessionStartResponse | R5dctlOperationQueued>({
          method: "POST",
          path: `/api/otti/projects/${encodeURIComponent(projectRef)}/sessions/start`,
          body: input,
        }),
    },
  };

  /** Operations an earlier request answered `queued` for (R5dctlOperationQueued). */
  readonly operations = {
    /** Waits up to `waitMs` (at most 60 s) for the operation to settle; a
     * settled outcome is handed over once. For a person's operation (a
     * credential without an agent session) the reads are its reader: each one
     * renews a 60 s lease on the waiting operation and runs it once its
     * condition changed; when no read renews it for 60 s, it is cancelled
     * (none of it ran) and this answers 404 `operation_not_found`. Read again
     * at once after each answer, and within seconds after a failed read. */
    wait: (operationId: string, input: { waitMs?: number; signal?: AbortSignal } = {}) =>
      this.request<R5dctlOperationStatus>({
        method: "GET",
        path: `/api/otti/operations/${encodeURIComponent(operationId)}`,
        query: { waitMs: input.waitMs === undefined ? undefined : String(input.waitMs) },
        signal: input.signal,
      }),
    /** Cancels an operation that still waits for its condition: none of it ran.
     * One whose condition cleared already runs, and is refused with 409. */
    cancel: (operationId: string) =>
      this.request<{ cancelled: boolean }>({
        method: "DELETE",
        path: `/api/otti/operations/${encodeURIComponent(operationId)}`,
      }),
  };

  readonly schedules = {
    create: (projectRef: string, input: R5dctlScheduleCreateInput) =>
      this.request<R5dctlSchedule>({ method: "POST", path: `/api/otti/projects/${encodeURIComponent(projectRef)}/schedules`, body: input }),
    list: (filters: { project?: string; worker?: string } = {}) =>
      this.request<{ schedules: R5dctlSchedule[] }>({ method: "GET", path: "/api/otti/schedules", query: filters }),
    remove: (scheduleId: string) =>
      this.request<{ id: string; status: "removed" }>({ method: "DELETE", path: `/api/otti/schedules/${encodeURIComponent(scheduleId)}` }),
  };

  /** The folders of the user's sidebar, which nobody else sees. */
  readonly folders = {
    list: () => this.request<R5dctlFolders>({ method: "GET", path: "/api/otti/folders" }),
    /** The folders with what they hold; `within` a folder, only what is in it, itself included. */
    contents: (input: { within?: string; chats?: boolean } = {}) =>
      this.request<R5dctlFolderContents>({ method: "GET", path: "/api/otti/folders/contents", query: { within: input.within, chats: input.chats ? "true" : undefined } }),
    /** A new folder, last where it goes or before one of the folders there, with what goes in it at once. The same request
     * again, with the same `id`, finds the same folder. */
    create: (input: { id?: string; name: string; icon?: R5dctlFolderIcon | null; parent?: R5dctlFolderParent; before?: string | null; chats?: string[]; projects?: string[] }) =>
      this.request<{ folderId: string } & R5dctlFolderMoved & R5dctlFolders>({ method: "POST", path: "/api/otti/folders", body: input }),
    /** `icon` is all of it: what is left out is automatic. `before`: the folder it comes before there; null: last. */
    update: (folderId: string, input: { name?: string; icon?: R5dctlFolderIcon | null; parent?: R5dctlFolderParent; before?: string | null }) =>
      this.request<R5dctlFolders>({ method: "PATCH", path: `/api/otti/folders/${encodeURIComponent(folderId)}`, body: input }),
    /** Deletes a folder and nothing in it: that moves to the folder around it, else to where it is without one. */
    delete: (folderId: string) => this.request<R5dctlFolders>({ method: "DELETE", path: `/api/otti/folders/${encodeURIComponent(folderId)}` }),
    /** Puts chats, by any of their sessions, and projects in a folder, or with null takes them out of theirs: at most
     * `FOLDER_PLACES_MAX` of each. */
    place: (folderId: string | null, input: { chats?: string[]; projects?: string[] }) =>
      this.request<R5dctlFolderMoved & R5dctlFolders>({ method: "PUT", path: "/api/otti/folders/places", body: { folderId, ...input } }),
  };

  /** The sections of the user's own sidebar, the same on every device. `today`: when the user's day began, for `today` in a
   * rule (ISO); without it, the day in UTC. */
  readonly sidebar = {
    get: (input: { today?: string } = {}) => this.request<R5dctlSidebar>({ method: "GET", path: "/api/otti/sidebar", query: { today: input.today } }),
    /** Keeps these sections in place of all there are; null: none. `from`: the ones the change was made of, as `sections`
     * answered them; when others were kept meanwhile, it is refused with 409 `sections_changed`. */
    save: (sections: R5dctlSidebarSectionsInput | null, input: { from?: R5dctlSidebarSectionsInput | null; today?: string } = {}) =>
      this.request<R5dctlSidebar>({ method: "PUT", path: "/api/otti/sidebar", query: { today: input.today }, body: { sections, from: input.from } }),
  };

  /** Work queues: each job wakes or starts a session when it's its turn; marking a job done hands the queue on. */
  readonly queues = {
    list: (filters: { queue?: string; finished?: number } = {}) =>
      this.request<{ queues: R5dctlQueue[]; sessions: R5dctlQueueSession[] }>({ method: "GET", path: "/api/otti/queues", query: { queue: filters.queue, finished: filters.finished === undefined ? undefined : String(filters.finished) } }),
    create: (input: { name: string; note?: string; ttlSeconds?: number }) =>
      this.request<R5dctlQueue>({ method: "POST", path: "/api/otti/queues", body: input }),
    update: (queue: string, input: { note?: string | null; ttlSeconds?: number }) =>
      this.request<R5dctlQueue>({ method: "PATCH", path: `/api/otti/queues/${encodeURIComponent(queue)}`, body: input }),
    delete: (queue: string) =>
      this.request<{ name: string; deleted: true; jobsDeleted: number }>({ method: "DELETE", path: `/api/otti/queues/${encodeURIComponent(queue)}` }),
    add: (queue: string, input: R5dctlQueueJobAddInput) =>
      this.request<{ job: R5dctlQueueJob; queue: R5dctlQueue }>({ method: "POST", path: `/api/otti/queues/${encodeURIComponent(queue)}/jobs`, body: input }),
    job: (queue: string, number: number) =>
      this.request<{ job: R5dctlQueueJob }>({ method: "GET", path: `/api/otti/queues/${encodeURIComponent(queue)}/jobs/${number}` }),
    done: (queue: string, number: number, input: { note?: string } = {}) =>
      this.request<{ job: R5dctlQueueJob; next: R5dctlQueueJob | null; waiting: number; alreadyDone: boolean }>({ method: "POST", path: `/api/otti/queues/${encodeURIComponent(queue)}/jobs/${number}/done`, body: input }),
    renew: (queue: string, number: number, input: { ttlSeconds?: number } = {}) =>
      this.request<{ job: R5dctlQueueJob }>({ method: "POST", path: `/api/otti/queues/${encodeURIComponent(queue)}/jobs/${number}/renew`, body: input }),
    move: (queue: string, number: number, placement: R5dctlQueuePlacement) =>
      this.request<{ job: R5dctlQueueJob; queue: R5dctlQueue }>({ method: "POST", path: `/api/otti/queues/${encodeURIComponent(queue)}/jobs/${number}/move`, body: { placement } }),
    remove: (queue: string, number: number, input: { reason?: string } = {}) =>
      this.request<{ job: R5dctlQueueJob }>({ method: "POST", path: `/api/otti/queues/${encodeURIComponent(queue)}/jobs/${number}/remove`, body: input }),
  };

  /** Git provider repositories the account is connected to (e.g. GitHub). */
  readonly gitProviders = {
    listRepositories: (provider: string) =>
      this.request<{ provider: string; candidates: R5dctlProviderRepository[] }>({
        method: "GET",
        path: `/api/user/git-providers/${encodeURIComponent(provider)}/repositories`,
      }),

    createRepository: (provider: string, input: { name: string; description?: string; visibility?: "private" | "public" }) =>
      this.request<{ provider: string; repository: R5dctlProviderRepository }>({
        method: "POST",
        path: `/api/user/git-providers/${encodeURIComponent(provider)}/repositories`,
        body: input,
      }),
  };

  /** The models the account's enabled providers offer, with their efforts; with a project (and branch), its default is marked. */
  readonly models = {
    list: (filters: { project?: string; branch?: string } = {}) =>
      this.request<R5dctlModelList>({ method: "GET", path: "/api/otti/models", query: filters }),
  };

  /** The skills a conversation can use: a session's, a project branch's (the primary branch without one), or the account's alone. */
  readonly skills = {
    list: (scope: { session?: string; project?: string; branch?: string } = {}) =>
      this.request<R5dctlSkillList>({ method: "GET", path: "/api/otti/skills", query: scope }),
  };

  /** The MCP servers a conversation can use: a session's, a project's conversations', or account workspace conversations'. */
  readonly mcpServers = {
    list: (scope: { session?: string; project?: string } = {}) =>
      this.request<R5dctlMcpServerList>({ method: "GET", path: "/api/otti/mcp-servers", query: scope }),
  };

  /** Conversation search: messages, tool calls and errors of the conversations you read, newest first. */
  search(input: R5dctlSearchInput) {
    return this.request<R5dctlSearchPage>({
      method: "GET",
      path: "/api/otti/search",
      query: {
        q: input.q,
        project: input.project,
        branch: input.branch,
        session: input.session,
        since: input.since,
        until: input.until,
        kind: input.kinds?.length ? input.kinds.join(",") : undefined,
        mine: input.mine ? "true" : undefined,
        from: input.from,
        subagents: input.subagents === false ? "false" : undefined,
        limit: input.limit?.toString(),
        cursor: input.cursor,
      },
    });
  }

  readonly claims = {
    acquire: (input: R5dctlSessionClaimAcquireInput) =>
      this.request<R5dctlSessionClaimAcquireResponse>({ method: "POST", path: "/api/otti/claims", body: input }),

    renew: (input: R5dctlSessionClaimRenewInput) =>
      this.request<R5dctlSessionClaimRenewResponse>({ method: "POST", path: "/api/otti/claims/renew", body: input }),

    release: (input: R5dctlSessionClaimReleaseInput) =>
      this.request<R5dctlSessionClaimReleaseResponse>({ method: "POST", path: "/api/otti/claims/release", body: input }),

    list: (input: R5dctlSessionClaimListInput = {}) =>
      this.request<R5dctlSessionClaimListResponse>({
        method: "GET",
        path: "/api/otti/claims",
        query: { sessionId: input.sessionId, topic: input.topic, projectId: input.scope?.projectId, branchName: input.scope?.branchName },
      }),
  };

  readonly checkouts = {
    path: (input: R5dctlCheckoutPathInput) =>
      this.request<R5dctlCheckoutPathResponse>({
        method: "GET",
        path: "/api/otti/checkout-path",
        query: { sessionId: input.sessionId, projectId: input.projectId, branchName: input.branchName },
      }),
  };

  readonly sessions = {
    children: (sessionId: string) =>
      this.request<R5dctlSessionListEntry[]>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/children`,
      }),

    /** Your sessions, the latest active first. `subagents: false` lists each chat once, by its main session and the latest
     * activity of any of its sessions; `folder: "none"` those chats that are in no folder. `since` and `until` take an ISO
     * time or a duration back from now (`12h`, `7d`, `2w`). */
    recent: (input: { limit?: number; worker?: string; project?: string; since?: string; until?: string; subagents?: boolean; folder?: "none" } = {}) =>
      this.request<R5dctlSessionDescription[]>({
        method: "GET",
        path: "/api/otti/sessions/recent",
        query: {
          limit: input.limit?.toString(),
          worker: input.worker || undefined,
          project: input.project,
          since: input.since,
          until: input.until,
          subagents: input.subagents === false ? "false" : undefined,
          folder: input.folder,
        },
      }),

    describe: (sessionId: string) =>
      this.request<R5dctlSessionDescription>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}`,
      }),

    update: (sessionId: string, input: R5dctlSessionUpdateInput) =>
      this.request<R5dctlSessionDescription>({
        method: "PUT",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}`,
        body: input,
      }),

    delete: (sessionId: string) =>
      this.request<{ success: boolean }>({
        method: "DELETE",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}`,
      }),

    /** Archives the session's conversation: your own at once when nothing of it is at work;
     * else only with `confirm`, which stops it first, and without it the answer is what would stop (nothing changed).
     * Someone else's, read through a team, is archived for you; with `team`, for that team (its admins and the
     * conversation's owner). */
    archive: (sessionId: string, input: { confirm?: boolean; team?: string } = {}) =>
      this.request<R5dctlSessionArchiveResult>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/archive`,
        body: { ...(input.confirm ? { confirm: true } : {}), ...(input.team ? { team: input.team } : {}) },
      }),

    /** Unarchives it: your own; someone else's for you; with `team`, for that team. */
    unarchive: (sessionId: string, input: { team?: string } = {}) =>
      this.request<R5dctlSessionUnarchiveResult>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/unarchive`,
        body: input.team ? { team: input.team } : {},
      }),

    /** The archived conversations, the newest archive first; a project's (slug or ID) with `project`: your own
     * (`sessions`) and teammates' archived for you, by your choice or by your teams (`teammates`). */
    archived: (input: { project?: string } = {}) =>
      this.request<{ sessions: R5dctlArchivedSession[]; total: number; teammates?: R5dctlArchivedTeammateSession[] }>({
        method: "GET",
        path: "/api/otti/sessions/archived",
        query: { project: input.project },
      }),

    /** The session's run status, and what a Stop and a continuation of it need (`choices`, R5dctlSessionChoices). */
    status: (sessionId: string) =>
      this.request<R5dctlSessionStatusResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/status`,
      }),

    events: (sessionId: string, input: { signal?: AbortSignal } = {}) => this.events(sessionId, input),

    conversation: (sessionId: string, input: R5dctlConversationRenderOptions = {}) =>
      this.request<R5dctlConversationResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/conversation`,
        query: {
          format: input.format,
          tools: input.includeTools === undefined ? undefined : input.includeTools ? "include" : "exclude",
          system: input.includeSystem === undefined ? undefined : input.includeSystem ? "include" : "exclude",
          items: input.items,
        },
      }),

    conversationOverview: (sessionId: string, input: { view?: R5dctlConversationOverviewView; tail?: number } = {}) =>
      this.request<R5dctlConversationOverviewResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/conversation/overview`,
        query: {
          view: input.view,
          tail: input.tail?.toString(),
        },
      }),

    inspectConversationNode: (sessionId: string, nodeId: string) =>
      this.request<R5dctlConversationNodeResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/conversation/nodes/${encodeURIComponent(nodeId)}`,
      }),

    lastConversationMessage: (sessionId: string) =>
      this.request<R5dctlConversationLastMessageResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/conversation/last`,
      }),

    inspectConversationWork: (
      sessionId: string,
      workId: string,
      input: { detail?: R5dctlConversationWorkDetail; calls?: string; polls?: R5dctlConversationWorkPolls } = {},
    ) =>
      this.request<R5dctlConversationWorkResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/conversation/work/${encodeURIComponent(workId)}`,
        query: {
          detail: input.detail,
          calls: input.calls,
          polls: input.polls,
        },
      }),

    /** Moves the conversation's head to a recorded node: only the transcript moves, and with `branch: "switch"` the
     * conversation's branch; files and commits never change. Where a move is a choice it says which: `subagents` for
     * the subagents started after that node that are still working or stopped (`stop`: the working ones stop quietly
     * and the stopped ones stay stopped; `continue`: they keep working or continue, and report when they finish),
     * `branch` when the conversation was on another branch at that node (`switch` back to it, or `stay`). One left open
     * is refused: 409 `continue_choice_required` (`R5dctlChoiceRefusal`). */
    moveConversationHead: (sessionId: string, nodeId: string, input: { subagents?: R5dctlSubagentChoice; branch?: R5dctlBranchChoice } = {}) =>
      this.request<R5dctlConversationHeadResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/conversation/head`,
        body: { nodeId, ...(input.subagents ? { subagents: input.subagents } : {}), ...(input.branch ? { branch: input.branch } : {}) },
      }),

    forkConversation: (sessionId: string, nodeId: string, input: { name?: string } = {}) =>
      this.request<R5dctlConversationForkResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/conversation/fork`,
        body: { nodeId, ...(input.name ? { name: input.name } : {}) },
      }),

    prompt: (
      sessionId: string,
      input: R5dctlInputWorker & {
        prompt: string;
        sender?: string;
        /** What the message asks of its recipient; omitted, it has no kind. */
        kind?: AgentMessageKind;
        /** Omitted keeps the session's current model and effort; a model ID selects it. */
        model?: string;
        /** Alone, the session's current model at this effort. */
        effort?: ModelEffort;
        /** Alone, the session's current model at this speed: `standard` turns `fast` off. */
        speed?: ModelSpeed;
        /** Alone, the session's current model with OpenAI's Daybreak or without it. */
        daybreak?: boolean;
        /** Needed only when two enabled providers offer the model's ID. */
        provider?: string;
        requestId: string;
        delivery?: R5dctlPromptDelivery;
        /** A session stopped together with other sessions: whether they continue too (`R5dctlGroupChoice`). Needed
         * while such a Stop holds it, else refused (409 `continue_choice_required`); omitted, nothing is chosen. */
        group?: R5dctlGroupChoice;
      },
    ) =>
      this.request<R5dctlSessionPromptResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/prompt`,
        body: input,
      }),

    /** Resumes a stopped session without a new message; `confirm` asserts that the user authorized it. `group` says
     * whether the sessions stopped together with it continue too, where that is a choice: `all` continues every one
     * (each resumes, goes back to waiting or back to idle, and the stop notices they left are removed; the answer's
     * `group` says which did what), `this` only this one. Left open, the resume is refused (409
     * `continue_choice_required`, `R5dctlChoiceRefusal`). */
    resume: (sessionId: string, input: { requestId: string; confirm: true; group?: R5dctlGroupChoice }) =>
      this.request<R5dctlSessionResumeResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/resume`,
        body: input,
      }),

    /** Stops the session's agent. `subagents` and `parent` say whether its working subagents stop too and whether the
     * agent that started it is told, where those are choices (`R5dctlSessionChoices.stop`): one left open is refused
     * (409 `stop_choice_required`, `R5dctlChoiceRefusal`), nothing stopped. Omitted, nothing is chosen. `reason`, the
     * user's words for the agent that started it, goes with its stop notice: a person's credential only, and never
     * with `parent: "quiet"`. */
    stop: (sessionId: string, input: { subagents?: R5dctlSubagentChoice; parent?: R5dctlParentChoice; reason?: string } = {}) =>
      this.request<R5dctlSessionStopResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/stop`,
        body: input,
      }),

    /** Asks the session to compact its context, with optional instructions
     * for the summary (`SessionCompactionReceipt`). A refusal answers 409
     * with one of `COMPACTION_REFUSAL_CODES`; a retry with the same
     * requestId answers what the first request did. */
    compact: (sessionId: string, input: { requestId: string; instructions?: string }) =>
      this.request<SessionCompactionReceipt>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/compact`,
        body: input,
      }),

    /** Detaches a subagent from the session that started it: it becomes a
     * top-level conversation whose turns and questions no longer reach that
     * session. A conversation that was never a subagent is refused (409
     * `not_a_subagent`); one detached already answers `changed: false`. */
    detach: (sessionId: string) =>
      this.request<R5dctlSessionDetachResponse>({
        method: "POST",
        path: `/api/sessions/${encodeURIComponent(sessionId)}/detach`,
        body: {},
      }),

    /** Rebinds a stopped session to another worker in the request: the switch, or 202 `queued` when a wait outlasted it. */
    setWorker: (sessionId: string, input: { worker: string; wait?: R5dctlOperationWait }) =>
      this.request<R5dctlSessionSetWorkerResponse | R5dctlOperationQueued>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/worker`,
        body: input,
      }),

    answerQuestions: (
      sessionId: string,
      input: R5dctlInputWorker & {
        answers: string[];
        model?: string;
        effort?: ModelEffort;
        speed?: ModelSpeed;
        daybreak?: boolean;
        provider?: string;
        requestId: string;
        /** As for `prompt`: whether the sessions stopped together with it continue too. */
        group?: R5dctlGroupChoice;
      },
    ) =>
      this.request<R5dctlSessionPromptResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/answer-questions`,
        body: input,
      }),

    answerEnvRequest: (
      sessionId: string,
      input: R5dctlInputWorker & {
        envs?: string[];
        additionalContext?: string;
        model?: string;
        effort?: ModelEffort;
        speed?: ModelSpeed;
        daybreak?: boolean;
        provider?: string;
        requestId: string;
        /** As for `prompt`: whether the sessions stopped together with it continue too. */
        group?: R5dctlGroupChoice;
      },
    ) =>
      this.request<R5dctlSessionPromptResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/answer-env-request`,
        body: input,
      }),

    /** Dismisses an open question or environment request without answering
     * it, as the chat's Dismiss does: the call `toolCallId` names, else
     * the newest open one. The `note` reaches the asking agent with the
     * dismissal. `quiet` closes it without telling the asking agent, which
     * then takes no note, choice of a model or group. A conversation with
     * no such open request is refused (409). `group` is as for `prompt`. */
    dismissRequest: (
      sessionId: string,
      input: R5dctlInputWorker & {
        toolCallId?: string;
        note?: string;
        quiet?: boolean;
        model?: string;
        effort?: ModelEffort;
        speed?: ModelSpeed;
        daybreak?: boolean;
        provider?: string;
        requestId: string;
        group?: R5dctlGroupChoice;
      },
    ) =>
      this.request<R5dctlSessionDismissResponse>({
        method: "POST",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/dismiss-request`,
        body: input,
      }),

    /** The session's questions and environment requests on its current
     * branch, oldest first, and what became of each: how an agent learns
     * that the user dismissed one quietly, which it is never told about. */
    requests: (sessionId: string) =>
      this.request<R5dctlSessionRequestsResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/requests`,
      }),

    /** The conversation's drafts, newest first: messages saved instead of sent, which the chat shows in its Drafts
     * banner (`R5dctlSessionDraft`). Only the conversation's owner reads them, with their own credential or an agent's. */
    drafts: (sessionId: string) =>
      this.request<R5dctlSessionDraftsResponse>({
        method: "GET",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/drafts`,
      }),

    /** Saves one of the conversation's drafts (`R5dctlSessionDraftSaveInput`): a new one, or a new revision of one.
     * Nothing runs: only a person sends a draft, from the chat, and it is then their message. An
     * agent replaces only the drafts it saved, and only until a person changes them. Refusals answer 409 with the
     * reason: such a replacement, a revision that moved, a conversation that holds as many drafts as it may, an `id`
     * already used for other content or already sent as a message. */
    saveDraft: (sessionId: string, input: R5dctlSessionDraftSaveInput) =>
      this.request<R5dctlSessionDraftSaveResponse>({
        method: "PUT",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/drafts`,
        body: input,
      }),

    /** Discards one of the conversation's drafts, whatever its revision; one that is gone already (sent or discarded)
     * answers `discarded: false`. An agent withdraws only the drafts it saved, and only until a person changes them:
     * other drafts are refused with 409. */
    discardDraft: (sessionId: string, draftId: string) =>
      this.request<R5dctlSessionDraftDiscardResponse>({
        method: "DELETE",
        path: `/api/otti/sessions/${encodeURIComponent(sessionId)}/drafts/${encodeURIComponent(draftId)}`,
      }),

    /** The tracker items a session works on, which r5d shows as badges on it.
     * An agent's own credential changes only its own session's. */
    workItems: {
      list: (sessionId: string) =>
        this.request<R5dctlSessionWorkItems>({ method: "GET", path: `/api/sessions/${encodeURIComponent(sessionId)}/work-items` }),
      /** Adds the item, or gives the session's item with its URL these attributes (`replaced`). At most 20 per session. */
      add: (sessionId: string, item: R5dctlWorkItemInput) =>
        this.request<R5dctlSessionWorkItems & { replaced: boolean }>({ method: "POST", path: `/api/sessions/${encodeURIComponent(sessionId)}/work-items`, body: item }),
      /** `removed`: false when the session had no item with this URL. */
      remove: (sessionId: string, url: string) =>
        this.request<R5dctlSessionWorkItems & { removed: boolean }>({ method: "DELETE", path: `/api/sessions/${encodeURIComponent(sessionId)}/work-items`, query: { url } }),
    },

    /** One of your conversations' recorded files (`r5dctl conversation files` and `file`): every record, newest
     * first, with whether its teammates may open it, and the recorded bytes of one, which an agent's credential reads too.
     * Someone else's conversation answers 404 `conversation_not_found`: read a teammate's on `teams.sessions.files`. */
    files: {
      list: (sessionId: string, input: { cursor?: string; limit?: number } = {}) =>
        this.request<R5dctlConversationFilesPage>({
          method: "GET",
          path: `/api/sessions/${encodeURIComponent(sessionId)}/files`,
          query: { cursor: input.cursor, limit: input.limit?.toString() },
        }),
      /** The recorded bytes, pinned to the record's SHA-256; a file nothing can serve now throws R5dctlApiError with its `code` (R5dctlConversationFileUnavailable). */
      read: (sessionId: string, target: R5dctlConversationFileTarget, input: { signal?: AbortSignal } = {}) =>
        this.readConversationFile(`/api/otti/sessions/${encodeURIComponent(sessionId)}/file`, target, input.signal),
    },

    /** One of your conversations published to the web: anyone with its link (`url`,
     * `<origin>/p/<id>`) reads it, with its subagents, read-only and without signing in, through `public.sessions.*`.
     * `get` reads its publication: its own, or that of a session above it that started it (`inherited`); `publish`
     * publishes it, its branch's code and Git with it where `code` is true (published already, it changes that alone);
     * `unpublish` ends its own publication (`unpublished`: false when it had none), after which its link answers as for
     * a conversation that doesn't exist. An agent's credential reads and unpublishes, as yours does, but never publishes
     * (403 `agent_publish_forbidden`). */
    publication: {
      get: (sessionId: string) =>
        this.request<R5dctlSessionPublication>({ method: "GET", path: `/api/sessions/${encodeURIComponent(sessionId)}/publication` }),
      publish: (sessionId: string, input: { code?: boolean } = {}) =>
        this.request<R5dctlSessionPublication>({ method: "POST", path: `/api/sessions/${encodeURIComponent(sessionId)}/publication`, body: input }),
      unpublish: (sessionId: string) =>
        this.request<R5dctlSessionPublication & { unpublished: boolean }>({ method: "DELETE", path: `/api/sessions/${encodeURIComponent(sessionId)}/publication` }),
    },
  };

  /** Read-only shares with a team, or with specific members of one. */
  readonly shares = {
    /** Shares a session, a branch or a project with a team the user is a member of; an existing share answers `created: false`. */
    create: (input: R5dctlShareCreateInput) => this.request<R5dctlShareCreateResponse>({ method: "POST", path: "/api/shares", body: input }),
    /** Shares a session with specific members of the user's teams instead of a whole team, all or none of them: one who
     * isn't in the team refuses with 404 `member_not_found`. The rest of the team doesn't read it. */
    createForMembers: ({ sessionId, ...body }: R5dctlShareWithMembersInput) =>
      this.request<R5dctlShareWithMembersResponse>({ method: "POST", path: `/api/sessions/${encodeURIComponent(sessionId)}/members`, body }),
    /** The shares that cover a session (`sessionId`), or those of a project and one of its branches. */
    list: (input: { sessionId: string } | { projectId: string; branchName?: string }) =>
      this.request<R5dctlShareList>({ method: "GET", path: "/api/shares", query: input }),
  };

  /**
   * What is shared with a team, for a team API key or a member's own
   * credentials. `team` is the team's slug or ID.
   */
  readonly teams = {
    /** The team, how the caller reads it, and `cursor`: the newest event, to follow the feed after. */
    get: (team: string) =>
      this.request<{ team: R5dctlTeamRef; access: "member" | "api_key"; cursor: string; links: { team: string } }>({
        method: "GET",
        path: `/api/v1/teams/${encodeURIComponent(team)}`,
      }),

    /** The member's own choice of the team's projects in their sidebar: every project shows until they hide it, also
     * one shared with the team later. A hidden project's teammates' sessions are out of their sidebar's list (the team
     * page, session lists, links and mentions don't change). `set` shows or hides the projects it names, by key. Only
     * the member reads or sets it, with their own credentials; a team API key can't. */
    sidebar: {
      get: (team: string) => this.request<R5dctlTeamSidebar>({ method: "GET", path: `/api/teams/${encodeURIComponent(team)}/sidebar` }),
      set: (team: string, projects: ReadonlyArray<{ key: string; shown: boolean }>) =>
        this.request<R5dctlTeamSidebar>({ method: "PUT", path: `/api/teams/${encodeURIComponent(team)}/sidebar`, body: { projects } }),
    },

    sessions: {
      /** Shared sessions, newest activity first, with their status and links. */
      list: (team: string, filters: R5dctlTeamListFilters = {}) =>
        this.request<{ team: R5dctlTeamRef; cursor: string; sessions: R5dctlTeamSession[] }>({
          method: "GET",
          path: `/api/v1/teams/${encodeURIComponent(team)}/sessions`,
          query: teamFilterQuery(filters),
        }),

      /** One shared session with its subagents and its branch's pull request. */
      get: (team: string, sessionId: string) =>
        this.request<{ team: R5dctlTeamRef; session: R5dctlTeamSession; subagents: R5dctlTeamSession[]; reviewRequest: R5dctlTeamReviewRequest | null }>({
          method: "GET",
          path: `/api/v1/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}`,
        }),

      /** The conversation overview, for summaries: `skeleton` (the default) lists turns and agent work without tool output. */
      overview: (team: string, sessionId: string, input: { view?: R5dctlConversationOverviewView; tail?: number } = {}) =>
        this.request<R5dctlConversationOverviewResponse>({
          method: "GET",
          path: `/api/v1/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/overview`,
          query: { view: input.view, tail: input.tail?.toString() },
        }),

      /** Through which of your teams you read another member's session, nearest share first, and whose it is. One you
       * read through none of them throws R5dctlApiError 404 `conversation_not_found`; a team API key reads through its team. */
      find: (sessionId: string) =>
        this.request<{ session: R5dctlSharedSession }>({
          method: "GET",
          path: `/api/team-sessions/${encodeURIComponent(sessionId)}`,
        }),

      /** The reads of `sessions.*` for a shared session, in the same format, read through `team`: `r5dctl
       * conversation overview` (`standard`, the default, or `skeleton`), `--last`, `inspect-node` and `inspect-work`. A
       * shell run's outcome comes from the conversation only: the owner's workers are never asked. */
      conversationOverview: (team: string, sessionId: string, input: { view?: R5dctlConversationOverviewView; tail?: number } = {}) =>
        this.request<R5dctlConversationOverviewResponse>({
          method: "GET",
          path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/conversation/overview`,
          query: { view: input.view, tail: input.tail?.toString() },
        }),

      /** `r5dctl conversation <id>`: the transcript as the agent's model saw it, its tools and system prompt when asked. */
      conversation: (team: string, sessionId: string, input: R5dctlConversationRenderOptions = {}) =>
        this.request<R5dctlConversationResponse>({
          method: "GET",
          path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/conversation`,
          query: {
            format: input.format,
            tools: input.includeTools === undefined ? undefined : input.includeTools ? "include" : "exclude",
            system: input.includeSystem === undefined ? undefined : input.includeSystem ? "include" : "exclude",
            items: input.items,
          },
        }),

      /** Its run status as `sessions.status` gives it, without the owner's worker. */
      status: (team: string, sessionId: string) =>
        this.request<R5dctlSessionStatusResponse>({
          method: "GET",
          path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/status`,
        }),

      /** Its live stream: the same snapshots as `sessions.events` (`r5dctl conversation -f`). */
      events: (team: string, sessionId: string, input: { signal?: AbortSignal } = {}) =>
        this.sessionEventStream(`/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/events`, input),

      /** `r5dctl sessions children`: its direct subagents the team reads. */
      children: (team: string, sessionId: string) =>
        this.request<R5dctlSessionListEntry[]>({
          method: "GET",
          path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/children`,
        }),

      lastConversationMessage: (team: string, sessionId: string) =>
        this.request<R5dctlConversationLastMessageResponse>({
          method: "GET",
          path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/conversation/last`,
        }),

      inspectConversationNode: (team: string, sessionId: string, nodeId: string) =>
        this.request<R5dctlConversationNodeResponse>({
          method: "GET",
          path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/conversation/nodes/${encodeURIComponent(nodeId)}`,
        }),

      inspectConversationWork: (
        team: string,
        sessionId: string,
        workId: string,
        input: { detail?: R5dctlConversationWorkDetail; calls?: string; polls?: R5dctlConversationWorkPolls } = {},
      ) =>
        this.request<R5dctlConversationWorkResponse>({
          method: "GET",
          path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/conversation/work/${encodeURIComponent(workId)}`,
          query: { detail: input.detail, calls: input.calls, polls: input.polls },
        }),

      /** A shared session's recorded files: only those its teammates may open, newest first, and the recorded
       * bytes of one, as `sessions.files` reads one's own; a team API key reads them too. */
      files: {
        list: (team: string, sessionId: string, input: { cursor?: string; limit?: number } = {}) =>
          this.request<R5dctlConversationFilesPage>({
            method: "GET",
            path: `/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/files`,
            query: { cursor: input.cursor, limit: input.limit?.toString() },
          }),
        read: (team: string, sessionId: string, target: R5dctlConversationFileTarget, input: { signal?: AbortSignal } = {}) =>
          this.readConversationFile(`/api/teams/${encodeURIComponent(team)}/sessions/${encodeURIComponent(sessionId)}/file`, target, input.signal),
      },
    },

    branches: {
      /** Shared branches (by repository and branch name, across members' projects), with their sessions and pull request. */
      list: (team: string, filters: R5dctlTeamListFilters = {}) =>
        this.request<{ team: R5dctlTeamRef; cursor: string; branches: R5dctlTeamBranch[] }>({
          method: "GET",
          path: `/api/v1/teams/${encodeURIComponent(team)}/branches`,
          query: teamFilterQuery(filters),
        }),
    },

    events: {
      /** Events after `after`, oldest first; without events, waits up to `wait` seconds (at most 30) for one. */
      list: (team: string, input: { after?: string; wait?: number; limit?: number; signal?: AbortSignal } = {}) =>
        this.request<R5dctlTeamEventsPage>({
          method: "GET",
          path: `/api/v1/teams/${encodeURIComponent(team)}/events`,
          query: { after: input.after, wait: input.wait?.toString(), limit: input.limit?.toString() },
          signal: input.signal,
        }),

      /** Every event after `after`, as it happens. Resume after a failure with `after: String(lastEvent.sequence)`;
       * after R5dctlTeamEventsTruncatedError, list the sessions again and follow from the list's `cursor`. */
      follow: (team: string, input: { after?: string; wait?: number; signal?: AbortSignal } = {}) => this.followTeamEvents(team, input),
    },
  };

  /**
   * Conversations published to the web, as anyone with the link reads them, signed in or
   * not: these requests carry no credential, so a client without one reads them too. A publication shows what a team
   * member sees, except its owner's instructions: the reads of `teams.sessions.*`, in the same format, the tool
   * definitions included.
   * A conversation that isn't published (or was unpublished, or doesn't exist) answers 404 `conversation_not_found`;
   * too many reads from one address answer 429 `rate_limited`.
   */
  readonly public = {
    sessions: {
      /** Its page's head: the session and whose it is, the publication that publishes it, and its parent and direct
       * subagents a publication covers. */
      info: (sessionId: string) =>
        this.request<R5dctlPublicSessionInfo>({ method: "GET", path: `${publicSessionApiPath(sessionId)}/info`, auth: "none" }),

      /** `r5dctl conversation <id>`: the transcript as the agent's model saw it, its tool definitions when asked
       * (`includeTools`). `includeSystem` gives a line that says that its system prompt isn't shown. */
      conversation: (sessionId: string, input: R5dctlConversationRenderOptions = {}) =>
        this.request<R5dctlConversationResponse>({
          method: "GET",
          path: `${publicSessionApiPath(sessionId)}/conversation`,
          auth: "none",
          query: {
            format: input.format,
            tools: input.includeTools === undefined ? undefined : input.includeTools ? "include" : "exclude",
            system: input.includeSystem === undefined ? undefined : input.includeSystem ? "include" : "exclude",
            items: input.items,
          },
        }),

      /** `r5dctl conversation overview`: `standard` (the default) or `skeleton`. */
      conversationOverview: (sessionId: string, input: { view?: R5dctlConversationOverviewView; tail?: number } = {}) =>
        this.request<R5dctlConversationOverviewResponse>({
          method: "GET",
          path: `${publicSessionApiPath(sessionId)}/conversation/overview`,
          auth: "none",
          query: { view: input.view, tail: input.tail?.toString() },
        }),

      /** Its run status as `sessions.status` gives it, without its branch or worker. */
      status: (sessionId: string) =>
        this.request<R5dctlSessionStatusResponse>({ method: "GET", path: `${publicSessionApiPath(sessionId)}/status`, auth: "none" }),

      /** Its live stream: the same snapshots as `sessions.events` (`r5dctl conversation -f`). */
      events: (sessionId: string, input: { signal?: AbortSignal } = {}) =>
        this.sessionEventStream(`${publicSessionApiPath(sessionId)}/events`, { ...input, auth: "none" }),

      /** `r5dctl sessions children`: its direct subagents, which its publication covers, each with its owner and its
       * page (`published`). */
      children: (sessionId: string) =>
        this.request<R5dctlSessionListEntry[]>({ method: "GET", path: `${publicSessionApiPath(sessionId)}/children`, auth: "none" }),

      lastConversationMessage: (sessionId: string) =>
        this.request<R5dctlConversationLastMessageResponse>({ method: "GET", path: `${publicSessionApiPath(sessionId)}/conversation/last`, auth: "none" }),

      inspectConversationNode: (sessionId: string, nodeId: string) =>
        this.request<R5dctlConversationNodeResponse>({
          method: "GET",
          path: `${publicSessionApiPath(sessionId)}/conversation/nodes/${encodeURIComponent(nodeId)}`,
          auth: "none",
        }),

      /** A shell run's outcome comes from the conversation only: its owner's workers are never asked. */
      inspectConversationWork: (
        sessionId: string,
        workId: string,
        input: { detail?: R5dctlConversationWorkDetail; calls?: string; polls?: R5dctlConversationWorkPolls } = {},
      ) =>
        this.request<R5dctlConversationWorkResponse>({
          method: "GET",
          path: `${publicSessionApiPath(sessionId)}/conversation/work/${encodeURIComponent(workId)}`,
          auth: "none",
          query: { detail: input.detail, calls: input.calls, polls: input.polls },
        }),

      /** Its recorded files that anyone may open, newest first, and the recorded bytes of one, as `teams.sessions.files`
       * reads a shared session's. */
      files: {
        list: (sessionId: string, input: { cursor?: string; limit?: number } = {}) =>
          this.request<R5dctlConversationFilesPage>({
            method: "GET",
            path: `${publicSessionApiPath(sessionId)}/files`,
            auth: "none",
            query: { cursor: input.cursor, limit: input.limit?.toString() },
          }),
        read: (sessionId: string, target: R5dctlConversationFileTarget, input: { signal?: AbortSignal } = {}) =>
          this.readConversationFile(`${publicSessionApiPath(sessionId)}/file`, target, input.signal, "none"),
      },
    },
  };
}

/** The base path of a published conversation's reads. */
function publicSessionApiPath(sessionId: string): string {
  return `/api/public/sessions/${encodeURIComponent(sessionId)}`;
}

function teamFilterQuery(filters: R5dctlTeamListFilters): Record<string, string | undefined> {
  const status = typeof filters.status === "string" ? filters.status : filters.status?.join(",");
  return { remote: filters.remote, branch: filters.branch, workItem: filters.workItem, status: status || undefined };
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/** The file name a Content-Disposition names (RFC 6266): `filename*=UTF-8''…`, else `filename="…"`; null for none. */
function contentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const extended = /(?:^|;)\s*filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (extended) {
    try {
      return decodeURIComponent(extended[1]!.trim()) || null;
    } catch {
      return null;
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/.exec(header);
  const name = plain ? (plain[1] !== undefined ? plain[1].replace(/\\(.)/g, "$1") : plain[2]!.trim()) : "";
  return name || null;
}

export * from "./runtime/index";
export * from "./product";
export * from "./team-webhooks";
export * from "./model-efforts";
export * from "./model-options";
export * from "./credential-scopes";
export * from "./credential-uses";
export * from "./branch-names";
export * from "./message-length";
export * from "./message-sender";
export * from "./message-kind";
export * from "./context-compaction";
export * from "./session-links";
export * from "./approvals";
export * from "./folders";
