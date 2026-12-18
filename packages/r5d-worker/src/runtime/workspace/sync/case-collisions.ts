/**
 * Names that differ only in case, on a case-insensitive file system. Other
 * workers (case-sensitive file systems) can hold `Foo` and `foo` side by
 * side in one directory; such a disk can hold only one of them. Of the
 * entries of one directory whose names fold alike (files or directories),
 * a worker materializes exactly one: the one its disk holds, else the one
 * its disk tree held, else the first in byte order, with that name's own
 * content (a directory with only its own subtree). The others are no
 * opinion there (`shadowedBy`): never written, deleted or published by this
 * worker, their subtrees included; its status lists them. No stop: other
 * workers made a valid pair.
 *
 * When the name it holds is deleted elsewhere, the cycle that applies the
 * deletion only deletes it; the next one writes the next name (writing
 * `Foo` while `foo` exists would replace the same file, and the deletion
 * after it would delete the new one). A case-only rename on this worker
 * publishes as a rename of that name only (both the old and the new name
 * stay in scope); a rename onto a shadowed name conflicts as two files
 * claiming one name. Deleting the renamed name during that conflict's stop
 * deletes nothing elsewhere: the confirmation gives this worker its own name
 * back, as the snapshot holds it (a directory alike). A stop that comes
 * before the merge leaves the cycle's case-only renames unrecorded
 * (`caseRenames`), so the next cycle sees them again.
 *
 * Names fold as APFS and ext4's casefold compare them, approximated as NFD
 * normalization and lower case.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { LocalObjectStore } from "./objects";
import { entryAt, isDirectoryMode } from "./tree";

export const foldName = (name: string) => name.normalize("NFD").toLowerCase();
const byBytes = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const join = (directory: string, name: string) => (directory ? `${directory}/${name}` : name);

/** Names of one directory (two or more, in byte order) that fold alike;
 * `theirs`: those the snapshot holds. */
export type CaseGroup = { directory: string; names: string[]; theirs: string[] };
/** The groups' decisions: what this worker materializes (`held`, null while
 * nothing is on its disk yet) and the paths it leaves to others.
 * `renamedFrom`: the name the disk tree held where the disk now spells
 * another name of the group (a case-only rename here, possibly onto a name
 * another worker holds: then the rename conflicts). */
export type CaseShadows = { groups: Array<CaseGroup & { held: string | null; renamedFrom?: string }>; shadowed: Set<string> };

const MEMO_ENTRIES = 50_000;
/** Every group of the trees `theirs` and `ours` (roots, or null), per
 * directory, both trees' names together. Memoized by the pair of tree ids
 * (`memo`): unchanged subtrees answer at once. */
export async function caseGroups(store: LocalObjectStore, theirs: string | null, ours: string | null, memo: Map<string, CaseGroup[]>): Promise<CaseGroup[]> {
  const groupsIn = async (left: string | null, right: string | null): Promise<CaseGroup[]> => {
    const key = `${left ?? ""}|${right ?? ""}`;
    const known = memo.get(key);
    if (known) return known;
    const entries = new Map<string, { left: string | null; right: string | null; theirs: boolean }>();
    for (const entry of left ? await store.tree(left) : []) entries.set(entry.name, { left: isDirectoryMode(entry.mode) ? entry.id : null, right: entries.get(entry.name)?.right ?? null, theirs: true });
    for (const entry of right ? await store.tree(right) : []) entries.set(entry.name, { left: entries.get(entry.name)?.left ?? null, right: isDirectoryMode(entry.mode) ? entry.id : null, theirs: entries.get(entry.name)?.theirs ?? false });
    const byFold = new Map<string, string[]>();
    for (const name of entries.keys()) byFold.set(foldName(name), [...(byFold.get(foldName(name)) ?? []), name]);
    const result: CaseGroup[] = [];
    for (const names of byFold.values()) if (names.length > 1) result.push({ directory: "", names: names.sort(byBytes), theirs: names.filter((name) => entries.get(name)!.theirs) });
    for (const [name, trees] of entries) {
      if (!trees.left && !trees.right) continue;
      for (const inner of await groupsIn(trees.left, trees.right)) result.push({ ...inner, directory: inner.directory ? join(name, inner.directory) : name });
    }
    if (memo.size >= MEMO_ENTRIES) memo.clear();
    memo.set(key, result);
    return result;
  };
  return groupsIn(theirs, ours);
}

