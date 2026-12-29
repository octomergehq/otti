/**
 * `r5dctl sidebar`: the sections of the user's own sidebar, which its layout My own shows. A section has a name and a rule,
 * and a chat is in the first section whose rule it fits. The server reads the rules and counts the chats. Here the sections
 * are lines, `Open pull requests: pr:open`: `sidebar show` prints them, and `sidebar set` reads them.
 */
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import {
  R5dctlApiError,
  r5dctlErrorCode,
  shellWord,
  type R5dctlClient,
  type R5dctlSidebar,
  type R5dctlSidebarSection,
  type R5dctlSidebarSections,
  type R5dctlSidebarSectionsInput,
} from "@ricsam/r5d-api";
import { groupHelp } from "./help-text";
import { parseOperands } from "./operands";

/** Where a section goes among the others. */
type Place = "first" | "last" | { before: string } | { after: string };
/** What becomes of the chats no rule fits, as the API says it. */
type RestBy = NonNullable<R5dctlSidebarSections["rest"]>["by"] | null;
type SectionsSource = { kind: "stdin" } | { kind: "file"; path: string };

/** What a command doesn't name stays as it is. */
export type SidebarCommand =
  | { action: "show"; inbox: boolean }
  | { action: "add"; name: string; rule: string; place: Place }
  | { action: "change"; section: string; name?: string; rule?: string; place?: Place }
  | { action: "remove"; sections: string[] }
  | { action: "rest"; by?: RestBy; name?: string }
  | { action: "set"; source: SectionsSource | "inbox" }
  | { action: "undo" };

const PLACES = "--before <section>|--after <section>";
export const SIDEBAR_HELP_ENTRIES = [
  {
    usage: "sidebar show [--inbox]",
    description:
      "Show the sections of your sidebar's layout My own in their order, one a line as `Name: rule` with how many chats are in it now, and last what becomes of the chats no rule fits. `sidebar set` reads these lines. --inbox shows those of the layout Inbox instead, to start from.",
  },
  {
    usage: `sidebar add <name> <rule> [--first|${PLACES}]`,
    description: "Add a section for the chats that fit a rule, such as 'pr:open' or 'running or waiting': the last one, or where a flag says.",
  },
  {
    usage: `sidebar change <section> [--name <name>] [--rule <rule>] [--first|--last|${PLACES}]`,
    description: "Give a section another name, another rule or another place. What no flag names stays.",
  },
  { usage: "sidebar remove <section>...", description: "Remove sections. A chat in one goes to the next section whose rule it fits, else to the rest." },
  {
    usage: "sidebar rest [projects|list|hidden] [--name <name>]",
    description:
      "Say what becomes of the rest, the chats no rule fits. They stand after the sections, in their folders and projects (projects) or as one list (list), under a name, or are not in the sidebar (hidden). With projects, one whose chats are all in sections keeps its row there: when each project has a section, list suits better.",
  },
  {
    usage: "sidebar set (-|--file <path>|--inbox)",
    description:
      "Replace all of the sections, by those on stdin (-) or in a file, written as sidebar show prints them. The rest has a line of its own, as in 'Everything else: rest:projects', also with rest:list or rest:hidden, and stays as it is without one. --inbox makes them a copy of the layout Inbox.",
  },
  {
    usage: "sidebar undo",
    description:
      "Take back the last change of the sections, whoever made it; once more, and it is back. Only the last one can be taken back, so change several things with one `sidebar set`.",
  },
] as const;

