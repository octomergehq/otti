/**
 * Deletes the files of deleted conversations from this machine
 * (`@ricsam/r5d-api/deleted-sessions`): of a worker with a workspace and of a
 * remote.
 *
 * What a conversation saved here is in its own folder, `$OTTI_ROOT/artifacts/<session id>`.
 * The worker names the conversations it has a folder of, and deletes the
 * folder of each that the server answers is deleted. It only ever deletes a
 * folder it listed itself and the server's answer names, and nothing else
 * beneath its root (`OwnedArtifactStore.removeSession`). An archived
 * conversation is not deleted and keeps its folder, and so does one the server
 * doesn't know, which the log names.
 *
 * It asks when the worker started, each time the poll answer's announcement
 * changed (a conversation was deleted), and every CHECK_INTERVAL_MS, and it
 * looks at the conversations it found deleted once more AGAIN_MS later: a
 * command of theirs that was still ending may have written its folder again,
 * or held it. It keeps no record: a stop or a crash half way leaves a folder
 * that the next start finds again.
 */
import path from "node:path";
import { DELETED_SESSIONS_REQUEST_MAX, DeletedSessionsAnswer, type DeletedSessionsRequest } from "@ricsam/r5d-api/deleted-sessions";
import { mountPoints } from "../runtime/workspace/files";
import { formatCount } from "../runtime/workspace/storage-refusals";

/** How often it asks when nothing was announced. */
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
/** When it looks again at the conversations it found deleted. */
const AGAIN_MS = 60_000;
/** The least time between two checks: a project's deletion announces its
 * conversations' deletions one after the other. */
const PAUSE_MS = 5_000;
/** After a failed check, the next one waits this long (the last repeats). */
const FAILURE_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
/** One request's longest wait for the server. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How many folders one log line names. */
const NAMED_MAX = 20;

/** The conversations' folders of this machine (`OwnedArtifactStore`). */
export type SessionFolders = {
  /** Where they are, for the log: `$OTTI_ROOT/artifacts`. */
  readonly sessionsDirectory: string;
  sessions(): Promise<string[]>;
  removeSession(sessionId: string, mounts: readonly string[]): Promise<"deleted" | "missing">;
};
export type DeletedSessionsCleanup = {
  /** The latest poll answer's announcement; null from a server that doesn't answer the question: it isn't asked. */
  observe(announced: string | null): void;
  /** Stops before the next folder, and abandons a request in flight. */
  close(): void;
};

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(code) ? code : error instanceof Error && error.name !== "Error" ? error.name : "failed";
};
/** `EACCES: permission denied, unlink '/…'`: one bounded line that names the path. */
function failureLine(error: unknown): string {
  const failure = error as NodeJS.ErrnoException | null;
  const message = failure instanceof Error ? failure.message : String(error);
  const text = failure?.path && !message.includes(failure.path) ? `${message}: ${failure.path}` : message;
  return text.replace(/\s+/g, " ").trim().slice(0, 1000);
}

/** Starts it. `ask` sends one request to the relay's `deleted-sessions` route and answers its `result`; `log` writes a
 * line of the worker's log. */
