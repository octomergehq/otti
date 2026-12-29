/**
 * The per-path three-way merge: base (the snapshot this
 * worker last integrated, or the empty tree), ours (this worker's files now)
 * and theirs (the current snapshot) give the result that the cycle applies
 * to disk and publishes (README, the cycle's steps 5 and 6).
 *
 * The three trees are walked together and equal subtrees are skipped: where
 * ours equals theirs the result takes it, where base equals ours it takes
 * theirs, where base equals theirs it takes ours. The walk descends only
 * where all three differ, and only there writes new trees, bottom-up. Per
 * path:
 *
 * | Situation | Result |
 * | --- | --- |
 * | Only one side changed the path | That side |
 * | Both changed it the same way | That version |
 * | Both changed a text file differently | A line merge (`git merge-file --diff3`): clean, the merged file; overlapping, a `text` conflict whose file holds conflict markers; a version over `LINE_MERGE_MAX_BYTES`, a `too_large` conflict keeping ours |
 * | Both added a text file with different content | The same line merge against an empty base |
 * | Binary content, a symbolic link, a file against a directory, a deletion against a modification | A conflict; the result keeps ours, so this worker's version stays on its disk |
 * | Only one side changed the executable bit | That side's mode, also when the content line-merges |
 *
 * - **Text**: none of the versions has a NUL byte in its first 8,000 bytes.
 *   This is Git's own test, so `git merge-file` never refuses as binary a
 *   file this calls text.
 * - **Renames** are not detected: a move is a deletion plus an addition.
 * - **A directory deleted** on one side while the other changed files
 *   beneath it merges per path: a deletion against each modification is a
 *   `delete_modify` conflict, unchanged files go.
 * - **A file or link on one side and a directory on another** at the same
 *   path: the directories' contents merge per path as above, and so do the
 *   files and links at the path itself. It is a `file_directory` conflict
 *   when both leave something there (the result keeps ours: its file or
 *   link, or else the merged directory), or when one side changed the file
 *   the other replaced with a directory.
 * - **Empty directories** are dropped from the result except where
 *   `keepEmpty` says (a checkout's root). The root is always a tree, and may
 *   be the empty tree.
 *
 * Every tree the merge builds and every blob a line merge produces is
 * written to the store; entries taken from the inputs reuse their objects.
 * A conflict holds the path's entries in the three trees and in the result:
 * objects the store holds (base and ours, the fetched theirs, the merge's
 * results), which the engine retains while the conflict is recorded. Any of
 * them may be a directory (mode 40000, a tree id): ours, theirs or the result
 * only in a `file_directory` conflict, the base also where both sides
 * replaced a directory with files that conflict.
 */
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { WorkspaceError } from "../contracts";
import { gitResult } from "../files";
import { removeDirectory } from "../host-files";
import { EMPTY_TREE_ID, WORKSPACE_LIMITS, type FileMode, type TreeEntry } from "./format";
import type { LocalObjectStore } from "./objects";
import { isDirectoryMode, joinPath, sameEntry, type FileEntry, type PathEntry } from "./tree";

/**
 * Why a path conflicted; one conflict per path. An add/add conflict is any
 * of these with `base: null`.
 * - `text`: both sides changed a text file differently (or added it with
 *   different content) and the line merge overlapped. The result holds the
 *   line merge with conflict markers (`CONFLICT_LABELS`), with the merged
 *   mode (ours' where both set it differently).
 * - `binary`: both sides changed or added a regular file differently and
 *   one of its versions is binary. The result holds ours.
 * - `symlink`: both sides changed or added the path differently and at
 *   least one of them is a symbolic link there. The result holds ours.
 * - `file_directory`: one side has a file or link where the other has a
 *   directory. The result holds ours: its file or link, or its directory as
 *   merged per path.
 * - `delete_modify`: one side deleted what the other changed (content,
 *   mode or link target). The result holds ours: the changed version, or
 *   nothing where this worker deleted it.
 * - `mode`: both sides set the executable bit differently on a file that
 *   has no regular file in the base (added on both sides, or replacing a
 *   link or directory), and the contents are equal or merge cleanly. The
 *   result holds that content with ours' mode.
 * - `too_large`: the file is too large to merge line by line: a version
 *   over `LINE_MERGE_MAX_BYTES`, or a result that would exceed the file
 *   limit (a conflict holds all three versions). The result holds ours.
 * - `merge_failed`: `git merge-file` did not finish (its deadline, a
 *   signal) or exited with a failure. The result holds ours, so the same
 *   inputs stop the worker for a remediation instead of failing every cycle.
 * - `first_copy` (with `firstCopy`): a regular file this worker already held
 *   when its first copy of the workspace arrived, which its base lacks (the
 *   empty base of a first copy, or one an earlier release imported without
 *   it), differs from the
 *   snapshot's. The result holds ours: a first copy keeps an
 *   existing file that differs and makes its path a conflict.
 * - `ignored_tracked` (made by the engine, `removals.ts`, never by this
 *   merge): another worker's `.gitignore` change made it stop synchronizing
 *   a file this worker's index tracks. The result holds ours.
 */