/** This worker's decision for each group: the name its disk holds (read
 * from the directory, as the file system spells it), else the one `ours`
 * (its disk tree) held, else the first in byte order. A name its disk tree
 * held that the disk now spells otherwise (a case-only rename here) stays in
 * scope too, so the rename publishes, unless the disk's spelling is a name
 * the snapshot holds (another worker's file): then the old name
 * is no opinion, as every name but the held one is, and the engine drops it
 * from its base and disk tree, so its deletion is never published. Groups
 * inside a shadowed directory are shadowed with it. `restore`, by
 * `directory\0folded name`: the name a group holds again where the disk
 * holds none of its names, at a remediation's confirmation that resolved
 * such a rename's conflict by deleting the renamed name: this worker's own
 * name, which the snapshot's version of it brings back. */
export async function caseShadows(workspaceRoot: string, groups: readonly CaseGroup[], store: LocalObjectStore, ours: string | null, restore: ReadonlyMap<string, string> = new Map()): Promise<CaseShadows> {
  const shadowed = new Set<string>();
  const decided: CaseShadows["groups"] = [];
  const inShadow = (file: string) => {
    for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1)) if (shadowed.has(file.slice(0, at))) return true;
    return shadowed.has(file);
  };
  for (const group of [...groups].sort((left, right) => left.directory.split("/").length - right.directory.split("/").length || byBytes(left.directory, right.directory))) {
    if (group.directory && inShadow(group.directory)) continue;
    const folded = foldName(group.names[0]!);
    const listed = await fs.readdir(path.join(workspaceRoot, group.directory)).catch(() => [] as string[]);
    const onDisk = listed.find((name) => foldName(name) === folded) ?? null;
    const held: string[] = [];
    for (const name of group.names) if (await entryAt(store, ours, join(group.directory, name))) held.push(name);
    const keep = new Set<string>();
    const restored = onDisk ? undefined : restore.get(`${group.directory}\0${folded}`);
    if (onDisk) {
      keep.add(onDisk);
      if (held.length === 1 && !group.theirs.includes(onDisk)) keep.add(held[0]!);
    } else if (restored !== undefined) keep.add(restored);
    else if (held.length === 1) keep.add(held[0]!);
    else keep.add(group.names[0]!);
    for (const name of group.names) if (!keep.has(name)) shadowed.add(join(group.directory, name));
    decided.push({ ...group, held: onDisk ?? restored ?? (held.length === 1 ? held[0]! : null), ...(onDisk && held.length === 1 && held[0] !== onDisk ? { renamedFrom: held[0]! } : {}) });
  }
  return { groups: decided, shadowed };
}

/** Whether `file` is, or lies beneath, a shadowed path. */
export function shadowedBy(shadowed: ReadonlySet<string>, file: string): boolean {
  if (!shadowed.size) return false;
  for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1)) if (shadowed.has(file.slice(0, at))) return true;
  return shadowed.has(file);
}

/** The case-only renames from the disk tree `before` to `after` (roots):
 * an entry (file or directory) of one directory that only `before` holds
 * and one that only `after` holds, whose names fold alike, as workspace
 * paths. Equal subtrees are not entered, nor a renamed directory. */
export async function caseRenames(store: LocalObjectStore, before: string | null, after: string | null, directory = "", found: Array<{ from: string; to: string }> = []): Promise<Array<{ from: string; to: string }>> {
  if (!before || !after || before === after) return found;
  const left = new Map((await store.tree(before)).map((entry) => [entry.name, entry]));
  const right = new Map((await store.tree(after)).map((entry) => [entry.name, entry]));
  const gone = new Map<string, string>();
  for (const name of left.keys()) if (!right.has(name)) gone.set(foldName(name), name);
  for (const [name, entry] of right) {
    const old = left.get(name);
    if (!old) {
      const from = gone.get(foldName(name));
      if (from !== undefined) found.push({ from: join(directory, from), to: join(directory, name) });
    } else if (old.id !== entry.id && isDirectoryMode(old.mode) && isDirectoryMode(entry.mode)) await caseRenames(store, old.id, entry.id, join(directory, name), found);
  }
  return found;
}
