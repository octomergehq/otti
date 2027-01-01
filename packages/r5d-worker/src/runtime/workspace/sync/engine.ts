import fs from "node:fs/promises";
import { constants, lstatSync, mkdirSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { type PublicationEvidence, type PublicationRefusal, type PublicationRefusalPath, type WorkspacePublicationReport } from "@ricsam/r5d-api/runtime-protocol";
import { CHECKOUT_KEPT_AFTER_RESTORE_CODE, keptAsideText, restoreKeptText, WORKER_FOLDER_GONE_CODE, WORKER_FOLDER_GONE_TEXT } from "@ricsam/r5d-api/worker-state";
import { hostBootId, hostStartedAt } from "../../../process-tree";
import { WorkspaceError } from "../contracts";
import { gitTransportResult } from "../files";
import { gitBelowMinimum } from "../git-version";
import { deleteFile, heldByProgram, insideDirectory, keptForNow, removeDirectory, renameDirectory, WINDOWS } from "../host-files";
import { capacityMessage, isStorageCapacityCode, StorageRefusalError } from "../storage-refusals";
import { directoryEntriesProblem, groupEvidence, measureLargeContent, refusalLine, ruleRefusals, stopEvidence, UNEXPLAINED_LIMIT_BYTES, type RuleProblem, type UnexplainedFile } from "./checks";
import { EMPTY_TREE_ID, isAdoptingDirectory, isObjectId, objectId, platformEntryOf, WORKSPACE_LIMITS, workspacePathViolation, type FileMode } from "./format";
import { hasConflictMarkers, mergeTrees, type MergeConflict, type MergeResult } from "./merge";
import { DirectoryEntriesError, LocalObjectStore, MissingObjectError, STREAM_BYTES } from "./objects";
import { buildOurs, placeTaken, type DiskFile, type DiskSource, type OursInput, type OursResult, type UnseenModes } from "./ours";
import { applyResult, hashFile, type ApplyInput, type ApplyResult } from "./apply";
import { DiskEntries, isPartOf, nearest, reconciled, whatArrived, type Arrived } from "./arrived";
import { FSYNC_BATCH, makeDurable } from "./durable";
import { DISK_FULL } from "./folder-thread";
import { flushWorkspace } from "./folders";
import { burstMoves, DEPARTURE_ENTRIES, DEPARTURE_WINDOW_MS, DepartureLedger, pairingOrder, pairMoves, type BurstFile, type Departure, type RememberedDeparture } from "./moves";
import { newlyIgnored } from "./ignore-changes";
import { scopeChanges, type ScopeChanges, type Tracking } from "./removals";
import { blobsAt, changedBetween, checkoutFromIndex, downloadLfsContent, holdsLfsPointer, indexBlobsOf, indexVersionComparer, lfsFiltered, lfsFilteredByFiles, lfsFilteredStdin, lfsPointerSize, lfsSetup, listIndex, modesBetween, modifiedOf, NAMES_LFS_FILTER, POINTER_BYTES, recordOf, rememberPointer, RESTORE_LIMITS, sameAsRecord, sameRecord, sameStatOf, UNLISTED_RECORDS, type PointerCache, type ProvidedRecord } from "./oversized";
import { asRecorded, SyncState, SYNC_STATE_DATABASE, EMPTY_BASE, STILL_TO_WRITE, type ApplyingRow, type BaseRow, type CheckoutRow, type ConflictRow, type StatRow, type StopKind, type StopRow, type SyncStateTransaction, type UnflushedRow } from "./state";
import { VirusScanner } from "./scanner";
import { asSnapshot, checkoutLeaving, LeavingCheckouts, type Lately } from "./leaving";
import { countFolders, GONE_MS, identityOf, MissingFiles, shrank, UNKNOWN } from "./missing";
import { refusalReason, type LargeStoredObject, type StoredObject, type WorkspaceSnapshot, type WorkspaceStore } from "./store-client";
import { collectObjects, diffTrees, editTree, entryAt, isDirectoryMode, isVacant, joinPath, listFiles, newObjects, parentOf, sameEntry, within, type FileEntry, type PathEntry } from "./tree";
import type { Inclusion, IndexMode } from "./scope";
import { passing, vanished } from "./looks";
import { walkIncluded, type WalkItem } from "./walk";
import { WorkspaceWatcher, type WatchEvent, type WatchLimit } from "./watcher";
import { DirtyPaths, type DirtyTake } from "./dirty";
import { caseGroups, caseRenames, caseShadows, foldName, shadowedBy, type CaseGroup, type CaseShadows } from "./case-collisions";
import { diskRules, unheldPath, unheldPaths, type DiskRules } from "./disk-rules";

/** Publications one cycle attempts while the snapshot moves underneath. */
const PUBLISH_ATTEMPTS = 3;
/** The quiet period of settling (`dirty.ts`). */
const QUIET_MS = 500;
/** Where no watcher works, or the Linux watcher leaves subtrees unwatched
 * past its limit, a stat scan stands in for watching: of the whole
 * workspace, or of those subtrees. It runs at most this share of the
 * time (a scan of 1,000,000 files took 127 s, and one a minute kept an
 * idle worker at 1.5 cores): the next one waits at least
 * (1 / STAND_IN_DUTY - 1) times as long as the last one took. */
const STAND_IN_DUTY = 0.1;
/** ...and at least this long after one that found nothing, doubling while
 * scans of a second or more keep finding nothing, up to
 * STAND_IN_SCAN_MAX_MS (or the duty cycle's wait, when that is longer). */
const UNWATCHED_SCAN_MS = 60_000;
const STAND_IN_SCAN_MAX_MS = 10 * 60_000;
/** Scans shorter than this never back off: they cost next to nothing. */
const STAND_IN_BACKOFF_FROM_MS = 1_000;
/** ...and at least this long after one that found changes (or, without a
 * watcher, after a cycle that did): a scan follows every cycle that found
 * changes, without a file written all the time keeping the worker
 * scanning. */
const UNWATCHED_RESCAN_MS = 2_000;
/** Past the Linux watcher's limit: a checkout idle this long may stop being
 * watched to make room for one that is active (its changes then come from
 * the scans), so what stays unwatched is what changed least lately. */
const RELEASE_IDLE_MS = 10 * 60_000;
/** Activity in a checkout the watcher leaves (partly) unwatched is acted on
 * this long after it, with whatever came meanwhile; a checkout whose
 * adoption found no room is tried again no sooner than ADOPT_RETRY_MS. */
const ADOPT_DELAY_MS = 1_000;
const ADOPT_RETRY_MS = 60_000;
/** A Linux watcher that failed (its instance, its reader thread, its
 * watches) is started again this long after, doubling up to
 * WATCHER_RETRY_MAX_MS while it keeps failing; the scans stand in meanwhile. */
const WATCHER_RETRY_MS = 5 * 60_000;
const WATCHER_RETRY_MAX_MS = 60 * 60_000;
/** Windows: files other programs had open when a cycle wanted to read,
 * replace or delete them are tried again this long after, doubling up to
 * HELD_RETRY_MAX_MS while some stay open (nothing says when one closes). */
const HELD_RETRY_MS = 2_000;
const HELD_RETRY_MAX_MS = 60_000;
/** How long only the `.git` of a checkout has to be missing before Git is set
 * up there again: a folder that somebody moves loses its other files by then. */
const WITHOUT_GIT_MS = 60_000;
/** Why a folder can't be moved, where that says nothing about any other: it, or
 * the one above it, is read-only or somebody else's, or it is a mount point. */
const UNMOVABLE = new Set(["EACCES", "EPERM", "EROFS", "EXDEV", "EBUSY"]);
/** Of the checkouts that wait for each other: some of them have yet to be looked
 * at since the start, and are next. */
const ITS_TURN = "its turn";
/** What whoever reads that a branch's files are in two folders has to know. */
const TAKE_NEITHER = ". Take neither folder away: the branch's files in it would be deleted on every computer";
/** A folder that somebody began to move or delete, from which nothing went for
 * this long, is reported (`stillLeaving`). */
const LEFT_LIKE_THAT_MS = 2 * 60_000;
/** How the Linux watcher's limit reads in the log. */
function watchLimitText(limit: WatchLimit): string {
  const count = (value: number) => value.toLocaleString("en-US");
  switch (limit.source) {
    case "half":
      return `its limit, half of this machine's fs.inotify.max_user_watches (${count(limit.maxUserWatches ?? limit.directories * 2)})`;
    case "setting":
      return `its limit, OTTI_WORKSPACE_WATCH_LIMIT (${count(limit.directories)})`;
    case "unknown":
      return `its limit where fs.inotify.max_user_watches cannot be read (${count(limit.directories)})`;
    case "exhausted":
      return `as many as inotify allowed (${limit.code ?? "ENOSPC"}: this user's fs.inotify.max_user_watches${limit.maxUserWatches !== null ? ` (${count(limit.maxUserWatches)})` : ""} are used up, by this worker and other programs)`;
  }
}
/** How to watch every synchronized directory, for the log. */
function watchLimitAdvice(limit: WatchLimit): string {
  return limit.source === "setting"
    ? "To watch them all, raise OTTI_WORKSPACE_WATCH_LIMIT where the worker starts, or remove it, and restart the worker."
    : "To watch them all, raise fs.inotify.max_user_watches on this machine to twice the synchronized directories or more (sudo sysctl fs.inotify.max_user_watches=1048576, and the same line in a file in /etc/sysctl.d to keep it): the worker watches more within 5 minutes.";
}
/** How long after the engine's own write to a path the watcher's events for
 * it are told apart from changes (they come within milliseconds). */
const ECHO_MS = 10_000;
/** One cycle looks again at folders made whole until it has seen this many
 * files: about a second's work, which other changes wait for. */
const LOOK_AGAIN_FILES = 20_000;
/** How long what did not fit on the disk is not written again without more room. */
const NO_ROOM_MS = 10 * 60_000;
/** Beside the state: what an earlier process left in its staging directory. */
const DISCARDED = "discarded-";
/** Beside the state: the stamp of the folders it names as unflushed (`UnflushedRow`). */
const STAMP = "unflushed";
/** The first wait before the disk is asked again to confirm folders made
 * whole, doubling up to the second. */
const FLUSH_RETRY_MS = 30_000;
const FLUSH_RETRY_MAX_MS = 10 * 60_000;
/** The list of its refs that Git writes to a repository's `info` directory,
 * by way of `refs_XXXXXX`, whenever it packs it (`git repack`, `git gc`): for
 * servers without Git, and nothing about a checkout. `info/exclude` is why the
 * directory is watched, and a change of it scans every checkout there. */
const PACKED_REFS = /[\\/]info[\\/]refs(_\w{6})?$/;
/** At most this long, the worker publishes nothing while a carry's uploads
 * wait for the server's `workspace.createDirectory` (a publication consumes
 * them): a failure-detection deadline, fixed by the
 * first `prepareBranch` of a source; later ones do not extend it. */
const CARRY_HOLD_MS = 120_000;
/** `sync` waits this long at most for a carry's hold to end, then refuses
 * (transiently, naming it): well within the HTTP edge's 100 s, with room for
 * its cycles. */
const SYNC_CARRY_WAIT_MS = 30_000;
/** ...and this long for files that are missing, until it is clear whether
 * somebody deleted them. After that they are still there for the others. */
const SYNC_MISSING_WAIT_MS = 15_000;
/** A stop the server did not answer with its incident is reported again
 * after this long, doubling up to REPORT_RETRY_MAX_MS. */
const REPORT_RETRY_MS = 5_000;
const REPORT_RETRY_MAX_MS = 5 * 60_000;
/** A seeding that waits for the checkout inventory is tried again after
 * this long, doubling up to SEED_RETRY_MAX_MS. */
const SEED_RETRY_MS = 10_000;
const SEED_RETRY_MAX_MS = 10 * 60_000;
/** A kept checkout's move aside that waits: its next attempt at the latest. */
const KEPT_RETRY_MS = 30_000;
const KEPT_RETRY_MAX_MS = 10 * 60_000;
/** Objects written since the last collection that make the next cycle
 * collect unreferenced local objects (and at start). */
const COLLECT_AFTER_OBJECTS = 4000;
/** Debounce of the burst measure (a burst over 5 MiB stops the
 * worker before it settles). */
const BURST_CHECK_MS = 200;
/** Why something failed as the log says it: one line and whole, since a
 * reason's last sentence says what happens next (the server's are at most
 * 1,000 characters). Only one without an end is cut, where it shows. */
function loggedReason(reason: string): string {
  const line = reason.replace(/\s+/g, " ").trim();
  return line.length > 4000 ? `${line.slice(0, 4000)}…` : line;
}
/** How long something lasted, for the log. */
const spanText = (ms: number) => (ms < 120_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 120 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);
/** A failed cycle is tried again after this long, doubling up to
 * RETRY_MAX_MS while it keeps failing (an event starts one sooner). */
const RETRY_MS = 1000;
const RETRY_MAX_MS = 60_000;
/** The first retry of a cycle storage refused `busy` (past the store
 * client's own retries, `BUSY_RETRY_MS`). */
const BUSY_RETRY_FIRST_MS = 5000;
/** While the worker is stopped, changes start a cycle at most this often: each
 * one asks storage for the snapshot. */
const STOPPED_CYCLE_MS = 5_000;
/** After a start, a cycle looks at checkouts for about this long, and at most at
 * this many (`takeLooks`): between two cycles, what changed in the others goes
 * out. */
const LOOK_MS = 1_000;
const LOOKS_MAX = 64;
/** For how long of failing cycles a history step waits for its checkout's turn. */
const HISTORY_WAITS_MS = 60_000;
/** The release's sweep for gitfiles the snapshot or the disk tree hold
 * (`removals.ts`): once per worker, then only where theirs changes. */
const GITFILE_SWEEP = "1";
/** The checkouts whose base is older than the rest's (JSON): they took no part
 * when it was saved, and what changed in them elsewhere is still to come in. */
const BEHIND = "behind";
/** The meta row of the files that are missing, and of those deleted lately
 * (`missing.ts`). */
const MISSING = "missingFiles";
/** The longest wait before the workspace's folder is made again, while the rest of
 * the worker's folder still goes. */
const ROOT_WAIT_MS = 120_000;
/** How long the authority root may lack its binding before this worker's state
 * counts as gone. The database and the objects still are there then, and what
 * was published as deleted before goes back to the others in this time
 * (`takeMissingBack`). Shorter than what the engine waits for before it makes
 * the workspace's folder again (`GONE_MS`). */
const ROOT_GONE_MS = 2_000;
/** The refusal of everything once this worker's own state is gone (`hasOwnState`).
 * `isDefinite`: before anything was done. */
export const folderGone = (isDefinite = true) => new WorkspaceError(WORKER_FOLDER_GONE_CODE, WORKER_FOLDER_GONE_TEXT, isDefinite);
const isFolderGone = (error: unknown) => error instanceof WorkspaceError && error.code === WORKER_FOLDER_GONE_CODE;
/** Changes and ignore files a confirmation lists at most (it counts all). */
const PUBLISHED_CHANGES_MAX = 200;
const PUBLISHED_IGNORE_FILES_MAX = 50;
/** Of the changes a confirmation would publish now, a recheck lists this many
 * at most (it counts all): it may be asked often. */
const PLANNED_CHANGES_MAX = 50;
/** A recheck looks for ignored files in a named directory among this many
 * entries at most. */
const IGNORES_WITHIN_MAX = 1_000;
/** A large-content stop of a worker that was synchronizing is reported (the
 * server then opens an incident, pauses the worker's sessions and starts a
 * remediation) only once its content stayed this long: a build's
 * temporary file renamed into ignored output, or anything deleted again,
 * ends the stop by itself. Until then the worker neither publishes nor
 * applies, as for any stop. */
const LARGE_CONTENT_RECHECK_MS = 10_000;
/** Meanwhile, what the stop named is looked at this often: once none of it
 * is left, the stop ends at once. */
const LARGE_CONTENT_POLL_MS = 1_000;
/** A large-content stop that names what an earlier one still held when it
 * ended at its recheck is reported at once, within this long after that
 * end: the content stayed (else it would stop the worker again and again). */
const LARGE_CONTENT_STAYED_MS = 30_000;
/** `sync` waits this long at most, in all, for large-content stops to end
 * at their recheck, then refuses with the stop. */
const SYNC_RECHECK_WAIT_MS = LARGE_CONTENT_RECHECK_MS + 5_000;
/** The meta row of a large-content stop waiting for its recheck: its attempt
 * and when it is reported at the latest (epoch milliseconds). */
const LARGE_CONTENT_RECHECK = "largeContentRecheck";

/** A checkout as the engine sees it: its root, and the Git directories that
 * hold its index (`gitDir`) and its `info/exclude` (`commonDir`). `branchId`:
 * the inventory's branch for it; null when the inventory lists none (its
 * branch was deleted), undefined while the inventory is not read yet. */
export type SyncCheckout = { root: string; workbenchId: string; gitDir: string | null; commonDir: string | null; branchId?: string | null };
/** What the engine asks of the workspace authority for checkout structure,
 * which follows the server. */
export type SyncCheckoutHost = {
  /** The Git checkouts installed beneath the workspace root. */
  checkouts(): Promise<SyncCheckout[]>;
  /** When a command or terminal last started in each of them (epoch
   * milliseconds, by root), or now while one runs. */
  lastUsed?(): ReadonlyMap<string, number>;
  /** Removes the checkout at `directory`: its terminals hung up, its
   * workbench archived, the directory moved out of the workspace and deleted
   * in the background. `busy` while a process started from it runs: only
   * this removal waits. A directory without a checkout is moved out alone. */
  removeCheckout(directory: string, reason: string): Promise<"removed" | "busy">;
  /** Moves a checkout's directory and its registration; `busy` while a process
   * started from it runs. Where there is a directory at `to`, the two join, and
   * no name may be in both. `arrived`: it is the checkout's, only the
   * registration moves, and what is left at `from` stays there. Another project
   * that has the old name by now has a registration for `from`, too: only those of
   * `projectId` move. */
  moveCheckout(from: string, to: string, arrived: boolean, projectId: string): Promise<"moved" | "busy">;
  /** Whether something keeps `moveCheckout` from moving it now (`busy`). */
  isInUse?(directory: string): Promise<boolean>;
  /** Whether the checkout that is recorded at `from` lies at `to`: its `.git`
   * is there. A move that ended before it was recorded leaves that, and so does
   * somebody who moves the folder. */
  liesAt(from: string, to: string, projectId: string): Promise<boolean>;
  /** Whether the folder at `directory`, where a checkout of the project belongs,
   * is another project's: its `.git` is. Somebody put it there. */
  isAnothers?(directory: string, projectId: string): Promise<boolean>;
  /** Where the checkout kept for a restore at `directory` would move aside,
   * its branch created again under the same name: the first
   * `projects/<slug>/.kept-after-restore/<branch>` (then `-2`, `-3`, …) whose
   * directory and ref `refs/r5d/kept/<branch>` (with the same suffix) are
   * both free, the repository its commits are in (null: it has no Git
   * registration) and its workbench. Changes nothing. */
  keptAside(directory: string): Promise<KeptAsideTarget>;
  /** Moves that checkout there: its ref keeps its commits, its HEAD is
   * detached and its branch's ref freed, its worktree registration follows
   * and its workbench is archived. `busy` (with what it waits for) before
   * anything changed while a process started from it runs, a Git operation
   * of the worker runs in its repository or one is in progress in it, or
   * something else is at the destination; `gone` when neither directory is
   * there. A move an interruption left done on disk is finished. */
  keepAside(input: { from: string; to: string; ref: string; workbenchId?: string }): Promise<KeepAsideOutcome>;
  /** A moved-aside copy is gone from disk: the ref that kept its commits and
   * its worktree registration go too. Repeatable. */
  forgetKept(input: { directory: string; ref: string | null; repositoryId: string | null; worktree: string | null }): Promise<void>;
  /** Checkout directories frozen for the engine: a reset deleting and
   * copying them afresh (`reset_unfinished`). The merge leaves them out, the
   * base and the disk tree keep them as they were, and a publication carries
   * them as the snapshot holds them, so what a reset deletes is never
   * published as a deletion. */
  frozen(): string[];
};
/** For status: a checkout whose directory can't move to `to`, or go (null), as the server wants it, or that
 * somebody moves or deletes here (`leaving`). */
type WaitingCheckout = { directory: string; to: string | null; unheld?: true; leaving?: true; message?: string };
export type WorkspaceSyncOptions = {
  userId: string;
  installationId: string;
  workspaceRoot: string;
  /** `<authority root>/workspace-sync`: objects/ and state.sqlite. */
  stateDirectory: string;
  /** Whether the authority root is still where it was: a deletion may take the
   * engine's own files last, and Windows leaves some of them. */
  isRootInPlace?: () => Promise<boolean>;
  /** The directory that holds every checkout's Git directory (the authority's
   * repositories), which Windows and macOS watch as one. */
  gitRoot?: string;
  store: WorkspaceStore;
  host: SyncCheckoutHost;
  inclusion: Inclusion;
  caseInsensitive: boolean;
  /** What the workspace's disk can hold (default: this platform's rules). */
  rules?: DiskRules;
  /** Reports a stop to the server (`handlePersonalWorkspacePublication`);
   * the answer names the incident it elected. */
  report?: (report: WorkspacePublicationReport) => Promise<{ incidentId?: string } | void>;
  /** After each cycle, never awaited (it must not hold the next cycle): the
   * checkouts whose history to synchronize (their Git data changed), or all
   * of them (the inventory revision moved, a start, a reconnection); whether
   * Git is to be set up in a checkout (`setUp`: its files were delivered, or
   * its `.git` is gone); and the cycle's outcome, for the worker's publication
   * state. */
  afterCycle?: (input: { history: ReadonlySet<string> | "all"; setUp: boolean; outcome: { error?: string; detail?: string } }) => void;
  /** The base, the hydration or the stop changed: the worker's state report is due. */
  onStateChange?: () => void;
  log?: (line: string) => void;
};
export type SyncConfirmation = { largeContent: boolean };
/** One file or link a publication changes in the snapshot
 * (workspace-relative). `excluded`: the publication takes it out of the
 * synchronized workspace, but it is still on this worker's disk (an ignore
 * rule excludes it now). */
export type PublishedChange = { path: string; status: "added" | "modified" | "deleted" | "excluded" };
/** What a remediation's confirmation publishes from this worker:
 * every path its publication changes in the snapshot it is based on,
 * whichever tool changed the disk. `total` counts all of them; `changes`
 * holds the first PUBLISHED_CHANGES_MAX, and `ignoreFiles` every
 * `.gitignore` among them (up to PUBLISHED_IGNORE_FILES_MAX). */
export type PublishedChanges = { total: number; changes: PublishedChange[]; ignoreFiles: PublishedChange[] };
/** `leaving`: the checkouts it left out, since somebody moves or deletes their
 * folder here. */
export type SyncOutcome = { sequence: number; published: boolean; publishedChanges?: PublishedChanges; leaving?: string[] };
/** What a reset of a checkout loses on this worker (`resetLosses`), paths
 * relative to the checkout. `unpublished`: where the disk differs from the
 * snapshot the reset installs, changes no cycle published yet (`added`: only
 * the disk has it, deleted for good; `modified`: the snapshot's version
 * comes back; `deleted`: the disk lacks it, the snapshot's version comes
 * back). `unsynchronized`: what this worker never synchronizes there (what
 * the project's ignore rules exclude, a submodule, a gitfile), each by the
 * outermost path that excludes it, deleted for good. `omitted` counts the
 * entries past RESET_LOSSES_MAX of either list. */
export type ResetLosses = {
  unpublished: Array<{ path: string; change: "added" | "modified" | "deleted"; bytes?: number }>;
  unsynchronized: Array<{ path: string; directory: boolean; files: number; bytes: number; reason: "ignored" | "submodule" | "gitfile" | "other" }>;
  omitted?: number;
};
const RESET_LOSSES_MAX = 500;
/** The entries an unsynchronized directory is counted to at most. */
const RESET_LOSSES_COUNT_MAX = 200_000;
/** A stat scan that stands in for watching (`scheduleStandInScan`), as its
 * cycle measured it: the directories it scanned whole (`""`: the whole
 * workspace), how long building ours took, whether it found changes beneath
 * them and in which scopes, and the directories and files beneath them (null
 * when another scan of the cycle covered one of them, so they were not
 * counted apart). */
type ScanMeasure = { roots: string[]; ms?: number; changed?: boolean; changedScopes?: string[]; directories?: number | null; files?: number | null; walked?: Set<string> };
/** The last scan that stood in for watching, for status. */
type StandInScan = { at: string; ms: number; directories: number | null; files: number | null };
/** A cycle's outcome inside the engine: whether ours changed (local changes
 * found), how many files kept changing while they were read, whether a
 * carry held its publication back, and the scan that stood in for watching
 * if it ran one. */
type CycleOutcome = SyncOutcome & { changed: boolean; unsettled: number; fullScan: boolean; held: boolean; scan?: ScanMeasure };
/** What a confirmation's cycle publishes, from its last attempt (a retry's
 * replaces an earlier attempt's: its publication is the one storage took). */
type ConfirmationReport = { published?: PublishedChanges };
/** How a cycle ended, for the callers waiting for it. */
type CycleResult = { outcome: CycleOutcome } | { error: unknown };
/** A refusal storage made before admitting the request: nothing was
 * changed. Any other failure may have been admitted (an answer lost). A
 * capacity refusal of a workspace method is one whatever its flag says
 * (`STORAGE_CAPACITY_CODES`: refused while planning, before anything is
 * written), for an upload as for a publication. */
const isDefinite = (error: unknown) =>
  error instanceof WorkspaceError && (error.rejectedBeforeAdmission === true || (error instanceof StorageRefusalError && isStorageCapacityCode(error.code)));

/** The definite refusal of a stopped worker's synchronization. A capacity
 * stop carries storage's measurements (`storageDetail`), which the relay
 * passes on to the server with the refusal. */
export class SyncStoppedError extends WorkspaceError {
  constructor(readonly stop: StopRow) {
    super(stop.kind === "sync_conflict" ? "sync_conflict" : stop.code, stop.message, true);
    this.name = "SyncStoppedError";
  }
  get storageDetail() {
    return this.stop.evidence?.refusals.find((refusal) => refusal.storageDetail)?.storageDetail;
  }
}

/** A file that comes back with this cycle though the snapshot has another version,
 * or none: `entry`, unless somebody changed what the snapshot had, `instead`. */
type ComesBack = { path: string; entry: FileEntry; instead: PathEntry | null };
/** A checkout to write again (`WorkspaceSync.lost`). */
type LostCheckout = { branchId: string; whole: boolean; lately: Lately };
type CheckoutStructure = {
  base: string; ours: string; scans: string[]; masked: string[];
  delivered: Array<{ directory: string; branchId: string; projectId: string }>;
  removed: string[];
  moved: Array<{ from: string; to: string; branchId: string; projectId: string }>;
};
/** A rebase onto the snapshot a restore of the server's database left
 * (`rebase`) that no cycle merged yet: the base's sequence before it,
 * the restored head's sequence and root (null: none, the empty tree), when. */
type RestoreRebase = { from: number; sequence: number; root: string | null; at: string };
/** A checkout whose branch a restore of the server's database lost
 * (`reconcile`), kept as it is, since when, with the workbench
 * installed there (its history step reports it). Its branch created again
 * under the same name, it moves aside: `moving` records where to
 * before anything changes, and once it moved, `directory` is where it is
 * (`projects/<slug>/.kept-after-restore/<branch>`) and `aside` says where
 * it came from, the ref that keeps its commits (null: none), the commit
 * they end at, their repository and worktree registration, whether the
 * branch made again belongs to another project (made again under the same
 * slug: its checkout has another repository), and when. */
export type RestoreKept = {
  directory: string; branchId: string; projectId: string; since: string; workbenchId?: string;
  moving?: KeptAsideTarget;
  aside?: { from: string; ref: string | null; commit: string | null; repositoryId: string | null; worktree?: string | null; otherProject?: true; at: string };
};
/** Where a kept checkout moves aside (`SyncCheckoutHost.keptAside`). */
export type KeptAsideTarget = { directory: string; ref: string; repositoryId: string | null; workbenchId?: string };
/** How a kept checkout's move aside went (`SyncCheckoutHost.keepAside`):
 * `reason` says what it waits for. */
export type KeepAsideOutcome = { outcome: "moved"; commit: string | null; repositoryId: string | null; worktree: string | null } | { outcome: "busy"; reason: string } | { outcome: "gone" };
/** A kept checkout's history step in the worker's publication state:
 * its history stays as it is. */
export const CHECKOUT_KEPT_CODE = CHECKOUT_KEPT_AFTER_RESTORE_CODE;
export const CHECKOUT_KEPT_DETAIL = "Its branch is gone: a restore of the server's database lost it. This worker keeps the checkout's files and commits as they are. Created again under the same name, the branch takes this directory and the worker moves the checkout aside; its log says how to bring the work back.";
/** What the checkout of a branch a restore lost tells the user: that
 * this worker keeps it, and how to bring its work back. Its directory is
 * `projects/<slug>/<branch>`. */
export function keptNotice(directory: string): string {
  return restoreKeptText({ worker: "this worker", directory, branch: null });
}
/** What a cycle saves in one transaction (`save`). */
type SaveInput = {
  base?: BaseRow; ours: string; stats: Map<string, StatRow | null>; structure: CheckoutStructure;
  /** Record the delivered checkouts: their files were written, except those
   * still missing in the ones `incomplete` names. */
  delivered?: boolean;
  incomplete?: readonly string[];
  conflicts?: ConflictRow[]; pending?: { expected: number; root: string } | null; resolved?: boolean; hydrated?: boolean;
  stop?: StopRow;
  /** Meta rows the cycle moves on (null: delete). */
  meta?: Record<string, string | null>;
};
/** A checkout's Git LFS downloads to try again (`WorkspaceSync.lfsRetries`):
 * the files, the attempts made, whether one is due now, and when it is. */
type LfsRetry = { files: Set<string>; attempts: number; due: boolean; at: number; timer: ReturnType<typeof setTimeout> | null };
/** A path's queued `git check-attr` question (`isLfsPath`), answered with
 * whether it counts as an lfs path and whether that is known. */
type LfsQuery = { path: string; resolve: (verdict: { lfs: boolean; known: boolean }) => void };
/** A checkout whose `git check-attr` fails: since when, why (with what to
 * do), the files held back (each by its latest judgement), and whether
 * every file is (the scratch check failed too). */
type AttributeFailure = { since: string; error: string; held: Set<string>; all: boolean };
/** Held-back files status counts at most. */
const ATTRIBUTE_HELD_MAX = 10_000;
/** While a checkout's `git check-attr` fails, it is tried again this long
 * after the failure, the wait doubling up to the bound. */
const ATTRIBUTE_RECHECK_MS = { first: 10_000, max: 120_000 } as const;

/**
 * The workspace sync engine: a cycle at a time, triggered by
 * settled changes, a newer snapshot, a changed inventory revision, a start
 * or reconnection, a remediation's confirmation and the `sync` action.
 */
export class WorkspaceSync {
  private readonly dirty: DirtyPaths;
  /** What this disk can't hold as the snapshot does (`disk-rules.ts`). */
  private readonly rules: DiskRules;
  private watcher: WorkspaceWatcher | null = null;
  private running: Promise<void> | null = null;
  /** The async context the engine was made in: its cycles, their timers and
   * the history steps `afterCycle` starts run there, never in a caller's
   * (an authority task holding a checkout's queue). */
  private readonly scope = new AsyncResource("WorkspaceSync");
  private again = false;
  private requests = 0;
  private completed = 0;
  private waiters: Array<{ request: number; resolve: (result: CycleResult) => void }> = [];
  private confirmation: { request: number; confirm: SyncConfirmation; resolve: (outcome: SyncOutcome) => void; reject: (error: unknown) => void } | null = null;
  private fullScan = true;
  private history: Set<string> | "all" = "all";
  private observed: { sequence: number; inventoryRevision: number } | null = null;
  private current: WorkspaceSnapshot | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private burstTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether a burst check runs, and whether something changed since it began. */
  private burstChecking = false;
  private burstAgain = false;
  private written = COLLECT_AFTER_OBJECTS;
  private closed = false;
  private lastCycle: { at: string; outcome: string; error?: string } | null = null;
  private lastError: { code: string; message: string; at: string } | null = null;
  private readonly masked = new Masks();
  /** The checkouts that have to move and can't yet, by where they lie: where
   * to, and what the log says of it, once each. */
  private waitingMoves: ReadonlyMap<string, { to: string; said: string }> = new Map();
  /** Where the checkouts are that the server has elsewhere. Those of
   * `waitingMoves` are among them, and so is one whose turn is next. */
  private elsewhere: ReadonlySet<string> = new Set();
  /** The checkouts in whose place another project's folder is, by directory, with
   * their branch: somebody put it there. Nothing in it is theirs. */
  private strangers = new Map<string, string>();
  private async strangersIn(S: WorkspaceSnapshot): Promise<Map<string, string>> {
    const own = new Map<string, boolean>(), strangers = new Map<string, string>();
    for (const { root, gitDir } of this.installed) own.set(root, own.get(root) || !!gitDir);
    // One without a record of the host's has no Git yet, as long as it is where the server has it.
    for (const { directory, branchId, projectId } of this.state.checkouts())
      if (own.has(directory) ? !own.get(directory) : S.checkouts[directory]?.branchId !== branchId) if ((await this.options.host.isAnothers?.(directory, projectId)) && !(await this.isStillIn(directory))) strangers.set(directory, branchId);
    return strangers;
  }
  /** Whether a file of the checkout's is still the one that this worker read or
   * wrote there. So it is the folder it was, and only its `.git` came from
   * elsewhere, with other files that somebody copied into it. */
  private async isStillIn(directory: string): Promise<boolean> {
    for (const row of this.state.statsUnder(directory).slice(0, 1000)) {
      const stat = await fs.lstat(path.join(this.options.workspaceRoot, row.path), { bigint: true }).catch(() => null);
      if (stat && String(stat.ino) === row.ino && stat.birthtimeNs <= BigInt(row.ctime)) return true;
    }
    return false;
  }
  /** The copies an earlier release left of checkouts: where the branch goes on, and what the log says of each, once. */
  private copies: ReadonlyMap<string, { to: string; said: string }> = new Map();
  /** Kept checkouts' directories at which the snapshot lists a checkout
   * again, with what the new one waits for, logged once each. */
  private readonly keptListedLogged = new Map<string, string>();
  /** A kept checkout's move aside that waits is tried again after
   * this long at the latest, doubling up to KEPT_RETRY_MAX_MS: what it waits
   * for (a Git operation in progress in it) may end without any event. */
  private keptRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private keptRetryMs = KEPT_RETRY_MS;
  /** The checkouts that this worker held when it started and that no cycle has
   * looked at since: what changed in them meanwhile, nobody knows. They take no
   * part (they are masked) until it is their turn, those used last first
   * (`takeLooks`). So the others synchronize while the rest is looked at, which
   * takes minutes for a large workspace on a busy computer. */
  private readonly notLookedAt = new Set<string>();
  /** That first look, while it lasts: since when, at how many checkouts, at how
   * many the next cycle looks, and the milliseconds that a cycle takes whatever
   * it looks at. */
  private firstLook: { startedAt: number; checkouts: number; next: number; fixed: number } | null = null;
  /** How long the last cycle read the disk. */
  private readMs = 0;
  /** The checkouts that somebody waits for: they are looked at next. */
  private readonly lookSoon = new Set<string>();
  /** Directories frozen by a reset in progress (`freeze`), with their holders. */
  private readonly freezes = new Map<string, number>();
  /** Those whose reset ended since the last cycle: they are masked until the
   * next one, but not for a check (`recheck`). */
  private readonly thawed = new Set<string>();
  /** The installed checkouts, as the host last listed them. */
  private installed: SyncCheckout[] = [];
  /** Since the last `afterCycle`, a cycle delivered a checkout's files, or a
   * checkout lost its `.git`. */
  private setUpDue = false;
  /** A checkout removal or move waits for a process or a local Git
   * operation: the end of either starts a cycle (`runEnded`, `queueDrained`). */
  private structureWaiting = false;
  /** The reconciliation left the rest to the next cycle. It comes at once after
   * one that succeeded; a failed one is tried again after its pause. */
  private structureNext = false;
  /** The checkouts whose directory the last cycle could not move (`to`) or
   * delete (null) yet, since something uses it or for what `message` says, or
   * can't move at all, since this disk can't hold the new name (`unheld`), and
   * those that are `leaving`. */
  private waitingCheckouts: WaitingCheckout[] = [];
  /** Those the log named last. */
  private waitingLogged = "[]";
  private closing: Promise<void> | null = null;
  /** Cycles wait for `start`: its watcher must be ready before the first
   * full scan, or a change in between would go unseen. */
  private started = false;
  /** The checkouts the scope last knew, to notice when they change. */
  private checkoutKey = "";
  /** Paths the engine itself is writing or wrote lately (the apply step):
   * until when, and what the path holds since (`pending` while the write is
   * under way). Oldest first: each write moves its path to the end. */
  private readonly echo = new Map<string, { until: number; holds: StatRow | "absent" | "directory" | "pending" }>();
  /** Carries waiting for the server's `createDirectory`, by
   * source directory: the trees prepared for it, and the deadline its first
   * `prepareBranch` set. No publication runs meanwhile. */
  private readonly carries = new Map<string, { trees: Set<string>; until: number }>();
  private carryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The requests of `sync` calls whose cycle takes every dirty path,
   * settled or not: the first cycle whose request reaches one does. */
  private readonly takeAllRequests = new Set<number>();
  /** The scans that stand in for watching (`scheduleStandInScan`): when
   * the next is due (engine clock), how many in a row found nothing, and the
   * last one. */
  private standIn: { nextAt: number; idle: number; last: StandInScan | null } = { nextAt: Infinity, idle: 0, last: null };
  /** The next cycle scans the subtrees the watcher leaves unwatched. */
  private unwatchedScan = false;
  /** Each checkout's last activity (epoch milliseconds): a change reported
   * or found there, a file tool's write, a run that ended there; before any,
   * when its Git last wrote its index or reflog, or as an earlier process
   * saved it (`savedActivity`). Past the Linux watcher's limit, the most active
   * checkouts are watched and the least active ones scanned (`rankOf`,
   * `adoptActive`, `roomFor`). */
  private readonly activity = new Map<string, number>();
  /** There is some that the state doesn't have yet. */
  private activityUnsaved = false;
  /** Checkouts with activity lately that may have unwatched subtrees, and
   * when each last tried to have them watched. */
  private readonly adoptPending = new Set<string>();
  private readonly adoptTried = new Map<string, number>();
  private adoptTimer: ReturnType<typeof setTimeout> | null = null;
  /** A failed watcher's next start, and the wait before the one after. */
  private watcherTimer: ReturnType<typeof setTimeout> | null = null;
  private watcherRetryMs = WATCHER_RETRY_MS;
  /** The unwatched subtrees the log last spoke of (0: none). */
  private loggedUnwatched = 0;
  /** The burst check's sizes of unsettled paths, against one base root
   * (null: nothing is there, whatever the base). */
  private burstSizes: { root: string; sizes: Map<string, { changedAt: number; bytes: number | null }> } = { root: "", sizes: new Map() };
  /** Files of the base that left their paths lately: what a file at a new
   * path is recognized as moved content by (`moves.ts`). */
  private readonly departures = new DepartureLedger();
  /** The next look at what a large-content stop waiting for its recheck
   * named (`LARGE_CONTENT_RECHECK`). */
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  /** What a large-content stop that ended at its recheck still held then,
   * and until when a stop naming it is reported at once (engine clock). */
  private stayed: { paths: string[]; until: number } | null = null;
  private reportTimer: ReturnType<typeof setTimeout> | null = null;
  private reportRetryMs = REPORT_RETRY_MS;
  private reportProblem: string | null = null;
  private seedRetryMs = SEED_RETRY_MS;
  /** Each checkout's tracked files over the file limit (`oversized.ts`), as
   * last listed (`lfs`: those that are Git LFS content; `pointers`: of
   * those, the ones that hold their pointer here), and the checkouts
   * waiting to be listed and restored. */
  private readonly oversized = new Map<string, { paths: string[]; missing: string[]; lfs: string[]; pointers: string[] }>();
  private readonly oversizedDue = new Set<string>();
  private oversizedRun: Promise<void> | null = null;
  private readonly oversizedProblems = new Map<string, string>();
  private constructor(
    private readonly options: WorkspaceSyncOptions,
    private readonly state: SyncState,
    private readonly objects: LocalObjectStore,
  ) {
    this.rules = options.rules ?? diskRules();
    if (this.rules.virusScanner) {
      this.scanner = new VirusScanner({ store: objects, workspaceRoot: options.workspaceRoot, staging: path.join(options.stateDirectory, "staging") });
      this.refused = this.savedRefused();
    }
    this.leaving = new LeavingCheckouts({
      workspaceRoot: options.workspaceRoot, objects,
      isLeftOut: async (file, isDirectory) => (await options.inclusion.decide(file, isDirectory)) === "excluded",
    });
    this.lost = this.savedLost();
    const { inclusion } = options;
    this.missing = new MissingFiles({
      workspaceRoot: options.workspaceRoot, objects, saved: state.meta(MISSING),
      checkoutOf: (file) => inclusion.checkoutOf(file), checkoutRoots: () => inclusion.checkoutRoots(), isLeaving: (checkout) => this.leaving.has(checkout),
      readIndex: (checkout) => inclusion.invalidateCheckout(checkout), isGits: (file) => inclusion.leftIndex(file),
      isLeftOut: (file) => this.outOfScope(file, false, { absent: true }),
    });
    inclusion.rulesOfMissing = async (directory) => {
      const file = joinPath(directory, ".gitignore"), root = inclusion.checkoutOf(file) ? null : state.meta("oursRoot");
      const entry = root && state.hydrated() ? await entryAt(objects, root, file) : null;
      return entry && !isDirectoryMode(entry.mode) ? { id: entry.id, content: await objects.blob(entry.id) } : null;
    };
    if (!this.rules.executableBit) state.indexSpecialFiles();
    // New content settles on the quiet of new content in its scope: a log or
    // database file written all the time, already known, must not hold every
    // new file of its checkout back for good.
    this.dirty = new DirtyPaths({ quietMs: QUIET_MS, scopeOf: (file) => this.scopeOf(file), classify: (file) => this.classify(file), scopeEvents: "new" });
    this.lookFirst = !!state.unflushed();
  }
  static async open(options: WorkspaceSyncOptions) {
    await fs.mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
    const state = SyncState.open(path.join(options.stateDirectory, SYNC_STATE_DATABASE), { userId: options.userId, installationId: options.installationId });
    const objects = await LocalObjectStore.open(path.join(options.stateDirectory, "objects"));
    // Scratch space of an earlier process: line merges, the apply step's
    // temporary files (on the workspace's file system), the copies of what
    // checkout writes that a comparison made (`compareWithCheckout`), and
    // the scratch repositories that judge attributes (`lfsFilteredByFiles`).
    // The apply step's can hold most of a first copy, so it is deleted
    // beside the start.
    const scratch = (name: string) => path.join(options.stateDirectory, name);
    await renameDirectory(scratch("staging"), scratch(`${DISCARDED}${randomUUID()}`)).catch(() => undefined);
    void fs.readdir(options.stateDirectory).then(async (names) => {
      for (const name of names) if (name.startsWith(DISCARDED)) await removeDirectory(scratch(name), { force: true });
    }).catch(() => undefined);
    for (const name of ["merge", "staging", "compare", "attributes"]) {
      await removeDirectory(scratch(name), { force: true });
      await fs.mkdir(scratch(name), { recursive: true, mode: 0o700 });
    }
    return new WorkspaceSync(options, state, objects);
  }
  private log(line: string) {
    this.options.log?.(line);
  }

  // ---- Triggers -------------------------------------------------------------

  /** Starts watching, then runs the first cycle: cycles asked for before wait
   * for it. It looks at the workspace's own files and at the checkout used last,
   * the next ones at the other checkouts (`takeLooks`). */
  async start() {
    if (this.started || this.closed) return;
    this.installed = await this.options.host.checkouts();
    this.pruneAttributeState();
    this.updateCheckouts(null);
    // The checkouts used last are looked at first and, past the Linux watcher's
    // limit, watched first.
    this.seedActivity();
    this.beginFirstLook();
    this.watcher = this.createWatcher();
    // Never rejects: a watcher that cannot work leaves mode "none", and the
    // workspace is scanned instead.
    await this.watcher.start();
    const watching = this.watcher.state();
    if (watching.mode === "none") {
      this.log(`workspace watcher unavailable, the workspace is scanned instead: ${watching.error ?? "no supported mode"}`);
      this.scheduleWatcherRestart();
    }
    this.logUnwatched();
    this.watchCheckouts();
    this.watched = await identityOf(this.options.workspaceRoot, true);
    this.started = true;
    this.fullScan = true;
    this.trigger();
    // Tracked files over the file limit come from each checkout's Git; the
    // Git LFS downloads to retry from before a restart with them.
    this.loadLfsRetries();
    this.requestOversized(this.installed.map((checkout) => checkout.root).filter((root) => !this.notLookedAt.has(root)));
  }
  /** At a start, every checkout this worker holds is to be looked at, but for
   * those that a reset writes again: they are scanned once they take part. Not
   * where a cycle needs all of the workspace at once: a first copy that isn't
   * complete, the merge after a restore of the server's database, and a worker
   * that stopped, whose repair is about whatever the disk holds (`lookOnce`). */
  private beginFirstLook() {
    if (!this.state.hydrated() || this.state.stop() || this.restoreRebase()) return;
    for (const directory of this.withoutFrozen(this.state.checkouts().map((row) => row.directory))) {
      this.notLookedAt.add(directory);
      this.masked.add(directory);
    }
    if (!this.notLookedAt.size) return;
    this.firstLook = { startedAt: Date.now(), checkouts: this.notLookedAt.size, next: 1, fixed: Infinity };
    this.log(`workspace synchronization looks at ${this.notLookedAt.size.toLocaleString("en-US")} checkout${this.notLookedAt.size === 1 ? "" : "s"}, those used last first; each synchronizes from then on`);
  }
  /** Those of `directories` that no reset holds, nor holds one they lie in. */
  private withoutFrozen(directories: Iterable<string>): string[] {
    const frozen = [...this.options.host.frozen(), ...this.freezes.keys()];
    return [...directories].filter((directory) => !frozen.some((root) => within(directory, root)));
  }
  /** Those of them that a cycle can look at now. The ones first that somebody
   * waits for, or whose files aren't all here, then those used last. */
  private toLookAt(): string[] {
    if (!this.notLookedAt.size) return [];
    const soon = new Set([...this.lookSoon, ...this.state.incomplete(), ...this.lost.keys()]);
    const used = (directory: string) => this.activity.get(directory) ?? 0;
    return this.withoutFrozen(this.notLookedAt)
      .sort((left, right) => Number(soon.has(right)) - Number(soon.has(left)) || used(right) - used(left) || (left < right ? -1 : 1));
  }
  /** The checkouts that this cycle looks at. From now on they take part, and on
   * Linux they are watched before they are looked at: a change after the look
   * is reported. `asked`: somebody waits for them (`sync`). */
  private async takeLooks(asked: boolean): Promise<string[]> {
    if (!this.firstLook || (!asked && this.pausing)) return [];
    const looks = this.toLookAt().slice(0, this.firstLook.next);
    // One in another's folder takes part only once that one does.
    for (const directory of [...looks]) for (let above = parentOf(directory); above; above = parentOf(above)) if (this.notLookedAt.has(above) && !looks.includes(above)) looks.push(above);
    for (const directory of looks) {
      this.notLookedAt.delete(directory);
      this.masked.delete(directory);
    }
    await this.watchLooks(looks);
    return looks;
  }
  /** On Linux, nobody told of changes in them until now, those of ignore rules
   * that somebody had read included: they decide what is watched. */
  private async watchLooks(looks: readonly string[]) {
    this.options.inclusion.forgetRulesIn(looks);
    await this.watcher?.watch(looks);
  }
  /** After a cycle that looked at `looks` in `ms`: their Git history follows
   * (`afterCycle`) and the files that they have from their own Git, and the next
   * cycle takes as many as fit in LOOK_MS, or in as long as it needs for
   * everything else where that is more, such as on a busy disk. */
  private lookedAt(looks: readonly string[], ms: number) {
    this.followLooks(looks);
    const look = this.firstLook;
    if (!look) return;
    look.fixed = Math.min(look.fixed, Math.max(0, ms - this.readMs));
    if (looks.length >= look.next) look.next = Math.max(1, Math.min(LOOKS_MAX, looks.length * 2, Math.floor((looks.length * Math.max(LOOK_MS, look.fixed)) / Math.max(1, ms - look.fixed))));
    if (this.toLookAt().length) return;
    const { startedAt, checkouts } = look;
    this.firstLook = null;
    // A reset holds what is left, and what it holds is scanned after it anyway.
    this.notLookedAt.clear();
    this.lookSoon.clear();
    this.log(`workspace synchronization has looked at all ${checkouts.toLocaleString("en-US")} checkout${checkouts === 1 ? "" : "s"}, ${spanText(Date.now() - startedAt)} after it started`);
    this.options.onStateChange?.();
  }
  private followLooks(looks: readonly string[]) {
    for (const directory of looks) {
      this.lookSoon.delete(directory);
      if (this.history !== "all") this.history.add(directory);
    }
    this.requestOversized(this.installed.map((checkout) => checkout.root).filter((root) => looks.includes(root)));
  }
  /** Waits until `directory` had its turn, which is next then. Fails with the
   * cycle that was to look at it, or transiently while another carry keeps
   * cycles from that. */
  private async turnOf(directory: string) {
    const deadline = performance.now() + SYNC_CARRY_WAIT_MS;
    while (this.toLookAt().includes(directory)) {
      // One that only interrupts the look; any other stop ends it.
      await this.recheckSettled(deadline);
      if (!this.notLookedAt.has(directory)) return;
      this.lookSoon.add(directory);
      this.takeAllRequests.add(this.requests + 1);
      const cycle = await this.nextCycle();
      if (!this.notLookedAt.has(directory)) return;
      if ("error" in cycle) throw cycle.error;
      if (performance.now() >= deadline) throw new WorkspaceError("carry_pending", `${JSON.stringify(directory)} can't be read yet: what others changed in it since this worker started comes in once another new branch has its checkout; try again in a moment`, true);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  /** Ends the first look before its time: all that this worker holds takes part
   * from now on, and the next full scan reads what is left. For a stop: else its
   * repair would be about the checkouts looked at so far, and the next stop about
   * the next ones. And for a rebase after a restore, which one merge does.
   * Answers the checkouts whose turn hadn't come. */
  private async endFirstLook(): Promise<string[]> {
    if (!this.firstLook) return [];
    const rest = this.withoutFrozen(this.notLookedAt);
    this.firstLook = null;
    this.notLookedAt.clear();
    if (!rest.length) return rest;
    for (const directory of rest) this.masked.delete(directory);
    this.followLooks(rest);
    this.fullScan = true;
    await this.watchLooks(rest);
    return rest;
  }
  /** From now until `resumeCycles` no cycle starts by itself: neither for changes, nor
   * for what others publish, nor for more of the first look. One that somebody
   * waits for runs. Resolves once the cycle that runs now has ended. An update
   * needs that moment, which doesn't come by itself while the first look goes on
   * or other workers publish all the time: one cycle follows the other then. */
  async pauseCycles(): Promise<void> {
    this.pausing = true;
    this.endBusyWait();
    await this.running;
  }
  resumeCycles() {
    if (!this.pausing) return;
    this.pausing = false;
    this.trigger();
  }
  private pausing = false;
  /** Whether cycles wait for `resumeCycles`. */
  private paused(): boolean {
    return this.pausing && !this.waiters.length && !this.confirmation;
  }
  /** How far the first look is, for whoever shows it; null once it is through. */
  firstLookReport(): { startedAt: string; checkouts: number; looked: number } | null {
    if (!this.firstLook) return null;
    const { startedAt, checkouts } = this.firstLook;
    return { startedAt: new Date(startedAt).toISOString(), checkouts, looked: Math.max(0, checkouts - this.notLookedAt.size) };
  }
  private createWatcher() {
    return new WorkspaceWatcher({
      root: this.options.workspaceRoot,
      shouldWatch: async (directory: string) => !this.isMasked(directory) && (await this.options.inclusion.decide(directory, true)) !== "excluded",
      onEvents: (events: WatchEvent[]) => {
        try {
          this.events(events);
        } catch (error) {
          // The next cycle says what is wrong with the state, and reads everything.
          this.log(`watcher events deferred: ${error instanceof Error ? error.message : String(error)}`);
          this.fullScan = true;
          this.trigger();
        }
      },
      onRescan: (reason: string) => {
        this.log(`workspace watcher: ${reason}; scanning the workspace`);
        this.fullScan = true;
        this.trigger();
        if (this.watcher?.state().mode === "none") this.scheduleWatcherRestart();
      },
      onUnwatched: () => this.unwatchedChanged(),
      rank: (directory: string) => this.rankOf(directory),
      ...(this.options.gitRoot ? { externalHolder: this.options.gitRoot } : {}),
    });
  }
  /** A poll answer's `workspace`: a newer snapshot or a changed inventory
   * revision starts a cycle (a stopped worker only reads the snapshot again
   * when it moved, for status and to drop problems of deleted checkouts). */
  observe(answer: { sequence: number; inventoryRevision: number }) {
    const previous = this.observed;
    this.observed = answer;
    const revised = !!previous && previous.inventoryRevision !== answer.inventoryRevision;
    if (revised) this.history = "all";
    const moved = !previous || previous.sequence !== answer.sequence;
    if (revised || (moved && answer.sequence !== this.baseSequence())) this.trigger();
    // Not every system says that somebody moved the workspace's folder, or all of
    // the worker's. The cycle says so.
    else if (this.started && !this.running && this.lastError?.code !== WORKER_FOLDER_GONE_CODE)
      void Promise.all([this.isElsewhere(), this.hasOwnState()]).then(([isElsewhere, hasState]) => {
        if (isElsewhere || !hasState) this.trigger();
      }, () => undefined);
  }
  private baseSequence(): number | null {
    try {
      return this.state.base()?.sequence ?? null;
    } catch {
      return null;
    }
  }
  /** One of the authority's queues ran empty: a checkout removal or move
   * that waited for a local Git operation is tried again. */
  queueDrained() {
    if (this.structureWaiting && !this.closed && !this.isStopped()) this.trigger();
  }
  /** Paths the worker's own file tools wrote: taken at once. */
  wrote(paths: Iterable<string>) {
    const scopes = new Set<string>();
    for (const file of paths)
      if (!workspacePathViolation(file)) {
        this.dirty.mark(file, "tool", performance.now());
        scopes.add(this.options.inclusion.scopeOf(file));
      }
    this.noteActivity(scopes);
    this.trigger();
  }
  /** A shell or terminal run starts in `directory` (absolute): somebody works
   * in that checkout, so it is looked at next, if it wasn't since the start. */
  runStarted(directory: string) {
    const relative = this.firstLook && this.relative(directory);
    if (typeof relative === "string") this.noteActivity([this.options.inclusion.scopeOf(relative)]);
  }
  /** A shell or terminal run ended in `directory` (absolute). What it wrote
   * in its scope (its checkout, or the root's own scope) settled: with a
   * working watcher, whose events named those paths, they are taken at
   * once, without waiting for their quiet; other scopes' paths keep waiting
   * for theirs (a burst in a checkout is measured whole however many root
   * commands end). Without a watcher, the run's checkout (or the root) gets
   * a stat scan, and so do the subtrees of its scope that the
   * Linux watcher leaves unwatched past its limit (no event names what the
   * run wrote there). */
  runEnded(directory: string) {
    const relative = this.relative(directory);
    if (relative === null) return;
    const scope = this.options.inclusion.scopeOf(relative);
    const now = performance.now();
    if (this.watcher && this.watcher.state().mode !== "none") {
      this.dirty.promote(scope, now);
      for (const root of this.watcher.unwatchedRoots()) {
        // The whole scope is unwatched (an ancestor of it is).
        if (within(scope, root)) this.dirty.markScan(scope, now);
        // An unwatched subtree of the scope's own: not one above other checkouts.
        else if (within(root, scope) && this.options.inclusion.scopeOf(root) === scope && (scope || !this.holdsCheckouts(root))) this.dirty.markScan(root, now);
      }
    } else this.dirty.markScan(scope, now);
    this.noteActivity([scope]);
    this.trigger();
  }
  /** Polls work again after failing. A working watcher missed nothing
   * meanwhile: its events kept marking paths, failed cycles mark theirs
   * again, and where it lost events it asked for a scan itself. Only the
   * subtrees that the Linux watcher leaves unwatched are scanned. Without a
   * watcher, a full stat scan. */
  reconnected() {
    if ((this.watcher?.state().mode ?? "none") === "none") this.fullScan = true;
    else this.unwatchedScan = true;
    this.history = "all";
    this.trigger();
  }
  private relative(absolute: string): string | null {
    const relative = path.relative(this.options.workspaceRoot, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return relative.split(path.sep).join("/");
  }

  // ---- Past the watcher's limit ----------------------------------------------

  /** Each installed checkout's activity before this process saw any: when a
   * command last started there, its Git last wrote its index or HEAD's reflog,
   * or somebody changed a file there while an earlier process ran. */
  private seedActivity() {
    const used = this.options.host.lastUsed?.(), saved = this.savedActivity();
    for (const checkout of this.installed) {
      if (this.activity.has(checkout.root) || !(checkout.gitDir || used?.has(checkout.root) || saved.has(checkout.root))) continue;
      let at = Math.max(used?.get(checkout.root) ?? 0, saved.get(checkout.root) ?? 0);
      for (const file of checkout.gitDir ? [path.join(checkout.gitDir, "index"), path.join(checkout.gitDir, "logs", "HEAD")] : []) {
        try {
          at = Math.max(at, statSync(file).mtimeMs);
        } catch {
          // Not there: no activity known.
        }
      }
      this.activity.set(checkout.root, at);
    }
  }
  /** The latest activity that a cycle saved with its changes (`save`): an
   * editor's leaves no other trace. */
  private savedActivity(): ReadonlyMap<string, number> {
    return new Map(JSON.parse(this.state.meta("activity") ?? "[]") as Array<[string, number]>);
  }
  /** The watcher's order of siblings (highest first): a checkout's
   * directories by its last activity, a directory above checkouts by its
   * most recently active one, and the workspace root's own directories
   * before all of them. Before the first cycle (a first copy) the checkouts
   * known are those with activity. */
  private rankOf(directory: string): number {
    let checkout = this.options.inclusion.checkoutOf(directory);
    for (let candidate = directory; checkout === null && candidate; candidate = parentOf(candidate)) if (this.activity.has(candidate)) checkout = candidate;
    if (checkout !== null) return this.activity.get(checkout) ?? 0;
    let best: number | null = null;
    for (const root of new Set([...this.options.inclusion.checkoutRoots(), ...this.activity.keys()])) if (within(root, directory)) best = Math.max(best ?? 0, this.activity.get(root) ?? 0);
    return best ?? Number.MAX_SAFE_INTEGER;
  }
  /** Whether a checkout root lies at or beneath `directory`. */
  private holdsCheckouts(directory: string) {
    return this.options.inclusion.checkoutRoots().some((root) => within(root, directory));
  }
  /** Something changed in these scopes (checkout roots; the workspace root's
   * own scope `""` counts for nothing): their activity is now, and those the
   * watcher leaves (partly) unwatched past its limit are watched, in place
   * of checkouts idle longer (`adoptActive`). */
  private noteActivity(scopes: Iterable<string>) {
    const now = Date.now();
    let partial: boolean | undefined;
    for (const scope of scopes) {
      if (!scope) continue;
      this.activity.set(scope, now);
      this.activityUnsaved = true;
      partial ??= !!this.watcher?.state().unwatched;
      if (partial) this.adoptPending.add(scope);
    }
    if (!this.adoptPending.size || this.adoptTimer || this.closed) return;
    this.adoptTimer = setTimeout(() => {
      this.adoptTimer = null;
      void this.adoptActive().catch((error) => this.log(`workspace watcher: watching an active checkout deferred: ${error instanceof Error ? error.message : String(error)}`));
    }, ADOPT_DELAY_MS);
    this.adoptTimer.unref?.();
  }
  /** Has the unwatched subtrees of the checkouts active lately watched,
   * releasing checkouts idle for RELEASE_IDLE_MS to make room (`roomFor`):
   * their changes come from the scans from then on. A checkout that found no
   * room tries again no sooner than ADOPT_RETRY_MS. */
  private async adoptActive() {
    const watcher = this.watcher;
    const scopes = [...this.adoptPending];
    this.adoptPending.clear();
    if (!watcher || this.closed || !watcher.state().unwatched) return;
    const now = Date.now();
    for (const [scope, at] of this.adoptTried) if (now - at >= ADOPT_RETRY_MS) this.adoptTried.delete(scope);
    for (const scope of scopes) {
      const unwatchedHere = () => watcher.unwatchedRoots().filter((root) => within(root, scope) || within(scope, root));
      if (this.closed || this.watcher !== watcher || this.adoptTried.has(scope) || !unwatchedHere().length) continue;
      this.adoptTried.set(scope, now);
      const released: string[] = [];
      const adopted = await watcher.adopt(scope, (target) => {
        const victim = this.roomFor(target);
        if (victim) released.push(victim);
        return victim;
      });
      if (!adopted) continue;
      const left = unwatchedHere().length;
      const instead = released.length
        ? `, in place of ${released.length === 1 ? "a checkout" : `${released.length} checkouts`} idle for ${RELEASE_IDLE_MS / 60_000} minutes or more (${released.slice(0, 3).map((root) => JSON.stringify(root)).join(", ")}${released.length > 3 ? ", …" : ""}), scanned from now on`
        : "";
      this.log(`workspace watcher: ${JSON.stringify(scope)} changed, so it is watched${left ? ` as far as the watch limit allows (${left} of its subtrees stay unwatched)` : ""}${instead}`);
    }
  }
  /** The checkout to stop watching so that `target` can be: the one idle
   * longest, for at least RELEASE_IDLE_MS, that neither holds nor lies in
   * it; null when none is. */
  private roomFor(target: string): string | null {
    const watcher = this.watcher;
    if (!watcher) return null;
    const now = Date.now();
    let victim: string | null = null;
    let oldest = Infinity;
    for (const root of this.options.inclusion.checkoutRoots()) {
      if (within(root, target) || within(target, root) || !watcher.isWatched(root)) continue;
      const at = this.activity.get(root) ?? 0;
      if (now - at < RELEASE_IDLE_MS || at >= oldest) continue;
      oldest = at;
      victim = root;
    }
    return victim;
  }
  /** The watcher's unwatched subtrees changed: the log says so when there
   * come to be some or none, and their scans are scheduled. */
  private unwatchedChanged() {
    if (this.closed) return;
    this.logUnwatched();
    this.scheduleStandInScan(null);
  }
  private logUnwatched() {
    const watching = this.watcher?.state();
    const subtrees = watching?.unwatched?.subtrees ?? 0;
    if (subtrees && !this.loggedUnwatched && watching?.unwatched)
      this.log(`workspace watcher: watching ${watching.directories.toLocaleString("en-US")} directories, ${watchLimitText(watching.unwatched.limit)}; the rest of the synchronized directories (${subtrees.toLocaleString("en-US")} subtrees) stay unwatched and are scanned instead, at most ${STAND_IN_DUTY * 100}% of the time, so their changes can take minutes to publish. ${watchLimitAdvice(watching.unwatched.limit)}`);
    else if (!subtrees && this.loggedUnwatched) this.log("workspace watcher: every synchronized directory is watched again");
    this.loggedUnwatched = subtrees;
  }
  /** A Linux or Windows watcher that failed is started again later (the scans
   * stand in meanwhile): what failed (its instance, its reader thread, a
   * watch) may work again. */
  private scheduleWatcherRestart() {
    if (this.closed || this.watcherTimer || (process.platform !== "linux" && process.platform !== "win32")) return;
    const watching = this.watcher?.state();
    if (!watching?.ready || watching.mode !== "none" || watching.error === "closed") return;
    const wait = this.watcherRetryMs;
    this.watcherRetryMs = Math.min(wait * 2, WATCHER_RETRY_MAX_MS);
    this.watcherTimer = setTimeout(() => {
      this.watcherTimer = null;
      void this.scope.runInAsyncScope(() => this.restartWatcher()).catch((error) => this.log(`workspace watcher did not start again: ${error instanceof Error ? error.message : String(error)}`));
    }, wait);
    this.watcherTimer.unref?.();
  }
  private async restartWatcher(isOther = false) {
    if (this.closed || (!isOther && this.watcher?.state().mode !== "none")) return;
    this.watcher?.close();
    const watcher = this.createWatcher();
    this.watcher = watcher;
    this.loggedUnwatched = 0;
    await watcher.start();
    if (this.closed || this.watcher !== watcher) return watcher.close();
    const watching = watcher.state();
    if (watching.mode === "none") {
      // The scans that stand in for watching keep their schedule.
      this.log(`workspace watcher still unavailable, the workspace is scanned instead: ${watching.error ?? "no supported mode"}`);
      this.scheduleWatcherRestart();
      return;
    }
    this.log(`workspace watcher works again: ${watching.directories.toLocaleString("en-US")} directories watched`);
    this.watcherRetryMs = WATCHER_RETRY_MS;
    this.logUnwatched();
    this.watchCheckouts();
    // What changed before its watches were in place.
    this.fullScan = true;
    this.trigger();
  }
  private events(events: WatchEvent[]) {
    const echoes: string[] = [];
    const scopes = new Set<string>();
    let keptAside = false;
    for (const event of events) {
      if ("external" in event) {
        // A copy of a kept checkout moved aside, or the directory holding it,
        // changed: the next cycle forgets one that is gone.
        if (!keptAside && this.keptAsideParents().some((directory) => insideDirectory(event.external, directory))) keptAside = true;
        if (PACKED_REFS.test(event.external)) continue;
        // A checkout's index, HEAD or reflog (its Git data) or its info/exclude.
        for (const checkout of this.installed) {
          const inGit = checkout.gitDir && insideDirectory(event.external, checkout.gitDir);
          const inCommon = checkout.commonDir && insideDirectory(event.external, path.join(checkout.commonDir, "info"));
          if (!inGit && !inCommon) continue;
          if (inGit) scopes.add(checkout.root);
          this.options.inclusion.invalidateCheckout(checkout.root);
          // Attributes come from `.gitattributes` files and info/attributes,
          // never from the index or HEAD: only a change in info/ drops the
          // lfs verdicts (`git status` writes the index).
          if ([checkout.commonDir, checkout.gitDir].some((directory) => directory && insideDirectory(event.external, path.join(directory, "info")))) this.lfsAttributes.delete(checkout.root);
          this.dirty.markScan(checkout.root, performance.now());
          // What is synchronized beneath it may have changed (tracked paths, submodules).
          void this.watcher?.recheck(checkout.root).catch(() => undefined);
          if (this.history !== "all") this.history.add(checkout.root);
          // A history step may have brought tracked files over the file limit.
          if (inGit) this.requestOversizedSoon(checkout.root);
        }
        continue;
      }
      const file = event.path;
      if (!file || platformEntryOf(file, (directory) => this.isCheckoutRoot(directory))) {
        if (file?.endsWith("/.git") && this.isCheckoutRoot(parentOf(file))) void this.gitChanged(file);
        continue;
      }
      // The rules of one that is gone hold until the cycle that finds it deleted
      // (`followIgnoreFiles`): it may go with the folder it is in, and a scan now
      // would read the rest in the middle of that.
      if ((file === ".gitignore" || file.endsWith("/.gitignore")) && !(this.isGone(file) && this.state.hasStat(file))) {
        const directory = parentOf(file);
        this.options.inclusion.invalidateDirectory(directory);
        this.dirty.markScan(directory, performance.now());
        void this.watcher?.recheck(directory).catch(() => undefined);
      }
      // Attributes name the Git LFS filter (`keptLfsPointer`): the files
      // beneath are looked at again.
      if (file === ".gitattributes" || file.endsWith("/.gitattributes")) {
        const root = this.options.inclusion.checkoutOf(file);
        if (root && this.lfsAttributes.delete(root)) this.dirty.markScan(parentOf(file), performance.now());
      }
      // A path the engine wrote lately: told apart from a change below.
      if (this.echo.has(file)) echoes.push(file);
      else {
        this.dirty.mark(file, "watcher", performance.now());
        // A subtree watched again is scanned, but nothing changed there for it.
        if (!event.adopted) scopes.add(this.options.inclusion.scopeOf(file));
      }
    }
    if (echoes.length) void this.markEchoes(echoes).catch((error) => this.log(`watcher event deferred: ${error instanceof Error ? error.message : String(error)}`));
    this.noteActivity(scopes);
    if (keptAside) this.trigger();
    this.schedule();
    this.scheduleBurstCheck();
  }
  private isGone(file: string): boolean {
    try {
      return !lstatSync(path.join(this.options.workspaceRoot, file), { throwIfNoEntry: false });
    } catch {
      return false;
    }
  }
  /** The `.git` of a checkout changed: where it is gone, or names a worktree
   * that is (the folder's old copy was moved back), the host sets it up again
   * (`isWhole`). */
  private async gitChanged(file: string) {
    const isThere = (target: string) => fs.lstat(target).then(() => true, (error: unknown) => !vanished(error));
    const pointer = await fs.readFile(path.join(this.options.workspaceRoot, file), "utf8").catch((error: unknown) => (vanished(error) ? null : ""));
    const names = pointer === null ? null : /^gitdir: (.+?)\s*$/.exec(pointer)?.[1];
    if (names === undefined || (names !== null && (await isThere(names)))) return;
    this.setUpDue = true;
    this.dirty.mark(file, "watcher", performance.now());
    this.trigger();
  }
  /** Events for paths the engine wrote within ECHO_MS: an echo of its own
   * write while the path still holds what it wrote (then it settles as a
   * known path), else a change like any other (the path is classified again:
   * a file regenerated where the engine just deleted one is new content). */
  private async markEchoes(paths: readonly string[]) {
    for (const file of paths) {
      if (this.closed) return;
      const entry = this.echo.get(file);
      if (entry && !(await this.holdsOwnWrite(file, entry))) {
        this.echo.delete(file);
        this.dirty.reclassify(file, performance.now());
      }
      this.dirty.mark(file, "watcher", performance.now());
    }
    this.schedule();
    this.scheduleBurstCheck();
  }
  /** Whether `file` still holds the engine's write `entry` (a write under way counts). */
  private async holdsOwnWrite(file: string, entry: { until: number; holds: StatRow | "absent" | "directory" | "pending" }, known?: BigIntStats | null) {
    if (entry.until < performance.now()) return false;
    if (entry.holds === "pending") return true;
    const stat = known !== undefined ? known : await fs.lstat(path.join(this.options.workspaceRoot, file), { bigint: true }).catch(() => null);
    if (entry.holds === "absent") return !stat;
    if (entry.holds === "directory") return !!stat?.isDirectory();
    return !!stat && !stat.isDirectory() && asRecorded(stat, entry.holds);
  }
  private isCheckoutRoot(directory: string) {
    return !!this.current?.checkouts[directory] || this.installed.some((checkout) => checkout.root === directory);
  }
  private isMasked(file: string, except?: string | ReadonlySet<string>) {
    return this.masked.covers(file, except);
  }
  /** The checkouts' Git directories, watched for their index and info/exclude,
   * and the directories holding copies of kept checkouts moved aside. A
   * repository made by the worker has no `info` directory. It is made here:
   * one that isn't there can't be watched, so an `info/exclude` somebody
   * writes later would go unseen, and what it leaves out be published. */
  private watchCheckouts() {
    const external = new Set<string>();
    for (const checkout of this.installed) {
      if (checkout.gitDir) {
        external.add(checkout.gitDir);
        external.add(path.join(checkout.gitDir, "logs"));
      }
      const info = checkout.commonDir && path.join(checkout.commonDir, "info");
      if (!info || external.has(info)) continue;
      external.add(info);
      try {
        mkdirSync(info);
      } catch {
        // It is there already, or the repository isn't (yet).
      }
    }
    for (const directory of this.keptAsideParents()) external.add(directory);
    this.watcher?.setExternal([...external]);
  }
  /** On Linux, the directories holding copies of kept checkouts moved aside:
   * their watch stops at the excluded copies, so a copy's deletion
   * starts a cycle (which forgets it) only through a watch of its parent.
   * macOS's recursive watch reports it as it is. */
  private keptAsideParents(): string[] {
    if (this.watcher?.state().mode !== "directories") return [];
    return [...new Set(this.restoreKept().flatMap((entry) => (entry.aside ? [path.join(this.options.workspaceRoot, ...parentOf(entry.directory).split("/"))] : [])))];
  }
  /** Folders made whole (`folders.ts`) that no cycle has looked at since,
   * with how many files each holds. The watcher reports them, or the directory
   * that was made for them, once it watches everything in it; what changed
   * there before shows only in a scan. */
  private readonly madeWhole = new Map<string, number>();
  /** Notes one, right before it is moved into its place: nothing in it was
   * decided by its own rules yet, and the watcher asks once it is there.
   * Again right after: a flush meanwhile did not see the move. */
  private readonly ownFolder = ({ path: folder, files, rules }: { path: string; files: number; rules: string[] }, placed: boolean) => {
    this.unflushed.set(folder, ++this.madeFolders);
    if (placed) return;
    this.madeWhole.set(folder, files);
    for (const file of rules) {
      this.options.inclusion.invalidateDirectory(parentOf(file));
      const root = this.options.inclusion.checkoutOf(file);
      if (root) this.lfsAttributes.delete(root);
    }
  };
  /** What a cycle looks at now of what is due: only some of the folders made
   * whole, up to LOOK_AGAIN_FILES files. The next cycles look at the others,
   * so that no change elsewhere waits until all of a first copy was looked at.
   * A directory that holds such folders is taken apart for that: into what it
   * has on the disk, and what the disk tree says it has. */
  private async inParts({ paths, scans }: DirtyTake): Promise<DirtyTake> {
    if (!this.madeWhole.size) return { paths, scans };
    const above = new Set<string>(), root = this.state.meta("oursRoot");
    for (const folder of this.madeWhole.keys()) for (let directory = parentOf(folder); directory; directory = parentOf(directory)) above.add(directory);
    let files = 0;
    const some = async (due: readonly string[]): Promise<string[]> => {
      const now: string[] = [];
      for (const file of due) {
        const held = this.madeWhole.get(file);
        // Ripe at once, for the next cycle.
        if (held !== undefined && files && files + held > LOOK_AGAIN_FILES) this.dirty.mark(file, "tool", performance.now());
        else if (held !== undefined || !above.has(file)) {
          files += held ?? 0;
          this.madeWhole.delete(file);
          now.push(file);
        } else {
          const listed = await fs.readdir(path.join(this.options.workspaceRoot, file)).catch((error: unknown) => (vanished(error) ? [] : null));
          // One that can't be listed stays whole: the cycle says what that means.
          if (!listed) {
            now.push(file);
            continue;
          }
          const entry = root ? await entryAt(this.objects, root, file) : null, names = new Set(listed.map((name) => (process.platform === "darwin" ? name.normalize("NFC") : name)));
          if (entry && isDirectoryMode(entry.mode)) for (const { name } of await this.objects.tree(entry.id)) names.add(name);
          now.push(...(await some([...names].map((name) => `${file}/${name}`))));
        }
      }
      return now;
    };
    const whole = (scan: string) => !this.madeWhole.has(scan) && !above.has(scan);
    return { paths: await some([...paths, ...scans.filter((scan) => !whole(scan))]), scans: scans.filter(whole) };
  }
  /** Classifies a dirty path for settling: known paths settle on their own
   * quiet, new unexplained content on its scope's. A path the engine itself
   * just wrote, and that still holds its write (`markEchoes`), is known. */
  private readonly classify = (file: string): "known" | "new" =>
    this.echoed(file) || this.state.hasStat(file) || this.options.inclusion.isTrackedLoaded(file) === true ? "known" : "new";
  private readonly scopeOf = (file: string) => this.options.inclusion.scopeOf(file);
  /** Whether the engine wrote `file` within ECHO_MS. */
  private echoed(file: string) {
    const entry = this.echo.get(file);
    if (!entry) return false;
    if (entry.until >= performance.now()) return true;
    this.echo.delete(file);
    return false;
  }
  /** Records the apply step's writes as the engine's own: before one
   * (`pending`), and after it, with what the path holds since. */
  private readonly ownWrite = (file: string) => this.setEcho(file, "pending");
  private readonly ownWritten = (file: string, holds: StatRow | "absent" | "directory") => {
    this.setEcho(file, holds);
    if (holds === "directory") this.missing.made(file);
  };
  private setEcho(file: string, holds: StatRow | "absent" | "directory" | "pending") {
    const now = performance.now();
    // Oldest first: what expired is at the front.
    for (const [entry, value] of this.echo) {
      if (value.until >= now) break;
      this.echo.delete(entry);
    }
    this.echo.delete(file);
    this.echo.set(file, { until: now + ECHO_MS, holds });
  }
  /** After an apply: a write it announced and never made (left alone, or
   * failed) is nobody's echo. */
  private settleEchoes() {
    for (const [file, entry] of this.echo) if (entry.holds === "pending") this.echo.delete(file);
  }
  /** What did not fit on the disk (`""`: the cycles' result; `again`:
   * `writeAgain`'s; else a reset's directory), the room there was, and until
   * when it is not tried again without more. */
  private readonly noRoom = new Map<string, { room: number; until: number; error: unknown }>();
  /** Applies a result (`applyResult`). What did not fit on the disk is not
   * written again, for minutes maybe, only to be deleted again: it doesn't
   * fit until there is more room. */
  private async apply(input: Pick<ApplyInput, "ours" | "result" | "stat" | "directories" | "keep" | "excluded" | "force" | "held" | "firstCopy" | "begin">, what = ""): Promise<ApplyResult> {
    const { workspaceRoot, stateDirectory } = this.options, before = this.noRoom.get(what);
    const room = await fs.statfs(workspaceRoot).then((disk) => disk.bavail * disk.bsize, () => Infinity);
    if (before && room <= before.room && performance.now() < before.until) throw before.error;
    this.noRoom.delete(what);
    try {
      return await applyResult({
        ...input, store: this.objects, workspaceRoot, staging: path.join(stateDirectory, "staging"), rules: this.rules, scanner: this.scanner, record: this.recordFolders,
        onWrite: this.ownWrite, onWritten: this.ownWritten, onFolder: this.ownFolder,
        halted: () => this.closed, log: (line) => this.log(line),
      });
    } catch (error) {
      if (DISK_FULL.has((error as NodeJS.ErrnoException | null)?.code ?? "")) this.noRoom.set(what, { room, until: performance.now() + NO_ROOM_MS, error });
      this.nameAll();
      throw error;
    } finally {
      this.settleEchoes();
    }
  }
  /** After an apply that failed: the next cycle finds what it wrote and
   * records it, and nobody waited until the disk had it. */
  private nameAll() {
    this.unflushed.set("", ++this.madeFolders);
  }
  /** Folders made whole, before any of them is moved into its place: the state
   * names them, and has their files. As ever, what it names is durable first. */
  private readonly recordFolders = async (folders: Iterable<{ path: string; rows: StatRow[] }>) => {
    const names: string[] = [];
    await this.objects.flush();
    await this.state.putManyStats((function* () {
      for (const { path: folder, rows } of folders) {
        names.push(folder);
        yield rows;
      }
    })());
    for (const folder of names) this.unflushed.set(folder, ++this.madeFolders);
    await this.state.commit((tx) => this.saveUnflushed(tx));
  };
  /** Makes what the apply step wrote durable before the stat cache records
   * it (`durable.ts`): a power loss must not leave a file empty or old that
   * the cache says is new, which would publish it as this worker's change.
   * Links are made durable with their directories, but for those that are
   * files here (Windows). Folders made whole are
   * not waited for: `unflushed` names them. Nor are many files while the disk
   * still takes a first copy, which can last minutes: all are looked at after
   * a power failure until it has them, too. */
  private async makeAppliedDurable(touched: ApplyResult["touched"]) {
    if (!touched.length) return;
    if (this.unflushed.has("") && touched.length > FSYNC_BATCH) return this.nameAll();
    const absolute = (file: string) => path.join(this.options.workspaceRoot, file);
    await makeDurable({
      root: this.options.workspaceRoot,
      files: touched.filter((entry) => entry.stat && (entry.stat.mode !== "120000" || !this.rules.symbolicLinks)).map((entry) => absolute(entry.path)),
      directories: touched.map((entry) => absolute(parentOf(entry.path))),
    }).catch((error: unknown) => {
      this.nameAll();
      throw error;
    });
  }
  /** While the disk still takes folders made whole, it may learn late that a
   * path is gone, too. The state forgets one only once it is gone for good:
   * back after a power failure, it would count as new here. */
  private async makeGoneDurable(gone: readonly string[]) {
    if (!gone.length) return;
    const absolute = (file: string) => path.join(this.options.workspaceRoot, file), nearest = new Map<string, string>([["", ""]]);
    /** The directory itself, or the one above it that is still there and may be read. */
    const there = async (directory: string): Promise<string> => {
      const known = nearest.get(directory);
      if (known !== undefined) return known;
      const usable = await fs.lstat(absolute(directory)).then(async (stat) => stat.isDirectory() && (await fs.access(absolute(directory), constants.R_OK), true)).catch(() => false);
      const found = usable ? directory : await there(parentOf(directory));
      nearest.set(directory, found);
      return found;
    };
    const directories = new Set<string>();
    for (const file of gone) directories.add(absolute(await there(parentOf(file))));
    await makeDurable({ root: this.options.workspaceRoot, files: [], directories: [...directories] });
  }
  /** `.gitignore` files the apply step wrote or removed change the scope:
   * also without a watcher, their directories are decided and scanned again.
   * Those of folders made whole: `ownFolder`. */
  private followIgnoreFiles(touched: ApplyResult["touched"]) {
    for (const { path: file, directory } of touched) {
      if (directory) continue;
      // Attributes the apply wrote: lfs verdicts are asked of Git again
      // (also without a watcher), the files beneath looked at again.
      if (file === ".gitattributes" || file.endsWith("/.gitattributes")) {
        const root = this.options.inclusion.checkoutOf(file);
        if (root && this.lfsAttributes.delete(root)) this.dirty.markScan(parentOf(file), performance.now());
        continue;
      }
      if (file !== ".gitignore" && !file.endsWith("/.gitignore")) continue;
      const parent = parentOf(file);
      this.options.inclusion.invalidateDirectory(parent);
      this.dirty.markScan(parent, performance.now());
      void this.watcher?.recheck(parent).catch(() => undefined);
    }
  }
  /** When the last cycle ended. */
  private cycledAt = -Infinity;
  /** Sets the timer for the next dirty path that settles; after a failed
   * cycle, for its retry, no sooner than its backoff. A stopped worker takes
   * no dirty paths, so they stay ripe: changes start a cycle there now and
   * then only, for the commits made meanwhile. */
  private schedule() {
    if (this.closed) return;
    const ripe = this.dirty.nextRipeAt();
    let at = this.failures ? Math.max(ripe ?? this.retryAt, this.retryAt) : ripe;
    if (at !== null && this.isStopped()) at = Math.max(at, this.cycledAt + STOPPED_CYCLE_MS);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (at === null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.trigger();
    }, Math.max(0, at - performance.now()));
    this.timer.unref?.();
  }
  /** Cycles that failed in a row (a stop is no failure), since when, and when
   * the next may run by itself: the failure's own recovery, backing off. */
  private failures = 0;
  private failingSince = 0;
  private retryAt = 0;
  /** Starts a cycle, or makes exactly one more run after the one running.
   * Before `start`, the request waits for it. */
  trigger() {
    if (this.closed) return;
    this.requests++;
    if (!this.started) return;
    if (this.running || this.paused()) {
      this.again = true;
      return;
    }
    this.running = this.scope.runInAsyncScope(() => this.loop())
      // A throw in the loop's tail (outside a cycle's own handling) is
      // logged, and the next request runs: an unhandled rejection would end
      // the worker (Bun exits on one). What the throw skipped
      // (the timer for paths that settle later, the unwatched scan) is asked
      // for again after a backoff that grows while the tail keeps failing.
      .then(
        () => {
          this.tailFailures = 0;
        },
        (error) => {
          this.log(`workspace synchronization loop failed: ${error instanceof Error ? error.message : String(error)}`);
          this.tailFailures++;
          if (this.closed) return;
          if (this.tailTimer) clearTimeout(this.tailTimer);
          this.tailTimer = setTimeout(() => {
            this.tailTimer = null;
            this.trigger();
          }, Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(this.tailFailures - 1, 10)));
          this.tailTimer.unref?.();
        },
      )
      .finally(() => {
        this.running = null;
        // A request made after the loop last looked at `again`, while it was
        // still running, would wait for the next one: a confirmation during a
        // stop, where nothing else asks, forever.
        if (this.again && !this.closed) this.trigger();
      });
  }
  /** Loops whose tail threw in a row, and the trigger that follows one. */
  private tailFailures = 0;
  private tailTimer: ReturnType<typeof setTimeout> | null = null;
  private async loop() {
    do {
      this.again = this.structureNext = false;
      const request = this.requests;
      const confirmation = this.confirmation && this.confirmation.request <= request ? this.confirmation : null;
      if (confirmation) this.confirmation = null;
      let result: { error?: string; detail?: string } = {};
      let cycle: CycleResult;
      try {
        const outcome = await this.exclusive(() => this.cycle(request, confirmation?.confirm));
        cycle = { outcome };
        confirmation?.resolve({ sequence: outcome.sequence, published: outcome.published, ...(outcome.publishedChanges ? { publishedChanges: outcome.publishedChanges } : {}) });
        this.lastCycle = { at: new Date().toISOString(), outcome: outcome.published ? "published" : "synchronized" };
        // Said once it is over, so that a deferral is never the log's last word on a worker that synchronizes.
        if (this.lastError) this.log(`workspace synchronization works again (snapshot ${outcome.sequence}), ${spanText(Date.now() - this.failingSince)} after it was deferred: ${this.lastError.code}`);
        this.lastError = null;
        this.failures = 0;
        this.retryAt = 0;
        if (this.structureNext) this.trigger();
      } catch (failure) {
        // Without its own state, whatever failed failed for that.
        const error = (await this.hasOwnState()) ? failure : folderGone();
        cycle = { error };
        confirmation?.reject(error);
        const code = error instanceof WorkspaceError ? error.code : "sync_failed";
        const message = error instanceof Error ? error.message : String(error);
        this.lastCycle = { at: new Date().toISOString(), outcome: "failed", error: code };
        result = { error: code, ...(error instanceof SyncStoppedError ? {} : { detail: message.replace(/\s+/g, " ").slice(0, 300) }) };
        if (!(error instanceof SyncStoppedError)) {
          if (!this.lastError) this.failingSince = Date.now();
          if (this.lastError?.code !== code) this.log(`workspace synchronization deferred: ${code}: ${loggedReason(message)}`);
          this.lastError = { code, message: message.slice(0, 600), at: new Date().toISOString() };
          this.failures++;
          // Storage's `busy` (its decode gate full) lasts seconds: the
          // first retry waits that long too.
          this.retryAt = performance.now() + Math.max(code === "busy" ? BUSY_RETRY_FIRST_MS : 0, Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(this.failures - 1, 10)));
        }
      }
      this.completed = request;
      for (const waiter of this.waiters.filter((entry) => entry.request <= request)) waiter.resolve(cycle);
      this.waiters = this.waiters.filter((entry) => entry.request > request);
      const isGone = "error" in cycle && isFolderGone(cycle.error);
      const { history, setUp } = isGone ? { history: new Set<string>(), setUp: false } : this.historyDue();
      try {
        this.options.afterCycle?.({ history, setUp, outcome: result });
      } catch (error) {
        this.log(`checkout history step deferred: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (isGone) {
        // Somebody may move the folder back. Until then nothing here asks the
        // state, which answers no more on some systems.
        if (!this.closed) {
          if (this.timer) clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            this.timer = null;
            this.trigger();
          }, RETRY_MAX_MS);
          this.timer.unref?.();
        }
        continue;
      }
      // Alone with the cycles, carries, resets and rechecks: what it keeps is
      // counted from the roots as they are, and none is written meanwhile.
      await this.exclusive(() => this.collectIfDue()).catch((error) => this.log(`local object collection deferred: ${error instanceof Error ? error.message : String(error)}`));
      this.cycledAt = performance.now();
      // A stopped worker takes no dirty paths, so it sets no timer for them.
      if (!this.state.stop()) this.schedule();
      this.scheduleStandInScan("outcome" in cycle ? cycle.outcome : null);
      // More of the first look: the next cycle at once.
      if ("outcome" in cycle && !cycle.outcome.held && !this.pausing && !this.state.stop() && this.toLookAt().length) this.again = true;
      // Storage busy (its decode gate full): a cycle asked for meanwhile
      // waits out the first retry's wait, never one more refusal at once
      // (`halt` ends the wait).
      if (this.again && this.lastError?.code === "busy" && !this.closed)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.busyWait = null;
            resolve();
          }, Math.max(0, this.retryAt - performance.now()));
          this.busyWait = { timer, resolve };
        });
    } while (this.again && !this.closed && !this.paused());
  }
  private busyWait: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | null = null;
  private endBusyWait() {
    if (!this.busyWait) return;
    clearTimeout(this.busyWait.timer);
    this.busyWait.resolve();
    this.busyWait = null;
  }
  /** What the cycle that ended leaves to the history steps, and to the Git
   * set up in checkouts. One that wasn't looked at yet has its step after its
   * turn: the step brings its Git to what the branch is elsewhere, and its files
   * come only then. But once cycles fail for a while, no step waits for one. */
  private historyDue(): { history: Set<string> | "all"; setUp: boolean } {
    const history = this.history, setUp = this.setUpDue, due = new Set<string>(), later = new Set<string>();
    this.history = later;
    this.setUpDue = false;
    if (!this.notLookedAt.size || (this.lastError && Date.now() - this.failingSince >= HISTORY_WAITS_MS)) return { history, setUp };
    for (const root of history === "all" ? [...this.options.inclusion.checkoutRoots(), ...this.installed.map((checkout) => checkout.root)] : history) (this.notLookedAt.has(root) ? later : due).add(root);
    return { history: due, setUp: setUp || history === "all" };
  }
  /** What stands in for watching: `"all"` without a working watcher (a
   * stat scan of the whole workspace), `"unwatched"` where the Linux watcher
   * leaves subtrees unwatched past its limit (a stat scan of those), null
   * where everything is watched. */
  private standInKind(): "all" | "unwatched" | null {
    const watching = this.watcher?.state();
    if (!watching || watching.mode === "none") return "all";
    return watching.unwatched ? "unwatched" : null;
  }
  /** The stat scan that stands in for watching: soon
   * after one that found changes (or, without a watcher, after a cycle that
   * did), else a minute after the last one, doubling while scans of a second
   * or more keep finding nothing, up to 10 minutes; never sooner than nine
   * times as long as the last one took (at most 10% of the time). Timed from
   * those scans: cycles that other workers' publications start never put it
   * off. */
  private scheduleStandInScan(outcome: CycleOutcome | null) {
    if (this.closed) return;
    const kind = this.standInKind();
    if (this.state.stop() || !kind) {
      if (this.scanTimer) clearTimeout(this.scanTimer);
      this.scanTimer = null;
      this.standIn.nextAt = Infinity;
      return;
    }
    const now = performance.now();
    const scan = outcome?.scan;
    if (scan?.ms !== undefined) {
      this.standIn.idle = scan.changed ? 0 : this.standIn.idle + 1;
      // Past the watcher's limit, a full scan (a start, an overflow, a first
      // copy) is no measure of the scans of what the watcher leaves unwatched:
      // those set the schedule and status, and its counts are the whole
      // workspace's.
      const representative = kind === "all" || !scan.roots.includes("");
      if (representative)
        this.standIn.last = { at: new Date().toISOString(), ms: scan.ms, directories: scan.directories ?? this.standIn.last?.directories ?? null, files: scan.files ?? this.standIn.last?.files ?? null };
      this.standIn.nextAt = now + this.standInWait(representative ? scan.ms : (this.standIn.last?.ms ?? 0), !!scan.changed);
      if (scan.changedScopes?.length) this.noteActivity(scan.changedScopes);
    } else if (outcome?.changed && kind === "all") this.standIn.nextAt = Math.min(this.standIn.nextAt, now + this.standInWait(this.standIn.last?.ms ?? 0, true));
    if (this.standIn.nextAt === Infinity) this.standIn.nextAt = now + this.standInWait(this.standIn.last?.ms ?? 0, false);
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      // Asked for: the next scan that stands in sets the time of the one after
      // (a cycle that fails marks its scans again, and its retry takes them).
      this.standIn.nextAt = Infinity;
      if (this.standInKind() === "all") this.fullScan = true;
      else this.unwatchedScan = true;
      this.trigger();
    }, Math.max(0, this.standIn.nextAt - now));
    this.scanTimer.unref?.();
  }
  /** How long after a scan that stands in for watching, of `ms`, the next one waits. */
  private standInWait(ms: number, changed: boolean): number {
    const duty = ms * (1 / STAND_IN_DUTY - 1);
    if (changed) return Math.max(UNWATCHED_RESCAN_MS, duty);
    const wait = Math.max(UNWATCHED_SCAN_MS, duty);
    if (ms < STAND_IN_BACKOFF_FROM_MS || this.standIn.idle < 2) return wait;
    return Math.min(wait * 2 ** Math.min(this.standIn.idle - 1, 16), Math.max(STAND_IN_SCAN_MAX_MS, duty));
  }
  /** Waits for a cycle that starts after this call (at once once closed),
   * and answers how it ended. */
  private nextCycle(): Promise<CycleResult> {
    if (this.closed) return Promise.resolve({ error: new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true) });
    const request = this.requests + 1;
    const done = new Promise<CycleResult>((resolve) => this.waiters.push({ request, resolve }));
    this.trigger();
    return done;
  }

  // ---- Worker actions --------------------------------------------------------

  /** `sync`: a cycle now that takes every dirty path, settled or not; the
   * base's sequence after it, and whether a cycle it waited for published
   * (a sync that sent nothing is what `r5dctl workspace sync` reports as
   * `no_change`). `atLeast`: once the base is at least that
   * sequence. A stopped worker refuses definitely, and a cycle that fails
   * refuses with its reason: the answer always means that what the disk
   * held when it was asked is in the snapshot (only files that kept changing
   * while they were read, twice, may be missing). A carry waiting for the
   * server's `createDirectory` is waited for first, and so is a
   * large-content stop waiting for its recheck: the stop is the
   * answer only once it stayed. `asked`: a person asks for it. After a start,
   * the answer waits until every checkout was looked at, or, where the caller
   * needs only some of them, those `directories`, which are next then. */
  async sync(options: { atLeast?: number; signal?: AbortSignal; asked?: boolean; directories?: readonly string[] } = {}): Promise<SyncOutcome> {
    const { directories } = options;
    const isAwaited = (directory: string) => !directories || directories.some((wanted) => within(wanted, directory));
    if (directories) for (const directory of this.notLookedAt) if (isAwaited(directory)) this.lookSoon.add(directory);
    const lacks = () => this.toLookAt().some(isAwaited);
    // They may have told the virus scanner to leave a file alone.
    if (options.asked) this.scanner?.tryAgain();
    // A carry's hold is waited for at most this long in all (the answer must
    // come well within the HTTP edge's 100 s).
    const holdDeadline = performance.now() + SYNC_CARRY_WAIT_MS;
    const recheckDeadline = performance.now() + SYNC_RECHECK_WAIT_MS, missingDeadline = performance.now() + SYNC_MISSING_WAIT_MS;
    let published = false;
    for (let attempt = 0; ; attempt++) {
      if (!(await this.hasOwnState())) throw folderGone();
      await this.recheckSettled(recheckDeadline, options.signal);
      const stop = this.state.stop();
      if (stop) throw new SyncStoppedError(stop);
      await this.carriesSettled(holdDeadline, options.signal);
      this.takeAllRequests.add(this.requests + 1);
      const cycle = await this.nextCycle();
      options.signal?.throwIfAborted();
      const stopped = this.state.stop();
      // A large-content stop this cycle made waits for its recheck too: the
      // cycle after it is this attempt's.
      if (stopped && this.recheckDue(stopped) !== null && performance.now() < recheckDeadline) {
        attempt--;
        continue;
      }
      if (stopped) throw new SyncStoppedError(stopped);
      if ("error" in cycle) throw cycle.error;
      published ||= cycle.outcome.published;
      // A carry that started meanwhile held the publication back: wait for it again.
      if (cycle.outcome.held) continue;
      if (lacks()) {
        attempt--;
        continue;
      }
      // Files are gone, and in a moment it is clear whether somebody deleted them.
      const wait = this.missing.wait();
      if (wait !== null && performance.now() + wait < missingDeadline) {
        await new Promise((resolve) => setTimeout(resolve, wait + 50));
        attempt--;
        continue;
      }
      const sequence = this.state.base()?.sequence ?? 0;
      if (cycle.outcome.unsettled && attempt < 1) continue;
      const leaving = this.leaving.directories();
      if (options.atLeast === undefined || sequence >= options.atLeast) return { sequence, published, ...(leaving.length ? { leaving } : {}) };
      if (attempt >= 2) throw new WorkspaceError("workspace_behind", `The workspace on this worker is at snapshot ${sequence}, not yet ${options.atLeast}`);
    }
  }
  /** Resolves once no carry waits for the server any more; refuses
   * (transiently, naming the hold) at `deadline`. */
  private async carriesSettled(deadline: number, signal?: AbortSignal) {
    while (!this.closed && this.carryPending()) {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) {
        const held = [...this.carries].map(([source, carry]) => `${JSON.stringify(source)} (until ${new Date(Date.now() + Math.max(0, carry.until - performance.now())).toISOString()})`);
        throw new WorkspaceError("carry_pending", `This worker publishes nothing while a branch created from ${held.join(", ")} waits for the server to create its checkout; synchronize again once it is created, or after that time`, true);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  /** Resolves once no large-content stop waits for its recheck (it ended,
   * or it stayed and was reported), or at `deadline`. */
  private async recheckSettled(deadline: number, signal?: AbortSignal) {
    while (!this.closed && this.recheckDue(this.state.stop()) !== null && performance.now() < deadline) {
      signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  /** A remediation's confirmation: a cycle that may carry
   * large content, once every conflicted text file is free of markers. */
  async confirm(confirm: SyncConfirmation): Promise<SyncOutcome> {
    await this.assertResolved();
    await this.assertCaseRestorable();
    if (this.closed) throw new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true);
    return new Promise<SyncOutcome>((resolve, reject) => {
      // A confirmation not taken yet joins this one: one cycle answers both.
      const previous = this.confirmation;
      this.confirmation = previous
        ? {
            request: this.requests + 1,
            confirm: { largeContent: previous.confirm.largeContent || confirm.largeContent },
            resolve: (outcome) => { previous.resolve(outcome); resolve(outcome); },
            reject: (error) => { previous.reject(error); reject(error); },
          }
        : { request: this.requests + 1, confirm, resolve, reject };
      this.trigger();
    });
  }
  /** Conflicted text files must be free of conflict markers; the file on disk is the resolution. */
  private async assertResolved() {
    const marked: string[] = [];
    for (const conflict of this.state.conflicts()) {
      if (conflict.kind !== "text") continue;
      // Deleted is resolved, too. One that can't be read is not.
      const bytes = await fs.readFile(path.join(this.options.workspaceRoot, conflict.path)).catch((error: unknown) => {
        if (vanished(error) || (error as NodeJS.ErrnoException).code === "EISDIR") return null;
        throw error;
      });
      if (bytes && hasConflictMarkers(bytes)) marked.push(conflict.path);
    }
    if (!marked.length) return;
    const refusal: PublicationRefusal = {
      code: "sync_conflict",
      rule: "Conflicted text files must be free of conflict markers before the remediation is confirmed: the file on disk is the resolution",
      paths: marked.slice(0, 50).map((file) => ({ path: file, rule: "still holds a conflict block (lines starting with <<<<<<<, ======= and >>>>>>>)" })),
      omitted: Math.max(0, marked.length - 50),
    };
    throw Object.assign(new WorkspaceError("sync_conflict", `Conflict markers remain in ${marked.length} file${marked.length === 1 ? "" : "s"}: ${marked.slice(0, 3).map((file) => JSON.stringify(file)).join(", ")}`, true), { evidence: stopEvidence([refusal]) });
  }

  // ---- The cycle -------------------------------------------------------------

  /** Whether this worker is stopped, for timers and events. Where somebody deleted
   * its state, some systems answer nothing about it any more: the next cycle says
   * that. */
  private isStopped(): boolean {
    try {
      return !!this.state.stop();
    } catch {
      return false;
    }
  }
  /** Whether this worker still has its own state. Whoever deletes its folder while
   * it runs deletes that, too. Then nothing may leave this computer any more: what
   * went with the folder looks like somebody's deletions, and could not be brought
   * back. Nor does it begin anew by itself, in what is left of the folder. */
  async hasOwnState(): Promise<boolean> {
    if (!(await this.state.isInPlace()) || !(await this.objects.isInPlace())) return false;
    if (await (this.options.isRootInPlace?.() ?? true)) this.rootGoneAt = null;
    else this.rootGoneAt ??= performance.now();
    return this.rootGoneAt === null || performance.now() - this.rootGoneAt < ROOT_GONE_MS;
  }
  /** Since when the authority root is gone. */
  private rootGoneAt: number | null = null;
  /** Makes the workspace's own folder again, which somebody deleted or moved: what
   * was in it comes back (`missing.ts`). Not while the rest of the worker's folder
   * still goes as well. The watcher has to begin anew, also in a folder that
   * somebody else put there. */
  private async makeRootAgain() {
    const { workspaceRoot: root, stateDirectory } = this.options;
    let identity = await identityOf(root, true);
    if (identity === null) {
      const around = path.dirname(stateDirectory), from = performance.now();
      let counts = await countFolders(around), since = from;
      while ((identity = await identityOf(root, true)) === null) {
        if (this.closed) throw new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true);
        if (!(await this.hasOwnState())) throw folderGone();
        if (performance.now() - since >= GONE_MS) {
          const now = await countFolders(around);
          if (!shrank(counts, now) || performance.now() - from >= ROOT_WAIT_MS) {
            await fs.mkdir(root, { recursive: true, mode: 0o700 });
            this.log("workspace snapshots: somebody deleted or moved the workspace's folder on this computer. The other workers keep all files, and they are written again here. To get rid of this worker, stop it first");
          }
          counts = now;
          since = performance.now();
        } else await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (this.isAnotherRoot(identity)) {
      this.fullScan = true;
      await this.restartWatcher(true);
    }
    if (this.started && identity !== UNKNOWN) this.watched = identity;
  }
  /** Which folder the watcher watches. */
  private watched: string | null = null;
  /** Whether that is another one than `identity`. On Linux a new folder can have the
   * number of the one before, but there the watcher ends with it. */
  private isAnotherRoot(identity: string): boolean {
    if (this.watched === null || identity === UNKNOWN || identity === this.watched) return false;
    return identity.split(":")[0] !== this.watched.split(":")[0] || this.watcher?.state().mode === "none";
  }
  /** Whether nothing is at the workspace's place, or another folder. */
  private async isElsewhere(): Promise<boolean> {
    const identity = await identityOf(this.options.workspaceRoot, true);
    return identity === null || this.isAnotherRoot(identity);
  }

  private async cycle(request: number, confirm?: SyncConfirmation): Promise<CycleOutcome> {
    if (!(await this.hasOwnState())) throw folderGone();
    await this.makeRootAgain();
    await this.initialize();
    // A publication in flight is repeated before anything else, and a repeat
    // storage did not accept yet would consume a carry's uploads: with both,
    // the cycle waits for the carry.
    if (this.state.pending() && !confirm && this.carryPending())
      return { sequence: this.state.base()?.sequence ?? 0, published: false, changed: false, unsettled: 0, fullScan: false, held: true };
    // A publication accepted now (its earlier answer lost) is this cycle's.
    const settled = await this.settlePending();
    const stop = this.state.stop();
    if (stop && !confirm) {
      await this.refreshStop(stop);
      if (this.state.stop()) await this.lookOnce();
      throw new SyncStoppedError(this.state.stop() ?? stop);
    }
    const now = performance.now();
    // `sync` asked this cycle (or an earlier one) to take every dirty path;
    // a confirmation does too (what the disk holds now is the resolution: a
    // burst stopped before it settled must not settle after the stop ended).
    let all = !!confirm;
    for (const asked of [...this.takeAllRequests])
      if (asked <= request) {
        all = true;
        this.takeAllRequests.delete(asked);
      }
    const due = all ? this.dirty.takeAll(now) : this.dirty.take(now), missing = [...this.missing.paths()];
    // The subtrees the watcher leaves unwatched past its limit, when their
    // scan is due (a full scan covers them too). A confirmation always scans
    // them, as the check it follows did: no event names what changed there.
    const unwatched = (this.unwatchedScan || confirm) && !this.fullScan ? (this.watcher?.unwatchedRoots() ?? []) : [];
    this.unwatchedScan = false;
    const everything = all || this.fullScan || due.scans.includes("");
    const scans = [...due.scans, ...(everything ? this.madeWhole.keys() : []), ...(this.fullScan ? [""] : unwatched)];
    if (everything) this.madeWhole.clear();
    const fullScan = scans.includes("");
    this.fullScan = false;
    // The scan that stands in for watching, measured for the time of the
    // next one (`scheduleStandInScan`).
    const measure: ScanMeasure | undefined = fullScan ? { roots: [""] } : unwatched.length ? { roots: unwatched } : undefined;
    // A full scan reads attributes again too where no watcher works: no
    // `.gitattributes` event says they changed.
    if (fullScan && (this.watcher?.state().mode ?? "none") === "none") this.lfsAttributes.clear();
    let paths = due.paths;
    const report: ConfirmationReport = {};
    // More of the first look since the start. Not in a confirmation: it
    // publishes what the check before it read.
    const started = performance.now();
    let looks = confirm ? [] : await this.takeLooks(all);
    scans.push(...looks);
    try {
      if (!everything) {
        const some = await this.inParts(due);
        paths = some.paths;
        scans.splice(0, due.scans.length, ...some.scans);
      }
      for (let attempt = 1; ; attempt++) {
        const outcome = await this.attempt({ paths, scans, asked: all, confirm, attempt, ...(confirm ? { report } : {}), ...(measure && attempt === 1 ? { measure } : {}) });
        // What they hold is saved now, also where another worker published
        // first ("retry"): they had their turn, whatever becomes of the
        // publication.
        if (attempt === 1) this.lookedAt(looks, performance.now() - started);
        looks = [];
        if (outcome !== "retry")
          return { ...outcome, published: outcome.published || settled, fullScan, ...(report.published ? { publishedChanges: report.published } : {}), ...(measure?.ms !== undefined ? { scan: measure } : {}) };
        paths = [];
        scans.length = 0;
      }
    } catch (error) {
      // What this cycle took is looked at again by the next one. During the
      // first look its checkouts wait for their turn again, but not after a
      // stop: what they hold is part of what the repair is about.
      const isStop = error instanceof SyncStoppedError || error instanceof DirectoryEntriesError, again = !isStop && !!this.firstLook;
      for (const file of [...paths, ...missing]) this.dirty.mark(file, "scan", performance.now());
      this.missing.notSaved();
      for (const directory of scans) if (!again || !looks.includes(directory)) this.dirty.markScan(directory, performance.now());
      if (!again) this.lookedAt(looks, performance.now() - started);
      else for (const directory of looks) {
        this.notLookedAt.add(directory);
        this.masked.add(directory);
      }
      if (error instanceof MissingObjectError && (await this.hasOwnState())) await this.repairMissing(error.id).catch((repair) => this.log(`local object repair deferred: ${repair instanceof Error ? repair.message : String(repair)}`));
      // A directory the merge would make past the directory limit (ours and
      // the snapshot each under it): nothing can publish it, so the worker
      // stops, naming it, instead of failing every cycle.
      if (error instanceof DirectoryEntriesError)
        throw await this.stopFor("unsafe_content", ruleRefusals([directoryEntriesProblem(error.directory, error.entries, error.limit, this.options.inclusion.checkoutOf(error.directory))]), undefined, [error.directory]);
      throw error;
    }
  }
  /** While the worker is stopped, no cycle takes the full scan that its start
   * asks for (or events that were lost, or the root's `.gitignore`), so each
   * recheck would scan the whole workspace, and the confirmation too: minutes
   * for a large one. So it is made here, once. What it finds waits like the
   * paths that the watcher marks from then on, and rechecks and the
   * confirmation read only those. Without a working watcher nothing would
   * mark what changes next, so they scan. */
  private async lookOnce() {
    if ((this.watcher?.state().mode ?? "none") === "none" || performance.now() < this.lookAgainAt) return;
    const asked = this.dirty.takeScan("");
    if (!asked && !this.fullScan) return;
    this.fullScan = false;
    try {
      const { changes, problems, unsettled, held, blocked, taken, leaving } = await this.readDisk({
        caseInsensitive: this.options.caseInsensitive,
        store: this.objects, workspaceRoot: this.options.workspaceRoot, previous: this.state.meta("oursRoot") ?? (this.state.base() ?? EMPTY_BASE).root,
        stat: (file) => this.state.stat(file), source: this.disk(), paths: [], scans: [""],
        excluded: (file) => this.isMasked(file) || this.isLocalKept(file) || this.leftToOthers(file), keepEmpty: (directory) => !!this.current?.checkouts[directory],
        modes: this.unseenModes(this.current?.root ?? null, (await this.indexModeChanges([...this.masked])).changed),
      });
      const now = performance.now();
      for (const file of blocked) this.blocked.add(file);
      for (const file of [...changes.map((change) => change.path), ...problems.map((problem) => problem.path), ...unsettled, ...held, ...taken.keys()]) this.dirty.mark(file, "scan", now);
      for (const directory of leaving.keys()) this.dirty.markScan(directory, now);
      // Ignore rules that can't be read stop the worker only while the
      // directory they are for is scanned. For the root's own that is
      // everything: not in each cycle.
      const unread = problems.filter(({ path: file }) => file === ".gitignore" || file.endsWith("/.gitignore")).map(({ path: file }) => parentOf(file));
      for (const directory of unread) this.dirty.markScan(directory, now);
      if (unread.includes("")) this.lookAgainAt = now + RETRY_MAX_MS;
    } catch (error) {
      // Rechecks and the confirmation scan until it succeeds.
      this.fullScan = true;
      this.lookAgainAt = performance.now() + RETRY_MAX_MS;
      this.log(`the stopped workspace could not be scanned, tried again later: ${loggedReason(error instanceof Error ? error.message : String(error))}`);
    }
  }
  /** After a failure, or while the root's `.gitignore` can't be read, `lookOnce` waits until then. */
  private lookAgainAt = 0;
  /** A local object the state names is gone or damaged (a power loss before
   * it reached the disk): it is fetched again from storage, while a snapshot
   * storage keeps still holds it. Failing that, what names it drops what it
   * cannot trust and the disk is read again: a lost base root becomes the
   * snapshot storage keeps as this worker's slot (else the base is empty:
   * every path merges as two additions), a lost disk tree root
   * becomes the base, a lost snapshot root is no `have` any more, and a
   * pending publication naming it is merged again. Paths whose entry it is
   * lose their base and disk-tree entries. */
  private async repairMissing(id: string) {
    try {
      await this.options.store.objects([{ id, kind: "blob", size: 0 }], async (object) => {
        await this.objects.putStored(object.id, object.stored);
      }, this.receiveLarge);
      this.log(`workspace snapshots: fetched local object ${id} again from storage`);
      return;
    } catch (error) {
      if (!(error instanceof StorageRefusalError && error.code === "not_found")) throw error;
    }
    const base = this.state.base() ?? EMPTY_BASE;
    const oursRoot = this.state.meta("oursRoot") ?? base.root;
    const pending = this.state.pending();
    const dropPending = !!pending && (pending.root === id || (await this.pathsNaming(pending.root, id)).length > 0);
    if (id === base.root || id === oursRoot || id === base.snapshotRoot) {
      // A lost base root: the snapshot storage keeps as this worker's slot
      // stands in for it (`snapshotBase`); only without one is the base empty.
      const fallback = id === base.root ? await this.snapshotBase(base, id === oursRoot ? null : oursRoot) : null;
      await this.commit((tx) => {
        if (id === base.root) tx.setBase({ sequence: base.sequence, root: fallback ?? EMPTY_TREE_ID, snapshotRoot: fallback ? base.snapshotRoot : null });
        else if (id === base.snapshotRoot) tx.setBase({ ...base, snapshotRoot: null });
        if (id === oursRoot) tx.setMeta("oursRoot", id === base.root ? (fallback ?? EMPTY_TREE_ID) : base.root);
        if (dropPending) {
          tx.setPending(null);
          tx.setMeta("pendingRemovals", null);
        }
      });
      this.fullScan = true;
      this.log(`workspace snapshots: local object ${id} (${[id === base.root ? "the base's root" : null, id === oursRoot ? "the disk tree's root" : null, id === base.snapshotRoot ? "the base snapshot's root" : null].filter(Boolean).join(", ")}) is gone and storage no longer holds it; the next cycle scans the workspace${id === base.root ? (fallback ? ` and merges against snapshot ${base.sequence}` : " and merges against an empty base") : ""}`);
      return;
    }
    const named = new Set([...(await this.pathsNaming(base.root, id)), ...(await this.pathsNaming(oursRoot, id))]);
    if (named.size) {
      const removals = [...named].map((file) => [file, null] as [string, null]);
      const keep = (directory: string) => !!this.current?.checkouts[directory];
      const newBase = await editTree(this.objects, base.root, removals, keep);
      const newOurs = await editTree(this.objects, oursRoot, removals, keep);
      await this.commit((tx) => {
        tx.setBase({ ...base, root: newBase });
        tx.setMeta("oursRoot", newOurs);
        for (const file of named) tx.deleteStatsUnder(file);
        if (dropPending) {
          tx.setPending(null);
          tx.setMeta("pendingRemovals", null);
        }
      });
      for (const file of named) this.dirty.markScan(file, performance.now());
      this.log(`workspace snapshots: local object ${id} is gone and storage no longer holds it; ${[...named].slice(0, 3).map((file) => JSON.stringify(file)).join(", ")}${named.size > 3 ? ", …" : ""} merge without a base and are read from disk again`);
      return;
    }
    if (dropPending) await this.commit((tx) => {
      tx.setPending(null);
      tx.setMeta("pendingRemovals", null);
    });
    // Named by nothing the state holds (a snapshot's object read meanwhile):
    // the next cycle fetches what it lacks again.
    this.fullScan = true;
    this.log(`workspace snapshots: local object ${id} is gone and storage no longer holds it${dropPending ? "; the pending publication is merged again" : ""}`);
  }
  /** The base a lost base root falls back to: the snapshot storage keeps as
   * this worker's slot (`base.snapshotRoot`, fetched again from storage when
   * the local store lost it too), except where this worker left paths alone
   * outside its scope. There it takes the disk tree's entries, which the
   * base agreed with (no opinion), so nothing it never wrote turns into a
   * deletion once it comes into scope. Null when storage no longer holds
   * that snapshot either. */
  private async snapshotBase(base: BaseRow, oursRoot: string | null): Promise<string | null> {
    const snapshot = base.snapshotRoot;
    if (!snapshot || snapshot === base.root) return null;
    try {
      await this.objects.tree(snapshot);
    } catch (error) {
      if (!(error instanceof MissingObjectError)) throw error;
      // Storage keeps it as this worker's slot: fetched again, whole.
      try {
        await this.fetchTree(snapshot);
        await this.objects.tree(snapshot);
      } catch (fetch) {
        if (fetch instanceof MissingObjectError || refusalReason(fetch)?.code === "object_missing" || (fetch instanceof StorageRefusalError && fetch.code === "not_found")) return null;
        throw fetch;
      }
    }
    return this.baseOver(snapshot, oursRoot, this.checkoutsBehind());
  }
  /** `snapshot` as this worker's base, except where it left paths alone
   * outside its scope: there the disk tree's entries (`oursRoot`), which the
   * base agreed with (no opinion), so nothing it never wrote turns into a
   * deletion once it comes into scope. The base has nothing at the paths in
   * `older` (files or checkouts), which aren't as of that snapshot here: they
   * merge as in a first copy, so neither side takes back what the other has. */
  private async baseOver(snapshot: string, oursRoot: string | null, older: readonly string[]): Promise<string> {
    const keep = (directory: string) => !!this.current?.checkouts[directory];
    const root = older.length ? await editTree(this.objects, snapshot, older.map((directory) => [directory, null] as [string, null]), keep) : snapshot;
    if (!oursRoot) return root;
    const changes: Array<[string, PathEntry | null]> = [];
    await diffTrees(this.objects, root, oursRoot, async (file, _before, after) => {
      if (await this.outOfScope(file, false, { unmasked: this.notLookedAt })) changes.push([file, after]);
    });
    return changes.length ? editTree(this.objects, root, changes, keep) : root;
  }
  /** The files whose base is neither that of `base`'s snapshot nor that of the
   * snapshot `earlier`: what became of them elsewhere up to `base`'s hasn't
   * come in here yet. Those of checkouts that had no turn since the start, as
   * a rule, also of an earlier process. */
  private async behind(base: BaseRow, earlier: string): Promise<string[]> {
    const behind: string[] = [];
    if (base.snapshotRoot && base.root !== base.snapshotRoot)
      await diffTrees(this.objects, base.root, base.snapshotRoot, async (file, held) => {
        if (!sameEntry(held, await entryAt(this.objects, earlier, file)) && !(await this.outOfScope(file, false, { unmasked: this.notLookedAt }))) behind.push(file);
      });
    return behind;
  }
  /** The checkouts whose base was older than the rest's when it was saved last
   * (`BEHIND`), for when the base itself is lost. */
  private checkoutsBehind(): string[] {
    try {
      const value = JSON.parse(this.state.meta(BEHIND) ?? "[]") as unknown;
      return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
    } catch {
      return [];
    }
  }
  /** The paths of `root` whose entry is `id` (a lost subtree's own entry
   * included); subtrees that are lost too are passed over. */
  private async pathsNaming(root: string, id: string): Promise<string[]> {
    const found: string[] = [];
    const visit = async (tree: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await this.objects.tree(tree);
      } catch (error) {
        if (error instanceof MissingObjectError) return;
        throw error;
      }
      for (const entry of entries) {
        const file = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.id === id) found.push(file);
        else if (isDirectoryMode(entry.mode)) await visit(entry.id, file);
      }
    };
    if (root === id) return [""];
    await visit(root, "");
    return found;
  }

  private async attempt(input: { paths: string[]; scans: string[]; asked: boolean; confirm?: SyncConfirmation; attempt: number; report?: ConfirmationReport; measure?: ScanMeasure }): Promise<Omit<CycleOutcome, "fullScan"> | "retry"> {
    this.diskListings.clear();
    this.applyLfsUnknown.clear();
    this.diskCollisions.clear();
    // A base the store's history no longer has (a restore of the server's
    // database discarded it) is rebased first (`readSnapshot`).
    const waited = [...this.notLookedAt];
    const S = await this.readSnapshot(this.state.base() ?? EMPTY_BASE);
    if (!this.notLookedAt.size) input.scans.push(...waited);
    const base = this.state.base() ?? EMPTY_BASE;
    const theirs = S.root ?? EMPTY_TREE_ID;
    this.useLfsTrees([theirs]);
    await this.fetchSnapshot(S, base);
    if (!this.state.hydrated() && S.root && !this.contentsHere) this.log(`workspace snapshots: the first copy's contents are here, ${spanText(performance.now() - this.firstCopyAt)} after it started`);
    this.contentsHere = true;
    // What arrived has to be durable before the state names it, and that
    // must not wait for the files written meanwhile (`commit`).
    void this.objects.flush().catch(() => undefined);
    await this.releaseCarries(S);
    const structure = await this.reconcile(S, base, { looks: [...input.paths, ...input.scans], asked: input.asked });
    // A cycle that fails from here on leaves them to the next one, too.
    input.scans.push(...structure.scans);
    // Names that differ only in case, on a case-insensitive file system.
    // At a confirmation: a case-only rename's conflict resolved by deleting
    // the renamed name.
    const restores = input.confirm ? await this.caseRestores() : new Map<string, { held: string; path: string }>();
    await this.updateCaseShadows(theirs, structure.ours, restores);
    // Names this disk can't hold at all (Windows).
    await this.updateUnheldNames(theirs, structure.ours);
    // What the checkouts' indexes say of modes, where the disk keeps none.
    const indexModes = await this.indexModeChanges(structure.masked);
    const keepEmpty = (directory: string) => !!S.checkouts[directory];
    // A name no opinion here that the base or the disk tree still holds (the
    // held name moved to another name of its group: a case-only rename onto
    // a name the snapshot holds, or back) leaves both: this
    // worker has no version of it, so nothing of it is published (its
    // deletion least of all), and it is written as an addition once it is
    // held again.
    const unshadowed = new Set<string>();
    // The base and the disk tree as they were before (the renamed-from
    // name's version this worker held, for a stop's save).
    const baseBeforeDrop = structure.base;
    const oursBeforeDrop = structure.ours;
    // A stop's save from before the merge: the renamed-from names keep
    // their base, and this cycle's case-only renames stay unrecorded.
    const savedBeforeMerge = async (save: SaveInput) => {
      // Of what went with a folder neither the base nor ours has anything then.
      save = { ...save, ...(save.base ? { base: { ...save.base, root: await this.withoutMissing(save.base.root, ours.back, keepEmpty) } } : {}), meta: { ...save.meta, ...(await this.savedMissing(ours.changes, null)) } };
      return this.keepingCaseRenames(save.base ? { ...save, base: await this.withShadowedBases(save.base, { base: baseBeforeDrop, ours: oursBeforeDrop }, keepEmpty) } : save, baseBeforeDrop, oursBeforeDrop, keepEmpty);
    };
    if (this.caseShadowed.size) {
      structure.base = await this.dropShadowed(structure.base, keepEmpty);
      structure.ours = await this.dropShadowed(structure.ours, keepEmpty, unshadowed);
    }
    // A case-only rename undone by its deletion during the stop: the name
    // this worker held comes back as the snapshot holds it, an addition:
    // neither the base nor the disk tree keeps a version of it (the base
    // kept the one from before the rename).
    if (restores.size) {
      const held = new Set([...restores.values()].map((restore) => (parentOf(restore.path) ? `${parentOf(restore.path)}/${restore.held}` : restore.held)));
      structure.base = await this.dropPaths(structure.base, held, keepEmpty);
      structure.ours = await this.dropPaths(structure.ours, held, keepEmpty, unshadowed);
      for (const restore of restores.values())
        this.log(`the case-only rename onto another worker's name at ${JSON.stringify(restore.path)} was undone by its deletion during the stop: nothing of it is published, and ${JSON.stringify(parentOf(restore.path) ? `${parentOf(restore.path)}/${restore.held}` : restore.held)} comes back as the snapshot holds it`);
    }
    const putBack = await this.leaveRefused(structure, keepEmpty, unshadowed);
    // The rows of a checkout that moved are renamed with this cycle's save: until
    // then they are found under its earlier directory. Else every file of a
    // renamed project would be read again.
    const cameFrom = new Map(structure.moved.map(({ from, to }) => [to, from]));
    const recorded = (file: string) => {
      const root = cameFrom.size ? this.options.inclusion.checkoutOf(file) : null, from = root === null ? undefined : cameFrom.get(root);
      return this.state.stat(from === undefined ? file : `${from}${file.slice(root!.length)}`);
    };
    const scanStarted = performance.now();
    const ours = await this.readDisk({
      caseInsensitive: this.options.caseInsensitive,
      store: this.objects,
      workspaceRoot: this.options.workspaceRoot,
      previous: structure.ours,
      base: structure.base,
      stat: recorded,
      source: this.disk(input.measure),
      // With the files that are missing, those another program kept to itself the
      // last time, and those whose mode only the index says.
      paths: [...input.paths, ...this.missing.paths(), ...this.heldReads, ...putBack, ...[...indexModes.changed.values()].map((entry) => entry.path)],
      scans: [...input.scans, ...this.heldReads.filter((file) => !file)].filter((directory) => !this.isMasked(directory)),
      excluded: (file) => this.isMasked(file) || this.isLocalKept(file) || this.leftToOthers(file),
      keepEmpty,
      modes: this.unseenModes(theirs, indexModes.changed),
      // A first copy deletes nothing.
      ...(this.state.hydrated() ? { judge: (gone: ReadonlyMap<string, StatRow | null>, arrived: readonly StatRow[]) => this.missing.judge(gone, structure.ours, arrived, !!input.confirm) } : {}),
    });
    const comesBack = await this.takeMissingBack(structure, ours, theirs, keepEmpty), went = this.missing.went;
    if (this.missing.size) this.scheduleLook();
    for (const file of ours.blocked) this.blocked.add(file);
    this.leaving.noteChanges(ours.changes, (file) => this.options.inclusion.checkoutOf(file));
    // Somebody began to move or delete its folder since it was looked at.
    for (const directory of ours.leaving.keys()) {
      await this.leaving.note(directory, ours.root);
      this.masked.add(directory);
      structure.masked.push(directory);
    }
    if (ours.leaving.size) this.scheduleLook();
    this.readMs = performance.now() - scanStarted;
    if (input.measure) this.measured(input.measure, this.readMs, ours.changes);
    this.written += ours.stats.size;
    this.forgetLfsPointers([...ours.stats.keys(), ...ours.oversized]);
    this.forgetHeld(ours.stats);
    for (const file of ours.unsettled) this.dirty.mark(file, "scan", performance.now());
    // Ignore rules that could not be read before: what is beneath them was
    // left out and not watched.
    for (const directory of this.options.inclusion.takeReadAgain()) {
      this.dirty.markScan(directory, performance.now());
      void this.watcher?.recheck(directory).catch(() => undefined);
    }
    const changed = ours.root !== structure.ours;
    if (ours.problems.length) {
      for (const problem of ours.problems) this.dirty.mark(problem.path, "scan", performance.now());
      throw await this.stopFor("unsafe_content", ruleRefusals(ours.problems), undefined, ours.problems.map((problem) => problem.path), { save: await savedBeforeMerge(this.unmerged(base, ours, structure)) });
    }
    // A directory renamed here by case only onto a directory of its group
    // that the snapshot holds: two directories claim a name this disk holds
    // once, and merging them would copy each one's files into the other. A
    // conflict, as for files: nothing is merged, written or published; the
    // stop names the group, and the remediation renames the directory back.
    // The save keeps the base as it was (the renamed-from directory's
    // version this worker held), so the rename back merges as before it,
    // and the disk tree too (the rename unrecorded), so a confirmation with
    // nothing changed stops again.
    const renamedOnto = await this.caseRenamedDirectories(S, theirs, structure.base, ours.root);
    if (renamedOnto.length) {
      const stats = new Map(ours.stats);
      for (const file of unshadowed) if (!stats.has(file)) stats.set(file, null);
      throw await this.stopFor("sync_conflict", [conflictRefusal(renamedOnto.map((file) => ({ path: file, kind: "case_directory" as const })), (file) => this.caseCollisionOf(file))], undefined, renamedOnto, {
        caseCollisions: this.caseCollisionsOf(renamedOnto),
        save: await savedBeforeMerge({ ...this.unmerged(base, ours, structure), base: { ...base, root: baseBeforeDrop }, stats }),
      });
    }
    const merge = await this.mergeInScope({ S, base: structure.base, ours: ours.root, theirs, masked: structure.masked, keepEmpty, structure, comesBack });
    const inTheWay = placesTaken(S, merge);
    if (inTheWay.length) {
      for (const problem of inTheWay) this.dirty.mark(problem.path, "scan", performance.now());
      throw await this.stopFor("unsafe_content", ruleRefusals(inTheWay), undefined, inTheWay.map((problem) => problem.path), { save: await savedBeforeMerge(this.unmerged(base, ours, structure)) });
    }
    const { scope, sweepGitfiles, sweepRoots } = merge;
    this.logScopeChanges(scope);
    // A rebase onto the restored head is this merge's: the save that
    // records its result ends it.
    const meta: Record<string, string | null> = { gitlinks: merge.gitlinks, ...(indexModes.save ? { indexModes: indexModes.save([...ours.unsettled, ...ours.held]) } : {}), ...(sweepGitfiles ? { gitfilesSwept: GITFILE_SWEEP } : {}), restoreRebase: null };
    // A remediation's confirmation of large content carries what its stop
    // named, and nothing else.
    const measure = await this.measure(structure.base, ours, merge.root, theirs, input.confirm?.largeContent ? this.confirmedContent() : null, true);
    // Outside a confirmation, its stop waits for its recheck.
    if (measure.refusal)
      throw await this.stopFor("large_diff", [measure.refusal], measure.size, measure.refusal.paths.map((entry) => entry.path), { save: await savedBeforeMerge(this.unmerged(base, ours, structure)), recheck: !input.confirm });
    // The apply. Never where this worker does not synchronize: a difference
    // between workers' scopes deletes or overwrites nothing.
    // A foreign gitfile is the one exception (`scope.remove`). Never real
    // content at an lfs path where this worker's Git does not run Git LFS,
    // also in a checkout not installed yet.
    await this.deliveryLfsPaths(merge.root, Object.keys(S.checkouts), false, merge.ours);
    // The apply asks each path in turn: the lfs verdicts of what it writes or
    // deletes, resolved first in one `git check-attr` per checkout.
    this.useLfsTrees([merge.ours, merge.root, theirs]);
    await this.resolveLfsPaths(merge.ours, merge.root, Object.keys(S.checkouts)).catch((error: unknown) => {
      this.applyLfsUnknown.clear();
      throw error;
    });
    // A first copy can be the whole workspace: its rows are written as they
    // come, and the worker goes on before the disk holds everything.
    const firstCopy = !this.state.hydrated() && merge.ours !== merge.root;
    if (firstCopy) {
      this.copying = this.resume = true;
      this.nameAll();
      await this.state.commit((tx) => {
        this.saveUnflushed(tx);
        tx.setMeta("copying", JSON.stringify(structure.delivered));
      });
      this.state.diskBusy(true);
    }
    const applied = await this.apply({
      ours: merge.ours,
      result: merge.root,
      stat: (file) => (ours.stats.has(file) ? ours.stats.get(file)! : recorded(file)),
      directories: Object.keys(S.checkouts).filter((directory) => !this.isMasked(directory)),
      // A submodule's directory stays when emptied, as `git checkout` makes it.
      keep: (directory) => !directory || keepEmpty(directory) || this.options.inclusion.isSubmoduleLoaded(directory),
      excluded: async (file, isDirectory, absent) => this.missing.waits(file) || this.outOfScope(file, isDirectory, { absent }),
      force: new Set(scope.remove.keys()),
      held: new Set(this.held),
      firstCopy,
      // The rows of a first copy say what came of it.
      ...(firstCopy ? {} : { begin: (leftAlone: readonly string[], whole: readonly string[]) => this.noteApply(S, base, merge, structure, leftAlone, whole) }),
    }).finally(() => {
      this.applyLfsUnknown.clear();
      this.copying = false;
    });
    // A first copy isn't waited for either.
    if (!firstCopy) await this.makeAppliedDurable(applied.touched);
    // A held name of a case group deleted (a file, or a directory the apply
    // emptied and removed): the next cycle writes the next name (never in
    // the same cycle).
    if (this.caseGroupsDecided.length && applied.touched.some((entry) => !entry.stat && entry.directory !== "made" && this.caseGroupsDecided.some((group) => group.directory === parentOf(entry.path) && foldName(entry.path.slice(entry.path.lastIndexOf("/") + 1)) === foldName(group.names[0]!)))) this.trigger();
    // A gitfile left on disk (changed since this worker wrote it) is dropped all the same.
    const leftAlone = applied.skipped.filter((skip) => !scope.remove.has(skip.path));
    for (const skip of leftAlone) if (skip.reason === "changed") this.dirty.mark(skip.path, "scan", performance.now());
    for (const file of applied.gone) this.dirty.mark(file, "scan", performance.now());
    this.waitForHeld(ours.held, leftAlone.filter((skip) => skip.reason === "held").map((skip) => skip.path));
    this.followIgnoreFiles(applied.touched);
    const skipped = leftAlone.map((skip) => skip.path);
    // What this worker's own rule change removes is published, but the base
    // and the disk tree keep their entries until a publication carrying the
    // removal is accepted (`pendingRemovals`, then they drop them): a cycle
    // that publishes nothing (a stop, a carry's hold, a refusal) leaves them
    // as they were, so an abandoned rule brings the snapshot's version in as
    // an update, never as this worker's deletion or revert. A `.gitignore`
    // left as it was publishes as the snapshot holds it, so then the
    // removals are not published either (without their rule they would
    // delete files elsewhere).
    const removing = [...scope.forRules];
    const rulesLeftAlone = skipped.some((file) => file === ".gitignore" || file.endsWith("/.gitignore"));
    if (rulesLeftAlone) skipped.push(...removing);
    const pendingRemovals = rulesLeftAlone ? [] : removing;
    // So does what may have gone with a folder after all: this worker still has it.
    const deleted = ours.changes.flatMap(({ path: file, after }) => (after ? [] : [file])), doubted = await this.missing.doubted(deleted, structure.ours);
    if (doubted.length) this.scheduleLook();
    for (const file of doubted) skipped.push(file);
    const unchangedState = [...skipped, ...pendingRemovals];
    const logRemovals = (outcome: "published" | "pending" | "rules_left_alone", why?: string) =>
      this.logRuleRemovals(scope.counts.removedForRules, scope.counts.keptForRules, outcome, why);
    if (rulesLeftAlone) logRemovals("rules_left_alone");
    // A path left alone (changed meanwhile, blocked, or outside this
    // worker's scope) keeps its older base and ours, so the next cycle merges
    // it again (and writes it once it comes into scope), and the publication
    // carries the snapshot's version there: nothing this worker did not
    // integrate is published. A masked directory keeps base and ours as they
    // were (it is frozen), and is published as the snapshot holds it.
    // One that a virus scanner keeps from this disk has no version here: the
    // snapshot's arrives again, and its absence is no deletion made here.
    const taken = leftAlone.filter((skip) => skip.reason === "refused" && skip.gone).map((skip) => skip.path);
    if (this.scanner) meta.refusedFiles = this.noteRefused(ours.taken, leftAlone);
    // One that is missing since keeps that mark, until it is clear what became of it.
    this.blocked = new Set([...ours.blocked, ...[...this.blocked].filter((file) => this.missing.waits(file))]);
    const asLeft = async (target: string, source: string, paths: readonly string[]) => this.overridden(await this.overridden(target, source, paths), EMPTY_TREE_ID, taken);
    const behind: string[] = [];
    for (const directory of structure.masked) if (!sameEntry(await entryAt(this.objects, theirs, directory), await entryAt(this.objects, structure.base, directory))) behind.push(directory);
    meta[BEHIND] = behind.length ? JSON.stringify(behind) : null;
    const newBase = await asLeft(await this.keepMasked(theirs, structure.base, structure.masked), structure.base, unchangedState);
    const newOurs = await this.overridden(await asLeft(await this.keepMasked(merge.root, ours.root, structure.masked), ours.root, unchangedState), structure.ours, doubted);
    const stats = new Map([...ours.stats, ...applied.stats]);
    for (const file of doubted) stats.delete(file);
    const doubts = new Set(doubted);
    Object.assign(meta, await this.savedMissing(ours.changes.filter(({ path: file }) => !doubts.has(file)), newOurs));
    for (const file of unshadowed) if (!stats.has(file)) stats.set(file, null);
    // What left the snapshot without a deletion is no longer synchronized
    // here (a pending removal keeps its row until it is accepted).
    for (const file of [...scope.drop, ...scope.remove.keys()]) if (!scope.forRules.has(file)) stats.set(file, null);
    const published = await this.overridden(structure.masked.length ? await this.keepMasked(merge.root, theirs, structure.masked) : merge.root, theirs, skipped);
    const integrated: BaseRow = { sequence: S.sequence, root: newBase, snapshotRoot: S.root };
    // The snapshot's files are on disk now: this worker's copy is complete
    // (with conflicts, too: the remediation works on it).
    if (structure.delivered.length || this.state.incomplete().length) this.setUpDue = true;
    for (const [directory, { whole }] of this.lostNow(S, structure)) {
      this.lost.delete(directory);
      this.setUpDue = true;
      if (!this.installed.find(({ root }) => root === directory)?.gitDir) this.rewritten.set(directory, whole);
      meta.lostCheckouts = this.lostMeta();
    }
    const unsettled = ours.unsettled.length;
    if (merge.conflicts.length) {
      for (const root of sweepRoots) this.gitfileSweeps.delete(root);
      if (pendingRemovals.length) logRemovals("pending", "this cycle stops for conflicts");
      // A case-only rename onto a name another worker holds: the saved base
      // keeps the renamed-from name's version this worker held, so renaming
      // it back (the remediation) merges as before the rename, not as an
      // addition against no base. While that name is no
      // opinion here, each cycle drops it from the base again.
      const stopBase = await this.withShadowedBases(integrated, { base: baseBeforeDrop, ours: oursBeforeDrop }, keepEmpty);
      throw await this.stopFor("sync_conflict", [conflictRefusal(merge.conflicts, (file) => this.caseCollisionOf(file))], undefined, merge.conflicts.map((conflict) => conflict.path), {
        caseCollisions: this.caseCollisionsOf(merge.conflicts.map((conflict) => conflict.path)),
        save: { base: stopBase, ours: newOurs, stats, structure, delivered: true, conflicts: merge.conflicts.map((conflict) => conflictRow(conflict, S.sequence)), hydrated: true, meta },
        // Only files another worker's .gitignore change took out: no edit conflicts.
        ...(merge.conflicts.every((conflict) => conflict.kind === "ignored_tracked")
          ? { message: `${merge.conflicts.length} file${merge.conflicts.length === 1 ? "" : "s"} this worker's index tracks left the synchronized workspace for another worker's .gitignore change: ${merge.conflicts.slice(0, 3).map((conflict) => JSON.stringify(conflict.path)).join(", ")}${merge.conflicts.length > 3 ? ", …" : ""}` }
          : {}),
      });
    }
    // A remediation's confirmation answers what it publishes from this
    // worker: each path its publication changes in the snapshot,
    // whichever tool changed the disk, ignore files included. Each attempt
    // answers for its own publication. Best effort: the confirmation never
    // fails on it.
    if (input.report)
      input.report.published = await this.publishedChanges(theirs, published).catch((error: unknown) => {
        this.log(`the confirmation cannot list what it publishes: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
    // A carry's uploads wait for the server's `createDirectory`, which a
    // publication now would consume: this cycle integrates the snapshot and
    // keeps its own changes for the cycle after (a confirmation publishes).
    const held = published !== theirs && !input.confirm && this.carryPending();
    const publishing = published !== theirs && !held;
    const removalsMeta = publishing && pendingRemovals.length ? JSON.stringify(pendingRemovals) : null;
    await this.save({ base: integrated, ours: newOurs, stats, structure, delivered: true, pending: publishing ? { expected: S.sequence, root: published } : null, resolved: !!input.confirm, hydrated: true, meta: { ...meta, pendingRemovals: removalsMeta } });
    this.logMissingBack(went, ours.back.size);
    // Only now are the rules of a deleted `.gitignore` over.
    this.followIgnoreFiles(ours.changes.flatMap(({ path: file, after }) => (after || doubts.has(file) ? [] : [{ path: file, stat: null }])));
    for (const root of sweepRoots) this.gitfileSweeps.delete(root);
    if (!publishing) {
      if (pendingRemovals.length) logRemovals("pending", held ? "a carry holds this worker's publications" : undefined);
      return { sequence: S.sequence, published: false, changed, unsettled, held };
    }
    // Publishing: an upload storage refuses (its room for this worker's
    // uploads, a tree it will not take) is a refusal of the publication.
    let sequence: number;
    let step: "upload" | "publish" = "upload";
    try {
      if (!(await this.hasOwnState())) throw folderGone();
      await this.upload(published, theirs);
      step = "publish";
      if (!(await this.hasOwnState())) throw folderGone();
      ({ sequence } = await this.publish(S.sequence, published));
    } catch (error) {
      // An answer that did not come: the publication may have been accepted,
      // so it stays pending and the next cycle repeats it exactly (storage
      // answers an accepted one with its sequence).
      if (!isDefinite(error) || isFolderGone(error)) throw error;
      await this.commit((tx) => {
        tx.setPending(null);
        tx.setMeta("pendingRemovals", null);
      });
      if (pendingRemovals.length) logRemovals("pending", `storage refused the publication carrying it (${error instanceof WorkspaceError ? error.code : "refused"})`);
      const reason = refusalReason(error);
      if ((reason?.code === "sequence_moved" || reason?.code === "checkout_changed") && input.attempt < PUBLISH_ATTEMPTS) return "retry";
      if (error instanceof StorageRefusalError && (error.code === "unsafe_path" || error.code === "unsafe_file")) {
        const code = error.code;
        const where = reason?.code === "rule" ? reason : null;
        // Storage names the first breach and up to 99 more.
        const named = where?.path ? [{ path: where.path, rule: where.rule }, ...(where.others ?? [])] : [];
        const problems: RuleProblem[] = named.map((entry) => ({ code, path: entry.path, rule: entry.rule || error.message.slice(0, 300) }));
        const refusals = problems.length ? ruleRefusals(problems) : [{ code, rule: error.message.slice(0, 600) || "Storage refused a path or file of the publication", paths: [], omitted: 0 }];
        throw await this.stopFor("unsafe_content", refusals, undefined, problems.map((problem) => problem.path));
      }
      // A file rule of storage's own (`workspace_too_large`): the account's
      // workspace would hold too many files or bytes (measure `tree`), a
      // directory too many entries (`directory`), or this worker's uploads
      // waiting for a publication too many bytes on storage's disk
      // (`uploads`). The evidence carries storage's measurements as it sent
      // them (`storageDetail`, which the server words with its remedy), its
      // sentence for them, and what holds most of the measure.
      if (error instanceof StorageRefusalError && isStorageCapacityCode(error.code)) {
        const detail = error.detail;
        const rule = (detail ? capacityMessage(detail, "user") : error.message || "Storage refused the publication: the synchronized workspace is too large").slice(0, 600);
        const largest = await this.contributors(published, detail?.unit === "bytes" ? "bytes" : "files").catch(() => ({ paths: [], omitted: 0 }));
        throw await this.stopFor("unsafe_content", [{ code: error.code, rule, paths: largest.paths, omitted: largest.omitted, ...(detail ? { storageDetail: detail } : {}) }], undefined, largest.paths.map((entry) => entry.path.replace(/\/$/, "")), { message: `Storage refused ${step === "upload" ? "this worker's upload" : "the publication"} (${error.code}): ${rule}` });
      }
      throw error;
    }
    const publishedBase = await asLeft(await this.keepMasked(published, structure.base, structure.masked), structure.base, skipped);
    // The removal is accepted: the disk tree and the stat cache drop what it
    // removed (the files stay on disk), with the base, in one transaction.
    const accepted = await this.acceptedRemovals(pendingRemovals, newOurs);
    await this.commit((tx) => {
      tx.setBase({ sequence, root: publishedBase, snapshotRoot: published });
      tx.setPending(null);
      tx.setMeta("lastPublish", JSON.stringify({ sequence, at: new Date().toISOString() }));
      accepted(tx);
    });
    if (pendingRemovals.length) logRemovals("published");
    this.options.onStateChange?.();
    return { sequence, published: true, changed, unsettled, held: false };
  }
  /** A publication carrying this worker's removals for its own rule change
   * was accepted: what its transaction also records. The disk tree drops
   * them (`from`, or the saved one), the stat cache forgets them; they stay
   * on disk, no opinion from now on. */
  private async acceptedRemovals(removals: readonly string[], from?: string): Promise<(tx: SyncStateTransaction) => void> {
    if (!removals.length) return (tx) => tx.setMeta("pendingRemovals", null);
    const held = new Set(this.state.checkouts().map((row) => row.directory));
    const keep = (directory: string) => held.has(directory) || !!this.current?.checkouts[directory];
    const oursRoot = await editTree(this.objects, from ?? this.state.meta("oursRoot") ?? (this.state.base() ?? EMPTY_BASE).root, removals.map((file) => [file, null] as [string, null]), keep);
    return (tx) => {
      tx.setMeta("oursRoot", oursRoot);
      for (const file of removals) tx.deleteStat(file);
      tx.setMeta("pendingRemovals", null);
    };
  }
  /** The removals the pending publication carries (`pendingRemovals`). */
  private pendingRemovals(): string[] {
    try {
      const value = JSON.parse(this.state.meta("pendingRemovals") ?? "[]");
      return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
    } catch {
      return [];
    }
  }
  /** Paths the apply step leaves alone: outside this worker's scope (its
   * ignore rules and `info/exclude`, an index not read yet, its case
   * folding), in a masked directory, or a file this worker has from its own
   * Git: a tracked file over the file limit (the snapshot's older version
   * never replaces it), on a worker whose Git does not run Git LFS any lfs
   * path (it never receives real content there), a Git LFS pointer at an
   * lfs path (`keptLfsPointer`), and a local file the index stopped listing
   * (`localKept`). `unmasked`: masked directories that this doesn't ask about:
   * the frozen one that a reset writes again, or the checkouts that only wait
   * for the first look since the start. `absent`: the disk does not hold the
   * directory it would be in, so nothing on disk is asked. */
  private async outOfScope(file: string, isDirectory: boolean, { absent = false, unmasked }: { absent?: boolean; unmasked?: string | ReadonlySet<string> } = {}) {
    if (this.isMasked(file, unmasked) || this.isLocalKept(file) || this.leftToOthers(file) || (await this.options.inclusion.decide(file, isDirectory, absent)) === "excluded") return true;
    if (!absent && (await this.spelledOtherwise(file))) return true;
    if (isDirectory) return false;
    if (!lfsSetup() && (await this.lfsMentioned(file)) && (await this.isLfsPath(file))) return true;
    if (absent) return false;
    const absolute = path.join(this.options.workspaceRoot, file);
    const stat = await fs.lstat(absolute).catch(() => null);
    if (!stat?.isFile()) return false;
    if (stat.size >= POINTER_BYTES.min && stat.size <= POINTER_BYTES.max) {
      const data = await fs.readFile(absolute).catch(() => null);
      if (data && lfsPointerSize(data) !== null && (await this.keptLfsPointer(file, objectId("blob", data), data))) return true;
    }
    return stat.size > WORKSPACE_LIMITS.fileBytes && (this.options.inclusion.isTrackedLoaded(file) === true || this.hasProvidedRecord(file));
  }

  // ---- Scope changes (removals.ts) -----------------------------------------

  /** What holds most of a tree's files or bytes (a `workspace_too_large`
   * stop's evidence): directories, expanded while one of their entries holds
   * most of them, and for bytes the largest files; at most 20. */
  private async contributors(root: string, unit: "files" | "bytes"): Promise<{ paths: PublicationRefusalPath[]; omitted: number }> {
    type Node = { path: string; directory: boolean; files: number; bytes: number; children: Node[] };
    const visit = async (tree: string, directory: string): Promise<Node> => {
      const node: Node = { path: directory, directory: true, files: 0, bytes: 0, children: [] };
      for (const entry of await this.objects.tree(tree)) {
        const file = directory ? `${directory}/${entry.name}` : entry.name;
        if (isDirectoryMode(entry.mode)) {
          const child = await visit(entry.id, file);
          node.children.push(child);
          node.files += child.files;
          node.bytes += child.bytes;
          continue;
        }
        const bytes = unit === "bytes" ? (this.state.stat(file)?.size ?? (await this.objects.size(entry.id).catch(() => 0))) : 0;
        node.files++;
        node.bytes += bytes;
        if (unit === "bytes") node.children.push({ path: file, directory: false, files: 1, bytes, children: [] });
      }
      return node;
    };
    const top = await visit(root, "");
    const measure = (node: Node) => (unit === "bytes" ? node.bytes : node.files);
    const total = measure(top) || 1;
    // Expand the largest directory while one entry of it holds most of it.
    let frontier = top.children.filter((node) => node.directory || measure(node) * 100 >= total);
    for (let round = 0; round < 40; round++) {
      frontier.sort((left, right) => measure(right) - measure(left));
      const index = frontier.findIndex((node) => node.directory && node.children.some((child) => measure(child) * 2 >= measure(node)));
      if (index < 0 || index >= 20) break;
      const [expanded] = frontier.splice(index, 1);
      frontier.push(...expanded!.children.filter((node) => node.directory || measure(node) * 100 >= total));
    }
    frontier = frontier.filter((node) => measure(node) > 0).sort((left, right) => measure(right) - measure(left));
    const listed = frontier.slice(0, 20).map((node): PublicationRefusalPath => {
      const checkout = this.options.inclusion.checkoutOf(node.path);
      return {
        path: (node.directory ? `${node.path}/` : node.path).slice(0, 16_400),
        rule: (unit === "bytes" ? `${formatBytes(node.bytes)} in ${node.files.toLocaleString("en-US")} file${node.files === 1 ? "" : "s"}` : `${node.files.toLocaleString("en-US")} files`) + ` (${Math.round((measure(node) * 100) / total)}% of the workspace)`,
        files: node.files,
        ...(unit === "bytes" ? { bytes: node.bytes } : {}),
        ...(checkout ? { checkout } : {}),
      };
    });
    return { paths: listed, omitted: Math.max(0, frontier.length - listed.length) };
  }

  /** Whether a directory is a checkout root of `S` or lies above one. */
  private holderTest(S: WorkspaceSnapshot) {
    const holders = new Set<string>();
    for (const root of Object.keys(S.checkouts)) for (let directory = root; directory && !holders.has(directory); directory = parentOf(directory)) holders.add(directory);
    return (directory: string) => holders.has(directory);
  }
  /** Whether this worker's index tracks a path (`unknown` while the index of
   * its checkout is not read: no Git metadata yet, or unreadable). */
  private async tracking(file: string): Promise<Tracking> {
    const inclusion = this.options.inclusion;
    const checkout = inclusion.checkoutOf(file);
    if (!checkout) return "untracked";
    const tracked = await inclusion.isTracked(file);
    const state = inclusion.checkoutStatus(checkout)?.state;
    if (state !== "loaded" && state !== "stale") return "unknown";
    return tracked ? "tracked" : "untracked";
  }
  /** The gitlinks of this worker's indexes that the last saved cycle did not
   * know (`gitlinks` meta, by checkout), and the meta to save. A checkout
   * whose index is not read keeps what was known of it. */
  private async gitlinkChanges(masked: readonly string[]): Promise<{ fresh: string[]; save: string }> {
    const inclusion = this.options.inclusion;
    let known: Record<string, string[]> = {};
    try {
      known = JSON.parse(this.state.meta("gitlinks") ?? "{}") as Record<string, string[]>;
    } catch {
      known = {};
    }
    const next: Record<string, string[]> = {};
    const fresh: string[] = [];
    for (const root of inclusion.checkoutRoots().sort()) {
      const before = Array.isArray(known[root]) ? known[root] : [];
      const links = masked.some((directory) => within(root, directory)) ? undefined : (await inclusion.ensureLoaded(root), inclusion.submodulesOf(root));
      if (!links) {
        if (before.length) next[root] = before;
        continue;
      }
      const list = [...links].sort();
      if (list.length) next[root] = list;
      const had = new Set(before);
      for (const link of list) if (!had.has(link)) fresh.push(link);
    }
    return { fresh, save: JSON.stringify(next) };
  }
  /** What a publication of the disk tree `ours` onto the snapshot `S` would
   * hold: the three-way merge, then the changes of scope. A cycle publishes
   * it and a recheck says what it is, so the two never disagree. The checkout
   * structure follows the server: the masked directories (a removal waiting
   * for a process) take no part. Nothing is recorded here: `gitlinks`,
   * `sweepGitfiles` and `sweepRoots` are for the cycle that saves it.
   * `against`: the snapshot's tree it was merged with, without the masked
   * directories. `structure`: a cycle's, which writes lost checkouts again, and what
   * else `comesBack` (`takeMissingBack`). */
  private async mergeInScope({ S, masked, keepEmpty, structure, comesBack, ...trees }: { S: WorkspaceSnapshot; base: string; ours: string; theirs: string; masked: readonly string[]; keepEmpty: (directory: string) => boolean; structure?: CheckoutStructure; comesBack?: readonly ComesBack[] }) {
    const mask = (root: string) => this.maskTree(root, masked);
    const [base, ours, theirs] = [await mask(trees.base), await mask(trees.ours), await mask(trees.theirs)];
    const both = await mergeTrees({
      store: this.objects,
      base,
      ours,
      theirs,
      keepEmpty,
      tempDirectory: path.join(this.options.stateDirectory, "merge"),
      // A worker's first copy keeps an existing file that differs, as a
      // conflict: also where the base it imported lacks the file (never a
      // line merge against no base on a first copy). So does the first merge
      // after a rebase onto no snapshot.
      firstCopy: !this.state.hydrated() || this.rebasedOntoNothing(),
    });
    const merged = structure ? await this.withLostFiles(S, structure, keepEmpty, await this.withMissingFiles(both, comesBack ?? [], keepEmpty)) : both;
    // What leaves the snapshot without a deletion (`removals.ts`): files a
    // `.gitignore` change newly excludes, gitfiles, entries beneath new
    // gitlinks. Their files stay on disk (a foreign gitfile excepted).
    const gitlinks = await this.gitlinkChanges(masked);
    // Of everything at once: not while some of it takes no part.
    const sweepGitfiles = !this.notLookedAt.size && this.state.meta("gitfilesSwept") !== GITFILE_SWEEP;
    const sweepRoots = [...this.gitfileSweeps].filter((root) => !this.isMasked(root));
    const scope = await scopeChanges({
      store: this.objects, workspaceRoot: this.options.workspaceRoot,
      base, ours, theirs, result: merged.root,
      isHolder: this.holderTest(S), checkoutOf: (file) => this.options.inclusion.checkoutOf(file), tracking: (file) => this.tracking(file),
      ownGitDirectories: (root) => {
        const installed = this.installed.find((checkout) => checkout.root === root);
        return installed?.gitDir ? [installed.gitDir, ...(installed.commonDir ? [installed.commonDir] : [])] : null;
      },
      newGitlinks: gitlinks.fresh, fold: (file) => this.options.inclusion.pathKey(file), sweepGitfiles, sweepRoots,
    });
    return { ...(await this.withScopeChanges(merged, scope, ours, keepEmpty)), against: theirs, scope, gitlinks: gitlinks.save, sweepGitfiles, sweepRoots };
  }
  /** The merge's result with the scope changes: dropped paths gone from it
   * and from the disk tree the apply step compares against (so their files
   * stay), a foreign gitfile gone from the result only (so it is deleted),
   * a guarded path kept as ours with an `ignored_tracked` conflict. */
  private async withScopeChanges(merge: MergeResult, scope: ScopeChanges, ours: string, keepEmpty: (directory: string) => boolean): Promise<{ root: string; conflicts: MergeConflict[]; ours: string }> {
    const dropped = [...scope.drop, ...scope.remove.keys()];
    if (!dropped.length && !scope.guarded.length) return { root: merge.root, conflicts: merge.conflicts, ours };
    const isDirectoryIn = async (root: string, file: string) => {
      const entry = await entryAt(this.objects, root, file);
      return !!entry && isDirectoryMode(entry.mode);
    };
    const changes: Array<[string, PathEntry | null]> = [];
    for (const file of dropped) if (!(await isDirectoryIn(merge.root, file))) changes.push([file, null]);
    for (const guard of scope.guarded) changes.push([guard.path, guard.ours]);
    const root = await editTree(this.objects, merge.root, changes, keepEmpty);
    const gone = new Set([...dropped, ...scope.guarded.map((guard) => guard.path)]);
    const guards: MergeConflict[] = scope.guarded.map((guard) => ({ path: guard.path, kind: "ignored_tracked", base: guard.base, ours: guard.ours, theirs: null, result: guard.ours }));
    const byPath = (left: MergeConflict, right: MergeConflict) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));
    const conflicts = [...merge.conflicts.filter((conflict) => !gone.has(conflict.path)), ...guards].sort(byPath);
    const kept: Array<[string, null]> = [];
    for (const file of scope.drop) if (!(await isDirectoryIn(ours, file))) kept.push([file, null]);
    return { root, conflicts, ours: kept.length ? await editTree(this.objects, ours, kept, keepEmpty) : ours };
  }
  private logScopeChanges(scope: ScopeChanges) {
    const { keptTracked, acceptedForRules, neverPublished, gitfiles, beneathGitlinks } = scope.counts;
    const files = (count: number, one: string, many: string) => `${count} file${count === 1 ? "" : "s"} ${count === 1 ? one : many}`;
    const parts = [
      keptTracked ? `${files(keptTracked, "a .gitignore change newly excludes stays", "a .gitignore change newly excludes stay")} synchronized: this worker's index tracks them, or is not read` : null,
      acceptedForRules ? `${files(acceptedForRules, "another worker's .gitignore change took out of the snapshot stays", "another worker's .gitignore change took out of the snapshot stay")} on disk` : null,
      neverPublished ? `${files(neverPublished, "another worker's .gitignore change excludes was not published and stays", "another worker's .gitignore change excludes were not published and stay")} on disk` : null,
      scope.guarded.length ? `${files(scope.guarded.length, "another worker's .gitignore change took out of the snapshot is", "another worker's .gitignore change took out of the snapshot are")} tracked here and kept for review` : null,
      gitfiles ? `${gitfiles} gitfile${gitfiles === 1 ? "" : "s"} left the snapshot${scope.remove.size ? ` (${scope.remove.size} of another worker deleted here)` : ""}` : null,
      beneathGitlinks ? `${files(beneathGitlinks, "beneath a new submodule leaves", "beneath new submodules leave")} the snapshot (kept on disk)` : null,
    ].filter(Boolean);
    if (parts.length) this.log(`workspace snapshots: ${parts.join("; ")}`);
  }
  /** What became of the removals this worker's own `.gitignore` change
   * makes (`count` files, `kept` of them on its disk), once the cycle
   * knows: published with the rule, kept pending (base and disk tree as
   * they were) until a publication carrying them is accepted, or waiting
   * with a `.gitignore` the apply step left alone. */
  private logRuleRemovals(count: number, kept: number, outcome: "published" | "pending" | "rules_left_alone", why?: string) {
    if (!count) return;
    const files = `${count} file${count === 1 ? "" : "s"} a .gitignore change newly excludes`;
    this.log(`workspace snapshots: ${
      outcome === "published" ? `${files} left the snapshot with this worker's publication${kept ? ` (${kept} of them on its disk, kept there)` : ""}`
      : outcome === "rules_left_alone" ? `${files} stay${count === 1 ? "s" : ""} synchronized for now: the .gitignore was left alone (changed meanwhile), and the removal waits for it`
      : `${files} ${count === 1 ? "is" : "are"} kept pending until a publication carrying ${count === 1 ? "its" : "their"} removal is accepted${why ? ` (${why})` : ""}`
    }`);
  }
  /** What a stop before the merge saves: the disk tree as read, and the base
   * with what the reconciliation did to it (checkouts removed or moved), at
   * the base's own sequence; the delivered checkouts' files were not
   * written, so they are not recorded. */
  private unmerged(base: BaseRow, ours: OursResult, structure: CheckoutStructure): SaveInput {
    return { base: { ...base, root: structure.base }, ours: ours.root, stats: ours.stats, structure, delivered: false };
  }

  /** `workspace.get` with this worker's ack: storage keeps the base's
   * snapshot as this worker's slot, and the answered one until the next ack
   * or publish. A base the store's history no longer has (`base_restored`:
   * a restore of the server's database discarded it) is rebased onto the
   * snapshot the refusal names first (`rebase`), and that one acknowledged:
   * a caller reads the base again afterwards. */
  private async readSnapshot(base: BaseRow): Promise<WorkspaceSnapshot> {
    for (let rebased = false; ; rebased = true) {
      try {
        const S = await this.options.store.get(base.sequence);
        this.current = S;
        return S;
      } catch (error) {
        const reason = refusalReason(error);
        if (reason?.code !== "base_restored" || rebased) throw error;
        base = await this.rebase(base, reason);
      }
    }
  }
  /**
   * The store's history no longer has this worker's base (`base_restored`):
   * a restore of the server's database discarded the snapshots after
   * `reason.sequence`, the newest one both histories hold, and this worker
   * integrated or published one of them. What it holds since is on its disk,
   * which the disk tree records; that snapshot becomes the base, so the next
   * merge publishes this worker's files on top of the current snapshot and
   * integrates what changed there since the restore, never older content over
   * newer. Where this worker left paths alone outside its scope, the base
   * takes the disk tree's entries (`baseOver`). Without such a snapshot
   * (`root` null: the store keeps none, its restore window passed) the base
   * is the empty tree, and the next merge works as a first copy does: a file
   * that differs from the snapshot's is kept as a conflict, nothing is
   * deleted. Until a cycle merged it (`restoreRebase`), that cycle's checkout
   * structure keeps the checkouts of branches the restore lost
   * (`reconcile`). Answers the new base.
   */
  private async rebase(base: BaseRow, reason: { sequence: number; root: string | null }): Promise<BaseRow> {
    const root = reason.root;
    // What this worker lacks of it: the snapshot it held as its base's shares
    // most of it.
    if (root) await this.fetchTree(root, base.snapshotRoot);
    const next: BaseRow = root
      ? { sequence: reason.sequence, root: await this.baseOver(root, this.state.meta("oursRoot") ?? base.root, await this.behind(base, root)), snapshotRoot: root }
      : { sequence: 0, root: EMPTY_TREE_ID, snapshotRoot: null };
    const rebase: RestoreRebase = { from: base.sequence, sequence: next.sequence, root, at: new Date().toISOString() };
    await this.commit((tx) => {
      tx.setBase(next);
      tx.setMeta("restoreRebase", JSON.stringify(rebase));
    });
    this.fullScan = true;
    // Its merge takes all this worker holds: `attempt` scans the rest.
    await this.endFirstLook();
    this.log(`workspace snapshots: the server's database was restored to a point before snapshot ${base.sequence}, which this worker integrated: ${root
      ? `it merges what it holds onto snapshot ${reason.sequence}, the newest one the server still has, and publishes the result on top of the current one`
      : "the server keeps no snapshot this worker shares, so it merges what it holds as a first copy does (a file that differs from the server's stops for review)"}`);
    this.options.onStateChange?.();
    return next;
  }
  /** The rebase onto the restored head that no cycle merged yet, or null. */
  private restoreRebase(): RestoreRebase | null {
    const value = this.state.meta("restoreRebase");
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as RestoreRebase;
      return parsed && typeof parsed === "object" && (parsed.root === null || isObjectId(parsed.root)) ? parsed : null;
    } catch {
      return null;
    }
  }
  /** A rebase onto no snapshot waits for its merge: that merge works as a first copy's. */
  private rebasedOntoNothing() {
    const rebase = this.restoreRebase();
    return !!rebase && !rebase.root;
  }
  /** The checkouts this worker keeps for a restore of the server's database
   * that lost their branch (`reconcile`). */
  private restoreKept(): RestoreKept[] {
    const value = this.state.meta("restoreKept");
    if (!value) return [];
    const text = (field: unknown): field is string => typeof field === "string" && !!field;
    const nullable = (field: unknown) => field === null || text(field);
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((entry): entry is RestoreKept => !!entry && text(entry.directory) && typeof entry.branchId === "string"
          && (entry.moving === undefined || (!!entry.moving && text(entry.moving.directory) && text(entry.moving.ref) && nullable(entry.moving.repositoryId)))
          && (entry.aside === undefined || (!!entry.aside && text(entry.aside.from) && nullable(entry.aside.ref) && nullable(entry.aside.commit) && nullable(entry.aside.repositoryId) && text(entry.aside.at))))
        : [];
    } catch {
      return [];
    }
  }
  /** The checkouts kept for a restore that lost their branch: their
   * files and commits stay as they are, out of synchronization, in place
   * (their history step reports them), or moved aside once their branch was
   * created again under the same name (`aside`). */
  keptCheckouts(): RestoreKept[] {
    return this.restoreKept();
  }
  /** The fetch: every object of `S` the local store lacks. The base's snapshot
   * is the `have` only while storage keeps it as this worker's slot (a slot
   * the size bound dropped, or an ack of a snapshot storage no longer keeps,
   * answers another slot or none): otherwise the whole snapshot is walked. */
  private async fetchSnapshot(S: WorkspaceSnapshot, base: BaseRow) {
    if (!S.root || S.root === base.snapshotRoot) return;
    let have = S.slot === undefined || S.slot === base.sequence ? base.snapshotRoot : null;
    for (let after: string | undefined, page = 0; ; page++) {
      let answer: Awaited<ReturnType<WorkspaceStore["missing"]>>;
      try {
        answer = await this.options.store.missing(S.root, have, after);
      } catch (error) {
        // A `have` storage no longer stores: walk the whole snapshot instead.
        // Storage names every root of the read it lacks, so only a
        // refusal naming `have` is that; one naming `want` stands.
        const reason = refusalReason(error);
        if (have && reason?.code === "object_missing" && reason.ids.includes(have)) {
          have = null;
          after = undefined;
          continue;
        }
        throw error;
      }
      const wanted = await this.lacking(answer);
      if (wanted.length) await this.options.store.objects(wanted, async (object) => {
        await this.objects.putStored(object.id, object.stored);
        this.written++;
      }, async (object) => {
        this.written++;
        return this.receiveLarge(object);
      });
      if (!answer.next) break;
      after = answer.next;
    }
  }
  /** What the local store lacks of a page. A stop doesn't wait for the pages
   * of a large copy: what has arrived stays, and the next start gets the rest. */
  private async lacking({ objects, next }: Awaited<ReturnType<WorkspaceStore["missing"]>>) {
    const wanted = [];
    for (const object of objects) {
      if (next && this.closed) throw new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true);
      if (!(await this.objects.has(object.id))) wanted.push(object);
    }
    return wanted;
  }
  /** Every object of the tree `root` the local store lacks, from storage
   * (a snapshot storage keeps, its objects fetched again); with `have` (a
   * tree this worker holds whole), only what differs from it path by path. */
  private async fetchTree(root: string, have: string | null = null) {
    for (let after: string | undefined; ; ) {
      let answer: Awaited<ReturnType<WorkspaceStore["missing"]>>;
      try {
        answer = await this.options.store.missing(root, have, after);
      } catch (error) {
        // A `have` storage no longer stores: the whole tree instead.
        const reason = refusalReason(error);
        if (have && reason?.code === "object_missing" && reason.ids.includes(have)) {
          have = null;
          after = undefined;
          continue;
        }
        throw error;
      }
      const wanted = await this.lacking(answer);
      if (wanted.length) await this.options.store.objects(wanted, async (object) => {
        await this.objects.putStored(object.id, object.stored);
        this.written++;
      }, async (object) => {
        this.written++;
        return this.receiveLarge(object);
      });
      if (!answer.next) break;
      after = answer.next;
    }
  }
  /** A large object's ranges, written as they arrive and verified as a
   * stream before the local store keeps it. */
  private readonly receiveLarge = (object: { id: string }) => this.objects.receiveStored(object.id);
  /** The objects of `ids` as the store client uploads them: a large stored
   * form read in slices from its file (verified first), never whole. */
  private async *uploadable(ids: Iterable<string>): AsyncGenerator<StoredObject | LargeStoredObject> {
    const store = this.objects;
    for (const id of ids) {
      const length = await store.storedLength(id);
      if (length <= STREAM_BYTES) {
        const object = await store.stored(id);
        yield { id, kind: object.kind, stored: object.stored };
        continue;
      }
      const { kind } = await store.header(id);
      yield { id, kind, length, slice: (offset, bytes) => store.storedSlice(id, offset, bytes), verify: () => store.verify(id) };
    }
  }
  /** Uploads the objects of `root` that `theirs` lacks. */
  private async upload(root: string, theirs: string | null) {
    await this.options.store.put(this.uploadable(await newObjects(this.objects, root, theirs)));
  }
  /** `workspace.publish`, uploading what storage says it lacks once. */
  private async publish(expected: number, root: string) {
    try {
      return await this.options.store.publish(expected, root);
    } catch (error) {
      const reason = refusalReason(error);
      if (reason?.code !== "object_missing") throw error;
      await this.options.store.put(this.uploadable(reason.ids));
      return this.options.store.publish(expected, root);
    }
  }
  /** A publication whose answer was lost: repeated, since an exact repeat of
   * an accepted publish answers its sequence. Unanswered again, it stays
   * pending (the cycle fails and is tried again); refused before admission,
   * it was never accepted and this cycle merges again. Answers whether it
   * was accepted. */
  private async settlePending(): Promise<boolean> {
    const pending = this.state.pending();
    if (!pending) return false;
    const base = this.state.base() ?? EMPTY_BASE;
    let sequence: number;
    try {
      ({ sequence } = await this.options.store.publish(pending.expected, pending.root));
    } catch (error) {
      if (!isDefinite(error)) throw error;
      await this.commit((tx) => {
        tx.setPending(null);
        tx.setMeta("pendingRemovals", null);
      });
      return false;
    }
    const overrides: Array<[string, PathEntry | null]> = [];
    if (base.snapshotRoot) await diffTrees(this.objects, base.snapshotRoot, base.root, async (file) => { overrides.push([file, await entryAt(this.objects, base.root, file)]); });
    // The removals it carries are accepted: the base drops them (the
    // publication lacks them), and the disk tree and stat cache too.
    const removals = this.pendingRemovals();
    const kept = overrides.filter(([file]) => !removals.includes(file));
    const root = kept.length ? await editTree(this.objects, pending.root, kept) : pending.root;
    const accepted = await this.acceptedRemovals(removals);
    await this.commit((tx) => {
      tx.setBase({ sequence, root, snapshotRoot: pending.root });
      tx.setPending(null);
      tx.setMeta("lastPublish", JSON.stringify({ sequence, at: new Date().toISOString() }));
      accepted(tx);
    });
    this.logRuleRemovals(removals.length, 0, "published");
    this.options.onStateChange?.();
    return true;
  }

  // ---- Carries waiting for the server ----------------------------------------

  /** Whether a carry still waits for the server's `createDirectory` (its
   * deadline not passed). */
  private carryPending() {
    const now = performance.now();
    for (const [source, carry] of this.carries) if (carry.until <= now) this.carries.delete(source);
    return this.carries.size > 0;
  }
  /** A snapshot with a new checkout whose tree is one a source's carry
   * prepared: the server created that checkout, and the carry's uploads are
   * used. The source's own checkout, or another this worker holds, holding
   * the same tree (nothing to carry, or a branch with the same files) is no
   * new checkout. */
  private async releaseCarries(S: WorkspaceSnapshot) {
    if (!this.carryPending() || !S.root) return;
    const held = new Set(this.state.checkouts().map((row) => row.directory));
    for (const directory of Object.keys(S.checkouts)) {
      if (held.has(directory)) continue;
      const entry = await entryAt(this.objects, S.root, directory);
      if (!entry) continue;
      for (const [source, carry] of this.carries)
        if (source !== directory && carry.trees.has(entry.id)) {
          this.carries.delete(source);
          this.log(`the checkout ${JSON.stringify(directory)} was created with the files carried from ${JSON.stringify(source)}; publications resume`);
        }
    }
  }
  /** The server gave up creating a branch from `source` (its creation
   * failed): the hold its carry set ends now, and the cycle it held back runs. */
  releaseCarry(source: string) {
    if (!this.carries.delete(source)) return false;
    this.log(`the carry of ${JSON.stringify(source)} was released: the branch was not created; publications resume`);
    this.scheduleCarryDeadline();
    this.trigger();
    return true;
  }
  /** At a carry's deadline, the cycle it held back runs. */
  private scheduleCarryDeadline() {
    if (this.carryTimer) clearTimeout(this.carryTimer);
    this.carryTimer = null;
    if (!this.carryPending() || this.closed) return;
    const next = Math.min(...[...this.carries.values()].map((carry) => carry.until));
    this.carryTimer = setTimeout(() => {
      this.carryTimer = null;
      this.trigger();
      this.scheduleCarryDeadline();
    }, Math.max(0, next - performance.now()) + 10);
    this.carryTimer.unref?.();
  }

  // ---- Checkout structure ----------------------------------------------------

  /**
   * Checkout structure follows the server. A checkout this worker holds
   * whose branch the snapshot no longer lists is removed (only that removal
   * waits for a process still running in it); a branch listed at another
   * directory is moved, or waits with both directories until it can be; a
   * checkout of the snapshot this worker does not hold
   * leaves the base there, so the merge writes its files (and merges them
   * with any that are already on disk, as on a new worker). A checkout the
   * server makes beside a directory to adopt it (`isAdoptingDirectory`) takes
   * no part: the server moves it into the directory's place, and the worker
   * then takes the branch's checkout at the directory itself. One this
   * worker took all the same (a release before this one, or a snapshot read
   * mid-adoption) goes once the snapshot no longer lists it there; the
   * directory itself is never touched for it. A checkout whose folder is gone
   * from the disk is one this worker does not hold (`followLeaving`; `looks`:
   * the paths this cycle reads; `asked`: it takes all that is on the disk), and
   * one whose folder is going moves once that is over.
   */
  private async reconcile(S: WorkspaceSnapshot, before: BaseRow, cycle: { looks: readonly string[]; asked: boolean }): Promise<CheckoutStructure> {
    this.installed = await this.options.host.checkouts();
    const later = new Map<string, { place: string; listed: string | null }>();
    const base = await this.followRecords(S, before, later);
    let baseRoot = base.root, oursRoot = this.state.meta("oursRoot") ?? base.root;
    const scans: string[] = [], delivered: CheckoutStructure["delivered"] = [], removed: string[] = [], moved: CheckoutStructure["moved"] = [];
    this.structureWaiting = this.structureNext = false;
    const waiting: WaitingCheckout[] = [];
    this.pruneAttributeState();
    const unknown = await this.seedCheckouts(S);
    const byBranch = new Map(Object.entries(S.checkouts).filter(([directory]) => !isAdoptingDirectory(directory)).map(([directory, entry]) => [entry.branchId, { directory, ...entry }]));
    // A branch the snapshot lists only beside its directory, at an adoption's
    // checkout, is still being written: a checkout of it this worker holds
    // waits (masked), never removed for it (as the seeding treats it).
    const adopting = new Set(Object.entries(S.checkouts).filter(([directory]) => isAdoptingDirectory(directory)).map(([, entry]) => entry.branchId));
    const exists = (directory: string) => fs.lstat(path.join(this.options.workspaceRoot, directory)).then(() => true, (error) => !vanished(error));
    const isFolder = (directory: string) => fs.lstat(path.join(this.options.workspaceRoot, directory)).then((stat) => stat.isDirectory(), () => false);
    const frozen = new Set([...this.options.host.frozen(), ...this.freezes.keys()]);
    /** Nothing of this checkout is in `directory` any more, so there is nothing
     * to look at. Answers whether there was. */
    const leaves = (directory: string) => {
      const waited = this.notLookedAt.delete(directory);
      if (waited && !frozen.has(directory)) this.masked.delete(directory);
      return waited;
    };
    const remove = async (directory: string) => {
      baseRoot = await editTree(this.objects, baseRoot, [[directory, null]]);
      oursRoot = await editTree(this.objects, oursRoot, [[directory, null]]);
      removed.push(directory);
      leaves(directory);
    };
    const previouslyMasked = new Set([...this.masked, ...this.thawed]);
    this.masked.clear();
    this.clearedUp.clear();
    this.thawed.clear();
    for (const directory of frozen) this.masked.add(directory);
    for (const directory of this.notLookedAt) this.masked.add(directory);
    for (const [directory, { place, listed }] of later) for (const at of [directory, place, listed]) if (at) this.masked.add(at);
    const strangers = (this.strangers = await this.strangersIn(S));
    /** Where the server has the checkout, and another project's folder is. */
    const isAnothers = (directory: string) => {
      this.masked.add(directory);
      waiting.push({ directory, to: directory, message: `checkout ${directory} isn't synchronized: somebody put another project's folder in its place. It goes on once its own folder is back` });
    };
    // One that has to move is told what it waits for below.
    for (const [directory, branchId] of strangers) if (S.checkouts[directory]?.branchId === branchId) isAnothers(directory);
    // The checkouts of branches a restore of the server's database lost
    // stay as they are, out of synchronization, while their directory
    // does: never removed, moved or written. One whose directory is gone (the
    // user deleted it) is forgotten, and goes as a deleted branch's does.
    // Once its branch is created again under the same name, one moves aside
    // (below) to `projects/<slug>/.kept-after-restore/`, which is never
    // synchronized (`scope.ts`); deleted from there, it is forgotten with the
    // ref that kept its commits.
    const keptEntries: RestoreKept[] = [];
    const keptNow = new Map<string, RestoreKept>();
    // The directories kept checkouts moved aside from: the old branch's row
    // that a move's cycle left (it failed before its save) is only dropped,
    // never removed as a deleted branch's checkout: the directory is the new
    // branch's.
    const keptFrom = new Map<string, RestoreKept>();
    const keptGone: string[] = [], keptLogs: string[] = [], movedAside = new Set<string>();
    let keptChanged = false;
    for (let entry of this.restoreKept()) {
      if (entry.aside) {
        if ((await exists(entry.directory)) || !(await this.forgetKeptCopy({ directory: entry.directory, ref: entry.aside.ref, repositoryId: entry.aside.repositoryId, worktree: entry.aside.worktree ?? null }))) {
          keptEntries.push(entry);
          keptFrom.set(entry.aside.from, entry);
        } else {
          keptChanged = true;
          keptLogs.push(`the copy at ${JSON.stringify(entry.directory)} of the checkout kept for a restore of the server's database is gone from this worker's disk: it is forgotten, with its commits`);
          await this.removeEmptiedParents(entry.directory);
        }
        continue;
      }
      // A move aside an interruption left done on disk is finished below.
      if ((await exists(entry.directory)) || (entry.moving && (await exists(entry.moving.directory)))) {
        // The workbench installed there, for a checkout kept before it was recorded.
        const installed = entry.workbenchId ? undefined : this.installed.find((checkout) => checkout.root === entry.directory);
        if (installed) {
          entry = { ...entry, workbenchId: installed.workbenchId };
          keptChanged = true;
        }
        keptEntries.push(entry);
        keptNow.set(entry.directory, entry);
        this.masked.add(entry.directory);
        continue;
      }
      // Gone, and so is any ref a move aside begun made.
      if (entry.moving && !(await this.forgetKeptCopy({ directory: entry.moving.directory, ref: entry.moving.ref, repositoryId: entry.moving.repositoryId, worktree: null }))) {
        keptEntries.push(entry);
        continue;
      }
      keptChanged = true;
      keptGone.push(entry.directory);
    }
    const keptNew: RestoreKept[] = [];
    // Until a cycle merged a rebase onto the restored head, a checkout whose
    // branch the snapshot no longer lists is one the restore lost when the
    // restored head has nothing at its directory (it was made after the
    // restore point), or when there is no restored head to tell.
    const rebase = this.restoreRebase();
    const delayed = new Map<string, { to: string; said: string; used?: true }>(), copies = new Map<string, { to: string; said: string }>();
    // Every branch of a project moves with it, and each is compared with the others.
    const keys = new Map<string, string>(), key = (directory: string) => keys.get(directory) ?? (keys.set(directory, this.options.inclusion.pathKey(directory)), keys.get(directory)!);
    const overlap = (left: string, right: string) => within(key(left), key(right)) || within(key(right), key(left));
    /** Whether both are in one folder of this disk, which they call by names
     * that differ in the letters' case only. */
    const inOtherLetters = (left: string, right: string) => {
      const [names, others] = [left.split("/"), right.split("/")], at = names.findIndex((name, index) => name !== others[index]);
      return at >= 0 && at < Math.min(names.length, others.length) - 1 && key(names[at]!) === key(others[at]!);
    };
    /** Whether a checkout still has to leave the folder that `target` is in by
     * another spelling, or to get the new letters of its own name there
     * (`itself` below). */
    const isBeside = ({ directory, branchId }: CheckoutRow, target: string) => byBranch.get(branchId)?.directory !== directory && !keptNow.has(directory) && inOtherLetters(directory, target);
    const leavesFor = ({ directory, branchId }: CheckoutRow) => key(byBranch.get(branchId)?.directory ?? "") !== key(directory);
    /** Where the server has the branch now. */
    const targetOf = ({ branchId }: CheckoutRow) => byBranch.get(branchId)?.directory;
    /** Those that have to leave before the checkout can go: they are at its new
     * place, or above or below it, or beside it. By branch, until one has moved. */
    const ahead = new Map<string, CheckoutRow[]>(), waitsFor = (row: CheckoutRow) => {
      const target = targetOf(row), known = ahead.get(row.branchId);
      if (known) return known;
      const found = target ? held.filter((it) => it.branchId !== row.branchId && S.checkouts[it.directory]?.branchId !== it.branchId && (overlap(it.directory, target) || isBeside(it, target))) : [];
      ahead.set(row.branchId, found);
      return found;
    };
    /** The checkouts that wait for each other, `row` among them, as where two
     * projects took each other's names: none can go first. Null for one that waits
     * for nobody, or only until others have gone. */
    const knotOf = (row: CheckoutRow): CheckoutRow[] | null => {
      const reach = (first: CheckoutRow) => {
        const seen = new Map<string, CheckoutRow>(), next = [first];
        while (next.length) for (const it of waitsFor(next.pop()!)) if (!seen.has(it.branchId)) next.push(seen.set(it.branchId, it).get(it.branchId)!);
        return seen;
      };
      const all = reach(row);
      return all.delete(row.branchId) ? [row, ...[...all.values()].filter((it) => reach(it).has(row.branchId))] : null;
    };
    /** A place that no project has, for a checkout that goes on from there. */
    const asideOf = ({ directory }: CheckoutRow) => `projects/aside-${randomUUID().slice(0, 8)}/${directory.split("/").slice(2).join("/")}`;
    /** Whether some of them have yet to be looked at since the start. Their turn
     * is next. */
    const lookFirst = (rows: readonly CheckoutRow[]) => {
      const missing = rows.filter(({ directory }) => this.notLookedAt.has(directory));
      for (const { directory } of missing) this.lookSoon.add(directory);
      return missing.length > 0;
    };
    /** Where the folder of a checkout in a ring is: `here`, as far as anybody can
     * tell; `there`, at its new place already, since somebody put it there; or
     * `gone`, and written again at the new place. Null: nobody knows. */
    const whereIs = async ({ directory, branchId, projectId }: CheckoutRow): Promise<"here" | "there" | "gone" | null> => {
      const target = byBranch.get(branchId)!.directory;
      if ((await isFolder(directory)) && !strangers.has(directory)) return "here";
      if (await this.options.host.liesAt(directory, target, projectId)) return "there";
      return this.lost.get(target)?.whole ? "gone" : null;
    };
    /** That nobody may move a folder is a reason for its own checkout to wait,
     * never for the others. */
    const unmovable = (error: unknown, isAny = false) => {
      if (!isAny && !UNMOVABLE.has((error as NodeJS.ErrnoException | null)?.code ?? "")) throw error;
      return { failed: error instanceof Error ? error.message : String(error) };
    };
    const untilBack = (directory: string) => `its own folder is back in ${directory}, or in its new place: somebody put another branch's folder there, and this worker does that by itself`;
    /** Whether each of them can go now, as far as anybody knows. `isHere`: with
     * its folder. */
    const canGo = async (rows: readonly CheckoutRow[], isHere: (row: CheckoutRow) => boolean = () => true) => {
      for (const row of rows) {
        const { directory } = row;
        if (frozen.has(directory) || gone.paused.has(directory) || keptNow.has(directory) || later.has(directory) || (await this.leaving.inTheWay(directory)) || (await this.options.host.isInUse?.(directory))) return false;
        if (isHere(row) && (!(await isFolder(directory)) || (await this.leaving.isGone(directory)))) return false;
      }
      return true;
    };
    // An installed checkout whose branch is not known yet takes no part
    // until it is (the seeding is tried again).
    for (const directory of unknown) this.masked.add(directory);
    if (unknown.length) this.retrySeeding();
    // An adoption's checkout beside its directory is the server's.
    for (const directory of Object.keys(S.checkouts)) if (isAdoptingDirectory(directory)) this.masked.add(directory);
    // A branch whose name this disk can't hold as a directory stays elsewhere.
    for (const directory of Object.keys(S.checkouts)) if (unheldPath(this.rules, directory)) this.masked.add(directory);
    const gone = await this.followLeaving(S, base, cycle, (branchId) => byBranch.get(branchId)?.directory ?? null);
    scans.push(...gone.scans);
    baseRoot = await gone.without(baseRoot);
    oursRoot = await gone.without(oursRoot);
    for (const [directory, now] of this.misspelled) waiting.push({ directory: now, to: directory });
    let held = this.state.checkouts();
    /** The checkout's folder and record are at `place` now: what the state has
     * of it comes along. */
    const follow = async ({ directory, branchId, projectId }: CheckoutRow, place: string) => {
      const moveIn = async (root: string) => editTree(this.objects, root, [[directory, null], [place, await entryAt(this.objects, root, directory)]], (at) => at === place);
      baseRoot = await moveIn(baseRoot);
      oursRoot = await moveIn(oursRoot);
      moved.push({ from: directory, to: place, branchId, projectId });
      this.dirty.clear(directory);
      this.departures.clear(directory);
      this.activity.set(place, Math.max(this.activity.get(place) ?? 0, this.activity.get(directory) ?? 0));
      const waited = leaves(directory);
      if (waited) this.notLookedAt.add(place);
      if (waited) this.masked.add(place);
      else scans.push(place);
      this.leaving.moved(directory, place);
      this.forgetProvided(directory, place);
    };
    const plans = new Map(held.flatMap(({ directory, branchId }): Array<[string, readonly [string, string]]> => {
      // Where the last worker moved it, for one whose record can't follow yet: nothing else says that.
      const place = later.get(directory)?.place ?? byBranch.get(branchId)?.directory;
      return place && place !== directory ? [[branchId, [directory, place]]] : [];
    }));
    /** Saved before a folder moves: all that this cycle may move, and where. A
     * worker that ends before the move is recorded finds the folder by that
     * (`followRecords`), whatever its project is called by then. */
    const plan = async ({ directory, branchId }: CheckoutRow, place: string) => {
      plans.set(branchId, [directory, place]);
      const saved = JSON.stringify([...plans].map(([id, [from, to]]) => [id, from, to]));
      if (this.state.meta("plannedMoves") !== saved) await this.commit((tx) => tx.setMeta("plannedMoves", saved));
    };
    // The folders above a place are made before the move. Where that failed, and
    // the checkout has to go elsewhere by now, they are still there, and empty.
    // (Not removed at once: that would wake the watcher, and start the next try.)
    for (const [branchId, , place] of JSON.parse(this.state.meta("plannedMoves") ?? "[]") as Array<[string, string, string]>) if (plans.get(branchId)?.[1] !== place) await this.removeEmptiedParents(place);
    if (!plans.size && this.state.meta("plannedMoves")) await this.commit((tx) => tx.setMeta("plannedMoves", null));
    /** Saves moves that are done, before anything else happens. `letters`: a folder
     * above has other ones now. */
    const keep = async (steps: CheckoutStructure["moved"], letters?: { from: string; to: string }) => {
      const theirs = S.root ?? EMPTY_TREE_ID;
      await this.saveMoved(this.state.base() ?? base, steps, letters, theirs);
      baseRoot = await this.moveIn(baseRoot, steps, letters, theirs);
      oursRoot = await this.moveIn(oursRoot, steps, letters);
      for (const { from, to } of steps) {
        this.dirty.clear(from);
        this.departures.clear(from);
        this.leaving.moved(from, to);
        this.forgetProvided(from, to);
      }
    };
    let isElsewhere = false;
    /** What moved is read in this cycle, and in the next one should this one fail. */
    const settle = (places: readonly string[]) => {
      isElsewhere = true;
      held = this.state.checkouts();
      ahead.clear();
      for (const place of places) {
        scans.push(place);
        this.dirty.markScan(place, performance.now());
      }
    };
    /** This worker gave a folder other letters: what it holds beside its
     * checkouts comes along in the state, where that has it by the old ones. */
    const spell = async (letters: { from: string; to: string }) => {
      if (!(await this.filesBeside(oursRoot, letters.from)).length && !(await this.filesBeside(baseRoot, letters.from)).length) return;
      await keep([], letters);
      settle([letters.to]);
    };
    for (const one of gone.letters) await spell(one);
    /** The folder above a checkout's new place can be there already by other
     * letters, for what it held beside those that left it. It gets the server's. */
    const listed = Object.keys(S.checkouts), spellAbove = async (places: readonly string[]) => {
      if (!this.options.caseInsensitive || !places.length) return;
      const letters: Array<{ from: string; to: string }> = [];
      await this.respell(places, (folder) => listed.some((directory) => within(directory, folder)), letters);
      for (const one of letters) await spell(one);
      for (const place of places) if (this.misspelled.has(place)) this.masked.add(place);
      if (this.misspelled.size) this.scheduleLook();
    };
    /** By branch, what one waits for that can go only together with others. */
    const together = new Map<string, string>();
    let isRetried = false;
    const counts = new Map<string, number>();
    for (const { branchId } of held) counts.set(branchId, (counts.get(branchId) ?? 0) + 1);
    for (const row of [...held]) {
      const target = targetOf(row);
      if (!target || target === row.directory || together.has(row.branchId) || counts.get(row.branchId)! > 1) continue;
      // Its project's folder gets other letters, which this disk doesn't tell
      // apart: the folder at once, also while its checkouts are used, since what
      // it holds beside them goes on by the new name. Then all of them together:
      // with two names for the folder, the state would lose what it has by the
      // old one.
      if (key(target) === key(row.directory)) {
        const [names, now] = [target.split("/"), row.directory.split("/")], depth = names.findIndex((name, index) => name !== now[index]) + 1, [folder, called] = [names, now].map((parts) => parts.slice(0, depth).join("/")) as [string, string];
        const inside = held.filter(({ directory }) => within(key(directory), key(folder)));
        if (!(await this.sameFolder(row.directory, target))) continue;
        for (const { branchId } of inside) together.set(branchId, "");
        // A program on Windows can keep it from that. Then nothing in it goes on.
        if (!(await this.respellTo(folder))) {
          for (const at of [called, folder]) this.masked.add(at);
          this.structureWaiting = isRetried = true;
          continue;
        }
        await spell({ from: called, to: folder });
        if (lookFirst(inside)) {
          for (const { branchId } of inside) together.set(branchId, ITS_TURN);
          continue;
        }
        if (!inside.every((it) => key(targetOf(it) ?? "") === key(it.directory)) || !(await canGo(inside)) || (await this.options.host.moveCheckout(called, folder, true, row.projectId)) !== "moved") {
          this.structureWaiting = true;
          continue;
        }
        this.log(`${called} is called ${folder} now, as on the server`);
        const steps = inside.filter((it) => targetOf(it) !== it.directory).map((it) => ({ from: it.directory, to: targetOf(it)!, branchId: it.branchId, projectId: it.projectId }));
        await keep(steps);
        // Another project's folder among them is there by the new letters, too.
        for (const { from, to, branchId } of steps) {
          if (!strangers.delete(from)) continue;
          strangers.set(to, branchId);
          isAnothers(to);
        }
        settle(steps.flatMap(({ to }) => (strangers.has(to) ? [] : [to])));
        continue;
      }
      // Where checkouts wait for each other, as those of two projects that took
      // each other's names, one after the other goes to its new place, and
      // aside where none can. Each step is saved before the next one: a worker
      // that is ended in between goes on from there, as after any move.
      const knot = knotOf(row);
      if (!knot) continue;
      const say = (why: string) => knot.forEach(({ branchId }) => together.set(branchId, why));
      say("");
      if (lookFirst(knot)) {
        say(ITS_TURN);
        continue;
      }
      const places = new Map<string, Awaited<ReturnType<typeof whereIs>>>(), isIn = ({ branchId }: CheckoutRow) => knot.some((it) => it.branchId === branchId);
      for (const it of knot) places.set(it.branchId, await whereIs(it));
      const lost = knot.find(({ branchId }) => !places.get(branchId)), isHere = ({ branchId }: CheckoutRow) => places.get(branchId) === "here";
      if (lost && !gone.paused.has(lost.directory) && (await isFolder(lost.directory))) say(untilBack(lost.directory));
      if (lost || knot.some((it) => counts.get(it.branchId)! > 1 || waitsFor(it).some((other) => !isIn(other))) || !(await canGo(knot, isHere))) {
        this.structureWaiting = true;
        continue;
      }
      this.log(`checkouts ${knot.map(({ directory }) => directory).join(", ")} take each other's places`);
      const at = new Map(knot.map(({ branchId, directory }) => [branchId, directory])), placeOf = ({ branchId }: CheckoutRow) => at.get(branchId)!, rest = [...knot], asides: string[] = [];
      while (rest.length) {
        const free = rest.find((it) => !rest.some((other) => other !== it && (overlap(placeOf(other), targetOf(it)!) || inOtherLetters(placeOf(other), targetOf(it)!))));
        // One whose folder isn't in its place makes room by its record alone, and goes first.
        const waiting = rest.filter((it) => placeOf(it) === it.directory), it = free ?? waiting.find((one) => !isHere(one)) ?? waiting[0]!, from = placeOf(it), to = free ? targetOf(it)! : asideOf(it);
        await plan({ ...it, directory: from }, to);
        const result = isHere(it) ? ((await exists(to)) ? "busy" : await this.options.host.moveCheckout(from, to, false, it.projectId).catch(unmovable)) : free ? await this.options.host.moveCheckout(it.directory, to, true, it.projectId).catch(unmovable) : "moved";
        if (result !== "moved") {
          if (typeof result === "object") {
            together.set(it.branchId, `its folder can be moved (${loggedReason(result.failed)})`);
            isRetried = true;
          }
          this.structureWaiting = true;
          break;
        }
        await keep([{ from, to, branchId: it.branchId, projectId: it.projectId }]);
        at.set(it.branchId, to);
        if (free) rest.splice(rest.indexOf(it), 1);
        else asides.push(to);
      }
      const arrived = knot.flatMap((it) => (rest.includes(it) ? [] : [targetOf(it)!]));
      settle(arrived);
      await spellAbove(arrived);
      for (const place of asides) await this.removeEmptiedParents(place);
    }
    // What follows goes by the Git of whoever is in a place now.
    if (isElsewhere) this.installed = await this.options.host.checkouts();
    for (const row of held) {
      if (keptNow.has(row.directory)) continue;
      // It lies where the last worker moved it, and its record can't follow yet.
      if (later.has(row.directory)) {
        this.structureWaiting = true;
        continue;
      }
      if (keptFrom.get(row.directory)?.branchId === row.branchId) {
        await remove(row.directory);
        this.dirty.clear(row.directory);
        this.departures.clear(row.directory);
        continue;
      }
      // One this worker holds of an adoption the snapshot still lists takes
      // no part (masked above); one it no longer lists there goes, whatever
      // the snapshot lists for its branch elsewhere: the directory itself.
      const adoption = isAdoptingDirectory(row.directory);
      if (adoption && S.checkouts[row.directory]?.branchId === row.branchId) continue;
      const listed = adoption ? undefined : byBranch.get(row.branchId);
      if (listed && listed.directory === row.directory) continue;
      // Somebody moves its folder away, or deletes it. Not where only Git has
      // been missing for a minute: the move sets that up again.
      if (listed && gone.paused.has(row.directory) && !this.leaving.isWhole(row.directory)) {
        this.masked.add(listed.directory);
        continue;
      }
      if (!listed && !adoption && adopting.has(row.branchId)) {
        this.masked.add(row.directory);
        continue;
      }
      // Its folder is elsewhere, and what lies there is another branch's.
      if (!listed && strangers.has(row.directory)) {
        this.masked.add(row.directory);
        waiting.push({ directory: row.directory, to: null, message: `checkout ${row.directory} is deleted on the server, and stays here: another project's folder is in its place` });
        continue;
      }
      if (!listed) {
        if (rebase && !adoption && (await exists(row.directory)) && (!rebase.root || !(await entryAt(this.objects, rebase.root, row.directory)))) {
          const installed = this.installed.find((checkout) => checkout.root === row.directory);
          const entry: RestoreKept = { directory: row.directory, branchId: row.branchId, projectId: row.projectId, since: new Date().toISOString(), ...(installed ? { workbenchId: installed.workbenchId } : {}) };
          keptNew.push(entry);
          keptEntries.push(entry);
          keptNow.set(row.directory, entry);
          this.masked.add(row.directory);
          keptChanged = true;
          continue;
        }
        const result = await this.options.host.removeCheckout(row.directory, adoption ? `the server's adoption it was made for has ended` : `the snapshot no longer lists branch ${row.branchId}`);
        if (result === "busy") {
          this.masked.add(row.directory);
          this.structureWaiting = true;
          waiting.push({ directory: row.directory, to: null });
          continue;
        }
        await remove(row.directory);
        this.dirty.clear(row.directory);
        this.departures.clear(row.directory);
        await this.removeEmptiedParents(row.directory);
        continue;
      }
      // Moved: the directory and its entries follow. A move an interruption
      // left done on disk is only recorded.
      const target = listed.directory, twins = held.filter((it) => it !== row && it.branchId === row.branchId), twin = twins.some((it) => it.directory === target);
      // A name this disk can't hold: the checkout stays as it is, out of
      // synchronization, until its project gets another one.
      if (unheldPath(this.rules, target)) {
        this.masked.add(row.directory);
        waiting.push({ directory: row.directory, to: target, unheld: true });
        delayed.set(row.directory, { to: target, said: "" });
        continue;
      }
      // An old directory that somebody only emptied is gone, too.
      const emptied = await this.leaving.isGone(row.directory);
      const [from, to] = [!emptied && !gone.arrived.has(row.directory), await exists(target)];
      // One that wasn't looked at since the start has its turn first, unless its
      // folder is only at the old place: else nobody knows yet whether it went,
      // or somebody moved it (`followLeaving`).
      if (this.notLookedAt.has(row.directory) && (twins.length ? !from && !to : !from || to)) {
        this.lookSoon.add(row.directory);
        this.masked.add(target);
        continue;
      }
      const own = this.installed.find((checkout) => checkout.root === row.directory);
      const inTheOld = from ? await this.leaving.inTheWay(row.directory) : null, inTheWay = inTheOld ?? (await this.leaving.inTheWay(target));
      // Renamed by letter case only, on a disk that ignores it: what lies at the
      // new place is this checkout, which nobody may be asked to take away.
      const itself = from && to && !inTheWay && (await this.sameFolder(row.directory, target));
      // One that can't be made yet leaves both directories out: the branch
      // goes on in the old one (`delivered`), nothing is written at the new
      // one, and nothing of it is published as deleted.
      const stay = (said: string, used = false) => {
        if (this.waitingMoves.get(row.directory)?.said !== said) this.log(said);
        delayed.set(row.directory, { to: target, said, ...(used ? { used: true as const } : {}) });
        this.masked.add(row.directory);
      };
      const wait = (until: string, caution = "", used = false) => stay(itself
        ? `checkout ${row.directory} stays where it is: its new name ${target} is the same folder, because this disk doesn't tell the two names apart; it gets the new one once nothing uses the project's branches here (otti ps list shows their commands${WINDOWS ? "; another program on this computer can use them, too" : ""}), and isn't synchronized until then`
        : `checkout ${row.directory} moves to ${target} once ${until}; it isn't synchronized until then${caution}`, used && !itself);
      // Another branch's folder never moves along for this one.
      if (from && !inTheWay && strangers.has(row.directory)) {
        wait(untilBack(row.directory));
        continue;
      }
      // Somebody moved the folder away, or one above it, and left a link there.
      // Or made one with the new name: the folder would move through it, out of
      // the workspace.
      if (inTheWay && (own || !twins.length)) {
        wait(`${inTheWay} is gone, which is a link or a file where a folder with project files belongs`, (inTheOld ? to : from) ? "" : `. Its files are then written again from the server, and nothing is deleted on the other computers`);
        continue;
      }
      // Whoever reads that may know nothing else: the folder above holds other
      // branches, and deleting them there deletes them on every computer.
      const waitForPlace = () => wait(`somebody has moved the folder ${target} out of the workspace`, `. Move that one alone, never the folder above it: the other branches in there would be deleted on every computer. What was written in ${target} may be on no other computer`);
      // An earlier release wrote the branch's files at the new place all the
      // same, and held both directories. The one without Git is a copy: left on
      // the disk, out of synchronization, until somebody takes it away. That is
      // the old one where that release began to join them and carried Git over.
      const git = twins.length > 0 && (await exists(`${target}/.git`));
      const carried = from && to && own && !own.gitDir && git;
      if (twin && (carried ? !this.copies.has(row.directory) : from !== to && (own || (to && !git)))) {
        // Somebody cleared up by hand, and the one that is left can be either:
        // its own base goes with it. So can the one with Git where both are
        // there, if somebody swapped them. The state has that base before
        // anything else happens, so an interruption changes nothing about it.
        const its = await this.baseOfTheOneLeft(baseRoot, to ? target : row.directory, row.directory, target, !to || (git && !from));
        const noted = this.state.base()!, note = (root: string) => editTree(this.objects, root, [[carried ? target : row.directory, its], [target, its]], (directory) => directory === target);
        const root = await note(noted.root);
        if (root !== noted.root) await this.commit((tx) => tx.setBase({ ...noted, root }));
        baseRoot = await note(baseRoot);
        // Where Git went with the other one, it is set up again.
        this.setUpDue = true;
        if (!from) this.clearedUp.add(row.directory);
      }
      if (twins.length && (!own || carried)) {
        if (from) {
          const said = `${row.directory} is a copy that an earlier release left; its branch goes on in ${target}. Nothing written in the copy is synchronized, so it may be on no other computer`;
          if (this.copies.get(row.directory)?.said !== said) this.log(said);
          copies.set(row.directory, { to: target, said });
          this.masked.add(row.directory);
          // Its record follows now, or once nothing uses the checkout any more.
          if (own && (await this.options.host.moveCheckout(row.directory, target, true, row.projectId)) === "busy") this.structureWaiting = true;
          else if (own) this.structureNext = true;
        } else {
          await remove(row.directory);
          await this.removeEmptiedParents(row.directory);
        }
        continue;
      }
      if (from && twin) {
        if (to) waitForPlace();
        else {
          await remove(target);
          wait("this worker has noted that the copy there is gone");
        }
        continue;
      }
      if (together.get(row.branchId) === ITS_TURN) {
        this.masked.add(row.directory);
        this.masked.add(target);
        continue;
      }
      // Another checkout that has to leave the place comes first, until the
      // state doesn't have it there any more: it would be deleted for that one.
      const other = held.find((it) => it.branchId !== row.branchId && S.checkouts[it.directory]?.branchId !== it.branchId && overlap(it.directory, target));
      if (other) {
        wait(together.get(row.branchId) || `this worker, by itself, has moved or removed the checkout at ${other.directory}`);
        continue;
      }
      // Beside one that stays where it is, the project would have two names
      // here, and that stops the worker: this one stays, too.
      const beside = from && !itself ? held.find((it) => it !== row && isBeside(it, target)) : undefined;
      if (beside) {
        wait(leavesFor(beside) ? `the checkout at ${beside.directory}, in the same folder on this disk, has moved away` : `the checkout at ${beside.directory} has its new name, which is the same folder on this disk`);
        continue;
      }
      if (itself) {
        wait("");
        continue;
      }
      // Where nothing is in both, the two join. So a move is finished that
      // somebody began by hand, such as all but the hidden files, which a Mac
      // doesn't show. Else the new one is only in the way where it has nothing
      // of the branch that the old one lacks.
      const joins = from && to, split = gone.split.has(row.directory), inBoth = joins && !split ? await this.leaving.inBoth(row.directory, target) : null;
      if (inBoth !== null) {
        const hasArrived = async () => !(await exists(`${row.directory}/.git`)) && (await this.options.host.liesAt(row.directory, target, row.projectId));
        if ((inBoth && (await this.leaving.isSpread(oursRoot, row.directory, target))) || (await hasArrived())) wait(`no name is in both folders any more (now ${JSON.stringify(inBoth || ".git")} is)`, TAKE_NEITHER);
        else waitForPlace();
        continue;
      }
      // Many can move one after the other, and terminals are hung up first:
      // somebody may have begun to delete this one since the look above, or be
      // through with it. (One in a reset has no `.git` for another reason.)
      const goes = async () => from && !split && !frozen.has(row.directory) && this.withGit().has(row.directory) && (await isFolder(row.directory)) && !(await exists(joinPath(row.directory, ".git"))) && !this.movesWithoutGit(row.directory, target);
      if (from) await plan(row, target);
      // What one of the two folders holds is no reason to stop the others, either.
      const result = (await goes()) ? "goes" : await this.options.host.moveCheckout(row.directory, target, !from && to, row.projectId).catch((error: unknown) => unmovable(error, joins));
      if (result === "goes" || (result === "busy" && ((from && (await this.leaving.isGone(row.directory))) || (await goes())))) {
        // Its turn in the first look, or it is one that is leaving.
        if (this.notLookedAt.has(row.directory)) this.lookSoon.add(row.directory);
        else {
          await this.leaving.note(row.directory, oursRoot);
          this.scheduleLook();
        }
        this.masked.add(row.directory);
        this.masked.add(target);
        continue;
      }
      if (typeof result === "object") {
        if (joins) wait(`what is in ${row.directory} can be moved there (${loggedReason(result.failed)})`, TAKE_NEITHER);
        else wait(`its folder can be moved (${loggedReason(result.failed)})`);
        this.structureWaiting = isRetried = true;
        continue;
      }
      if (result === "busy") {
        wait(`nothing uses it any more (otti ps list shows its commands${WINDOWS ? "; another program on this computer can use it, too" : ""})`, "", true);
        this.structureWaiting = true;
        continue;
      }
      if ((from || to) && this.waitingMoves.has(row.directory)) this.log(`checkout ${row.directory} moved to ${target} and is synchronized again`);
      await follow(row, target);
      await spellAbove([target]);
      if (emptied) await fs.rmdir(path.join(this.options.workspaceRoot, row.directory)).catch(() => undefined);
      await this.removeEmptiedParents(row.directory);
    }
    // A branch created again under the same name where this worker keeps the
    // checkout of the one a restore lost: the kept checkout moves
    // aside, with its files and commits, and the new branch's checkout is
    // delivered in its place below. While the move waits (a process or a Git
    // operation in it), the directory stays masked and the new checkout
    // waits too. The same branch listed again (a restore undone) is no new
    // branch: its kept checkout stays.
    let keptWaiting = false;
    for (const entry of [...keptNow.values()]) {
      const from = entry.directory, listed = S.checkouts[from];
      if (!entry.moving && (!listed || listed.branchId === entry.branchId)) continue;
      const result = await this.moveKeptAside(entry, keptEntries, listed?.projectId ?? null);
      if ("waiting" in result) {
        keptWaiting = true;
        this.structureWaiting = true;
        const target = keptEntries.find((kept) => kept.directory === from)?.moving?.directory;
        if (this.keptListedLogged.get(from) !== result.waiting) {
          this.keptListedLogged.set(from, result.waiting);
          this.log(`workspace snapshots: the server lists a checkout at ${JSON.stringify(from)} again, a branch created again under the name of the one a restore of the server's database lost, whose checkout this worker keeps there: it moves that checkout aside${target ? ` to ${JSON.stringify(target)}` : ""} and takes the new branch's checkout in its place once it can (${result.waiting})`);
        }
        continue;
      }
      keptNow.delete(from);
      this.masked.delete(from);
      this.keptListedLogged.delete(from);
      movedAside.add(from);
      // Its files left with it: the base, the disk tree, its stat rows,
      // conflicts and row drop the directory, its Git is no checkout there
      // any more, and the watcher looks at the project's directory again.
      if (!removed.includes(from)) await remove(from);
      this.dirty.clear(from);
      this.departures.clear(from);
      this.forgetProvided(from);
      this.installed = this.installed.filter((checkout) => checkout.root !== from);
      void this.watcher?.recheck(parentOf(from)).catch(() => undefined);
      keptLogs.push(keptAsideText({ worker: "this worker", directory: result.moved.directory, checkout: from, commit: result.moved.aside?.commit ?? null, otherProject: !!result.moved.aside?.otherProject }));
      keptChanged = true;
    }
    const logged = JSON.stringify(waiting);
    if (waiting.length && logged !== this.waitingLogged) this.logWaiting(waiting);
    this.waitingLogged = logged;
    this.waitingCheckouts = [
      ...waiting,
      ...[...delayed].flatMap(([directory, { to, said, used }]) => (said ? [{ directory, to, ...(used ? {} : { message: said }) }] : [])),
      ...[...copies].map(([directory, { to, said }]) => ({ directory, to, message: said })),
      ...gone.leaving.map((directory) => ({ directory, to: null, leaving: true as const })),
    ];
    // Nothing says when a program on Windows lets go of a directory, nor when
    // somebody lets a folder be moved.
    if (keptWaiting || isRetried || (this.structureWaiting && WINDOWS)) this.retryStructure();
    else this.keptRetryMs = KEPT_RETRY_MS;
    this.waitingMoves = delayed;
    this.copies = copies;
    for (const { to } of delayed.values()) {
      this.masked.add(to);
      // Another checkout left the place just now: the next cycle moves there.
      if ([...removed, ...moved.map(({ from }) => from)].some((left) => overlap(left, to) || inOtherLetters(left, to))) this.structureNext = true;
    }
    const holding = new Map(this.state.checkouts().map((row) => [row.directory, row]));
    for (const move of moved) holding.set(move.to, { directory: move.to, branchId: move.branchId, projectId: move.projectId });
    // The branches whose checkout is elsewhere here still, and where. Another
    // one left their new place just now, or they have yet to be looked at.
    const left = new Set([...removed, ...moved.map(({ from }) => from)]);
    const stays = new Map([...held.filter(({ directory }) => !left.has(directory) && !isAdoptingDirectory(directory)), ...moved.map(({ to, branchId }) => ({ branchId, directory: to }))].map(({ branchId, directory }) => [branchId, directory]));
    this.elsewhere = new Set([...stays].flatMap(([branchId, directory]) => (byBranch.has(branchId) && byBranch.get(branchId)!.directory !== directory ? [directory] : [])));
    const arriving = Object.entries(S.checkouts).filter(([directory, entry]) => {
      const row = holding.get(directory), stay = stays.get(entry.branchId);
      if (row?.branchId === entry.branchId && !removed.includes(directory) && !this.lost.get(directory)?.whole) return false;
      // A branch has one folder: a second one would keep the first from coming.
      // Nor does one come where another project's still lies by other letters.
      if ((stay !== undefined && stay !== directory) || held.some((it) => !left.has(it.directory) && isBeside(it, directory) && leavesFor(it))) this.masked.add(directory);
      return !this.isMasked(directory);
    });
    // A folder above one of them has other letters still, since other branches
    // wait in it: without the new ones this cycle couldn't write the files.
    await spellAbove(arriving.map(([directory]) => directory));
    for (const [directory, entry] of arriving) {
      if (this.misspelled.has(directory)) {
        this.masked.add(directory);
        continue;
      }
      // The base holds nothing of a checkout this worker does not hold: the
      // merge writes the snapshot's files, merging any already on disk. A file
      // that the server had there before the folder is replaced as ever.
      const before = await entryAt(this.objects, baseRoot, directory);
      if (before && isDirectoryMode(before.mode)) baseRoot = await editTree(this.objects, baseRoot, [[directory, null]]);
      scans.push(directory);
      delivered.push({ directory, branchId: entry.branchId, projectId: entry.projectId });
    }
    // A directory masked until now takes part again: the watcher watches it
    // again (also one that is gone, whose name a new branch can have), and a
    // scan takes what changed in it meanwhile.
    for (const directory of previouslyMasked) {
      if (this.isMasked(directory)) continue;
      void this.watcher?.recheck(directory).catch(() => undefined);
      if (!removed.includes(directory)) scans.push(directory);
    }
    if (keptChanged) {
      await this.commit((tx) => tx.setMeta("restoreKept", keptEntries.length ? JSON.stringify(keptEntries) : null));
      for (const entry of keptNew) if (!movedAside.has(entry.directory)) this.log(`workspace snapshots: ${keptNotice(entry.directory)}`);
      for (const directory of keptGone) this.log(`workspace snapshots: the checkout at ${JSON.stringify(directory)}, kept for a restore of the server's database, is gone from this worker's disk: it is forgotten, with its branch's commits`);
      for (const line of keptLogs) this.log(`workspace snapshots: ${line}`);
      // The directories holding the copies moved aside are watched (Linux).
      this.watchCheckouts();
      this.options.onStateChange?.();
    }
    this.updateCheckouts(S);
    return { base: baseRoot, ours: oursRoot, scans, masked: [...this.masked], delivered, removed, moved };
  }
  /** The base of a branch for the one directory that is left of the two an
   * earlier release held, or that has Git, now at `at`. In the tree `root` their
   * bases are at `older`, from before the rename, and at `newer`. They differ in
   * what others changed since, and there the content says which one a file is
   * from. One that was changed here goes with the others, and has no base where
   * they don't agree: its difference is a conflict then. It goes with the older
   * if they say nothing, or if this can only be the old directory (`old`): what
   * both sides changed is merged then, and nobody's version goes back silently. */
  private async baseOfTheOneLeft(root: string, at: string, older: string, newer: string, old: boolean): Promise<PathEntry | null> {
    const { workspaceRoot, caseInsensitive } = this.options, recent = await entryAt(this.objects, root, newer);
    const disk = new DiskEntries({ workspaceRoot, caseInsensitive, stat: (file) => this.state.stat(file) });
    const bases: Array<[string, PathEntry | null]> = [[at, recent]], changed: Array<[string, PathEntry | null, PathEntry | null]> = [];
    let ofOlder = false, ofNewer = false;
    await diffTrees(this.objects, (await entryAt(this.objects, root, older))?.id ?? null, recent?.id ?? null, async (file, before, after) => {
      const place = `${at}/${file}`;
      if (await disk.holds(place, before)) {
        bases.push([place, before]);
        ofOlder ||= !!before;
      } else if (await disk.holds(place, after)) {
        bases.push([place, after]);
        ofNewer ||= !old && !!after;
      } else changed.push([place, before, after]);
    });
    for (const [place, before, after] of changed) bases.push([place, !ofNewer ? before : ofOlder ? null : after]);
    return entryAt(this.objects, await editTree(this.objects, root, bases), at);
  }
  /** A cycle that was ended after it moved a checkout, and before it saved that,
   * leaves the folder where the host's own record has it. If its project has yet
   * another name by the next cycle, nobody would look for it there. So the state
   * follows first, and the reconciliation moves it on from that place. A worker
   * that ended even before the host recorded the move left the note of it
   * (`plannedMoves`): the record follows then, too. And where the two differ in
   * the letters' case only, on a disk that ignores it: it is the same folder, and
   * a move would pass the record by. `later`: where it can't follow yet. */
  private async followRecords(S: WorkspaceSnapshot, base: BaseRow, later: Map<string, { place: string; listed: string | null }>): Promise<BaseRow> {
    const rows = this.state.checkouts(), recorded = new Map(this.installed.filter(({ gitDir }) => gitDir).map(({ branchId, root }) => [branchId, root])), moved: CheckoutStructure["moved"] = [];
    const planned = new Map((JSON.parse(this.state.meta("plannedMoves") ?? "[]") as Array<[string, string, string]>).map(([branchId, from, to]) => [branchId, { from, to }]));
    let isFollowed = false;
    for (const row of rows) {
      const { directory: from, branchId, projectId } = row, plan = planned.get(branchId), isFree = (place: string) => S.checkouts[place]?.branchId !== branchId && !rows.some((other) => other.directory === place);
      const wait = (place: string) => later.set(from, { place, listed: Object.entries(S.checkouts).find(([, entry]) => entry.branchId === branchId)?.[0] ?? null });
      let to = recorded.get(branchId);
      if (to && to !== from && this.options.inclusion.pathKey(to) === this.options.inclusion.pathKey(from)) {
        if ((await this.options.host.moveCheckout(to, from, true, projectId)) === "moved") isFollowed = true;
        else if (S.checkouts[from]?.branchId !== branchId) wait(to);
        continue;
      }
      if (plan?.from === from && (!to || to === from) && isFree(plan.to) && (await this.leaving.isGone(from)) && (await this.hasMoved(row, plan.to, this.state.meta("oursRoot") ?? base.root, true))) {
        if ((await this.options.host.moveCheckout(from, plan.to, true, projectId)) !== "moved") {
          wait(plan.to);
          continue;
        }
        this.log(`the folder of ${from} is at ${plan.to}: the worker that moved it ended before it noted that`);
        to = plan.to;
        isFollowed = true;
      }
      if (to && to !== from && isFree(to) && !(await this.leaving.hasGit(from))) moved.push({ from, to, branchId, projectId });
    }
    if (isFollowed) this.installed = await this.options.host.checkouts();
    return moved.length ? this.saveMoved(base, moved) : base;
  }
  /** `root` with checkouts elsewhere, one after the other. `letters`: a folder that
   * holds some has other ones now, and what is in it beside them comes along. Not
   * what `theirs` has by the old ones alone: a base without it there would say
   * that others deleted it. */
  private async moveIn(root: string, moved: CheckoutStructure["moved"], letters?: { from: string; to: string }, theirs?: string): Promise<string> {
    for (const { from, to } of moved) root = await editTree(this.objects, root, [[from, null], [to, await entryAt(this.objects, root, from)]], (directory) => directory === to);
    if (!letters) return root;
    const has = async (place: string, file: string) => !!theirs && !!(await entryAt(this.objects, theirs, `${place}/${file}`)), files: Array<[string, FileEntry]> = [], checkouts = this.state.checkouts();
    for (const one of await this.filesBeside(root, letters.from)) if (!(await has(letters.from, one[0])) || (await has(letters.to, one[0]))) files.push(one);
    return files.length ? editTree(this.objects, root, files.flatMap(([file, entry]): Array<[string, PathEntry | null]> => [[`${letters.from}/${file}`, null], [`${letters.to}/${file}`, entry]]), (at) => checkouts.some(({ directory }) => directory === at)) : root;
  }
  /** What a folder holds beside the checkouts in it, by the path in it. */
  private async filesBeside(root: string, folder: string): Promise<Array<[string, FileEntry]>> {
    const inside = this.state.checkouts().filter(({ directory }) => within(directory, folder)), files: Array<[string, FileEntry]> = [];
    const entry = await entryAt(this.objects, inside.length ? await editTree(this.objects, root, inside.map(({ directory }): [string, null] => [directory, null])) : root, folder);
    if (entry && isDirectoryMode(entry.mode)) for await (const { path: file, mode, id } of listFiles(this.objects, entry.id)) files.push([file, { mode, id }]);
    return files;
  }
  /** Saves that checkouts are elsewhere now, one after the other, before anything
   * else happens to them: what the state has of them comes along. */
  private async saveMoved(base: BaseRow, moved: CheckoutStructure["moved"], letters?: { from: string; to: string }, theirs?: string): Promise<BaseRow> {
    const before = this.state.meta("oursRoot") ?? base.root, beside = letters ? await this.filesBeside(before, letters.from) : [];
    const next: BaseRow = { ...base, root: await this.moveIn(base.root, moved, letters, theirs) }, ours = await this.moveIn(before, moved, letters);
    await this.makeMovedDurable(moved);
    await this.commit((tx) => {
      tx.setBase(next);
      tx.setMeta("oursRoot", ours);
      for (const [file] of beside) tx.deleteStat(`${letters!.from}/${file}`);
      tx.setIncomplete(this.state.incomplete().map((directory) => moved.reduce((at, { from, to }) => (at === from ? to : at), directory)));
      for (const { from, to, branchId, projectId } of moved) {
        tx.renameStats(from, to);
        tx.deleteConflictsUnder(from);
        tx.deleteCheckout(from);
        tx.putCheckout({ directory: to, branchId, projectId });
      }
    });
    for (const { from, to } of moved) {
      this.activity.set(to, Math.max(this.activity.get(to) ?? 0, this.activity.get(from) ?? 0));
      for (const waiting of [this.notLookedAt, this.lookSoon]) if (waiting.delete(from)) waiting.add(to);
    }
    return next;
  }
  private readonly leaving: LeavingCheckouts;
  private leavingTimer: ReturnType<typeof setTimeout> | null = null;
  /** The checkouts to write again, `whole` or what is missing in them, their
   * folder gone from the disk; and those written again that have no Git yet,
   * with whether as a whole. */
  private readonly lost: Map<string, LostCheckout>;
  private readonly rewritten = new Map<string, boolean>();
  private lostMeta() {
    return this.lost.size ? JSON.stringify([...this.lost].map(([directory, { branchId, whole, lately }]) => ({ directory, branchId, whole, deleted: [...lately.deleted].map(([file, { mode, id }]) => [file, mode, id]), uncovered: [...lately.uncovered] }))) : null;
  }
  /** As an earlier process left them: it had forgotten them, and not written them yet. */
  private savedLost(): Map<string, LostCheckout> {
    const saved = JSON.parse(this.state.meta("lostCheckouts") ?? "[]") as Array<{ directory: string; branchId: string; whole: boolean; deleted: Array<[string, FileMode, string]>; uncovered: string[] }>;
    return new Map(saved.map(({ directory, branchId, whole, deleted, uncovered }) => [directory, { branchId, whole, lately: { deleted: new Map(deleted.map(([file, mode, id]) => [file, { mode, id }])), uncovered: new Set(uncovered) } }]));
  }
  /** Those this cycle writes: where the server still lists the branch there. */
  private lostNow(S: WorkspaceSnapshot, structure: CheckoutStructure): Array<[string, LostCheckout]> {
    return [...this.lost].filter(([directory, { branchId, whole }]) => S.checkouts[directory]?.branchId === branchId && !this.isMasked(directory) && (!whole || structure.delivered.some((entry) => entry.directory === directory)));
  }
  /** The checkouts whose folder somebody moves or deletes here (`leaving.ts`):
   * masked until that is over (`paused`: with those that may turn out to be
   * leaving). What is gone then, the whole checkout or files of it, is
   * forgotten at once, before anything is written in its place: whatever
   * interrupts that finds what this worker does not hold. Answers how a tree
   * looks without it, and which folders got other `letters`. `listedAt`: where the server has a branch now. */
  private async followLeaving(S: WorkspaceSnapshot, base: BaseRow, { looks, asked }: { looks: readonly string[]; asked: boolean }, listedAt: (branchId: string) => string | null): Promise<{ leaving: string[]; paused: ReadonlySet<string>; arrived: ReadonlySet<string>; split: ReadonlySet<string>; scans: string[]; letters: ReadonlyArray<{ from: string; to: string }>; without: (root: string) => Promise<string> }> {
    const rows = this.state.checkouts(), ours = this.state.meta("oursRoot") ?? base.root, holds = new Map(rows.filter((row) => listedAt(row.branchId) !== null && !this.isMasked(row.directory)).map((row) => [row.directory, row.branchId]));
    // The server moved it, and its folder is there already: the cycle that did
    // that failed, or was ended, before it saved it, or somebody moved it.
    // `reconcile` records it (`arrived`), and sees which of two folders of it is
    // left. Or it moves the rest there, where only a part came (`split`).
    const isThere = (directory: string) => fs.lstat(path.join(this.options.workspaceRoot, directory)).then(() => true, (error: unknown) => !vanished(error));
    const once = new Set<string>(), twice = new Set<string>(), arrived = new Set<string>(), split = new Set<string>();
    for (const { branchId } of rows) (once.has(branchId) ? twice : once).add(branchId);
    const rowAt = new Map(rows.map((row) => [row.directory, row]));
    for (const row of rows) {
      const { directory, branchId } = row;
      if (!holds.has(directory)) continue;
      const target = listedAt(branchId)!, there = rowAt.get(target);
      const isGone = target !== directory && !(there && there.branchId !== branchId) && (this.strangers.has(directory) || (await this.leaving.isGone(directory)));
      const moved = target === directory ? null : there ? (isGone && (await isThere(target)) ? "all" : null) : await this.hasMoved(row, target, ours, isGone);
      if (moved) {
        holds.delete(directory);
        (moved === "part" ? split : arrived).add(directory);
      } else if (twice.has(branchId) && (await this.isCopy(directory, target, rows.filter((row) => row.directory !== directory && row.branchId === branchId).map((row) => row.directory)))) holds.delete(directory);
    }
    const named = new Set(looks), looked = new Set<string>();
    this.leaving.keepOnly(holds);
    for (const [directory, entry] of [...this.lost]) {
      const target = listedAt(entry.branchId);
      if (target === directory) continue;
      this.lost.delete(directory);
      if (target) this.lost.set(target, entry);
    }
    for (const directory of this.misspelled.keys()) if (!holds.has(directory) && !this.notLookedAt.has(directory) && !S.checkouts[directory]) this.misspelled.delete(directory);
    for (const file of named) {
      const directory = this.options.inclusion.checkoutOf(file);
      if (directory && holds.has(directory)) looked.add(directory);
    }
    // Named by a folder above it, or by the workspace itself.
    for (const directory of holds.keys()) for (let at = directory; ; at = parentOf(at)) {
      if (named.has(at)) looked.add(directory);
      if (!at) break;
    }
    // Nobody watches one that waits to move: it is looked at in every cycle, and
    // once more when its project has the old name again. The folder can have
    // other letters by then, for a branch that came meanwhile.
    for (const [directory, branchId] of holds) if (listedAt(branchId) !== directory || this.waitingMoves.has(directory)) looked.add(directory);
    // What a project's folder holds beside its checkouts is read with the workspace's
    // own files, or by itself where something changed there. So the folder needs its
    // letters before any of its checkouts has its turn. Where this worker has none in
    // it, since they wait elsewhere, the server's say them.
    const listed = Object.keys(S.checkouts), unseen: string[] = [], projectOf = (directory: string) => directory.split("/").slice(0, 2).join("/");
    if (this.options.caseInsensitive) {
      const live = rows.filter(({ branchId }) => listedAt(branchId) !== null).map(({ directory }) => directory), called = new Set([...live, ...listed].map(projectOf));
      const lived = new Set(live.map((directory) => foldName(projectOf(directory)))), changed = new Set([...named].map(projectOf).filter((project) => project.includes("/") && !called.has(project)).map(foldName));
      const isDue = (directory: string, isFirst: boolean) => (named.has("") && isFirst) || changed.has(foldName(projectOf(directory)));
      unseen.push(...live.filter((directory) => isDue(directory, this.notLookedAt.has(directory))), ...listed.filter((directory) => isDue(directory, !lived.has(foldName(projectOf(directory))))));
    }
    const isIn = (directories: readonly string[], folder: string) => directories.some((directory) => within(directory, folder)), here = [...holds.keys(), ...unseen];
    // By which letters the state has what a project's folder holds beside its
    // checkouts: they can be others than those of a checkout that waits in it.
    const beside = new Set<string>();
    const projects = this.options.caseInsensitive ? await entryAt(this.objects, ours, "projects") : null;
    if (projects && isDirectoryMode(projects.mode)) {
      const spellings = new Map<string, Set<string>>(), spelled = (project: string) => spellings.get(foldName(project)) ?? (spellings.set(foldName(project), new Set()), spellings.get(foldName(project))!);
      for (const { name } of await this.objects.tree(projects.id)) spelled(`projects/${name}`).add(`projects/${name}`);
      for (const project of new Set([...looked, ...unseen].map(projectOf)))
        for (const other of spelled(project)) if (other !== project && (await this.filesBeside(ours, other)).length) beside.add(other);
    }
    const letters: Array<{ from: string; to: string }> = [];
    const respelled = (this.options.caseInsensitive ? await this.respell([...looked, ...unseen, ...this.misspelled.keys()], (now, name) => isIn(listed, now) || (!isIn(listed, name) && (isIn(here, now) || beside.has(now))), letters) : []).filter((directory) => holds.has(directory));
    for (const [directory, now] of this.misspelled) {
      looked.delete(directory);
      this.masked.add(directory);
      // The folder that has other letters, too: what it holds beside its checkouts
      // would go out by them.
      const [names, others] = [directory.split("/"), now.split("/")], depth = names.findIndex((name, index) => name !== others[index]) + 1;
      for (const parts of [names, others]) this.masked.add(parts.slice(0, depth).join("/"));
    }
    const { leaving, fresh, waiting, lost: over, back, renewed, whole: onlyGit } = await this.leaving.look(looked, ours, this.withGit(), asked), lost: typeof over = [];
    // Its `.git` is at its new place, and only a rest of it at the old one: what
    // isn't here was moved, however long somebody leaves it like that.
    for (const entry of over) {
      const row = rowAt.get(entry.directory)!, target = listedAt(row.branchId)!;
      if (entry.missing && target !== entry.directory && (await this.options.host.liesAt(entry.directory, target, row.projectId))) {
        await this.leaving.note(entry.directory, ours);
        leaving.push(entry.directory);
      } else lost.push(entry);
    }
    const names = (directories: readonly string[]) => `${directories.slice(0, 5).map((directory) => JSON.stringify(directory)).join(", ")}${directories.length > 5 ? `, … (${directories.length} checkouts)` : ""}`;
    if (fresh.length) this.log(`workspace snapshots: somebody moves or deletes ${names(fresh)} on this computer. The other workers keep the files, and nothing there is synchronized until the folder is gone or all of it is back`);
    if (back.length) this.log(`workspace snapshots: all files of ${names(back)} are back, and synchronize again`);
    if (renewed.length) this.log(`workspace snapshots: somebody made a repository of its own in ${names(renewed)}: what is missing there counts as deleted, and it synchronizes again`);
    if (onlyGit.length) this.setUpDue = true;
    const paused = new Set([...leaving, ...waiting]);
    for (const directory of paused) this.masked.add(directory);
    this.scheduleLook();
    if (!lost.length) return { leaving, paused, arrived, split, scans: respelled, letters, without: async (root) => root };
    for (const entry of lost) {
      const target = listedAt(holds.get(entry.directory)!)!;
      if (!entry.missing && target !== entry.directory) entry.missing = await this.goneBut(entry.directory, target, ours);
    }
    const parts = lost.filter(({ missing }) => missing).map(({ directory }) => directory), whole = lost.filter(({ missing }) => !missing).map(({ directory }) => directory);
    const gone = lost.flatMap(({ directory, missing }) => missing ?? [directory]), without = (root: string) => editTree(this.objects, root, gone.map((file) => [file, null] as [string, null]), (directory) => holds.has(directory));
    const [baseRoot, oursRoot] = [await without(base.root), await without(ours)];
    for (const { directory, missing, lately } of lost) {
      const branchId = holds.get(directory)!;
      this.lost.set(listedAt(branchId)!, { branchId, whole: !missing, lately });
    }
    await this.commit((tx) => {
      tx.setBase({ ...base, root: baseRoot });
      tx.setMeta("oursRoot", oursRoot);
      tx.setMeta("lostCheckouts", this.lostMeta());
      for (const file of gone) {
        tx.deleteStatsUnder(file);
        tx.deleteConflictsUnder(file);
      }
      // One that the server moved keeps its row until its Git moved along.
      for (const directory of whole) if (listedAt(holds.get(directory)!) === directory) tx.deleteCheckout(directory);
    });
    for (const directory of whole) {
      this.dirty.clear(directory);
      this.departures.clear(directory);
      this.forgetProvided(directory);
    }
    if (whole.length) this.log(`workspace snapshots: ${names(whole)} ${whole.length === 1 ? "is" : "are"} gone from this computer and written again from the server. Whoever moved the folder copies from there what is only in it, and doesn't move it back over this one. To delete a branch, delete it in the app`);
    if (parts.length) this.log(`workspace snapshots: nobody moves ${names(parts.map((directory) => listedAt(holds.get(directory)!)!))} any more: the files that are missing there are written again from the server`);
    return { leaving, paused, arrived, split, scans: [...respelled, ...parts], letters, without };
  }
  /** Whether an earlier release left `directory` beside the branch's checkout
   * (`copies`), which is one of its `twins`: nobody moves it away, though it has
   * no Git, or its Git is at the branch's new place (`target`) already. Or it is
   * the same folder by another name. */
  private async isCopy(directory: string, target: string, twins: readonly string[]): Promise<boolean> {
    const hasGit = (at: string) => fs.lstat(path.join(this.options.workspaceRoot, at, ".git")).then(() => true, (error: unknown) => !vanished(error));
    const own = this.installed.find((checkout) => checkout.root === directory);
    if (own) return target !== directory && !own.gitDir && (await hasGit(target));
    if (target !== directory || !(await hasGit(directory))) return true;
    for (const twin of twins) if (await this.sameFolder(directory, twin)) return true;
    return false;
  }
  /** Whether the folder of the checkout at `directory` lies at `target`: its
   * `.git` is there and something of its files, or where Git isn't set up in it,
   * all of them. What isn't there counts as deleted then. Not while something is
   * left at the old place: its ignore rules went with the folder, so all that
   * they had kept out would go to everyone. `part`: that can move along, since no
   * name is at both. Without that the checkout is gone (`isGone`), or a move is
   * under way. Whatever the host recorded there it has moved itself
   * (`followRecords`). */
  private async hasMoved({ directory, branchId, projectId }: CheckoutRow, target: string, ours: string, isGone: boolean): Promise<"all" | "part" | null> {
    const recorded = this.installed.some((checkout) => checkout.root === target && checkout.branchId === branchId && checkout.gitDir) && !(await this.leaving.hasGit(directory));
    if (!recorded) {
      const missing = await this.leaving.missingAt(ours, directory, target), withGit = this.withGit().has(directory) || this.withGit().has(target);
      if (!missing || !(withGit ? await this.options.host.liesAt(directory, target, projectId) : !missing.length)) return null;
    }
    return isGone ? "all" : (await this.leaving.isBetween(recorded ? null : ours, directory, target)) ? "part" : null;
  }
  /** What is gone of the checkout at `directory`, whose folder is, though some
   * of it may lie at its new place (`mv old/* new/` leaves the hidden files):
   * all but the files that were moved there, or are there as they were. Another
   * one of such a name was edited if most of what is there is the checkout's.
   * Else it is somebody's own, such as the `package-lock.json` that a tool makes
   * in an empty folder. Null: all of it. */
  private async goneBut(directory: string, target: string, ours: string): Promise<string[] | null> {
    const missing = await this.leaving.missingAt(ours, directory, target), tree = missing && (await entryAt(this.objects, ours, directory));
    if (!tree) return null;
    const { workspaceRoot, caseInsensitive } = this.options, disk = new DiskEntries({ workspaceRoot, caseInsensitive, stat: () => null }), gone = new Set(missing);
    const others: string[] = [];
    let kept = 0;
    for await (const file of listFiles(this.objects, tree.id)) {
      const before = joinPath(directory, file.path), now = joinPath(target, file.path);
      let at = before;
      while (at !== directory && !gone.has(at)) at = parentOf(at);
      if (at !== directory) continue;
      const row = this.state.stat(before), stat = await fs.lstat(path.join(workspaceRoot, now), { bigint: true }).catch((error: unknown) => {
        if (vanished(error)) return null;
        throw error;
      });
      if (!stat) continue;
      // Some disks give a new file the number of a deleted one.
      const isMoved = !!row && String(stat.ino) === row.ino && stat.birthtimeNs <= BigInt(row.ctime);
      if (isMoved || (await disk.holds(now, file))) kept++;
      else others.push(before);
    }
    return kept ? [...missing, ...(others.length < kept ? [] : others)] : null;
  }
  /** Whether both names are one folder, as on a disk that ignores letter case. */
  private async sameFolder(left: string, right: string): Promise<boolean> {
    const [one, other] = await Promise.all([left, right].map((directory) => fs.lstat(path.join(this.options.workspaceRoot, directory), { bigint: true }).catch(() => null)));
    return !!one && !!other && one.dev === other.dev && one.ino === other.ino;
  }
  /** Gives the folder of a checkout, or one above it, its name back where
   * somebody changed only the case of a letter: the server says what it is
   * called. Not where it `keeps` the name it has: another one of the server's has
   * that one (`Feature/y` beside `feature/x`, which share a folder here), or the
   * server has neither, and both are those of checkouts that wait to move. One
   * where that fails takes no part meanwhile (`misspelled`). Answers the others, and
   * notes in `letters` which folders got other ones. */
  private async respell(directories: readonly string[], keeps: (now: string, name: string) => boolean, letters?: Array<{ from: string; to: string }>): Promise<string[]> {
    const listings = new Map<string, Promise<string[]>>(), respelled: string[] = [];
    const root = this.options.workspaceRoot, list = (at: string) => listings.get(at) ?? (listings.set(at, fs.readdir(path.join(root, at)).catch(() => [])), listings.get(at)!);
    for (const directory of new Set(directories)) {
      this.misspelled.delete(directory);
      let at = "";
      for (const name of directory.split("/")) {
        const names = await list(at), now = names.map(asSnapshot).includes(name) ? undefined : names.find((other) => foldName(other) === foldName(name) && !keeps(joinPath(at, asSnapshot(other)), joinPath(at, name)));
        if (now !== undefined) {
          const from = joinPath(at, now), to = joinPath(at, name);
          if (!(await renameDirectory(path.join(root, from), path.join(root, to), 500).then(() => true, () => false))) {
            this.misspelled.set(directory, `${from}${directory.slice(to.length)}`);
            break;
          }
          this.log(`workspace snapshots: ${JSON.stringify(from)} is called ${JSON.stringify(to)} again, as on the server`);
          listings.delete(at);
          this.diskListings.clear();
          letters?.push({ from: joinPath(at, asSnapshot(now)), to });
          respelled.push(directory);
        }
        at = joinPath(at, name);
      }
    }
    return respelled;
  }
  /** Gives the folders of `directory` on the disk the letters that they have in
   * it. Answers whether they have them. */
  private async respellTo(directory: string): Promise<boolean> {
    let at = "";
    for (const name of directory.split("/")) {
      const names = await fs.readdir(path.join(this.options.workspaceRoot, at)), place = joinPath(at, name);
      if (!names.map(asSnapshot).includes(name)) {
        const now = names.find((other) => foldName(other) === foldName(name));
        if (now === undefined || !(await renameDirectory(path.join(this.options.workspaceRoot, at, now), path.join(this.options.workspaceRoot, place), 500).then(() => true, () => false))) return false;
        this.diskListings.clear();
      }
      at = place;
    }
    return true;
  }
  /** Those that `respell` could not rename, and what they are called now. */
  private readonly misspelled = new Map<string, string>();
  /** Starts a cycle when the next look at one of them is due. */
  private scheduleLook() {
    if (this.leavingTimer) clearTimeout(this.leavingTimer);
    const waits = [this.misspelled.size ? HELD_RETRY_MS : this.leaving.wait(), this.missing.wait()].filter((ms) => ms !== null), wait = waits.length ? Math.min(...waits) : null;
    this.leavingTimer = wait === null || this.closed ? null : setTimeout(() => {
      this.leavingTimer = null;
      if (!this.closed && !this.isStopped()) this.trigger();
    }, wait + 50);
    this.leavingTimer?.unref?.();
  }
  /** The checkouts that have to have a `.git`: Git is set up in them, and not
   * only about to be, in a folder this worker wrote again. */
  private withGit(): ReadonlySet<string> {
    return new Set(this.installed.map(({ root }) => root).filter((root) => !this.rewritten.has(root)));
  }
  /** The merge's result with what was deleted in a checkout right before its
   * folder went (`noteChanges`): that went first, and is no deletion either.
   * With a `.gitignore` among them, what only its absence brought into the
   * snapshot goes again. */
  private async withLostFiles(S: WorkspaceSnapshot, structure: CheckoutStructure, keepEmpty: (directory: string) => boolean, merged: MergeResult): Promise<MergeResult> {
    const back: Array<[string, FileEntry]> = [], uncovered = new Set<string>();
    for (const [directory, { lately }] of this.lostNow(S, structure)) {
      // Not where another worker made something since.
      for (const [name, entry] of lately.deleted) if ((await isVacant(this.objects, merged.root, joinPath(directory, name))) && (await this.objects.has(entry.id))) back.push([joinPath(directory, name), entry]);
      for (const name of lately.uncovered) uncovered.add(joinPath(directory, name));
    }
    if (!back.length) return merged;
    let root = await editTree(this.objects, merged.root, back, keepEmpty);
    const ignored = uncovered.size ? (await newlyIgnored({ store: this.objects, before: merged.root, after: root, isHolder: this.holderTest(S) })).paths.filter((file) => uncovered.has(file)) : [];
    if (ignored.length) root = await editTree(this.objects, root, ignored.map((file) => [file, null] as [string, null]), keepEmpty);
    return { ...merged, root };
  }
  /** Files that are gone from this computer: whether somebody deleted them, or they
   * went with a folder above them. */
  private readonly missing: MissingFiles;
  /** Those that went with a folder leave the base and the disk tree once that is
   * over, so that the snapshot's version arrives like a new file. Answers what
   * comes back though the snapshot doesn't have it: what somebody wrote here that
   * wasn't published yet. What was published as deleted before the folder went is
   * published again at once, where nothing else took its place since: this worker's
   * own state may go next. Here it is missing with the rest. */
  private async takeMissingBack(structure: CheckoutStructure, ours: OursResult, theirs: string, keepEmpty: (directory: string) => boolean): Promise<ComesBack[]> {
    const comesBack: ComesBack[] = [], again: Array<[string, FileEntry]> = [], { back } = ours;
    for (const [file, entry] of this.missing.returning()) if ((await isVacant(this.objects, theirs, file)) && (await isVacant(this.objects, ours.root, file)) && (await this.objects.has(entry.id))) again.push([file, entry]);
    if (again.length) {
      ours.root = await editTree(this.objects, ours.root, again, keepEmpty);
      this.missing.returned(again.map(([file]) => file));
    }
    if (!back.size) return comesBack;
    for (const file of back) {
      const entry = await entryAt(this.objects, ours.root, file), instead = await entryAt(this.objects, structure.base, file);
      if (entry && !isDirectoryMode(entry.mode) && !sameEntry(entry, instead)) comesBack.push({ path: file, entry: entry as FileEntry, instead });
      ours.stats.set(file, null);
    }
    structure.base = await this.withoutMissing(structure.base, back, keepEmpty);
    ours.root = await this.withoutMissing(ours.root, back, keepEmpty);
    return comesBack;
  }
  private async withoutMissing(root: string, back: ReadonlySet<string>, keepEmpty: (directory: string) => boolean): Promise<string> {
    return back.size ? editTree(this.objects, root, [...back].map((file) => [file, null] as [string, null]), keepEmpty) : root;
  }
  private logMissingBack(folders: readonly string[], files: number) {
    if (!files) return;
    const written = `${files.toLocaleString("en-US")} file${files === 1 ? " is" : "s are"} written again here`;
    this.log(`workspace snapshots: ${folders.includes("") ? `${written}, beside the projects`
      : `somebody deleted or moved ${folders.slice(0, 5).map((folder) => JSON.stringify(folder)).join(", ")} on this computer. The other workers keep the files, and ${written}. To delete a file on every worker, delete just that file`}`);
  }
  private async withMissingFiles(merged: MergeResult, comesBack: readonly ComesBack[], keepEmpty: (directory: string) => boolean): Promise<MergeResult> {
    const back: Array<[string, FileEntry]> = [];
    for (const { path: file, entry, instead } of comesBack) if ((instead ? sameEntry(await entryAt(this.objects, merged.root, file), instead) : await isVacant(this.objects, merged.root, file)) && (await this.objects.has(entry.id))) back.push([file, entry]);
    return back.length ? { ...merged, root: await editTree(this.objects, merged.root, back, keepEmpty) } : merged;
  }
  /** What a save records of the missing files: `changes` are this cycle's, `disk` is the
   * disk tree that it wrote. */
  private async savedMissing(changes: OursResult["changes"], disk: string | null): Promise<Record<string, string>> {
    const saved = await this.missing.saved(changes, disk);
    return saved === null ? {} : { [MISSING]: saved };
  }
  /** Whether Git may be set up again in a checkout without its `.git`, which is
   * gone for `ms`: this worker wrote the folder again, or nothing else there
   * went for a minute. Whoever moves a folder away takes `.git` among the first.
   * Not before it was looked at since the start: with a `.git`, what went before
   * would count as deleted. Nor where the server no longer has it: the next cycle
   * moves it, or records that its folder is at the new place already. In one that
   * waits for that, only where a look found nothing else missing: nobody watches
   * it. */
  isWhole(directory: string, ms: number): boolean {
    if (this.lost.has(directory) || this.notLookedAt.has(directory)) return false;
    if (!this.current?.checkouts[directory] && !this.restoreKept().some((entry) => entry.directory === directory)) return this.waitingMoves.has(directory) && (this.leaving.isWhole(directory) || this.rewritten.has(directory));
    return this.leaving.has(directory) ? this.leaving.isWhole(directory) : this.rewritten.has(directory) || ms >= WITHOUT_GIT_MS;
  }
  /** Whether Git may be set up again in a checkout that has no `.git` any more
   * and moves to `to`: nothing else has been missing there for a minute, or this
   * worker wrote its folder again, or what is gone is written again at its new
   * place, or goes by the folder there (`clearedUp`). With a `.git`, all that is
   * missing counts as deleted. */
  movesWithoutGit(directory: string, to: string): boolean {
    return this.leaving.isWhole(directory) || this.rewritten.has(directory) || this.lost.has(to) || this.clearedUp.has(directory);
  }
  /** The checkouts whose folder is gone and whose base this cycle has noted for
   * the one that is left of two (`baseOfTheOneLeft`). */
  private readonly clearedUp = new Set<string>();
  /** Whether this worker wrote all of a checkout's folder again, and Git isn't
   * set up in it yet: another copy of it may be somewhere. */
  isWrittenAgain(directory: string): boolean {
    return this.rewritten.get(directory) === true;
  }
  /** The checkouts whose folder somebody began to move or delete here and seems
   * to have left like that, and since when they take no part. */
  stillLeaving(): Array<{ directory: string; since: string }> {
    return this.leaving.still(LEFT_LIKE_THAT_MS);
  }
  isLeaving(directory: string): boolean {
    return this.leaving.has(directory);
  }
  /** Moves the kept checkout `entry` aside: its branch was created
   * again under the same name, by the project `projectId` (the one the
   * snapshot lists there now). Where it goes is recorded first (`moving`,
   * saved with `entries`, the kept checkouts, which take each new entry in
   * the old one's place), so a move an interruption left part done is
   * finished there, never started again elsewhere. Answers the entry it
   * became, or what it waits for (it stays where it is meanwhile). Never
   * fails the cycle: a failure waits and is tried again. */
  private async moveKeptAside(entry: RestoreKept, entries: RestoreKept[], projectId: string | null): Promise<{ moved: RestoreKept } | { waiting: string }> {
    let current = entry;
    const replace = async (next: RestoreKept) => {
      const index = entries.indexOf(current);
      if (index >= 0) entries[index] = next;
      else entries.push(next);
      current = next;
      await this.commit((tx) => tx.setMeta("restoreKept", JSON.stringify(entries)));
    };
    try {
      if (!current.moving) await replace({ ...current, moving: await this.options.host.keptAside(current.directory) });
      const { moving, ...kept } = current;
      const workbenchId = kept.workbenchId ?? moving!.workbenchId;
      const result = await this.options.host.keepAside({ from: kept.directory, to: moving!.directory, ref: moving!.ref, ...(workbenchId ? { workbenchId } : {}) });
      if (result.outcome === "busy") return { waiting: result.reason };
      if (result.outcome === "gone") {
        // Deleted meanwhile: the next cycle forgets it.
        this.trigger();
        return { waiting: "its directory is gone, and is looked at again" };
      }
      const repositoryId = result.repositoryId ?? moving!.repositoryId;
      const next: RestoreKept = {
        ...kept, ...(workbenchId ? { workbenchId } : {}), directory: moving!.directory,
        aside: { from: kept.directory, ref: result.commit ? moving!.ref : null, commit: result.commit, repositoryId, worktree: result.worktree, ...(repositoryId && projectId && projectId !== repositoryId ? { otherProject: true as const } : {}), at: new Date().toISOString() },
      };
      await replace(next);
      return { moved: next };
    } catch (error) {
      return { waiting: `it failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  /** Forgets a moved-aside copy of a kept checkout that is gone from disk:
   * the ref that kept its commits and its worktree registration go
   * (`host.forgetKept`). False when that failed: logged once, and tried
   * again at the next cycle. */
  private async forgetKeptCopy(input: { directory: string; ref: string | null; repositoryId: string | null; worktree: string | null }): Promise<boolean> {
    try {
      await this.options.host.forgetKept(input);
      this.keptListedLogged.delete(input.directory);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.keptListedLogged.get(input.directory) !== message) {
        this.keptListedLogged.set(input.directory, message);
        this.log(`workspace snapshots: the copy at ${JSON.stringify(input.directory)} of a checkout kept for a restore of the server's database is gone, but its commits${input.ref ? ` (${input.ref})` : ""} are not dropped yet: ${message}`);
      }
      return false;
    }
  }
  private logWaiting(all: readonly WaitingCheckout[]) {
    const waiting = all.filter(({ message }) => !message);
    for (const { message } of all) if (message) this.log(message);
    const names = (entries: readonly WaitingCheckout[]) =>
      `${entries.slice(0, 5).map((entry) => `${JSON.stringify(entry.directory)} ${entry.to === null ? "is deleted" : `moves to ${JSON.stringify(entry.to)}`}`).join(", ")}${entries.length > 5 ? ", …" : ""}`;
    const used = waiting.filter((entry) => !entry.unheld), unheld = waiting.filter((entry) => entry.unheld), many = used.length > 1;
    if (used.length) this.log(`${many ? `${used.length} checkouts` : "a checkout"} can't move or go yet, since a command${WINDOWS ? " or another program on this computer" : ""} uses ${many ? "them" : "it"}; not synchronized until then: ${names(used)}`);
    if (unheld.length) this.log(`Windows can't hold the new name of ${unheld.length > 1 ? `${unheld.length} checkouts, which stay as they are and are` : "a checkout, which stays as it is and is"} not synchronized: ${names(unheld)}`);
  }
  /** A kept checkout's move aside waits, or on Windows any checkout's move or
   * removal: a cycle tries it again after KEPT_RETRY_MS, doubling while it
   * keeps waiting (an event or a run's end starts one sooner). */
  private retryStructure() {
    if (this.keptRetryTimer || this.closed) return;
    const delay = this.keptRetryMs;
    // On Windows an attempt costs little, and people close their editors.
    this.keptRetryMs = Math.min(this.keptRetryMs * 2, WINDOWS ? HELD_RETRY_MAX_MS : KEPT_RETRY_MAX_MS);
    this.keptRetryTimer = setTimeout(() => {
      this.keptRetryTimer = null;
      this.trigger();
    }, delay);
    this.keptRetryTimer.unref?.();
  }
  /** Tells the scope, the dirty paths and the watcher which checkouts there
   * are, when that changed: tracked paths, scopes and what is watched follow.
   * A checkout installed meanwhile (its Git directory known now) is scanned:
   * what its index tracks is synchronized from now on. Its history step runs
   * too: no event told of a commit made before its Git directory was watched,
   * such as one that the first command on a new branch makes. */
  private updateCheckouts(S: WorkspaceSnapshot | null) {
    const info = this.checkoutInfo(S);
    const key = JSON.stringify(info);
    if (key === this.checkoutKey) return;
    const before = new Set(this.options.inclusion.checkoutRoots());
    const previous = new Map(this.checkoutSpecs.map((checkout) => [checkout.root, checkout]));
    this.checkoutKey = key;
    this.checkoutSpecs = info;
    this.options.inclusion.setCheckouts(info);
    this.dirty.rescope();
    const after = new Set(info.map((checkout) => checkout.root));
    for (const root of new Set([...before, ...after])) if (before.has(root) !== after.has(root)) void this.watcher?.recheck(root).catch(() => undefined);
    // A checkout gone (removed, or removed while this worker did not run):
    // what it had from its own Git is forgotten.
    for (const root of new Set([...before, ...(S ? Object.keys(this.allProvided()) : [])])) if (!after.has(root)) this.forgetProvided(root);
    let installed = false;
    for (const checkout of info) {
      const known = previous.get(checkout.root);
      if (checkout.gitDir && known?.gitDir !== checkout.gitDir && this.history !== "all") this.history.add(checkout.root);
      if (!known || !checkout.gitDir || known.gitDir === checkout.gitDir) continue;
      this.dirty.markScan(checkout.root, performance.now());
      void this.watcher?.recheck(checkout.root).catch(() => undefined);
      // Its gitfiles are looked at again, its own Git directories known now,
      // and the files it has from its own Git are brought in line with its
      // index: a fresh installation (or a reset's) has written none of them.
      this.gitfileSweeps.add(checkout.root);
      if (!this.cameAlong.delete(checkout.root)) this.saveProvidedRecords(checkout.root, null);
      this.lfsAttributes.delete(checkout.root);
      this.deliveryLfs.delete(checkout.root);
      this.requestOversized([checkout.root]);
      this.rewritten.delete(checkout.root);
      installed = true;
    }
    this.watchCheckouts();
    if (installed) this.trigger();
  }
  /** The checkouts as `updateCheckouts` last told the scope. */
  private checkoutSpecs: Array<{ root: string; gitDir?: string; commonDir?: string }> = [];
  /** After a checkout's removal or move: the parent directories it left
   * empty go too, up to the workspace's `projects/` (kept). A deleted
   * project leaves no `projects/<slug>/`, a deleted `feature/x` no
   * `projects/<slug>/feature/`. A directory holding anything stays
   * (`rmdir`), and so does everything outside `projects/`. */
  private async removeEmptiedParents(directory: string) {
    for (let parent = parentOf(directory); parent.startsWith("projects/"); parent = parentOf(parent)) {
      try {
        await fs.rmdir(path.join(this.options.workspaceRoot, parent));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
    }
  }
  /** Checkouts installed since: their gitfiles are swept at the next cycle. */
  private readonly gitfileSweeps = new Set<string>();
  /** The first cycle records the installed checkouts the snapshot does not
   * list at their directory, as this worker's: their branch moved (the
   * snapshot lists it at another directory: the reconciliation moves them)
   * or was deleted (the inventory lists no branch for them: it removes them).
   * A checkout the snapshot lists there is delivered like any other, its
   * files merged with what the disk holds (a first copy). An installed
   * checkout whose branch is not known yet (the inventory not read), or is
   * live but in the snapshot nowhere yet (the server is still writing the
   * checkouts of an account whose branches existed before its first
   * snapshot), or only beside its directory (an adoption's checkout, which
   * the server is still writing), is not recorded: it takes no part, and
   * the seeding is tried again, so a checkout renamed meanwhile is moved,
   * and one of a live branch is never removed. An installed checkout beside
   * a directory the server adopts (`isAdoptingDirectory`, from an earlier
   * release) is recorded once the snapshot lists its branch at a directory
   * of its own, so it goes then (it is never delivered). Returns those
   * directories. */
  private async seedCheckouts(S: WorkspaceSnapshot): Promise<string[]> {
    if (this.state.meta("checkoutsSeeded")) return [];
    const rows: Array<{ directory: string; branchId: string; projectId: string }> = [];
    const unknown: string[] = [];
    const listedBranches = new Set(Object.entries(S.checkouts).filter(([directory]) => !isAdoptingDirectory(directory)).map(([, entry]) => entry.branchId));
    for (const checkout of this.installed) {
      if (S.checkouts[checkout.root] && !isAdoptingDirectory(checkout.root)) continue;
      if (checkout.branchId === undefined || (checkout.branchId !== null && !listedBranches.has(checkout.branchId))) unknown.push(checkout.root);
      else rows.push({ directory: checkout.root, branchId: checkout.branchId ?? `deleted:${checkout.workbenchId}`, projectId: "" });
    }
    this.state.transaction((tx) => {
      for (const row of rows) tx.putCheckout(row);
      if (!unknown.length) tx.setMeta("checkoutsSeeded", "true");
    });
    if (unknown.length) {
      const key = unknown.join("\0");
      if (key !== this.seedWaiting) this.log(`workspace snapshots: ${unknown.length} installed checkout${unknown.length === 1 ? "" : "s"} (${unknown.slice(0, 3).map((directory) => JSON.stringify(directory)).join(", ")}) wait for the checkout inventory to name their branch, or for the snapshot to list it, before they synchronize`);
      this.seedWaiting = key;
    } else this.seedWaiting = null;
    return unknown;
  }
  private seedTimer: ReturnType<typeof setTimeout> | null = null;
  /** The checkouts the seeding last waited for, to log a change once. */
  private seedWaiting: string | null = null;
  /** A cycle soon, to record the checkouts whose branch was not known: 10 s,
   * doubling to 10 minutes while it keeps waiting (an inventory that omits
   * branches may never name them; a changed inventory revision tries at once). */
  private retrySeeding() {
    if (this.seedTimer || this.closed) return;
    const delay = this.seedRetryMs;
    this.seedRetryMs = Math.min(this.seedRetryMs * 2, SEED_RETRY_MAX_MS);
    this.seedTimer = setTimeout(() => {
      this.seedTimer = null;
      this.trigger();
    }, delay);
    this.seedTimer.unref?.();
  }
  /** The checkouts the scope knows: every checkout root of the
   * snapshot, with the Git directories of those installed here. */
  private checkoutInfo(S: WorkspaceSnapshot | null) {
    const installed = new Map(this.installed.map((checkout) => [checkout.root, checkout]));
    const roots = new Set([...Object.keys(S?.checkouts ?? {}), ...this.state.checkouts().map((row) => row.directory)]);
    return [...roots].sort().map((root) => {
      const checkout = installed.get(root);
      return { root, ...(checkout?.gitDir ? { gitDir: checkout.gitDir } : {}), ...(checkout?.commonDir ? { commonDir: checkout.commonDir } : {}) };
    });
  }
  /** `root` without the masked directories. */
  private async maskTree(root: string, masked: readonly string[]) {
    return masked.length ? editTree(this.objects, root, masked.map((directory) => [directory, null] as [string, null])) : root;
  }
  /** `target` with each masked directory as `source` holds it. */
  private async keepMasked(target: string, source: string, masked: readonly string[]) {
    if (!masked.length) return target;
    const changes: Array<[string, PathEntry | null]> = [];
    for (const directory of masked) changes.push([directory, await entryAt(this.objects, source, directory)]);
    return editTree(this.objects, target, changes, (directory) => masked.includes(directory) || !!this.current?.checkouts[directory]);
  }
  /** `target` with each of `paths` set to what `source` holds there. */
  private async overridden(target: string, source: string, paths: readonly string[]) {
    if (!paths.length) return target;
    const changes: Array<[string, PathEntry | null]> = [];
    for (const file of paths) changes.push([file, await entryAt(this.objects, source, file)]);
    return editTree(this.objects, target, changes);
  }

  // ---- The large-content rule ------------------------------------------------

  /** Unexplained content the result would publish: files new to the base
   * that no checkout tracks, which the result holds as ours does and the
   * snapshot does not hold yet, and whose content did not move there from
   * another path (`moves.ts`). `allowed` content (what a remediation
   * confirmed) is left out. `log`: a cycle's measure says when moved
   * content would have put a scope over the limit. */
  private async measure(baseRoot: string, ours: OursResult, result: string, theirs: string, allowed: ((file: string) => boolean) | null, log = false) {
    // Tracked files count for nothing, but take part in pairing moves.
    const arrivals: Array<UnexplainedFile & { id: string; ino?: string; tracked: boolean }> = [];
    const departures: Departure[] = [];
    await diffTrees(this.objects, baseRoot, ours.root, async (file, before, after) => {
      // A file of the base leaving its path, where the result publishes
      // that: its content may arrive at another path (a move).
      if (before && after?.id !== before.id && (await entryAt(this.objects, result, file))?.id !== before.id) departures.push(this.departureOf(file, before.id));
      if (before || !after || allowed?.(file)) return;
      const published = await entryAt(this.objects, result, file);
      if (!published || published.id !== after.id) return;
      // What the snapshot carries already is nothing new.
      const current = await entryAt(this.objects, theirs, file);
      if (current && current.id === after.id) return;
      const tracked = await this.options.inclusion.isTracked(file);
      const size = tracked ? 0 : (ours.files.get(file)?.size ?? ours.stats.get(file)?.size ?? this.state.stat(file)?.size ?? (await this.objects.size(after.id)));
      arrivals.push({ path: file, bytes: size, scope: this.scopeOf(file), id: after.id, ino: ours.stats.get(file)?.ino ?? this.state.stat(file)?.ino, tracked });
    });
    const moved = await this.movedHere(arrivals, departures, baseRoot, ours.root);
    const counted = arrivals.filter((file) => !file.tracked);
    if (log) this.logMoved("workspace synchronization", counted, moved);
    return this.judgeContent(counted.filter((file) => !moved.has(file.path)), baseRoot);
  }
  /** A departure of blob `id` from `file`, with the stat data the stat
   * cache recorded there with that blob (`moves.ts`). */
  private departureOf(file: string, id: string): Departure {
    const row = this.state.stat(file);
    return row?.id === id ? { path: file, id, size: row.size, ino: row.ino, mtime: row.mtime } : { path: file, id };
  }
  /** The arrivals (files new at their paths of a measure, with their blobs)
   * whose content moved there from another path (`moves.ts`): a departure
   * of their blob in the measured diff (`departures`, remembered from now
   * on), one earlier measures saw, or (for an untracked arrival) one among
   * the dirty paths still waiting. Each arrival claims its departure, in
   * `pairingOrder`. `oursRoot`: the disk tree the measure built. */
  private async movedHere(arrivals: ReadonlyArray<{ path: string; id: string; bytes?: number; ino?: string; tracked?: boolean }>, departures: readonly Departure[], baseRoot: string, oursRoot: string): Promise<Set<string>> {
    const now = performance.now();
    const holds = async (root: string, file: string, id: string) => (await entryAt(this.objects, root, file))?.id === id;
    // A claim past the window is done with once its arrival is published, or gone.
    // While checkouts are still to be looked at since the start, the other half
    // of a move can come late.
    if (!this.firstLook) await this.departures.prune(now, async (entry) => (await holds(baseRoot, entry.claim!, entry.id)) || !(await holds(oursRoot, entry.claim!, entry.id)));
    this.departures.observe(departures, now);
    if (!arrivals.length) return new Set();
    const checks = {
      // Still away: the disk tree no longer holds it there, or (a waiting
      // path the cycle did not take) the disk holds nothing there.
      departed: async (entry: RememberedDeparture) => !(await holds(oursRoot, entry.path, entry.id)) || !(await this.onDisk(entry.path)),
      held: (entry: RememberedDeparture) => holds(oursRoot, entry.claim!, entry.id),
    };
    const ordered = <T extends { ino?: string; tracked?: boolean }>(files: readonly T[]) => {
      const inodes = new Set<string>();
      for (const entry of this.departures.remembered()) if (entry.ino !== undefined) inodes.add(entry.ino);
      return pairingOrder(files, inodes);
    };
    const moved = await this.departures.explain(ordered(arrivals), checks);
    // A tracked file counts for nothing: only an untracked one needs more.
    const rest = arrivals.filter((arrival) => !moved.has(arrival.path) && !arrival.tracked);
    if (!rest.length) return moved;
    // The old paths of a move whose new paths settled first.
    const ids = new Set(rest.map((arrival) => arrival.id)), waiting = await this.waitingDepartures(baseRoot, oursRoot, ids);
    // Or of one that a checkout lost which wasn't looked at yet since the start.
    // Asked only where the files would stop this worker: it reads all of the
    // stat cache.
    if (this.notLookedAt.size && rest.reduce((bytes, arrival) => bytes + (arrival.bytes ?? 0), 0) > UNEXPLAINED_LIMIT_BYTES)
      for (const row of this.state.statsHolding(ids)) if ([...this.notLookedAt].some((directory) => within(row.path, directory)) && !(await this.onDisk(row.path))) waiting.push({ path: row.path, id: row.id, size: row.size, ino: row.ino, mtime: row.mtime });
    if (!waiting.length) return moved;
    this.departures.observe(waiting, now);
    for (const file of await this.departures.explain(ordered(rest), checks)) moved.add(file);
    return moved;
  }
  /** Departures among the dirty paths still waiting (`moves.ts`): a waiting
   * path whose file (or directory, with its files) the base holds and the
   * disk no longer has there, where the stat cache recorded the base's blob
   * (this worker's disk held it). `oursRoot`: a cycle's disk tree (a path
   * it changed is the measured diff's), null for the burst check. `ids`:
   * only departures of these blobs (null: every one). */
  private async waitingDepartures(baseRoot: string, oursRoot: string | null, ids: ReadonlySet<string> | null): Promise<Departure[]> {
    const found = new Map<string, Departure>();
    for (const file of new Set([...this.dirty.waiting(), ...this.missing.paths()])) {
      const entry = file ? await entryAt(this.objects, baseRoot, file) : null;
      if (!entry) continue;
      const directory = isDirectoryMode(entry.mode);
      // A file of no blob asked for needs no look at the disk.
      if (!directory && ids && !ids.has(entry.id)) continue;
      if (oursRoot !== null && !sameEntry(entry, await entryAt(this.objects, oursRoot, file))) continue;
      const stat = await fs.lstat(path.join(this.options.workspaceRoot, file)).catch(() => null);
      if (stat && stat.isDirectory() === directory) continue;
      for await (const leaf of directory ? listFiles(this.objects, entry.id, file) : [{ path: file, id: entry.id }]) {
        if (found.has(leaf.path) || (ids && !ids.has(leaf.id))) continue;
        const row = this.state.stat(leaf.path);
        if (row?.id === leaf.id) found.set(leaf.path, { path: leaf.path, id: leaf.id, size: row.size, ino: row.ino, mtime: row.mtime });
      }
    }
    return [...found.values()];
  }
  /** Whether the disk holds anything at `file`. */
  private onDisk(file: string): Promise<boolean> {
    return fs.lstat(path.join(this.options.workspaceRoot, file)).then(() => true, () => false);
  }
  /** Logs content that moved (`moved`, of `arrivals`) where counting it
   * would have put its scope over the limit: the moved-content rule
   * (`moves.ts`) kept it from a stop. */
  private logMoved(where: string, arrivals: readonly UnexplainedFile[], moved: ReadonlySet<string>) {
    if (!moved.size) return;
    const scopes = new Map<string, { bytes: number; movedBytes: number; movedFiles: number }>();
    for (const file of arrivals) {
      let scope = scopes.get(file.scope);
      if (!scope) scopes.set(file.scope, (scope = { bytes: 0, movedBytes: 0, movedFiles: 0 }));
      scope.bytes += file.bytes;
      if (!moved.has(file.path)) continue;
      scope.movedBytes += file.bytes;
      scope.movedFiles++;
    }
    for (const [scope, totals] of scopes)
      if (totals.movedFiles && totals.bytes > UNEXPLAINED_LIMIT_BYTES)
        this.log(`${where}: ${totals.movedFiles} file${totals.movedFiles === 1 ? "" : "s"} (${formatBytes(totals.movedBytes)}) ${scope ? `in ${scope}` : "at the workspace root"} hold content that left other paths (moved or renamed): not counted as new content`);
  }
  /** The large-content rule over unexplained files, the one
   * decision a cycle, a burst and a carry make (a different measure of slow
   * bursts, should one be decided, goes here). A directory is new when the
   * base holds nothing at it and no checkout tracks anything beneath it. */
  private judgeContent(files: readonly UnexplainedFile[], baseRoot: string) {
    return measureLargeContent(files, async (directory) => !(await entryAt(this.objects, baseRoot, directory)) && !(await this.options.inclusion.tracksBeneath(directory)));
  }
  /** What a remediation's large-content confirmation lets through: the
   * groups its stop's evidence names (a new directory whole, or a file),
   * and when the evidence omitted some, its scopes whole. Nothing without a
   * large-content stop. */
  private confirmedContent(): ((file: string) => boolean) | null {
    const refusal = this.state.stop()?.evidence?.refusals.find((entry) => entry.code === "too_large");
    if (!refusal) return null;
    const groups = refusal.paths.map((entry) => entry.path);
    const scopes = refusal.omitted > 0 ? new Set(refusal.paths.map((entry) => entry.checkout ?? "")) : null;
    return (file) =>
      groups.some((group) => (group.endsWith("/") ? within(file, group.slice(0, -1)) : file === group)) || (!!scopes && scopes.has(this.scopeOf(file)));
  }
  /** A burst of new content passing 5 MiB before it settles stops the worker. */
  private scheduleBurstCheck() {
    if (this.burstTimer || this.closed) return;
    // One at a time: a check of many files takes longer than the time to the
    // next one, and each would look at all that is left itself.
    if (this.burstChecking) {
      this.burstAgain = true;
      return;
    }
    this.burstTimer = setTimeout(() => {
      this.burstTimer = null;
      this.burstChecking = true;
      void this.checkBurst().catch((error) => this.log(`burst check deferred: ${error instanceof Error ? error.message : String(error)}`)).finally(() => {
        this.burstChecking = false;
        if (this.burstAgain) this.scheduleBurstCheck();
        this.burstAgain = false;
      });
    }, BURST_CHECK_MS);
    this.burstTimer.unref?.();
  }
  /** Each unsettled scope's new content, summed from sizes kept per path
   * (looked at again only once its path changed), up to the limit. Over it,
   * the scope is measured again alone with the cycles, against the base and
   * stat cache as they are then: a cycle may have integrated those files
   * meanwhile (an apply step's own writes are no burst). */
  private async checkBurst() {
    if (this.state.stop() || this.closed) return;
    const base = this.state.base() ?? EMPTY_BASE;
    const sizes = this.burstSizes.sizes;
    if (this.burstSizes.root !== base.root) {
      this.burstSizes.root = base.root;
      for (const [file, { bytes }] of sizes) if (bytes !== null) sizes.delete(file);
    }
    const seen = new Set<string>();
    let complete = true;
    for (const scope of this.dirty.unsettledScopes()) {
      let bytes = 0;
      for (const { path: file, changedAt } of this.dirty.unsettled(scope)) {
        seen.add(file);
        let known = sizes.get(file);
        if (!known || known.changedAt !== changedAt) sizes.set(file, (known = { changedAt, bytes: await this.burstBytes(file, base.root) }));
        bytes += known.bytes ?? 0;
        if (bytes > UNEXPLAINED_LIMIT_BYTES) break;
      }
      if (bytes <= UNEXPLAINED_LIMIT_BYTES) continue;
      complete = false;
      const stopped = await this.exclusive(async () => {
        if (this.state.stop() || this.closed) return true;
        const current = this.state.base() ?? EMPTY_BASE;
        const files: UnexplainedFile[] = [];
        const changed = new Map<string, number>();
        for (const { path: file, changedAt } of this.dirty.unsettled(scope)) {
          const size = await this.burstBytes(file, current.root);
          if (!size) continue;
          files.push({ path: file, bytes: size, scope });
          changed.set(file, changedAt);
        }
        // Files moved or renamed here are no new content; the sums
        // above count them for nothing until they change again (the cycle
        // judges them by content, should their old paths fill again).
        const moved = await this.burstMovedHere(files, current.root);
        for (const file of moved) sizes.set(file, { changedAt: changed.get(file)!, bytes: 0 });
        this.logMoved("burst check", files, moved);
        const measure = await this.judgeContent(files.filter((file) => !moved.has(file.path)), current.root);
        if (!measure.refusal) return false;
        await this.stopFor("large_diff", [measure.refusal], measure.size, measure.refusal.paths.map((entry) => entry.path), { recheck: true });
        return true;
      });
      if (stopped) return;
    }
    if (complete) for (const file of sizes.keys()) if (!seen.has(file)) sizes.delete(file);
  }
  /** The bytes an unsettled path adds to a burst: a file or link that is
   * new content (not the engine's own write, not known to the stat cache,
   * tracked by no checkout, absent from the base, synchronized, and within
   * the file rule), else 0. Null: nothing is there. A program that writes each
   * file under another name first (`sed -i`) leaves thousands of such paths. */
  private async burstBytes(file: string, baseRoot: string): Promise<number | null> {
    if (this.state.hasStat(file)) return 0;
    const stat = await fs.lstat(path.join(this.options.workspaceRoot, file), { bigint: true }).catch((error: unknown) => (vanished(error) ? null : undefined));
    if (stat === null) return null;
    if (!stat || !(stat.isFile() || stat.isSymbolicLink())) return 0;
    if ((await this.options.inclusion.isTracked(file)) || (await entryAt(this.objects, baseRoot, file))) return 0;
    // The engine's own write, as long as the path still holds it.
    const own = this.echo.get(file);
    if (own && (await this.holdsOwnWrite(file, own, stat))) return 0;
    // A file no publication can carry is the file rule's, once it settles.
    if (stat.size > BigInt(WORKSPACE_LIMITS.fileBytes)) return 0;
    if ((await this.options.inclusion.decide(file, false)) === "excluded") return 0;
    return Number(stat.size);
  }
  /** The unsettled files of a burst whose content moved there
   * (`moves.ts`), judged from the disk (no cycle read them yet): the
   * departures among the dirty paths still waiting, and those earlier
   * cycles saw whose old path is still empty and whose claim (a cycle's
   * arrival that still holds something) does not hold. Only past the
   * limit: a burst within it stops nothing. */
  private async burstMovedHere(files: readonly UnexplainedFile[], baseRoot: string): Promise<Set<string>> {
    if (files.reduce((sum, file) => sum + file.bytes, 0) <= UNEXPLAINED_LIMIT_BYTES) return new Set();
    const departures = await this.waitingDepartures(baseRoot, null, null);
    const seen = new Set(departures.map((departure) => `${departure.path}\0${departure.id}`));
    // A claimant leaving now stands for what it claimed (its own departure).
    const departing = new Set(departures.map((departure) => departure.path));
    const burst = new Set(files.map((file) => file.path));
    for (const entry of [...this.departures.remembered()]) {
      if (entry.size === undefined || seen.has(`${entry.path}\0${entry.id}`)) continue;
      if (entry.claim !== null && (departing.has(entry.claim) || (!burst.has(entry.claim) && (await this.onDisk(entry.claim))))) continue;
      if (await this.onDisk(entry.path)) continue;
      departures.push(entry);
    }
    if (!departures.length) return new Set();
    const candidates: BurstFile[] = [];
    for (const file of files) {
      const stat = await fs.lstat(path.join(this.options.workspaceRoot, file.path), { bigint: true }).catch(() => null);
      if (stat && (stat.isFile() || stat.isSymbolicLink())) candidates.push({ path: file.path, size: Number(stat.size), ino: String(stat.ino), mtime: String(stat.mtimeNs), regular: stat.isFile() });
    }
    return burstMoves(candidates, departures, (file, size) => hashFile(path.join(this.options.workspaceRoot, file), size));
  }
  /** Runs `fn` alone: cycles, a reset's restore, a carry, a recheck and a
   * burst's stop never overlap. Callers never hold an authority queue a
   * cycle's host callbacks would wait for: those refuse with `busy` instead. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => { release = resolve; });
    return previous.then(fn).finally(release);
  }
  private lockTail: Promise<void> = Promise.resolve();

  // ---- Stops -----------------------------------------------------------------

  /** Records a stop (with what the cycle saves, in the same transaction, so
   * a crash never leaves the save without its stop), reports it, and
   * returns the refusal the caller throws. `recheck`: a large-content stop
   * outside a confirmation, which waits for its recheck before it is
   * reported when the worker was synchronizing. */
  private async stopFor(kind: StopKind, refusals: PublicationRefusal[], size: PublicationEvidence["size"] | undefined, paths: string[], options: { save?: SaveInput; also?: (tx: SyncStateTransaction) => void; message?: string; caseCollisions?: ReadonlyArray<{ path: string; held: string }>; recheck?: boolean } = {}): Promise<SyncStoppedError> {
    const evidence = stopEvidence(refusals, size);
    const primary = evidence.refusals[0]!;
    const code = kind === "sync_conflict" ? "sync_conflict" : primary.code;
    const previous = this.state.stop();
    // Nobody hears of it unless its content stays, unless it names what an
    // earlier one still held at its recheck: that content stayed.
    const fresh = kind === "large_diff" && options.recheck === true && !previous;
    const stayed = fresh && this.namesStayedContent(paths);
    if (stayed) this.stayed = null;
    const recheckAt = fresh && !stayed ? Date.now() + LARGE_CONTENT_RECHECK_MS : null;
    const message = options.message ?? (kind === "sync_conflict"
      ? `${paths.length} path${paths.length === 1 ? "" : "s"} both this worker and another one changed conflict: ${paths.slice(0, 3).map((file) => JSON.stringify(file)).join(", ")}${paths.length > 3 ? ", …" : ""}`
      : `${refusalLine(primary, size)}${recheckAt !== null ? `. This worker reports it for review at ${new Date(recheckAt).toISOString()} unless that content is gone by then` : ""}`);
    const same = previous && previous.kind === kind && previous.code === code && JSON.stringify(previous.paths) === JSON.stringify(paths.slice(0, 50));
    const row: StopRow = {
      kind, code, message: message.slice(0, 2000), evidence, paths: paths.slice(0, 50).map((file) => file.slice(0, 4096)),
      // Where the snapshot doesn't list the checkout, the stop would end at once
      // (`refreshStop`), and the next cycle would make it again, without end.
      scopes: [...new Set(paths.map((file) => this.scopeOf(file)))].map((scope) => (this.current?.checkouts[scope] ? scope : "")).filter((scope, index, all) => all.indexOf(scope) === index).sort(),
      attemptId: same ? previous.attemptId : randomUUID(), incidentId: same ? previous.incidentId : null, since: same ? previous.since : new Date().toISOString(),
    };
    // The stop's case collisions, every one (its evidence and paths hold 50
    // at most): the confirmation's `caseRestores` takes them. A stop that
    // follows another one (a confirmation that stopped again, on any kind)
    // keeps the earlier one's too.
    const collisions = new Map<string, { path: string; held: string }>();
    if (previous) for (const entry of this.stopCaseCollisions(previous)) collisions.set(entry.path, entry);
    for (const entry of options.caseCollisions ?? []) collisions.set(entry.path, entry);
    const collisionsValue = collisions.size ? JSON.stringify({ attemptId: row.attemptId, entries: [...collisions.values()] }) : null;
    const recheck = recheckAt !== null ? JSON.stringify({ attemptId: row.attemptId, at: recheckAt }) : null;
    if (options.save) await this.save({ ...options.save, stop: row, meta: { ...(options.save.meta ?? {}), stopCaseCollisions: collisionsValue, [LARGE_CONTENT_RECHECK]: recheck } });
    else
      await this.commit((tx) => {
        options.also?.(tx);
        tx.setStop(row);
        tx.setMeta("stopCaseCollisions", collisionsValue);
        tx.setMeta(LARGE_CONTENT_RECHECK, recheck);
      });
    if (!same) this.log(`workspace synchronization stopped (${kind}${recheckAt !== null ? ", reported once its content stays" : ""}): ${loggedReason(row.message)}`);
    this.options.onStateChange?.();
    await this.reportStop();
    // Its repair is about whatever the disk holds, which the next cycle reads (`lookOnce`).
    if (recheckAt === null && (await this.endFirstLook()).length) this.trigger();
    return new SyncStoppedError(row);
  }
  /** Reports the open stop until the server answers it: a failed report is
   * sent again with backoff (5 s doubling to 5 min), also when nothing else
   * runs a cycle. A large-content stop waiting for its recheck is not
   * reported yet: its recheck is due instead. */
  async reportStop() {
    const stop = this.state.stop();
    if (!stop || stop.incidentId || this.closed) return;
    if (this.recheckDue(stop) !== null) return this.scheduleRecheck();
    if (!this.options.report) return;
    try {
      const elected = await this.options.report({
        protocol: 1, attemptId: stop.attemptId, scope: "workspace",
        outcome: stop.kind === "sync_conflict" ? "conflict_blocked" : "large_diff_blocked",
        startingHead: null,
        diffSizeBytes: stop.kind === "large_diff" ? Math.min(stop.evidence?.size?.unexplainedBytes ?? UNEXPLAINED_LIMIT_BYTES + 1, 128 * 1024 * 1024 + 1) : 0,
        error: stop.code,
        ...(stop.paths.length ? { paths: stop.paths.map((file) => file.slice(0, 4096)) } : {}),
        ...(stop.evidence ? { evidence: stop.evidence } : {}),
      } as WorkspacePublicationReport);
      this.reportRetryMs = REPORT_RETRY_MS;
      this.reportProblem = null;
      if (elected?.incidentId && this.state.stop()?.attemptId === stop.attemptId) {
        this.state.transaction((tx) => tx.setIncident(elected.incidentId!));
        this.log(`workspace remediation ${elected.incidentId} elected for the stop`);
        this.options.onStateChange?.();
      }
    } catch (error) {
      const problem = error instanceof WorkspaceError ? error.code : error instanceof Error ? error.message : String(error);
      if (problem !== this.reportProblem) this.log(`stop report deferred, sent again later: ${problem}`);
      this.reportProblem = problem;
      if (this.reportTimer || this.closed) return;
      this.reportTimer = setTimeout(() => {
        this.reportTimer = null;
        void this.reportStop().catch((error) => this.log(`stop report deferred: ${error instanceof Error ? error.message : String(error)}`));
      }, this.reportRetryMs);
      this.reportTimer.unref?.();
      this.reportRetryMs = Math.min(this.reportRetryMs * 2, REPORT_RETRY_MAX_MS);
    }
  }
  /** While stopped: read the snapshot (for status), drop problems whose
   * checkout the snapshot no longer lists, and end the stop when none is left.
   * A branch that was only renamed keeps its conflicts. */
  private async refreshStop(stop: StopRow) {
    const S = await this.readSnapshot(this.state.base() ?? EMPTY_BASE);
    // A branch that got another name elsewhere, or whose project did, isn't
    // deleted: the conflicts in it stay, at the folder that holds their files
    // until the confirmation, which moves it.
    const conflicted = new Set(this.state.conflicts().map((conflict) => this.scopeOf(conflict.path))), listed = new Set(Object.values(S.checkouts).map((entry) => entry.branchId));
    const renamed = new Set(this.state.checkouts().filter((row) => conflicted.has(row.directory) && listed.has(row.branchId)).map((row) => row.directory));
    const scopes = stop.scopes.filter((scope) => !scope || !!S.checkouts[scope] || renamed.has(scope));
    if (scopes.length === stop.scopes.length) {
      await this.reportStop();
      return;
    }
    const dropped = stop.scopes.filter((scope) => !scopes.includes(scope));
    this.state.transaction((tx) => {
      for (const scope of dropped) tx.deleteConflictsUnder(scope);
      tx.setStop(scopes.length ? { ...stop, scopes, paths: stop.paths.filter((file) => scopes.includes(this.scopeOf(file))) } : null);
      // A stop that ends without a confirmation takes its case collisions
      // with it.
      if (!scopes.length) tx.setMeta("stopCaseCollisions", null);
    });
    if (!scopes.length) {
      this.log("workspace synchronization resumed: the checkouts that held its problems were deleted");
      this.options.onStateChange?.();
      this.trigger();
    }
  }
  /**
   * What a publication changes in the snapshot it is based on: each
   * file and link `published` adds, modifies or no longer holds against
   * `theirs`. A path it no longer holds that is still a file or link on
   * disk is `excluded` (this worker's ignore rule took it out). Paths
   * the publication leaves as the snapshot holds them (masked directories,
   * names left to other workers, paths left alone) are no change.
   */
  private async publishedChanges(theirs: string, published: string, most = PUBLISHED_CHANGES_MAX, onDisk = (file: string) => file): Promise<PublishedChanges> {
    const result: PublishedChanges = { total: 0, changes: [], ignoreFiles: [] };
    await diffTrees(this.objects, theirs, published, async (file, before, after) => {
      result.total++;
      const listed = result.changes.length < most;
      const ignoreFile = (file === ".gitignore" || file.endsWith("/.gitignore")) && result.ignoreFiles.length < PUBLISHED_IGNORE_FILES_MAX;
      if (!listed && !ignoreFile) return;
      let status: PublishedChange["status"] = !before ? "added" : after ? "modified" : "deleted";
      if (status === "deleted") {
        const stat = await fs.lstat(path.join(this.options.workspaceRoot, onDisk(file))).catch(() => null);
        if (stat && !stat.isDirectory()) status = "excluded";
      }
      const entry = { path: file, status };
      if (listed) result.changes.push(entry);
      if (ignoreFile) result.ignoreFiles.push(entry);
    });
    return result;
  }

  // ---- A large-content stop's recheck ----------------------------------------

  /** When a large-content stop waiting for its recheck is reported at the
   * latest (epoch milliseconds, `LARGE_CONTENT_RECHECK`); null for any
   * other stop, one reported included. */
  private recheckDue(stop: StopRow | null): number | null {
    if (!stop || stop.kind !== "large_diff" || stop.incidentId) return null;
    const value = this.state.meta(LARGE_CONTENT_RECHECK);
    if (!value) return null;
    try {
      const recheck = JSON.parse(value) as { attemptId?: unknown; at?: unknown };
      return recheck.attemptId === stop.attemptId && typeof recheck.at === "number" && Number.isFinite(recheck.at) ? recheck.at : null;
    } catch {
      return null;
    }
  }
  /** The next look at what the waiting stop named: LARGE_CONTENT_POLL_MS
   * from now, or at its due time when that comes first. */
  private scheduleRecheck() {
    if (this.recheckTimer || this.closed) return;
    const due = this.recheckDue(this.state.stop());
    if (due === null) return;
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = null;
      void this.recheckLargeContent().catch((error) => {
        this.log(`large-content recheck deferred: ${error instanceof Error ? error.message : String(error)}`);
        this.scheduleRecheck();
      });
    }, Math.max(0, Math.min(due - Date.now(), LARGE_CONTENT_POLL_MS)));
    this.recheckTimer.unref?.();
  }
  /** Looks at what the waiting stop named. Once none of it is left where
   * this worker synchronizes it, or at its due time, the stop ends without a
   * report, and the cycle that follows (or the burst check) measures what
   * the disk holds then by the same rule: a stop naming what was still there
   * (`stayed`) is reported at once, a stop of other content waits for its
   * own recheck. */
  private async recheckLargeContent() {
    if (this.closed) return;
    const ended = await this.exclusive(async () => {
      const stop = this.state.stop();
      const due = this.recheckDue(stop);
      if (!stop || due === null || this.closed) return null;
      const held = await this.heldStill(stop.paths);
      if ((held.length || !stop.paths.length) && Date.now() < due) return "waiting" as const;
      await this.commit((tx) => {
        tx.setStop(null);
        tx.setMeta("stopCaseCollisions", null);
        tx.setMeta(LARGE_CONTENT_RECHECK, null);
      });
      // Before the lock is released: the burst check waiting for it judges
      // its stop by this.
      const now = performance.now();
      this.stayed = held.length ? { paths: held, until: now + LARGE_CONTENT_STAYED_MS } : null;
      // The stop's save may hold the disk tree as it was then: the cycle
      // that follows reads what it named again, and takes every dirty path,
      // settled or not, as a confirmation does.
      for (const named of stop.paths) {
        if (named.endsWith("/")) this.dirty.markScan(named.slice(0, -1), now);
        else if (!workspacePathViolation(named)) this.dirty.mark(named, "tool", now);
      }
      this.takeAllRequests.add(this.requests + 1);
      return { stop, held };
    });
    if (ended === "waiting") return this.scheduleRecheck();
    if (!ended) return;
    const listed = (paths: readonly string[]) => `${paths.slice(0, 3).map((file) => JSON.stringify(file)).join(", ")}${paths.length > 3 ? ", …" : ""}`;
    this.log(ended.held.length
      ? `workspace synchronization resumed: the large content that stopped it is measured again, and its stop reported at once if it is still over the limit (${listed(ended.held)})`
      : `workspace synchronization resumed: the large content that stopped it is gone (${listed(ended.stop.paths)}); nothing was reported`);
    this.options.onStateChange?.();
    this.trigger();
  }
  /** Which of a stop's named paths (files, and new directories as `dir/`)
   * the disk still holds where this worker synchronizes it: not gone, not
   * excluded and, for a file, not tracked. One that cannot be judged counts
   * as held. */
  private async heldStill(paths: readonly string[]): Promise<string[]> {
    const held: string[] = [];
    for (const named of paths) {
      const file = named.endsWith("/") ? named.slice(0, -1) : named;
      if (!file || workspacePathViolation(file)) continue;
      try {
        const stat = await fs.lstat(path.join(this.options.workspaceRoot, file)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        });
        if (!stat || (await this.options.inclusion.decide(file, stat.isDirectory())) === "excluded") continue;
        if (!stat.isDirectory() && (await this.options.inclusion.isTracked(file))) continue;
      } catch {
        // Held: the stop waits for its due time.
      }
      held.push(named);
    }
    return held;
  }
  /** Whether a large-content stop naming `paths` names what an earlier one
   * still held when it ended at its recheck (`stayed`): the same group, or
   * a path beneath a directory group, either way. */
  private namesStayedContent(paths: readonly string[]) {
    const stayed = this.stayed;
    if (!stayed || stayed.until < performance.now()) return false;
    const holds = (group: string, other: string) => group === other || (group.endsWith("/") && within(other, group.slice(0, -1)));
    return paths.some((file) => stayed.paths.some((earlier) => holds(earlier, file) || holds(file, earlier)));
  }

  // ---- Saving ----------------------------------------------------------------

  /** A checkout left its place for good before the state says so. Back after a
   * power failure, its files would count as new here, for everyone, and be in
   * the way of the checkout that moves there next. */
  private async makeMovedDurable(moved: CheckoutStructure["moved"], removed: readonly string[] = []) {
    await this.makeGoneDurable([...removed, ...moved.flatMap(({ from, to }) => [from, to])]);
    // A checkout moved before the disk holds it is another folder to look at.
    for (const { from, to } of moved) if ([...this.unflushed.keys()].some((folder) => within(from, folder) || within(folder, from))) this.unflushed.set(to, ++this.madeFolders);
  }
  /** A cycle's save, in one transaction: the base, the disk tree, the stat
   * cache, the checkouts held, and the conflicts and stop a cycle recorded. */
  private async save(input: SaveInput) {
    this.rememberDeparted(input.stats);
    const firstCopy = !!input.hydrated && !this.state.hydrated();
    await this.makeMovedDurable(input.structure.moved, input.structure.removed);
    if (this.unflushed.size) await this.makeGoneDurable([...input.stats].flatMap(([file, row]) => (row ? [] : [file])));
    // Written files complete a checkout, unless it took no part (masked) or some of its own are missing.
    const incomplete = this.state.incomplete()
      .filter((directory) => !input.structure.removed.includes(directory) && (!input.delivered || !!input.incomplete || this.isMasked(directory)))
      .map((directory) => input.structure.moved.find((move) => move.from === directory)?.to ?? directory);
    await this.commit((tx) => {
      tx.setApplying(null);
      tx.setIncomplete([...new Set([...incomplete, ...(input.incomplete ?? [])])]);
      if (input.base) tx.setBase(input.base);
      tx.setMeta("oursRoot", input.ours);
      for (const directory of input.structure.removed) {
        tx.deleteStatsUnder(directory);
        tx.deleteConflictsUnder(directory);
        tx.deleteCheckout(directory);
      }
      for (const move of input.structure.moved) {
        tx.renameStats(move.from, move.to);
        tx.deleteConflictsUnder(move.from);
        tx.deleteCheckout(move.from);
        tx.putCheckout({ directory: move.to, branchId: move.branchId, projectId: move.projectId });
      }
      for (const [file, row] of input.stats) if (row) tx.putStat(row); else tx.deleteStat(file);
      if (input.delivered) for (const entry of input.structure.delivered) tx.putCheckout(entry);
      if (input.conflicts) tx.setConflicts(input.conflicts);
      if (input.pending !== undefined) tx.setPending(input.pending ? { ...input.pending, createdAt: new Date().toISOString() } : null);
      if (input.resolved) {
        tx.setConflicts([]);
        tx.setStop(null);
        tx.setMeta("stopCaseCollisions", null);
      }
      if (input.stop) tx.setStop(input.stop);
      if (input.hydrated) {
        tx.setMeta("hydrated", "true");
        tx.setMeta("copying", null);
      }
      for (const [key, value] of Object.entries(input.meta ?? {})) tx.setMeta(key, value);
      if (this.activityUnsaved) {
        this.activityUnsaved = false;
        tx.setMeta("activity", JSON.stringify([...this.activity].sort(([, left], [, right]) => right - left).slice(0, LOOKS_MAX)));
      }
    });
    if (firstCopy) {
      const files = this.state.statCount();
      this.log(`workspace snapshots: this worker's first copy of the workspace is complete (snapshot ${this.state.base()?.sequence ?? 0}, ${files.toLocaleString("en-US")} file${files === 1 ? "" : "s"}), ${spanText(performance.now() - this.firstCopyAt)} after it started`);
      this.copiedAt = performance.now();
    }
    if (input.base || input.resolved) this.options.onStateChange?.();
    this.answerWaiting();
  }
  /** One state transaction, after every object written so far is durable:
   * the state never names an object a power loss could take. Folders it
   * names that the disk may not hold for good yet are named with it. */
  private async commit<T>(fn: (tx: SyncStateTransaction) => T): Promise<T> {
    await this.objects.flush();
    const result = await this.state.commit((tx) => {
      this.saveUnflushed(tx);
      return fn(tx);
    });
    this.flushFolders();
    return result;
  }

  // ---- Folders made whole, until the disk holds them for good -----------------

  /** The folders made whole (`folders.ts`) that the disk may not hold for
   * good yet, each with the number of its making (one made again is another
   * one); `""`: everything, such as a first copy. The worker goes on
   * meanwhile: the disk of a large first copy needs minutes. Named in the
   * state with the boot of the system, because after a power failure their
   * files can be missing, empty or half written (`checkUnflushed`). */
  private readonly unflushed = new Map<string, number>();
  private madeFolders = 0;
  private flushing: Promise<void> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushRetryMs = FLUSH_RETRY_MS;
  private saveUnflushed(tx: SyncStateTransaction) {
    // What an earlier process left stays named until all of it was looked at.
    if (this.lookFirst) return;
    if (!this.unflushed.size) return void tx.setUnflushed(null);
    if (this.stamp?.at !== this.madeFolders) {
      this.stamp = { at: this.madeFolders, text: randomUUID() };
      try {
        writeFileSync(path.join(this.options.stateDirectory, STAMP), this.stamp.text, { mode: 0o600 });
      } catch {
        // Then the next start looks at all of them.
      }
    }
    tx.setUnflushed({ boot: hostBootId(), stamp: this.stamp.text, folders: this.unflushed.has("") ? [""] : [...this.unflushed.keys()].sort() });
  }
  /** What the file beside the state holds, and which of the folders were made before it. */
  private stamp: { at: number; text: string } | null = null;
  /** A first copy is being written: none of it is flushed before all is there. */
  private copying = false;
  /** Waits until the disk holds those folders, beside everything else, and
   * forgets them. */
  private flushFolders() {
    if (this.flushing || this.flushTimer || this.closed || this.copying || !this.unflushed.size) return;
    const flushed = new Map(this.unflushed), root = this.options.workspaceRoot, { state } = this;
    state.diskBusy(true);
    this.flushing = flushWorkspace({
      root, objects: this.objects.directory, halted: () => this.closed,
      files: function* () {
        for (const folder of flushed.keys()) for (const rows of state.statPages(folder)) yield rows.map((row) => path.join(root, row.path));
      },
    }).then(
      async () => {
        if (this.closed) return;
        for (const [folder, number] of flushed) if (this.unflushed.get(folder) === number) this.unflushed.delete(folder);
        if (this.copiedAt !== null && !this.unflushed.has("")) {
          this.log(`workspace snapshots: the disk holds the first copy for good, ${spanText(performance.now() - this.copiedAt)} later`);
          this.copiedAt = null;
        }
        state.diskBusy(this.unflushed.size > 0);
        await state.commit((tx) => this.saveUnflushed(tx));
        this.flushRetryMs = FLUSH_RETRY_MS;
      },
      (error: unknown) => {
        if (this.closed) return;
        state.diskBusy(false);
        this.log(`the disk does not confirm that it holds the files written last; asked again in ${Math.round(this.flushRetryMs / 1000)} s: ${error instanceof Error ? error.message : String(error)}`);
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          this.flushFolders();
        }, this.flushRetryMs);
        this.flushTimer.unref?.();
        this.flushRetryMs = Math.min(this.flushRetryMs * 2, FLUSH_RETRY_MAX_MS);
      },
    ).catch((error: unknown) => this.log(`the state of the files written last was not saved: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        this.flushing = null;
        this.flushFolders();
      });
  }
  /** After a start: folders the disk had not confirmed when the worker ended
   * are looked at before anything else, and before the workspace counts as
   * there (`isComplete`). If the system stopped, a file that is missing, empty
   * or half written would count as changed here, for everyone. It gets back
   * what the state says it holds. */
  private async checkUnflushed() {
    if (!this.lookFirst) return this.flushFolders();
    const left = this.state.unflushed()!;
    try {
      this.afterStart ??= await this.lookAfterStart(left);
      await this.writeLost(this.afterStart);
    } catch (error) {
      // Fetched again, or forgotten where storage has it no more: the next cycle goes on.
      if (error instanceof MissingObjectError) await this.repairMissing(error.id);
      throw error;
    }
    // A system that ran on still writes them.
    if (this.afterStart.ranOn) for (const folder of left.folders) this.unflushed.set(folder, ++this.madeFolders);
    this.afterStart = null;
    this.lookFirst = false;
    await this.commit(() => undefined);
    this.options.onStateChange?.();
    this.answerWaiting();
  }
  /** An earlier process ended before the disk had confirmed what the state
   * names, and that was not looked at yet. */
  private lookFirst: boolean;
  /** What became of the files (`lookAfterStart`), until all is written again. */
  private afterStart: { ranOn: boolean; lost: string[]; unknown: string[] } | null = null;
  /** When the first copy started, and when it was complete, until the disk has it. */
  private firstCopyAt = performance.now();
  private copiedAt: number | null = null;
  private contentsHere = false;
  /** Whether the workspace's files are on this worker. */
  private isComplete() {
    return this.state.hydrated() && !this.lookFirst;
  }
  private answerWaiting() {
    if (this.isComplete()) for (const resolve of this.awaitingFiles.splice(0)) resolve();
  }
  /** Callers waiting for the workspace's files (`whenReady`): they are there
   * while the first copy's cycle, and the next ones' look at them, still run. */
  private readonly awaitingFiles: Array<() => void> = [];
  /** Looks at every file the state has in `folders`. What the disk lost
   * (`lost`) is written again: what is left of it goes, and from then on the
   * state says that whatever is in its place is the worker's own
   * (`STILL_TO_WRITE`), because the system can stop again before the disk has
   * it back. `unknown`: files nobody can tell from somebody's.
   *
   * In the same boot the system still has every write (`ranOn`), so a file
   * that looks as recorded is as recorded, and a missing one was deleted. Not
   * if the disk was pulled out meanwhile: then some files are damaged, or the
   * whole disk went back to a state before the stamp was written. */
  private async lookAfterStart({ boot, stamp, folders }: UnflushedRow): Promise<{ ranOn: boolean; lost: string[]; unknown: string[] }> {
    const { workspaceRoot: root, stateDirectory } = this.options, { state } = this, missing: string[] = [], damaged: string[] = [], unknown: string[] = [];
    const ranOn = boot !== null && boot === hostBootId() && (await fs.readFile(path.join(stateDirectory, STAMP), "utf8").catch(() => null)) === stamp;
    if (!ranOn) this.log("the disk may lack files that were written last before the worker ended; looking at each of them");
    // A reset not finished writes its directory again anyway.
    const frozen = this.options.host.frozen();
    const directories = new Map<string, Promise<"there" | "missing" | "changed">>([["", Promise.resolve("there")]]);
    /** Whether a directory is still one. Through a link that somebody put in
     * its place, nothing is looked at, much less deleted. */
    const above = (directory: string): Promise<"there" | "missing" | "changed"> => {
      let known = directories.get(directory);
      if (!known) {
        known = above(parentOf(directory)).then((parent) => parent !== "there" ? parent
          : fs.lstat(path.join(root, directory)).then((stat) => (stat.isDirectory() ? "there" : "changed"), (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "missing" : unlessUnreadable(error, "changed"))));
        directories.set(directory, known);
      }
      return known;
    };
    let files = 0;
    for (const folder of folders)
      for (const rows of state.statPages(folder)) {
        const waiting = rows.filter((row) => !frozen.some((directory) => within(row.path, directory)));
        files += waiting.length;
        await Promise.all(Array.from({ length: 16 }, async () => {
          for (let row = waiting.pop(); row; row = waiting.pop()) {
            if (this.closed) throw new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true);
            const place = await above(parentOf(row.path)), file = path.join(root, row.path);
            // One that a program keeps to itself now may be damaged: that has to come out.
            let found = place === "there" ? await afterPowerFailure(file, row, this.objects, this.rules, ranOn).catch((error: unknown) => (keptForNow(error) ? "unknown" as const : unlessUnreadable(error, "changed" as const))) : place;
            if (found === "damaged") found = await deleteFile(file).then(() => "damaged" as const, (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "damaged" as const : unlessUnreadable(error, "unknown" as const)));
            if (found === "missing") missing.push(row.path);
            else if (found === "damaged") damaged.push(row.path);
            else if (found === "unknown") unknown.push(row.path);
          }
        }));
      }
    // Somebody deleted what is missing, and changed the rest.
    if (ranOn && !damaged.length) return { ranOn, lost: [], unknown: [] };
    const lost = [...damaged, ...missing];
    this.log(`${files} file${files === 1 ? "" : "s"} looked at, ${lost.length} of them to write again${unknown.length ? `; ${unknown.length} kept as ${unknown.length === 1 ? "it is" : "they are"}, such as ${JSON.stringify(unknown[0])}: nobody can tell what is in ${unknown.length === 1 ? "it" : "them"} from somebody's work` : ""}`);
    await state.putManyStats((function* () {
      for (let at = 0; at < lost.length; at += 1000) yield lost.slice(at, at + 1000).map((file) => ({ ...state.stat(file)!, ctime: STILL_TO_WRITE, verified: false }));
    })());
    await state.commit(() => undefined);
    // The directories left empty go too: they come back whole.
    const emptied = new Set<string>();
    for (const file of lost) for (let directory = parentOf(file); directory && !emptied.has(directory); directory = parentOf(directory)) emptied.add(directory);
    for (const directory of [...emptied].sort((left, right) => right.length - left.length)) await fs.rmdir(path.join(root, directory)).catch(() => undefined);
    return { ranOn, lost, unknown };
  }
  /** Writes the lost files again as the disk tree has them. What it has not (a
   * first copy that did not get to its end) comes with the next cycle. */
  private async writeLost({ lost, unknown }: { lost: readonly string[]; unknown: readonly string[] }) {
    if (!lost.length && !unknown.length) return;
    const base = this.state.base() ?? EMPTY_BASE, ours = this.state.meta("oursRoot") ?? base.root;
    const checkouts = new Set(this.state.checkouts().map((row) => row.directory));
    const keep = (directory: string) => checkouts.has(directory);
    const without = await editTree(this.objects, ours, lost.map((file) => [file, null]), keep);
    const applied = await this.apply({
      ours: without, result: ours,
      stat: (file) => this.state.stat(file),
      directories: [...checkouts], keep: (directory) => !directory || keep(directory),
      excluded: (file, isDirectory, absent) => this.outOfScope(file, isDirectory, { absent, unmasked: this.notLookedAt }),
    });
    await this.makeAppliedDurable(applied.touched);
    // What was not written has no base: it arrives like a new file. What holds
    // something unknown has none either, so it differs from the server's as in
    // a first copy, and somebody decides (a conflict).
    const none = await editTree(this.objects, without, unknown.map((file) => [file, null]), keep), absent = [...applied.skipped.map((skip) => skip.path), ...unknown];
    const [newBase, newOurs] = [await this.overridden(base.root, none, absent), await this.overridden(ours, none, absent)];
    await this.commit((tx) => {
      tx.setBase({ ...base, root: newBase });
      tx.setMeta("oursRoot", newOurs);
      for (const file of absent) tx.deleteStat(file);
      for (const [file, row] of applied.stats) if (row) tx.putStat(row); else tx.deleteStat(file);
    });
    for (const file of [...unknown, ...applied.gone]) this.dirty.mark(file, "scan", performance.now());
  }

  // ---- The first cycle: hydration --------------------------------------------

  /** A worker with no base starts from the empty tree: its first cycle then
   * fetches every object of the snapshot and writes the files (a first copy:
   * a file the disk already holds that differs stops as `first_copy`). */
  private async initialize() {
    if (!(await this.hasOwnState())) throw folderGone();
    await this.checkUnflushed();
    const base = this.state.base();
    if (base) {
      if (!this.state.hydrated() && this.resume) await this.resumeFirstCopy(base);
      await this.resumeApply();
      return;
    }
    this.fullScan = true;
    await this.commit((tx) => {
      tx.setBase({ sequence: 0, root: EMPTY_TREE_ID, snapshotRoot: null });
      tx.setMeta("oursRoot", EMPTY_TREE_ID);
    });
    this.firstCopyAt = performance.now();
    this.log("workspace snapshots: this worker's first copy of the workspace starts");
  }
  /** An earlier attempt at the first copy may have left files, in this process or before. */
  private resume = true;
  /** Goes on from there: the files the state has that are in their place are
   * the base now, and the checkouts they are in are held. So what happened
   * elsewhere meanwhile is an update to them, as for any worker. The entries
   * of files that never came go. */
  private async resumeFirstCopy(base: BaseRow) {
    const came: Array<[string, PathEntry]> = [], absent: string[] = [], held = new Set<string>();
    const begun = new Map((JSON.parse(this.state.meta("copying") ?? "[]") as CheckoutStructure["delivered"]).map((checkout) => [checkout.directory, checkout]));
    for (const rows of this.state.statPages(""))
      await Promise.all(rows.map(async ({ path: file, mode, id }) => {
        if (!(await fs.lstat(path.join(this.options.workspaceRoot, file)).then((stat) => !stat.isDirectory(), () => false))) return void absent.push(file);
        came.push([file, { mode, id }]);
        for (let directory = parentOf(file); directory; directory = parentOf(directory)) if (begun.has(directory)) held.add(directory);
      }));
    if (came.length || absent.length) {
      const root = await editTree(this.objects, EMPTY_TREE_ID, came);
      await this.commit((tx) => {
        tx.setBase({ ...base, root });
        tx.setMeta("oursRoot", root);
        for (const directory of held) tx.putCheckout(begun.get(directory)!);
        for (const file of absent) tx.deleteStat(file);
      });
    }
    this.resume = false;
  }

  // ---- An apply that was cut short (arrived.ts) --------------------------------

  /** Notes what an apply is about to do, right before its first change to the
   * disk (`ApplyingRow`). */
  private async noteApply(S: WorkspaceSnapshot, base: BaseRow, merge: { root: string; ours: string; against: string; conflicts: readonly MergeConflict[]; scope: ScopeChanges }, { removed, moved, delivered, masked }: CheckoutStructure, leftAlone: readonly string[], whole: readonly string[]) {
    const { scope } = merge, to = await this.overridden(merge.root, merge.ours, leftAlone);
    await this.commit((tx) => tx.setApplying({
      boot: hostBootId(), base: base.sequence, sequence: S.sequence, from: merge.ours, to, theirs: merge.against,
      conflicts: merge.conflicts.map((conflict) => conflict.path), whole: [...whole], apart: [...masked, ...this.caseShadowed], rulesWait: scope.drop.size > scope.forRules.size || !!scope.guarded.length,
      removed, moved, delivered,
    }));
  }
  /** Goes on from an apply that was cut short, in this process or an earlier
   * one. Before anything else that reads the base: a check of a stopped worker
   * and the confirmation after it start from the same. */
  private async resumeApply() {
    let snapshot = "the last snapshot";
    try {
      const row = this.state.applying();
      if (!row) return;
      snapshot = `snapshot ${row.sequence}`;
      // Somebody can have given a project's folder other letters since. What is in it
      // counts only by its own (`DiskEntries`): else it would all be deleted. Not where
      // the state, or this apply, has something by the ones that it has.
      if (this.options.caseInsensitive) {
        const directories = [...this.state.checkouts(), ...row.delivered].map(({ directory }) => directory).concat(row.moved.map(({ to }) => to)), named = new Set(directories.map((directory) => directory.split("/").slice(0, 2).join("/")));
        for (const root of [this.state.meta("oursRoot"), row.from, row.to]) {
          const projects = root ? await entryAt(this.objects, root, "projects") : null;
          if (projects && isDirectoryMode(projects.mode)) for (const { name } of await this.objects.tree(projects.id)) named.add(`projects/${name}`);
        }
        await this.respell(directories, (now) => named.has(now) || directories.some((directory) => within(directory, now)));
      }
      await this.recordArrived(row);
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException | null)?.code ?? "");
      // The next cycle tries again: what fails only for a moment, or for want of room.
      if (this.closed || passing(error) || DISK_FULL.has(code) || code.startsWith("SQLITE_")) throw error;
      this.log(`workspace snapshots: this worker was interrupted while it took in ${snapshot}, and which files had arrived is not known; one that changed elsewhere since can conflict: ${loggedReason(error instanceof Error ? error.message : String(error))}`);
      await this.commit((tx) => tx.setApplying(null));
    }
  }
  /** What had arrived counts as brought by that snapshot, so whatever happened
   * to it elsewhere since is an update. Everything else is as it was before
   * the apply, and the next cycle finds it like any change. */
  private async recordArrived(applying: ApplyingRow) {
    const { workspaceRoot, caseInsensitive, inclusion, host } = this.options, stat = (file: string) => this.state.stat(file);
    const base = this.state.base() ?? EMPTY_BASE, ranOn = applying.boot !== null && applying.boot === hostBootId();
    // Cycles of an older release, which doesn't know the row, ran since.
    if (base.sequence !== applying.base) throw new Error("the workspace was synchronized since");
    const done = await this.stillDone(applying, ranOn), { removed, moved } = done;
    // A reset writes its directory again anyway, and so does the next cycle
    // with what somebody had moved away or deleted (`lost`).
    const leftOut = [...host.frozen(), ...this.freezes.keys(), ...done.undone, ...applying.apart, ...this.lost.keys()];
    const disk = new DiskEntries({ workspaceRoot, caseInsensitive, stat, rules: this.rules }), before = await reconciled(this.objects, base.root, done, "base");
    const found = await whatArrived({
      store: this.objects, disk, stat, row: applying, base: before, startedAt: ranOn ? null : hostStartedAt(),
      excluded: (file) => leftOut.some((directory) => within(file, directory)), halted: () => this.closed,
    });
    const { repaired, restored } = await this.writeAgain(found), { there, missing } = found;
    // Nothing is where a file was replaced: a virus scanner may have taken what came.
    if (this.scanner) {
      const gone = [];
      for (const [file, { from, ours }] of missing) if (from && ours && (await disk.holds(file, null).catch(() => null))) gone.push({ path: file, before: ours, after: null });
      const { taken, unknown } = await this.scanner.took(gone, this.blocked);
      for (const file of [...taken, ...unknown]) this.blocked.add(file);
    }
    // The new checkouts in which something arrived are held; `lacking`: those in which something did not.
    const arriving = new Map(done.delivered.map((checkout) => [checkout.directory, checkout]));
    const held = new Set<string>(), lacking = new Set([...missing.keys()].map((file) => nearest(file, arriving)));
    for (const [file, { ours }] of there) if (ours && nearest(file, arriving)) held.add(nearest(file, arriving));
    const checkouts = new Set([...this.state.checkouts().map(({ directory }) => directory), ...moved.map(({ to }) => to), ...held]);
    // While what new ignore rules took out is still in the base, the rules
    // stay as they were, too: else its removal would read as a deletion. The
    // base has nothing of a new checkout.
    const recorded = [...there].filter(([file]) => !applying.rulesWait || (file !== ".gitignore" && !file.endsWith("/.gitignore")) || nearest(file, arriving));
    const tree = (which: "base" | "ours", from: string) => editTree(this.objects, from, recorded.map(([file, change]) => [file, change[which]]), (directory) => checkouts.has(directory));
    const root = await tree("base", before), ours = await tree("ours", await reconciled(this.objects, this.state.meta("oursRoot") ?? base.root, done, "ours"));
    // The save forgets the entries of a directory that a checkout left or moved to, those of whole folders included.
    const forgotten = [...removed, ...moved.map(({ to }) => to)], stats = new Map<string, StatRow | null>();
    for (const [file, { row, known }] of recorded) if (!known || forgotten.some((directory) => within(file, directory))) stats.set(file, row);
    // Entries of whole folders that never came.
    for (const [file, { from }] of missing) if (!from && this.state.hasStat(file)) stats.set(file, null);
    // The rest of the deletions, then as after any apply: durable before the
    // state names it. Whole folders are named already.
    const written = [...there].filter(([, { alike }]) => !alike), gone = written.flatMap(([file, { ours }]) => (ours ? [] : [file]));
    for (const checkout of new Set(gone.map((file) => inclusion.checkoutOf(file)))) if (checkout) await inclusion.ensureLoaded(checkout);
    await disk.removeEmptied(gone, (directory) => checkouts.has(directory) || inclusion.isSubmoduleLoaded(directory));
    await this.makeGoneDurable([...gone, ...removed, ...moved.flatMap(({ from, to }) => [from, to])]);
    await this.makeAppliedDurable([...restored, ...written.flatMap(([file, { row, known }]) => (row && !known ? [{ path: file, stat: row }] : []))]);
    this.followIgnoreFiles([...there].map(([file, { row }]) => ({ path: file, stat: row })));
    await this.save({
      base: { ...base, root }, ours, stats, delivered: true, incomplete: [...held].filter((directory) => lacking.has(directory)),
      structure: { base: root, ours, scans: [], masked: [], removed, moved, delivered: [...held].map((directory) => arriving.get(directory)!) },
    });
    // Held now, so the next cycle would not scan them as new or moved.
    for (const directory of [...held, ...moved.map(({ to }) => to)]) this.dirty.markScan(directory, performance.now());
    if (held.size) this.setUpDue = true;
    this.updateCheckouts(this.current);
    const files = (count: number, what: string) => `${count.toLocaleString("en-US")} ${what}${count === 1 ? "" : "s"}`, total = written.length + missing.size;
    // A cycle that keeps failing says it once.
    if (this.lastError && !written.length && !restored.length) return;
    this.log(`workspace snapshots: this worker was interrupted while it took in snapshot ${applying.sequence}, and goes on from there${
      total ? `: ${written.length.toLocaleString("en-US")} of ${files(total, "changed file")} had arrived` : ""}${
      repaired ? `; ${files(repaired, "file")} written again, which the disk had not taken in whole when the system stopped` : ""}${
      restored.length ? `; ${files(restored.length, "conflicted file")} put back as this worker had it` : ""}`);
  }
  /** What the reconciliation had done to the checkouts before the apply. When
   * the system stops, a directory that was removed or moved can be back: then
   * the state keeps it, and the next cycle does the same again. `undone`:
   * where nothing counts as arrived. */
  private async stillDone({ removed, moved, delivered }: ApplyingRow, ranOn: boolean): Promise<Pick<ApplyingRow, "removed" | "moved" | "delivered"> & { undone: string[] }> {
    if (ranOn) return { removed, moved, delivered, undone: [] };
    // By its letters, too: on a disk that ignores case, a folder that only got other ones answers to both names.
    this.diskListings.clear();
    const isThere = async (directory: string) => (await fs.lstat(path.join(this.options.workspaceRoot, directory)).then(() => true, (error: unknown) => !vanished(error))) && !(await this.spelledOtherwise(directory));
    const undone = new Set<string>();
    for (const { from, to } of moved) if (!(await isThere(to)) || (await isThere(from))) undone.add(to);
    for (const directory of removed) if (await isThere(directory)) undone.add(directory);
    return {
      removed: removed.filter((directory) => !undone.has(directory)), moved: moved.filter(({ to }) => !undone.has(to)),
      delivered: delivered.filter(({ directory }) => !undone.has(directory)), undone: [...undone],
    };
  }
  /** Writes over what the apply left in `again`, through the apply, which looks
   * once more. A file repaired counts as arrived then. What was changed since
   * stays. */
  private async writeAgain({ there, again, missing }: Arrived): Promise<{ repaired: number; restored: ApplyResult["touched"] }> {
    let repaired = 0;
    const restored: ApplyResult["touched"] = [];
    if (!again.size) return { repaired, restored };
    const { stats } = await this.apply({
      ours: await editTree(this.objects, null, [...again].map(([file, { row }]) => [file, { mode: row.mode, id: row.id }])),
      result: await editTree(this.objects, null, [...again].map(([file, { entry }]) => [file, entry])),
      stat: (file) => again.get(file)?.row ?? null, directories: [], keep: () => true,
    }, "again");
    for (const [file, { conflicted, from, ours, base }] of again) {
      const row = stats.get(file) ?? null;
      if (conflicted) {
        if (row) restored.push({ path: file, stat: row });
        this.dirty.mark(file, "scan", performance.now());
      } else if (row) {
        there.set(file, { from, ours, base, row, known: false });
        repaired++;
      } else missing.set(file, { from, ours, base });
    }
    return { repaired, restored };
  }

  // ---- Collecting local objects ------------------------------------------------

  /** Deletes the local objects nothing retains: the base, its snapshot, the
   * disk tree, a pending publication and recorded conflicts. Runs between
   * cycles once enough was written since the last time (and at start), but
   * not before a first copy is complete, whose contents would be fetched
   * again, nor while the disk may still go back to older versions of files,
   * nor before all checkouts were looked at after a start, nor in a stop: it
   * takes seconds. */
  private async collectIfDue() {
    if (this.closed || this.written < COLLECT_AFTER_OBJECTS || !this.state.hydrated() || this.unflushed.size || this.lookFirst || this.firstLook) return;
    const keep = new Set<string>();
    const base = this.state.base();
    try {
      const applying = this.state.applying();
      for (const root of [base?.root, base?.snapshotRoot, this.state.meta("oursRoot"), this.state.pending()?.root, applying?.from, applying?.to, applying?.theirs]) if (root && isObjectId(root)) await collectObjects(this.objects, root, keep);
      for (const conflict of this.state.conflicts())
        for (const entry of [conflict.base, conflict.ours, conflict.theirs, conflict.result])
          if (entry) {
            if (isDirectoryMode(entry.mode)) await collectObjects(this.objects, entry.id, keep);
            else keep.add(entry.id);
          }
    } catch (error) {
      // A retained tree is damaged or gone: delete nothing.
      if (error instanceof MissingObjectError) return void this.log(`local object collection skipped: ${error.message}`);
      throw error;
    }
    for (const id of [...this.leaving.contents(), ...this.missing.contents()]) keep.add(id);
    for (const { lately } of this.lost.values()) for (const { id } of lately.deleted.values()) keep.add(id);
    // What a cycle fetched of the snapshot it read before it failed (storage
    // busy, a lost answer): the next cycle goes on from there, never from
    // nothing. Its subtrees not fetched yet are passed over.
    if (this.current?.root) await this.keepFetched(this.current.root, keep);
    const garbage: string[] = [];
    for await (const id of this.objects.list()) if (!keep.has(id)) garbage.push(id);
    const deleted = await this.objects.delete(garbage);
    this.written = 0;
    if (deleted) this.log(`workspace snapshots: deleted ${deleted} local object${deleted === 1 ? "" : "s"} nothing references`);
  }
  /** Adds the objects of the tree `root` the local store holds to `keep`. */
  private async keepFetched(root: string, keep: Set<string>) {
    const visit = async (tree: string): Promise<void> => {
      if (keep.has(tree)) return;
      let entries;
      try {
        entries = await this.objects.tree(tree);
      } catch (error) {
        if (error instanceof MissingObjectError) return;
        throw error;
      }
      keep.add(tree);
      for (const entry of entries) {
        if (isDirectoryMode(entry.mode)) await visit(entry.id);
        else keep.add(entry.id);
      }
    };
    await visit(root);
  }

  // ---- Resets, carries and rechecks -----------------------------------------

  /** Freezes a checkout directory for a reset: once no cycle runs, the
   * engine leaves it out until the returned function is called (and while
   * the host reports it `reset_unfinished`, also after a restart). */
  async freeze(directory: string): Promise<() => void> {
    this.freezes.set(directory, (this.freezes.get(directory) ?? 0) + 1);
    this.thawed.delete(directory);
    this.masked.add(directory);
    await this.exclusive(async () => undefined);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.freezes.get(directory) ?? 1) - 1;
      if (count > 0) this.freezes.set(directory, count);
      else {
        this.freezes.delete(directory);
        this.thawed.add(directory);
      }
      this.dirty.markScan(directory, performance.now());
      this.trigger();
    };
  }
  /** A reset: the checkout directory, deleted whole by the
   * caller, is written again from the current snapshot; its stat entries
   * and conflicts are cleared, and a stop it held is dropped. The base and
   * the disk tree then hold the snapshot's version there, except where this
   * worker does not synchronize or could not write (neither holds anything
   * there, so it is written once it comes into scope, or is tried again). */
  async restoreDirectory(directory: string) {
    await this.exclusive(async () => {
      await this.initialize();
      this.diskListings.clear();
      this.diskCollisions.clear();
      const S = await this.readSnapshot(this.state.base() ?? EMPTY_BASE);
      const base = this.state.base() ?? EMPTY_BASE;
      await this.fetchSnapshot(S, base);
      const entry = S.root ? await entryAt(this.objects, S.root, directory) : null;
      const keep = (path: string) => !!S.checkouts[path];
      const previous = this.state.meta("oursRoot") ?? base.root;
      const emptied = await editTree(this.objects, previous, [[directory, null]], keep);
      const restored = await editTree(this.objects, emptied, [[directory, entry]], keep);
      // Where this worker's Git does not run Git LFS, the reset never writes
      // real content at an lfs path: its Git writes the pointers once the
      // checkout is installed again.
      await this.deliveryLfsPaths(restored, [directory], true);
      this.useLfsTrees([restored]);
      await this.updateCaseShadows(restored, emptied);
      await this.updateUnheldNames(restored, emptied);
      // The entries of what the reset deleted; those of what it writes come next.
      await this.state.commit((tx) => tx.deleteStatsUnder(directory));
      const applied = await this.apply({
        ours: emptied,
        result: restored,
        stat: (file) => (within(file, directory) ? null : this.state.stat(file)),
        directories: S.checkouts[directory] ? [directory] : [],
        keep: (path) => !path || keep(path),
        // The directory is frozen for the reset (`freeze`): its own mask
        // never keeps the reset's writes out (else nothing would be written
        // and the next cycle would bring the files, after the reinstall).
        excluded: (file, isDirectory, absent) => this.outOfScope(file, isDirectory, { absent, unmasked: directory }),
      }, directory);
      await this.makeAppliedDurable(applied.touched);
      // Nor may what the reset deleted come back.
      await this.makeGoneDurable([directory]);
      this.followIgnoreFiles(applied.touched);
      const skipped = applied.skipped.map((skip) => skip.path);
      // What this worker doesn't synchronize or could not write (a folder it
      // could not make on a full disk, a file held on Windows) was not
      // deleted here: the base has none of it either, so a cycle brings it.
      const absent: string[] = [];
      for (const skip of applied.skipped) if (skip.reason === "excluded" || !(await fs.lstat(path.join(this.options.workspaceRoot, skip.path)).then(() => true, () => false))) absent.push(skip.path);
      const ours = await this.overridden(restored, emptied, skipped);
      const baseRoot = await this.overridden(await editTree(this.objects, base.root, [[directory, entry]], keep), emptied, absent);
      const stop = this.state.stop();
      await this.commit((tx) => {
        tx.setBase({ ...base, root: baseRoot });
        tx.setMeta("oursRoot", ours);
        tx.setIncomplete(this.state.incomplete().filter((other) => other !== directory));
        for (const [file, row] of applied.stats) if (row) tx.putStat(row); else tx.deleteStat(file);
        tx.deleteConflictsUnder(directory);
        if (stop?.scopes.includes(directory)) {
          const scopes = stop.scopes.filter((scope) => scope !== directory);
          tx.setStop(scopes.length ? { ...stop, scopes, paths: stop.paths.filter((file) => !within(file, directory)) } : null);
          if (!scopes.length) tx.setMeta("stopCaseCollisions", null);
        }
      });
      this.dirty.clear(directory);
      this.departures.clear(directory);
      // What it holds is known now: there is nothing left to look at since the start.
      this.notLookedAt.delete(directory);
      for (const file of applied.gone) this.dirty.mark(file, "scan", performance.now());
      this.written += applied.written;
      this.log(`reset ${directory}: wrote ${applied.written} file${applied.written === 1 ? "" : "s"} of snapshot ${S.sequence}${skipped.length ? `, ${skipped.length} left as they were` : ""}`);
    });
    // The snapshot never holds the files a worker has from its own Git: the
    // reset deleted them with the directory, and they come back from Git
    // once the checkout is installed again (`updateCheckouts`, its new Git
    // directory). Until then its lfs paths follow the snapshot's attributes.
    this.saveProvidedRecords(directory, null);
  }
  /**
   * What a reset of `directory` (a checkout the caller froze for it) loses
   * on this worker, read before it deletes anything. The reset writes the
   * directory again as the current snapshot holds it (`restoreDirectory`),
   * whatever the files' names, so it loses where the disk differs from that
   * snapshot (changes no cycle published yet) and what this worker never
   * synchronizes there. Nothing is changed: the disk is read as a cycle
   * would (the stat cache spares unchanged files), and what it hashes is
   * left to the collection of unreferenced objects.
   */
  async resetLosses(directory: string): Promise<ResetLosses> {
    return this.exclusive(async () => {
      await this.initialize();
      const S = await this.readSnapshot(this.state.base() ?? EMPTY_BASE);
      const base = this.state.base() ?? EMPTY_BASE;
      await this.fetchSnapshot(S, base);
      let omitted = 0;
      const unsynchronized = await this.unsynchronizedBeneath(directory);
      if (unsynchronized.length > RESET_LOSSES_MAX) omitted += unsynchronized.splice(RESET_LOSSES_MAX).length;
      const keep = (file: string) => !!S.checkouts[file];
      const ours = await this.readDisk({
        caseInsensitive: this.options.caseInsensitive,
        store: this.objects, workspaceRoot: this.options.workspaceRoot, previous: this.state.meta("oursRoot") ?? base.root, base: base.root,
        stat: (file) => this.state.stat(file), source: this.disk(), paths: [], scans: [directory],
        // The directory is frozen for the reset: its own mask keeps nothing out here.
        excluded: (file) => this.isMasked(file, directory) || this.leftToOthers(file), keepEmpty: keep,
        modes: this.unseenModes(S.root, (await this.indexModeChanges([])).changed),
      });
      const tree = (entry: PathEntry | null) => (entry && isDirectoryMode(entry.mode) ? entry.id : null);
      const disk = tree(await entryAt(this.objects, ours.root, directory));
      const theirs = tree(S.root ? await entryAt(this.objects, S.root, directory) : null);
      // A path no publication can carry (its name breaks the path rules, or
      // the worker cannot read it) is never synchronized either.
      for (const problem of ours.problems) {
        if (!within(problem.path, directory) || problem.path === directory) continue;
        const relative = problem.path.slice(directory.length + 1);
        if (unsynchronized.some((item) => within(relative, item.path))) continue;
        const stat = await fs.lstat(path.join(this.options.workspaceRoot, problem.path)).catch(() => null);
        if (unsynchronized.length >= RESET_LOSSES_MAX) omitted++;
        else unsynchronized.push({ path: relative, directory: !!stat?.isDirectory(), files: 1, bytes: stat?.isFile() ? stat.size : 0, reason: "other" });
      }
      // What this worker never synchronizes is deleted whatever the snapshot
      // holds there: nothing of it comes back.
      const gone = unsynchronized.map((item) => item.path);
      const unpublished: ResetLosses["unpublished"] = [];
      await diffTrees(this.objects, theirs, disk, async (file, server, local) => {
        if (gone.some((path) => within(file, path)) || this.leftToOthers(`${directory}/${file}`) || this.refused.get(`${directory}/${file}`)?.gone) return;
        if (unpublished.length >= RESET_LOSSES_MAX) {
          omitted++;
          return;
        }
        const full = `${directory}/${file}`;
        const bytes = local ? (ours.files.get(full)?.size ?? ours.stats.get(full)?.size ?? this.state.stat(full)?.size) : undefined;
        unpublished.push({ path: file, change: !local ? "deleted" : server ? "modified" : "added", ...(bytes !== undefined ? { bytes } : {}) });
      });
      return { unpublished, unsynchronized, ...(omitted ? { omitted } : {}) };
    });
  }
  /** What this worker never synchronizes beneath `directory` (a checkout),
   * relative to it: each path an exclusion names (an ignored directory
   * holding tracked files is named once for its untracked ones), with what
   * it holds on disk. The checkout's own `.git` and the engine's temporary
   * files are left out: the reset installs the one, and the other is no
   * one's. */
  private async unsynchronizedBeneath(directory: string): Promise<ResetLosses["unsynchronized"]> {
    const inclusion = this.options.inclusion;
    const root = this.options.workspaceRoot;
    const groups = new Map<string, ResetLosses["unsynchronized"][number]>();
    const start = await inclusion.directory(directory, { fresh: true });
    if ("kind" in start) return [];
    const measure = async (absolute: string): Promise<{ files: number; bytes: number }> => {
      let files = 0, bytes = 0, seen = 0;
      const pending = [absolute];
      while (pending.length && seen < RESET_LOSSES_COUNT_MAX) {
        const current = pending.pop()!;
        const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          seen++;
          const at = path.join(current, entry.name);
          if (entry.isDirectory()) pending.push(at);
          else {
            files++;
            bytes += (await fs.lstat(at).catch(() => null))?.size ?? 0;
          }
        }
      }
      return { files, bytes };
    };
    const visit = async (state: Awaited<ReturnType<Inclusion["enter"]>>): Promise<void> => {
      const entries = await fs.readdir(path.join(root, state.path), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const isDirectory = entry.isDirectory();
        const child = inclusion.child(state, entry.name);
        const decided = inclusion.classify(state, child, isDirectory);
        if (decided.decision !== "excluded") {
          if (isDirectory) await visit(await inclusion.enter(state, child, decided));
          continue;
        }
        const reason = decided.reason;
        if (!reason || reason.kind === "checkout-git" || reason.kind === "temporary") continue;
        // An untracked path in an ignored directory that holds tracked files
        // is excluded by that directory's rule: it is named once.
        const at = within(reason.path, directory) && reason.path !== directory ? reason.path : child.path;
        const relative = at.slice(directory.length + 1);
        const group = groups.get(relative) ?? { path: relative, directory: at !== child.path || isDirectory, files: 0, bytes: 0,
          reason: reason.kind === "ignored" || reason.kind === "submodule" || reason.kind === "gitfile" ? reason.kind : "other" as const };
        const absolute = path.join(root, child.path);
        const counted = isDirectory ? await measure(absolute) : { files: 1, bytes: (await fs.lstat(absolute).catch(() => null))?.size ?? 0 };
        group.files += counted.files;
        group.bytes += counted.bytes;
        groups.set(relative, group);
      }
    };
    await visit(start);
    return [...groups.values()].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  }
  /**
   * The blob id of `file` (workspace-relative) as the disk holds it now,
   * where this engine knows it without reading it: its stat cache's row,
   * verified and with the stat unchanged (ids in SHA-1, so only for a
   * repository in SHA-1, `format`), or for a file it has from its own Git
   * (over the file limit) its record of the index blob it wrote
   * or found there, while the file is as the record saw it (the
   * repository's own hash). Null otherwise. An inspection of the checkout
   * (its status or diff) builds its tree from these.
   */
  knownBlob(file: string, st: BigIntStats, format: "sha1" | "sha256"): string | null {
    if (this.lookFirst) return null;
    const row = format === "sha1" ? this.state.stat(file) : null;
    if (row?.verified && st.isFile() && asRecorded(st, row)) return row.id;
    const root = this.options.inclusion.checkoutOf(file);
    const gitDir = root ? this.installed.find((checkout) => checkout.root === root)?.gitDir : null;
    if (!root || !gitDir) return null;
    const record = this.providedRecords(root, gitDir)[file.slice(root.length + 1)];
    return record && !record.local && record.unlisted === undefined && sameAsRecord(record, st) ? record.blob : null;
  }
  /** The mode this worker's copy of the workspace has for `file`
   * (workspace-relative): null for a file it does not know. */
  async knownMode(file: string): Promise<FileMode | null> {
    const row = this.state.stat(file);
    if (row) return row.mode;
    const entry = await entryAt(this.objects, this.state.meta("oursRoot") ?? null, file);
    return entry && !isDirectoryMode(entry.mode) ? (entry.mode as FileMode) : null;
  }
  /** The files the base holds beneath a directory, relative to it: what the
   * workspace already synchronizes there (a checkout snapshot does not
   * measure them again). */
  async basePaths(directory: string): Promise<ReadonlySet<string>> {
    const base = this.state.base();
    const subtree = base ? await entryAt(this.objects, base.root, directory) : null;
    const paths = new Set<string>();
    if (subtree && isDirectoryMode(subtree.mode))
      for await (const file of listFiles(this.objects, subtree.id, directory)) paths.add(file.path.slice(directory.length + 1));
    return paths;
  }
  /**
   * `prepareBranch`'s carry: the source directory's tree as this worker's
   * disk holds it now, under the synchronization rules, with the checks
   * that stop a publication applied to what its base does not hold; its
   * objects the current snapshot lacks are uploaded. A refusal is definite
   * and carries its evidence: the caller can fix it. Until a snapshot holds
   * the carried tree as a checkout (the server's `createDirectory` used the
   * uploads), or CARRY_HOLD_MS passed, the worker publishes nothing: a
   * publication consumes the worker's uploads.
   */
  async prepareCarry(directory: string): Promise<{ tree: string; sequence: number }> {
    // With what others changed there while this worker didn't run.
    await this.turnOf(directory);
    return this.exclusive(async () => {
      await this.initialize();
      const S = await this.readSnapshot(this.state.base() ?? EMPTY_BASE);
      const base = this.state.base() ?? EMPTY_BASE;
      await this.fetchSnapshot(S, base);
      const keep = (path: string) => !!S.checkouts[path];
      // One that only may turn out to be leaving is read as it is, and so is
      // one that wasn't looked at since the start.
      const isRead = (this.leaving.mayBe(directory) || this.notLookedAt.has(directory)) && ![...this.options.host.frozen(), ...this.freezes.keys()].includes(directory);
      const ours = await this.readDisk({
        caseInsensitive: this.options.caseInsensitive,
        store: this.objects, workspaceRoot: this.options.workspaceRoot, previous: this.state.meta("oursRoot") ?? base.root, base: base.root,
        stat: (file) => this.state.stat(file), source: this.disk(), paths: [], scans: [directory],
        excluded: (file) => this.isMasked(file, isRead ? directory : undefined) || this.leftToOthers(file), keepEmpty: keep,
        modes: this.unseenModes(S.root, (await this.indexModeChanges([])).changed),
      });
      if (this.leaving.has(directory) || ours.leaving.has(directory)) throw checkoutLeaving(directory);
      this.written += ours.stats.size;
      const waiting = ours.held.map((file): RuleProblem => ({ code: "unsafe_file", path: file, rule: "can't be read while another program has it open", ...(this.scopeOf(file) ? { checkout: this.scopeOf(file) } : {}) }));
      const problems = [...ours.problems, ...waiting].filter((problem) => within(problem.path, directory) || within(directory, problem.path));
      if (problems.length) throw carryRefusal("unsafe_content", stopEvidence(ruleRefusals(problems)));
      const subtree = await entryAt(this.objects, ours.root, directory);
      const tree = subtree && isDirectoryMode(subtree.mode) ? subtree.id : EMPTY_TREE_ID;
      const files: Array<UnexplainedFile & { id: string; ino?: string; tracked: boolean }> = [];
      const departures: Departure[] = [];
      const before = await entryAt(this.objects, base.root, directory);
      await diffTrees(this.objects, before && isDirectoryMode(before.mode) ? before.id : null, tree, async (file, previous, next) => {
        const full = `${directory}/${file}`;
        // A file leaving its path in the directory: a move within it is no
        // new content (`moves.ts`).
        if (previous && next?.id !== previous.id) departures.push(this.departureOf(full, previous.id));
        if (previous || !next) return;
        const tracked = await this.options.inclusion.isTracked(full);
        files.push({ path: full, id: next.id, bytes: tracked ? 0 : (ours.files.get(full)?.size ?? ours.stats.get(full)?.size ?? (await this.objects.size(next.id))), scope: this.scopeOf(full), ino: ours.stats.get(full)?.ino ?? this.state.stat(full)?.ino, tracked });
      });
      const moved = pairMoves(pairingOrder(files, new Set(departures.flatMap((departure) => (departure.ino === undefined ? [] : [departure.ino])))), departures);
      const measure = await this.judgeContent(files.filter((file) => !file.tracked && !moved.has(file.path)), base.root);
      if (measure.refusal) throw carryRefusal("large_diff", stopEvidence([measure.refusal], measure.size));
      // The disk tree is what was just read; a cycle after the carry publishes it.
      await this.commit((tx) => {
        tx.setMeta("oursRoot", ours.root);
        for (const [file, row] of ours.stats) if (row) tx.putStat(row); else tx.deleteStat(file);
      });
      const theirs = S.root ? await entryAt(this.objects, S.root, directory) : null;
      // Names that differ only in case that this worker leaves to the others
      // are no opinion here: the carry takes the snapshot's version of them,
      // as a publication does, so the new branch holds both.
      const carried = await this.withShadowedFromSnapshot(tree, directory, S.root);
      await this.upload(carried, theirs && isDirectoryMode(theirs.mode) ? theirs.id : null);
      // The hold's deadline is the first prepareBranch's: a server preparing
      // again (its creation met object_missing) never extends it.
      const held = this.carryPending() ? this.carries.get(directory) : undefined;
      if (held) held.trees.add(carried);
      else this.carries.set(directory, { trees: new Set([carried]), until: performance.now() + CARRY_HOLD_MS });
      this.scheduleCarryDeadline();
      return { tree: carried, sequence: S.sequence };
    });
  }
  /** `tree` (the carried `directory`'s) with the snapshot's entries at the
   * shadowed names beneath it, and of the files a virus scanner keeps from here. */
  private async withShadowedFromSnapshot(tree: string, directory: string, snapshot: string | null): Promise<string> {
    const refused = [...this.refused].flatMap(([file, { gone }]) => (gone ? [file] : []));
    if (!snapshot || !(this.caseShadowed.size || refused.length)) return tree;
    const changes: Array<[string, PathEntry]> = [];
    for (const shadow of [...this.caseShadowed, ...refused].sort()) {
      if (!within(shadow, directory) || shadow === directory) continue;
      const entry = await entryAt(this.objects, snapshot, shadow);
      if (entry) changes.push([shadow.slice(directory.length + 1), entry]);
    }
    return changes.length ? editTree(this.objects, tree, changes) : tree;
  }
  /**
   * `recheck_workspace`: what would stop a publication now,
   * read-only, with its evidence; the state of the named paths; and for each
   * recorded conflict, its base and theirs versions copied into the asking
   * session's artifacts (`artifacts/<session>/conflicts/<path>.base` and
   * `.theirs`), which are never synchronized. The answer keeps the shape the
   * remediation tools read (`publication_check`).
   *
   * It reads what a confirmation's cycle would: with a working
   * watcher, the paths it marked since the last cycle (looked at, not taken:
   * the confirmation takes them) and the subtrees it leaves unwatched; the
   * whole workspace only without one, or once events were lost. A full scan
   * of a large workspace took minutes, past the check's deadline. And it
   * makes of that what the cycle would (`mergeInScope`): what a new ignore
   * rule excludes is not counted, refused or listed. It also answers what
   * the workspace would hold with the publication
   * (`publication`: the snapshot's totals and what the merge changes in
   * them, files and links, bytes by path, as storage counts them; `changes`,
   * the paths the confirmation would publish, as it then answers them
   * (`publishedChanges`); and `unchanged`, whether this worker's files are as
   * its last cycle took them, which for a stopped worker is the publication
   * storage refused), and the stop's storage measurements, so a capacity
   * refusal is checked against the account's limits.
   */
  async recheck(input: { sessionId: string; paths: ReadonlyArray<{ path: string; hex?: string }> }) {
    return this.exclusive(async () => {
      await this.initialize();
      const S = await this.readSnapshot(this.state.base() ?? EMPTY_BASE);
      const base = this.state.base() ?? EMPTY_BASE;
      await this.fetchSnapshot(S, base);
      const theirs = S.root ?? EMPTY_TREE_ID;
      const keep = (path: string) => !!S.checkouts[path];
      // What a reset held until it ended counts here: a stopped worker has no
      // cycle that says so.
      for (const directory of this.thawed) this.masked.delete(directory);
      const masked = [...this.masked];
      const full = (this.watcher?.state().mode ?? "none") === "none" || this.fullScan;
      const waiting = full ? { paths: [], scans: [""] } : this.dirty.peekAll();
      // Checkouts the snapshot lists that this worker does not hold yet: the
      // confirmation's cycle takes them in and scans them (`reconcile`).
      const held = new Set(this.state.checkouts().map((row) => row.directory));
      const arriving = Object.keys(S.checkouts).filter((directory) => !held.has(directory) && !this.isMasked(directory));
      const scans = full ? [""] : [...waiting.scans, ...(this.watcher?.unwatchedRoots() ?? []), ...arriving];
      const started = performance.now();
      const previous = this.state.meta("oursRoot") ?? base.root;
      const indexModes = (await this.indexModeChanges(masked)).changed;
      const ours = await this.readDisk({
      caseInsensitive: this.options.caseInsensitive,
        store: this.objects, workspaceRoot: this.options.workspaceRoot, previous, base: base.root,
        stat: (file) => this.state.stat(file), source: this.disk(), paths: [...waiting.paths, ...this.missing.paths(), ...[...indexModes.values()].map((entry) => entry.path)], scans, excluded: (file) => this.isMasked(file) || this.isLocalKept(file) || this.leftToOthers(file), keepEmpty: keep,
        modes: this.unseenModes(S.root, indexModes),
        judge: (gone) => this.missing.foreseen(gone, previous),
      });
      const scanned = performance.now() - started;
      const merge = await this.mergeInScope({ S, base: base.root, ours: ours.root, theirs, masked, keepEmpty: keep });
      const measure = await this.measure(base.root, ours, merge.root, theirs, null);
      // A directory renamed by case only onto another worker's directory
      // stops the confirmation again until it is renamed back.
      const renamedOnto = await this.caseRenamedDirectories(S, theirs, base.root, ours.root);
      const taken = placesTaken(S, merge), conflicting = merge.conflicts.filter((conflict) => !taken.some((problem) => problem.path === conflict.path));
      const refusals = [
        ...ruleRefusals([...ours.problems, ...taken]),
        ...(measure.refusal ? [measure.refusal] : []),
        ...(renamedOnto.length ? [conflictRefusal(renamedOnto.map((file) => ({ path: file, kind: "case_directory" as const })), (file) => this.caseCollisionOf(file))] : []),
        ...(conflicting.length && !this.state.conflicts().length ? [conflictRefusal(conflicting, (file) => this.caseCollisionOf(file))] : []),
      ];
      const conflicts = this.state.conflicts();
      const withMarkers: string[] = [];
      for (const conflict of conflicts) {
        if (conflict.kind !== "text") continue;
        const bytes = await fs.readFile(path.join(this.options.workspaceRoot, conflict.path)).catch(() => null);
        if (bytes && hasConflictMarkers(bytes)) withMarkers.push(conflict.path);
      }
      const artifacts = conflicts.length ? await this.conflictArtifacts(input.sessionId, conflicts) : null;
      // A branch that got another name elsewhere: the confirmation moves its
      // folder first, and publishes what changed in it there.
      const names = new Map(Object.entries(S.checkouts).map(([directory, entry]) => [entry.branchId, directory]));
      const renamed = this.state.checkouts().flatMap((row) => {
        const to = names.get(row.branchId);
        return to !== undefined && to !== row.directory && !held.has(to) ? [{ from: row.directory, to }] : [];
      });
      const follow = async (root: string) => {
        const edits: Array<[string, PathEntry | null]> = [];
        for (const { from, to } of renamed) edits.push([from, null], [to, await entryAt(this.objects, root, from)]);
        return editTree(this.objects, root, edits, keep);
      };
      const planned = renamed.length ? await this.mergeInScope({ S, base: await follow(base.root), ours: await follow(ours.root), theirs, masked, keepEmpty: keep }) : merge;
      const onDisk = (file: string) => {
        const moving = renamed.find(({ to }) => within(file, to));
        return moving ? `${moving.from}${file.slice(moving.to.length)}` : file;
      };
      const changes = await this.publishedChanges(planned.against, planned.root, PLANNED_CHANGES_MAX, onDisk);
      const stop = this.state.stop();
      const storageDetail = stop?.evidence?.refusals.find((refusal) => refusal.storageDetail)?.storageDetail;
      return {
        type: "publication_check" as const,
        checkedAt: new Date().toISOString(),
        engine: "snapshots" as const,
        publishedHead: null,
        baseSequence: base.sequence,
        currentSequence: S.sequence,
        unpublished: ours.root !== base.root,
        blocked: stop ? { code: stop.code, message: stop.message.slice(0, 600), ...(storageDetail ? { storageDetail } : {}) } : null,
        refusals,
        size: { ...measure.size, largest: measure.groups.slice(0, 20).map(groupEvidence) },
        publication: { ...(await this.publicationTotals(S, planned.against, planned.root)), unchanged: ours.root === previous, changes: { total: changes.total, paths: changes.changes } },
        scan: { scope: full ? ("workspace" as const) : ("changes" as const), seconds: Math.round(scanned / 100) / 10, ...(full ? {} : { paths: waiting.paths.length, directories: scans.length }) },
        conflict: conflicts.length ? { total: conflicts.length, paths: conflicts.slice(0, 50).map((conflict) => conflict.path), withMarkers: withMarkers.slice(0, 50) } : null,
        ...(artifacts ? { conflictArtifacts: artifacts } : {}),
        paths: await this.pathStates(input.paths, ours.root, theirs, new Set([...merge.scope.drop, ...merge.scope.remove.keys()])),
      };
    });
  }
  /** What the workspace would hold with a publication of `merged` onto the
   * snapshot `S` (its tree `theirs`): the snapshot's totals and what the
   * merge changes in them. Files and links count as files, and their bytes
   * by path, as storage counts them for its limits. */
  private async publicationTotals(S: WorkspaceSnapshot, theirs: string, merged: string): Promise<{ files: number; bytes: number }> {
    let files = S.files, bytes = S.bytes;
    const size = (id: string) => this.objects.size(id).catch(() => 0);
    await diffTrees(this.objects, theirs, merged, async (_file, before, after) => {
      if (before) {
        files--;
        bytes -= await size(before.id);
      }
      if (after) {
        files++;
        bytes += await size(after.id);
      }
    });
    return { files: Math.max(0, files), bytes: Math.max(0, bytes) };
  }
  /** Copies each conflict's base and theirs versions beneath the session's
   * artifacts (never synchronized), for the remediation agent to compare. */
  private async conflictArtifacts(sessionId: string, conflicts: readonly ConflictRow[]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(sessionId)) return null;
    const directory = path.join(this.options.workspaceRoot, "artifacts", sessionId, "conflicts");
    const written: Array<{ path: string; base: string | null; theirs: string | null }> = [];
    for (const conflict of conflicts.slice(0, 200)) {
      const copy = async (entry: ConflictRow["base"], suffix: string) => {
        if (!entry || isDirectoryMode(entry.mode)) return null;
        const target = path.join(directory, ...conflict.path.split("/")) + suffix;
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        const copied = await this.objects.blobToFile(entry.id, target, { mode: 0o600, flag: "w" }).then(() => true, () => false);
        return copied ? `artifacts/${sessionId}/conflicts/${conflict.path}${suffix}` : null;
      };
      written.push({ path: conflict.path, base: await copy(conflict.base, ".base"), theirs: await copy(conflict.theirs, ".theirs") });
    }
    return { directory: `artifacts/${sessionId}/conflicts`, files: written };
  }
  /** What the workspace holds at each named path, for a remediation. A
   * directory group of the evidence comes back as it was recorded, with its
   * trailing slash ("build/"): it names the directory; "./" names the
   * workspace root (a directory-limit stop there). `files`: how many of a
   * directory this worker synchronizes after a publication, so without what
   * the publication takes out of its scope (`leaving`); when that is none,
   * `ignoredWithin` says that ignore rules leave out what is in it. */
  private async pathStates(entries: ReadonlyArray<{ path: string; hex?: string }>, oursRoot: string, theirs: string, leaving: ReadonlySet<string>) {
    const states = [];
    for (const { path: named } of entries.slice(0, 50)) {
      const file = named === "./" ? "" : named.length > 1 && named.endsWith("/") ? named.slice(0, -1) : named;
      if (file !== "" && workspacePathViolation(file)) {
        states.push({ path: named, invalid: "not a workspace-relative path" });
        continue;
      }
      const stat = await fs.lstat(path.join(this.options.workspaceRoot, file)).catch(() => null);
      const held = await entryAt(this.objects, oursRoot, file);
      const published = await entryAt(this.objects, theirs, file);
      const count = async (entry: PathEntry | null) => {
        if (!entry) return 0;
        if (!isDirectoryMode(entry.mode)) return 1;
        let total = 0;
        for await (const inner of listFiles(this.objects, entry.id, file)) if (entry !== held || !leaving.has(inner.path)) total++;
        return total;
      };
      const exclusion = stat && file ? await this.options.inclusion.excludedBy(file, stat.isDirectory()) : null;
      const files = stat?.isDirectory() ? await count(held) : null;
      const checkout = file ? this.options.inclusion.checkoutOf(file) : null;
      states.push({
        path: named,
        exists: !!stat,
        ...(stat ? { type: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other" } : {}),
        ...(stat?.isFile() ? { bytes: stat.size } : {}),
        ...(files !== null ? { files, ...(!files && file && !exclusion && (await this.ignoresWithin(file)) ? { ignoredWithin: true } : {}) } : {}),
        ignoredBy: exclusion?.kind === "ignored" ? { source: exclusion.rule.source, line: exclusion.rule.line, pattern: exclusion.rule.pattern } : null,
        ...(exclusion && exclusion.kind !== "ignored" ? { excluded: exclusion.kind } : {}),
        publishedEntries: await count(published),
        ...(checkout ? { checkout } : {}),
      });
    }
    return states;
  }

  // ---- What this disk can't hold (disk-rules.ts) ------------------------------

  /** Whether this worker leaves `file` to the others: another name of its case
   * group is the one this disk holds, or it can't hold the name at all. */
  private leftToOthers(file: string): boolean {
    return shadowedBy(this.caseShadowed, file) || unheldPath(this.rules, file);
  }
  /** The outermost paths of the snapshot and of this worker's disk tree that
   * this disk can't hold: no opinion from here on, as a shadowed name is. */
  private async updateUnheldNames(theirs: string, ours: string) {
    if (!this.rules.holdsName) return;
    if (!this.options.caseInsensitive) this.caseShadowed = new Set();
    this.unheldNames = [...new Set([...(await unheldPaths(this.objects, theirs, this.rules, this.unheldMemo)), ...(await unheldPaths(this.objects, ours, this.rules, this.unheldMemo))])].sort();
    for (const file of this.unheldNames) this.caseShadowed.add(file);
    const unsaid = this.unheldNames.filter((file) => !this.unheldSaid.has(file));
    for (const file of unsaid) this.unheldSaid.add(file);
    if (unsaid.length) this.log(`names Windows can't hold stay with the other workers: ${unsaid.slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${unsaid.length > 5 ? `, … (${unsaid.length})` : ""}`);
  }
  private unheldNames: string[] = [];
  /** Those the log named already. */
  private readonly unheldSaid = new Set<string>();
  private readonly unheldMemo = new Map<string, readonly string[]>();

  /** Where the disk keeps no executable bit: the files whose mode changed in
   * their checkouts' indexes since the last saved cycle, by key
   * (`Inclusion.pathKey`), and what to record of the indexes once those files
   * were looked at (null: nothing). An index first looked at changes nothing,
   * also one of a checkout installed anew: the snapshot has its files' modes.
   * Neither does what a history step of the worker's own made of a mode
   * (`noteModeStep`): the snapshot brings that too, as it brings the files. An
   * index that is not read keeps what was known of it, as a masked checkout's
   * does; so does a file the cycle could not settle (`unsettled`: it, or a
   * directory above it), whose mode the next cycle takes. */
  private async indexModeChanges(masked: readonly string[]): Promise<{ changed: ReadonlyMap<string, IndexMode>; save: ((unsettled: readonly string[]) => string) | null }> {
    const changed = new Map<string, IndexMode>();
    if (this.rules.executableBit) return { changed, save: null };
    const inclusion = this.options.inclusion;
    const roots = inclusion.checkoutRoots().sort(), isMasked = (root: string) => masked.some((directory) => within(root, directory));
    for (const root of roots) if (!isMasked(root)) await inclusion.ensureLoaded(root);
    // From here on nothing waits: the indexes as they were read, and the
    // records of the steps that may have moved them.
    const known = this.metaRecord<KnownIndexModes>("indexModes"), steps = this.metaRecord<IndexModeStep>("indexModeSteps");
    const next: Record<string, KnownIndexModes> = {}, baselines = new Map<string, Record<string, FileMode>>();
    for (const root of roots) {
      const last = known[root], step = last?.step === steps[root]?.id ? undefined : steps[root];
      const modes = isMasked(root) ? undefined : inclusion.modesOf(root), gitDir = inclusion.gitDirOf(root);
      if (!modes || !gitDir) {
        if (last) next[root] = last;
        continue;
      }
      // A step's record is needed until an index was looked at that it can't
      // have moved since.
      const over = !!step?.done && inclusion.indexLoadOf(root) > (this.modeStepsEnded.get(step.id) ?? 0);
      next[root] = { gitDir, step: over ? step.id : last?.step, modes: Object.fromEntries([...modes.values()].map((entry): [string, FileMode] => [entry.path, entry.mode]).sort(([left], [right]) => (left < right ? -1 : 1))) };
      if (last?.gitDir !== gitDir || step?.modes === null) continue;
      const before = { ...last.modes };
      for (const [file, given] of Object.entries(step?.modes ?? {})) {
        const mode = modes.get(inclusion.pathKey(file))?.mode ?? null;
        if (!given.includes(mode)) continue;
        if (mode) before[file] = mode;
        else delete before[file];
      }
      baselines.set(root, before);
      for (const [key, entry] of modes) if (before[entry.path] !== entry.mode) changed.set(key, entry);
      // An ordinary file now, unless the index stopped listing it.
      for (const file of Object.keys(before)) {
        const key = inclusion.pathKey(file);
        if (!modes.has(key) && inclusion.isTrackedLoaded(file) === true) changed.set(key, { path: file, mode: "100644" });
      }
    }
    return {
      changed,
      save: (unsettled) => {
        for (const { path: file } of changed.values()) {
          if (!unsettled.some((waiting) => within(file, waiting))) continue;
          const root = inclusion.checkoutOf(file) ?? "", before = baselines.get(root)?.[file];
          if (!next[root]) continue;
          if (before) next[root].modes[file] = before;
          else delete next[root].modes[file];
        }
        return JSON.stringify(next);
      },
    };
  }
  /** Where the disk keeps no executable bit: records what a history step of
   * the worker's own, from commit `from` to `to`, is about to make of the
   * modes in the index of the checkout at `root`. It counts wherever the index
   * has it, whether the step ran to its end or a crash cut it off. */
  private async noteModeStep(root: string, gitDir: string, from: string, to: string) {
    if (this.rules.executableBit) return;
    const modes = await modesBetween(path.join(this.options.workspaceRoot, root), gitDir, from, to);
    if (this.closed) return;
    const steps = this.metaRecord<IndexModeStep>("indexModeSteps");
    // With what earlier steps gave that no saved cycle took yet: a cycle may
    // have looked at the index between two of them.
    const given = steps[root] && steps[root].id !== this.metaRecord<KnownIndexModes>("indexModes")[root]?.step ? steps[root].modes : {};
    if (given) for (const [file, mode] of modes ?? []) given[`${root}/${file}`] = [...new Set([...(given[`${root}/${file}`] ?? []), mode])];
    steps[root] = { id: randomUUID(), done: false, modes: modes && given };
    this.saveModeSteps(steps);
  }
  /** That step is over: the next look at the index is the last that needs its record. */
  private endModeStep(root: string) {
    const steps = this.metaRecord<IndexModeStep>("indexModeSteps"), step = steps[root];
    if (!step || step.done) return;
    step.done = true;
    this.modeStepsEnded.set(step.id, this.options.inclusion.loadsBegun);
    this.options.inclusion.invalidateCheckout(root);
    this.saveModeSteps(steps);
  }
  /** The steps that ended while this engine ran, by the loads of indexes begun until then. */
  private readonly modeStepsEnded = new Map<string, number>();
  private saveModeSteps(steps: Record<string, IndexModeStep>) {
    const known = this.metaRecord<KnownIndexModes>("indexModes");
    const left = Object.fromEntries(Object.entries(steps).filter(([root, step]) => known[root]?.step !== step.id));
    for (const id of this.modeStepsEnded.keys()) if (!Object.values(left).some((step) => step.id === id)) this.modeStepsEnded.delete(id);
    this.state.transaction((tx) => tx.setMeta("indexModeSteps", Object.keys(left).length ? JSON.stringify(left) : null));
  }
  /** A record kept as JSON in the state's meta; empty where it can't be read. */
  private metaRecord<T>(key: string): Record<string, T> {
    try {
      const value = JSON.parse(this.state.meta(key) ?? "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }
  /** Where the disk keeps no executable bit: the mode of a file, from the
   * index where it changed there (`changed`), else the one this worker has for
   * it, else the snapshot's (`theirs`), else the one of the file moved there,
   * else its checkout's index's. */
  private unseenModes(theirs: string | null, changed: ReadonlyMap<string, IndexMode>): UnseenModes | undefined {
    if (this.rules.executableBit) return undefined;
    const inclusion = this.options.inclusion;
    return {
      of: async (entry, known) => {
        const own = changed.get(inclusion.pathKey(entry.path))?.mode ?? known;
        if (own) return own;
        const other = await entryAt(this.objects, theirs, entry.path);
        if (other && !isDirectoryMode(other.mode)) return other.mode as FileMode;
        return this.movedMode(entry) ?? inclusion.indexModeLoaded(entry.path) ?? "100644";
      },
      isIndexLink: (file, id) => inclusion.indexLinkLoaded(file) === id,
    };
  }
  /** The mode of an executable file or a link that a rename without Git took
   * to `entry`: the file is the same on disk (a rename keeps its identity, size
   * and modification time) as one this worker knows, or knew until lately under
   * its old path, whose deletion may have been synchronized first. */
  private movedMode(entry: DiskFile): FileMode | undefined {
    const ino = String(entry.ino), row = this.state.specialFile(ino) ?? this.departedModes.get(ino);
    return row && row.size === entry.size && row.mtime === String(entry.mtimeNs) ? row.mode : undefined;
  }
  private readonly departedModes = new Map<string, StatRow & { at: number }>();
  /** Files the state is about to forget: what they were, for `movedMode`. */
  private rememberDeparted(stats: ReadonlyMap<string, StatRow | null>) {
    if (this.rules.executableBit) return;
    const now = performance.now();
    for (const [ino, row] of this.departedModes) if (now - row.at > DEPARTURE_WINDOW_MS) this.departedModes.delete(ino);
    for (const [file, row] of stats) {
      const known = row ? null : this.state.stat(file);
      if (known && known.mode !== "100644" && this.departedModes.size < DEPARTURE_ENTRIES) this.departedModes.set(known.ino, { ...known, at: now });
    }
  }

  /** Windows: the files other programs have open, or a virus scanner blocks,
   * that this cycle could not read (`reads`), or not replace or delete
   * (`writes`). Every cycle tries them again; while there are some, one starts
   * for them after a while, less and less often. */
  private waitForHeld(reads: readonly string[], writes: readonly string[]) {
    this.heldReads = reads;
    this.held = [...new Set([...reads, ...writes])].sort();
    if (!this.held.length || this.closed) {
      if (this.heldTimer) clearTimeout(this.heldTimer);
      this.heldTimer = null;
      this.heldRetryMs = HELD_RETRY_MS;
      return;
    }
    if (this.heldTimer) return;
    if (this.heldRetryMs === HELD_RETRY_MS) this.log(`${this.held.length === 1 ? "a file" : `${this.held.length} files`} could not be synchronized yet, open in another program or blocked by a virus scanner, and tried again until it works: ${this.held.slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${this.held.length > 5 ? ", …" : ""}`);
    const wait = this.heldRetryMs;
    this.heldRetryMs = Math.min(wait * 2, HELD_RETRY_MAX_MS);
    this.heldTimer = setTimeout(() => {
      this.heldTimer = null;
      if (!this.closed && !this.isStopped()) this.trigger();
    }, wait);
    this.heldTimer.unref?.();
  }
  private held: string[] = [];
  private heldReads: readonly string[] = [];
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private heldRetryMs = HELD_RETRY_MS;

  // ---- Files a virus scanner keeps from this disk (scanner.ts) ----------------

  private readonly scanner: VirusScanner | null = null;
  /** Files of the snapshot whose content it refuses. `gone`: nothing is at
   * their path here, and they are no opinion: neither the base nor the disk
   * tree has them. Otherwise an earlier version is there, and stays. Kept in
   * the state too (meta `refusedFiles`), for the next start. */
  private refused: ReadonlyMap<string, { entry: FileEntry; gone: boolean }> = new Map();
  /** Files that some program here changed and the scanner refuses to have read
   * since. One that is gone after that was taken by it, whatever the content
   * it had before. */
  private blocked = new Set<string>();
  private scannerTimer: ReturnType<typeof setTimeout> | null = null;
  private savedRefused() {
    const saved = this.state.meta("refusedFiles"), refused = new Map<string, { entry: FileEntry; gone: boolean }>();
    if (!saved) return refused;
    for (const [file, mode, id, gone] of JSON.parse(saved) as Array<[string, FileMode, string, boolean]>) {
      refused.set(file, { entry: { mode, id }, gone });
      this.scanner!.refused(id);
    }
    this.waitForScanner(refused);
    return refused;
  }
  /** `buildOurs`, but what the scanner took from the disk still counts as there
   * (`taken`): nobody deleted it. */
  private async readDisk(input: OursInput): Promise<OursResult & { taken: ReadonlyMap<string, FileEntry> }> {
    const checkouts = { roots: new Set(this.options.inclusion.checkoutRoots()), listed: new Set(Object.keys(this.current?.checkouts ?? {})), withGit: this.withGit(), leaving: new Set(this.leaving.directories()), moving: new Set(this.waitingMoves.keys()) };
    const ours = await buildOurs({ ...input, checkouts }), taken = new Map<string, FileEntry>();
    if (!this.scanner) return { ...ours, taken };
    for (const row of ours.stats.values()) if (row) this.scanner.accepted(row.id);
    const took = await this.scanner.took(ours.changes, this.blocked), back = new Map<string, FileEntry>();
    for (const { path: file, before } of ours.changes) {
      if (!before || !(took.taken.has(file) || took.unknown.has(file))) continue;
      back.set(file, before);
      ours.stats.delete(file);
      if (took.taken.has(file)) taken.set(file, before);
    }
    if (!back.size) return { ...ours, taken };
    return { ...ours, taken, held: [...ours.held, ...took.unknown], root: await editTree(this.objects, ours.root, [...back], input.keepEmpty), changes: ours.changes.filter((change) => !back.has(change.path)) };
  }
  /** Before the disk is read: a file that the scanner keeps from here leaves
   * the base and the disk tree, so that the snapshot's version arrives as new
   * once it can. Where something is at its path again, somebody put it there:
   * a change of the version the scanner refused. Answers those paths. */
  private async leaveRefused(structure: CheckoutStructure, keep: (directory: string) => boolean, dropped: Set<string>): Promise<string[]> {
    const gone = new Set<string>(), back: Array<[string, FileEntry]> = [];
    for (const [file, refused] of this.refused) {
      if (!refused.gone) continue;
      if (await fs.lstat(path.join(this.options.workspaceRoot, file)).then(() => false, vanished)) gone.add(file);
      else if (!(await entryAt(this.objects, structure.base, file))) back.push([file, refused.entry]);
    }
    if (gone.size) {
      structure.base = await this.dropPaths(structure.base, gone, keep);
      structure.ours = await this.dropPaths(structure.ours, gone, keep, dropped);
    }
    if (back.length) {
      structure.base = await editTree(this.objects, structure.base, back, keep);
      structure.ours = await editTree(this.objects, structure.ours, back, keep);
    }
    return [...this.refused].flatMap(([file, refused]) => (refused.gone && !gone.has(file) ? [file] : []));
  }
  /** After the apply step: the files the scanner took, and those it refused.
   * Answers what the state keeps of them. */
  private noteRefused(taken: ReadonlyMap<string, FileEntry>, skipped: ApplyResult["skipped"]): string | null {
    const refused = new Map<string, { entry: FileEntry; gone: boolean }>();
    for (const [file, entry] of taken) refused.set(file, { entry, gone: true });
    for (const skip of skipped) if (skip.reason === "refused") refused.set(skip.path, { entry: skip.to, gone: skip.gone });
    const unsaid = [...refused.keys()].filter((file) => !this.refused.has(file)).sort();
    if (unsaid.length) this.log(`a virus scanner on this computer refuses ${unsaid.length === 1 ? "a file, which stays with the other workers and is" : `${unsaid.length} files, which stay with the other workers and are`} tried again later: ${unsaid.slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${unsaid.length > 5 ? ", …" : ""}`);
    this.refused = refused;
    this.waitForScanner(refused);
    // Those it took leave the base and the disk tree with the next cycle.
    if (taken.size) this.trigger();
    return refused.size ? JSON.stringify([...refused].map(([file, { entry, gone }]) => [file, entry.mode, entry.id, gone])) : null;
  }
  /** Starts a cycle when the first of them may be tried again. */
  private waitForScanner(refused: ReadonlyMap<string, { entry: FileEntry }>) {
    if (this.scannerTimer) clearTimeout(this.scannerTimer);
    this.scannerTimer = null;
    const wait = this.scanner?.nextTry(new Set([...refused.values()].map(({ entry }) => entry.id))) ?? null;
    if (wait === null || this.closed) return;
    this.scannerTimer = setTimeout(() => {
      this.scannerTimer = null;
      if (!this.closed && !this.isStopped()) this.trigger();
    }, wait + 100);
    this.scannerTimer.unref?.();
  }
  /** What waits for another program or the scanner, for status. */
  private heldReport() {
    return this.namesReport([...new Set([...this.held, ...this.refused.keys()])].sort());
  }
  /** Whether ignore rules leave out something in `directory`, which they do
   * not name itself: the first such entry found. */
  private async ignoresWithin(directory: string): Promise<boolean> {
    const pending = [directory];
    for (let seen = 0; pending.length; ) {
      const current = pending.shift()!;
      for (const entry of await fs.readdir(path.join(this.options.workspaceRoot, current), { withFileTypes: true }).catch(() => [])) {
        if (++seen > IGNORES_WITHIN_MAX) return false;
        const file = `${current}/${entry.name}`;
        if (workspacePathViolation(file)) continue;
        const reason = await this.options.inclusion.excludedBy(file, entry.isDirectory());
        if (reason?.kind === "ignored") return true;
        if (!reason && entry.isDirectory()) pending.push(file);
      }
    }
    return false;
  }

  // ---- Names that differ only in case (case-collisions.ts) -------------------

  /** On a case-insensitive file system: which names of the snapshot and of
   * this worker's disk tree fold alike, and which of each group this worker
   * materializes; the others are no opinion (`caseShadowed`). */
  private async updateCaseShadows(theirs: string, ours: string, restores: ReadonlyMap<string, { held: string; path: string }> = new Map()) {
    if (!this.options.caseInsensitive) return;
    const groups = await caseGroups(this.objects, theirs, ours, this.caseMemo);
    const decided = groups.length
      ? await caseShadows(this.options.workspaceRoot, groups, this.objects, ours, new Map([...restores].map(([key, restore]) => [key, restore.held])))
      : { groups: [], shadowed: new Set<string>() };
    // A renamed name deleted during its stop is no opinion also where
    // its group is gone (the other name deleted meanwhile).
    for (const restore of restores.values()) decided.shadowed.add(restore.path);
    const before = JSON.stringify(this.caseGroupsDecided);
    this.caseShadowed = decided.shadowed;
    this.caseGroupsDecided = decided.groups;
    if (JSON.stringify(decided.groups) !== before && decided.groups.length)
      this.log(`names that differ only in case cannot coexist on this file system: ${decided.groups.slice(0, 5).map((group) => `${JSON.stringify(group.directory || ".")}: ${group.names.map((name) => JSON.stringify(name)).join(", ")} (${group.held ? `holds ${JSON.stringify(group.held)}` : "none yet"})`).join("; ")}${decided.groups.length > 5 ? "; …" : ""}`);
  }
  private caseShadowed = new Set<string>();
  private caseGroupsDecided: CaseShadows["groups"] = [];
  private readonly caseMemo = new Map<string, CaseGroup[]>();
  /** The disk's listings of directories this cycle looked at (read once per
   * cycle: `updateCaseShadows` clears them), and the names the disk spells
   * otherwise than a path of the snapshot or of the disk tree. */
  private readonly diskListings = new Map<string, Promise<{ names: Set<string>; folded: Map<string, string> } | null>>();
  private readonly diskCollisions = new Map<string, CaseShadows["groups"][number]>();
  /** On a case-insensitive file system: whether a name of `file`'s path is
   * spelled otherwise on disk (another spelling of it is there, not this
   * one), as an entry this worker does not synchronize can be (a directory
   * holding only ignored files). Writing `file` would go into the other
   * spelling's entry, so it is no opinion here like a shadowed name,
   * and listed with the case collisions; it is merged again each cycle and
   * written once the disk no longer holds the other spelling. */
  private async spelledOtherwise(file: string): Promise<boolean> {
    if (!this.options.caseInsensitive || !file) return false;
    let directory = "";
    for (const name of file.split("/")) {
      let listing = this.diskListings.get(directory);
      if (!listing) {
        const read = fs.readdir(path.join(this.options.workspaceRoot, directory)).then((names) => ({ names: new Set(names), folded: new Map(names.map((entry) => [foldName(entry), entry] as const)) }), () => null);
        this.diskListings.set(directory, (listing = read));
      }
      const names = await listing;
      if (!names) return false;
      if (!names.names.has(name)) {
        const disk = names.folded.get(foldName(name));
        if (disk === undefined) return false;
        const key = `${directory}\0${foldName(name)}`;
        if (!this.diskCollisions.has(key) && this.diskCollisions.size < 50) this.diskCollisions.set(key, { directory, names: [disk, name].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))), theirs: [name], held: disk });
        return true;
      }
      directory = directory ? `${directory}/${name}` : name;
    }
    return false;
  }
  /** A conflict at `file` from a case-only rename here onto another name of
   * its group (one another worker holds): the group's paths and the one this
   * worker held before (`renamedFrom`), for the stop's evidence; else null. */
  private caseCollisionOf(file: string): { names: string[]; held: string } | null {
    if (!this.caseGroupsDecided.length) return null;
    const directory = parentOf(file);
    const name = file.slice(file.lastIndexOf("/") + 1);
    const group = this.caseGroupsDecided.find((candidate) => candidate.directory === directory && foldName(candidate.names[0]!) === foldName(name));
    if (!group?.renamedFrom || group.renamedFrom === name) return null;
    const join = (entry: string) => (directory ? `${directory}/${entry}` : entry);
    const names = [...new Set([...group.names, name])].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))).slice(0, 20);
    return { names: names.map(join), held: join(group.renamedFrom) };
  }
  /** `root` without the shadowed names it holds (`dropped`: the files that
   * leave it, for the stat cache). */
  private async dropShadowed(root: string, keep: (directory: string) => boolean, dropped?: Set<string>): Promise<string> {
    // Not a checkout that waits there to get the new name: it takes no part,
    // and what changed meanwhile is told by what the state has of it.
    const waiting = this.state.checkouts().map(({ directory }) => directory).filter((directory) => this.isMasked(directory) && shadowedBy(this.caseShadowed, directory)), paths = new Set<string>();
    const dropIn = async (at: string): Promise<void> => {
      if (!waiting.some((directory) => within(directory, at))) return void paths.add(at);
      const entry = waiting.includes(at) ? null : await entryAt(this.objects, root, at);
      if (entry && isDirectoryMode(entry.mode)) for (const { name } of await this.objects.tree(entry.id)) await dropIn(joinPath(at, name));
    };
    for (const shadow of this.caseShadowed) await dropIn(shadow);
    return this.dropPaths(root, paths, keep, dropped, true);
  }
  /** `root` without `paths` (`dropped`: the files that leave it). */
  private async dropPaths(root: string, paths: ReadonlySet<string>, keep: (directory: string) => boolean, dropped?: Set<string>, logShadows = false): Promise<string> {
    const changes: Array<[string, null]> = [];
    for (const shadow of paths) {
      const entry = await entryAt(this.objects, root, shadow);
      if (!entry) continue;
      changes.push([shadow, null]);
      if (!dropped) continue;
      if (isDirectoryMode(entry.mode)) for await (const file of listFiles(this.objects, entry.id, shadow)) dropped.add(file.path);
      else dropped.add(shadow);
    }
    const shadows = logShadows ? changes.filter(([file]) => !unheldPath(this.rules, file)) : [];
    if (shadows.length) this.log(`names that differ only in case: ${shadows.slice(0, 5).map(([file]) => JSON.stringify(file)).join(", ")}${shadows.length > 5 ? ", …" : ""} left to the other workers again (never published from here)`);
    return changes.length ? editTree(this.objects, root, changes, keep) : root;
  }
  /**
   * At a remediation's confirmation: the case-only renames here onto
   * another worker's name (a file's conflict, or a directory's) that the
   * user resolved by deleting the renamed file or directory, its directory
   * holding no name of the group. That deletion is no opinion, so nothing
   * of it is published and the other worker's file or directory stays
   * everywhere, and this worker gets its own back under the name it held,
   * as the snapshot holds it. To delete its own, the user deletes it again
   * once the stop resolved. By `directory\0folded name`: that name and the
   * renamed path, from the stop's case collisions (`stopCaseCollisions`).
   * Under a stop of any kind: a confirmation that stopped again on another
   * kind (unsafe content, a large diff) carries them into its stop, and the
   * file may be deleted only then.
   */
  private async caseRestores(): Promise<Map<string, { held: string; path: string }>> {
    const restores = new Map<string, { held: string; path: string }>();
    if (!this.options.caseInsensitive) return restores;
    const stop = this.state.stop();
    if (!stop) return restores;
    for (const entry of this.stopCaseCollisions(stop)) {
      const held = entry.held;
      const directory = parentOf(entry.path);
      if (parentOf(held) !== directory) continue;
      const name = entry.path.slice(entry.path.lastIndexOf("/") + 1);
      const listed = (await fs.readdir(path.join(this.options.workspaceRoot, directory)).catch(() => null)) ?? [];
      if (listed.some((other) => foldName(other) === foldName(name))) continue;
      restores.set(`${directory}\0${foldName(name)}`, { held: held.slice(held.lastIndexOf("/") + 1), path: entry.path });
    }
    return restores;
  }
  /** The case collisions of `paths` (`caseCollisionOf`), for a stop's list. */
  private caseCollisionsOf(paths: readonly string[]): Array<{ path: string; held: string }> {
    return paths.flatMap((file) => {
      const collision = this.caseCollisionOf(file);
      return collision ? [{ path: file, held: collision.held }] : [];
    });
  }
  /** The case collisions recorded with `stop`, every one (meta
   * `stopCaseCollisions`, written by `stopFor` with that stop's attempt id),
   * and those its evidence names. */
  private stopCaseCollisions(stop: StopRow): Array<{ path: string; held: string }> {
    const found = new Map<string, { path: string; held: string }>();
    try {
      const value = JSON.parse(this.state.meta("stopCaseCollisions") ?? "null");
      if (value?.attemptId === stop.attemptId && Array.isArray(value.entries))
        for (const entry of value.entries) if (typeof entry?.path === "string" && typeof entry?.held === "string") found.set(entry.path, { path: entry.path, held: entry.held });
    } catch {
      // None kept.
    }
    for (const refusal of stop.evidence?.refusals ?? [])
      for (const entry of refusal.paths ?? []) if (entry.caseCollision?.held) found.set(entry.path, { path: entry.path, held: entry.caseCollision.held });
    return [...found.values()];
  }
  /**
   * The safety net of `caseRestores` at a confirmation: a conflicted file
   * of a case-only rename here that is gone from disk (its directory holds
   * no name of its group) while the stop's case collisions do not name it
   * refuses the confirmation, which would publish its deletion and so
   * delete the other worker's file everywhere. Such a file is told by what
   * the stop saved: this worker's disk tree holds it, and the base another
   * name of its group that the disk tree lacks (the name it was renamed
   * from). The conflict rows are checked under a stop of any kind that
   * still has them.
   */
  private async assertCaseRestorable() {
    if (!this.options.caseInsensitive) return;
    const stop = this.state.stop();
    if (!stop) return;
    const base = this.state.base()?.root, ours = this.state.meta("oursRoot");
    if (!base || !ours) return;
    const listed = new Set(this.stopCaseCollisions(stop).map((entry) => `${parentOf(entry.path)}\0${foldName(entry.path.slice(entry.path.lastIndexOf("/") + 1))}`));
    const gone: string[] = [];
    for (const conflict of this.state.conflicts()) {
      const directory = parentOf(conflict.path);
      const name = conflict.path.slice(conflict.path.lastIndexOf("/") + 1);
      if (listed.has(`${directory}\0${foldName(name)}`)) continue;
      const disk = (await fs.readdir(path.join(this.options.workspaceRoot, directory)).catch(() => null)) ?? [];
      if (disk.some((other) => foldName(other) === foldName(name)) || !(await entryAt(this.objects, ours, conflict.path))) continue;
      const [inBase, inOurs] = await Promise.all([this.namesAt(base, directory), this.namesAt(ours, directory)]);
      if (inBase.some((other) => other !== name && foldName(other) === foldName(name) && !inOurs.includes(other))) gone.push(conflict.path);
    }
    if (!gone.length) return;
    const refusal: PublicationRefusal = {
      code: "sync_conflict",
      rule: "Files of a case-only rename's conflict are gone from disk, and this worker cannot tell their deletion from one of the other worker's files: give each its name back (the name this worker held), then confirm again",
      paths: gone.slice(0, 50).map((file) => ({ path: file, rule: "gone from disk; its deletion would delete the other worker's file everywhere" })),
      omitted: Math.max(0, gone.length - 50),
    };
    throw Object.assign(new WorkspaceError("sync_conflict", `${gone.length} file${gone.length === 1 ? "" : "s"} of a case-only rename's conflict ${gone.length === 1 ? "is" : "are"} gone from disk and the stop does not list ${gone.length === 1 ? "it" : "them"}: ${gone.slice(0, 3).map((file) => JSON.stringify(file)).join(", ")}`, true), { evidence: stopEvidence([refusal]) });
  }
  /** The names of `directory` in the tree `root` (none where it holds no
   * such directory). */
  private async namesAt(root: string, directory: string): Promise<string[]> {
    const id = directory ? await entryAt(this.objects, root, directory).then((entry) => (entry && isDirectoryMode(entry.mode) ? entry.id : null)) : root;
    if (!id) return [];
    return (await this.objects.tree(id).catch(() => [])).map((item) => item.name);
  }
  /** The held names of case groups that this worker renamed by case only
   * onto a directory the snapshot holds and it has no version of (`base`,
   * the cycle's, lacks it: the name was no opinion here), where the two
   * directories differ. A file renamed so meets the other
   * worker's file in the merge (an add/add conflict); two directories would
   * merge silently. Not a project's folder that got the letters the server has
   * for its branches now: each of them is merged by itself. */
  private async caseRenamedDirectories(S: WorkspaceSnapshot, theirs: string, base: string, ours: string): Promise<string[]> {
    const found: string[] = [], listed = new Map(Object.entries(S.checkouts).map(([directory, { branchId }]) => [branchId, directory]));
    for (const group of this.caseGroupsDecided) {
      if (!group.renamedFrom || !group.held || group.held === group.renamedFrom) continue;
      const file = joinPath(group.directory, group.held), from = joinPath(group.directory, group.renamedFrom);
      const inside = this.state.checkouts().filter(({ directory }) => within(directory, from));
      if (inside.length && inside.every(({ directory, branchId }) => directory !== from && within(listed.get(branchId) ?? "", file))) continue;
      const [mine, other, known] = await Promise.all([entryAt(this.objects, ours, file), entryAt(this.objects, theirs, file), entryAt(this.objects, base, file)]);
      if (mine && other && !known && isDirectoryMode(mine.mode) && isDirectoryMode(other.mode) && mine.id !== other.id) found.push(file);
    }
    return found.sort();
  }
  /** `row` with the version the base held before this cycle (`before`) of
   * each renamed-from name, for a stop's save: the name a case-only rename
   * here onto another worker's name left (no opinion now), so renaming it
   * back merges as before the rename. This cycle's renames (`renamedFrom`),
   * and the ones an earlier stop kept: a name no opinion here that the base
   * holds and the disk tree did not. Every stop keeps it until one
   * resolves, so the safety net tells the rename under a later stop too;
   * each cycle drops it from the base again while it is no opinion. A
   * deletion `caseRestores` restores is not one: the disk tree held the
   * renamed name. */
  private async withShadowedBases(row: BaseRow, before: { base: string; ours: string }, keep: (directory: string) => boolean): Promise<BaseRow> {
    const renamedFrom = new Set(this.caseGroupsDecided.filter((group) => group.renamedFrom && group.held !== group.renamedFrom).map((group) => (group.directory ? `${group.directory}/${group.renamedFrom}` : group.renamedFrom!)));
    const changes: Array<[string, PathEntry]> = [];
    for (const file of this.caseShadowed) {
      const entry = await entryAt(this.objects, before.base, file);
      if (!entry || (!renamedFrom.has(file) && (await entryAt(this.objects, before.ours, file)))) continue;
      if (!sameEntry(entry, await entryAt(this.objects, row.root, file))) changes.push([file, entry]);
    }
    return changes.length ? { ...row, root: await editTree(this.objects, row.root, changes, keep) } : row;
  }
  /**
   * A stop's save from before the merge was saved (unsafe content, a large
   * diff, a directory renamed by case only onto another worker's), with
   * this cycle's case-only renames on this case-insensitive disk left
   * unrecorded: the base and the disk tree keep both names of each rename
   * as they were before the cycle (`base`, `ours`: the old name's version,
   * nothing at the new one), and no stat row of theirs is written. So the
   * next cycle sees the rename again, as this one did. Recorded as done, a
   * rename onto another worker's name would make its conflict at the next
   * confirmation look like any other (no case evidence, no list entry, no
   * base kept for the renamed-from name), whose deletion deletes the other
   * worker's file everywhere; a directory renamed so would merge into the
   * other one without its stop; and a plain case-only rename would leave
   * its old name no opinion, both names in the snapshot.
   */
  private async keepingCaseRenames(save: SaveInput, base: string, ours: string, keep: (directory: string) => boolean): Promise<SaveInput> {
    if (!this.options.caseInsensitive) return save;
    const renames = await caseRenames(this.objects, ours, save.ours);
    if (!renames.length) return save;
    const files = renames.flatMap((rename) => [rename.from, rename.to]);
    const entries = (root: string) => Promise.all(files.map(async (file): Promise<[string, PathEntry | null]> => [file, await entryAt(this.objects, root, file)]));
    const stats = new Map([...save.stats].filter(([file]) => !files.some((name) => within(file, name))));
    // Both names are read again by the next cycle, however this one came to
    // read them (a scan of the reconciliation's is not taken again).
    for (const file of files) this.dirty.mark(file, "scan", performance.now());
    this.log(`the case-only rename${renames.length === 1 ? "" : "s"} to ${renames.slice(0, 3).map((rename) => JSON.stringify(rename.to)).join(", ")}${renames.length > 3 ? ", …" : ""} ${renames.length === 1 ? "is" : "are"} not recorded: the stop came before ${renames.length === 1 ? "its" : "their"} merge`);
    return {
      ...save,
      ours: await editTree(this.objects, save.ours, await entries(ours), keep),
      ...(save.base ? { base: { ...save.base, root: await editTree(this.objects, save.base.root, await entries(base), keep) } } : {}),
      stats,
    };
  }
  /** For status: how many there are, and the first of them. */
  private namesReport(files: readonly string[]) {
    return { count: files.length, paths: files.slice(0, 20).map((file) => file.slice(0, 4096)) };
  }
  /** For status: each group, the name this worker holds and the others. */
  private caseCollisionReport() {
    const groups = [...this.caseGroupsDecided];
    for (const collision of this.diskCollisions.values()) if (!groups.some((group) => group.directory === collision.directory && group.names.some((name) => foldName(name) === foldName(collision.held!)))) groups.push(collision);
    return groups.slice(0, 50).map((group) => ({ directory: group.directory.slice(0, 4096), names: group.names.slice(0, 10).map((name) => name.slice(0, 255)), held: group.held?.slice(0, 255) ?? null }));
  }

  // ---- Files each worker has from its own Git (oversized.ts) ------------------

  /** Brings the files each worker has from its own Git (tracked files over
   * the file limit; on a worker whose Git does not run Git LFS, its Git LFS
   * pointers) in line with these checkouts' indexes: at start, after an
   * installation or a reset, and when a checkout's Git data changed (a
   * history step, a commit). Beside the cycles, never in one: the files it
   * writes are no opinion to them. */
  private requestOversized(roots: Iterable<string>) {
    for (const root of roots) this.oversizedDue.add(root);
    if (this.oversizedRun || this.closed || !this.oversizedDue.size) return;
    this.oversizedRun = this.scope.runInAsyncScope(async () => {
      while (this.oversizedDue.size && !this.closed) {
        const root = this.oversizedDue.values().next().value!;
        this.oversizedDue.delete(root);
        await this.gitProvidedStep(root).catch((error) => {
          const problem = error instanceof Error ? error.message : String(error);
          if (this.oversizedProblems.get(root) !== problem) this.log(`the files ${JSON.stringify(root)} has from its own Git were not brought in line with its index: ${loggedReason(problem)}`);
          this.oversizedProblems.set(root, problem);
        });
      }
    }).catch((error) => this.log(`the files the checkouts have from their own Git were not brought in line: ${error instanceof Error ? error.message : String(error)}`)).finally(() => {
      this.oversizedRun = null;
      if (this.oversizedDue.size) this.requestOversized([]);
    });
  }
  /** A checkout's Git data changed (an index write: a commit, a history
   * step, a `git status`): its step runs 5 s after the last change. */
  private requestOversizedSoon(root: string) {
    clearTimeout(this.oversizedTimers.get(root));
    const timer = setTimeout(() => {
      this.oversizedTimers.delete(root);
      this.requestOversized([root]);
    }, 5_000);
    timer.unref?.();
    this.oversizedTimers.set(root, timer);
  }
  private readonly oversizedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Each checkout's Git LFS files that hold their pointer because their
   * download failed for a reason that may pass, tried again a bounded
   * number of times
   * (`RESTORE_LIMITS.retryAttempts`), the wait doubling from `retryMs` to
   * `retryMaxMs`: `due` once the wait (till `at`) passed, so the next run
   * takes them. Kept in `state.sqlite` (meta `lfsRetries`). */
  private readonly lfsRetries = new Map<string, LfsRetry>();
  /** After a run whose downloads of `files` failed and are worth trying
   * again: the next attempt, or none once they all are used (the pointer
   * stays, as after an authentication failure). Answers its wait, or null. */
  private retryLfsDownloads(root: string, files: readonly string[]): number | null {
    const retry = this.lfsRetries.get(root) ?? { files: new Set<string>(), attempts: 0, due: false, at: 0, timer: null };
    for (const file of files) retry.files.add(file);
    if (retry.timer) clearTimeout(retry.timer);
    retry.timer = null;
    retry.due = false;
    if (retry.attempts >= RESTORE_LIMITS.retryAttempts) {
      this.lfsRetries.delete(root);
      this.saveLfsRetries();
      return null;
    }
    const delayMs = Math.min(RESTORE_LIMITS.retryMs * 2 ** retry.attempts, RESTORE_LIMITS.retryMaxMs);
    retry.attempts++;
    this.lfsRetries.set(root, retry);
    this.scheduleLfsRetry(root, retry, delayMs);
    this.saveLfsRetries();
    return delayMs;
  }
  /** The retry `retry` of `root`, due in `delayMs` (a run then). */
  private scheduleLfsRetry(root: string, retry: LfsRetry, delayMs: number) {
    if (retry.timer) clearTimeout(retry.timer);
    retry.timer = null;
    retry.due = false;
    retry.at = Date.now() + delayMs;
    if (this.closed) return;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      retry.due = true;
      this.requestOversized([root]);
    }, delayMs);
    retry.timer.unref?.();
  }
  /**
   * One checkout's files from Git (`oversized.ts`). Each file's record
   * (`state.sqlite`, meta `gitProvided`) holds the index blob this worker
   * wrote there or found there unchanged (Git said the file matches the
   * index), with the file's size, mtime and inode then. The engine writes
   * or deletes such a file only to carry out the authority's own history
   * step (`historyStepStarting`, `historyStepDone`: an index-only `read-tree -m`, which never
   * touches working files), as `git pull` would, and only where the copy
   * was clean before it; the user's own Git writes and deletes working
   * files itself:
   * - missing on disk: written from the index where this worker never had
   *   it, or where that step brought another version; one the user deleted
   *   otherwise stays deleted (`git status` and `git commit -a` see the
   *   deletion, also after a stage and an unstage);
   * - present and unchanged since its record, the index naming another
   *   blob: written from the index where that step changed it and the
   *   record named the blob the index held before the step; any other
   *   change of the index (the user's `git reset -- <path>`) leaves it;
   * - present without a record, or changed since: recorded once Git says it
   *   matches the index, otherwise left alone (this worker's own change);
   * - no longer listed by the index: deleted where that step deleted it
   *   and the copy was clean (as `git pull` deletes it), with the
   *   directories it empties; any other removal (`git rm --cached`, the
   *   user's own commit of one) keeps the copy as a local file nobody
   *   synchronizes (status lists it, it never stops anything), and so does
   *   a copy changed since, over the file limit; a missing one keeps its
   *   record (bounded) for an unstage. An installation or a reset forgets
   *   the records.
   * Each file is checked against what it was decided on again right before
   * Git writes it, also after its Git LFS download: one the
   * user changed meanwhile stays the user's. While Git writes, the files
   * are marked (meta `gitWriting`): a write cut off (the checkout's
   * deadline, a SIGTERM to the worker) leaves them as Git had got, and the
   * next run writes again those Git did not finish, missing or a strict
   * prefix of their version; at a deadline
   * the mark is narrowed to those right away.
   */
  private async gitProvidedStep(root: string) {
    const checkout = this.installed.find((candidate) => candidate.root === root);
    if (!checkout?.gitDir) {
      // Installed without its Git directory (its .git file missing): what
      // its Git listed last stays (it is part of the floor of `unknownLfs`)
      // until it is back.
      if (!checkout) {
        this.oversized.delete(root);
        this.lfsPointers.delete(root);
      }
      return;
    }
    const gitDir = checkout.gitDir;
    const cwd = path.join(this.options.workspaceRoot, root);
    const lfs = lfsSetup();
    const records = this.providedRecords(root, gitDir);
    // As loaded: a record this run leaves so takes what another writer
    // saved meanwhile (`refreshProvidedRecords`, before a history step).
    const loaded = new Map(Object.entries(records).map(([file, record]) => [file, { ...record }]));
    // What an earlier run was writing from Git when it was cut off
    // (`saveGitWriting`).
    const writing = this.gitWriting()[root] ?? null;
    const listing = await listIndex(cwd, gitDir, this.pointerCache, new Set([...Object.keys(records), ...(writing?.files ?? [])]));
    if (!listing) return;
    // A pointer-shaped blob counts as Git LFS content only where the
    // attributes name the lfs filter: tracked without Git LFS, it is the
    // file's own content and synchronizes as any file. (Git failing: it is
    // left to Git, as before.)
    if (listing.lfsOversized.size) {
      const named = (await lfsFiltered(cwd, gitDir, [...listing.lfsOversized])) ?? listing.lfsOversized;
      for (const file of [...listing.lfsOversized])
        if (!named.has(file)) {
          listing.lfsOversized.delete(file);
          listing.oversized.delete(file);
        }
    }
    // Its pointers, where this worker's Git does not run Git LFS (and the
    // attributes name the lfs filter, likewise). Git failing: judged as
    // while it fails for `isLfsPath`, so the pointers it last
    // knew stay its pointers, their records too.
    const provided = new Map(listing.oversized);
    const pointers = new Set<string>();
    if (!lfs && listing.pointers.size) {
      const candidates = [...listing.pointers.keys()];
      const named = (await lfsFiltered(cwd, gitDir, candidates)) ?? (await this.unknownLfs(root, candidates)) ?? new Set(candidates);
      for (const file of candidates)
        if (named.has(file)) {
          provided.set(file, listing.pointers.get(file)!);
          pointers.add(file);
        }
    }
    const stat = (file: string) => fs.lstat(path.join(cwd, file), { bigint: true }).catch((error: unknown) => {
      if (vanished(error)) return null;
      throw error;
    });
    // The authority's history steps since the last run: each path they
    // added, changed or deleted, with its index blob before the first one.
    const stepped = { ...(this.historyChanges()[root] ?? {}) };
    const byStep = (file: string) => Object.hasOwn(stepped, file);
    const cleanBefore = (file: string, record: ProvidedRecord) => byStep(file) && stepped[file] === record.blob;
    const write: string[] = [], verify: string[] = [], remove: string[] = [], forget: string[] = [];
    let kept = 0;
    // Files an earlier run was writing from Git when it was cut off (the
    // checkout's deadline, a SIGTERM to the worker), judged by what they
    // hold (`gitLeftover`): missing, or a strict
    // prefix of the index's version, is that write's, never the user's
    // change, so it is written again, with the stat it is decided on;
    // holding that version, Git finished it, and it is recorded as written;
    // anything else (as its record: Git never got to it; another content:
    // the user's) is judged as any file.
    const interrupted = new Map<string, BigIntStats | null>();
    if (writing) {
      const compare = this.leftoverComparer(cwd, gitDir, lfs);
      for (const file of writing.files) {
        const id = provided.get(file) ?? listing.ids.get(file);
        if (id === undefined) continue;
        const st = await stat(file);
        const left = await this.gitLeftover(file, id, records[file], listing.lfsOversized.has(file) || pointers.has(file), st, compare);
        if (left === "missing" || left === "cut") interrupted.set(file, st);
        else if (left === "finished" && st && provided.has(file)) records[file] = recordOf(id, st);
      }
    }
    for (const [file, id] of provided) {
      const st = await stat(file);
      const record = records[file];
      if (record) {
        delete record.unlisted;
        delete record.local;
      }
      if (interrupted.has(file)) write.push(file);
      else if (!st) {
        // Missing: `git pull` writes what its step added or changed over a
        // deleted file (nothing is lost); otherwise a deletion stays.
        if (!record || byStep(file)) write.push(file);
      } else if (record && sameAsRecord(record, st)) {
        if (record.blob !== id && cleanBefore(file, record)) write.push(file);
      } else verify.push(file);
    }
    for (const [file, record] of Object.entries(records)) {
      if (provided.has(file)) continue;
      const id = listing.ids.get(file);
      const st = await stat(file);
      if (id !== undefined) {
        // Still tracked, no longer from Git (shrunk under the limit, its
        // attribute changed, Git LFS runs here now): a new version a history
        // step brought replaces a clean copy, then the file synchronizes as
        // any other.
        if (interrupted.has(file) || (st && sameAsRecord(record, st) && record.blob !== id && cleanBefore(file, record))) write.push(file);
        forget.push(file);
      } else if (!st) {
        record.unlisted ??= Date.now();
        delete record.local;
      } else if (sameAsRecord(record, st) && cleanBefore(file, record)) remove.push(file);
      else if (sameAsRecord(record, st) || Number(st.size) > WORKSPACE_LIMITS.fileBytes) {
        if (!record.local) kept++;
        record.local = true;
        record.unlisted ??= Date.now();
      } else forget.push(file);
    }
    for (const file of interrupted.keys()) {
      if (!write.includes(file)) write.push(file);
      // Tracked, but no longer from Git: it synchronizes as any file then.
      if (!provided.has(file) && !forget.includes(file)) forget.push(file);
    }
    if (interrupted.size) this.log(`writing again ${interrupted.size} file${interrupted.size === 1 ? "" : "s"} of ${JSON.stringify(root)} from its own Git that an earlier write was cut off in (Git had not finished ${interrupted.size === 1 ? "it" : "them"}): ${[...interrupted.keys()].slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${interrupted.size > 5 ? ", …" : ""}`);
    // Each file again as it was decided, right before Git writes it: one
    // that appeared, or changed since its record (an interrupted write's
    // file: since it was decided on), meanwhile is left alone (as the
    // deletion below does).
    const writable = async (file: string) => {
      const st = await stat(file);
      if (!st) return true;
      if (interrupted.has(file)) {
        const seen = interrupted.get(file);
        return !!seen && sameStatOf(seen, st);
      }
      const record = records[file];
      return !!record && sameAsRecord(record, st);
    };
    const decided: string[] = [];
    for (const file of write) if (await writable(file)) decided.push(file);
    write.splice(0, write.length, ...decided);
    // A retry's turn: its files, holding their pointer since
    // their download failed, still as written and still the index's version.
    const retrying = this.lfsRetries.get(root);
    if (retrying) {
      for (const file of [...retrying.files]) {
        const st = await stat(file), record = records[file];
        if (!st || !record || !sameAsRecord(record, st) || record.blob !== provided.get(file) || !listing.lfsOversized.has(file) || !(await holdsLfsPointer(path.join(cwd, file), st))) retrying.files.delete(file);
        else if (retrying.due && !write.includes(file)) write.push(file);
      }
      if (!retrying.files.size) {
        if (retrying.timer) clearTimeout(retrying.timer);
        this.lfsRetries.delete(root);
      }
      this.saveLfsRetries();
    }
    if (write.length) {
      const lfsPaths = new Map<string, string>();
      if (lfs) for (const file of write) if (listing.lfsOversized.has(file)) lfsPaths.set(file, provided.get(file)!);
      const download = lfs && lfsPaths.size ? await downloadLfsContent(cwd, gitDir, write, lfsPaths, lfs) : { absent: [], retry: false, reason: null };
      // After a download of up to `RESTORE_LIMITS.fetchMs`, each file again:
      // one the user changed meanwhile is left alone, as `git pull` leaves a
      // local change.
      const changed: string[] = [];
      const still: string[] = [];
      for (const file of write) (await writable(file) ? still : changed).push(file);
      write.splice(0, write.length, ...still);
      if (changed.length)
        this.log(`left ${changed.length} file${changed.length === 1 ? "" : "s"} of ${JSON.stringify(root)} alone that changed while Git LFS downloaded ${changed.length === 1 ? "its" : "their"} new version (a local change, as git pull leaves it): ${changed.slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${changed.length > 5 ? ", …" : ""}`);
      const pointered = new Set(download.absent.filter((file) => still.includes(file)));
      if (write.length) {
        // Until Git is done, these files are the engine's write: a run cut
        // off meanwhile writes them again.
        this.saveGitWriting(root, write);
        try {
          await checkoutFromIndex(cwd, gitDir, write, lfs, lfsPaths, pointered);
        } catch (error) {
          // Cut off (its deadline): only what Git did not finish stays marked.
          await this.narrowGitWriting(root, gitDir, write, (file) => provided.get(file) ?? listing.ids.get(file), (file) => listing.lfsOversized.has(file) || pointers.has(file), (file) => provided.has(file), records, lfs).catch(() => undefined);
          throw error;
        }
      }
      this.saveGitWriting(root, null);
      // Downloaded now, or not worth another attempt: no retry left for them.
      const pending = this.lfsRetries.get(root);
      if (pending) {
        for (const file of write) if (!pointered.has(file) || !download.retry) pending.files.delete(file);
        if (!pending.files.size && !download.retry) {
          if (pending.timer) clearTimeout(pending.timer);
          this.lfsRetries.delete(root);
        }
        this.saveLfsRetries();
      }
      const counts = { oversized: write.filter((file) => listing.oversized.has(file)).length, pointers: write.filter((file) => pointers.has(file)).length };
      // Git LFS content that did not download: the file holds its pointer,
      // no opinion like any other.
      const undownloaded = write.filter((file) => pointered.has(file));
      if (write.length)
        this.log(
          `wrote ${write.length} file${write.length === 1 ? "" : "s"} of ${JSON.stringify(root)} from its own Git${counts.oversized ? ` (${counts.oversized} over the file limit${!lfs && write.some((file) => listing.lfsOversized.has(file)) ? ", Git LFS content as its pointer: this worker's Git does not run Git LFS" : ""})` : ""}${counts.pointers ? ` (${counts.pointers} Git LFS pointer${counts.pointers === 1 ? "" : "s"}: this worker's Git does not run Git LFS)` : ""}; never synchronized` +
            (undownloaded.length
              ? `; Git LFS did not download ${undownloaded.length === 1 ? "one of them" : `${undownloaded.length} of them`} (${download.reason ?? "its Git LFS server failed"}${download.retry ? "" : "; not tried again, it would fail the same way"}), so ${undownloaded.length === 1 ? "it holds its" : "they hold their"} pointer until git lfs pull in the checkout: ${undownloaded.slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${undownloaded.length > 5 ? ", …" : ""}`
              : ""),
        );
      if (download.retry && undownloaded.length) {
        const waitMs = this.retryLfsDownloads(root, undownloaded);
        const attempt = this.lfsRetries.get(root)?.attempts ?? RESTORE_LIMITS.retryAttempts;
        this.log(`the files ${JSON.stringify(root)} has from its own Git were not brought in line with its index: Git LFS did not download the content of ${undownloaded.length === 1 ? "one of them" : `${undownloaded.length} of them`}, which ${undownloaded.length === 1 ? "holds its" : "hold their"} pointer meanwhile; ${waitMs === null ? `no further attempt after ${RESTORE_LIMITS.retryAttempts} (git lfs pull in the checkout brings the content)` : `tried again in ${Math.max(1, Math.round(waitMs / 1000))} s (retry ${attempt} of ${RESTORE_LIMITS.retryAttempts})`}`);
      }
      for (const file of write) {
        const st = await stat(file);
        const id = provided.get(file) ?? listing.ids.get(file);
        if (st && id) records[file] = recordOf(id, st);
      }
    } else if (writing) this.saveGitWriting(root, null);
    if (verify.length) {
      // The stat taken before Git compares (it compares stat data, never
      // hashes): a write landing meanwhile is never recorded as Git's copy.
      const seen = new Map<string, BigIntStats | null>();
      for (const file of verify) seen.set(file, await stat(file));
      const modified = await modifiedOf(cwd, gitDir, verify, lfs);
      if (modified)
        for (const file of verify) {
          if (modified.has(file)) continue;
          const before = seen.get(file), after = await stat(file);
          if (before && after && sameStatOf(before, after)) records[file] = recordOf(provided.get(file)!, before);
        }
    }
    for (const file of remove) {
      const st = await stat(file);
      if (!st || !sameAsRecord(records[file]!, st)) continue;
      await fs.rm(path.join(cwd, file), { force: true });
      // Its directories go where it emptied them, as Git's checkout does.
      for (let parent = parentOf(file); parent; parent = parentOf(parent)) if (!(await fs.rmdir(path.join(cwd, parent)).then(() => true, () => false))) break;
      forget.push(file);
    }
    if (remove.length) this.log(`deleted ${remove.length} file${remove.length === 1 ? "" : "s"} of ${JSON.stringify(root)} a history step deleted, unchanged since this worker's Git wrote ${remove.length === 1 ? "it" : "them"}`);
    if (kept) this.log(`kept ${kept} file${kept === 1 ? "" : "s"} of ${JSON.stringify(root)} its index no longer lists as local file${kept === 1 ? "" : "s"}, never synchronized (no history step deleted ${kept === 1 ? "it" : "them"})`);
    for (const file of forget) delete records[file];
    // Unlisted records are kept for an unstage, the oldest dropped first.
    const unlisted = Object.entries(records).filter(([, record]) => record.unlisted !== undefined && !record.local).sort(([, left], [, right]) => left.unlisted! - right.unlisted!);
    for (const [file] of unlisted.slice(0, Math.max(0, unlisted.length - UNLISTED_RECORDS))) delete records[file];
    // A record this run left as it loaded it takes what was saved since (a
    // history step's refresh of it), which this run never saw.
    const saved = this.providedRecords(root, gitDir);
    for (const file of new Set([...Object.keys(saved), ...loaded.keys()]))
      if (sameRecord(records[file], loaded.get(file))) {
        if (saved[file]) records[file] = saved[file]!;
        else delete records[file];
      }
    this.saveProvidedRecords(root, { gitDir, files: records });
    // The history steps' changes this run read are carried out (one that
    // came meanwhile waits for the next run).
    if (Object.keys(stepped).length) {
      const all = this.historyChanges();
      const left = Object.fromEntries(Object.entries(all[root] ?? {}).filter(([file]) => !byStep(file)));
      if (Object.keys(left).length) all[root] = left;
      else delete all[root];
      this.saveHistoryChanges(all);
    }
    const local = Object.entries(records).filter(([, record]) => record.local).map(([file]) => file).sort();
    if (local.length) this.localKept.set(root, new Set(local));
    else this.localKept.delete(root);
    const oversized = [...listing.oversized.keys()].sort();
    const missing: string[] = [], held: string[] = [];
    for (const file of oversized) {
      const st = await stat(file);
      if (!st) missing.push(file);
      else if (listing.lfsOversized.has(file) && (await holdsLfsPointer(path.join(cwd, file), st))) held.push(file);
    }
    if (oversized.length) this.oversized.set(root, { paths: oversized, missing, lfs: [...listing.lfsOversized].sort(), pointers: held });
    else this.oversized.delete(root);
    if (pointers.size) this.lfsPointers.set(root, pointers);
    else if (!lfs) this.lfsPointers.delete(root);
    this.oversizedProblems.delete(root);
  }
  /** Pointer candidates of every checkout, by blob id (`oversized.ts`). */
  private readonly pointerCache: PointerCache = new Map();
  /**
   * Before the authority's history step moves a checkout's index and branch
   * from `from` to `to` (`git read-tree -i -m`, never its working files):
   * the records brought up to date (`refreshProvidedRecords`), then the
   * index blobs, right then, of the files this worker has from its own
   * Git there (null where the index does not list one), kept in
   * `state.sqlite` (meta `historyPending`) with the step. A step that
   * starts again after a crash keeps what its first start recorded: the
   * index may already be at `to`.
   */
  async historyStepStarting(root: string, from: string, to: string) {
    const checkout = this.installed.find((candidate) => candidate.root === root);
    if (!checkout?.gitDir || this.closed) return;
    await this.noteModeStep(root, checkout.gitDir, from, to);
    const known = this.historyPending()[root];
    if (known && known.from === from && known.to === to) return;
    await this.refreshProvidedRecords(root, checkout.gitDir).catch((error) => {
      this.log(`the records of the files ${JSON.stringify(root)} has from its own Git were not brought up to date before the history step ${from.slice(0, 12)}..${to.slice(0, 12)}: ${loggedReason(error instanceof Error ? error.message : String(error))}`);
    });
    if (this.closed) return;
    const paths = Object.keys(this.providedRecords(root, checkout.gitDir));
    if (!paths.length) {
      if (known) this.saveHistoryPending({ ...this.historyPending(), [root]: undefined });
      return;
    }
    const blobs = await indexBlobsOf(path.join(this.options.workspaceRoot, root), checkout.gitDir, paths).catch(() => null);
    if (!blobs) {
      this.log(`the files ${JSON.stringify(root)} has from its own Git do not follow the history step ${from.slice(0, 12)}..${to.slice(0, 12)}: git ls-files failed (they stay as they are)`);
      return;
    }
    if (this.closed) return;
    this.saveHistoryPending({ ...this.historyPending(), [root]: { from, to, before: Object.fromEntries(paths.map((file) => [file, blobs.get(file) ?? null])) } });
  }
  /**
   * The records of `root`'s files from Git brought up to date before a
   * history step: a file the user's own Git wrote back
   * since its record (`git checkout -- <path>`, `git restore`) is clean
   * again, but the engine's own run, 5 s after the index changed, may not
   * have recorded it yet, and the step would leave it at its old version
   * (which `git commit -a` would then commit over the step's change). Each
   * file whose stat moved since its record, or that the last run found
   * without one, gets a current record where Git says it matches the index
   * (`git diff-files`, the stat taken before it and unchanged after, as the
   * run's own check). A record saved meanwhile (by a run) stays.
   */
  private async refreshProvidedRecords(root: string, gitDir: string) {
    const cwd = path.join(this.options.workspaceRoot, root);
    const seen = this.providedRecords(root, gitDir);
    const before = new Map(Object.entries(seen).map(([file, record]) => [file, { ...record }]));
    const candidates = new Set([...Object.keys(seen), ...(this.oversized.get(root)?.paths ?? []), ...(this.lfsPointers.get(root) ?? [])]);
    const stats = new Map<string, BigIntStats>();
    for (const file of candidates) {
      const st = await fs.lstat(path.join(cwd, file), { bigint: true }).catch(() => null);
      const record = seen[file];
      if (st?.isFile() && !(record && sameAsRecord(record, st))) stats.set(file, st);
    }
    if (!stats.size) return;
    const files = [...stats.keys()];
    const [modified, blobs] = await Promise.all([modifiedOf(cwd, gitDir, files, lfsSetup()), indexBlobsOf(cwd, gitDir, files).catch(() => null)]);
    if (!modified || !blobs || this.closed) return;
    const fresh = new Map<string, ProvidedRecord>();
    for (const [file, st] of stats) {
      const blob = blobs.get(file);
      if (!blob || modified.has(file)) continue;
      const after = await fs.lstat(path.join(cwd, file), { bigint: true }).catch(() => null);
      if (after && sameStatOf(st, after)) fresh.set(file, recordOf(blob, st));
    }
    if (!fresh.size || this.closed) return;
    const current = this.providedRecords(root, gitDir);
    let taken = 0;
    for (const [file, record] of fresh)
      if (sameRecord(current[file], before.get(file))) {
        current[file] = record;
        taken++;
      }
    if (taken) this.saveProvidedRecords(root, { gitDir, files: current });
  }
  /**
   * After that step moved the checkout from `from` to `to` (also found done
   * after a crash): each of those files the step added, changed or deleted
   * is its own change, kept with the index blob before the first such step
   * (meta `historyChanges`) until `gitProvidedStep` carries it out, as `git
   * pull` would. Nothing else the index does (`git rm --cached`, `git reset
   * -- <path>`, the user's own commits) makes the engine write or delete a
   * file from Git.
   */
  async historyStepDone(root: string, from: string, to: string) {
    this.endModeStep(root);
    const pending = this.historyPending();
    const step = pending[root];
    if (!step || step.from !== from || step.to !== to) return;
    const checkout = this.installed.find((candidate) => candidate.root === root);
    if (!checkout?.gitDir || this.closed) return;
    const before = new Map(Object.entries(step.before));
    const cwd = path.join(this.options.workspaceRoot, root);
    const changed = await changedBetween(cwd, checkout.gitDir, from, to, [...before.keys()]).catch(() => null);
    // Only what the step did: where the index holds `to`'s version now. A
    // recovery after a crash before the index moved, the user having
    // committed since, finds the index as it was there, so nothing of the
    // step is carried out; a path the user staged otherwise
    // since is the user's.
    const [index, target] = changed?.size ? await Promise.all([indexBlobsOf(cwd, checkout.gitDir, [...changed]), blobsAt(cwd, checkout.gitDir, to, [...changed])]) : [new Map<string, string>(), new Map<string, string>()];
    if (!changed || !index || !target) {
      this.log(`the files ${JSON.stringify(root)} has from its own Git do not follow the history step ${from.slice(0, 12)}..${to.slice(0, 12)}: git ${!changed ? "diff-tree" : "ls-files or ls-tree"} failed (they stay as they are)`);
      this.saveHistoryPending({ ...this.historyPending(), [root]: undefined });
      return;
    }
    const notRun = [...changed].filter((file) => (index.get(file) ?? null) !== (target.get(file) ?? null));
    for (const file of notRun) changed.delete(file);
    if (notRun.length) this.log(`the history step ${from.slice(0, 12)}..${to.slice(0, 12)} of ${JSON.stringify(root)} did not reach the index for ${notRun.length} file${notRun.length === 1 ? "" : "s"} this worker has from its own Git (${notRun.slice(0, 3).map((file) => JSON.stringify(file)).join(", ")}${notRun.length > 3 ? ", …" : ""}): left as they are`);
    const all = this.historyChanges();
    const entries = { ...(all[root] ?? {}) };
    for (const file of changed) if (!Object.hasOwn(entries, file)) entries[file] = before.get(file) ?? null;
    const files = Object.keys(entries);
    for (const file of files.slice(0, Math.max(0, files.length - UNLISTED_RECORDS))) delete entries[file];
    if (Object.keys(entries).length) all[root] = entries;
    // The step's changes and the end of its pending record, in one
    // transaction (other checkouts' pending steps as they are now).
    const changes = Object.keys(all).length ? JSON.stringify(all) : null;
    const rest = Object.fromEntries(Object.entries(this.historyPending()).filter(([key]) => key !== root));
    this.state.transaction((tx) => {
      tx.setMeta("historyChanges", changes);
      tx.setMeta("historyPending", Object.keys(rest).length ? JSON.stringify(rest) : null);
    });
    if (changed.size) this.requestOversizedSoon(root);
  }
  /** Per checkout, the history step started and not yet done: its commits
   * and the index blobs before it (`historyStepStarting`). */
  private historyPending(): Record<string, { from: string; to: string; before: Record<string, string | null> }> {
    try {
      const value = JSON.parse(this.state.meta("historyPending") ?? "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }
  private saveHistoryPending(all: Record<string, { from: string; to: string; before: Record<string, string | null> } | undefined>) {
    const kept = Object.fromEntries(Object.entries(all).filter(([, step]) => !!step));
    const value = Object.keys(kept).length ? JSON.stringify(kept) : null;
    if (value !== this.state.meta("historyPending")) this.state.transaction((tx) => tx.setMeta("historyPending", value));
  }
  /** Per checkout, the history steps' changes not carried out yet: path →
   * its index blob before the first step that changed it (null: none). */
  private historyChanges(): Record<string, Record<string, string | null>> {
    try {
      const value = JSON.parse(this.state.meta("historyChanges") ?? "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }
  /** Per checkout, the files its run is writing from Git right now, kept
   * from before Git starts until it is done: a run cut off
   * meanwhile (the checkout's deadline, a SIGTERM to the worker) left them
   * as Git had got, and the next run writes again those Git did not finish
   * (`gitLeftover`). */
  private gitWriting(): Record<string, { files: string[] }> {
    let value: unknown;
    try {
      value = JSON.parse(this.state.meta("gitWriting") ?? "{}");
    } catch {
      return {};
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const all: Record<string, { files: string[] }> = {};
    for (const [root, entry] of Object.entries(value as Record<string, { files?: unknown } | null>)) {
      const files = Array.isArray(entry?.files) ? entry.files.filter((file): file is string => typeof file === "string") : [];
      if (files.length) all[root] = { files };
    }
    return all;
  }
  private saveGitWriting(root: string, files: readonly string[] | null, movedTo?: string) {
    const all = this.gitWriting();
    if (movedTo !== undefined) {
      if (all[root]) all[movedTo] = all[root]!;
      delete all[root];
    } else if (files?.length) all[root] = { files: [...files] };
    else delete all[root];
    const value = Object.keys(all).length ? JSON.stringify(all) : null;
    if (value !== this.state.meta("gitWriting")) this.state.transaction((tx) => tx.setMeta("gitWriting", value));
  }
  /** What Git left of `file` (index blob `id`), one of the files a write of
   * Git's was cut off in, by what it holds rather than when
   * it changed: `missing`; `untouched`, as its record saw it (Git never got
   * to it); else by its content against the version Git writes there
   * (`compare`, an `indexVersionComparer`): `finished` (it holds that
   * version), `cut` (a strict prefix of it), `other` (anything else: a
   * change of the user's, or a file it cannot read). */
  private async gitLeftover(file: string, id: string, record: ProvidedRecord | undefined, lfsPath: boolean, st: BigIntStats | null, compare: ReturnType<typeof indexVersionComparer>): Promise<"missing" | "untouched" | "finished" | "cut" | "other"> {
    if (!st) return "missing";
    if (!st.isFile()) return "other";
    if (record && sameAsRecord(record, st)) return "untouched";
    const verdict = await compare(file, id, lfsPath).catch(() => null);
    return verdict === "equal" ? "finished" : verdict === "prefix" ? "cut" : "other";
  }
  /** The comparer of one run of `root`'s files from Git (`gitLeftover`). */
  private leftoverComparer(cwd: string, gitDir: string, lfs: ReturnType<typeof lfsSetup>) {
    return indexVersionComparer(cwd, gitDir, lfs, path.join(this.options.stateDirectory, "compare"));
  }
  /** A checkout cut off at its deadline, the engine still
   * running: the mark keeps only the files Git did not finish (missing, or
   * a strict prefix of their version), so one it finished or never got to
   * is judged as any file from now on, a change of the user's included; one
   * it finished is recorded as written. */
  private async narrowGitWriting(
    root: string,
    gitDir: string,
    files: readonly string[],
    idOf: (file: string) => string | undefined,
    lfsPathOf: (file: string) => boolean,
    providedOf: (file: string) => boolean,
    records: Record<string, ProvidedRecord>,
    lfs: ReturnType<typeof lfsSetup>,
  ) {
    const cwd = path.join(this.options.workspaceRoot, root);
    const compare = this.leftoverComparer(cwd, gitDir, lfs);
    const left: string[] = [];
    const finished = new Map<string, ProvidedRecord>();
    for (const file of files) {
      const id = idOf(file);
      if (!id) continue;
      const st = await fs.lstat(path.join(cwd, file), { bigint: true }).catch(() => null);
      const verdict = await this.gitLeftover(file, id, records[file], lfsPathOf(file), st, compare);
      if (verdict === "missing" || verdict === "cut") left.push(file);
      else if (verdict === "finished" && st && providedOf(file)) finished.set(file, recordOf(id, st));
    }
    if (this.closed) return;
    if (finished.size) {
      const current = this.providedRecords(root, gitDir);
      for (const [file, record] of finished) current[file] = record;
      this.saveProvidedRecords(root, { gitDir, files: current });
    }
    this.saveGitWriting(root, left);
    const parts = [
      ...(left.length ? [`${left.length} file${left.length === 1 ? "" : "s"} Git did not finish ${left.length === 1 ? "is" : "are"} written again by the next run`] : []),
      ...(finished.size ? [`${finished.size} it finished ${finished.size === 1 ? "is" : "are"} recorded as written`] : []),
    ];
    if (parts.length) this.log(`the write from its own Git in ${JSON.stringify(root)} was cut off: ${parts.join("; ")}`);
  }
  /** The retries of Git LFS downloads, kept across a restart with when
   * each is due. */
  private saveLfsRetries() {
    const all = Object.fromEntries([...this.lfsRetries].map(([root, retry]) => [root, { files: [...retry.files], attempts: retry.attempts, at: retry.at }]));
    const value = Object.keys(all).length ? JSON.stringify(all) : null;
    if (value !== this.state.meta("lfsRetries")) this.state.transaction((tx) => tx.setMeta("lfsRetries", value));
  }
  /** At start: the retries kept, each due when its wait is over (at once
   * where it passed while this worker did not run). */
  private loadLfsRetries() {
    let stored: Record<string, { files?: unknown; attempts?: unknown; at?: unknown } | null> = {};
    try {
      const value = JSON.parse(this.state.meta("lfsRetries") ?? "{}");
      if (value && typeof value === "object" && !Array.isArray(value)) stored = value;
    } catch {
      // None kept.
    }
    for (const [root, kept] of Object.entries(stored)) {
      const files = Array.isArray(kept?.files) ? kept.files.filter((file): file is string => typeof file === "string") : [];
      if (!files.length || this.lfsRetries.has(root)) continue;
      const retry: LfsRetry = { files: new Set(files), attempts: typeof kept?.attempts === "number" ? kept.attempts : 0, due: false, at: 0, timer: null };
      this.lfsRetries.set(root, retry);
      const waitMs = Math.min(Math.max(0, (typeof kept?.at === "number" ? kept.at : 0) - Date.now()), RESTORE_LIMITS.retryMaxMs);
      if (waitMs > 0) this.scheduleLfsRetry(root, retry, waitMs);
      else retry.due = true;
    }
  }
  private saveHistoryChanges(all: Record<string, Record<string, string | null>>) {
    const value = Object.keys(all).length ? JSON.stringify(all) : null;
    if (value !== this.state.meta("historyChanges")) this.state.transaction((tx) => tx.setMeta("historyChanges", value));
  }
  /** Per checkout, the records of the files it has from its own Git, kept
   * with the Git directory that wrote them: records of another one (a
   * reinstallation, also one while this worker was not running) are none. */
  private providedRecords(root: string, gitDir: string): Record<string, ProvidedRecord> {
    const stored = this.allProvided()[root];
    return stored && stored.gitDir === gitDir ? { ...stored.files } : {};
  }
  /** Whether `file` has a record: this worker's Git wrote it, so it is no
   * opinion over the file limit also once its index stopped listing it,
   * until `gitProvidedStep` deleted or kept it (never a stop). */
  private hasProvidedRecord(file: string) {
    const root = this.options.inclusion.checkoutOf(file);
    return !!root && !!this.allProvided()[root]?.files[file.slice(root.length + 1)];
  }
  /** The checkouts that moved with their records, until the scope is told of
   * their Git at the new place: it is no fresh installation. */
  private readonly cameAlong = new Set<string>();
  private providedCache: Record<string, { gitDir: string; files: Record<string, ProvidedRecord> }> | null = null;
  private allProvided(): Record<string, { gitDir: string; files: Record<string, ProvidedRecord> }> {
    if (!this.providedCache)
      try {
        this.providedCache = JSON.parse(this.state.meta("gitProvided") ?? "{}");
      } catch {
        this.providedCache = {};
      }
    return this.providedCache!;
  }
  private saveProvidedRecords(root: string, records: { gitDir: string; files: Record<string, ProvidedRecord> } | null, rename?: string) {
    const all = { ...this.allProvided() };
    const moved = rename !== undefined ? all[root] : undefined;
    if (records && Object.keys(records.files).length) all[root] = records;
    else delete all[root];
    if (rename !== undefined) {
      delete all[root];
      if (moved) all[rename] = moved;
    }
    // Records forgotten (a reinstallation, a reset, a removal): so are the
    // history steps' changes waiting there, and a step started there; a move
    // carries them along.
    if (!records || rename !== undefined) {
      const changes = this.historyChanges();
      if (changes[root]) {
        if (rename !== undefined) changes[rename] = changes[root]!;
        delete changes[root];
        this.saveHistoryChanges(changes);
      }
      const pending = this.historyPending();
      if (pending[root]) this.saveHistoryPending({ ...pending, [root]: undefined, ...(rename !== undefined ? { [rename]: pending[root] } : {}) });
    }
    this.providedCache = all;
    const value = Object.keys(all).length ? JSON.stringify(all) : null;
    if (value !== this.state.meta("gitProvided") || this.state.meta("oversizedHad") !== null)
      this.state.transaction((tx) => {
        tx.setMeta("gitProvided", value);
        // An older release's record of blobs alone: replaced.
        tx.setMeta("oversizedHad", null);
      });
  }
  /** A checkout removed (its records go), or moved (they
   * follow it: its files moved with it, inode and mtime unchanged); so do
   * the mark of a write Git did not finish there and its Git LFS retries. */
  private forgetProvided(root: string, movedTo?: string) {
    this.cameAlong.delete(root);
    if (movedTo !== undefined) this.cameAlong.add(movedTo);
    this.saveProvidedRecords(root, null, movedTo);
    this.saveGitWriting(root, null, movedTo);
    const retry = this.lfsRetries.get(root);
    if (retry) {
      this.lfsRetries.delete(root);
      if (retry.timer) clearTimeout(retry.timer);
      retry.timer = null;
      if (movedTo !== undefined) {
        this.lfsRetries.set(movedTo, retry);
        if (!retry.due) this.scheduleLfsRetry(movedTo, retry, Math.max(0, retry.at - Date.now()));
      }
      this.saveLfsRetries();
    }
    for (const map of [this.oversized, this.lfsPointers, this.localKept, this.lfsAttributes, this.deliveryLfs] as Map<string, unknown>[]) {
      const value = map.get(root);
      map.delete(root);
      if (movedTo !== undefined && value !== undefined && map !== this.lfsAttributes && map !== this.deliveryLfs) map.set(movedTo, value);
    }
  }
  /** Per checkout, files the index no longer lists that this worker changed
   * since its Git wrote them, over the file limit: kept as local files,
   * never synchronized (no opinion), listed in status. */
  private readonly localKept = new Map<string, Set<string>>();
  private isLocalKept(file: string) {
    const root = this.options.inclusion.checkoutOf(file);
    return !!root && !!this.localKept.get(root)?.has(file.slice(root.length + 1));
  }
  /** For status: each checkout's tracked files over the file limit. */
  private oversizedReport() {
    return [...this.oversized].filter(([, files]) => files.paths.length).sort(([left], [right]) => (left < right ? -1 : 1)).slice(0, 50)
      .map(([checkout, files]) => ({ checkout, files: files.paths.length, paths: files.paths.slice(0, 10).map((file) => `${checkout}/${file}`.slice(0, 4096)), missing: files.missing.length }));
  }
  /** For status: each checkout's local files (`localKept`). */
  private localFilesReport() {
    return [...this.localKept].sort(([left], [right]) => (left < right ? -1 : 1)).slice(0, 50)
      .map(([checkout, files]) => ({ checkout, files: files.size, paths: [...files].sort().slice(0, 10).map((file) => `${checkout}/${file}`.slice(0, 4096)) }));
  }

  // ---- Git LFS pointers -------------------------------------------------------

  /**
   * Whether `file` (blob `id`, its content when it was read) is a Git LFS
   * pointer at a path whose `filter` attribute is `lfs` (`git check-attr`).
   * Such a file is no opinion on any worker: never published as the file's
   * content (the snapshot keeps the real content a worker with Git LFS
   * published), and the apply step never writes the real content in its
   * place. On a worker whose Git runs Git LFS it is one whose download was
   * skipped; on one whose Git does not, it is what its Git checks out, and
   * its pointers follow its index (`gitProvidedStep`). The one case given
   * up: text shaped like a pointer that a repository tracks on purpose,
   * without Git LFS, is excluded by the attribute condition.
   */
  private async keptLfsPointer(file: string, id: string, content?: Uint8Array): Promise<boolean> {
    const kept = await this.isKeptLfsPointer(file, id, content);
    const root = this.options.inclusion.checkoutOf(file);
    if (root && kept) {
      let paths = this.lfsPointers.get(root);
      if (!paths) this.lfsPointers.set(root, (paths = new Set()));
      paths.add(file.slice(root.length + 1));
    } else if (root && lfsSetup()) this.lfsPointers.get(root)?.delete(file.slice(root.length + 1));
    return kept;
  }
  private async isKeptLfsPointer(file: string, id: string, content?: Uint8Array): Promise<boolean> {
    if (!(await this.isPointerBlob(id, content))) return false;
    return this.isLfsPath(file);
  }
  /** Whether the blob `id` (`content`, when read already) is a Git LFS
   * pointer: once per blob id (blobs never change). Null where it cannot
   * be read. */
  private async isPointerBlob(id: string, content?: Uint8Array): Promise<boolean | null> {
    let named = this.pointerCache.get(id);
    if (named === undefined) {
      const data = content ?? (await this.objects.blobHead(id, POINTER_BYTES.max + 1).catch(() => null));
      if (!data) return null;
      named = lfsPointerSize(data);
      rememberPointer(this.pointerCache, id, named);
    }
    return named !== null;
  }
  /** Paths a build of ours read again, removed or found over the file limit
   * are no kept pointers now (a kept pointer records no stat row; `git lfs
   * pull` writes content over the limit in a pointer's place). */
  private forgetLfsPointers(stats: Iterable<string>) {
    if (!this.lfsPointers.size || !lfsSetup()) return;
    for (const file of stats) {
      const root = this.options.inclusion.checkoutOf(file);
      if (root) this.lfsPointers.get(root)?.delete(file.slice(root.length + 1));
    }
  }
  /** Files a build of ours found gone from the disk leave the held-back
   * lists of checkouts whose `git check-attr` fails: a
   * path asked about again is listed again. */
  private forgetHeld(stats: ReadonlyMap<string, StatRow | null>) {
    if (!this.attributeFailures.size) return;
    for (const [file, row] of stats) {
      if (row) continue;
      const root = this.options.inclusion.checkoutOf(file);
      if (root) this.attributeFailures.get(root)?.held.delete(file.slice(root.length + 1));
    }
  }
  /** Per checkout, the paths (relative to it) of its Git LFS pointers, for
   * status: kept pointers, and where this worker's Git does not run Git LFS
   * every pointer its index lists at an lfs path. */
  private readonly lfsPointers = new Map<string, Set<string>>();
  /** Per checkout, whether each path's `filter` attribute is `lfs`; dropped
   * when its attributes may have changed (a `.gitattributes` file, its
   * repository's `info/attributes`, a full scan). */
  private readonly lfsAttributes = new Map<string, Map<string, Promise<boolean>>>();
  /** Per checkout not installed yet (or being reset), its lfs paths by the
   * `.gitattributes` files of the tree it is written from
   * (`deliveryLfsPaths`), and that tree; `union`: an installed checkout
   * whose `.gitattributes` the result changes, whose lfs paths are those of
   * both the disk's attributes and the result's. */
  private readonly deliveryLfs = new Map<string, { tree: string; paths: Set<string>; forced: boolean; union?: true }>();
  /** `git check-attr` requests of a moment, one call per checkout. */
  private readonly lfsQueries = new Map<string, Array<LfsQuery>>();
  /** Per checkout whose `git check-attr` fails: since when, why, and the
   * paths held back meanwhile, for the log (once per checkout)
   * and status, until it works there again. */
  private readonly attributeFailures = new Map<string, AttributeFailure>();
  /** Per checkout whose `git check-attr` fails, its next try. */
  private readonly attributeRechecks = new Map<string, ReturnType<typeof setTimeout>>();
  /** An apply's lfs verdicts where `git check-attr` failed for its batch
   * (`resolveLfsPaths`): one scratch judgement of all its paths, held for
   * that apply only, never in `lfsAttributes`. */
  private readonly applyLfsUnknown = new Map<string, { paths: Set<string>; matched: Set<string> | null }>();
  /** Per checkout, its `.gitattributes` files as the disk tree held them,
   * by that tree's id (`lfsPatternsMatching`). */
  private readonly attributeFiles = new Map<string, { tree: string; files: Array<{ path: string; data: Uint8Array }> }>();
  /** Whether the `filter` attribute of `file` is `lfs`: by its installed
   * checkout's attributes, or for a checkout not installed yet by those of
   * the tree it is written from. False outside checkouts; true where
   * `git check-attr` failed (unknown: no opinion until it is known), and so
   * for an installed checkout without its Git directory (its `.git` file
   * missing: no Git to ask). */
  private isLfsPath(file: string): Promise<boolean> {
    const root = this.options.inclusion.checkoutOf(file);
    if (!root || file === root) return Promise.resolve(false);
    const checkout = this.installed.find((candidate) => candidate.root === root);
    const gitDir = checkout?.gitDir ?? null;
    const relative = file.slice(root.length + 1);
    const byTree = this.deliveryLfs.get(root);
    // A reset, or a checkout not installed yet: the tree it is written from.
    if (byTree && (byTree.forced || !checkout)) return Promise.resolve(byTree.paths.has(relative));
    if (!checkout) return Promise.resolve(false);
    // The result's lfs paths count beside the disk's: a rule and the first
    // file it covers arriving together, or a checkout without
    // its Git directory (its delivery judgement).
    if (byTree && (byTree.union || !gitDir) && byTree.paths.has(relative)) return Promise.resolve(true);
    let known = this.lfsAttributes.get(root);
    if (!known) this.lfsAttributes.set(root, (known = new Map()));
    const cached = known.get(relative);
    if (cached) return cached;
    const judged = this.applyLfsUnknown.get(root);
    if (judged?.paths.has(relative)) return Promise.resolve(judged.matched === null || judged.matched.has(relative));
    const asked = new Promise<{ lfs: boolean; known: boolean }>((resolve) => {
      let queue = this.lfsQueries.get(root);
      if (!queue) {
        this.lfsQueries.set(root, (queue = []));
        setTimeout(() => {
          const batch = this.lfsQueries.get(root) ?? [];
          this.lfsQueries.delete(root);
          void this.answerLfsQueries(root, gitDir, batch).catch((error) => {
            // Never left waiting: unknown, as after a failed `git check-attr`.
            this.log(`the Git LFS attributes of ${JSON.stringify(root)} were not read: ${error instanceof Error ? error.message : String(error)}`);
            for (const query of batch) query.resolve({ lfs: true, known: false });
          });
        }, 0);
      }
      queue.push({ path: relative, resolve });
    });
    // An answer `git check-attr` did not give keeps nothing (asked again
    // next time).
    const verdict = asked.then(({ lfs, known }) => {
      if (!known) this.lfsAttributes.get(root)?.delete(relative);
      return lfs;
    });
    known.set(relative, verdict);
    return verdict;
  }
  /**
   * Answers a checkout's queued lfs queries with one `git check-attr`. Where
   * that fails, each path's attribute is unknown, asked again next time. A
   * path an lfs pattern of the checkout's own attributes could match counts
   * as an lfs path then: no opinion, so nothing of it is written or
   * published until it is known. Taken as not lfs,
   * a kept pointer (or every lfs path on a worker whose Git does not run
   * Git LFS) would come into scope, conflict with the real content, and a
   * remediation keeping this worker's version would publish the pointer
   * over it. So does a path this worker last knew as an lfs path. Any
   * other path is not one: a failing `git check-attr`
   * never holds back what no lfs pattern names (`unknownLfs`). The failure
   * is logged once per checkout and shown in status, with what it holds
   * back, until `git check-attr` works there again.
   */
  private async answerLfsQueries(root: string, gitDir: string | null, batch: readonly LfsQuery[]) {
    const paths = batch.map((query) => query.path);
    const filtered = gitDir ? await lfsFiltered(path.join(this.options.workspaceRoot, root), gitDir, paths) : null;
    if (filtered) {
      this.attributesWork(root);
      for (const query of batch) query.resolve({ lfs: filtered.has(query.path), known: true });
      return;
    }
    const matched = await this.unknownLfs(root, paths);
    for (const query of batch) query.resolve({ lfs: matched === null || matched.has(query.path), known: false });
    await this.attributesFail(root, gitDir, paths, matched);
  }
  /** `git check-attr` answered in the checkout `root` again. */
  private attributesWork(root: string) {
    if (!this.attributeFailures.delete(root)) return;
    clearTimeout(this.attributeRechecks.get(root));
    this.attributeRechecks.delete(root);
    this.log(`git check-attr works again in ${JSON.stringify(root)}: its paths' Git LFS attributes are known`);
    // What it held back is judged again: a stat scan of the checkout reads
    // its kept pointers again (they record no stat row), and the next
    // cycle's apply asks again for what it left alone.
    this.dirty.markScan(root, performance.now());
    this.trigger();
    this.options.onStateChange?.();
  }
  /** While `git check-attr` fails in the checkout `root`, it is tried again
   * on a bounded backoff, not only with the next change there:
   * a failure that ends unattended (its Git directory restored, its
   * configuration repaired) is noticed within the bound, and what it held
   * back is judged again. */
  private recheckAttributes(root: string, delay: number = ATTRIBUTE_RECHECK_MS.first) {
    if (this.closed || this.attributeRechecks.has(root)) return;
    const timer = setTimeout(() => {
      this.attributeRechecks.delete(root);
      void this.attributesAgain(root, delay).catch((error) => this.log(`git check-attr in ${JSON.stringify(root)} was not tried again: ${error instanceof Error ? error.message : String(error)}`));
    }, delay);
    timer.unref?.();
    this.attributeRechecks.set(root, timer);
  }
  private async attributesAgain(root: string, delay: number) {
    const problem = this.attributeFailures.get(root);
    const known = this.installed.find((checkout) => checkout.root === root);
    if (this.closed || !problem || !known) return;
    const next = Math.min(delay * 2, ATTRIBUTE_RECHECK_MS.max);
    if (!known.gitDir) {
      // Without its Git directory (its .git file missing): tried again
      // until it is back. Then a cycle reads the
      // checkouts again and its asks end the failure, the next try
      // meanwhile.
      const now = (await this.options.host.checkouts().catch(() => [])).find((checkout) => checkout.root === root);
      if (this.closed) return;
      if (now?.gitDir) {
        this.dirty.markScan(root, performance.now());
        this.trigger();
        this.recheckAttributes(root);
      } else this.recheckAttributes(root, next);
      return;
    }
    const probe = problem.held.values().next().value ?? ".gitattributes";
    const answered = await lfsFiltered(path.join(this.options.workspaceRoot, root), known.gitDir, [probe]);
    // A try that ends after the engine halted says nothing more.
    if (this.closed) return;
    if (answered) this.attributesWork(root);
    else this.recheckAttributes(root, next);
  }
  /** `git check-attr` failed in the checkout `root` for `paths`, of which
   * `matched` (null: all) are held back: logged once per checkout, with why
   * and what to do about it, and kept for status, tried again on its timer
   * (one whenever the problem has none). */
  private async attributesFail(root: string, gitDir: string | null, paths: readonly string[], matched: Set<string> | null) {
    let problem = this.attributeFailures.get(root);
    if (!problem) {
      const error = await this.attributeFailureReason(root, gitDir, paths[0]);
      if (this.attributeFailures.has(root)) problem = this.attributeFailures.get(root)!;
      else {
        this.attributeFailures.set(root, (problem = { since: new Date().toISOString(), error: error.replace(/\s+/g, " ").slice(0, 600), held: new Set(), all: matched === null }));
        this.log(`git check-attr fails in ${JSON.stringify(root)} (${loggedReason(problem.error)}): its paths' Git LFS attributes are unknown, and ${matched === null ? "all of its files are" : "those that may be Git LFS files (an lfs pattern of its attributes could match them, or they were Git LFS files when it last worked) are"} held back (neither published from this worker nor written here) until it works again`);
        this.options.onStateChange?.();
      }
    }
    this.recheckAttributes(root);
    // A judgement of some paths after one of all: the list starts afresh
    // (what is still held back is listed again once it is asked about).
    if (problem.all && matched !== null) problem.held.clear();
    problem.all = matched === null;
    // Each path's latest judgement: held back, or no longer (its attributes
    // changed); a path asked about again stays listed (still held back).
    for (const file of paths)
      if (matched !== null && !matched.has(file)) problem.held.delete(file);
      else if (problem.held.size < ATTRIBUTE_HELD_MAX) problem.held.add(file);
  }
  /** Why `git check-attr` fails in the checkout `root`, with what to do
   * about it. The private Git's error says only that it
   * failed, so `git check-attr` runs once more, its stderr kept (a bounded
   * tail). */
  private async attributeFailureReason(root: string, gitDir: string | null, file: string | undefined): Promise<string> {
    if (!gitDir) return "the checkout has no Git directory (its .git file is missing): restore it, or reset the checkout";
    const missing = await fs.stat(gitDir).then(() => null, (error: NodeJS.ErrnoException) => error.code ?? "unreadable");
    if (missing) return `the checkout's Git directory cannot be read (${missing}): restore it, or reset the checkout`;
    const cwd = path.join(this.options.workspaceRoot, root);
    const result = file ? await gitTransportResult(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "check-attr", "-z", "filter", "--", file], null, { timeoutMs: 30_000 }).catch(() => null) : null;
    const said = result?.stderr.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean).slice(-2).join(" ").slice(0, 300);
    return said
      ? `${said}: fix what Git names (git check-attr filter -- <file> in the checkout says the same); it is tried again with every change`
      : "it fails without saying why: run git check-attr filter -- <file> in the checkout to see why; it is tried again with every change";
  }
  /** Whether `name` is what Git reads as a `.gitattributes` file: on a
   * file system that folds case, any spelling of it (its Git opens it by
   * that name). */
  private isAttributesName(name: string): boolean {
    return name === ".gitattributes" || (this.options.caseInsensitive && foldName(name) === ".gitattributes");
  }
  /** Of `paths` (relative to the checkout `root`), those an lfs pattern of
   * the checkout's own attributes could match, judged by `git check-attr`
   * in a scratch repository: its `.gitattributes` files as the disk tree
   * holds them, and its repository's `info/attributes` (from the common
   * directory, as Git reads it for a linked worktree) as the scratch
   * repository's own, so it takes precedence over every `.gitattributes` as
   * in Git. Both are read whenever either names the lfs filter (a macro
   * defined in one may be used in the other). Patterns match as the
   * checkout's file system does (`core.ignorecase`, and any spelling of a
   * `.gitattributes` where it folds case). Null, so every path counts,
   * where the disk tree holds no copy of the checkout yet (a first cycle),
   * the repository cannot be read, or the scratch check fails too. */
  private async lfsPatternsMatching(root: string, paths: readonly string[]): Promise<Set<string> | null> {
    const ours = this.state.meta("oursRoot");
    const entry = ours ? await entryAt(this.objects, ours, root) : null;
    if (!entry || !isDirectoryMode(entry.mode)) return null;
    const tree = entry.id;
    // A repository that cannot be read may hold an info/attributes naming
    // anything: every path counts. A missing info/attributes names nothing.
    const info = await this.repositoryAttributes(root);
    if (info === undefined) return null;
    // No lfs filter named anywhere: no path can be an lfs path.
    if (!(info && NAMES_LFS_FILTER.test(info.toString("utf8"))) && !(await this.attributesNameLfs(tree))) return new Set();
    const known = this.attributeFiles.get(root);
    const files = known?.tree === tree ? known.files : await this.attributeFilesOf(tree);
    if (known?.tree !== tree) this.attributeFiles.set(root, { tree, files });
    // Where the file system folds case, its Git opens a directory's
    // .gitattributes by the spelling of the path it is asked about, which
    // may differ from the disk's: copies under those spellings.
    let written = files;
    if (this.options.caseInsensitive && files.length) {
      const byFold = new Map(files.map((file) => [foldName(file.path), file.data] as const));
      const spelled = new Set(files.map((file) => file.path));
      const copies: typeof files = [];
      for (const file of paths)
        for (let at = file.indexOf("/"); at !== -1; at = file.indexOf("/", at + 1)) {
          const name = `${file.slice(0, at)}/.gitattributes`;
          const data = spelled.has(name) ? undefined : byFold.get(foldName(name));
          if (!data) continue;
          spelled.add(name);
          copies.push({ path: name, data });
        }
      if (copies.length) written = [...files, ...copies];
    }
    return lfsFilteredByFiles(path.join(this.options.stateDirectory, "attributes"), written, paths, { ...(info ? { info } : {}), ignoreCase: this.options.caseInsensitive });
  }
  /** While `git check-attr` fails in the checkout `root`: of `paths`, those
   * that count as lfs paths (null: every path). Those an lfs pattern of its
   * attributes could match (`lfsPatternsMatching`), and, whatever that
   * says, those this worker knows as lfs paths otherwise: its
   * Git LFS pointers (`lfsPointers`: kept pointers, and where its Git does
   * not run Git LFS those its index lists at an lfs path), the pointers its
   * Git wrote (their records, which outlive a restart), and a pointer on
   * its disk where the snapshot it last merged holds a file that is no
   * pointer: publishing it would put the pointer in that content's place
   * (a worker without Git LFS has nothing there in its own base). The
   * scratch judgement sees neither what only the index holds (a
   * `.gitattributes` deleted from the disk alone, which Git still reads)
   * nor a disk tree that lags. */
  private async unknownLfs(root: string, paths: readonly string[]): Promise<Set<string> | null> {
    const matched = await this.lfsPatternsMatching(root, paths).catch(() => null);
    if (!matched) return null;
    const pointers = this.lfsPointers.get(root);
    const gitDir = this.installed.find((checkout) => checkout.root === root)?.gitDir;
    // Without its Git directory, the records it has (made by that checkout's
    // Git) still count.
    const stored = this.allProvided()[root];
    const records = stored && (!gitDir || stored.gitDir === gitDir) ? stored.files : undefined;
    const base = this.state.base();
    const snapshot = base?.snapshotRoot ?? base?.root ?? null;
    for (const file of paths) {
      if (matched.has(file)) continue;
      const record = records && Object.hasOwn(records, file) ? records[file] : undefined;
      if (pointers?.has(file) || (record && !record.local && record.unlisted === undefined && record.size <= POINTER_BYTES.max) || (snapshot && (await this.pointerOverContent(snapshot, `${root}/${file}`)))) matched.add(file);
    }
    return matched;
  }
  /** Whether the disk holds a Git LFS pointer at `file` where the tree
   * `snapshot` holds a file that is no pointer, or one that cannot be
   * read. */
  private async pointerOverContent(snapshot: string, file: string): Promise<boolean> {
    const absolute = path.join(this.options.workspaceRoot, file);
    const st = await fs.lstat(absolute).catch(() => null);
    if (!st?.isFile() || st.size < POINTER_BYTES.min || st.size > POINTER_BYTES.max) return false;
    const data = await fs.readFile(absolute).catch(() => null);
    if (!data || lfsPointerSize(data) === null) return false;
    const synchronized = await entryAt(this.objects, snapshot, file).catch(() => null);
    if (!synchronized || isDirectoryMode(synchronized.mode) || synchronized.mode === "120000") return false;
    return (await this.isPointerBlob(synchronized.id)) !== true;
  }
  /** The repository's `info/attributes` of the installed checkout `root`,
   * from its common directory (where Git reads it for a linked worktree):
   * null where there is none (or no repository is known: a checkout
   * without its Git directory), undefined where that cannot be known (a
   * repository that cannot be read: it may name anything). */
  private async repositoryAttributes(root: string): Promise<Buffer | null | undefined> {
    const checkout = this.installed.find((candidate) => candidate.root === root);
    const repository = checkout?.commonDir ?? checkout?.gitDir;
    if (!repository) return null;
    return fs.readFile(path.join(repository, "info", "attributes")).then(
      (data) => data,
      async (error: NodeJS.ErrnoException) => ((error.code === "ENOENT" || error.code === "ENOTDIR") && (await fs.stat(repository).then((stat) => stat.isDirectory(), () => false)) ? null : undefined),
    );
  }
  /** The attribute files of a checkout's `tree`, each under the name Git
   * opens it by (`isAttributesName`); a link is none (Git never follows
   * one). */
  private async attributeFilesOf(tree: string): Promise<Array<{ path: string; data: Uint8Array }>> {
    const files: Array<{ path: string; data: Uint8Array }> = [];
    for await (const file of listFiles(this.objects, tree, ""))
      if (file.mode !== "120000" && this.isAttributesName(file.path.slice(file.path.lastIndexOf("/") + 1)))
        files.push({ path: `${file.path.slice(0, file.path.lastIndexOf("/") + 1)}.gitattributes`, data: await this.objects.blob(file.id) });
    return files;
  }
  /** The failures and file lists of checkouts no longer installed are
   * forgotten: a checkout installed again starts afresh. */
  private pruneAttributeState() {
    for (const root of [...this.attributeFailures.keys(), ...this.attributeFiles.keys()])
      if (!this.installed.some((checkout) => checkout.root === root)) {
        this.attributeFailures.delete(root);
        this.attributeFiles.delete(root);
        clearTimeout(this.attributeRechecks.get(root));
        this.attributeRechecks.delete(root);
      }
  }
  /** For status: the checkouts whose `git check-attr` fails, with
   * the files held back. */
  private attributeFailureReport() {
    return [...this.attributeFailures]
      .filter(([root]) => this.installed.some((checkout) => checkout.root === root))
      .sort(([left], [right]) => (left < right ? -1 : 1)).slice(0, 50)
      .map(([checkout, problem]) => ({ checkout, since: problem.since, error: problem.error, allFiles: problem.all, files: problem.held.size, paths: [...problem.held].sort().slice(0, 10).map((file) => `${checkout}/${file}`.slice(0, 4096)) }));
  }
  /** The trees an operation judges whether lfs is mentioned by (with the
   * saved disk tree): the snapshot; in a cycle's apply also the disk tree
   * and the result; in a reset the rewritten tree. */
  private useLfsTrees(trees: Array<string | null | undefined>) {
    this.lfsTrees = trees.filter((tree): tree is string => !!tree);
    this.lfsMentionedNow.clear();
  }
  private lfsTrees: string[] = [];
  private readonly lfsMentionedNow = new Map<string, Promise<boolean>>();
  /**
   * Whether `file`'s checkout can hold lfs paths: some `.gitattributes` of
   * it in this operation's trees, or its repository's info/attributes,
   * names the lfs filter. Without, no `git check-attr` runs for it (a
   * worker without Git LFS would otherwise run one per applied file). A tree
   * that cannot be read counts as naming it.
   */
  private lfsMentioned(file: string): Promise<boolean> {
    const root = this.options.inclusion.checkoutOf(file);
    if (!root || file === root) return Promise.resolve(false);
    let known = this.lfsMentionedNow.get(root);
    if (!known) {
      known = (async () => {
        const saved = this.state.meta("oursRoot");
        for (const tree of new Set([...this.lfsTrees, ...(saved ? [saved] : [])])) {
          const entry = await entryAt(this.objects, tree, root);
          if (entry && isDirectoryMode(entry.mode) && (await this.attributesNameLfs(entry.id))) return true;
        }
        const checkout = this.installed.find((candidate) => candidate.root === root);
        if (!checkout) return false;
        // A repository that cannot be read may name anything, as a tree that
        // cannot be read.
        const info = await this.repositoryAttributes(root);
        return info === undefined || (!!info && NAMES_LFS_FILTER.test(info.toString("utf8")));
      })().catch(() => true);
      this.lfsMentionedNow.set(root, known);
    }
    return known;
  }
  /** Whether a `.gitattributes` of the tree (beneath it too) names the lfs
   * filter; memoized by tree and blob id (they never change). */
  private attributesNameLfs(tree: string): Promise<boolean> {
    const key = `tree:${tree}`;
    let known = this.lfsNamed.get(key);
    if (!known) {
      known = (async () => {
        for (const entry of await this.objects.tree(tree)) {
          if (isDirectoryMode(entry.mode)) {
            if (await this.attributesNameLfs(entry.id)) return true;
          } else if (this.isAttributesName(entry.name) && entry.mode !== "120000") {
            const blob = `blob:${entry.id}`;
            let named = this.lfsNamed.get(blob);
            if (!named) this.lfsNamed.set(blob, (named = this.objects.blob(entry.id).then((data) => NAMES_LFS_FILTER.test(Buffer.from(data).toString("utf8")))));
            if (await named) return true;
          }
        }
        return false;
      })();
      if (this.lfsNamed.size >= 200_000) this.lfsNamed.clear();
      this.lfsNamed.set(key, known);
    }
    return known;
  }
  private readonly lfsNamed = new Map<string, Promise<boolean>>();
  /** Before the apply, on a worker whose Git does not run Git LFS: the lfs
   * verdicts of every file it would write or delete in an installed
   * checkout where lfs is mentioned, in one `git check-attr --stdin` per
   * checkout, into the attribute cache (the apply asks each path in turn,
   * so the batching of `isLfsPath` holds one path at a time). */
  private async resolveLfsPaths(ours: string, result: string, roots: Iterable<string>) {
    if (lfsSetup()) return;
    for (const root of roots) {
      // Also a checkout installed without its Git directory (no Git to ask:
      // judged as where it fails).
      const checkout = this.installed.find((candidate) => candidate.root === root);
      if (!checkout || this.deliveryLfs.get(root)?.forced || !(await this.lfsMentioned(`${root}/.gitattributes`))) continue;
      const [before, after] = [await entryAt(this.objects, ours, root), await entryAt(this.objects, result, root)];
      const left = before && isDirectoryMode(before.mode) ? before.id : null;
      const right = after && isDirectoryMode(after.mode) ? after.id : null;
      if (left === right) continue;
      let known = this.lfsAttributes.get(root);
      if (!known) this.lfsAttributes.set(root, (known = new Map()));
      const wanted: string[] = [];
      await diffTrees(this.objects, left, right, (file) => {
        if (!known!.has(file)) wanted.push(file);
      });
      if (!wanted.length) continue;
      const filtered = checkout.gitDir ? await lfsFilteredStdin(path.join(this.options.workspaceRoot, root), checkout.gitDir, wanted) : null;
      if (filtered) {
        this.attributesWork(root);
        for (const file of wanted) known.set(file, Promise.resolve(filtered.has(file)));
        continue;
      }
      // Git failing: all of the apply's paths judged by one scratch check,
      // held for this apply only, never in lfsAttributes.
      const matched = await this.unknownLfs(root, wanted);
      this.applyLfsUnknown.set(root, { paths: new Set(wanted), matched });
      await this.attributesFail(root, checkout.gitDir, wanted, matched);
    }
  }
  /** Before a cycle writes the files of checkouts not installed yet (or a
   * reset writes its checkout again: `forced`), on a worker whose Git does
   * not run Git LFS: their lfs paths, by the attribute files of the result
   * and, for an installed checkout, its repository's `info/attributes`
   * (`lfsFilteredByFiles`, matching as its file system does), so
   * the apply step never writes real content there. Their Git writes the
   * pointers once installed. For an installed checkout whose attribute
   * files the result changes (`ours`: what the disk holds), the result's lfs
   * paths count beside the disk's (`union`): a rule and the first file it
   * covers can arrive together. */
  private async deliveryLfsPaths(result: string, roots: Iterable<string>, forced = false, ours?: string) {
    if (lfsSetup()) return;
    for (const root of roots) {
      const installed = this.installed.some((checkout) => checkout.root === root && checkout.gitDir);
      const entry = await entryAt(this.objects, result, root);
      if (!forced && installed) {
        const known = this.deliveryLfs.get(root);
        const before = ours ? await entryAt(this.objects, ours, root) : null;
        let changes = false;
        if (entry && isDirectoryMode(entry.mode) && !(before && isDirectoryMode(before.mode))) changes = true;
        else if (entry && isDirectoryMode(entry.mode) && before && entry.id !== before.id)
          await diffTrees(this.objects, before.id, entry.id, (file) => {
            if (this.isAttributesName(file.slice(file.lastIndexOf("/") + 1))) changes = true;
          });
        if (!changes) {
          if (known?.union) this.deliveryLfs.delete(root);
          continue;
        }
        if (known?.union && known.tree === entry!.id) continue;
      } else if (!entry || !isDirectoryMode(entry.mode)) continue;
      const known = this.deliveryLfs.get(root);
      if (known?.tree === entry!.id && !known.union) {
        known.forced ||= forced;
        continue;
      }
      const attributes: Array<{ path: string; data: Uint8Array }> = [];
      const files: string[] = [];
      for await (const file of listFiles(this.objects, entry!.id)) {
        files.push(file.path);
        // Under the name its Git opens it by (a link is none).
        if (file.mode !== "120000" && this.isAttributesName(file.path.slice(file.path.lastIndexOf("/") + 1)))
          attributes.push({ path: `${file.path.slice(0, file.path.lastIndexOf("/") + 1)}.gitattributes`, data: await this.objects.blob(file.id) });
      }
      // An installed checkout's repository's info/attributes counts too
      // (undefined: it cannot be read, so every file counts).
      const info = installed ? await this.repositoryAttributes(root) : null;
      const named = (!!info && NAMES_LFS_FILTER.test(info.toString("utf8"))) || attributes.some((file) => NAMES_LFS_FILTER.test(Buffer.from(file.data).toString("utf8")));
      const paths = info === undefined ? null : named ? await lfsFilteredByFiles(path.join(this.options.stateDirectory, "attributes"), attributes, files, { ...(info ? { info } : {}), ignoreCase: this.options.caseInsensitive }) : new Set<string>();
      // Git failing: none of its files is written until it is installed
      // (an installed checkout: none of the result's files).
      this.deliveryLfs.set(root, { tree: entry!.id, paths: paths ?? new Set(files), forced, ...(!forced && installed ? { union: true as const } : {}) });
    }
  }
  /** For status: each checkout's Git LFS pointers, those tracked over the
   * file limit that hold their pointer here too (no Git LFS here, or its
   * download failed). `gitLfs`: whether this worker's Git runs Git LFS,
   * which decides the remedy. */
  private lfsPointerReport() {
    const gitLfs = !!lfsSetup();
    const report: Array<{ checkout: string; files: number; paths: string[]; gitLfs: boolean }> = [];
    const roots = new Set([...this.lfsPointers.keys(), ...[...this.oversized].filter(([, files]) => files.pointers.length).map(([root]) => root)]);
    for (const checkout of [...roots].sort()) {
      const listed = [...new Set([...(this.lfsPointers.get(checkout) ?? []), ...(this.oversized.get(checkout)?.pointers ?? [])])].sort();
      if (listed.length) report.push({ checkout, files: listed.length, paths: listed.slice(0, 10).map((file) => `${checkout}/${file}`.slice(0, 4096)), gitLfs });
    }
    return report.slice(0, 50);
  }

  // ---- Reads for the rest of the worker -------------------------------------------

  /** Resolves once the workspace's files are on this worker: its first copy
   * is complete, or it stopped (the remediation works on what the disk
   * holds). Otherwise it waits for a cycle, and a cycle that fails refuses
   * it with that cycle's reason. */
  async whenReady(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (!this.lookFirst && (this.state.hydrated() || this.state.stop())) return;
      if (this.closed) throw new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true);
      if (attempt > 0) {
        const error = this.lastError;
        throw new WorkspaceError(error?.code ?? "not_initialized", `The workspace has not been copied to this worker yet${error ? `: ${error.message}` : ""}`, true);
      }
      await Promise.race([this.nextCycle(), new Promise<void>((resolve) => this.awaitingFiles.push(resolve))]);
    }
  }
  /** Whether the engine integrated the snapshot's files of a checkout
   * directory, all of them (not yet where an apply was cut short: Git around
   * a part of them would call the others deleted). A kept checkout's directory holds the branch a restore
   * lost, never the files of a branch listed there again, which come once it
   * moved aside: its row, or the row its move left, is no delivery. Nor is a
   * copy that an earlier release left, or wrote where a checkout still waits
   * to move. Nor, for `projectId`, that of another project, which waits to leave
   * the name to this one. */
  delivered(directory: string, projectId: string): boolean {
    return !this.copies.has(directory) && ![...this.waitingMoves.values()].some(({ to }) => to === directory) && this.isWholeAt(directory, projectId);
  }
  /** Whether the engine has a checkout of the project at `directory`. */
  holds(directory: string, projectId: string): boolean {
    return this.state.checkouts().some((row) => row.directory === directory && (!row.projectId || row.projectId === projectId));
  }
  /** Whether a checkout of the project is at `directory` with all of its files. */
  private isWholeAt(directory: string, projectId: string): boolean {
    const row = this.state.checkouts().find((held) => held.directory === directory);
    return !!row && (!row.projectId || row.projectId === projectId) && !this.state.incomplete().includes(directory) && !this.restoreKept().some((entry) => entry.branchId === row.branchId && (entry.aside?.from ?? entry.directory) === directory);
  }
  /** Whether the checkout at `from` is used there for now, though a request
   * has its branch at `to`: it waits to move there, or the request is from
   * before it moved. Where two projects take each other's names, another
   * branch's checkout is at `to` still, or is by now. */
  staysAt(from: string, to: string, projectId: string): boolean {
    const rows = this.state.checkouts(), branchAt = (directory: string) => rows.find((row) => row.directory === directory)?.branchId, branch = branchAt(from);
    if (!this.isWholeAt(from, projectId) || this.copies.has(from) || [...this.waitingMoves].some(([waits, next]) => next.to === from && branchAt(waits) === branch)) return false;
    return this.waitingMoves.get(from)?.to === to || branchAt(to) !== branch || !this.delivered(to, projectId);
  }
  /** Whether the checkout at `directory` waits to move to its new place. Its
   * files are not synchronized until then, so its history isn't either. */
  waits(directory: string): boolean {
    return this.elsewhere.has(directory) || this.misspelled.has(directory) || this.strangers.has(directory);
  }
  /** What it waits for, as the log says it. Null for one that doesn't wait, or
   * whose new name this disk can't hold. */
  waitsFor(directory: string): string | null {
    const waiting = this.waitingMoves.get(directory);
    if (waiting) return waiting.said || null;
    return this.strangers.has(directory) ? `another project's folder is in the place of ${directory}` : this.waits(directory) ? `the folder of ${directory} gets its project's new name first` : null;
  }
  /** Whether the workspace's file system ignores letter case (probed when the engine opened). */
  ignoresCase(): boolean {
    return this.options.caseInsensitive;
  }
  /** Whether the current snapshot, read from storage now (without moving
   * this worker's slot), lists `directory` as a checkout of the project. A reset writes a
   * directory's files from that snapshot itself (`restoreDirectory`), so it
   * needs only this, not the directory's delivery. */
  async listsCheckout(directory: string, projectId: string): Promise<boolean> {
    return (await this.options.store.get()).checkouts[directory]?.projectId === projectId;
  }
  /** The worker's report: `workerState.workspace`, with what
   * `r5dctl workspace status` shows. */
  report() {
    const base = this.state.base();
    const lastPublish = this.state.meta("lastPublish");
    const watching = this.watcher?.state();
    const stop = this.state.stop();
    const lfsPointers = this.lfsPointerReport();
    const lfsAttributesUnknown = this.attributeFailureReport();
    const gitTooOld = gitBelowMinimum();
    // Kept checkouts moved aside: only when there are some, an older
    // server's strict schema knows no such field.
    const keptAside = this.restoreKept().flatMap((entry) => (entry.aside && Number.isFinite(Date.parse(entry.aside.at)) && entry.directory.length <= 4096 && entry.aside.from.length <= 4096
      ? [{ directory: entry.directory, checkout: entry.aside.from, commit: entry.aside.commit && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(entry.aside.commit) ? entry.aside.commit : null, since: entry.aside.at, ...(entry.aside.otherProject ? { otherProject: true as const } : {}) }]
      : [])).slice(0, 50);
    return {
      baseSequence: base?.sequence ?? 0,
      hydrated: this.isComplete(),
      stopped: stop?.kind ?? null,
      // What stopped it, for `r5dctl workspace status`.
      stop: stop ? { code: stop.code.slice(0, 100), message: stop.message.slice(0, 600), since: stop.since, incidentId: stop.incidentId } : null,
      currentSequence: Math.max(this.current?.sequence ?? 0, this.observed?.sequence ?? 0, base?.sequence ?? 0),
      dirty: this.dirty.counts(),
      lastPublish: lastPublish ? (JSON.parse(lastPublish) as { sequence: number; at: string }) : null,
      watcher: this.watcherReport(),
      lastError: this.lastError ? { code: this.lastError.code.slice(0, 100), message: this.lastError.message.slice(0, 600), at: this.lastError.at } : null,
      ...(this.oversized.size ? { oversized: this.oversizedReport() } : {}),
      ...(lfsPointers.length ? { lfsPointers } : {}),
      ...(lfsAttributesUnknown.length ? { lfsAttributesUnknown } : {}),
      ...(this.localKept.size ? { localFiles: this.localFilesReport() } : {}),
      ...(this.caseGroupsDecided.length || this.diskCollisions.size ? { caseCollisions: this.caseCollisionReport() } : {}),
      // Only when there are some, the first two on Windows alone.
      ...(this.unheldNames.length ? { unheldNames: this.namesReport(this.unheldNames) } : {}),
      ...(this.held.length || this.refused.size ? { heldFiles: this.heldReport() } : {}),
      ...(this.waitingCheckouts.length ? { waitingCheckouts: this.waitingCheckouts.slice(0, 50) } : {}),
      ...(keptAside.length ? { keptAside } : {}),
      // Only when this worker's Git is too old: older servers' strict schema
      // knows no such field.
      ...(gitTooOld ? { gitTooOld } : {}),
    };
  }
  stopped(): StopRow | null {
    return this.state.stop();
  }
  /** The watcher's part of the report: its mode, what it watches and why it
   * stopped; past the Linux watcher's limit, the subtrees it leaves
   * unwatched and that limit; and the scans that stand in for watching.
   * The last two only where they apply: an older server's strict schema knows
   * neither. */
  private watcherReport() {
    const watching = this.watcher?.state();
    const limit = watching?.unwatched?.limit;
    const scans = this.standInReport();
    return {
      mode: watching?.mode ?? ("none" as const),
      directories: watching?.directories ?? 0,
      error: (watching?.error ?? (this.watcher ? null : "not started"))?.slice(0, 600) ?? null,
      ...(watching?.unwatched && limit
        ? { unwatched: { subtrees: watching.unwatched.subtrees, limit: limit.directories, source: limit.source, maxUserWatches: limit.maxUserWatches, ...(limit.code ? { code: limit.code.slice(0, 40) } : {}) } }
        : {}),
      ...(scans ? { scans } : {}),
    };
  }
  /** The scans that stand in for watching, while they do: when the next is
   * due (to the second), and the last one: when it ended, how long it took,
   * and the directories and files beneath what it scanned. */
  private standInReport() {
    if (!this.standInKind() || this.state.stop()) return null;
    const last = this.standIn.last;
    const next = this.standIn.nextAt === Infinity ? null : new Date(Math.round((Date.now() + Math.max(0, this.standIn.nextAt - performance.now())) / 1000) * 1000).toISOString();
    return { next, last: last ? { at: last.at, seconds: Math.round(last.ms / 100) / 10, directories: last.directories, files: last.files } : null };
  }
  /** What a scan that stood in for watching found: how long building ours
   * took, whether it changed anything beneath its roots and in which scopes,
   * and, where each root was walked on its own, the directories and files
   * beneath them. */
  private measured(measure: ScanMeasure, ms: number, changes: ReadonlyArray<{ path: string }>) {
    measure.ms = ms;
    const roots = new Set(measure.roots);
    const beneath = (file: string) => {
      if (roots.has("")) return true;
      for (let directory = file; directory; directory = parentOf(directory)) if (roots.has(directory)) return true;
      return false;
    };
    const scopes = new Set<string>();
    for (const change of changes) if (beneath(change.path)) scopes.add(this.options.inclusion.scopeOf(change.path));
    measure.changed = scopes.size > 0;
    measure.changedScopes = [...scopes];
    // Another scan of the cycle held one of them: not counted apart.
    if (measure.walked?.size !== roots.size) {
      measure.directories = null;
      measure.files = null;
    }
  }
  /** Whether a cycle runs or waits to run. */
  busy() {
    return !!this.running;
  }
  /** `r5dctl workspace status`. */
  status() {
    const base = this.state.base();
    const stop = this.state.stop();
    const pending = this.dirty.pending();
    const lastPublish = this.state.meta("lastPublish");
    return {
      engine: "snapshots" as const,
      baseSequence: base?.sequence ?? 0,
      // The newest snapshot this worker knows of: read, announced or its own.
      currentSequence: Math.max(this.current?.sequence ?? 0, this.observed?.sequence ?? 0, base?.sequence ?? 0),
      hydrated: this.isComplete(),
      dirty: pending,
      stop: stop ? { kind: stop.kind, code: stop.code, message: stop.message, since: stop.since, incidentId: stop.incidentId, paths: stop.paths, evidence: stop.evidence } : null,
      conflicts: this.state.conflicts().slice(0, 50).map((conflict) => ({ path: conflict.path, kind: conflict.kind })),
      lastPublish: lastPublish ? (JSON.parse(lastPublish) as { sequence: number; at: string }) : null,
      lastCycle: this.lastCycle,
      lastError: this.lastError,
      watcher: { ...(this.watcher?.state() ?? { mode: "none" as const, directories: 0, error: "not started", since: null }), scans: this.standInReport() },
      files: this.state.statCount(),
      oversized: this.oversizedReport(),
      lfsPointers: this.lfsPointerReport(),
      lfsAttributesUnknown: this.attributeFailureReport(),
      localFiles: this.localFilesReport(),
      caseCollisions: this.caseCollisionReport(),
      unheldNames: this.namesReport(this.unheldNames),
      heldFiles: this.heldReport(),
      waitingCheckouts: this.waitingCheckouts,
      // Checkouts of branches a restore of the server's database lost, kept
      // as they are, out of synchronization.
      restoreKept: this.restoreKept(),
      // A Git older than the worker supports (MINIMUM_GIT): this worker does
      // not handle the files it takes from its own Git (tracked files over
      // the file limit, Git LFS pointers). Null when it will do.
      gitTooOld: gitBelowMinimum(),
    };
  }

  /** The engine's view of the disk for building ours; with `measure`, the
   * walks of its roots count the directories and files beneath them. */
  private disk(measure?: ScanMeasure): DiskSource {
    const inclusion = this.options.inclusion;
    // What takes no part is not even walked: it can be most of the workspace.
    const skips = (directory: string) => this.masked.has(directory);
    const walk = (directory: string) => walkIncluded(inclusion, directory, { holds: this.rules.holdsName, skips });
    const counted = measure ? new Set(measure.roots) : null;
    if (measure) {
      measure.directories = 0;
      measure.files = 0;
      measure.walked = new Set();
    }
    return {
      decide: (file, isDirectory) => inclusion.decide(file, isDirectory),
      walk: (directory) => (counted?.has(directory) ? countWalk(walk(directory), directory, measure!) : walk(directory)),
      skips,
      checkoutOf: (file) => inclusion.checkoutOf(file),
      isTracked: (file) => inclusion.isTracked(file),
      gitProvided: (file) => this.hasProvidedRecord(file),
      keptLfsPointer: (file, id, content) => this.keptLfsPointer(file, id, content),
    };
  }

  /** Starts no further cycle (a process handover or update is next). */
  halt() {
    this.closed = true;
    this.endBusyWait();
    // The store client's own waits for a busy storage end too: a cycle
    // running finishes with the refusal instead of waiting up to 14 s.
    this.options.store.halt?.();
    for (const timer of [this.timer, this.scanTimer, this.burstTimer, this.carryTimer, this.reportTimer, this.recheckTimer, this.seedTimer, this.keptRetryTimer, this.tailTimer, this.adoptTimer, this.watcherTimer, this.heldTimer, this.scannerTimer, this.leavingTimer, this.flushTimer, ...this.oversizedTimers.values(), ...this.attributeRechecks.values(), ...[...this.lfsRetries.values()].map((retry) => retry.timer)]) if (timer) clearTimeout(timer);
    this.oversizedTimers.clear();
    this.attributeRechecks.clear();
    // Kept (not due now): a run finishing meanwhile saves them as they are.
    for (const retry of this.lfsRetries.values()) retry.timer = null;
    this.timer = this.scanTimer = this.burstTimer = this.carryTimer = this.reportTimer = this.recheckTimer = this.seedTimer = this.keptRetryTimer = this.tailTimer = this.adoptTimer = this.watcherTimer = this.heldTimer = this.scannerTimer = this.leavingTimer = this.flushTimer = null;
  }
  /** Stops: no further cycle, the watcher closed, the work in progress
   * finished, the state database closed. Repeatable. */
  close() {
    this.closing ??= (async () => {
      this.halt();
      this.watcher?.close();
      await this.running?.catch(() => undefined);
      await this.lockTail.catch(() => undefined);
      await this.oversizedRun?.catch(() => undefined);
      this.state.close();
    })();
    return this.closing;
  }
}

/** The directories that take no part in a cycle, each with all that is in it.
 * There can be hundreds, and every file of a scan is asked about: the answer for
 * the folder it is in is kept. */
class Masks extends Set<string> {
  private asked: string | null = null;
  private answer = false;
  override add(directory: string) {
    this.asked = null;
    return super.add(directory);
  }
  override delete(directory: string) {
    this.asked = null;
    return super.delete(directory);
  }
  override clear() {
    this.asked = null;
    super.clear();
  }
  /** Whether `file` is one of them or in one, `except` left out. */
  covers(file: string, except?: string | ReadonlySet<string>): boolean {
    if (!this.size) return false;
    if (except !== undefined) return this.holds(file, except);
    if (this.has(file)) return true;
    const directory = parentOf(file);
    if (directory !== this.asked) {
      this.answer = this.holds(directory);
      this.asked = directory;
    }
    return this.answer;
  }
  private holds(file: string, except?: string | ReadonlySet<string>): boolean {
    for (let directory = file; directory; directory = parentOf(directory)) if (this.has(directory) && !(typeof except === "string" ? directory === except : except?.has(directory))) return true;
    return false;
  }
}

/** The files and links that somebody made where the server has a checkout's
 * folder, or one above it, since a branch was created: the merge finds them as
 * conflicts. But there are no two versions to choose from. This worker's would
 * delete the branch's files everywhere, so what is in the folder's place has to
 * go. (`displaced`, `ours.ts`, is about a folder that this worker had.) */
function placesTaken(S: WorkspaceSnapshot, { conflicts }: Pick<MergeResult, "conflicts">): RuleProblem[] {
  const listed = Object.keys(S.checkouts);
  return conflicts.flatMap(({ path: file, ours }) => (ours && !isDirectoryMode(ours.mode) && listed.some((directory) => within(directory, file)) ? [placeTaken(file, ours.mode === "120000")] : []));
}

/** A definite refusal of `prepareBranch`'s carry, with its evidence: the
 * caller (an agent creating a branch) can fix it. */
function carryRefusal(kind: "unsafe_content" | "large_diff", evidence: PublicationEvidence) {
  const primary = evidence.refusals[0]!;
  return Object.assign(new WorkspaceError(primary.code, refusalLine(primary, evidence.size), true), { evidence, kind });
}
/** What a checkout's index said of modes at the last saved cycle, where the
 * disk keeps none (meta `indexModes`, by checkout root): the Git directory it
 * lies in, the files it listed as executable or as links, by workspace path,
 * and the last own history step that is part of this (`IndexModeStep`). */
type KnownIndexModes = { gitDir: string; modes: Record<string, FileMode>; step?: string };
/** What own history steps since then make of modes (meta `indexModeSteps`, by
 * checkout root), by workspace path: every mode one of them gave the file
 * (null: an ordinary file, or none); all of it null where Git could not say,
 * and then the index is taken as it is. */
type IndexModeStep = { id: string; done: boolean; modes: Record<string, Array<FileMode | null>> | null };
/** A conflict as the state keeps it. */
function conflictRow(conflict: MergeConflict, sequence: number): ConflictRow {
  return { path: conflict.path, kind: conflict.kind, base: conflict.base, ours: conflict.ours, theirs: conflict.theirs, result: conflict.result, sequence };
}
/** A walk of `root` that counts what it yields into `measure`: directories
 * (`root` included), and files and links as files. */
async function* countWalk(walk: AsyncIterable<WalkItem>, root: string, measure: ScanMeasure): AsyncGenerator<WalkItem> {
  measure.walked?.add(root);
  for await (const item of walk) {
    if (!("problem" in item)) {
      if (item.kind === "dir") measure.directories = (measure.directories ?? 0) + 1;
      else measure.files = (measure.files ?? 0) + 1;
    }
    yield item;
  }
}
/** What a power failure left of a file the disk may not have held yet: what
 * `row` says, nothing, what the worker's own writes leave (`damaged`), or
 * what somebody wrote since (`changed`). Its ctime tells the last two apart:
 * no program can set it, and what the disk kept of a file is never newer than
 * what the worker saw. (A later one with the recorded mtime tells of a change
 * of its mode only.) It can be wrong: the clock was behind for a while, or
 * somebody moved an older folder there. So only a part of the content counts
 * as damaged, with zeros where the disk had nothing yet, another version that
 * `store` has, such as the one before, or another mode; anything else is
 * `unknown`. `ranOn`: `lookAfterStart`. */
async function afterPowerFailure(file: string, row: StatRow, store: LocalObjectStore, rules: DiskRules, ranOn: boolean): Promise<"intact" | "missing" | "damaged" | "changed" | "unknown"> {
  const stat = await fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (!stat) return "missing";
  if (ranOn && asRecorded(stat, row)) return "intact";
  const later = stat.ctimeNs > BigInt(row.ctime), mode = !rules.executableBit ? row.mode : stat.isSymbolicLink() ? "120000" : stat.mode & 0o100n ? "100755" : "100644";
  if ((!stat.isFile() && !stat.isSymbolicLink()) || (later && String(stat.mtimeNs) !== row.mtime)) return "changed";
  // Its content is right; its mode is too, unless it is that of a version before.
  const right = later || mode === row.mode ? "intact" : "damaged";
  if (stat.isFile() && stat.size === BigInt(row.size) && (await hashFile(file, row.size)) === row.id) return right;
  if (!stat.size) return "damaged";
  if (stat.size > BigInt(WORKSPACE_LIMITS.fileBytes)) return "unknown";
  const held = stat.isSymbolicLink() ? await fs.readlink(file, { encoding: "buffer" }) : await fs.readFile(file), id = objectId("blob", held);
  if (id === row.id) return right;
  const whole = await store.blob(row.id).catch((error: unknown) => (error instanceof MissingObjectError ? null : Promise.reject(error)));
  return (whole && isPartOf(held, whole)) || (await store.verify(id).then(() => true, () => false)) ? "damaged" : "unknown";
}
/** `value` for something this user may not read, or the disk can't; any other error goes on. */
function unlessUnreadable<T>(error: unknown, value: T): T {
  if (heldByProgram(error) || ["EACCES", "EPERM", "EIO"].includes((error as NodeJS.ErrnoException | null)?.code ?? "")) return value;
  throw error;
}
/** Bytes as a person reads them: "4.1 GiB", "512 KiB". */
function formatBytes(bytes: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${bytes.toLocaleString("en-US")} bytes` : `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}
const CONFLICT_RULES: Record<string, string> = {
  text: "both this worker and another one changed it since this worker last synchronized; conflict markers were written into it",
  binary: "both this worker and another one changed this binary file; this worker's version stays on disk",
  symlink: "both this worker and another one changed this symbolic link; this worker's version stays on disk",
  file_directory: "is a file on one side and a directory on the other; this worker's version stays on disk",
  delete_modify: "one side deleted it while the other changed it; this worker's version stays on disk",
  mode: "both sides set its executable bit differently; this worker's mode stays",
  too_large: "both sides changed it, and it is too large to merge line by line (over 32 MiB, or a result past the file limit); this worker's version stays on disk",
  merge_failed: "both sides changed it and the line merge failed; this worker's version stays on disk",
  first_copy: "this worker held the file before its first copy of the workspace arrived, and it differs from the synchronized one; this worker's version stays on disk",
  ignored_tracked: "another worker stopped synchronizing it because its .gitignore change excludes it, but this worker's index tracks it; this worker's version stays on disk (confirm to synchronize it again, or delete it here first)",
};
/** A conflict from a case-only rename onto a name another worker holds:
 * what is on disk depends on what conflicted. */
function caseRenameRule(kind: MergeConflict["kind"] | "case_directory"): string {
  const what = kind === "case_directory" ? "directory" : "file";
  const rule = `this worker renamed a ${what} onto another worker's name that differs from it only in case, which this file system cannot hold beside it`;
  // Deleting it instead deletes nothing elsewhere (`caseRestores`).
  const resolve = `rename it back, or delete it (nothing is deleted elsewhere: this worker's own ${what} returns under its old name)`;
  if (kind === "case_directory") return `${rule}; nothing of the two was merged; ${resolve}`;
  return `${rule}; ${kind === "text" ? "conflict markers were written into it" : "this worker's version stays on disk"}; ${resolve}`;
}
/** A synchronization conflict as evidence. `caseCollision`: what a
 * case-only rename onto another worker's name collided with. */
function conflictRefusal(conflicts: Array<{ path: string; kind: MergeConflict["kind"] | "case_directory" }>, caseCollision?: (path: string) => { names: string[]; held: string } | null): PublicationRefusal {
  return {
    code: "sync_conflict",
    rule: "Files both this worker and another worker changed since they last synchronized: text files hold conflict markers, other files keep this worker's version, until someone resolves them",
    paths: conflicts.slice(0, 50).map((conflict) => {
      const collision = caseCollision?.(conflict.path) ?? null;
      return {
        path: conflict.path.slice(0, 16_384),
        rule: collision || conflict.kind === "case_directory" ? caseRenameRule(conflict.kind) : CONFLICT_RULES[conflict.kind] ?? "both this worker and another one changed it",
        ...(collision ? { caseCollision: collision } : {}),
      };
    }),
    omitted: Math.max(0, conflicts.length - 50),
  };
}
