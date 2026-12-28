/** A command group's help in lines that fit a terminal of 80 columns. */

const WIDTH = 80;

export type HelpEntry = { usage: string; description: string };

/** `parts` in lines of at most 80 columns: the first after `indent`, the others after `hanging`. */
function lines(parts: readonly string[], indent: string, hanging = indent): string[] {
  const result: string[] = [];
  let line = "";
  for (const part of parts) {
    if (line && line.length + 1 + part.length > WIDTH) {
      result.push(line);
      line = "";
    }
    line = line ? `${line} ${part}` : `${result.length ? hanging : indent}${part}`;
  }
  return line ? [...result, line] : result;
}

/** Text in lines, each after `indent`. */
export const helpParagraph = (text: string, indent = ""): string => lines(text.split(" "), indent).join("\n");

/** A usage's words, with what stands in brackets as one. */
function usageParts(usage: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  for (const word of usage.split(" ")) {
    if (depth > 0) parts[parts.length - 1] += ` ${word}`;
    else parts.push(word);
    for (const character of word) depth += "[(".includes(character) ? 1 : "])".includes(character) ? -1 : 0;
  }
  return parts;
}
const usageLines = (usage: string) => lines(["r5dctl", ...usageParts(usage)], "  ", "      ").join("\n");

/** What `<command> --help` prints. */
export const commandHelp = ({ usage, description }: HelpEntry): string => `Usage:\n${usageLines(usage)}\n\n${helpParagraph(description)}\n`;

/** What `<group> --help` prints: its commands, then `notes`, each a paragraph, or lines that are laid out already. */
export const groupHelp = (entries: readonly HelpEntry[], notes: ReadonlyArray<string | readonly string[]>): string =>
  [
    "Usage:",
    ...entries.flatMap((entry) => [usageLines(entry.usage), helpParagraph(entry.description, "    ")]),
    ...notes.flatMap((note) => ["", typeof note === "string" ? helpParagraph(note) : note.join("\n")]),
    "",
  ].join("\n");
