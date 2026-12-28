/**
 * `r5dctl folder`: the folders of the user's sidebar, for chats of any project, for projects and for folders. A command
 * names a folder by its ID, its name or its path, and the server decides what may go where. Every change answers with
 * where what it moved was before, so that whoever made it can put it back.
 */
import { randomUUID } from "node:crypto";
import { clientCommandName } from "@ricsam/r5d-api/client-launch";
import { FOLDER_PLACES_MAX, folderPaths, teamProjectKey, teamProjectName, type IconColor } from "@ricsam/r5d-api/folders";
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import {
  R5dctlApiError,
  r5dctlErrorCode,
  sessionLinkTarget,
  shellWord,
  type R5dctlClient,
  type R5dctlFolder,
  type R5dctlFolderChat,
  type R5dctlFolderContents,
  type R5dctlFolderIcon,
  type R5dctlFolderMoved,
  type R5dctlFolderParent,
  type R5dctlFolders,
  type R5dctlProject,
} from "@ricsam/r5d-api";
import { groupHelp } from "./help-text";
import { ICON_COLOR_WORDS, iconColorName, parseIconColor } from "./icon-flags";
import { parseOperands } from "./operands";

/** Where a folder goes: into a folder, into a project, or to the top level. */
type FolderDestination = { folder: string } | { project: string } | "top";

export type FolderCommand =
  | { action: "list"; folder?: string; chats: boolean }
  | { action: "create"; name: string; chats: string[]; into: FolderDestination; color?: IconColor; emoji?: string }
  | { action: "rename"; folder: string; name: string }
  /** What is left out stays; null is automatic. */
  | { action: "icon"; folder: string; color?: IconColor | null; emoji?: string | null }
  /** Without `into`, where the folder `before` is. */
  | { action: "move"; folder: string; into?: FolderDestination; before?: string }
  | { action: "delete"; folder: string }
  | { action: "add"; folder: string; chats: string[]; projects: string[] }
  | { action: "remove"; chats: string[]; projects: string[] };

export const FOLDER_HELP_ENTRIES = [
  {
    usage: "folder list [<folder>] [--chats]",
    description:
      "Show the folders of your sidebar as a tree, or one folder with what is in it: each folder with its color or emoji, how many chats it holds, those in its folders and projects among them, and its ID; then how many of your chats are in no folder. --chats lists the chats in the folders too: session ID, project, last activity and name.",
  },
  {
    usage: "folder create <name> [<session-id>...] [--in <folder>|--in-project <project>] [--color <color>] [--emoji <emoji>]",
    description: `Create a folder and print its ID: at the top level, in another folder (--in) or in a project (--in-project). The chats named after it go into it at once. --color takes ${ICON_COLOR_WORDS}; --emoji takes one emoji, which stands in the folder's place.`,
  },
  { usage: "folder rename <folder> <name>", description: "Give a folder another name, of up to 80 characters on one line." },
  {
    usage: "folder icon <folder> [--color <color>|--no-color] [--emoji <emoji>|--no-emoji]",
    description:
      "Change a folder's color or emoji; what no flag names stays. A folder without a color has that of the folder it is in, else gray. A project's icon: r5dctl -p <project> icon set.",
  },
  {
    usage: "folder move <folder> (--in <folder>|--in-project <project>|--top) [--before <folder>]",
    description:
      "Move a folder with everything in it into another folder, into a project or to the top level: last there, or before the folder --before names. --before alone moves it to where that folder is.",
  },
  {
    usage: "folder delete <folder>",
    description:
      "Delete a folder, and nothing in it: what it held moves to the folder around it. From a folder at the top level, the chats go back to their projects, and its folders and projects to the top level. The answer lists what it held and where that is now.",
  },
  {
    usage: "folder add <folder> [<session-id>...] [--project <project>]...",
    description:
      "Put chats and projects in a folder. A chat goes there with its sub-agents, out of the folder it was in, which the answer names. A project is named by its slug or ID, a team's project by its repository (github.com/acme/api).",
  },
  {
    usage: "folder remove [<session-id>...] [--project <project>]...",
    description: "Take chats and projects out of the folders they are in, back to where they are without one.",
  },
] as const;

export const FOLDER_HELP_TEXT = groupHelp(FOLDER_HELP_ENTRIES, [
  "Folders hold chats of any project, projects and other folders, four levels deep at most. Only you see them. A chat is in one folder or in none. The folders in a project take that project's chats alone.",
  "<folder> is a folder's ID, its name, or its path: 'Launch week/Press', or 'storefront/Webhooks' for a folder in the project storefront. A name that several folders have is refused with their IDs. Put a name with spaces in quotes.",
  "<session-id> is the ID of a chat's session, its first 8 characters or more, or the chat's link.",
  [
    "To sort the chats active in the last 7 days into folders:",
    "  r5dctl folder list",
    "  r5dctl sessions recent --no-folder --since 7d",
    "  r5dctl folder create 'Launch week' <session-id>... --color orange",
    "  r5dctl folder add Webhooks <session-id>...",
    "  r5dctl folder list --chats",
    "The second lists each chat that is in no folder once, without its sub-agents.",
  ],
]);