export const SIDEBAR_HELP_TEXT = groupHelp(SIDEBAR_HELP_ENTRIES, [
  "These are the sections of the layout My own, which the sidebar shows once it is chosen there under View. A change of them shows on every device at once. The layout is chosen on each device, as is the order of the chats in it, the latest active first unless View says otherwise, and no command can change either.",
  "A chat is in the first section whose rule it fits, and only there: with Open pull requests above Running, a chat that is both is in Open pull requests. <section> is a section's name, in upper or lower case, or its ID, which --json has. The chats teammates share with you are in the sections too, archived ones are not.",
  [
    "The words of a rule say of a chat:",
    "  needs-you        it is yours to act on: an agent asks you something, its",
    "                   answer is unseen, or it stopped and needs you to go on",
    "  unseen, seen     you haven't seen its latest answer, or you have",
    "  draft            a draft waits in it, a message that isn't sent yet",
    "  asking           an agent asks you something",
    "  running          an agent works",
    "  waiting          an agent waits: for a timer, its sub-agents, a worker",
    "  stopped          an agent stopped before it was finished, or you stopped it",
    "  done             its agent finished and asks nothing, whether or not you have",
    "                   seen its answer",
    "  pr:open          its branch has an open pull request, or a draft one; also",
    "                   pr:draft, pr:merged, pr:closed, and pr:none: it has none",
    "  project:web      it is in the project web; a name with spaces in quotes,",
    "                   project:\"web shop\", a team's project by its repository,",
    "                   project:acme/api; project:none: in no project",
    "  branch:login     its branch's name contains login",
    "  active:7d        it was active in the last 7 days; also 1h, 1d, 30d, 90d and",
    "                   today",
    "  created:7d       it was created then; the same times",
    "  invoice          its name contains invoice, as with any other word. In quotes,",
    "                   text with spaces, \"fix the bug\", or a word above, \"running\";",
    "                   a quote in it is written twice",
  ],
  [
    "Together:",
    "  pr:open running                both (or: pr:open and running)",
    "  running or waiting             either",
    "  not done                       every other chat (or: -done)",
    "  (running or draft) not pr:none parentheses first, then not, and, or",
  ],
  "Sub-agents count for asking, running, waiting, stopped and draft: a chat fits when any of its agents does. No word names a folder. Put a rule in single quotes. There are at most 12 sections; a name has at most 40 characters, a rule at most 300 and 16 words.",
  [
    "For example, open pull requests above what is running:",
    "  r5dctl sidebar add 'Open pull requests' 'pr:open' --before Running",
    "A section for a project, and one for what was active today:",
    "  r5dctl sidebar add Storefront 'project:storefront'",
    "  r5dctl sidebar add Today 'active:today'",
    "The chats of the last 7 days, each with its project, to see what there is:",
    "  r5dctl sessions recent --no-subagents --since 7d",
    "All of the sections at once. These hide what is done, once you have seen it:",
    "  r5dctl sidebar set - <<'EOF'",
    "  Needs you: needs-you",
    "  Open pull requests: pr:open not done",
    "  Not done: not done",
    "  Everything else: rest:hidden",
    "  EOF",
  ],
]);

/* ---------------------------------------------------------------- operands */

const usageOf = (action: SidebarCommand["action"]) => `Use r5dctl ${SIDEBAR_HELP_ENTRIES.find((entry) => entry.usage.startsWith(`sidebar ${action}`))!.usage}`;
const QUOTE = "Put a name with spaces, and a rule, in single quotes.";

/** What becomes of the rest: the word for it, and others someone may write. */
const REST: ReadonlyArray<{ by: RestBy; words: readonly [string, ...string[]] }> = [
  { by: "project", words: ["projects", "project", "by-project"] },
  { by: "time", words: ["list", "time", "one-list"] },
  { by: null, words: ["hidden", "none", "hide", "not-shown"] },
];
const restWord = (by: RestBy) => REST.find((entry) => entry.by === by)!.words[0];
/** Undefined for a word that says nothing of the rest. */
const restBy = (word: string): RestBy | undefined => REST.find((entry) => entry.words.includes(word.trim().toLowerCase()))?.by;
/** What a rule says of the rest, as in `rest:list`; undefined for a section's rule. */
function restOfRule(rule: string): RestBy | undefined {
  const word = /^rest:(.*)$/i.exec(rule.trim())?.[1];
  if (word === undefined) return undefined;
  const by = restBy(word);
  if (by === undefined) throw new CliValidationError(`Unknown rule ${rule.trim()}: use rest:projects, rest:list or rest:hidden`);
  return by;
}

