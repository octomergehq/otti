/**
 * Octomerge's commands. People install the front doors
 * under `@octomerge`: `otti`, `otti-worker`, `otti-browser` and
 * `otti-macos-vm`, each of which starts its working package (`@ricsam/r5dctl`,
 * `@ricsam/r5d-worker`, `@ricsam/r5d-browser`, `@ricsam/r5d-macos-vm`) of the
 * same version. The working packages keep their names and their own commands,
 * which installs from before the front doors run, and which updates check
 * (`--version` of a working package always names the working package).
 *
 * This module runs under Node as well as Bun, without dependencies.
 */

/** The commands people and agents use. */
export const OTTI_COMMANDS = { cli: "otti", worker: "otti-worker", browser: "otti-browser", macosVm: "otti-macos-vm" } as const;
/** The working packages' own commands: what an install from before the front
 * doors runs. */
export const R5D_COMMANDS = { cli: "r5dctl", worker: "r5d-worker", browser: "r5d-browser", macosVm: "r5d-macos-vm" } as const;
/** The names a text uses for the CLI, the worker, the browser and the macOS VM's host command. */
export type CommandNames = { readonly cli: string; readonly worker: string; readonly browser: string; readonly macosVm: string };

/** Each front door's command and its package. */
export const FRONT_DOOR_PACKAGES = {
  otti: "@octomerge/otti",
  "otti-worker": "@octomerge/otti-worker",
  "otti-browser": "@octomerge/otti-browser",
  "otti-macos-vm": "@octomerge/otti-macos-vm",
} as const;
export type FrontDoorCommand = keyof typeof FRONT_DOOR_PACKAGES;
export const FRONT_DOOR_COMMAND_NAMES = Object.keys(FRONT_DOOR_PACKAGES) as FrontDoorCommand[];
/** The working client each front door starts, by its own command. */
export type WorkingClient = "r5dctl" | "r5d-worker" | "r5d-browser" | "r5d-macos-vm";
export const FRONT_DOOR_OF: Readonly<Record<WorkingClient, FrontDoorCommand>> = {
  r5dctl: "otti",
  "r5d-worker": "otti-worker",
  "r5d-browser": "otti-browser",
  "r5d-macos-vm": "otti-macos-vm",
};
export const isFrontDoorCommand = (value: unknown): value is FrontDoorCommand =>
  typeof value === "string" && (FRONT_DOOR_COMMAND_NAMES as string[]).includes(value);

/**
 * The capability a worker (or remote) reports when it puts `otti` into
 * agents' shells (`<state>/bin/otti`). Agents' text names
 * Octomerge's commands only for a session on such a worker
 * (`agentCommandNames`): an agent is never told a command its shell lacks.
 */
export const AGENT_OTTI_CAPABILITY = "agentOtti";
/**
 * The capability a worker, remote or browser reports when it uses Octomerge's
 * names for what agents and people set and see: the `OTTI_*` variables, the
 * `$OTTI_ROOT` paths, the git remote `otti` and the browser's
 * `ottiCreateArtifact` (the agent-facing rename). The
 * server's client contract requires it, so the
 * release that introduced it shipped through a cutover: no client without it
 * takes new work, and the server's texts name only the new names.
 */
export const OTTI_NAMES_CAPABILITY = "ottiNames";
/** The command the CLI was started by, `otti` or `r5dctl`, which it names on
 * every API request (informational, like its version header): replies to it
 * name the commands it knows (`cliCommandNames`), and the server counts the
 * old name's use. Absent from CLIs that predate it. The worker's and the
 * browser's `auth` requests name their own command in it too (`otti-worker`,
 * `r5d-browser`, …), so their refusals name the commands their install has. */
export const CLI_COMMAND_HEADER = "x-r5dctl-command";

/** The names agents' text uses on a worker with these capability flags (its
 * metadata's `capabilities`, a record of names set to `true`, or a list of
 * names): Octomerge's when the worker gives agents `otti`, else today's. */
export function agentCommandNames(capabilities: unknown): CommandNames {
  const flags = capabilities as Record<string, unknown> | readonly unknown[] | null | undefined;
  const has = Array.isArray(flags) ? flags.includes(AGENT_OTTI_CAPABILITY) : !!flags && typeof flags === "object" && (flags as Record<string, unknown>)[AGENT_OTTI_CAPABILITY] === true;
  return has ? OTTI_COMMANDS : R5D_COMMANDS;
}

/** The names a reply to a client request uses: Octomerge's when it says a
 * front door started it (`otti`, `otti-worker`, `otti-browser`;
 * `CLI_COMMAND_HEADER`), today's for one that names a working package's
 * command or none. */
export function cliCommandNames(header: string | null | undefined): CommandNames {
  return isFrontDoorCommand(header) ? OTTI_COMMANDS : R5D_COMMANDS;
}

/** The names a reply to an API request uses, by who asked: a client by the
 * command it says it was started by (`cliCommandNames`; a CLI names its
 * version on every request, `x-r5dctl-version`, so one that names no command
 * predates `otti` and gets today's); anyone else (the web app, an API key's
 * client) Octomerge's. */
export function requestCommandNames(headers: { get(name: string): string | null }): CommandNames {
  const command = headers.get(CLI_COMMAND_HEADER);
  if (command !== null || headers.get("x-r5dctl-version") !== null) return cliCommandNames(command);
  return OTTI_COMMANDS;
}

/** The names an installed client knows: Octomerge's for one a front door
 * started (`launch.command`, as its identity reports it; its install has
 * `otti` too), today's for one from before them. For a message about that
 * client, such as how to update or restart it. */
export function installedCommandNames(launch: { command?: unknown } | null | undefined): CommandNames {
  return isFrontDoorCommand(launch?.command) ? OTTI_COMMANDS : R5D_COMMANDS;
}

const R5D_COMMAND_KEYS: Readonly<Record<string, keyof CommandNames>> = { r5dctl: "cli", "r5d-worker": "worker", "r5d-browser": "browser", "r5d-macos-vm": "macosVm" };
/** Today's commands where they stand as commands in a text: a word of their
 * own (after the start, a space, a quote, a backtick or a bracket; before the
 * end, a space, a quote, a backtick, a bracket, punctuation or a sentence's
 * full stop), never part of a path (`~/.config/r5d/r5dctl/config.json`), a
 * package (`@ricsam/r5d-worker`), a scope ID (`r5dctl:read`), a file
 * (`r5d-worker.service`) or another word (`r5dctl-config`). */
const R5D_COMMAND_WORDS = /(^|[\s`'"([])(r5dctl|r5d-worker|r5d-browser|r5d-macos-vm)(?=$|[\s`'")\],;!?]|[:.](?![\w-]))/gm;

/** `text`, a client's own fixed text (its usage, help, an error it writes),
 * with today's commands in it named by `names`: the client's text reads as
 * today's, and a client a front door started names Octomerge's. */
export function withCommandNames(text: string, names: CommandNames): string {
  if (names === R5D_COMMANDS) return text;
  return text.replace(R5D_COMMAND_WORDS, (_match, before: string, word: string) => `${before}${names[R5D_COMMAND_KEYS[word]!]}`);
}