/* ---------------------------------------------------------------- operands */

const QUOTE = "Put a name with spaces in quotes.";
const usageOf = (action: FolderCommand["action"]) => `Use r5dctl ${FOLDER_HELP_ENTRIES.find((entry) => entry.usage.startsWith(`folder ${action}`))!.usage}`;

/** The beginning of a session's ID, at least its first 8 characters, as an agent that files many chats writes it. */
const isShortId = (chat: string) => /^[0-9a-f]{8}[0-9a-f-]*$/i.test(chat) && chat.length < 36;

/** The chats an operand names, each by its session's ID, the beginning of one, or its link; several in one word are taken
 * apart. A word that can be none of them, such as the rest of a name that wasn't quoted, is refused before anything is sent. */
function chatOperands(values: readonly string[]): string[] {
  const chats = values.flatMap((value) => value.split(/[\s,]+/)).filter(Boolean);
  for (const chat of chats) {
    const link = sessionLinkTarget(chat);
    if (!link || (link.sessionId === chat && !isShortId(chat) && !/^(?=.*\d).{16,}$/.test(chat))) throw new CliValidationError(`${JSON.stringify(chat)} is no session ID and no link to a chat. ${QUOTE}`);
  }
  return [...new Set(chats)];
}

function oneFolder(value: string | undefined, action: FolderCommand["action"]): string {
  if (!value?.trim()) throw new CliValidationError(usageOf(action));
  return value.trim();
}

/** At most one of the flags that say where a folder goes. */
function destination(values: ReadonlyMap<string, string>, booleans: ReadonlySet<string>): FolderDestination | undefined {
  const given: FolderDestination[] = [];
  if (values.has("--in")) given.push({ folder: values.get("--in")! });
  if (values.has("--in-project")) given.push({ project: values.get("--in-project")! });
  if (booleans.has("--top")) given.push("top");
  if (given.length > 1) throw new CliValidationError("Use one of --in, --in-project and --top");
  return given[0];
}

/** What a pair of flags says of a color or an emoji: undefined where neither is given, null for the `--no-` one. */
function choice<T>(values: ReadonlyMap<string, string>, booleans: ReadonlySet<string>, name: string, parse: (value: string) => T): T | null | undefined {
  if (values.has(`--${name}`) && booleans.has(`--no-${name}`)) throw new CliValidationError(`Use --${name} or --no-${name}, not both`);
  return booleans.has(`--no-${name}`) ? null : values.has(`--${name}`) ? parse(values.get(`--${name}`)!) : undefined;
}

