/** SSH remotes in a checkout: which URLs they have, and the ssh its Git runs for them. */

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const PATH = /^[A-Za-z0-9._~/+-]+$/;
const USER = /^[A-Za-z0-9._-]{1,64}$/;

/** Whether `url` is an SSH remote's (`user@host:path` or
 * `ssh://user@host[:port]/path`), and not one ssh could misread (an
 * option-like user, host or path). */
export function isSshRemoteUrl(url: string): boolean {
  const value = url.trim();
  if (!value || value.length > 2048 || /[\s\0]/.test(value)) return false;
  let user: string | null, host: string, port = 22, repository: string;
  if (/^ssh:\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    if (parsed.password || parsed.search || parsed.hash) return false;
    user = parsed.username ? decodeURIComponent(parsed.username) : null;
    host = parsed.hostname.toLowerCase();
    if (parsed.port) port = Number(parsed.port);
    repository = decodeURIComponent(parsed.pathname);
  } else {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
    const scp = /^(?:([^@/:]+)@)?([^@/:]+):(?!\/\/)(.+)$/.exec(value);
    if (!scp) return false;
    user = scp[1] ?? null;
    host = scp[2]!.toLowerCase();
    repository = scp[3]!;
  }
  if (user !== null && !USER.test(user)) return false;
  if (!HOST.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (!PATH.test(repository) || repository.split("/").some((segment) => segment.startsWith("-"))) return false;
  return true;
}

/**
 * The SSH command checkouts with an SSH remote or no remote run
 * (`core.sshCommand`): the platform's wrapper when the process has it
 * (OTTI_GIT_SSH, delivered with the session's credentials), plain ssh
 * otherwise, so the user's own keys and ~/.ssh/config apply to anything else.
 * Processes the platform starts also have it as GIT_SSH_COMMAND, which takes
 * precedence. Before the agent-facing rename it read R5D_GIT_SSH: the worker
 * rewrites that one (`repository-names.ts`).
 */
export const CHECKOUT_SSH_COMMAND = `otti_git_ssh() { if [ -r "\${OTTI_GIT_SSH:-}" ]; then sh "$OTTI_GIT_SSH" "$@"; else ssh "$@"; fi; }; otti_git_ssh`;