export type MergeConflictKind = "text" | "binary" | "symlink" | "file_directory" | "delete_modify" | "mode" | "too_large" | "merge_failed" | "first_copy" | "ignored_tracked";

export type MergeConflict = {
  path: string;
  kind: MergeConflictKind;
  /** The path's entry in each tree, null where it is absent. */
  base: PathEntry | null;
  ours: PathEntry | null;
  theirs: PathEntry | null;
  /** What the result holds at the path. */
  result: PathEntry | null;
};

export type MergeResult = {
  /** The result's root tree. */
  root: string;
  /** Conflicted paths, in path order; empty when the merge is clean. */
  conflicts: MergeConflict[];
  /** Paths whose result is a clean line merge of both sides' changes, in
   * path order. A conflicted path is never listed here. */
  merged: string[];
};

export type MergeTreesInput = {
  store: LocalObjectStore;
  /** The base snapshot's root tree, or `EMPTY_TREE_ID` when there is none. */
  base: string;
  /** This worker's files now. */
  ours: string;
  /** The current snapshot's root. */
  theirs: string;
  /** Whether the directory at this workspace path stays in the result when
   * it is left empty: a checkout's root. Never asked for the root. */
  keepEmpty: (path: string) => boolean;
  /** A private directory (0700): each call makes one `merge-*` directory
   * in it for the line merges' files and removes it before it returns (best
   * effort: the engine may empty this directory when it starts). */
  tempDirectory: string;
  /** Deadline of one line merge. */
  timeoutMs?: number;
  /** A worker's first cycle (hydration): two regular files added on both
   * sides with different content are a `first_copy` conflict keeping ours,
   * not a line merge. */
  firstCopy?: boolean;
};

/** The labels on conflict markers: `<<<<<<< this worker` before ours,
 * `||||||| base` before the base and `>>>>>>> synchronized workspace` after
 * theirs (the current snapshot). */
export const CONFLICT_LABELS = Object.freeze({ ours: "this worker", base: "base", theirs: "synchronized workspace" });
/** A file is text when none of its versions has a NUL byte in
 * its first 8,000 bytes (Git's `buffer_is_binary`). */
export const TEXT_PROBE_BYTES = 8000;
/** Deadline of one line merge. On a server CPU, `git merge-file` takes
 * 0.4–1 s for 32 MiB files with scattered edits or a rewrite, and up to
 * 14 s when the sides moved or shuffled many blocks of source code (lines
 * that repeat often); this leaves room for slower machines. */
export const LINE_MERGE_TIMEOUT_MS = 120_000;
/** Text files larger than this are not merged line by line (a `too_large`
 * conflict keeps ours instead). `git merge-file` holds about 12 times a
 * version's size in memory, measured on a Linux x64 server (Git 2.43): 32 MiB
 * peaks at 0.4–0.5 GB and takes 0.8–7 s; 128 MiB at 1.5–2 GB and 4–63 s
 * (blocks that moved). Within the file limit of 128 MiB, a worker merges
 * what it merged before the limit grew. */
export const LINE_MERGE_MAX_BYTES = 32 * 1024 * 1024;

/** Why a line merge failed: it passed its deadline, Git was killed (out of
 * memory), Git exited with an error code (not 0–127; 127 caps the conflict
 * count), or Git did not start. */
export type MergeFailure = "deadline" | "killed" | "exited" | "spawn";

/** A line merge that failed. `mergeTrees` returns no result, so nothing of
 * the merge can be applied; the objects it already wrote are unreferenced.
 * The same inputs fail the same way: a deadline or a kill recurs on every
 * cycle until one side of the file changes. */
export class MergeFailedError extends WorkspaceError {
  constructor(
    readonly path: string,
    readonly reason: MergeFailure,
    detail: string,
  ) {
    super("merge_failed", `The line merge of ${JSON.stringify(path)} failed: ${detail}`);
    this.name = "MergeFailedError";
  }
}

