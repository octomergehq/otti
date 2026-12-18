import fs from "node:fs/promises";
import path from "node:path";
import { WorkspaceError } from "./contracts";
import { git, gitResult, WORKBENCH_OPERATION_MARKERS } from "./files";

/** Read-only checkout guards, repeated immediately before integration. */
export async function inspectPullCheckout(cwd: string, branch: string, expectedHead?: string): Promise<string> {
  const symbolic = await gitResult(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
  if (symbolic.code || symbolic.stdout.toString().trim() !== `refs/heads/${branch}`)
    throw new WorkspaceError("pull_branch_changed", "Switch back to the selected project branch before pulling");
  for (const marker of WORKBENCH_OPERATION_MARKERS) {
    const location = (await git(cwd, ["rev-parse", "--git-path", marker])).toString().trim();
    if (await fs.lstat(path.resolve(cwd, location)).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; }))
      throw new WorkspaceError("pull_git_busy", "Finish or abort the existing Git operation before pulling");
  }
  const head = (await git(cwd, ["rev-parse", "--verify", "HEAD"])).toString().trim();
  if (expectedHead !== undefined && head !== expectedHead)
    throw new WorkspaceError("conflict", "Project HEAD changed; refresh Git before pulling");
  if ((await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).length)
    throw new WorkspaceError("pull_dirty", "Commit or move local changes, staged changes and untracked files before pulling; nothing was discarded");
  return head;
}

export async function checkPullAncestry(cwd: string, previousHead: string, target: string): Promise<boolean> {
  if ((await gitResult(cwd, ["merge-base", "--is-ancestor", target, previousHead])).code === 0) return false;
  if ((await gitResult(cwd, ["merge-base", "--is-ancestor", previousHead, target])).code !== 0)
    throw new WorkspaceError("pull_diverged", "Local and remote history diverged; reconcile the branches manually before pulling (Pull never rebases or resets)");
  const ignored = (await git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])).toString().split("\0").filter(Boolean);
  const changed = (await git(cwd, ["diff", "--name-only", "-z", previousHead, target])).toString().split("\0").filter(Boolean);
  if (ignored.some(local => changed.some(remote => local === remote || local.startsWith(remote + "/") || remote.startsWith(local + "/"))))
    throw new WorkspaceError("pull_collision", "Remote changes overlap ignored files; move those files before pulling (nothing was discarded)");
  // Git's default merge overwrites ignored files. Explicitly disable that.
  // A dry-run read-tree checks index/worktree collisions without writing them.
  const check = await gitResult(cwd, ["read-tree", "--dry-run", "-m", "-u", previousHead, target]);
  if (check.code) throw new WorkspaceError("pull_collision", "Remote changes overlap retained local files; move those files before pulling");
  return true;
}

export async function integratePull(cwd: string, branch: string, previousHead: string, target: string) {
  await inspectPullCheckout(cwd, branch, previousHead);
  if (!(await checkPullAncestry(cwd, previousHead, target))) return previousHead;
  const result = await gitResult(cwd, ["merge", "--ff-only", "--no-edit", "--no-overwrite-ignore", target]);
  if (result.code) throw new WorkspaceError("pull_collision", "Fast-forward refused; inspect retained local/ignored files and Git state before retrying");
  const head = (await git(cwd, ["rev-parse", "HEAD"])).toString().trim();
  if (head !== target) throw new WorkspaceError("product_action_unknown", "Project HEAD changed during Pull; inspect the original operation");
  return head;
}
