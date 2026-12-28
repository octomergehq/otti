/**
 * Folders of a person's sidebar, as the API gives them: for chats of any project, for projects and for folders. A project
 * can hold folders too, for its own chats alone. Nobody but the person sees them.
 */

/** The colors of an icon, a folder's or a project's, as the API names them. */
export const ICON_COLORS = ["teal", "violet", "orange", "blue", "pink", "slate", "green", "purple", "sky", "red"] as const;
export type IconColor = (typeof ICON_COLORS)[number];

/** What people read for a color, in the app and in otti. */
export const ICON_COLOR_NAMES: Record<IconColor, string> = {
  teal: "teal",
  violet: "violet",
  orange: "orange",
  blue: "blue",
  pink: "pink",
  slate: "gray",
  green: "green",
  purple: "purple",
  sky: "light blue",
  red: "red",
};

/** How many chats, and how many projects, one request puts in a folder or takes out at most. */
export const FOLDER_PLACES_MAX = 1000;

/** What `folderPaths` reads of a folder. */
export type FolderPlace = { id: string; name: string; parentId: string | null; projectId: string | null };

/**
 * Each folder's path, by its ID, as names from the outermost: those of the folders around it, then its own (`Launch week`,
 * `Press`). In a project the path starts with the project's slug (`storefront`, `Webhooks`), wherever that project is.
 */
export function folderPaths(folders: readonly FolderPlace[], projectSlug: (projectId: string) => string | undefined): Map<string, string[]> {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  return new Map(
    folders.map((folder) => {
      const path = [folder.name];
      let outer = folder;
      for (let parent = byId.get(folder.parentId ?? ""); parent && path.length <= folders.length; parent = byId.get(parent.parentId ?? "")) {
        path.unshift(parent.name);
        outer = parent;
      }
      if (outer.projectId) path.unshift(projectSlug(outer.projectId) ?? outer.projectId);
      return [folder.id, path] as const;
    }),
  );
}

const TEAM_PROJECT = "repo:";

/** A team project as otti names it, from its key: by its repository (`github.com/acme/api`), one without a remote by its
 * owner and name (`priya/notes`), and a member's chats without a project as `priya/workspace`. */
export function teamProjectName(key: string): string {
  const repository = key.startsWith(TEAM_PROJECT) ? key.slice(TEAM_PROJECT.length) : key;
  if (!repository.startsWith("~")) return repository;
  return repository.includes("/") ? repository.slice(1) : `${repository.slice(1)}/workspace`;
}

/** The key of the team project a person names so, or by its remote's URL; null for what can be none's. */
export function teamProjectKey(name: string): string | null {
  const wanted = name.trim().replace(/^repo:/, "").replace(/^https?:\/\//, "").replace(/\.git$/, "").replace(/\/+$/, "").toLowerCase();
  if (wanted.startsWith("~")) return `${TEAM_PROJECT}${wanted}`;
  const [owner, project, ...rest] = wanted.split("/");
  if (!owner || !project) return null;
  // A repository's first part is its host.
  if (rest.length || /[.:]/.test(owner)) return `${TEAM_PROJECT}${wanted}`;
  return project === "workspace" ? `${TEAM_PROJECT}~${owner}` : `${TEAM_PROJECT}~${owner}/${project}`;
}