export const isText = (data: Uint8Array) => data.subarray(0, TEXT_PROBE_BYTES).indexOf(0) < 0;

/** Characters Git's `isspace` accepts after a marker: space, tab, LF, VT, FF, CR. */
const MARKER_END = new Set([0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d]);
/** The marker a line starts with: seven `<`, `|`, `=` or `>`, then the end
 * of the line or a space and a label (Git's `is_conflict_marker`). */
function markerAt(text: Buffer, at: number): number | null {
  const first = text[at]!;
  if (first !== 0x3c && first !== 0x7c && first !== 0x3d && first !== 0x3e) return null;
  let run = 1;
  while (run < 7 && text[at + run] === first) run++;
  return run === 7 && (at + 7 === text.length || MARKER_END.has(text[at + 7]!)) ? first : null;
}
/** Whether `data` holds a conflict as Git writes one: a line of seven `<`
 * (a label may follow), later a line of seven `=`, later a line of seven
 * `>`; diff3's base section (seven `|`) may come between the first two.
 * This engine's labels, `git merge-file`'s and the commit ids `git
 * merge-tree` writes (conflicts an earlier release wrote) all match. Only a
 * whole block counts: a lone line that looks like a marker (a Markdown
 * heading's underline, quoted mail) is no conflict, so such a file can be
 * confirmed. */
export function hasConflictMarkers(data: Uint8Array): boolean {
  const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // 0: before a block; 1: inside ours (or the base), until `=======`; 2: inside theirs, until `>>>>>>>`.
  let state = 0;
  for (let at = 0; at < text.length; ) {
    const marker = markerAt(text, at);
    if (marker === 0x3c) state = 1;
    else if (marker === 0x3d && state === 1) state = 2;
    else if (marker === 0x3e && state === 2) return true;
    const newline = text.indexOf(0x0a, at);
    if (newline < 0) break;
    at = newline + 1;
  }
  return false;
}

/** Merges base, ours and theirs (tree ids) per path. */
export async function mergeTrees(input: MergeTreesInput): Promise<MergeResult> {
  const merge = new TreeMerge(input);
  try {
    const root = await merge.root();
    const byPath = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));
    return { root, conflicts: merge.conflicts.sort((left, right) => byPath(left.path, right.path)), merged: merge.merged.sort(byPath) };
  } finally {
    await merge.cleanup();
  }
}

type LeafOutcome = { entry: FileEntry | null; kind?: MergeConflictKind; merged?: true };
type LineMerge = { kind: "clean"; id: string } | { kind: "conflict"; id: string } | { kind: "binary" } | { kind: "too_large" } | { kind: "failed"; error: MergeFailedError };

const SYMLINK = "120000";
const EMPTY = Buffer.alloc(0);
const directoryOf = (entry: PathEntry | null) => (entry && isDirectoryMode(entry.mode) ? entry : null);
const leafOf = (entry: PathEntry | null) => (entry && !isDirectoryMode(entry.mode) ? (entry as FileEntry) : null);
const copy = (entry: PathEntry | null): PathEntry | null => entry && { mode: entry.mode, id: entry.id };

class TreeMerge {
  readonly conflicts: MergeConflict[] = [];
  readonly merged: string[] = [];
  private scratch: string | null = null;
  private merges = 0;
  constructor(private readonly input: MergeTreesInput) {}

  async root(): Promise<string> {
    const { base, ours, theirs } = this.input;
    if (ours === theirs || base === theirs) return ours;
    if (base === ours) return theirs;
    return (await this.directory("", base, ours, theirs)) ?? EMPTY_TREE_ID;
  }

  /** Best effort: a scratch directory left behind holds only this call's
   * files, in the engine's private temporary directory. */
  async cleanup() {
    if (this.scratch) await removeDirectory(this.scratch, { force: true }).catch(() => {});
  }

  /** Merges three directories (null where a side has none) and writes the
   * result's tree: null when nothing is left and the directory is not kept. */
  private async directory(directory: string, base: string | null, ours: string | null, theirs: string | null): Promise<string | null> {
    const [b, o, t] = await Promise.all([this.entries(base), this.entries(ours), this.entries(theirs)]);
    const entries: TreeEntry[] = [];
    for (const name of [...new Set([...b.keys(), ...o.keys(), ...t.keys()])].sort()) {
      const path = joinPath(directory, name);
      const entry = this.kept(path, await this.entry(path, b.get(name) ?? null, o.get(name) ?? null, t.get(name) ?? null));
      if (entry) entries.push({ name, mode: entry.mode, id: entry.id });
    }
    if (!entries.length && directory && !this.input.keepEmpty(directory)) return null;
    return this.input.store.putTree(entries, directory);
  }

