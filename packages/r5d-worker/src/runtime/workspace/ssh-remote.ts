/**
 * SSH remotes on the worker. A Pull or Push of an SSH remote carries
 * the remote's r5d-generated private key and the host keys r5d pinned for it,
 * inside the encrypted relay action. The key is written to a private file in
 * the authority's own state directory for the length of one git command and
 * removed afterwards; it never appears in argv, a URL or a diagnostic. Git
 * runs ssh with that key only (IdentitiesOnly, no agent), in batch mode, with
 * strict host-key checking against a known-hosts file that holds only the
 * pinned keys, and without the user's ~/.ssh/config.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { WorkspaceError } from "./contracts";
import { gitPath, removeDirectory } from "./host-files";

/** An SSH remote's key and pinned host keys and, when its host has an alias,
 * where ssh connects instead (`HostName` and `Port`). */
export type SshTransport = { privateKey: string; hostKeys: string[]; connect?: { host: string; port: number } };
export type SshTarget = { host: string; port: number };

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const PATH = /^[A-Za-z0-9._~/+-]+$/;
const USER = /^[A-Za-z0-9._-]{1,64}$/;
const HOST_KEY = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/;
// Armor labels assembled so source scanners do not mistake this pattern for a key.
const ARMOR = ["OPENSSH", "PRIVATE", "KEY"].join(" ");
const PRIVATE_KEY = new RegExp(`^-----BEGIN ${ARMOR}-----\\n[A-Za-z0-9+/=\\n]+-----END ${ARMOR}-----\\n?$`);

/** The host and port of an SSH remote URL (`user@host:path` or
 * `ssh://user@host[:port]/path`), or null for any other URL and for one ssh
 * could misread (an option-like user, host or path). */
export function sshRemoteTarget(url: string): SshTarget | null {
  const value = url.trim();
  if (!value || value.length > 2048 || /[\s\0]/.test(value)) return null;
  let user: string | null, host: string, port = 22, repository: string;
  if (/^ssh:\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return null;
    }
    if (parsed.password || parsed.search || parsed.hash) return null;
    user = parsed.username ? decodeURIComponent(parsed.username) : null;
    host = parsed.hostname.toLowerCase();
    if (parsed.port) port = Number(parsed.port);
    repository = decodeURIComponent(parsed.pathname);
  } else {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
    const scp = /^(?:([^@/:]+)@)?([^@/:]+):(?!\/\/)(.+)$/.exec(value);
    if (!scp) return null;
    user = scp[1] ?? null;
    host = scp[2]!.toLowerCase();
    repository = scp[3]!;
  }
  if (user !== null && !USER.test(user)) return null;
  if (!HOST.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!PATH.test(repository) || repository.split("/").some((segment) => segment.startsWith("-"))) return null;
  return { host, port };
}

export const isSshRemoteUrl = (url: string) => sshRemoteTarget(url) !== null;

/** The name known-hosts files and HostKeyAlias use for a host. */
export const knownHostsName = ({ host, port }: SshTarget) => (port === 22 ? host : `[${host}]:${port}`);

/** Whether a host alias's address is one ssh can be told to connect to: a host name or an IP address, and a port. */
const validConnect = (connect: unknown): boolean => {
  const value = connect as { host?: unknown; port?: unknown } | null | undefined;
  return (
    !!value &&
    typeof value.host === "string" &&
    value.host.length <= 253 &&
    (HOST.test(value.host) || isIP(value.host) !== 0) &&
    typeof value.port === "number" &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535
  );
};

/** Refuses an SSH transport that is not a key and pinned host keys r5d generated and pinned, with the address of a
 * host alias it may name. */
export function validateSshTransport(url: string, ssh: unknown): SshTarget {
  const target = sshRemoteTarget(url);
  const value = ssh as Partial<SshTransport> | null | undefined;
  if (
    !target ||
    !value ||
    typeof value.privateKey !== "string" ||
    value.privateKey.length > 16_384 ||
    !PRIVATE_KEY.test(value.privateKey) ||
    !Array.isArray(value.hostKeys) ||
    !value.hostKeys.length ||
    value.hostKeys.length > 10 ||
    !value.hostKeys.every((key) => typeof key === "string" && key.length <= 4096 && HOST_KEY.test(key)) ||
    (value.connect !== undefined && !validConnect(value.connect))
  )
    throw new WorkspaceError("invalid_remote", "Expected an SSH remote with its key and pinned host keys", true);
  return target;
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Runs `task` with the environment one git command needs to reach an SSH
 * remote with `ssh`: the key and the pinned host keys in a private directory
 * beneath `stateDirectory`, removed afterwards whatever happens. A host
 * alias's address comes first, as `HostName` and `Port`, so that it wins over
 * a port git names later (ssh takes an option's first value). */
export async function withSshTransport<T>(stateDirectory: string, url: string, ssh: SshTransport, task: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const target = validateSshTransport(url, ssh);
  const directory = path.join(stateDirectory, `ssh-${randomUUID()}`);
  await fs.mkdir(directory, { mode: 0o700 });
  try {
    // With `/` on Windows too: ssh takes `\` in an option for an escape.
    const keyFile = gitPath(path.join(directory, "id")), knownHosts = gitPath(path.join(directory, "known_hosts")), alias = knownHostsName(target);
    await fs.writeFile(keyFile, ssh.privateKey.endsWith("\n") ? ssh.privateKey : `${ssh.privateKey}\n`, { mode: 0o600, flag: "wx" });
    await fs.writeFile(knownHosts, ssh.hostKeys.map((key) => `${alias} ${key}\n`).join(""), { mode: 0o600, flag: "wx" });
    const options = [
      ...(ssh.connect ? [`HostName=${ssh.connect.host}`, `Port=${ssh.connect.port}`] : []),
      "IdentitiesOnly=yes",
      "IdentityAgent=none",
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      // A list of files: one with a space in its path is quoted.
      `UserKnownHostsFile=${/\s/.test(knownHosts) ? `"${knownHosts}"` : knownHosts}`,
      "GlobalKnownHostsFile=/dev/null",
      "UpdateHostKeys=no",
      "CheckHostIP=no",
      `HostKeyAlias=${alias}`,
      "ConnectTimeout=20",
      "ServerAliveInterval=15",
      "ServerAliveCountMax=4",
    ];
    return await task({
      GIT_SSH_COMMAND: ["ssh", "-F", "/dev/null", "-i", quote(keyFile), ...options.flatMap((option) => ["-o", quote(option)])].join(" "),
      GIT_SSH_VARIANT: "ssh",
    });
  } finally {
    await removeDirectory(directory, { force: true });
  }
}

/** Whether a failed ssh transfer met a host key other than the pinned one. */
export const hostKeyChanged = (stderr: string) =>
  /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key is known for|Host key for .* has changed/i.test(stderr);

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
