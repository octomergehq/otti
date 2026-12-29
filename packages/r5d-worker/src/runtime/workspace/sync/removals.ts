/**
 * Scope changes a cycle carries into the snapshot (README, "Scope changes"):
 * what leaves the snapshot although no worker deleted it, decided after the
 * merge and before the large-content rule, the apply step and the
 * publication.
 *
 * - **Ignore rules** (the user's option (a): newly ignored files stop
 *   synchronizing). The worker whose publication changes a `.gitignore`
 *   removes, in that same publication, the files the change newly excludes
 *   under the synchronized rules (`ignore-changes.ts`), unless its index
 *   tracks them or is not read (an unread index counts as tracking). A
 *   receiver tells such a removal from a deletion by the same test on its
 *   base and the snapshot (the change and its removals are one snapshot): a
 *   path its index tracks becomes an `ignored_tracked` conflict, which keeps
 *   its file; any other is dropped from its base and disk tree, and its file
 *   stays on disk. Only a rule change removes; a path that arrives already
 *   excluded stays as it is. A new file the receiver has not published yet
 *   is dropped too: a rule that arrives while a stop keeps it back means it
 *   as well. A reverted rule brings the files back as additions.
 * - **Gitfiles**: a file or link named `.git` inside a checkout is Git data
 *   (a submodule's or a worktree's `gitdir:` pointer, of this worker only),
 *   never synchronized (`scope.ts`). One the snapshot or the disk tree holds
 *   (published before this rule existed) is dropped; a regular file this
 *   worker wrote from the snapshot, unchanged since, that points at no Git
 *   directory this worker has (another worker's) is deleted from disk
 *   (`remove`).
 * - **Gitlinks**: entries beneath a path that became a gitlink in this
 *   worker's index (a submodule added) are dropped as an ignore rule's are:
 *   their files stay on disk.
 *
 * Dropped paths leave the result, ours and the stat cache; the disk keeps
 * them (except `remove`). Nothing here deletes or overwrites a file the
 * user made.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { isCheckoutGitEntry } from "./format";
import { changedIgnoreDirectories, newlyIgnored } from "./ignore-changes";
import type { LocalObjectStore } from "./objects";
import { diffTrees, editTree, entryAt, isDirectoryMode, joinPath, listFiles, parentOf, type FileEntry, type PathEntry } from "./tree";

/** Whether this worker's index of the path's checkout tracks it; `unknown`
 * while that index is not read (no Git metadata yet, or unreadable). A path
 * outside every checkout is never tracked. */
export type Tracking = "tracked" | "untracked" | "unknown";

export type ScopeChangeInput = {
  store: LocalObjectStore;
  workspaceRoot: string;
  /** The cycle's trees, the masked directories left out: the base, ours
   * (the disk tree), theirs (the snapshot) and the merge's result. */
  base: string;
  ours: string;
  theirs: string;
  result: string;
  /** Whether a directory is a checkout root or lies above one. */
  isHolder: (directory: string) => boolean;
  /** The checkout root holding a path (a checkout root holds itself), or null. */
  checkoutOf: (path: string) => string | null;
  /** The Git directories of the checkout at a root on this worker (absolute:
   * its worktree's and its repository's), null while it is not installed. */
  ownGitDirectories: (root: string) => readonly string[] | null;
  tracking: (path: string) => Promise<Tracking>;
  /** The keys (`fold`ed paths) of gitlinks that are new in this worker's
   * indexes since the last cycle that saved. */
  newGitlinks: readonly string[];
  /** The key of a path in an index (ASCII-folded on a case-insensitive filesystem). */
  fold: (path: string) => string;
  /** Look for gitfiles in the whole of the base, ours and theirs, not only
   * where theirs differs from the base (once, the first cycle of a release
   * that knows the rule). */
  sweepGitfiles: boolean;
  /** Checkouts installed since the last cycle: their gitfiles are looked for
   * whole too (a foreign one is deleted only once the checkout's own Git
   * directories are known). */
  sweepRoots?: readonly string[];
};

export type ScopeChanges = {
  /** Paths the result, ours and the stat cache drop; the disk keeps them. */
  drop: Set<string>;
  /** Of `drop`, what this worker's own `.gitignore` change removes: valid
   * only with the result's `.gitignore` files published as they are. */
  forRules: Set<string>;
  /** Gitfiles to delete from disk where it still holds the stat cache's entry, and to drop. */
  remove: Map<string, FileEntry>;
  /** Removals for ignore rules of files this worker's index tracks: the
   * result keeps ours, as an `ignored_tracked` conflict. */
  guarded: Array<{ path: string; base: PathEntry | null; ours: FileEntry }>;
  /** For the log (`kept`: of the removed files, those this worker's disk holds). */
  counts: { removedForRules: number; keptForRules: number; keptTracked: number; acceptedForRules: number; neverPublished: number; gitfiles: number; beneathGitlinks: number };
};

