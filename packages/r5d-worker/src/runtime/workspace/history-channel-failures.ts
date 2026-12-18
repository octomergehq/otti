/**
 * Why the worker's Git channel (personal/git-channel.ts) last failed a
 * repository's history request in a way Git cannot report: an answer it broke
 * off once Git was reading it, or a refusal that could no longer reach Git.
 * Git says no more of those than that the connection ended (`unexpected
 * disconnect`, `early EOF`), so a failed fetch of the platform's own
 * (git-history.ts `fetch`) adds the channel's reason to its refusal, which
 * people and agents read (without it, a refusal said `history_fetch_failed`
 * and nothing more). In memory, per process: the
 * channel and the platform's fetches both run in the worker process.
 */
const KEPT = 64;
const failures = new Map<string, { at: number; text: string }>();

/** Records why the channel failed a request of `repositoryId`, as one bounded line. */
export function recordHistoryChannelFailure(repositoryId: string, text: string) {
  failures.delete(repositoryId);
  failures.set(repositoryId, { at: Date.now(), text: text.replace(/\s+/g, " ").trim().slice(0, 300) });
  if (failures.size > KEPT) failures.delete(failures.keys().next().value!);
}

/** The channel's latest such failure of `repositoryId` at or after `since`
 * (epoch milliseconds), or null. */
export function historyChannelFailureSince(repositoryId: string, since: number): string | null {
  const failure = failures.get(repositoryId);
  return failure && failure.at >= since ? failure.text : null;
}