/** Parses `folder <action> ...`. `options` are the global ones given before it. */
export function parseFolderCommand(args: readonly string[], options: { session?: string; project?: string; branch?: string }): FolderCommand {
  const [action, ...rest] = args;
  if (options.project) throw new CliValidationError("folder takes no -p before it: folder add <folder> --project <project> puts a project in a folder, and --in-project <project> a folder in a project");
  if (options.branch || options.session) throw new CliValidationError("folder takes no -b and no -s: name the chats by their session IDs, after the folder");
  /** The operands of `command`; a flag it doesn't take is refused with those it does. */
  const read = (command: FolderCommand["action"], valueFlags: readonly string[], booleanFlags: readonly string[], listFlags: readonly string[] = []) => {
    try {
      return parseOperands(rest, valueFlags, booleanFlags, `folder ${command}`, listFlags);
    } catch (error) {
      throw error instanceof CliValidationError ? new CliValidationError(`${error.message}\n${usageOf(command)}`) : error;
    }
  };
  switch (action) {
    case "list": {
      const { positionals, booleans } = read(action, [], ["--chats"]);
      if (positionals.length > 1) throw new CliValidationError(`${usageOf(action)}. ${QUOTE}`);
      return { action, ...(positionals.length ? { folder: oneFolder(positionals[0], action) } : {}), chats: booleans.has("--chats") };
    }
    case "create": {
      const { positionals, values, booleans, lists } = read(action, ["--in", "--in-project", "--color", "--emoji"], [], ["--project"]);
      const [name, ...chats] = positionals;
      if (!name?.trim()) throw new CliValidationError(usageOf(action));
      const [project] = lists.get("--project")!;
      if (project)
        throw new CliValidationError(`folder create takes no --project: --in-project ${shellWord(project)} creates the folder in the project. To put the project in the folder: r5dctl folder add ${shellWord(name)} --project ${shellWord(project)}`);
      return {
        action,
        name: name.trim(),
        chats: chatOperands(chats),
        into: destination(values, booleans) ?? "top",
        ...(values.has("--color") ? { color: parseIconColor(values.get("--color")!) } : {}),
        ...(values.has("--emoji") ? { emoji: values.get("--emoji")! } : {}),
      };
    }
    case "rename": {
      const { positionals } = read(action, [], []);
      if (positionals.length !== 2 || !positionals[1]!.trim()) throw new CliValidationError(`${usageOf(action)}. ${QUOTE}`);
      return { action, folder: oneFolder(positionals[0], action), name: positionals[1]!.trim() };
    }
    case "icon": {
      const { positionals, values, booleans } = read(action, ["--color", "--emoji"], ["--no-color", "--no-emoji"]);
      if (positionals.length !== 1) throw new CliValidationError(`${usageOf(action)}. ${QUOTE}`);
      const color = choice(values, booleans, "color", parseIconColor), emoji = choice(values, booleans, "emoji", (value) => value);
      if (color === undefined && emoji === undefined) throw new CliValidationError("folder icon changes --color or --emoji, or takes them away with --no-color and --no-emoji: name at least one");
      return { action, folder: oneFolder(positionals[0], action), ...(color !== undefined ? { color } : {}), ...(emoji !== undefined ? { emoji } : {}) };
    }
    case "move": {
      const { positionals, values, booleans } = read(action, ["--in", "--in-project", "--before"], ["--top"]);
      const into = destination(values, booleans), before = values.get("--before");
      if (positionals.length !== 1 || (into === undefined && before === undefined)) throw new CliValidationError(`${usageOf(action)}. ${QUOTE}`);
      return { action, folder: oneFolder(positionals[0], action), ...(into !== undefined ? { into } : {}), ...(before !== undefined ? { before } : {}) };
    }
    case "delete": {
      const { positionals } = read(action, [], []);
      if (positionals.length !== 1) throw new CliValidationError(`${usageOf(action)}. ${QUOTE}`);
      return { action, folder: oneFolder(positionals[0], action) };
    }
    case "add":
    case "remove": {
      const { positionals, lists } = read(action, [], [], ["--project"]);
      const folder = action === "add" ? oneFolder(positionals.shift(), action) : undefined;
      const chats = chatOperands(positionals), projects = [...new Set(lists.get("--project")!)];
      if (!chats.length && !projects.length) throw new CliValidationError(`${usageOf(action)}: name chats by their session IDs ("$OTTI_SESSION_ID" is an agent's own), or projects`);
      return folder === undefined ? { action: "remove", chats, projects } : { action: "add", folder, chats, projects };
    }
    default:
      throw new CliValidationError(
        [
          action ? `Unknown folder command: ${action}` : "Missing folder command",
          "Usage:",
          ...FOLDER_HELP_ENTRIES.map((entry) => `  r5dctl ${entry.usage}`),
          "Run `r5dctl folder --help` for what each one does.",
        ].join("\n"),
      );
  }
}

/* ------------------------------------------------------------- the folders */

/** The folders as they are, each with its path: the names around it and its own, after its project's slug. `listed` are those
 * the sidebar has: an archived project is out of it with its folders, which only their IDs name then. */
type Folders = R5dctlFolders & { byId: ReadonlyMap<string, R5dctlFolder>; names: ReadonlyMap<string, string[]>; listed: readonly R5dctlFolder[] };

const pathOf = (state: Folders, folderId: string) => state.names.get(folderId)?.join("/") ?? folderId;
const reference = (state: Folders, folderId: string) => ({ id: folderId, name: state.byId.get(folderId)?.name ?? folderId, path: pathOf(state, folderId) });
const described = (state: Folders, folder: R5dctlFolder) => ({ id: folder.id, name: folder.name, path: pathOf(state, folder.id), icon: folder.icon, parentId: folder.parentId, projectId: folder.projectId });

const parentOf = (folder: R5dctlFolder): R5dctlFolderParent => (folder.parentId ? { folderId: folder.parentId } : folder.projectId ? { projectId: folder.projectId } : null);
const sameParent = (left: R5dctlFolderParent, right: R5dctlFolderParent) => JSON.stringify(left) === JSON.stringify(right);
const foldersIn = (state: R5dctlFolders, parent: R5dctlFolderParent) => state.folders.filter((folder) => sameParent(parentOf(folder), parent));

