/**
 * Which synchronized paths an ignore-rule change newly excludes: the worker
 * that publishes a `.gitignore` change removes those from the snapshot in
 * the same publication (`removals.ts`), and a worker receiving such a
 * removal tells it from a deletion by the same test.
 *
 * The rules are the synchronized ones only: the trees' `.gitignore` files,
 * matched case-sensitively, without any repository's `info/exclude` and
 * without an index, so every worker decides alike. Git's precedence holds
 * (an inner file over an outer one, the last matching pattern of a file, a
 * negation re-including), and nothing beneath an excluded directory is
 * re-included or read for patterns. A directory that is or holds a checkout
 * root and that the rules exclude is entered as the scope enters it
 * (`scope.ts`, tracked-only): only the directories leading to checkout roots
 * stay, everything else beneath it is excluded (no index tracks anything).
 */
import { IgnoreFile } from "./ignore";
import type { LocalObjectStore } from "./objects";
import { diffTrees, entryAt, isDirectoryMode, joinPath, within } from "./tree";
import type { TreeEntry } from "./format";

const encoder = new TextEncoder();
const GITIGNORE = ".gitignore";
const SLASH = 0x2f;

/** The rules in force for an entry: the ignore files from the root down to
 * its directory (outermost first); whether a directory above it is excluded;
 * whether one above it is excluded but holds a checkout root (only the way
 * to checkout roots stays). */
type Rules = { files: readonly IgnoreFile[]; excluded: boolean; holderOnly: boolean };
type Decision = "included" | "excluded" | "holder-only";

export type NewlyIgnored = { paths: string[]; complete: boolean };

/** The directories whose `.gitignore` differs between two trees. */
export async function changedIgnoreDirectories(store: LocalObjectStore, before: string, after: string): Promise<string[]> {
  const changed = new Set<string>();
  await diffTrees(store, before, after, (file) => {
    const slash = file.lastIndexOf("/");
    if ((slash < 0 ? file : file.slice(slash + 1)) === GITIGNORE) changed.add(slash < 0 ? "" : file.slice(0, slash));
  });
  return [...changed];
}

/** The files beneath each directory whose `.gitignore` differs between the
 * rule trees `before` and `after` that `after`'s rules exclude and
 * `before`'s did not, among the files of the `files` trees (by default
 * `after`'s own). At most `limit` paths (`complete` false when it stopped
 * there). */
