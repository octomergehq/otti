/**
 * The files of deleted conversations on the user's machines. What a
 * conversation saves on a worker or remote (uploads, downloads, screenshots,
 * reports) is in a folder of its own there, `$OTTI_ROOT/artifacts/<session id>`.
 * Once the conversation is deleted, that folder goes too: the machine names
 * the conversations it holds a folder of, the server answers which of them are
 * deleted (the relay's `deleted-sessions` route), and the machine deletes
 * those folders. Shared by the worker and the server.
 *
 * A machine asks when it starts and each time the poll answer's
 * `deletedSessions` changed. Nothing is remembered on either side, so a
 * machine that was away when a conversation was deleted, or that was stopped
 * while it deleted a folder, finds it when it is back.
 */
import { z } from "zod";
import { RuntimeId } from "./runtime-protocol";

/** The poll answer's field by which a server that answers the question says so. Its value is opaque and changes after
 * a conversation of the account was deleted: the machine asks again then. A server without it is never asked, and
 * nothing is deleted. */
export const DELETED_SESSIONS_POLL_FIELD = "deletedSessions";

/** The most conversations one request names. */
export const DELETED_SESSIONS_REQUEST_MAX = 1000;
/** The relay's `deleted-sessions` request carries these beside the resource's `instanceId`: the conversations the
 * machine holds a folder of. */
export const DeletedSessionsRequest = z.object({ sessionIds: z.array(RuntimeId).min(1).max(DELETED_SESSIONS_REQUEST_MAX) }).strict();
export type DeletedSessionsRequest = z.infer<typeof DeletedSessionsRequest>;

/**
 * Of the conversations a request named:
 * - `deleted`: deleted, and nothing of them is still at work. The machine deletes their folders;
 * - `unknown`: the server knows no conversation of the account by that ID, deleted or not. Their folders stay.
 *
 * The others exist, archived ones included, or are being deleted: their folders stay too.
 */
export const DeletedSessionsAnswer = z.object({ deleted: z.array(RuntimeId), unknown: z.array(RuntimeId) });
export type DeletedSessionsAnswer = z.infer<typeof DeletedSessionsAnswer>;
