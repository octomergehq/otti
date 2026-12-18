/**
 * A conversation's links: the session a link names, whichever page of a server it opens.
 * otti takes such a link wherever its conversation reads take a session ID, and the server and the web app read links
 * with the same function.
 *
 * The forms (a file's page, `…/file` after one of them, names its conversation too):
 *
 * - `/p/<id>`: a conversation published to the web, which anyone with the link reads without signing in;
 * - `/t/<team>/s/<id>`: a team's read-only page of a session shared with it (the link names the team);
 * - `/b/<project>/<branch>/chat/<id>`: its owner's chat in a project (a branch name may hold slashes);
 * - `/workspace/chat/<id>`: its owner's account workspace chat.
 *
 * Each as a path, or as an absolute http(s) URL, whose origin names the server it is on. A message's link, as a chat's
 * Copy reference copies it, is its chat's with `?item=<id>` (a search match's has `?match=<node>`): it names that node
 * of the conversation too, which otti's conversation commands that take a node read from the link alone.
 */

/** A session ID as links and the server's routes carry it. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** A conversation node's ID as the server's routes take it (`RuntimeId`): a transcript item's or a runtime node's. */
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
/** An absolute URL: a scheme, then `//`. */
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The session a link names: with the team a team page's link reads it through, the origin of an absolute URL, and
 * the node a message's link points at (`?item=`, else a search match's `?match=`). */
export type SessionLinkTarget = { sessionId: string; team?: string; origin?: string; node?: string };

/**
 * The session ID a link names, of any of the forms a conversation's link takes on a server (see above). Null for
 * anything else: a link to another page, a malformed one, or an ID that can't be a session's. A bare ID is returned
 * as it is, without an origin.
 */
export function sessionLinkTarget(value: string): SessionLinkTarget | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const absolute = ABSOLUTE_URL.test(trimmed);
  if (!absolute && !trimmed.startsWith("/")) return SESSION_ID.test(trimmed) ? { sessionId: trimmed } : null;
  // `//host/…` names another host without saying how to reach it.
  if (!absolute && trimmed.startsWith("//")) return null;
  let url: URL;
  try {
    url = new URL(trimmed, "http://localhost");
  } catch {
    return null;
  }
  if (absolute && url.protocol !== "https:" && url.protocol !== "http:") return null;
  const origin = absolute ? url.origin : undefined;
  const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  // A file page (`…/file`) names its conversation as its chat does.
  const page = segments.at(-1) === "file" ? segments.slice(0, -1) : segments;
  const at = (pattern: readonly string[]) => pattern.length === page.length && pattern.every((part, index) => part === "*" || part === page[index]);
  let sessionId: string | undefined;
  let team: string | undefined;
  if (at(["p", "*"])) sessionId = page[1];
  else if (at(["t", "*", "s", "*"])) [team, sessionId] = [page[1], page[3]];
  else if (page.length >= 5 && page[0] === "b" && page.at(-2) === "chat") sessionId = page.at(-1);
  else if (at(["workspace", "chat", "*"])) sessionId = page[2];
  if (!sessionId || !SESSION_ID.test(sessionId)) return null;
  // A message's link names a node of the conversation too: one that can't be a node's ID names none.
  const node = [url.searchParams.get("item"), url.searchParams.get("match")].map((value) => value?.trim()).find((value) => !!value);
  return { sessionId, ...(team ? { team } : {}), ...(origin ? { origin } : {}), ...(node && NODE_ID.test(node) ? { node } : {}) };
}

/**
 * The hosts a server answers on besides its own: Octomerge's production and stage moved from r5d.dev to
 * octomerge.dev, and their r5d.dev hosts still serve the API (a review app keeps the host it was registered with, so
 * it has none).
 */
const SAME_SERVER_HOSTS: ReadonlyArray<readonly [string, string]> = [
  ["octomerge.dev", "r5d.dev"],
  ["stage.octomerge.dev", "stage.r5d.dev"],
];

/** Whether two origins are one server's: the same origin, or a server's host and its legacy host (`SAME_SERVER_HOSTS`). */
export function sameServerOrigin(left: string, right: string): boolean {
  let one: URL, other: URL;
  try {
    [one, other] = [new URL(left), new URL(right)];
  } catch {
    return false;
  }
  if (one.origin === other.origin) return true;
  if (one.protocol !== "https:" || other.protocol !== "https:" || one.port || other.port) return false;
  return SAME_SERVER_HOSTS.some(([host, legacy]) =>
    (one.hostname === host && other.hostname === legacy) || (one.hostname === legacy && other.hostname === host));
}