export async function newlyIgnored(input: {
  store: LocalObjectStore;
  before: string;
  after: string;
  files?: readonly string[];
  /** Whether a directory is a checkout root or lies above one. */
  isHolder: (directory: string) => boolean;
  /** The directories whose `.gitignore` differs, when the caller knows them. */
  changed?: readonly string[];
  limit?: number;
}): Promise<NewlyIgnored> {
  const { store, isHolder } = input;
  const limit = input.limit ?? Infinity;
  const sorted = [...(input.changed ?? (await changedIgnoreDirectories(store, input.before, input.after)))].sort();
  if (!sorted.length) return { paths: [], complete: true };
  // The outermost directories: a walk from one covers those beneath it.
  const roots = sorted.filter((directory, index) => !sorted.slice(0, index).some((outer) => within(directory, outer)));
  const found = new Set<string>();

  const decide = (rules: Rules, file: string, isDirectory: boolean): Decision => {
    if (rules.excluded) return "excluded";
    const holder = isDirectory && isHolder(file);
    if (rules.holderOnly) return holder ? "holder-only" : "excluded";
    const bytes = encoder.encode(file);
    const basename = bytes.lastIndexOf(SLASH) + 1;
    for (let index = rules.files.length - 1; index >= 0; index--) {
      const pattern = rules.files[index]!.lastMatch(bytes, basename, isDirectory, false);
      if (pattern) return pattern.negative ? "included" : holder ? "holder-only" : "excluded";
    }
    return "included";
  };
  /** The rules for the entries of a directory decided `decision`, before its own `.gitignore`. */
  const beneath = (rules: Rules, decision: Decision): Rules =>
    decision === "included" ? rules : { files: rules.files, excluded: decision === "excluded", holderOnly: decision === "holder-only" };
  /** The `.gitignore` among a directory's entries, parsed (Git reads no
   * patterns from a symbolic link). */
  const ignoreFileIn = async (entries: readonly TreeEntry[], directory: string) => {
    const entry = entries.find((candidate) => candidate.name === GITIGNORE);
    if (!entry || (entry.mode !== "100644" && entry.mode !== "100755")) return null;
    return IgnoreFile.parse(await store.blob(entry.id), { directory, source: joinPath(directory, GITIGNORE) });
  };
  /** The rules for a directory's entries: its own `.gitignore` joins them,
   * unless the directory is excluded or only holds checkout roots. */
  const withOwn = async (rules: Rules, entries: readonly TreeEntry[], directory: string): Promise<Rules> => {
    if (rules.excluded || rules.holderOnly) return rules;
    const file = await ignoreFileIn(entries, directory);
    return file && !file.empty ? { files: [...rules.files, file], excluded: false, holderOnly: false } : rules;
  };
  /** The rules in force for `directory` as an entry of its parent, in `root`. */
  const rulesFor = async (root: string, directory: string): Promise<Rules> => {
    let rules: Rules = { files: [], excluded: false, holderOnly: false };
    let tree: string | null = root;
    let current = "";
    for (const part of directory ? directory.split("/") : []) {
      const entries: readonly TreeEntry[] = tree ? await store.tree(tree) : [];
      rules = await withOwn(rules, entries, current);
      current = joinPath(current, part);
      rules = beneath(rules, decide(rules, current, true));
      const next = entries.find((entry) => entry.name === part);
      tree = next && isDirectoryMode(next.mode) ? next.id : null;
    }
    return rules;
  };
  const subtreeOf = (entries: readonly TreeEntry[], name: string) => {
    const entry = entries.find((candidate) => candidate.name === name);
    return entry && isDirectoryMode(entry.mode) ? entry.id : null;
  };
  /** Walks `directory` of a files tree, with the same directory of the two
   * rule trees beside it: false once `limit` paths were found. */
  const walk = async (directory: string, filesTree: string, beforeTree: string | null, afterTree: string | null, oldParent: Rules, newParent: Rules): Promise<boolean> => {
    const fileEntries = await store.tree(filesTree);
    const beforeEntries = beforeTree ? await store.tree(beforeTree) : [];
    const afterEntries = afterTree === filesTree ? fileEntries : afterTree ? await store.tree(afterTree) : [];
    const oldRules = await withOwn(oldParent, beforeEntries, directory);
    const newRules = await withOwn(newParent, afterEntries, directory);
    // Nothing beneath is newly excluded when both sides exclude it already.
    if (oldRules.excluded && newRules.excluded) return true;
    for (const entry of fileEntries) {
      const file = joinPath(directory, entry.name);
      const isDirectory = isDirectoryMode(entry.mode);
      const was = decide(oldRules, file, isDirectory);
      const now = decide(newRules, file, isDirectory);
      if (isDirectory) {
        if (!(await walk(file, entry.id, subtreeOf(beforeEntries, entry.name), subtreeOf(afterEntries, entry.name), beneath(oldRules, was), beneath(newRules, now)))) return false;
      } else if (was !== "excluded" && now === "excluded" && !found.has(file)) {
        found.add(file);
        if (found.size >= limit) return false;
      }
    }
    return true;
  };
  const subtree = async (root: string, directory: string) => {
    if (!directory) return root;
    const entry = await entryAt(store, root, directory);
    return entry && isDirectoryMode(entry.mode) ? entry.id : null;
  };

  for (const files of input.files ?? [input.after]) {
    for (const root of roots) {
      const filesTree = await subtree(files, root);
      if (!filesTree) continue;
      const [oldRules, newRules] = [await rulesFor(input.before, root), await rulesFor(input.after, root)];
      if (!(await walk(root, filesTree, await subtree(input.before, root), await subtree(input.after, root), oldRules, newRules)))
        return { paths: [...found], complete: false };
    }
  }
  return { paths: [...found], complete: true };
}
