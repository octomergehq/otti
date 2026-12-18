/**
 * The agent-facing rename in a project repository's own Git configuration,
 * which every Git command in its checkouts reads, the
 * agents' and people's too: the credential helper of a GitHub `origin` reads
 * OTTI_GIT_CREDENTIAL, the SSH command OTTI_GIT_SSH, and the remote of the
 * project's history on storage is `otti`. The worker moves every repository
 * there once at its start (`migrateRepositoryNames`), before its Git proxy
 * serves; a repository whose move failed moves at its next history step
 * (`configureHistoryRemote`) or the next start.
 */
import { git } from "./files";
import { configureHistoryRemote, exactConfigValue, hasHistoryRemote, localGitConfig, HISTORY_REMOTE } from "./git-history";
import { CHECKOUT_SSH_COMMAND } from "./ssh-remote";

/** The credential helper of a checkout's GitHub `origin`: the conversation's
 * GitHub credential, which the server delivers to its shells as the file
 * OTTI_GIT_CREDENTIAL, and nothing without it. */
export const GITHUB_CREDENTIAL_HELPER =
  '!f() { if [ "$1" = get ] && [ -n "$OTTI_GIT_CREDENTIAL" ]; then git credential-store --file="$OTTI_GIT_CREDENTIAL" get; else return 0; fi; }; f';

/** The platform's settings before the rename, each with the one that replaces
 * it. Only these exact values are replaced: anything else is the user's. */
const RETIRED_SETTINGS = [
  {
    key: "credential.helper",
    retired: '!f() { if [ "$1" = get ] && [ -n "$R5D_GIT_CREDENTIAL" ]; then git credential-store --file="$R5D_GIT_CREDENTIAL" get; else return 0; fi; }; f',
    current: GITHUB_CREDENTIAL_HELPER,
    change: "its credential helper reads OTTI_GIT_CREDENTIAL",
  },
  {
    key: "core.sshCommand",
    retired: `r5d_git_ssh() { if [ -r "\${R5D_GIT_SSH:-}" ]; then sh "$R5D_GIT_SSH" "$@"; else ssh "$@"; fi; }; r5d_git_ssh`,
    current: CHECKOUT_SSH_COMMAND,
    change: "core.sshCommand reads OTTI_GIT_SSH",
  },
] as const;

/**
 * Moves one project repository to Octomerge's names: the credential helper
 * and the SSH command the platform set, then the history remote, renamed
 * `otti` with its settings (`configureHistoryRemote`, through `proxy`) where
 * the repository has storage's remote under either name. Idempotent: a
 * repository that has them already changes nothing. Answers what changed,
 * whether the history remote is set up (`historyRemote`), and why it did not
 * move (a remote `otti` of the user's, which is never changed, or a failure)
 * without undoing the rest. The caller holds the repository's queue.
 */
export async function migrateRepositoryNames(repo: string, repositoryId: string, proxy: string): Promise<{ changes: string[]; historyRemote: boolean; historyRemoteFailure?: unknown }> {
  const config = await localGitConfig(repo);
  const changes: string[] = [];
  for (const setting of RETIRED_SETTINGS) {
    if (!config.some(([key, value]) => key === setting.key.toLowerCase() && value === setting.retired)) continue;
    await git(repo, ["config", "--local", "--replace-all", setting.key, setting.current, exactConfigValue(setting.retired)]);
    changes.push(setting.change);
  }
  if (!hasHistoryRemote(config)) return { changes, historyRemote: false };
  try {
    if (await configureHistoryRemote(repo, repositoryId, proxy)) changes.unshift(`its history remote is ${HISTORY_REMOTE}`);
  } catch (error) {
    return { changes, historyRemote: false, historyRemoteFailure: error };
  }
  return { changes, historyRemote: true };
}
