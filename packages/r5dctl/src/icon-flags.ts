/** The colors of a folder's and a project's icon on the command line: by the names the app shows, or the API's. */
import { ICON_COLOR_NAMES, ICON_COLORS, type IconColor } from "@ricsam/r5d-api/folders";
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";

/** A color's name as one word of a command: `light-blue`. */
const word = (color: IconColor) => ICON_COLOR_NAMES[color].replaceAll(" ", "-");
const words = ICON_COLORS.map(word);
export const ICON_COLOR_WORDS = `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`;

export function parseIconColor(value: string): IconColor {
  const name = value.trim().toLowerCase().replace(/[\s_]+/g, "-").replace("grey", "gray");
  const color = ICON_COLORS.find((known) => known === name || word(known) === name);
  if (!color) throw new CliValidationError(`--color takes ${ICON_COLOR_WORDS}`);
  return color;
}

/** A color of the API's as people read it. */
export const iconColorName = (color: string): string => ICON_COLOR_NAMES[color as IconColor] ?? color;
