import path from "node:path";
import type { StatePathsFloor } from "@ricsam/r5d-api/client-update";
import { defaultClientConfigPath, newClientConfigPath } from "@ricsam/r5d-api/client-connection";
import type { BrowserCliOptions } from "./cli-options";
import { personalBrowserUsesNewNames } from "./personal-main";

/** The file that tells a browser release that knows the state's current
 * names (`~/.local/share/otti-browser`, `~/.config/otti/config.json`) from an
 * earlier one: this module's built file, relative to the release's directory
 * in the update store. Keep this file's name: every installed browser that
 * knows these names looks for exactly this path in every target (the floor
 * below), and a release without it is an earlier one, so the release build
 * refuses a browser package without it. */
export const BROWSER_STATE_MARKER = path.join("node_modules", "@ricsam", "r5d-browser", "dist", "mjs", "state-paths.mjs");

/** The browser's floor under its updates (`StatePathsFloor`, client-update.ts):
 * while its state or its sign-in has a name only releases with the marker know
 * (`personalBrowserUsesNewNames`), it never activates an earlier release, which
 * would start a fresh browser with an empty Chrome profile, or find no sign-in. */
export function browserStatePathsFloor(options: Pick<BrowserCliOptions, "rootPath" | "configPath">, stateDirectory: string): StatePathsFloor {
  return {
    marker: BROWSER_STATE_MARKER,
    newNames: () => {
      if (!personalBrowserUsesNewNames(options, stateDirectory)) return null;
      const config = options.configPath ?? defaultClientConfigPath();
      return options.configPath === undefined && path.resolve(config) === newClientConfigPath()
        ? `its state is in ${stateDirectory}, its sign-in in ${config}`
        : `its state is in ${stateDirectory}`;
    },
  };
}
