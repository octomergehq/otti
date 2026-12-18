/**
 * How the workspace's limits and the archive quota count files, worded once for the
 * web app (Settings → Workspace & limits, the archive dialogs) and the CLI (`workspace status`, `archive branch`).
 *
 * Storage keeps each file once per account. Once it has measured an account, the workspace's limits (its files and
 * its bytes) count each file once, however many branches' checkouts hold it, so a
 * branch costs only what it adds: what only its checkout holds (its `own`), which is what removing or archiving it
 * frees. The archive quota counts what only archived branches keep, each file once. Until storage has measured the
 * account (a background pass, minutes after a storage upgrade), and on a server that doesn't measure it, both count
 * every branch's copy (by path), and the clients word them as before.
 *
 * Dependency-free: the CLI and the web app both read it.
 */

export type FileTotals = { files: number; bytes: number };

/** The rule, as a sentence of a page. */
export const COUNTED_ONCE_SENTENCE = "Each file counts once, however many branches hold it, so a new branch costs only what it adds.";

/** The rule after the numbers it qualifies, as `otti workspace status` says it. */
export const COUNTED_ONCE_CLAUSE = "each file counted once";

/** What a branch's row counts on the usage page, as the line above its branches says it. */
export const BRANCH_ADDS_SENTENCE = "A branch counts only the files no other branch holds: that is what archiving or deleting it frees.";

/** What archiving frees, after its numbers: "what only this branch holds, each file once". */
export function archivedOwnPhrase(several: boolean): string {
  return several ? "what only these branches hold, together, each file once" : "what only this branch holds, each file once";
}

/** One archive preview (one request), as the API answers it: each branch's checkout by path and its own, and what
 * only all the requested branches hold together (`own`, null or absent from a server that doesn't say). */
export type ArchivePreviewCounts = {
  own?: FileTotals | null;
  branches: ReadonlyArray<{ branchId: string; files: number | null; own?: FileTotals | null }>;
};

/**
 * What archiving the branches `archived` names (branch ids) of the previews takes out of the workspace's limits, and
 * adds to the archive quota: exact where one preview answers it for exactly those branches (its `own`, or the one
 * branch's), else at least the sum of the parts (`atLeast`): a file that only several of them hold is in none of their
 * own, and a file two previews' branches share in neither preview's. Null where a part has no `own` (the account isn't
 * measured yet, or the server doesn't measure it), or nothing is archived.
 */
export function archiveFrees(previews: readonly ArchivePreviewCounts[], archived: ReadonlySet<string>): (FileTotals & { atLeast: boolean }) | null {
  // A branch without a checkout in the snapshot (none yet) holds nothing of its own.
  const ownOf = (branch: ArchivePreviewCounts["branches"][number]): FileTotals | null => branch.own ?? (branch.files === 0 ? { files: 0, bytes: 0 } : null);
  let files = 0;
  let bytes = 0;
  let atLeast = false;
  let parts = 0;
  // Whether storage answered any own at all: one without measures answers none, and empty branches alone say nothing.
  let answered = false;
  for (const preview of previews) {
    const chosen = preview.branches.filter((branch) => archived.has(branch.branchId));
    if (!chosen.length) continue;
    parts++;
    answered ||= !!preview.own || chosen.some((branch) => branch.own);
    let own: FileTotals | null = null;
    if (chosen.length === preview.branches.length && preview.own) own = preview.own;
    else if (chosen.length === 1) own = ownOf(chosen[0]!);
    else if (chosen.every((branch) => ownOf(branch))) {
      own = chosen.reduce((sum, branch) => ({ files: sum.files + ownOf(branch)!.files, bytes: sum.bytes + ownOf(branch)!.bytes }), { files: 0, bytes: 0 });
      atLeast = true;
    }
    if (!own) return null;
    files += own.files;
    bytes += own.bytes;
  }
  if (!parts || !answered) return null;
  return { files, bytes, atLeast: atLeast || parts > 1 };
}
