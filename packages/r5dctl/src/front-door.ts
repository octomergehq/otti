// r5dctl's front door: `otti` of `@octomerge/otti`, which depends on this
// package at exactly its version and calls these. The front door gives people
// the `otti` command while this package keeps its own name, so that installed
// clients keep updating.
import { clientLaunchValue, CLIENT_LAUNCH_VARIABLE, detectClientLaunch } from "@ricsam/r5d-api/client-launch";
import { main, parseGlobalArgs } from "./cli";

export { dropUnreadOutput } from "@ricsam/r5d-api/unread-output";

/** Whether `argv` asks for the version, as r5dctl reads it. The front door
 * answers that itself, with its own name: r5dctl's own answer stays
 * `r5dctl <version>`, which the worker's update checks of its bundled CLI. */
export async function versionRequested(argv: readonly string[]): Promise<boolean> {
  try {
    return parseGlobalArgs([...argv]).options.version;
  } catch {
    // r5dctl reports a malformed command line itself.
    return false;
  }
}

/** Run r5dctl as `command`: its help, usage and messages name it, and its
 * requests say they come from it (`x-r5dctl-command`). The launch record
 * names it only for this process: r5dctl takes it out of its environment
 * when it starts (`takeClientLaunch`). */
export async function runCli(command: "otti", argv: string[] = process.argv.slice(2)): Promise<void> {
  process.env[CLIENT_LAUNCH_VARIABLE] = clientLaunchValue("r5dctl", detectClientLaunch("r5dctl", process.argv[1], process.env, command));
  await main(argv);
}