const sameName = (left: string, right: string) => left.normalize("NFC").trim().toLowerCase() === right.normalize("NFC").trim().toLowerCase();
/** Folders that commands name need names of their own where they are. */
function requireFreeName(state: Folders, parent: R5dctlFolderParent, name: string, except?: string) {
  const taken = foldersIn(state, parent).find((folder) => folder.id !== except && sameName(folder.name, name));
  if (taken) throw new CliValidationError(`There is a folder ${pathOf(state, taken.id)} already: ${taken.id}\nPut chats in it with r5dctl folder add ${taken.id} <session-id>..., or choose another name.`);
}

/** Reads what a command names. The user's projects are read once, and only for a command that needs their names. */
function reader(client: Pick<R5dctlClient, "folders" | "projects">) {
  let listed: Promise<R5dctlProject[]> | undefined;
  const projects = () => (listed ??= client.projects.list());

  const named = async (state: R5dctlFolders): Promise<Folders> => {
    const own = new Map((state.folders.some((folder) => folder.projectId) ? await projects() : []).map((project) => [project.id, project]));
    return {
      ...state,
      byId: new Map(state.folders.map((folder) => [folder.id, folder])),
      names: folderPaths(state.folders, (projectId) => own.get(projectId)?.slug),
      listed: state.folders.filter((folder) => !folder.projectId || !own.get(folder.projectId)?.archive),
    };
  };

  /** The names a folder goes by, from the outermost: its path, after that of the folder its project is in. */
  const fullNames = (state: Folders, folder: R5dctlFolder): string[] => {
    const around = folder.projectId ? state.projects.find((place) => place.projectId === folder.projectId)?.folderId : undefined;
    const outer = around ? state.byId.get(around) : undefined;
    return [...(outer ? state.names.get(outer.id)! : []), ...state.names.get(folder.id)!];
  };

  /** The one folder a command names: by its ID, else by its name or by how its path ends, in any case where none fits as
   * it is written. */
  const folder = async (state: Folders, wanted: string): Promise<R5dctlFolder> => {
    const text = wanted.normalize("NFC").trim();
    const byId = state.byId.get(text);
    if (byId) return byId;
    const fitting = (fits: (path: string) => boolean) =>
      state.listed.filter((candidate) => {
        const names = fullNames(state, candidate);
        return names.some((_, at) => fits(names.slice(at).join("/")));
      });
    const exact = fitting((path) => path === text);
    const found = exact.length ? exact : fitting((path) => path.toLowerCase() === text.toLowerCase());
    if (found.length === 1) return found[0]!;
    if (found.length) {
      const candidates = found.map((candidate) => `  ${candidate.id}  ${fullNames(state, candidate).join("/")}`);
      throw new CliValidationError([`${JSON.stringify(text)} fits ${found.length} folders. Name one by its ID:`, ...candidates].join("\n"));
    }
    const project = (await projects()).find((candidate) => candidate.slug === text || candidate.id === text);
    if (project) {
      const own = state.folders.filter((candidate) => candidate.projectId === project.id).map((candidate) => pathOf(state, candidate.id));
      throw new CliValidationError(`${project.slug} is a project, not a folder. ${own.length ? `Its folders: ${own.join(", ")}` : "It has no folders"}. --in-project ${shellWord(project.slug)} puts a folder in it.`);
    }
    if (!state.listed.length) throw new CliValidationError(`There are no folders yet. Create one: r5dctl folder create ${shellWord(text)}`);
    const shown = state.listed.slice(0, 30).map((candidate) => pathOf(state, candidate.id)), more = state.listed.length - shown.length;
    throw new CliValidationError(`No folder ${JSON.stringify(text)}. The folders: ${shown.join(", ")}${more ? ` and ${more} more (r5dctl folder list)` : ""}`);
  };

  /** A project of the user's by its slug or ID. */
  const ownProject = async (wanted: string): Promise<{ id: string; name: string } | null> => {
    const project = (await projects()).find((candidate) => candidate.slug === wanted.trim() || candidate.id === wanted.trim());
    return project ? { id: project.id, name: project.slug } : null;
  };
  const noProject = (wanted: string, more = "") => new CliValidationError(`No project ${JSON.stringify(wanted)}: r5dctl get projects lists yours.${more}`);

  return {
    named,
    read: async () => named(await client.folders.list()),
    folder,
    /** The key of a project that goes in a folder or out: the user's own, or a team's by its repository. */
    projectKey: async (wanted: string): Promise<string> => {
      const key = (await ownProject(wanted))?.id ?? teamProjectKey(wanted);
      if (!key) throw noProject(wanted, " A team's project goes by its repository, such as github.com/acme/api.");
      return key;
    },
    projectName: async (key: string): Promise<string> => (await projects()).find((project) => project.id === key)?.slug ?? teamProjectName(key),
    parent: async (state: Folders, into: FolderDestination): Promise<R5dctlFolderParent> => {
      if (into === "top") return null;
      if ("folder" in into) return { folderId: (await folder(state, into.folder)).id };
      const project = await ownProject(into.project);
      if (!project) throw noProject(into.project);
      return { projectId: project.id };
    },
    /** A folder or a project as people read it, or the top level. */
    where: async (state: Folders, parent: R5dctlFolderParent): Promise<string> => {
      if (!parent) return "the top level";
      if ("folderId" in parent) return pathOf(state, parent.folderId);
      return (await projects()).find((project) => project.id === parent.projectId)?.slug ?? parent.projectId;
    },
  };
}

