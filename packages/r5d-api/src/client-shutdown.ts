/**
 * A browser's shutdown, asked from its settings (Shut down or remove): the
 * server records the request on the browser's registration and names it in
 * the answers to that browser's polls (`shutdown`). The browser stops as it
 * does when someone stops it, reports that last (`POST
 * /api/personal/resources/browser/<id>/stopped` with the request's id), which
 * ends its lease at once, and exits with the code of a refused sign-in (78),
 * so that a service manager set up to honour it doesn't start it again. A
 * worker or remote is shut down by its `remove` request instead
 * (worker-removal.ts). Shared by the browser and the server.
 */
import { z } from "zod";

/** A browser that takes a shutdown request advertises this capability. */
export const CLIENT_SHUTDOWN_CAPABILITY = "clientShutdown";

/** The request, as a poll's answer names it to the browser it is for. */
export const ClientShutdownRequest = z.object({ id: z.string().uuid() }).strict();
export type ClientShutdownRequest = z.infer<typeof ClientShutdownRequest>;