  private async entries(tree: string | null): Promise<Map<string, PathEntry>> {
    const entries = new Map<string, PathEntry>();
    if (tree) for (const entry of await this.input.store.tree(tree)) entries.set(entry.name, { mode: entry.mode, id: entry.id });
    return entries;
  }

  /** An empty directory stays only where `keepEmpty` says. */
  private kept(path: string, entry: PathEntry | null): PathEntry | null {
    return entry && isDirectoryMode(entry.mode) && entry.id === EMPTY_TREE_ID && !this.input.keepEmpty(path) ? null : entry;
  }

  private async entry(path: string, base: PathEntry | null, ours: PathEntry | null, theirs: PathEntry | null): Promise<PathEntry | null> {
    if (sameEntry(ours, theirs) || sameEntry(base, theirs)) return ours;
    if (sameEntry(base, ours)) return theirs;
    const [bd, od, td] = [directoryOf(base), directoryOf(ours), directoryOf(theirs)];
    const [bl, ol, tl] = [leafOf(base), leafOf(ours), leafOf(theirs)];
    if (!bl && !ol && !tl) return this.directories(path, bd, od, td);
    let outcome: LeafOutcome, result: PathEntry | null;
    if (!bd && !od && !td) {
      outcome = await this.leaf(path, bl, ol, tl, false, false);
      result = outcome.entry;
    } else {
      // A file or link on one side, a directory on another: the directories'
      // contents and the files at the path merge separately.
      const directory = await this.directories(path, bd, od, td);
      outcome = await this.leaves(path, bl, ol, tl, !!od, !!td);
      result = outcome.entry ?? directory;
      if (outcome.entry && directory) {
        // Both leave something: the result keeps ours. Here ours has either
        // the file (the directory is theirs) or the directory (the file is theirs).
        outcome = { entry: outcome.entry, kind: "file_directory" };
        result = ol ?? directory;
      }
    }
    if (outcome.kind) this.conflicts.push({ path, kind: outcome.kind, base: copy(base), ours: copy(ours), theirs: copy(theirs), result: copy(result) });
    else if (outcome.merged) this.merged.push(path);
    return result;
  }

  /** The directories' part of a path, skipping equal sides as the walk does. */
  private async directories(path: string, base: PathEntry | null, ours: PathEntry | null, theirs: PathEntry | null): Promise<PathEntry | null> {
    if (sameEntry(ours, theirs) || sameEntry(base, theirs)) return this.kept(path, ours);
    if (sameEntry(base, ours)) return this.kept(path, theirs);
    const id = await this.directory(path, base?.id ?? null, ours?.id ?? null, theirs?.id ?? null);
    return this.kept(path, id ? { mode: "40000", id } : null);
  }

  /** The files' and links' part of a path, skipping equal sides as the walk does. */
  private leaves(path: string, base: FileEntry | null, ours: FileEntry | null, theirs: FileEntry | null, oursDirectory: boolean, theirsDirectory: boolean): Promise<LeafOutcome> | LeafOutcome {
    if (sameEntry(ours, theirs) || sameEntry(base, theirs)) return { entry: ours };
    if (sameEntry(base, ours)) return { entry: theirs };
    return this.leaf(path, base, ours, theirs, oursDirectory, theirsDirectory);
  }