const GITIGNORE = ".gitignore";

export async function scopeChanges(input: ScopeChangeInput): Promise<ScopeChanges> {
  const { store } = input;
  const drop = new Set<string>();
  const forRules = new Set<string>();
  const remove = new Map<string, FileEntry>();
  const guarded: ScopeChanges["guarded"] = [];
  const counts = { removedForRules: 0, keptForRules: 0, keptTracked: 0, acceptedForRules: 0, neverPublished: 0, gitfiles: 0, beneathGitlinks: 0 };
  const handled = (file: string) => drop.has(file) || remove.has(file);
  const leaf = async (root: string, file: string): Promise<FileEntry | null> => {
    const entry = await entryAt(store, root, file);
    return entry && !isDirectoryMode(entry.mode) ? (entry as FileEntry) : null;
  };

  // What theirs changed over the base: its `.gitignore` files, and gitfiles it holds.
  const receivedRules = new Set<string>();
  const gitfiles = new Set<string>();
  const isGitfile = (file: string) => {
    const name = file.slice(file.lastIndexOf("/") + 1);
    if (!isCheckoutGitEntry(name)) return false;
    const checkout = input.checkoutOf(file);
    return checkout !== null && checkout !== parentOf(file) && checkout !== file;
  };
  await diffTrees(store, input.base, input.theirs, (file, _before, after) => {
    if (file === GITIGNORE || file.endsWith(`/${GITIGNORE}`)) receivedRules.add(parentOf(file));
    if (after && isGitfile(file)) gitfiles.add(file);
  });
  if (input.sweepGitfiles) {
    const seen = new Set<string>();
    for (const root of [input.base, input.ours, input.theirs]) await findGitfiles(store, root, "", seen, isGitfile, gitfiles);
  } else if (input.sweepRoots?.length) {
    const seen = new Set<string>();
    for (const directory of input.sweepRoots)
      for (const root of [input.base, input.ours, input.theirs]) {
        const entry = await entryAt(store, root, directory);
        if (entry && isDirectoryMode(entry.mode)) await findGitfiles(store, entry.id, directory, seen, isGitfile, gitfiles);
      }
  }

  // Gitlinks new in this worker's indexes: the entries beneath them go
  // (their gitfile as a gitfile).
  for (const key of input.newGitlinks) {
    for (const root of [input.base, input.ours, input.theirs, input.result]) {
      const found = await entryAtKey(store, root, key, input.fold);
      if (!found) continue;
      if (!isDirectoryMode(found.entry.mode)) {
        if (!handled(found.path)) {
          drop.add(found.path);
          counts.beneathGitlinks++;
        }
        continue;
      }
      for await (const file of listFiles(store, found.entry.id, found.path)) {
        if (isGitfile(file.path)) gitfiles.add(file.path);
        else if (!handled(file.path)) {
          drop.add(file.path);
          counts.beneathGitlinks++;
        }
      }
    }
  }

  // Gitfiles: dropped; deleted from disk where this worker holds one that
  // points outside its checkout's own Git directories (another worker's),
  // unchanged since the stat cache recorded it (the apply step checks).
  for (const file of gitfiles) {
    if (handled(file)) continue;
    counts.gitfiles++;
    const ours = await leaf(input.ours, file);
    const own = input.ownGitDirectories(input.checkoutOf(file)!);
    if (ours && ours.mode !== "120000" && (await foreignGitfile(path.join(input.workspaceRoot, file), own))) remove.set(file, ours);
    else drop.add(file);
  }

  // Ignore rules, received: removals that arrived with the change that
  // newly excludes them (one snapshot: its publisher removed them).
  if (receivedRules.size) {
    const removed = await newlyIgnored({ store, before: input.base, after: input.theirs, files: [input.base], isHolder: input.isHolder, changed: [...receivedRules] });
    for (const file of removed.paths) {
      // Only a path theirs holds nothing at was removed (a directory there
      // now is another change).
      if (handled(file) || (await entryAt(store, input.theirs, file))) continue;
      const tracking = await input.tracking(file);
      const ours = await leaf(input.ours, file);
      if (tracking === "tracked") {
        // Another worker stopped synchronizing a file this worker's index
        // tracks (a force-added file, or index lag): kept, for review.
        if (ours) guarded.push({ path: file, base: await entryAt(store, input.base, file), ours });
        continue;
      }
      // An unread index accepts it too: if it turns out to track the file,
      // the file is published again once it loads.
      drop.add(file);
      counts.acceptedForRules++;
    }
    // New files this worker has not published yet (a stop keeps them back,
    // for hours maybe): in no snapshot, so nobody removed them.
    const added: Array<[string, FileEntry]> = [];
    await diffTrees(store, input.theirs, input.result, (file, before, after) => {
      if (after && !before) added.push([file, after]);
    });
    const files = [await editTree(store, null, added)];
    const excluded = await newlyIgnored({ store, before: input.base, after: input.result, files, isHolder: input.isHolder, changed: [...receivedRules] });
    for (const file of excluded.paths) {
      if (handled(file) || (await input.tracking(file)) !== "untracked") continue;
      drop.add(file);
      counts.neverPublished++;
    }
  }

  // Ignore rules, published: this worker's result changes a `.gitignore`
  // over the snapshot. What the change newly excludes leaves the snapshot in
  // the same publication, except files this worker's index tracks or might
  // (not read): those stay synchronized.
  const publishedRules = await changedIgnoreDirectories(store, input.theirs, input.result);
  if (publishedRules.length) {
    const excluded = await newlyIgnored({ store, before: input.theirs, after: input.result, files: [input.result, input.theirs], isHolder: input.isHolder, changed: publishedRules });
    const kept = new Set(guarded.map((entry) => entry.path));
    for (const file of excluded.paths) {
      if (handled(file) || kept.has(file)) continue;
      if ((await input.tracking(file)) !== "untracked") {
        counts.keptTracked++;
        continue;
      }
      drop.add(file);
      forRules.add(file);
      counts.removedForRules++;
      if (await leaf(input.ours, file)) counts.keptForRules++;
    }
  }
  return { drop, forRules, remove, guarded, counts };
}

