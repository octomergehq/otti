/**
 * HTTPS remotes on the worker. A Pull or Push of an HTTPS remote carries the
 * project's username and access token, or none for a public repository,
 * inside the encrypted relay action. Git gets
 * them as an `Authorization` header in its environment configuration
 * (GIT_CONFIG_COUNT), for the remote's origin only; it follows no redirect,
 * runs no credential helper and asks no question, so the token goes to that
 * origin and nowhere else and never appears in argv, a URL or a diagnostic.
 */
import { WorkspaceError } from "./contracts";

/** The credential of an HTTPS remote's transfer: a username and token, or null for a remote that needs none. */
export type HttpsTransport = { username: string; token: string } | null;

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const PATH = /^\/[A-Za-z0-9._~/+-]+$/;
const USERNAME = /^[^\s:\x00-\x1f\x7f]{1,256}$/u;
const TOKEN = /^[^\x00-\x1f\x7f]{1,4096}$/u;

/** The origin (`https://host[:port]`) of an HTTPS remote URL, or null for any other URL and for one with a user,
 * password, query, fragment or a path outside a conservative set. */
export function httpsRemoteOrigin(url: string): string | null {
  const value = url.trim();
  if (!value || value.length > 2048 || /[\s\0]/.test(value) || !/^https:\/\//i.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (!HOST.test(host) || !PATH.test(decodeURIComponent(parsed.pathname)) || parsed.pathname.split("/").some((segment) => segment === "." || segment === "..")) return null;
  return `https://${host}${parsed.port ? `:${parsed.port}` : ""}`;
}

export const isHttpsRemoteUrl = (url: string) => httpsRemoteOrigin(url) !== null;

/** Refuses an HTTPS transport that is not an https URL and either nothing or a username and token git can send
 * in a Basic `Authorization` header. Answers the remote's origin. */
export function validateHttpsTransport(url: string, https: unknown): string {
  const origin = httpsRemoteOrigin(url);
  const value = https as { username?: unknown; token?: unknown } | null | undefined;
  if (!origin || value === undefined || (value !== null && (typeof value !== "object" || typeof value.username !== "string" || typeof value.token !== "string" || !USERNAME.test(value.username) || !TOKEN.test(value.token))))
    throw new WorkspaceError("invalid_remote", "Expected an HTTPS remote with its username and access token, or none", true);
  return origin;
}

/** The environment configuration one git command needs to reach the HTTPS remote at `url` with `https`. Pass it
 * as the command's `env`, with `-c protocol.https.allow=always` in its arguments. */
export function httpsTransportEnvironment(url: string, https: HttpsTransport): Record<string, string> {
  const origin = validateHttpsTransport(url, https);
  const entries: Array<[string, string]> = [
    ["http.followRedirects", "false"],
    ["credential.helper", ""],
    ...(https ? ([[`http.${origin}/.extraHeader`, `Authorization: Basic ${Buffer.from(`${https.username}:${https.token}`, "utf8").toString("base64")}`]] as Array<[string, string]>) : []),
  ];
  return {
    GIT_CONFIG_COUNT: String(entries.length),
    ...Object.fromEntries(entries.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
  };
}

/**
 * What git says, through its TLS library, when a host's certificate can't be verified (self-signed, a private CA,
 * expired, issued for another name): OpenSSL's `SSL certificate problem: …` and `no alternative certificate subject
 * name matches target host name`, GnuTLS's `server verification failed: …` (Debian's git; `server certificate
 * verification failed` before it) and `certificate subject name … does not match target hostname`, and curl's own
 * text when the library gave none.
 */
export const TLS_VERIFICATION_FAILURE =
  /SSL certificate problem|server (?:certificate )?verification failed|certificate verify failed|unable to get local issuer certificate|self[- ]signed certificate|certificate has expired|no alternative certificate subject name matches target host|certificate subject name .* does not match target host|SSL peer certificate or SSH remote key was not OK/i;

/** Whether a failed HTTPS transfer met a certificate r5d couldn't verify. */
export const tlsFailed = (stderr: string) => TLS_VERIFICATION_FAILURE.test(stderr);
