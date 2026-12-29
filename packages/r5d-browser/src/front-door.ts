// The browser client's launcher, for its own bin (bin.ts, `r5d-browser`) and
// for its front door, `otti-browser` of `@octomerge/otti-browser`, which
// depends on this package at exactly its version and calls these.
import { launchClient } from "@ricsam/r5d-api/client-launch";

export { dropUnreadOutput } from "@ricsam/r5d-api/unread-output";

/** Whether `argv` asks for the version, as `main` reads it: `--version`
 * anywhere, or `-v` where `main` parses the arguments. The front door answers
 * that itself, with its own name: this package's own answer stays
 * `r5d-browser <version>`, which every updater checks. */
export async function versionRequested(argv: readonly string[]): Promise<boolean> {
  if (argv.includes("--version")) return true;
  if (!argv.length || argv.includes("--help")) return false;
  // The operator's keeper (`--config <keeper.json>`) and the sign-in parse their own.
  if ((argv.length === 2 && argv[0] === "--config") || argv[0] === "auth") return false;
  // Loaded only here: the launcher itself stays light.
  const { parseBrowserArgs } = await import("./cli-options");
  try {
    return parseBrowserArgs([...argv]).command === "version";
  } catch {
    return false;
  }
}

/** Start the browser client as `command`, the front door that started it,
 * or as itself. The launcher records the command for the client's processes
 * and their update restarts (`OTTI_CLIENT_LAUNCH`, and by its earlier name
 * for a release from before it), which name themselves by it. */
export async function launchBrowser(command?: "otti-browser"): Promise<void> {
  await launchClient({ client: "r5d-browser", main: new URL("./main.mjs", import.meta.url), ...(command ? { command } : {}) });
}
