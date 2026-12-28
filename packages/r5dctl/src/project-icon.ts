/**
 * `r5dctl -p <project> icon [get]|set|reset`: the icon that stands for a project in the sidebar, a color and one or two
 * letters or an emoji. The app works out what its owner doesn't choose. Only they see it.
 */
import { clientCommandName } from "@ricsam/r5d-api/client-launch";
import type { IconColor } from "@ricsam/r5d-api/folders";
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import type { R5dctlClient, R5dctlProjectDescription, R5dctlProjectIcon } from "@ricsam/r5d-api";
import { groupHelp } from "./help-text";
import { ICON_COLOR_WORDS, iconColorName, parseIconColor } from "./icon-flags";
import { parseOperands } from "./operands";

/** What `set` leaves out stays; null is automatic. */
export type ProjectIconCommand = { action: "get" } | { action: "set"; color?: IconColor | null; text?: string | null } | { action: "reset" };

export const PROJECT_ICON_HELP_ENTRIES = [
  { usage: "-p <project> icon [get]", description: "Show the project's icon: its color and its letters or emoji, each automatic until it is chosen." },
  {
    usage: "-p <project> icon set [--color <color>|--no-color] [--text <letters>|--emoji <emoji>|--no-text]",
    description: `Choose the project's icon: a color (${ICON_COLOR_WORDS}), and one or two letters (--text) or one emoji (--emoji). What no flag names stays; --no-color and --no-text make either automatic again.`,
  },
  { usage: "-p <project> icon reset", description: "Make all of the project's icon automatic again." },
] as const;

export const PROJECT_ICON_HELP_TEXT = groupHelp(PROJECT_ICON_HELP_ENTRIES, [
  "The icon stands for the project in your sidebar. Only you see it. An emoji has no color behind it until you choose one.",
  "A folder's icon: r5dctl folder icon <folder> [--color <color>] [--emoji <emoji>].",
]);

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;

/** Parses `get`, `set …` or `reset`. */
export function parseProjectIconCommand(action: string, operands: readonly string[]): ProjectIconCommand {
  if (action !== "set") {
    if (operands.length) throw new CliValidationError(`icon ${action} takes no arguments. To change the icon: r5dctl -p <project> icon set --color <color> --text <letters>`);
    return { action: action as "get" | "reset" };
  }
  const { positionals, values, booleans } = parseOperands(operands, ["--color", "--text", "--emoji"], ["--no-color", "--no-text"], "icon set");
  if (positionals.length || (!values.size && !booleans.size)) throw new CliValidationError("Use icon set [--color <color>|--no-color] [--text <letters>|--emoji <emoji>|--no-text]");
  for (const flags of [["--color", "--no-color"], ["--text", "--emoji", "--no-text"]]) {
    const given = flags.filter((flag) => values.has(flag) || booleans.has(flag));
    if (given.length > 1) throw new CliValidationError(`Use one of ${given.join(" and ")}`);
  }
  const emoji = values.get("--emoji");
  if (emoji !== undefined && !EMOJI.test(emoji)) throw new CliValidationError("--emoji takes one emoji; letters go in --text");
  const text = values.get("--text") ?? emoji;
  return {
    action,
    ...(booleans.has("--no-color") ? { color: null } : values.has("--color") ? { color: parseIconColor(values.get("--color")!) } : {}),
    ...(booleans.has("--no-text") ? { text: null } : text !== undefined ? { text } : {}),
  };
}

/** A project's icon in a few words: `WB on teal`, `🚀`, or `automatic`. */
export function projectIconWords(icon: R5dctlProjectIcon | null): string {
  if (!icon?.color && !icon?.text) return "automatic";
  const color = icon.color ? iconColorName(icon.color) : EMOJI.test(icon.text ?? "") ? null : "its automatic color";
  return `${icon.text ?? "automatic letters"}${color ? ` on ${color}` : ""}`;
}

export async function executeProjectIconCommand(client: Pick<R5dctlClient, "projects">, command: ProjectIconCommand, projectRef: string): Promise<{ data: unknown; human: string }> {
  const known = (project: R5dctlProjectDescription): R5dctlProjectIcon | null => {
    if (project.icon === undefined) throw new Error("This server does not support project icons yet. Update the server.");
    return project.icon;
  };
  const project = await client.projects.describe(projectRef);
  const icon = known(project);
  const answer = (now: R5dctlProjectIcon | null, human: string, from?: { icon: R5dctlProjectIcon | null }) => ({ data: { project: { id: project.id, slug: project.slug }, icon: now, ...(from ? { from } : {}) }, human });
  if (command.action === "get") return answer(icon, `${project.slug}'s icon: ${projectIconWords(icon)}\n${icon ? "" : `Choose one: ${clientCommandName("r5dctl")} -p ${project.slug} icon set --color <color> --text <letters>\n`}`);
  const color = command.action === "reset" ? null : command.color === undefined ? icon?.color : command.color;
  const text = command.action === "reset" ? null : command.text === undefined ? icon?.text : command.text;
  const now = known(await client.projects.update(project.id, { icon: color || text ? { ...(color ? { color } : {}), ...(text ? { text } : {}) } : null }));
  return answer(now, `${project.slug}'s icon is ${projectIconWords(now)} now. It was ${projectIconWords(icon)}.\n`, { icon });
}
