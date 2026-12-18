/** Filling one field with a configured secret. Shared by the server's
 * preflight and resolution and by the browser client. No browser or Node
 * imports: the server image ships this file. */

/** Announced by a browser client that can receive a secret and fill it. */
export const BROWSER_SECRET_FILL_CAPABILITY = "browser-secret-fill.v1";
export const hasBrowserSecretFill = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_SECRET_FILL_CAPABILITY);

/** The longest value a fill releases: a password, token or key, not a document. */
export const MAX_BROWSER_SECRET_CHARS = 4096;

/** The fields a secret can be filled into: single-line text-like inputs. */
export const SECRET_FILL_INPUT_TYPES = ["text", "password", "email", "tel", "url", "search"] as const;

/** Names the runtime itself sets in agent shells. A stored entry may share
 * one, but commands never receive the stored value under it, so a fill
 * refuses them rather than guessing which value was meant. The OTTI_
 * namespace is reserved for the platform as a whole: with its underscore, so
 * a name such as OTTIBOT_PASSWORD stays the user's. */
const RUNTIME_NAMES = new Set([
  "PATH", "HOME", "LANG",
  "GH_TOKEN",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  "GIT_SSH_COMMAND", "GIT_SSH_VARIANT",
]);

/** Why a name cannot be filled, if it cannot: not an environment variable
 * name, or one reserved for the runtime. */
export function secretNameProblem(name: unknown): "invalid" | "reserved" | null {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) return "invalid";
  if (/^OTTI_/i.test(name) || RUNTIME_NAMES.has(name.toUpperCase())) return "reserved";
  return null;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The exact origin a secret may be filled into, as the user authorized it:
 * `https://host[:port]`, or `http://` on a loopback host (a local app, for
 * example through a port forward). Nothing else: no path, query, fragment,
 * credentials or trailing slash. Returns the origin; throws a message the
 * agent can act on. */
export function parseSecretOrigin(value: unknown): string {
  const expected = 'expectedOrigin must be the exact origin the user authorized, such as "https://example.com" or "https://login.example.com:8443"';
  if (typeof value !== "string" || !value || value.length > 300) throw new Error(`${expected}.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${expected}.`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)))
    throw new Error("expectedOrigin must use https. Plain http is accepted only for localhost, 127.0.0.1 and [::1].");
  if (url.origin !== value)
    throw new Error(`${expected}: scheme, host and port only, without a path or trailing slash; this one is ${JSON.stringify(url.origin)}.`);
  return url.origin;
}

/** Validates a fill_secret input: the field's ref, the secret's name and the
 * authorized origin. Never a value: the request stays value-free end to end. */
export function validateFillSecretInput(input: Record<string, unknown>): void {
  const unknown = Object.keys(input).filter((key) => !["tabId", "ref", "envName", "expectedOrigin"].includes(key));
  if (unknown.length) throw new Error(`fill_secret accepts only tabId, ref, envName and expectedOrigin, not ${unknown.join(", ")}.`);
  if (typeof input.ref !== "string" || !/^(f\d+)?e\d+$/.test(input.ref))
    throw new Error('ref must be the field\'s own ref, such as "e12" or "f1e3", exactly as printed by browser_read_page.');
  const problem = secretNameProblem(input.envName);
  if (problem === "invalid") throw new Error("envName must be the name of a project or account environment variable, such as LOGIN_PASSWORD.");
  if (problem === "reserved")
    throw new Error(`${String(input.envName)} is reserved for the platform and its runtime: names starting with OTTI_, and PATH, HOME, LANG, GH_TOKEN and the GIT_ identity and SSH variables, cannot be filled.`);
  parseSecretOrigin(input.expectedOrigin);
}
