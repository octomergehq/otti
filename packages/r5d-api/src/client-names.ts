import path from "node:path";
import type { ClientNames, ClientNamesPathKind } from "./client-identity";
import { currentClientLaunch, launcherVariableNames, type LaunchedClient } from "./client-launch";

/**
 * The names report of a worker's or a browser's identity (`ClientNames`):
 * which of r5d's earlier names the client still uses. Its owner moves a
 * machine to the current names with `otti-worker move`, and the report shows
 * what is left: a state directory, a root or an installation's directory
 * with an earlier name, the earlier sign-in file, and a launcher installed
 * from a release that passes its variables only under their earlier names.
 */

/** Whether a path carries one of the earlier names: a component `r5d`,
 * `.r5d`, or one that starts with `r5d-` or `r5d.` (`~/.local/share/r5d`,
 * `~/.r5d/personal-browser`, `~/.config/r5d/r5dctl/config.json`, an
 * installation's directory `r5d-prod-…`, a home `/home/r5d`). */
export function pathHasEarlierNames(value: string): boolean {
  return value.split(/[\\/]+/).some((part) => /^\.?r5d(?![a-z0-9])/i.test(part));
}

/** The report of a client whose state is `stateDirectory`, from the paths it
 * uses (each with what it is; the ones without an earlier name are left out)
 * and the launcher that started this process. */
export function clientNamesReport(input: {
  client: Exclude<LaunchedClient, "r5dctl">;
  stateDirectory: string;
  paths: Array<{ kind: ClientNamesPathKind; path: string | null | undefined }>;
  environment?: Record<string, string | undefined>;
}): ClientNames {
  const earlier: ClientNames["earlier"] = [];
  for (const entry of input.paths) {
    if (!entry.path || !path.isAbsolute(entry.path) || !pathHasEarlierNames(entry.path)) continue;
    if (!earlier.some((known) => known.kind === entry.kind && known.path === entry.path)) earlier.push({ kind: entry.kind, path: entry.path });
  }
  return {
    stateDirectory: input.stateDirectory,
    earlier: earlier.slice(0, 8),
    launcher: { version: currentClientLaunch(input.client).launcherVersion ?? null, variables: launcherVariableNames(input.environment ?? process.env) },
  };
}
