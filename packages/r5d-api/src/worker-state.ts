import { z } from "zod";

/** The oldest Git a worker supports: Git 2.42, whose `git ls-files
 * --format=%(objectsize)` the workspace sync engine lists each checkout's
 * index with. The worker checks its Git against it (r5d-worker's
 * git-version.ts), and the web app's requirement texts name it
 * (`WORKER_MINIMUM_GIT_TEXT`: Settings → Workers, onboarding). */
export const WORKER_MINIMUM_GIT: { readonly major: number; readonly minor: number; readonly patch: number } = { major: 2, minor: 42, patch: 0 };
/** WORKER_MINIMUM_GIT as people read it: "2.42". */
export const WORKER_MINIMUM_GIT_TEXT = `${WORKER_MINIMUM_GIT.major}.${WORKER_MINIMUM_GIT.minor}${WORKER_MINIMUM_GIT.patch ? `.${WORKER_MINIMUM_GIT.patch}` : ""}`;
/** The oldest Bun a worker runs on: Bun 1.4, the release line workers are
 * built and tested with. On Bun 1.3, `end()` on a Unix socket also closes
 * the socket's reading side, which cost every history fetch over Git's
 * protocol its answer. A worker on an older Bun reports
 * a failed start that names its Bun (r5d-worker's bun-version.ts), and the web
 * app's requirement texts name it (`WORKER_MINIMUM_BUN_TEXT`: the Add worker
 * dialog, the setup briefing). */
export const WORKER_MINIMUM_BUN: { readonly major: number; readonly minor: number; readonly patch: number } = { major: 1, minor: 4, patch: 0 };
/** WORKER_MINIMUM_BUN as people read it: "1.4". */
export const WORKER_MINIMUM_BUN_TEXT = `${WORKER_MINIMUM_BUN.major}.${WORKER_MINIMUM_BUN.minor}${WORKER_MINIMUM_BUN.patch ? `.${WORKER_MINIMUM_BUN.patch}` : ""}`;

const Id = z.string().min(1).max(512);
/** Refused checkouts one publication report names; the rest are counted. */
export const WORKER_PUBLICATION_MAX_CHECKOUTS = 100;
const timestamp = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)));
/** What a worker on the workspace sync engine reports of its copy of the
 * workspace, only to a server that announced the engine (its poll answers
 * carry `workspace`): the sequence of the snapshot it last integrated,
 * whether its copy is complete (its first cycle has integrated a snapshot),
 * and the open problem's kind while it is stopped. The server uses it for
 * switch preconditions and status. The rest is for `r5dctl workspace status`:
 * what stopped it, the newest snapshot the worker knows of, the changed paths
 * waiting to be taken, its last publication, its watcher, and the last
 * cycle's failure. */
const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** A Linux worker's watcher past its limit: the subtrees of synchronized
 * directories it leaves unwatched (scanned instead), and the most directories
 * it watches. `source`: `half` (half of the machine's
 * `fs.inotify.max_user_watches`), `setting` (`OTTI_WORKSPACE_WATCH_LIMIT`),
 * `unknown` (that setting could not be read: 4,096) or `exhausted` (inotify
 * refused a watch for want of watches, `code`, when it held `limit`). */
const WatcherUnwatched = z
  .object({
    subtrees: count,
    limit: count,
    source: z.enum(["half", "setting", "unknown", "exhausted"]),
    maxUserWatches: count.nullable(),
    code: z.string().max(40).optional(),
  })
  .strict();
/** The stat scans that stand in for watching: of the subtrees the watcher
 * leaves unwatched, or of the whole workspace without a watcher. When the
 * next one is due, and the last one: when it ended, how long it took, and the
 * directories and files beneath what it scanned (null when it could not count
 * them apart). */
const WatcherScans = z
  .object({
    next: timestamp.nullable(),
    last: z.object({ at: timestamp, seconds: z.number().nonnegative().max(1e7), directories: count.nullable(), files: count.nullable() }).strict().nullable(),
  })
  .strict();
/** A checkout kept for a restore of the server's database that a worker
 * moved aside (`WorkerWorkspaceReport`'s `keptAside`). */
