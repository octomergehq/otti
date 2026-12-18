/** Isolated browser sessions: an r5d-browser runs one Chrome per named
 * session, each with its own profile, so an agent can be signed in to the same
 * site as several accounts at once. Agents create, list and end sessions and
 * open tabs in them; every other tool addresses a tab. Shared by the server's
 * preflight and the browser client. No browser or Node imports: the server
 * image ships this file. */

/** Announced by a browser client that runs sessions. */
export const BROWSER_SESSIONS_CAPABILITY = "browser-sessions.v1";
export const hasBrowserSessions = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_SESSIONS_CAPABILITY);

/** The session every browser has, its own profile as before sessions: its ID
 * and its name. It cannot be ended. */
export const DEFAULT_BROWSER_SESSION = "default";
/** Sessions a browser holds besides the default. Each running one is a Chrome. */
export const MAX_BROWSER_SESSIONS = 20;
/** The actions that address the browser's sessions rather than a tab. */
export const BROWSER_SESSION_ACTIONS = ["create_session", "list_sessions", "end_session"] as const;
export type BrowserSessionAction = (typeof BROWSER_SESSION_ACTIONS)[number];
export const isBrowserSessionAction = (action: string): action is BrowserSessionAction =>
  (BROWSER_SESSION_ACTIONS as readonly string[]).includes(action);

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isBrowserSessionId = (value: unknown): value is string => typeof value === "string" && ID.test(value);

/** Why a new session cannot have this name, if it cannot. Names are unique
 * per browser, compared without case. */
export function browserSessionNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || !NAME.test(name))
    return 'A session name is 1 to 40 letters, digits, dots, hyphens or underscores, starting with a letter or digit, such as "alice".';
  if (name.toLowerCase() === DEFAULT_BROWSER_SESSION) return '"default" names the browser\'s own session, which always exists; choose another name.';
  if (ID.test(name.toLowerCase())) return 'A session name cannot look like a session ID; choose a name such as "alice".';
  return null;
}

/** A reference to an existing session: its name or its ID. */
export const isBrowserSessionReference = (value: unknown): value is string => typeof value === "string" && (NAME.test(value) || ID.test(value));

/** Validates the session actions' inputs and open_tab's `session`. */
export function validateBrowserSessionInput(action: string, input: Record<string, unknown>): void {
  const only = (keys: string[]) => {
    const unknown = Object.keys(input).filter((key) => !keys.includes(key));
    if (unknown.length) throw new Error(`${action} accepts only ${keys.length ? keys.join(" and ") : "no arguments"}, not ${unknown.join(", ")}.`);
  };
  const reference = (key: string) => {
    if (!isBrowserSessionReference(input[key]))
      throw new Error(`${key} names a browser session by its name or ID, as browser_list_sessions lists them, such as "alice".`);
  };
  if (action === "create_session") {
    only(["name"]);
    const problem = browserSessionNameProblem(input.name);
    if (problem) throw new Error(problem);
  }
  if (action === "list_sessions") only([]);
  if (action === "end_session") {
    only(["session"]);
    reference("session");
  }
  if (action === "open_tab" && input.session !== undefined) reference("session");
}
