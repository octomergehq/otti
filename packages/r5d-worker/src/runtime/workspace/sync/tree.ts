import { WorkspaceError } from "../contracts";
import { compareTreeEntries, EMPTY_TREE_ID, type FileMode, type TreeEntry, type TreeMode } from "./format";
import type { LocalObjectStore } from "./objects";

/** What a tree holds at a path: a file or link's mode and blob, or a
 * directory's tree (mode 40000). */
export type PathEntry = { mode: TreeMode; id: string };
export type FileEntry = { mode: FileMode; id: string };

export const joinPath = (directory: string, name: string) => (directory ? `${directory}/${name}` : name);
export const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
export const isDirectoryMode = (mode: TreeMode) => mode === "40000";
export const sameEntry = (left: PathEntry | null | undefined, right: PathEntry | null | undefined) =>
  (!left && !right) || (!!left && !!right && left.mode === right.mode && left.id === right.id);
/** Whether `path` is `directory` or lies beneath it ("" holds everything). */
export const within = (path: string, directory: string) => !directory || path === directory || path.startsWith(`${directory}/`);

/** The entry at `path` in the tree `root`, or null. `""` is the root itself. */
export async function entryAt(store: LocalObjectStore, root: string | null, path: string): Promise<PathEntry | null> {
  if (!root) return null;
  if (!path) return { mode: "40000", id: root };
  let tree = root;
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    const entry = (await store.tree(tree)).find((candidate) => candidate.name === parts[index]);
    if (!entry) return null;
    if (index === parts.length - 1) return { mode: entry.mode, id: entry.id };
    if (!isDirectoryMode(entry.mode)) return null;
    tree = entry.id;
  }
  return null;
}

/** Whether the tree `root` holds nothing at `path`, nor a file where one of its
 * folders would be. */
export async function isVacant(store: LocalObjectStore, root: string, path: string): Promise<boolean> {
  let tree = root;
  for (const part of path.split("/")) {
    const entry = (await store.tree(tree)).find(({ name }) => name === part);
    if (!entry) return true;
    if (!isDirectoryMode(entry.mode)) return false;
    tree = entry.id;
  }
  return false;
}

type EditNode = { set?: PathEntry | null; children: Map<string, EditNode> };

/**
 * Applies path changes to the tree `base` (null: the empty tree) and writes
 * the trees above them; returns the new root. A change sets a file, link or
 * whole directory (mode 40000) at its path, or removes the path (null).
 * Changes beneath a path set to a directory edit that directory; changes
 * beneath a removed path, or a path holding a file, make it a directory.
 * Directories left empty are dropped unless `keepEmpty` says otherwise (a
 * checkout's root is the only directory that may be empty); the root is
 * returned as the empty tree when nothing is left.
 */
export async function editTree(
  store: LocalObjectStore,
  base: string | null,
  changes: Iterable<[string, PathEntry | null]>,
  keepEmpty: (directory: string) => boolean = () => false,
): Promise<string> {
  const root: EditNode = { children: new Map() };
  let any = false;
  for (const [path, entry] of changes) {
    if (!path) throw new WorkspaceError("invalid_state", "A tree edit names the root");
    let node = root;
    for (const part of path.split("/")) {
      let child = node.children.get(part);
      if (!child) node.children.set(part, (child = { children: new Map() }));
      node = child;
    }
    node.set = entry;
    any = true;
  }
  if (!any) return base ?? EMPTY_TREE_ID;
  return (await rebuild(store, base, root, "", keepEmpty)) ?? EMPTY_TREE_ID;
}

async function rebuild(store: LocalObjectStore, tree: string | null, node: EditNode, directory: string, keepEmpty: (directory: string) => boolean): Promise<string | null> {
  const entries = new Map<string, TreeEntry>((tree ? await store.tree(tree) : []).map((entry) => [entry.name, entry]));
  for (const [name, child] of node.children) {
    const path = joinPath(directory, name);
    let next: PathEntry | null = entries.get(name) ?? null;
    if (child.set !== undefined) next = child.set;
    if (child.children.size) {
      // A file replacing a directory: removals beneath it are part of that.
      if (child.set && !isDirectoryMode(child.set.mode)) {
        if (!onlyRemovals(child)) throw new WorkspaceError("invalid_state", `A tree edit sets ${path} to a file and changes paths beneath it`);
      } else {
        const sub = await rebuild(store, next && isDirectoryMode(next.mode) ? next.id : null, child, path, keepEmpty);
        next = sub ? { mode: "40000", id: sub } : null;
      }
    } else if (next && isDirectoryMode(next.mode) && next.id === EMPTY_TREE_ID && !keepEmpty(path)) next = null;
    if (next) entries.set(name, { name, mode: next.mode, id: next.id });
    else entries.delete(name);
  }
  if (!entries.size && directory && !keepEmpty(directory)) return null;
  // A directory past the directory limit is refused here (`DirectoryEntriesError`).
  return store.putTree([...entries.values()], directory);
}