export const KeptAsideReport = z
  .object({ directory: z.string().max(4096), checkout: z.string().max(4096), commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/).nullable(), since: timestamp, otherProject: z.literal(true).optional() })
  .strict();
/** Fields of `WorkerWorkspaceReport` that servers before them refuse, with the whole poll that brings them: a worker
 * whose server went back to such a release sends its report again without them. */
export const WORKER_REPORT_NEW_FIELDS = ["unheldNames", "heldFiles", "waitingCheckouts"] as const;
export const WorkerWorkspaceReport = z
  .object({
    baseSequence: sequence,
    hydrated: z.boolean(),
    stopped: z.enum(["sync_conflict", "large_diff", "unsafe_content"]).nullable(),
    stop: z.object({ code: z.string().max(100), message: z.string().max(600), since: timestamp, incidentId: z.string().max(200).nullable() }).strict().nullable().optional(),
    currentSequence: sequence.optional(),
    dirty: z.object({ paths: z.number().int().nonnegative(), scans: z.number().int().nonnegative() }).strict().optional(),
    lastPublish: z.object({ sequence, at: timestamp }).strict().nullable().optional(),
    /** Its watcher: the mode, the directories it watches, why it stopped;
     * past a Linux watcher's limit, what it leaves unwatched; and the scans
     * that stand in for watching. The last two only where they apply. */
    watcher: z
      .object({
        mode: z.enum(["directories", "recursive", "none"]),
        directories: count,
        error: z.string().max(600).nullable(),
        unwatched: WatcherUnwatched.optional(),
        scans: WatcherScans.optional(),
      })
      .strict()
      .optional(),
    lastError: z.object({ code: z.string().max(100), message: z.string().max(600), at: timestamp }).strict().nullable().optional(),
    /** Tracked files over the file limit, per checkout: never synchronized,
     * each worker has them from its own Git checkout (`missing`: not on its
     * disk, not restored). */
    oversized: z.array(z.object({ checkout: z.string().max(4096), files: z.number().int().nonnegative(), paths: z.array(z.string().max(4096)).max(10), missing: z.number().int().nonnegative() }).strict()).max(50).optional(),
    /** Git LFS pointers this worker holds in tracked files' places, per
     * checkout (those over the file limit too): neither published from this
     * worker nor written over. `gitLfs`: whether its Git runs Git LFS. Where
     * it does not, its Git checks pointers out (until git-lfs is installed and
     * `git lfs pull` ran); where it does, Git LFS did not download them (no
     * credentials for their server, a skipped download: `git lfs pull`). */
    lfsPointers: z.array(z.object({ checkout: z.string().max(4096), files: z.number().int().nonnegative(), paths: z.array(z.string().max(4096)).max(10), gitLfs: z.boolean() }).strict()).max(50).optional(),
    /** Checkouts whose `git check-attr` fails: since when, why (with what to
     * do), and the files held back (neither published from this worker nor
     * written here) until it works again: those that may be Git LFS files
     * (an lfs pattern of their attributes could match them, or they were
     * when it last worked), or all of them (`allFiles`: that could not be
     * judged either). */
    lfsAttributesUnknown: z.array(z.object({ checkout: z.string().max(4096), since: z.string().max(64), error: z.string().max(600), allFiles: z.boolean(), files: z.number().int().nonnegative(), paths: z.array(z.string().max(4096)).max(10) }).strict()).max(50).optional(),
    /** Files a history step stopped tracking that this worker changed since
     * its Git wrote them, over the file limit, per checkout: kept as local
     * files, never synchronized, never a stop. */
    localFiles: z.array(z.object({ checkout: z.string().max(4096), files: z.number().int().nonnegative(), paths: z.array(z.string().max(4096)).max(10) }).strict()).max(50).optional(),
    /** On a case-insensitive file system: names of one directory that differ
     * only in case (other workers hold them all), the one this worker holds
     * (null: none yet), the others never written, deleted or published here. */
    caseCollisions: z.array(z.object({ directory: z.string().max(4096), names: z.array(z.string().max(255)).max(10), held: z.string().max(255).nullable() }).strict()).max(50).optional(),
    /** Windows: paths whose name its file systems can't hold (`a:b`, `nul`):
     * never written, deleted or published by this worker, with everything
     * beneath them. How many there are, and the first of them. Only when there
     * are some, as `heldFiles`: an older server's strict schema knows neither. */
    unheldNames: z.object({ count: z.number().int().nonnegative(), paths: z.array(z.string().max(4096)).max(20) }).strict().optional(),
    /** Windows: files other programs have open, or a virus scanner blocks,
     * that the last cycle could not read, replace or delete. They keep what
     * they hold, and every cycle tries them again. */
    heldFiles: z.object({ count: z.number().int().nonnegative(), paths: z.array(z.string().max(4096)).max(20) }).strict().optional(),
    /** Checkouts whose directory this worker can't move (a renamed project's,
     * `to`) or delete (a deleted branch's, null) yet, since a command or, on
     * Windows, another program uses it, or for another reason, such as a
     * folder in its place (`message`, the log's words), and those whose folder
     * somebody moves or deletes there (`leaving`). They are not synchronized
     * meanwhile. Only when there are some, as the two above. */
    waitingCheckouts: z.array(z.object({ directory: z.string().max(4096), to: z.string().max(4096).nullable(), unheld: z.literal(true).optional(), leaving: z.literal(true).optional(), message: z.string().max(20_000).optional() }).strict()).max(50).optional(),
    /** Checkouts of branches a restore of the server's database lost
     * that this worker moved aside when their branch was created again under
     * the same name, never synchronized: where each is
     * (`projects/<slug>/.kept-after-restore/<branch>`), the branch's directory
     * it came from (`checkout`, the new branch's now), the commit its commits
     * end at (null: it holds none), since when, and `otherProject` when the
     * branch was made again in another project (one made again under the
     * same slug), whose checkout has another repository. Only when there are
     * some: an older server's strict schema knows no such field. */
    keptAside: z.array(KeptAsideReport).max(50).optional(),
    /** This worker's Git is older than the worker supports (`version`, and
     * the `minimum`, such as "2.39.3" and "2.42"): it synchronizes, but does
     * not handle tracked files over the file limit or Git LFS pointers.
     * Absent when its Git will do. */
    gitTooOld: z.object({ version: z.string().max(40), minimum: z.string().max(40) }).strict().optional(),
  })
  .strict();
