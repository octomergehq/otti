import { clientCommandName, currentClientLaunch } from "@ricsam/r5d-api/client-launch";
import { installedCommandNames, withCommandNames } from "@ricsam/r5d-api/command-names";

/** The command that started the worker: `otti-worker`
 * for its front door, else `r5d-worker`. Its log and its messages name it. */
export const WORKER_COMMAND = clientCommandName("r5d-worker");
/** The start of the worker's own log lines: `[otti-worker]` or `[r5d-worker]`. */
export const WORKER_LOG = `[${WORKER_COMMAND}]`;
/** The commands this worker's install has: Octomerge's for one its front door
 * started, the working packages' own for one from before them. */
export const WORKER_NAMES = installedCommandNames(currentClientLaunch("r5d-worker"));
/** `text`, a message about this worker for whoever runs it (its terminal, its
 * service's log), in the names of the commands its install has. */
export const workerNamed = (text: string) => withCommandNames(text, WORKER_NAMES);
