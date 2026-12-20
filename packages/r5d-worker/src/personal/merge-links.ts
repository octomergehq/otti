import path from "node:path";
import { lstatSync, readlinkSync } from "node:fs";
import { realPathOrNull, WorkerSettingError } from "./state-paths";

/**
 * The links a merge leaves (`r5d-worker move --to <another worker root>`): at
 * each state directory's old name, `<old root>/personal/<key>`, a link to
 * `<the root it moved into>/personal/<key>`. A start that is given the old
 * root follows it (`mergedStateRoot`).
 */

/** The file of a worker package that follows the links a merge leaves:
 * this module's built file, relative to the release's directory in the update
 * store. A worker whose start followed such a link never updates to a release
 * without it (`workerStatePathsFloor`): an earlier one stops at the link. So
 * it may never move or change its name: the release build refuses a worker
 * package without it. */
export const MERGE_LINK_MARKER = path.join("node_modules", "@ricsam", "r5d-worker", "dist", "mjs", "personal", "merge-links.mjs");

/**
 * The worker root a merge moved the state `personal/<key>` of `root` into, at
 * its real path, when the link the merge left there is what a start finds: a
 * link of this user's that leads to `<other root>/personal/<key>`, a
 * directory of this user's in a private root of this user's (no access for
 * others, as the worker makes its roots). A start follows it and runs on that
 * root, as it follows the link a move leaves at a root's old path. Null when
 * `personal/<key>` is no link, or missing. Any other link there is refused
 * (`WorkerSettingError`, exit 78), never followed: what it leads to may not be
 * this worker's state, and the update store refuses a link anyway.
 */
export function mergedStateRoot(root: string, key: string): string | null {
  const place = path.join(root, "personal", key);
  const code = (error: unknown) => String((error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.message : error));
  let link;
  try {
    link = lstatSync(place);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(code(error))) return null;
    throw new WorkerSettingError(`This user can't look into ${place} (${code(error)}), so this start can't tell where the worker's state is: make ${root} yours and searchable (chown, chmod 700), or start with --root naming the root that holds the state.`);
  }
  if (!link.isSymbolicLink()) return null;
  const target = readlinkSync(place);
  const refuse = (why: string) =>
    new WorkerSettingError(
      `${place}, this worker's state directory, is a link to ${target}, ${why}, so the start doesn't follow it. A merge (r5d-worker move --to <another worker root>) leaves a link there that leads to <that root>/personal/${key}: start with --root naming the worker root that holds this worker's state, or put the state back at ${place}.`,
    );
  const uid = process.getuid?.();
  if (uid !== undefined && link.uid !== uid) throw refuse(`a link of another user's (uid ${link.uid})`);
  if (!path.isAbsolute(target) || path.basename(target) !== key || path.basename(path.dirname(target)) !== "personal") throw refuse(`which a merge doesn't leave`);
  let other: string | null, own: string | null;
  try {
    other = realPathOrNull(path.dirname(path.dirname(target)));
    own = realPathOrNull(root);
  } catch (error) {
    // Not ours to resolve (EACCES on a directory above it): only the person starting the worker can change that.
    throw refuse(`which this user can't resolve (${code(error)})`);
  }
  const state = other === null ? null : path.join(other, "personal", key);
  let rootStat, stateStat;
  try {
    rootStat = other === null ? null : lstatSync(other);
    stateStat = state === null ? null : lstatSync(state);
  } catch {
    rootStat = stateStat = null;
  }
  if (!other || !state || !rootStat || !stateStat) throw refuse("which leads to nothing");
  if (other === own) throw refuse("which leads back into this root");
  if (!rootStat.isDirectory() || (uid !== undefined && (rootStat.uid !== uid || (rootStat.mode & 0o077) !== 0)))
    throw refuse(`but ${other} is not a private worker root of yours (a directory of yours, mode 700)`);
  if (!stateStat.isDirectory() || (uid !== undefined && stateStat.uid !== uid)) throw refuse(`but ${state} is not a directory of yours`);
  return other;
}

/** Whether a start given `root` would follow a merge's link into it (it is
 * private: this user's, no access for others), as `mergedStateRoot` checks. */
export function followableMergeRoot(root: string): boolean {
  try {
    const stat = lstatSync(root);
    const uid = process.getuid?.();
    return stat.isDirectory() && (uid === undefined || (stat.uid === uid && (stat.mode & 0o077) === 0));
  } catch {
    return false;
  }
}