export function startDeletedSessionsCleanup(options: {
  folders: SessionFolders;
  ask: (request: DeletedSessionsRequest, signal: AbortSignal, timeoutMs: number) => Promise<unknown>;
  log: (line: string) => void;
}): DeletedSessionsCleanup {
  const { folders, log } = options;
  const abort = new AbortController();
  let running = false;
  /** The announcement of the last check that finished; none yet. */
  let checked: string | undefined;
  /** When the next check may start, and when it does without an announcement. */
  let earliestAt = 0, dueAt = 0;
  let failures = 0, failureLogged: string | undefined;
  /** The conversations to look at once more, and when. */
  let again: { at: number; sessions: ReadonlySet<string> } | null = null;
  /** The folders this process said something about: one line each. */
  const named = { unknown: new Set<string>(), kept: new Set<string>() };

  /** Asks about `names` and deletes the folders of those that are deleted; answers these. */
  async function check(names: readonly string[]): Promise<Set<string>> {
    const deleted = new Set<string>(), unknown: string[] = [];
    let removed = 0;
    try {
      for (let index = 0; index < names.length && !abort.signal.aborted; index += DELETED_SESSIONS_REQUEST_MAX) {
        const asked = names.slice(index, index + DELETED_SESSIONS_REQUEST_MAX);
        const answer = DeletedSessionsAnswer.safeParse(await options.ask({ sessionIds: asked }, abort.signal, REQUEST_TIMEOUT_MS));
        if (abort.signal.aborted) break;
        const known = new Set(asked);
        // Nothing of an answer that names anything else is believed.
        if (!answer.success || ![...answer.data.deleted, ...answer.data.unknown].every((id) => known.has(id)))
          throw Object.assign(new Error("The server's answer about deleted conversations is invalid"), { code: "invalid_answer" });
        unknown.push(...answer.data.unknown);
        if (!answer.data.deleted.length) continue;
        const mounts = await mountPoints();
        for (const id of new Set(answer.data.deleted)) {
          if (abort.signal.aborted) break;
          deleted.add(id);
          try {
            if ((await folders.removeSession(id, mounts)) === "deleted") removed++;
          } catch (error) {
            if (named.kept.has(id)) continue;
            named.kept.add(id);
            log(`could not delete all files of a deleted conversation: ${failureLine(error)}; what is left of ${path.join(folders.sessionsDirectory, id)} is tried again later`);
          }
        }
      }
    } finally {
      if (removed) log(`deleted the files of ${formatCount(removed)} deleted conversation${removed === 1 ? "" : "s"} from ${folders.sessionsDirectory}`);
    }
    const news = unknown.filter((id) => !named.unknown.has(id));
    for (const id of news) named.unknown.add(id);
    if (news.length)
      log(`${news.length === 1 ? "a folder" : `${formatCount(news.length)} folders`} in ${folders.sessionsDirectory} belong${news.length === 1 ? "s" : ""} to no conversation the server knows, so ${news.length === 1 ? "it stays" : "they stay"}: ${news.slice(0, NAMED_MAX).join(", ")}${news.length > NAMED_MAX ? ", …" : ""}`);
    return deleted;
  }

  async function run(announced: string, only: ReadonlySet<string> | null) {
    running = true;
    try {
      const names = await folders.sessions();
      const deleted = await check(only ? names.filter((name) => only.has(name)) : names);
      if (abort.signal.aborted) return;
      failures = 0;
      failureLogged = undefined;
      if (only) return;
      checked = announced;
      dueAt = performance.now() + CHECK_INTERVAL_MS;
      again = deleted.size ? { at: performance.now() + AGAIN_MS, sessions: deleted } : null;
    } catch (error) {
      if (abort.signal.aborted) return;
      const delay = FAILURE_DELAYS_MS[Math.min(failures++, FAILURE_DELAYS_MS.length - 1)]!, code = errorCode(error);
      earliestAt = performance.now() + delay;
      if (failureLogged !== code) log(`looking for the files of deleted conversations failed (${code}); it is tried again in ${delay < 60_000 ? `${delay / 1000} s` : `${delay / 60_000} min`}`);
      failureLogged = code;
    } finally {
      running = false;
      earliestAt = Math.max(earliestAt, performance.now() + PAUSE_MS);
    }
  }

  return {
    observe(announced) {
      const now = performance.now();
      if (announced === null || running || abort.signal.aborted || now < earliestAt) return;
      if (announced !== checked || now >= dueAt) void run(announced, null);
      else if (again && now >= again.at) {
        const { sessions } = again;
        again = null;
        void run(announced, sessions);
      }
    },
    close() {
      abort.abort();
    },
  };
}