/** At most one of the flags that say where a section goes. */
function placeOf(values: ReadonlyMap<string, string>, booleans: ReadonlySet<string>): Place | undefined {
  const given: Place[] = [];
  if (booleans.has("--first")) given.push("first");
  if (booleans.has("--last")) given.push("last");
  if (values.has("--before")) given.push({ before: values.get("--before")! });
  if (values.has("--after")) given.push({ after: values.get("--after")! });
  if (given.length > 1) throw new CliValidationError("Use one of --first, --last, --before and --after");
  return given[0];
}

/** Parses `sidebar <action> ...`. `options` are the global ones given with it. */
export function parseSidebarCommand(args: readonly string[], options: { session?: string; project?: string; branch?: string }): SidebarCommand {
  const [action, ...rest] = args;
  if (options.project || options.branch || options.session)
    throw new CliValidationError("sidebar takes no -p, no -b and no -s: its sections hold the chats of every project. A rule can name a project: 'project:storefront'");
  /** The operands of `command`, as many as `counts` allows; what it doesn't take is refused with what it does. */
  const read = (command: SidebarCommand["action"], counts: readonly [number, number], valueFlags: readonly string[] = [], booleanFlags: readonly string[] = []) => {
    try {
      const operands = parseOperands(rest, valueFlags, booleanFlags, `sidebar ${command}`, [], { dashed: true });
      const count = operands.positionals.length;
      if (count < counts[0] || count > counts[1]) throw new CliValidationError(count > 1 && counts[1] > 0 ? QUOTE : "");
      return operands;
    } catch (error) {
      throw error instanceof CliValidationError ? new CliValidationError([error.message, usageOf(command)].filter(Boolean).join("\n")) : error;
    }
  };
  switch (action) {
    case "show":
      return { action, inbox: read(action, [0, 0], [], ["--inbox"]).booleans.has("--inbox") };
    case "undo":
      read(action, [0, 0]);
      return { action };
    case "add": {
      const { positionals, values, booleans } = read(action, [2, 2], ["--before", "--after"], ["--first", "--last"]);
      return { action, name: positionals[0]!, rule: positionals[1]!, place: placeOf(values, booleans) ?? "last" };
    }
    case "change": {
      const { positionals, values, booleans } = read(action, [1, 1], ["--name", "--rule", "--before", "--after"], ["--first", "--last"]);
      const name = values.get("--name"), rule = values.get("--rule"), place = placeOf(values, booleans);
      if (name === undefined && rule === undefined && place === undefined) throw new CliValidationError(`Say what changes: its name, its rule or its place\n${usageOf(action)}`);
      return { action, section: positionals[0]!, ...(name !== undefined ? { name } : {}), ...(rule !== undefined ? { rule } : {}), ...(place !== undefined ? { place } : {}) };
    }
    case "remove":
      return { action, sections: read(action, [1, Infinity]).positionals };
    case "rest": {
      const { positionals, values } = read(action, [0, 1], ["--name"]);
      const word = positionals[0]?.replace(/^rest:/i, ""), name = values.get("--name"), by = word === undefined ? undefined : restBy(word);
      if (by === undefined && (word !== undefined || name === undefined)) throw new CliValidationError(`${word === undefined ? "" : `Unknown ${JSON.stringify(word)}. `}${usageOf(action)}`);
      return { action, ...(by !== undefined ? { by } : {}), ...(name !== undefined ? { name } : {}) };
    }
    case "set": {
      const { positionals, values, booleans } = read(action, [0, 1], ["--file"], ["--inbox"]);
      const file = values.get("--file"), inbox = booleans.has("--inbox"), stdin = positionals.length > 0;
      const given = [file !== undefined, inbox, stdin].filter(Boolean).length;
      // Without any of them it reads what is piped to it.
      if (given > 1 || (stdin && positionals[0] !== "-") || (!given && process.stdin.isTTY)) throw new CliValidationError(usageOf(action));
      return { action, source: inbox ? "inbox" : file === undefined || file === "-" ? { kind: "stdin" } : { kind: "file", path: file } };
    }
    default:
      throw new CliValidationError(
        [`Unknown sidebar command: ${action}`, "Usage:", ...SIDEBAR_HELP_ENTRIES.map((entry) => `  r5dctl ${entry.usage}`), "Run `r5dctl sidebar --help` for what each one does and the words of a rule."].join("\n"),
      );
  }
}