/* ------------------------------------------------------------------ output */

const cli = () => clientCommandName("r5dctl");
const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
/** Names after the word for them, `project blog` or `projects blog, infra`; nothing for none. */
const listed = (what: string, names: readonly string[]) => (names.length ? `${what}${names.length === 1 ? "" : "s"} ${names.join(", ")}` : "");
/** How many chats a folder or a project holds, as the sidebar counts them, and how many of them are in what it holds:
 * `233 chats, 232 of them in its folders`. */
function chatsText(own: number, inner: number, folders: number, projects: number): string {
  if (!own && !inner) return "no chats";
  if (!inner) return counted(own, "chat");
  const holds = [folders ? (folders === 1 ? "folder" : "folders") : "", projects ? (projects === 1 ? "project" : "projects") : ""].filter(Boolean).join(" and ");
  return `${counted(own + inner, "chat")}, ${own ? `${inner} of them ` : inner === 1 ? "" : "all "}in its ${holds}`;
}
const time = (value: string) => `${value.slice(0, 16).replace("T", " ")} UTC`;
/** A name on one line, without what a terminal would act on. */
const oneLine = (name: string | null) => name?.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim() || "(unnamed)";
/** An icon as the API takes it: null where all of it is automatic. */
const iconOf = ({ color, emoji }: { color?: string | null; emoji?: string | null }): R5dctlFolderIcon | null =>
  color || emoji ? { ...(color ? { color } : {}), ...(emoji ? { emoji } : {}) } : null;
const iconWords = (icon: R5dctlFolderIcon | null) => [...(icon?.color ? [iconColorName(icon.color)] : []), ...(icon?.emoji ? [icon.emoji] : [])];
/** A chat's line: a teammate's is in their project, as `get sessions` has it. */
const chatLine = (chat: R5dctlFolderChat) =>
  `${chat.id}  ${chat.owner ? `@${chat.owner.handle}/${chat.projectPath ?? "(workspace)"}` : (chat.projectPath ?? "(workspace)")}  ${time(chat.lastActivityAt)}  ${oneLine(chat.name)}`;

/** How many sessions `sessions recent` lists unless it is told, and at most. */
export const RECENT_SESSIONS_DEFAULT = 40;
export const RECENT_SESSIONS_MAX = 1000;

/** The folders as the sidebar has them: in a folder its folders, its projects and its chats; after those at the top level the
 * projects with folders of their own. `within`: that folder alone. */
export function renderFolderContents(contents: R5dctlFolderContents, within?: string): string {
  type Folder = R5dctlFolderContents["folders"][number];
  type Project = R5dctlFolderContents["projects"][number];
  const foldersOf = (folder: Folder) => contents.folders.filter((inner) => inner.parentId === folder.id);
  const projectsOf = (folder: Folder) => contents.projects.filter((project) => project.folderId === folder.id);
  const foldersOfProject = (project: Project) => contents.folders.filter((inner) => !inner.parentId && inner.projectId === project.projectId);
  const sum = (counts: readonly number[]) => counts.reduce((total, count) => total + count, 0);
  const inFolder = (folder: Folder): number => sum(foldersOf(folder).map((inner) => inner.chatCount + inFolder(inner))) + sum(projectsOf(folder).map((project) => project.chatCount + inProject(project)));
  const inProject = (project: Project): number => sum(foldersOfProject(project).map((inner) => inner.chatCount + inFolder(inner)));

  const lines: string[] = [];
  const addFolder = (folder: Folder, depth: number) => {
    const indent = "  ".repeat(depth), folders = foldersOf(folder), projects = projectsOf(folder);
    lines.push(`${indent}${folder.name} (${[...iconWords(folder.icon), chatsText(folder.chatCount, inFolder(folder), folders.length, projects.length)].join(", ")})  ${folder.id}`);
    for (const inner of folders) addFolder(inner, depth + 1);
    for (const project of projects) addProject(project, depth + 1);
    for (const chat of folder.chats ?? []) lines.push(`${indent}  ${chatLine(chat)}`);
  };
  const addProject = (project: Project, depth: number) => {
    const folders = foldersOfProject(project);
    lines.push(`${"  ".repeat(depth)}${project.projectPath} (project, ${chatsText(project.chatCount, inProject(project), folders.length, 0)})`);
    for (const inner of folders) addFolder(inner, depth + 1);
  };
  for (const folder of contents.folders) if (within ? folder.id === within : !folder.parentId && !folder.projectId) addFolder(folder, 0);
  if (!within) for (const project of contents.projects) if (!project.folderId) addProject(project, 0);
  if (!contents.folders.length) lines.push(`No folders yet. Create one: ${cli()} folder create '<name>'`);
  const none = contents.chatsInNoFolder ?? 0;
  if (none) lines.push("", `${counted(none, "chat")} of yours in no folder: ${cli()} sessions recent --no-folder${none > RECENT_SESSIONS_DEFAULT ? ` --limit ${Math.min(none, RECENT_SESSIONS_MAX)}` : ""}`);
  return `${lines.join("\n")}\n`;
}

