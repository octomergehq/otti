/** HTTP sign-ins: the Basic or Digest challenge a server answers a
 * page's navigation with, for which Chrome would show a sign-in prompt of its
 * own. Shared by the server's preflight and secret release and by the browser
 * client. No browser or Node imports: the server image ships this file. */
import { parseSecretOrigin, secretNameProblem } from "./browser-secret-input";

/** Announced by a browser client that reports HTTP sign-ins as dialogs and
 * answers them with secrets the server releases to it. */
export const BROWSER_HTTP_AUTH_CAPABILITY = "browser-http-auth.v1";
export const hasBrowserHttpAuth = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_HTTP_AUTH_CAPABILITY);

/** The dialog type of an HTTP sign-in in browser_events, results and wake events. */
export const HTTP_AUTH_DIALOG = "http_auth";

/** The longest username or password a takeover viewer sends: what a secret can hold. */
export const MAX_HTTP_AUTH_CREDENTIAL_CHARS = 4096;

const CREDENTIAL_FIELDS = ["usernameEnvName", "passwordEnvName", "expectedOrigin"] as const;

/** Whether a handle_dialog input signs in with stored secrets: it names them. */
export function hasHttpAuthCredentials(input: Readonly<Record<string, unknown>> | undefined | null): boolean {
  return !!input && CREDENTIAL_FIELDS.some((key) => input[key] !== undefined && input[key] !== null);
}

/** The secrets an HTTP sign-in names, once validated. */
export function httpAuthSecretNames(input: Readonly<Record<string, unknown>>): { usernameEnvName: string; passwordEnvName: string } {
  return { usernameEnvName: String(input.usernameEnvName), passwordEnvName: String(input.passwordEnvName) };
}

/** Validates handle_dialog's sign-in fields: the names of the secrets that
 * hold the username and the password, and the origin the user authorized them
 * for. All three together, only to accept, never with promptText. Never a
 * value: the request stays value-free end to end, as browser_fill_secret's. */
export function validateHttpAuthCredentials(input: Readonly<Record<string, unknown>>): void {
  if (!hasHttpAuthCredentials(input)) return;
  const missing = CREDENTIAL_FIELDS.filter((key) => input[key] === undefined || input[key] === null);
  if (missing.length)
    throw new Error(`An HTTP sign-in takes usernameEnvName, passwordEnvName and expectedOrigin together: ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} missing.`);
  if (input.decision !== "accept")
    throw new Error('usernameEnvName, passwordEnvName and expectedOrigin sign in with decision "accept". To cancel an HTTP sign-in, use decision "dismiss" without them.');
  if (input.promptText !== undefined) throw new Error("promptText answers a JavaScript prompt. An HTTP sign-in takes usernameEnvName and passwordEnvName instead.");
  for (const key of ["usernameEnvName", "passwordEnvName"] as const) {
    const problem = secretNameProblem(input[key]);
    if (problem === "invalid") throw new Error(`${key} must be the name of a project or account environment variable, such as ${key === "usernameEnvName" ? "SITE_USERNAME" : "SITE_PASSWORD"}. Never the value.`);
    if (problem === "reserved")
      throw new Error(`${String(input[key])} is reserved for the platform and its runtime: names starting with OTTI_, and PATH, HOME, LANG, GH_TOKEN and the GIT_ identity and SSH variables, cannot be used.`);
  }
  parseSecretOrigin(input.expectedOrigin);
}