  /** A file or link where base, ours and theirs all differ. `oursDirectory`
   * and `theirsDirectory` tell that a side's file is absent because it has a
   * directory at the path. */
  private async leaf(path: string, base: FileEntry | null, ours: FileEntry | null, theirs: FileEntry | null, oursDirectory: boolean, theirsDirectory: boolean): Promise<LeafOutcome> {
    if (!ours || !theirs) return { entry: ours, kind: (!ours && oursDirectory) || (!theirs && theirsDirectory) ? "file_directory" : "delete_modify" };
    if (ours.mode === SYMLINK || theirs.mode === SYMLINK) return { entry: ours, kind: "symlink" };
    // Two regular files: the executable bit and the content merge separately.
    // Both sides can set the bit differently only where the base holds no
    // regular file.
    let mode: FileMode = ours.mode, modeClash = false;
    if (ours.mode !== theirs.mode) {
      if (base?.mode === ours.mode) mode = theirs.mode;
      else if (base?.mode !== theirs.mode) modeClash = true;
    }
    // A link's target is no file content: replacing a link merges as an addition.
    const baseFile = base && base.mode !== SYMLINK ? base : null;
    let id: string, merged = false;
    if (ours.id === theirs.id || baseFile?.id === theirs.id) id = ours.id;
    else if (baseFile?.id === ours.id) id = theirs.id;
    else if (!base && this.input.firstCopy) return { entry: ours, kind: "first_copy" };
    else {
      const line = await this.lineMerge(path, baseFile?.id ?? null, ours.id, theirs.id);
      if (line.kind === "binary" || line.kind === "too_large" || line.kind === "failed") return { entry: ours, kind: line.kind === "failed" ? "merge_failed" : line.kind };
      if (line.kind === "conflict") return { entry: { mode, id: line.id }, kind: "text" };
      id = line.id;
      merged = true;
    }
    if (modeClash) return { entry: { mode, id }, kind: "mode" };
    return merged ? { entry: { mode, id }, merged } : { entry: { mode, id } };
  }

  /**
   * `git merge-file --diff3` of three blobs (a null base is the empty file).
   * The versions go to private files, one in memory at a time (the store
   * reads at most 32 MiB per object); Git writes the result over ours' file
   * (not to standard output: a conflict holds all three versions, which can
   * pass the output bound of `gitResult`), and the result is read only when
   * it fits the file limit.
   */
  private async lineMerge(path: string, base: string | null, ours: string, theirs: string): Promise<LineMerge> {
    this.scratch ??= await fs.mkdtemp(join(this.input.tempDirectory, "merge-"));
    const directory = this.scratch;
    // Names of their own per merge, so a file a failed removal left never collides.
    const names = [`${this.merges}-ours`, `${this.merges}-base`, `${this.merges}-theirs`] as const;
    this.merges++;
    const files = names.map((name) => join(directory, name));
    try {
      for (const [file, id] of [[files[1]!, base], [files[0]!, ours], [files[2]!, theirs]] as const) {
        if (!id) {
          await fs.writeFile(file, EMPTY, { mode: 0o600, flag: "wx" });
          continue;
        }
        // The text test first, then the size: a binary file stays a binary conflict.
        if (!isText(await this.input.store.blobHead(id, TEXT_PROBE_BYTES))) return { kind: "binary" };
        if ((await this.input.store.size(id)) > LINE_MERGE_MAX_BYTES) return { kind: "too_large" };
        await this.input.store.blobToFile(id, file, { mode: 0o600 });
      }
      const args = ["merge-file", "-q", "--diff3", "-L", CONFLICT_LABELS.ours, "-L", CONFLICT_LABELS.base, "-L", CONFLICT_LABELS.theirs, ...names];
      const timeoutMs = this.input.timeoutMs ?? LINE_MERGE_TIMEOUT_MS;
      const started = performance.now();
      let code: number;
      try {
        // The ceiling keeps Git from finding a repository (and its configuration) above the scratch directory.
        ({ code } = await gitResult(directory, args, undefined, { timeoutMs, env: { GIT_CEILING_DIRECTORIES: dirname(directory) } }));
      } catch (error) {
        // `gitResult` rejects with a WorkspaceError when it killed Git (its
        // deadline) or Git died of a signal, and with the spawn error otherwise.
        // A Git that cannot run at all fails the merge; one that failed on
        // these inputs conflicts the path, which keeps ours.
        if (!(error instanceof WorkspaceError)) throw new MergeFailedError(path, "spawn", `git merge-file did not start: ${error instanceof Error ? error.message : String(error)}`);
        if (performance.now() - started >= timeoutMs) return { kind: "failed", error: new MergeFailedError(path, "deadline", `git merge-file did not finish within ${timeoutMs} ms`) };
        return { kind: "failed", error: new MergeFailedError(path, "killed", "git merge-file was killed") };
      }
      if (code < 0 || code > 127) return { kind: "failed", error: new MergeFailedError(path, "exited", `git merge-file exited with ${code}`) };
      if ((await fs.stat(files[0]!)).size > WORKSPACE_LIMITS.fileBytes) return { kind: "too_large" };
      const id = await this.input.store.putBlobFile(files[0]!);
      return code === 0 ? { kind: "clean", id } : { kind: "conflict", id };
    } finally {
      // Best effort, so it never replaces the merge's outcome; what stays goes with the scratch directory.
      await Promise.allSettled(files.map((file) => fs.rm(file, { force: true })));
    }
  }
}