/** How many of the chats a project's folder refused are looked at for the ones to name. */
const OTHERS_LOOKED_AT = 200;

/** What moved, by the folder it came from; what came from none isn't listed. */
const fromLines = (state: Folders, moved: ReadonlyArray<{ item: string; from: string | null }>): string[] => {
  const items = new Map<string, string[]>();
  for (const { item, from } of moved) if (from) items.set(from, [...(items.get(from) ?? []), item]);
  return [...items].map(([from, names]) => `  From ${pathOf(state, from)}: ${names.join(" ")}`);
};

export type FolderCommandDeps = {
  /** The session a chat's ID or link names; refuses a link to another server. */
  sessionId: (reference: string) => string;
};
/** `problem`: what a command that did the rest could not do. */
export type FolderCommandResult = { data: unknown; human: string; problem?: string };

export async function executeFolderCommand(client: Pick<R5dctlClient, "folders" | "projects" | "sessions">, command: FolderCommand, deps: FolderCommandDeps): Promise<FolderCommandResult> {
  const read = reader(client);

  /** Puts chats and projects in a folder, or out of theirs, as many requests as it takes. `places`: the projects' folders
   * then. */
  const place = async (folderId: string | null, chats: readonly string[], projects: readonly string[]): Promise<R5dctlFolderMoved & { places: R5dctlFolders["projects"] }> => {
    const done: R5dctlFolderMoved & { places: R5dctlFolders["projects"] } = { moved: [], missing: [], places: [] };
    for (let from = 0; from < Math.max(chats.length, projects.length); from += FOLDER_PLACES_MAX) {
      const answer = await client.folders.place(folderId, { chats: chats.slice(from, from + FOLDER_PLACES_MAX), projects: projects.slice(from, from + FOLDER_PLACES_MAX) });
      done.moved.push(...answer.moved);
      done.missing.push(...answer.missing);
      done.places = answer.projects;
    }
    return done;
  };

  /** A refusal of chats for a project's folder, with the ones that are of another project: the server says only that there
   * are some. */
  const namingOthers = async <T>(projectId: string | null, chats: readonly string[], send: () => Promise<T>): Promise<T> => {
    try {
      return await send();
    } catch (error) {
      if (!projectId || !(error instanceof R5dctlApiError) || r5dctlErrorCode(error) !== "folder_of_another_project") throw error;
      const asked = chats.slice(0, OTHERS_LOOKED_AT), others: string[] = [];
      for (let from = 0; from < asked.length; from += 10)
        for (const chat of await Promise.all(asked.slice(from, from + 10).map((id) => client.sessions.describe(id).catch(() => null))))
          if (chat && chat.projectId !== projectId) others.push(`  ${chat.id}  ${chat.projectId ? chat.projectPath : "(workspace)"}  ${oneLine(chat.name)}`);
      const which = others.length ? ` Of another project${asked.length < chats.length ? `, among the first ${asked.length}` : ""}:` : "";
      throw new Error([`${error.message} (folder_of_another_project)`, `Nothing was changed.${which}`, ...others].join("\n"), { cause: error });
    }
  };

  /** The sessions a command names. The beginning of an ID is looked up among the user's latest chats, and refused unless it
   * is one's alone. */
  const sessionIds = async (chats: readonly string[]): Promise<string[]> => {
    const latest = chats.some(isShortId) ? await client.sessions.recent({ subagents: false, limit: RECENT_SESSIONS_MAX }) : [];
    const ids = chats.map((chat) => {
      if (!isShortId(chat)) return deps.sessionId(chat);
      const fitting = latest.filter(({ id }) => id.startsWith(chat.toLowerCase()));
      if (fitting.length === 1) return fitting[0]!.id;
      if (!fitting.length) throw new CliValidationError(`None of your latest chats has a session ID that begins with ${chat}. Give the whole ID. ${QUOTE}`);
      throw new CliValidationError([`${chat} begins the IDs of ${fitting.length} chats. Give more of the one you mean:`, ...fitting.map((session) => `  ${session.id}  ${oneLine(session.name)}`)].join("\n"));
    });
    return [...new Set(ids)];
  };

  /** What moved, as the app says it: one chat by its name, several by their number. */
  const chatWords = async (moved: R5dctlFolderMoved["moved"]): Promise<string> => {
    const name = moved.length === 1 ? (await client.sessions.describe(moved[0]!.id).catch(() => null))?.name : null;
    return name ? `“${oneLine(name)}”` : counted(moved.length, "chat");
  };

  const missingText = (missing: readonly string[]) =>
    missing.length ? { problem: `Not found: ${missing.join(" ")}. No chat of yours, or shared with you, has ${missing.length === 1 ? "this ID" : "these IDs"}.` } : {};
  const movedChats = (state: Folders, moved: R5dctlFolderMoved["moved"]) => moved.map(({ id, from }) => ({ id, from: from ? reference(state, from) : null }));

  switch (command.action) {
    case "list": {
      const folder = command.folder === undefined ? undefined : (await read.folder(await read.read(), command.folder)).id;
      const contents = await client.folders.contents({ ...(folder ? { within: folder } : {}), chats: command.chats });
      return { data: contents, human: renderFolderContents(contents, folder) };
    }
    case "create": {
      const before = await read.read();
      const parent = await read.parent(before, command.into);
      requireFreeName(before, parent, command.name);
      const chats = await sessionIds(command.chats);
      const projectId = !parent ? null : "projectId" in parent ? parent.projectId : before.byId.get(parent.folderId)!.projectId;
      const created = await namingOthers(projectId, chats, () =>
        client.folders.create({ id: randomUUID(), name: command.name, icon: iconOf(command), parent, chats: chats.slice(0, FOLDER_PLACES_MAX) }));
      const more = await place(created.folderId, chats.slice(FOLDER_PLACES_MAX), []);
      const after = await read.named({ folders: created.folders, projects: created.projects });
      const moved = [...created.moved, ...more.moved], missing = [...created.missing, ...more.missing];
      const lines = [
        `Created folder ${pathOf(after, created.folderId)}: ${created.folderId}`,
        ...(moved.length ? [`Moved ${await chatWords(moved)} to it.`, ...fromLines(before, moved.map(({ id, from }) => ({ item: id, from })))] : []),
      ];
      return {
        data: { folder: described(after, after.byId.get(created.folderId)!), movedChats: movedChats(before, moved), missingChats: missing },
        human: `${lines.join("\n")}\n`,
        ...missingText(missing),
      };
    }
    case "rename": {
      const before = await read.read();
      const folder = await read.folder(before, command.folder);
      requireFreeName(before, parentOf(folder), command.name, folder.id);
      const after = await read.named(await client.folders.update(folder.id, { name: command.name }));
      const now = after.byId.get(folder.id)!;
      return { data: { folder: described(after, now), from: { name: folder.name } }, human: `Renamed ${pathOf(before, folder.id)} to ${now.name}.\n` };
    }
    case "icon": {
      const before = await read.read();
      const folder = await read.folder(before, command.folder);
      const color = command.color === undefined ? folder.icon?.color : command.color;
      const emoji = command.emoji === undefined ? folder.icon?.emoji : command.emoji;
      const after = await read.named(await client.folders.update(folder.id, { icon: iconOf({ color, emoji }) }));
      const now = after.byId.get(folder.id)!;
      const words = (icon: R5dctlFolderIcon | null) => iconWords(icon).join(", ") || "automatic";
      return { data: { folder: described(after, now), from: { icon: folder.icon } }, human: `${pathOf(after, folder.id)}'s icon is ${words(now.icon)} now. It was ${words(folder.icon)}.\n` };
    }
    case "move": {
      const before = await read.read();
      const folder = await read.folder(before, command.folder);
      const next = command.before === undefined ? null : await read.folder(before, command.before);
      if (next?.id === folder.id) throw new CliValidationError("--before names the folder that moves: name the one it goes before");
      const from = parentOf(folder), to = command.into === undefined ? parentOf(next!) : await read.parent(before, command.into);
      if (next && !sameParent(parentOf(next), to))
        throw new CliValidationError(`${pathOf(before, next.id)} is not ${to ? "in" : "at"} ${await read.where(before, to)}. --before alone moves a folder to where the one it names is.`);
      const beside = foldersIn(before, from), wasBefore = beside[beside.findIndex((other) => other.id === folder.id) + 1]?.id ?? null;
      const after = await read.named(await client.folders.update(folder.id, { parent: to, before: next?.id ?? null }));
      const there = await read.where(after, to), out = await read.where(before, from);
      const way = !to ? `out of ${out}` : from ? `from ${out} to ${there}` : `to ${there}`;
      const human = !sameParent(from, to) ? `Moved ${folder.name} ${way}${next ? `, before ${next.name}` : ""}.`
        : next ? `Moved ${folder.name} before ${next.name}.`
          : `${folder.name} is the last folder ${to ? "in" : "at"} ${there} now.`;
      return { data: { folder: described(after, after.byId.get(folder.id)!), from: { parentId: folder.parentId, projectId: folder.projectId, before: wasBefore } }, human: `${human}\n` };
    }
    case "delete": {
      const before = await read.read();
      const folder = await read.folder(before, command.folder);
      const contents = await client.folders.contents({ within: folder.id, chats: true });
      await client.folders.delete(folder.id);
      const chats = contents.folders.find((held) => held.id === folder.id)?.chats ?? [];
      const folders = foldersIn(before, { folderId: folder.id }), projects = contents.projects.filter((project) => project.folderId === folder.id);
      const inner = [listed("folder", folders.map((held) => held.name)), listed("project", projects.map((held) => held.projectPath))].filter(Boolean);
      const up = `${parentOf(folder) ? "in" : "at"} ${await read.where(before, parentOf(folder))}`;
      const lines = [`Deleted folder ${pathOf(before, folder.id)}. ${chats.length || inner.length ? "Nothing in it was deleted." : "It was empty."}`];
      if (inner.length) lines.push(`Its ${inner.join(" and its ")} ${folders.length + projects.length === 1 ? "is" : "are"} ${up} now.`);
      if (chats.length) lines.push(`Its ${chats.length === 1 ? "chat is" : `${chats.length} chats are`} ${folder.parentId ? up : "in no folder"} now:`, ...chats.map((chat) => `  ${chatLine(chat)}`));
      return {
        data: {
          deleted: described(before, folder),
          held: { chats, folders: folders.map((held) => reference(before, held.id)), projects: projects.map(({ projectId, projectPath }) => ({ projectId, projectPath })) },
          chatsAreIn: folder.parentId ? reference(before, folder.parentId) : null,
        },
        human: `${lines.join("\n")}\n`,
      };
    }
    case "add":
    case "remove": {
      const before = await read.read();
      const folder = command.action === "add" ? await read.folder(before, command.folder) : null;
      const target = folder?.id ?? null;
      const chats = await sessionIds(command.chats);
      const projects: string[] = [];
      for (const wanted of command.projects) projects.push(await read.projectKey(wanted));
      const { moved, missing, places } = await namingOthers(folder?.projectId ?? null, chats, () => place(target, chats, projects));
      // What moved is read from the answer: a team project's repository names the user's own project where they have one.
      const movedProjects: Array<{ id: string; name: string; from: string | null }> = [];
      for (const id of new Set([...before.projects, ...places].map((held) => held.projectId))) {
        const [from, to] = [before.projects, places].map((held) => held.find((project) => project.projectId === id)?.folderId ?? null);
        if (from !== to) movedProjects.push({ id, name: await read.projectName(id), from: from ?? null });
      }
      const stayedChats = chats.length - moved.length - missing.length, stayedProjects = projects.length - movedProjects.length;

      const lines: string[] = [];
      const items = [moved.length ? await chatWords(moved) : "", movedProjects.length ? `the ${listed("project", movedProjects.map((project) => project.name))}` : ""].filter(Boolean).join(" and ");
      if (items) lines.push(folder ? `Moved ${items} to ${pathOf(before, folder.id)}.` : `Took ${items} out of ${moved.length + movedProjects.length === 1 ? "its folder" : "their folders"}.`);
      lines.push(...fromLines(before, [...moved.map(({ id, from }) => ({ item: id, from })), ...movedProjects.map(({ name, from }) => ({ item: name, from }))]));
      const there = folder ? `in ${pathOf(before, folder.id)} already` : "in no folder";
      for (const [what, count, others] of [["chat", stayedChats, moved.length], ["project", stayedProjects, movedProjects.length]] as const)
        if (count > 0) lines.push(`${others ? "The other " : ""}${others && count === 1 ? what : counted(count, what)} ${count === 1 ? "was" : "were"} ${there}.`);
      return {
        data: {
          folder: folder ? reference(before, folder.id) : null,
          movedChats: movedChats(before, moved),
          movedProjects: movedProjects.map(({ id, name, from }) => ({ projectId: id, projectPath: name, from: from ? reference(before, from) : null })),
          missingChats: missing,
        },
        human: lines.length ? `${lines.join("\n")}\n` : "",
        ...missingText(missing),
      };
    }
  }
}