/* ------------------------------------------------------ sections as lines */

/** What a hidden rest is called, for as long as it has no name. */
const REST_NAME = "Everything else";

/** A name as its line starts with it: in quotes where it would read as something else. */
function nameText(name: string): string {
  const text = name.replace(/\p{Cc}+/gu, " ").trim();
  return /^(?:["{]|#(?:\s|$)|rest$)|:(?=\s)/i.test(text) ? `"${text.replace(/["\\]/g, "\\$&")}"` : text;
}
const sectionLine = ({ name, rule }: Pick<R5dctlSidebarSection, "name" | "rule">) => `${nameText(name)}: ${rule.replace(/\s+/g, " ")}`;
const restLine = (rest: R5dctlSidebarSections["rest"]) => sectionLine({ name: rest?.name ?? REST_NAME, rule: `rest:${restWord(rest?.by ?? null)}` });

const chatsText = (count: number) => (count ? `${count} chat${count === 1 ? "" : "s"}` : "no chats");
/** The column the longest line pushes the notes to, at most. */
const NOTES_COLUMN = 60;

/** The sections in their order and the rest, a line each. */
const sectionLines = ({ sections, rest }: R5dctlSidebarSections) => [...sections.map(sectionLine), restLine(rest)];
/** Those that show, each with how many chats are in it as a note, which `set` skips. */
function renderSidebar({ sections, rest }: R5dctlSidebarSections, { chats, taken }: Pick<R5dctlSidebar, "chats" | "taken">): string {
  const lines = sectionLines({ sections, rest });
  const notes = [
    ...sections.map(({ id }) => `${chatsText(chats[id] ?? 0)}${taken.includes(id) ? ": those that fit are in sections above" : ""}`),
    `${chatsText(chats.rest ?? 0)}${rest || !chats.rest ? "" : ", not in the sidebar"}`,
  ];
  const column = Math.min(NOTES_COLUMN, Math.max(...lines.map((line) => line.length)));
  return `${lines.map((line, index) => `${line.padEnd(column)}  # ${notes[index]}`).join("\n")}\n`;
}

/** A line without the note behind it, which a # that stands alone starts, outside quotes. */
function withoutNote(line: string): string {
  let quoted = false;
  for (const { 0: mark, index } of line.matchAll(/"|(?<=\s)#(?=\s|$)/g)) {
    if (mark === '"') quoted = !quoted;
    else if (!quoted) return line.slice(0, index).trimEnd();
  }
  return line;
}

/** A name up to the first colon with a space behind it, or in quotes, and the rule after it. JSON is none. */
const LINE = /^(?:"((?:[^"\\]|\\.)*)"\s*:|([^{].*?):(?=\s|$))(.*)$/;

/** The sections a text has, a line each, and what it says of the rest, if it does. */
function readSections(text: string): { sections: Array<{ name: string; rule: string }>; rest?: R5dctlSidebarSectionsInput["rest"] } {
  const read: ReturnType<typeof readSections> = { sections: [] };
  for (const [index, given] of text.split(/\r?\n/).entries()) {
    const line = given.trim();
    if (!line || /^#(?:\s|$)/.test(line)) continue;
    const wrong = (what: string) => new CliValidationError(`Line ${index + 1} ${what}: ${line}\nWrite one section a line, its name, a colon, a space and its rule:\n  Open pull requests: pr:open`);
    const alone = /^rest:\S/i.test(line), parts = alone ? null : LINE.exec(line);
    if (!alone && !parts) throw wrong("is no section");
    const name = parts ? (parts[1]?.replace(/\\(.)/g, "$1") ?? parts[2]!).trim() : undefined, rule = withoutNote(parts ? parts[3]! : line).trim();
    if (!name && !alone) throw wrong("has no name");
    if (!rule) throw wrong("has no rule");
    const by = parts?.[2] && /^rest$/i.test(name!) ? (restBy(rule) ?? restOfRule(rule)) : restOfRule(rule);
    if (by === undefined) read.sections.push({ name: name!, rule });
    else if (read.rest !== undefined) throw wrong("is the second one for the rest");
    else read.rest = by && { by, ...(name && !/^rest$/i.test(name) ? { name } : {}) };
  }
  if (!read.sections.length && read.rest === undefined) throw new CliValidationError("The list has no section in it. Nothing was changed.");
  return read;
}

/* --------------------------------------------------------------- changes */

const shownOf = (sidebar: R5dctlSidebar) => sidebar.sections ?? sidebar.initial;
const sameName = (left: string, right: string) => {
  const [one, other] = [left, right].map((name) => name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase());
  return one === other;
};
const listed = (sections: readonly R5dctlSidebarSection[]) => sections.map((section) => `  ${section.id}  ${sectionLine(section)}`).join("\n");

/** The section a command names, by its name or its ID, or the rest. */
function find({ sections, rest }: R5dctlSidebarSections, wanted: string): R5dctlSidebarSection | "rest" {
  const named = [...sections.filter((section) => sameName(section.name, wanted)), ...(sameName(rest?.name ?? REST_NAME, wanted) ? (["rest"] as const) : [])];
  if (named.length === 1) return named[0]!;
  const byId = wanted === "rest" ? "rest" : sections.find((section) => section.id === wanted);
  if (byId) return byId;
  const several = named.filter((found) => found !== "rest");
  if (named.length)
    throw new CliValidationError(`${named.length} sections are called ${JSON.stringify(wanted)}. Name one by its ID:\n${listed(several)}${several.length < named.length ? `\n  rest  ${restLine(rest)}` : ""}`);
  throw new CliValidationError(`No section is called ${JSON.stringify(wanted)}. The sections: ${[...sections.map((section) => section.name), rest?.name ?? REST_NAME].map((name) => JSON.stringify(name)).join(", ")}. ${QUOTE}`);
}

/** Refuses a name that another section has: commands name the sections by it. */
function requireFreeName(shown: R5dctlSidebarSections, name: string, except?: R5dctlSidebarSection | "rest") {
  const taken = shown.sections.find((section) => section !== except && sameName(section.name, name)) ?? (except !== "rest" && shown.rest && sameName(shown.rest.name, name) ? ("rest" as const) : undefined);
  if (!taken) return;
  throw new CliValidationError(`There is a section of this name: ${taken === "rest" ? restLine(shown.rest) : sectionLine(taken)}\nChange it with r5dctl sidebar ${taken === "rest" ? "rest" : `change ${shellWord(taken.name)}`}, or choose another name.`);
}

type SectionInput = R5dctlSidebarSectionsInput["sections"][number];
/** A section among the others, where `place` says; the rest is always after them. */
function placed(shown: R5dctlSidebarSections, others: readonly R5dctlSidebarSection[], section: SectionInput, place: Place): SectionInput[] {
  const at = (wanted: string, flag: string): number => {
    const beside = find(shown, wanted);
    if (beside === "rest") {
      if (flag === "--before") return others.length;
      throw new CliValidationError(`${shown.rest?.name ?? REST_NAME} is always after the sections: nothing goes after it`);
    }
    if (!others.includes(beside)) throw new CliValidationError(`${flag} names the section itself: name the one it goes beside`);
    return others.indexOf(beside) + (flag === "--after" ? 1 : 0);
  };
  const index = place === "first" ? 0 : place === "last" ? others.length : "before" in place ? at(place.before, "--before") : at(place.after, "--after");
  return [...others.slice(0, index), section, ...others.slice(index)];
}

type Change = Exclude<SidebarCommand, { action: "show" | "set" }> | { action: "set"; sections: ReturnType<typeof readSections> | "inbox" };

/** The sections once `change` is made to them; null for none. */
function changed(sidebar: R5dctlSidebar, change: Change): R5dctlSidebarSectionsInput | null {
  const shown = shownOf(sidebar), { sections, rest } = shown;
  const ofRest = (by: RestBy | undefined, name: string | undefined): R5dctlSidebarSectionsInput => {
    if (name !== undefined) requireFreeName(shown, name, "rest");
    const next = by === undefined ? (rest?.by ?? null) : by;
    if (!next && name !== undefined) throw new CliValidationError("The rest has no name while it is hidden: give one with projects or list");
    return { sections, rest: next && { by: next, ...(name !== undefined || rest ? { name: name ?? rest!.name } : {}) } };
  };
  switch (change.action) {
    case "add": {
      const by = restOfRule(change.rule);
      if (by !== undefined) return ofRest(by, by ? change.name : undefined);
      requireFreeName(shown, change.name);
      return { sections: placed(shown, sections, { name: change.name, rule: change.rule }, change.place), rest };
    }
    case "change": {
      const found = find(shown, change.section), by = change.rule === undefined ? undefined : restOfRule(change.rule);
      if (found === "rest") {
        if (change.place !== undefined) throw new CliValidationError(`${rest?.name ?? REST_NAME} is always after the sections`);
        if (change.rule !== undefined && by === undefined) throw new CliValidationError(`${rest?.name ?? REST_NAME} has the chats no rule fits: its rule is rest:projects, rest:list or rest:hidden`);
        return ofRest(by, change.name);
      }
      if (by !== undefined) throw new CliValidationError(`${change.rule} says what becomes of the chats no rule fits: r5dctl sidebar rest ${restWord(by)}`);
      if (change.name !== undefined) requireFreeName(shown, change.name, found);
      const next = { ...found, ...(change.name !== undefined ? { name: change.name } : {}), ...(change.rule !== undefined ? { rule: change.rule } : {}) };
      return change.place === undefined
        ? { sections: sections.map((section) => (section === found ? next : section)), rest }
        : { sections: placed(shown, sections.filter((section) => section !== found), next, change.place), rest };
    }
    case "remove": {
      const found = change.sections.map((wanted) => find(shown, wanted));
      return { sections: sections.filter((section) => !found.includes(section)), rest: found.includes("rest") ? null : rest };
    }
    case "rest":
      return ofRest(change.by, change.name);
    case "set": {
      if (change.sections === "inbox") return sidebar.inbox;
      // A section keeps its ID while it keeps its name, or else its rule.
      const left = [...sections];
      const idWhere = (fits: (section: R5dctlSidebarSection) => boolean) => {
        const at = left.findIndex(fits);
        return at < 0 ? undefined : left.splice(at, 1)[0]!.id;
      };
      const byName = change.sections.sections.map((section) => ({ ...section, id: idWhere(({ name }) => sameName(name, section.name)) }));
      const given = change.sections.rest;
      return {
        sections: byName.map((section) => ({ ...section, id: section.id ?? idWhere(({ rule }) => rule === section.rule) })),
        rest: given === undefined ? rest : given && { ...(rest ? { name: rest.name } : {}), ...given },
      };
    }
    case "undo":
      if (!sidebar.sections && !sidebar.before) throw new CliValidationError("The sections were never changed: there is nothing to take back");
      return sidebar.before;
  }
}

/* --------------------------------------------------------------- commands */

export type SidebarCommandDeps = {
  /** Whether a person runs the command, or their agent. */
  reader: "person" | "agent";
  /** The text of a file or of stdin, which `label` names where it can't be read. */
  readText: (source: SectionsSource, label: string) => Promise<string>;
};
/** `notes`: what to know about it, beside the sections themselves. */
export type SidebarCommandResult = { data: unknown; human: string; notes: string };

/** How often a change is made again of sections that were changed meanwhile, as by another command of the same agent. */
const ATTEMPTS = 6;

/** The rest as `--json` has it, by the words of the commands. */
const restData = (rest: R5dctlSidebarSections["rest"]) => ({ by: restWord(rest?.by ?? null), name: rest?.name ?? null });

/** When the day began where the command runs, for `today` in a rule. */
function startOfDay(): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
}

export async function executeSidebarCommand(client: Pick<R5dctlClient, "sidebar">, command: SidebarCommand, { reader, readText }: SidebarCommandDeps): Promise<SidebarCommandResult> {
  const today = startOfDay(), agent = reader === "agent";

  const answer = (sidebar: R5dctlSidebar, before?: R5dctlSidebar): SidebarCommandResult => {
    const shown = shownOf(sidebar), same = before && JSON.stringify(sidebar.sections) === JSON.stringify(before.sections);
    const rules = before ? shownOf(before).sections.map((section) => section.rule) : [];
    const looksFor = !before ? [] : shown.sections.filter((section) => !rules.includes(section.rule) && sidebar.inNames[section.id]);
    const notes = [
      ...(!before ? [] : same ? ["Nothing changed: the sections were like this already."] : ["Saved. r5dctl sidebar undo takes this change back."]),
      ...(sidebar.sections ? [] : [`${agent ? "The user has" : "You have"} no sections of ${agent ? "their" : "your"} own yet. These are the ones the layout My own starts with: the first change makes them ${agent ? "the user's" : "yours"}.`]),
      ...looksFor.map((section) => `Words in the rule of ${JSON.stringify(section.name)} that are looked for in the chats' names: ${sidebar.inNames[section.id]!.map((word) => JSON.stringify(word)).join(", ")}`),
      agent
        ? "The sections show where the user has chosen My own under View in the sidebar. Each device keeps its layout, and no command can change it: tell the user to choose My own there if they don't see this."
        : "The sections show where you have chosen My own under View in the sidebar. Each device keeps its layout.",
    ];
    return {
      data: {
        ...(before ? { changed: !same } : {}),
        saved: sidebar.sections !== null,
        sections: shown.sections.map((section) => ({ ...section, chats: sidebar.chats[section.id] ?? 0, ...(sidebar.taken.includes(section.id) ? { taken: true } : {}) })),
        rest: { ...restData(shown.rest), chats: sidebar.chats.rest ?? 0 },
      },
      human: renderSidebar(shown, sidebar),
      notes: `${notes.join("\n")}\n`,
    };
  };

  if (command.action === "show") {
    const sidebar = await client.sidebar.get({ today }), { inbox } = sidebar;
    return command.inbox ? { data: { ...inbox, rest: restData(inbox.rest) }, human: `${sectionLines(inbox).join("\n")}\n`, notes: "" } : answer(sidebar);
  }
  const change: Change = command.action !== "set" ? command : { action: "set", sections: command.source === "inbox" ? "inbox" : readSections(await readText(command.source, "The list of sections")) };
  for (let attempt = 1; ; attempt += 1) {
    const before = await client.sidebar.get({ today });
    try {
      return answer(await client.sidebar.save(changed(before, change), { from: before.sections, today }), before);
    } catch (error) {
      const code = r5dctlErrorCode(error);
      // Undo would take back what came in between.
      if (code === "sections_changed" && change.action !== "undo" && attempt < ATTEMPTS) continue;
      if (code !== "invalid_sections" || !(error instanceof R5dctlApiError)) throw error;
      throw new Error(`${error.message}\nNothing was changed. See r5dctl sidebar --help.`, { cause: error });
    }
  }
}
