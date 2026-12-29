// The worker's launcher, for its own bin (bin.ts, `r5d-worker`) and for its
// front door, `otti-worker` of `@octomerge/otti-worker`,
// which depends on this package at exactly its version and calls these.
import { launchClient } from "@ricsam/r5d-api/client-launch";
import { stampLogLines } from "./log-timestamps";

export { dropUnreadOutput } from "@ricsam/r5d-api/unread-output";

/** Whether `argv` asks for the version, as `main` reads it. The front door
 * answers that itself, with its own name: this package's own answer stays
 * `r5d-worker <version>`, which every updater checks. */
export async function versionRequested(argv: readonly string[]): Promise<boolean> {
  return argv.includes("--version");
}

/** Start the worker as `command`, the front door that started it, or as
 * itself. The launcher records the command for the worker's processes and
 * their update restarts (`OTTI_CLIENT_LAUNCH`, and by its earlier name for
 * a release from before it), which name themselves by it. */
export async function launchWorker(command?: "otti-worker"): Promise<void> {
  // start's log carries the time of each line, this launcher's own too
  // (such as that Bun is missing, which a service would log again and again).
  if (process.argv[2] === "start") stampLogLines();
  await launchClient({ client: "r5d-worker", main: new URL("./main.mjs", import.meta.url), ...(command ? { command } : {}) });
}