/** The gitfiles beneath `directory` of `root`, every subtree read once. */
async function findGitfiles(store: LocalObjectStore, root: string, directory: string, seen: Set<string>, isGitfile: (file: string) => boolean, into: Set<string>) {
  for (const entry of await store.tree(root)) {
    const file = joinPath(directory, entry.name);
    if (isDirectoryMode(entry.mode)) {
      // A subtree met again at the same path holds the same gitfiles.
      const key = `${file}\0${entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await findGitfiles(store, entry.id, file, seen, isGitfile, into);
    } else if (isGitfile(file)) into.add(file);
  }
}

/** The entry whose path's key is `key` (names compared by `fold`), with its path. */
async function entryAtKey(store: LocalObjectStore, root: string, key: string, fold: (path: string) => string): Promise<{ path: string; entry: PathEntry } | null> {
  let tree = root;
  let current = "";
  const parts = key.split("/");
  for (let index = 0; index < parts.length; index++) {
    const entry = (await store.tree(tree)).find((candidate) => fold(candidate.name) === parts[index]);
    if (!entry) return null;
    current = joinPath(current, entry.name);
    if (index === parts.length - 1) return { path: current, entry: { mode: entry.mode, id: entry.id } };
    if (!isDirectoryMode(entry.mode)) return null;
    tree = entry.id;
  }
  return null;
}

/** Whether the regular file at `absolute` is a gitfile that is not this
 * worker's: it points outside `own` (the checkout's Git directories here)
 * at no Git directory this worker has (another worker's path). A gitfile
 * pointing at a Git directory here is a working one (`--separate-git-dir`,
 * another repository's worktree), whatever it points at. Unknown own
 * directories (the checkout not installed), an unreadable file or
 * anything that is no gitfile is not. */
async function foreignGitfile(absolute: string, own: readonly string[] | null): Promise<boolean> {
  if (!own?.length) return false;
  const stat = await fs.lstat(absolute).catch(() => null);
  if (!stat?.isFile() || stat.size > 4096) return false;
  const text = await fs.readFile(absolute, "utf8").catch(() => null);
  const match = text && /^gitdir: *(.+?)\s*$/m.exec(text);
  if (!match) return false;
  const real = (target: string) => fs.realpath(target).catch(() => target);
  const target = await real(path.resolve(path.dirname(absolute), match[1]!));
  for (const directory of own) {
    const root = await real(directory);
    if (target === root || target.startsWith(`${root}${path.sep}`)) return false;
  }
  // A Git directory holds HEAD: one here is this worker's own.
  return !(await fs.lstat(path.join(target, "HEAD")).then(() => true, () => false));
}