export type WorkerWorkspaceReport = z.infer<typeof WorkerWorkspaceReport>;
/** Current observations only. File inventories, output and historical tool
 * bodies never enter this projection. The envelope is replaced, never appended. */
export const WorkerStateSnapshot = z
  .object({
    workbenches: z
      .array(
        z
          .object({
            id: Id,
            sessionId: Id,
            repositoryId: Id,
            branch: z.string().max(512),
            rootProfile: z.enum(["account", "project"]),
            cwd: z.string().max(4096),
            initialized: z.boolean(),
            head: z.string().max(64).nullable(),
            blocked: z
              .object({
                code: z.string().max(200),
                message: z.string().max(65536),
                operationId: Id.optional(),
                commit: z.string().max(64).optional(),
              })
              .nullable(),
          })
          .strict(),
      )
      .max(10000),
    processes: z
      .array(
        z
          .object({
            operationId: Id,
            sessionId: Id,
            workbenchId: Id,
            state: z.enum(["accepted", "running", "completed", "cancelled", "unknown"]),
            argv: z.array(z.string().max(4096)).max(128),
            commandTruncated: z.boolean(),
            cwd: z.string().max(4096),
            startedAt: timestamp,
            updatedAt: timestamp,
            completedAt: timestamp.optional(),
            pid: z.number().int().nullable(),
            pty: z.boolean(),
            exitCode: z.number().int().nullable(),
            // How the run ended, as its receipt says: node-pty reports a
            // signalled terminal with exit code 0, so the code alone misleads.
            signal: z.string().max(32).nullable().optional(),
            reason: z.string().max(100).nullable().optional(),
            stdoutBytes: z.number().int().nonnegative(),
            stderrBytes: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(10000),
    workspace: WorkerWorkspaceReport.optional(),
  })
  .strict();
export const WorkerStateReport = z
  .object({
    bootId: Id,
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    snapshot: WorkerStateSnapshot,
  })
  .strict();
export type WorkerStateSnapshot = z.infer<typeof WorkerStateSnapshot>;
export const WORKER_STATE_INTERVAL_MS = 2000;
export const WORKER_STATE_STALE_MS = 15000;
export const WORKER_STATE_MAX_BYTES = 8_000_000;

/** A refusal the worker's workspace cycles or checkout history runs keep
 * meeting: its code (an untyped failure adds a bounded diagnostic), and when
 * the unbroken run of cycles that met it began. */
const PublicationProblem = z
  .object({
    code: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
    detail: z.string().max(300).optional(),
    since: timestamp,
  })
  .strict();
/** What a worker's workspace cycles and checkout history steps could not
 * publish, reported in its poll metadata under
 * `WORKER_PUBLICATION_METADATA_KEY`: the
 * metadata is free-form, so a server that predates the report keeps it
 * without refusing the poll. It describes the latest completed cycle, never a
 * log of them. Transient refusals appear only once they persist. */
export const WorkerPublicationState = z
  .object({
    /** The worker process the report belongs to: a report kept from an
     * earlier process (registration merges metadata) is not current. */
    bootId: Id,
    /** When the latest completed cycle finished. */
    checkedAt: timestamp,
    /** The account workspace's files: the workspace sync engine's cycle. */
    workspace: PublicationProblem.nullable(),
    /** Checkouts whose own history the cycle could not publish, longest-failing first. */
    checkouts: z.array(PublicationProblem.extend({ workbenchId: Id }).strict()).max(WORKER_PUBLICATION_MAX_CHECKOUTS),
    /** Refused checkouts beyond the bound. */
    omitted: z.number().int().nonnegative(),
    /** While a worker still compares its checkouts' files with what it knew
     * before its start: since when, how many it holds, and how many it is
     * through with. The others neither send nor take in changes yet. */
    firstLook: z.object({ startedAt: timestamp, checkouts: z.number().int().nonnegative(), looked: z.number().int().nonnegative() }).strict().optional(),
  })
  .strict();
export type WorkerPublicationState = z.infer<typeof WorkerPublicationState>;
export const WORKER_PUBLICATION_METADATA_KEY = "publication";
/** A worker that reports `WorkerPublicationState` advertises this capability,
 * so a missing report means no cycle has completed yet, not an older worker. */
export const WORKER_PUBLICATION_CAPABILITY = "publicationState";

/** A worker that runs the workspace sync engine advertises this capability.
 * The server's poll answer then carries `workspace`
 * (`WorkerWorkspaceAnnouncement`), and the worker reports
 * `workerState.workspace` (`WorkerWorkspaceReport`). */
export const WORKER_WORKSPACE_SNAPSHOTS_CAPABILITY = "workspaceSnapshots";
/** A worker that uses no account Git repository: it sends only the storage
 * requests and fields storage keeps once the account Git repositories (the
 * old workspace engine's) are gone. The storage release that removes them
 * requires it. */
export const WORKER_WORKSPACE_SNAPSHOTS_ONLY_CAPABILITY = "workspaceSnapshotsOnly";
/** The poll (and registration) answer's `workspace`: the current snapshot's
 * sequence (0 before the account's first write), and a counter of
 * changes to what the checkout inventory lists (branches created or deleted,
 * projects renamed or deleted, heads published), opaque to the worker. Not
 * strict: a field a newer server adds never keeps a worker from switching. */
export const WorkerWorkspaceAnnouncement = z.object({
  sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  inventoryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type WorkerWorkspaceAnnouncement = z.infer<typeof WorkerWorkspaceAnnouncement>;

/** A worker that keeps a checkout of every live branch advertises this
 * capability. It reads the checkout inventory the server keeps for it (the
 * relay's `inventory` route: every live branch as the workbench it checks
 * out, with the branch heads storage holds), installs the checkouts it lacks
 * in the background, and synchronizes project history through the relay's
 * `history` storage scope: shallow, blobless partial clones over Git's own
 * protocol, published last-writer-wins from whichever worker made the
 * commits. The copies a branch's move to another worker used to leave
 * behind no longer exist: every worker keeps every checkout. */
export const WORKER_CHECKOUT_INVENTORY_CAPABILITY = "checkoutInventory";
/** A worker that tells a branch head a restore of the server's database took
 * back from one another worker rewound advertises this capability: its
 * checkout inventory then carries `restore`, the newest restore's opaque label,
 * read with the heads. */
export const WORKER_RESTORE_LABEL_CAPABILITY = "restoreLabel";
/** Live branches one inventory lists, newest first; the rest are counted. */
export const WORKER_CHECKOUT_INVENTORY_LIMIT = 2000;
const Oid = z.string().regex(/^[0-9a-f]{40}$/);
/** The checkout inventory the relay's `inventory` route answers a worker that
 * advertises `checkoutInventory`: every live branch of the account's
 * projects as the workbench descriptor a conversation's request would name
 * on that worker (the branch's own workspace row for it as `sessionId`), and
 * the branch heads storage holds, read after `headsRevision` was taken. */
export const WorkerCheckoutInventory = z
  .object({
    branches: z
      .array(
        z
          .object({
            workbench: z
              .object({
                id: Id,
                sessionId: Id,
                repositoryId: Id,
                branch: z.string().max(512),
                rootProfile: z.literal("project"),
                slug: z.string().max(100),
                remoteUrl: z.string().max(2048).optional(),
                baseCommitHash: Oid.optional(),
              })
              .strict(),
            /** The branch row's id: the snapshot's `checkouts` name branches
             * by it (workspace sync engine). Absent from a server before it. */
            branchId: Id.optional(),
            /** The branch it was created from, whose merge base a shallow
             * checkout keeps; null for an imported or fetched branch. */
            sourceBranch: z.string().max(512).nullable(),
            createdAt: timestamp,
          })
          .strict(),
      )
      .max(WORKER_CHECKOUT_INVENTORY_LIMIT),
    /** Live branches beyond the bound. */
    omitted: z.number().int().nonnegative(),
    /** Whether storage serves project history over Git's protocol
     * (`storage-git-protocol-v1`). Only then does a worker install every
     * checkout: through the bundle path each would cost whole-project downloads. */
    gitProtocol: z.boolean(),
    /** Each project's branch heads as storage holds them, or null when they
     * could not be read (a foundation without the capability). A worker reads
     * them with `checkoutInventoryHeads`, not from the parsed value. */
    heads: z.record(Id, z.record(z.string().max(512), Oid)).nullable(),
    headsRevision: z.string().max(64).nullable(),
    /** The newest restore of the server's database as an opaque label
     * (`restoreLabel`), null before any; read with the heads, so a head a
     * restore took back comes with the restore that did it. Only for a worker
     * that advertises `restoreLabel`. */
    restore: z.string().max(64).nullable().optional(),
  })
  .strict();
export type WorkerCheckoutInventory = z.infer<typeof WorkerCheckoutInventory>;
/** The inventory's `heads`, read from its raw answer into records without a
 * prototype and checked as the schema checks them. A branch may be named
 * `__proto__` (Git and GitHub allow it), and the schema's record skips that key
 * as it parses, so a worker that took the parsed value's heads would lack that
 * branch's head. Throws on an entry the schema would refuse; null when the
 * inventory has no heads. */
export function checkoutInventoryHeads(raw: unknown): Record<string, Record<string, string>> | null {
  const heads = raw && typeof raw === "object" ? (raw as { heads?: unknown }).heads : null;
  if (heads === null || heads === undefined) return null;
  const invalid = () => new Error("The checkout inventory's heads are not valid");
  if (typeof heads !== "object" || Array.isArray(heads)) throw invalid();
  return Object.fromEntries(Object.entries(heads).map(([repositoryId, branches]) => {
    if (!Id.safeParse(repositoryId).success || !branches || typeof branches !== "object" || Array.isArray(branches)) throw invalid();
    const record = Object.create(null) as Record<string, string>;
    for (const [branch, head] of Object.entries(branches)) {
      if (branch.length > 512 || !Oid.safeParse(head).success) throw invalid();
      record[branch] = head as string;
    }
    return [repositoryId, record];
  }));
}
/** A worker that takes `{method:"publish", id, history:true}` advertises this
 * capability: an identified publication of a project checkout's own
 * history alone, without a whole workspace cycle. A backend sync publishes
 * the workspace with its first checkout and the rest of its checkouts this
 * way. */
export const WORKER_HISTORY_PUBLICATION_CAPABILITY = "historyPublication";
/** A worker whose publication refusals carry their evidence (the paths, the
 * rule each breaks, the size accounting) and that runs the publisher's rules
 * read-only on request (`publicationCheck`) advertises this capability. */
export const WORKER_REMEDIATION_EVIDENCE_CAPABILITY = "remediationEvidence";
/** The relay's refusal of a checkout's history request scoped to a branch
 * incarnation that no longer exists: the branch was deleted (and perhaps
 * created again under its name) since the checkout was installed. Its
 * deletion removes the branch's directory from the workspace snapshot, and
 * the worker then deletes that checkout. */
export const BRANCH_REPLACED_CODE = "personal_storage_branch_replaced";
/** A branch, or its commit, has a name Windows can't hold, so a worker there has no checkout of it. */
export const UNHELD_NAMES_CODE = "unheld_names";
/** Somebody deleted or moved a worker's folder while the worker ran, with all that
 * it knows of the workspace. It sends nothing any more. */
export const WORKER_FOLDER_GONE_CODE = "worker_folder_gone";
export const WORKER_FOLDER_GONE_TEXT = "This worker's folder was deleted or moved while it ran, so it synchronizes nothing any more. Stop it, and start it again to download everything.";
/** Somebody moved or deleted a branch's folder on a worker, or only a part of
 * it, so nothing in it is synchronized for now. */
export const CHECKOUT_LEAVING_CODE = "checkout_leaving";
/** What helps a folder that is left like that. It never advises to delete the
 * rest, which would be wrong once the folder is whole again: a message can stay
 * on a screen for longer. `folder`: "its folder", for one; `worker`: its label,
 * or "this worker" in its own words. */
export const partMovedText = (folder: string, worker: string) =>
  `Part of ${folder} on ${worker} was moved or deleted. Move only the missing files back. Otherwise ${worker} copies them from the server an hour after the last file was moved or deleted`;
/** What a worker reports of a checkout's history after a restore of the
 * server's database, in its publication state:
 * - `checkout_kept_after_restore`: the branch was made after the restore
 *   point, so the restored server lost it; the worker keeps the checkout as
 *   it is, its files and its commits, out of synchronization;
 * - `history_diverged_after_restore`: the server's head of the branch
 *   diverged from the checkout's unchanged one after the restore; the
 *   checkout keeps its commits until the user merges or resets and commits;
 * - `history_restore_unknown`: the server's head is behind the checkout's,
 *   and the worker could not read the checkout inventory that would tell
 *   whether a restore took it back; tried again. */
export const CHECKOUT_KEPT_AFTER_RESTORE_CODE = "checkout_kept_after_restore";
export const HISTORY_DIVERGED_AFTER_RESTORE_CODE = "history_diverged_after_restore";
export const HISTORY_RESTORE_UNKNOWN_CODE = "history_restore_unknown";
/** Where a worker keeps the checkout of a branch a restore lost once the
 * branch is created again under the same name, beside the project's
 * checkouts: `projects/<slug>/.kept-after-restore/<branch>`. No branch
 * directory can have the name (Git refuses a ref component that starts with
 * a dot), and the workspace sync engine never synchronizes it. */
export const KEPT_AFTER_RESTORE_DIRECTORY = ".kept-after-restore";
/** A branch name as one shell word in the commands these texts give. */
const shellWord = (value: string) => (/^[A-Za-z0-9._/@+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
/** What the checkout of a branch a restore of the server's database lost
 * says to its owner while the worker keeps it in place: the worker's
 * log, and `otti workspace status` for `checkout_kept_after_restore`.
 * `worker`: "this worker" in its own log, else its label. `directory`: the
 * checkout's, `projects/<slug>/<branch>` (null when unknown). */
export function restoreKeptText(input: { worker: string; directory: string | null; branch: string | null }): string {
  const { worker, directory } = input;
  const branch = input.branch ?? directory?.split("/").slice(2).join("/") ?? null;
  const slug = directory?.split("/")[1];
  const aside = slug && branch ? JSON.stringify(`projects/${slug}/${KEPT_AFTER_RESTORE_DIRECTORY}/${branch}`) : `${KEPT_AFTER_RESTORE_DIRECTORY}/ beside it`;
  return `The server's database was restored to a point before ${branch ? `branch ${JSON.stringify(branch)}` : "its branch"} existed, so the server no longer has the branch; ${directory ? `its checkout at ${JSON.stringify(directory)}` : "its checkout"} stays on ${worker} as it is, its files and its commits, out of synchronization. `
    + `To bring its work back, create the branch again. Under the same name, ${worker} then moves this checkout to ${aside}, with its files and its commits, installs the new branch's checkout in its place and says how to bring them over. `
    + `Under another name, take this checkout's commits into the new branch's checkout on ${worker} (git reset --hard ${branch ? shellWord(branch) : "<branch>"}, or merge it), copy its uncommitted files and publish. `
    + `Delete ${directory ? JSON.stringify(directory) : "this checkout's directory"} once nothing in it is needed: that deletes its commits on ${worker} too.`;
}
/** What such a checkout says once the worker moved it aside, its branch
 * created again under the same name: the worker's log, and `otti
 * workspace status` (`workspaceSync.keptAside`). `directory`: where it is
 * now; `checkout`: the branch's directory it came from, where the new
 * branch's checkout is; `commit`: where its commits end (null: it has none);
 * `otherProject`: the branch was made again in another project (one made
 * again under the same slug), whose repository lacks them until a fetch. */
export function keptAsideText(input: { worker: string; directory: string; checkout: string; commit: string | null; otherProject?: boolean }): string {
  const { worker, commit } = input;
  const branch = JSON.stringify(input.checkout.split("/").slice(2).join("/") || input.checkout);
  const [here, there] = [JSON.stringify(input.directory), JSON.stringify(input.checkout)];
  // The copy as the new checkout reaches it: both lie in projects/<slug>/.
  const [copy, checkout] = [input.directory.split("/"), input.checkout.split("/")];
  const relative = copy.slice(0, 2).join("/") === checkout.slice(0, 2).join("/") ? `${"../".repeat(Math.max(checkout.length - 2, 0))}${copy.slice(2).join("/")}` : input.directory;
  const fetch = input.otherProject && commit ? `git fetch ${shellWord(relative)} ${commit} (its project is another one), then ` : "";
  return `Branch ${branch} was created again, so ${worker} moved the checkout it kept for the earlier ${branch} (lost in a restore of the server's database) to ${here}, ${commit ? `with its files and its commits at ${commit}` : "with its files (it has no commits)"}. `
    + (commit
      ? `To bring them over: in the new checkout at ${there}, ${fetch}git merge ${commit} (or git reset --hard ${commit}), copy the uncommitted files from ${here}, and publish. `
      : `To bring them over: copy its files into the new checkout at ${there}, and publish. `)
    + `Delete ${here} when nothing in it is needed${commit ? `: that deletes its commits on ${worker} too` : ""}.`;
}
/** The block of a project checkout whose user-requested reset (`r5dctl
 * workspace reset`, `r5d-worker start --initial-sync reset`) started deleting
 * it and has not installed the fresh copy yet. The worker finishes such a
 * reset by itself: it tries again every few minutes, when the checkout is
 * next used and when it starts. Nothing of the old checkout is kept. */
export const RESET_UNFINISHED_CODE = "reset_unfinished";

/** Every worker process registers with a boot id of its own, and the server
 * holds the latest registration's. A process whose keeper let the executor
 * authority lapse registers again with a new boot id (a rotation), and
 * names under this registration metadata key the boot id it registered
 * before. The server lets that registration replace only the boot id it names,
 * or confirm the new one again (a retry after an answer that was lost), and
 * refuses it with `WORKER_BOOT_REPLACED_CODE` while another process's boot id
 * holds the worker. The key is never stored; a server before it stores it with
 * the rest of the metadata and lets the registration through. */
export const WORKER_REPLACES_BOOT_METADATA_KEY = "replacesBootId";
/** The relay's refusal of a worker process whose boot id is not the one the
 * server holds: another process registered as the same worker after it (a
 * second start from a copy of its state). Its polls and rotations are refused,
 * so it stops serving the worker and never takes it back by itself; the
 * refusal's `detail` names the process that holds the worker. */
export const WORKER_BOOT_REPLACED_CODE = "personal_worker_boot_replaced";
