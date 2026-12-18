import { clientCommandName, currentClientLaunch } from "@ricsam/r5d-api/client-launch";
import { installedCommandNames, withCommandNames } from "@ricsam/r5d-api/command-names";

/** The command that started the browser client:
 * `otti-browser` for its front door, else `r5d-browser`. Its log and its
 * messages name it. */
export const BROWSER_COMMAND = clientCommandName("r5d-browser");
/** The start of the browser client's own log lines: `[otti-browser]` or `[r5d-browser]`. */
export const BROWSER_LOG = `[${BROWSER_COMMAND}]`;
/** The commands this browser's install has: Octomerge's for one its front door
 * started, the working packages' own for one from before them. */
export const BROWSER_NAMES = installedCommandNames(currentClientLaunch("r5d-browser"));
/** `text`, a message about this browser client (for its user, or an agent
 * that relays it to them), in the names of the commands its install has. */
export const browserNamed = (text: string) => withCommandNames(text, BROWSER_NAMES);
