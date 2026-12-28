import { tlsFailed } from "./https-remote";

/** How a finished `git push --porcelain` of one ref ended. `failed` is a
 * definite refusal: the remote ref was not updated and never will be by this
 * attempt. `uncertain` means the transfer may have reached the remote (a
 * dropped connection, a killed process, an unreported status) and must be
 * reconciled against the remote ref, never repeated blindly. */
export type PushOutcome =
  | { kind: "pushed" }
  | { kind: "failed"; code: PushFailureCode; message: string }
  | { kind: "uncertain" };
export type PushFailureCode =
  | "push_stale_lease"
  | "push_rejected"
  | "push_declined"
  | "push_lfs_missing"
  | "push_auth_failed"
  | "push_remote_not_found"
  | "push_unreachable"
  | "push_host_key_changed"
  | "push_tls_failed";

const messages: Record<PushFailureCode, string> = {
  push_stale_lease: "The remote branch changed since it was reviewed; the lease refused the push",
  push_rejected: "The remote rejected a non-fast-forward push",
  push_declined: "The remote declined the push (branch protection or repository rules)",
  push_lfs_missing: "The remote declined the push: it lacks the Git LFS files that the commits name, which this push does not upload",
  push_auth_failed: "The remote refused the credentials or write access",
  push_remote_not_found: "The remote repository was not found",
  push_unreachable: "The remote could not be reached; nothing was transferred",
  push_host_key_changed: "The remote host's SSH key does not match the pinned one; nothing was transferred",
  push_tls_failed: "The remote host's TLS certificate could not be verified; nothing was transferred",
};
const failed = (code: PushFailureCode): PushOutcome => ({ kind: "failed", code, message: messages[code] });

/** Classifies only proven outcomes; everything else stays uncertain. */
export function classifyPushOutcome(result: { code: number; stdout: string; stderr: string }, ref: string): PushOutcome {
  if (result.code === 0) return { kind: "pushed" };
  const status = result.stdout
    .split("\n")
    .map((line) => /^(.)\t([^\t]*):([^\t]*)\t(.*)$/.exec(line))
    .find((match) => match?.[3] === ref);
  if (status) {
    const [, flag, , , summary] = status;
    if (flag !== "!") return { kind: "uncertain" };
    if (/^\[rejected\]/.test(summary!)) return failed(/\(stale info\)/.test(summary!) ? "push_stale_lease" : "push_rejected");
    // GitHub (GH008, once the repository uses Git LFS) and GitLab refuse a pointer whose file was never uploaded, and say
    // so beside the ref's status.
    if (/^\[remote rejected\]/.test(summary!)) return failed(/\bGH008\b|unknown Git LFS object|LFS objects are missing/i.test(result.stderr) ? "push_lfs_missing" : "push_declined");
    return { kind: "uncertain" };
  }
  // No ref status: the transfer stopped before refs were negotiated. Only
  // failures that precede sending any objects or commands are definite: over
  // SSH a changed host key, a refused key, a host that refuses the key
  // write access (GitLab, Gitea and Forgejo deploy keys without it) and an
  // unreachable host all end the connection before receive-pack starts; over
  // HTTPS a certificate that can't be verified, refused credentials and a
  // redirect (which r5d's git never follows) end it before git sends its
  // request.
  const stderr = result.stderr;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|Host key for .* has changed/i.test(stderr))
    return failed("push_host_key_changed");
  if (tlsFailed(stderr)) return failed("push_tls_failed");
  if (/Authentication failed|could not read Username|terminal prompts disabled|Invalid username or password|returned error: 40[13]|Permission to \S+ denied|Permission denied \(publickey|does not have write access|not allowed to push|permission denied for writing|is not (?:allowed|authorized) to write|You are not allowed to push|marked as read only|\bread[- ]only\b/i.test(stderr))
    return failed("push_auth_failed");
  if (/Repository not found|repository '[^']*' not found|returned error: 404|returned error: 30[0-8]\b|does not appear to be a git repository|The project you were looking for could not be found/i.test(stderr))
    return failed("push_remote_not_found");
  if (/Could not resolve host|Failed to connect to|Connection refused|Could not resolve hostname|No route to host|Network is unreachable|connect to host .* (?:Connection timed out|Operation timed out)/i.test(stderr)) return failed("push_unreachable");
  return { kind: "uncertain" };
}
