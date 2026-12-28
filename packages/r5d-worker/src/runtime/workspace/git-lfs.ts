/**
 * Git LFS and the Git page's Commit.
 *
 * The worker's private Git, which makes the page's commits, runs no filter: a
 * file that Git LFS should hold would go into the repository in full. Nor
 * could such a commit be what was reviewed: the page compares a file's content
 * with the pointer in the branch, or shows it as deleted where this worker has
 * only the pointer, which is never synchronized. So a checkout with Git LFS
 * files takes no commit from the page. It is refused before anything is
 * compared or staged, with what to do instead.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { WorkspaceError } from "./contracts";
import { git } from "./files";
import { lfsFilteredStdin, lfsSetup, listIndex } from "./sync/oversized";

/** Refuses a commit from the Git page in the checkout at `cwd` when Git LFS
 * keeps one of its files (its index lists the pointer), or should keep one the
 * commit would add or change: `commit_git_lfs`, or `commit_git_lfs_not_set_up`
 * where this worker's Git doesn't run Git LFS. A file that a repository
 * committed in full before it named the filter stops nothing while it is
 * unchanged. Reads only. */
export async function refuseGitLfsCommit(cwd: string, gitDir: string): Promise<void> {
  const list = async (args: string[]) => (await git(cwd, args, undefined, undefined, undefined, { timeoutMs: 120_000 })).toString("utf8").split("\0").filter(Boolean);
  const tracked = await list(["ls-files", "-z"]);
  // `XY <path>` each: what `git add -A` would stage.
  const changed = (await list(["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"])).map((entry) => entry.slice(3));
  const lfs = await lfsFilteredStdin(cwd, gitDir, [...new Set([...tracked, ...changed])]);
  if (!lfs) throw new WorkspaceError("git_failed", "Git could not say which files its attributes name");
  if (!lfs.size) return;
  const index = await listIndex(cwd, gitDir, new Map());
  let file = [...lfs].find((name) => index?.pointers.has(name) || index?.lfsOversized.has(name));
  for (const name of file ? [] : changed)
    if (lfs.has(name) && (await fs.lstat(path.join(cwd, name)).then((st) => st.isFile() && st.size > 0, () => false))) {
      file = name;
      break;
    }
  if (!file) return;
  const belongs = `${JSON.stringify(file)} belongs in Git LFS, which a commit from the Git page doesn't run`;
  throw lfsSetup()
    ? new WorkspaceError("commit_git_lfs", `${belongs}: commit and push in a shell on this worker`, true)
    : new WorkspaceError("commit_git_lfs_not_set_up", `${belongs}: install git-lfs on this worker (git lfs install), then commit and push in a shell there`, true);
}