const onlyRemovals = (node: EditNode): boolean => [...node.children.values()].every((child) => (child.set === undefined || child.set === null) && onlyRemovals(child));

/**
 * Walks two trees and reports every leaf (file or link) that differs, as
 * (path, left, right) with null for an absent side; equal subtrees are
 * skipped. A path that is a leaf on one side and a directory on the other is
 * reported with the leaf against null, and the directory's leaves against
 * null.
 */
export async function diffTrees(
  store: LocalObjectStore,
  left: string | null,
  right: string | null,
  visit: (path: string, left: FileEntry | null, right: FileEntry | null) => void | Promise<void>,
  directory = "",
): Promise<void> {
  if (left === right) return;
  const a = new Map((left ? await store.tree(left) : []).map((entry) => [entry.name, entry]));
  const b = new Map((right ? await store.tree(right) : []).map((entry) => [entry.name, entry]));
  const names = [...new Set([...a.keys(), ...b.keys()])].sort();
  for (const name of names) {
    const l = a.get(name) ?? null, r = b.get(name) ?? null;
    if (sameEntry(l, r)) continue;
    const path = joinPath(directory, name);
    const lLeaf = l && !isDirectoryMode(l.mode) ? (l as FileEntry) : null;
    const rLeaf = r && !isDirectoryMode(r.mode) ? (r as FileEntry) : null;
    if (lLeaf || rLeaf) await visit(path, lLeaf && { mode: lLeaf.mode, id: lLeaf.id }, rLeaf && { mode: rLeaf.mode, id: rLeaf.id });
    const lTree = l && isDirectoryMode(l.mode) ? l.id : null;
    const rTree = r && isDirectoryMode(r.mode) ? r.id : null;
    if (lTree || rTree) await diffTrees(store, lTree, rTree, visit, path);
  }
}

/** Every file and link beneath `root` (a tree id), with workspace paths
 * prefixed by `directory`, but for those in directories that `skips` names. */
export async function* listFiles(store: LocalObjectStore, root: string | null, directory = "", skips?: (directory: string) => boolean): AsyncGenerator<{ path: string } & FileEntry> {
  if (!root) return;
  for (const entry of await store.tree(root)) {
    const path = joinPath(directory, entry.name);
    if (isDirectoryMode(entry.mode)) {
      if (!skips?.(path)) yield* listFiles(store, entry.id, path, skips);
    } else yield { path, mode: entry.mode as FileMode, id: entry.id };
  }
}

/** The objects reachable from `root` (trees and blobs, the root included)
 * that `known` does not hold, added to `into`. A subtree `known` holds is not
 * entered: what it reaches is known too, when `known` was filled this way. */
export async function collectObjects(store: LocalObjectStore, root: string | null, into: Set<string>, known: ReadonlySet<string> = new Set()): Promise<void> {
  if (!root || root === EMPTY_TREE_ID || known.has(root) || into.has(root)) return;
  into.add(root);
  for (const entry of await store.tree(root)) {
    if (isDirectoryMode(entry.mode)) await collectObjects(store, entry.id, into, known);
    else if (!known.has(entry.id)) into.add(entry.id);
  }
}

/** The objects of `next` that `previous` lacks at the same places: every
 * tree and blob of `next` that differs from `previous` where they are
 * walked together, and everything beneath a directory only `next` has. */
export async function newObjects(store: LocalObjectStore, next: string | null, previous: string | null, into: Set<string> = new Set()): Promise<Set<string>> {
  if (!next || next === previous || next === EMPTY_TREE_ID) return into;
  into.add(next);
  const old = new Map((previous ? await store.tree(previous) : []).map((entry) => [entry.name, entry]));
  for (const entry of await store.tree(next)) {
    const before = old.get(entry.name);
    if (before && before.mode === entry.mode && before.id === entry.id) continue;
    if (isDirectoryMode(entry.mode)) await newObjects(store, entry.id, before && isDirectoryMode(before.mode) ? before.id : null, into);
    else into.add(entry.id);
  }
  return into;
}

/** Sorts entries in Git's tree order (for callers that build entry lists). */
export const sortEntries = (entries: TreeEntry[]) => entries.sort(compareTreeEntries);
