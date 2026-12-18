/**
 * The workspace object format and its path and file rules, as the
 * engine uses them: re-exported from the module the worker shares with the
 * workspace store (`../workspace-objects.ts`), which defines them. Nothing in
 * `sync/` defines the format itself.
 */
import { KEPT_AFTER_RESTORE_DIRECTORY } from "@ricsam/r5d-api/worker-state";
import { isCheckoutGitEntry, isPlatformRootEntry, type TreeMode } from "../workspace-objects";

export {
  compareTreeEntries,
  decodeTree,
  deflateObject,
  EMPTY_BLOB_ID,
  EMPTY_TREE_ID,
  encodeTree,
  fileSizeViolation,
  foldEntryName,
  inflateObject,
  isCheckoutGitEntry,
  isObjectId,
  isPlatformRootEntry,
  linkTargetViolation,
  OBJECT_ID,
  objectId,
  objectPath,
  PLATFORM_ROOT_ENTRIES,
  platformEntryViolation,
  TREE_MODES,
  verifyObject,
  WORKSPACE_LIMITS,
  WorkspaceObjectError,
  workspaceNameViolation,
  workspacePathViolation,
} from "../workspace-objects";
export type { ObjectKind, TreeEntry, TreeMode } from "../workspace-objects";

/** The modes of a file or link entry. */
export type FileMode = Exclude<TreeMode, "40000">;

/** The name of a temporary file the apply step writes beside its target
 * when its staging directory is on another file system (`apply.ts`). Never
 * synchronized (`scope.ts` excludes it in every directory), so one a killed
 * write left behind is never published. */
export const APPLY_TEMPORARY = /^\.r5d-sync-[0-9a-f]{16}$/;

/** The checkout the server makes beside a branch directory that already
 * holds files, to adopt it: `<directory>.adopting`, a name no branch
 * directory can have (a branch name's segments hold no dot). It moves into
 * the directory's place once the directory's files are in it. A worker never
 * takes part in it: it is the server's to finish, and only the checkout at
 * the directory itself is the branch's. */
export const ADOPTING_SUFFIX = ".adopting";
export const isAdoptingDirectory = (directory: string) => directory.startsWith("projects/") && directory.endsWith(ADOPTING_SUFFIX);

/** Where a worker keeps the checkout of a branch a restore of the server's
 * database lost once the branch is created again under the same name:
 * `projects/<slug>/.kept-after-restore/<branch>`. No branch
 * directory can have the name (Git refuses a ref component that starts with
 * a dot). It is this worker's alone: never synchronized (`scope.ts`), so
 * the engine never publishes, writes or deletes anything in it. */
export { KEPT_AFTER_RESTORE_DIRECTORY };
/** Whether `name`, an entry of the directory `parent`, is a project's
 * kept-after-restore directory, `projects/<slug>/.kept-after-restore`: the
 * name in any case, as a case-insensitive file system holds one of them. */
export function isKeptAsideEntry(parent: string, name: string): boolean {
  const slug = parent.startsWith("projects/") ? parent.slice("projects/".length) : "";
  return !!slug && !slug.includes("/") && name.toLowerCase() === KEPT_AFTER_RESTORE_DIRECTORY;
}

/** The name of a path for evidence: itself when it is UTF-8; otherwise every
 * byte outside printable ASCII, and every backslash, written `\xNN`, so two
 * different names never look alike. */
export function evidenceName(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (Buffer.from(text).equals(bytes)) return text;
  let name = "";
  for (const byte of bytes) name += byte >= 0x20 && byte < 0x7f && byte !== 0x5c ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, "0")}`;
  return name;
}

/** Whether `path` is one of the platform's entries or lies beneath one:
 * a root platform directory, or `.git` at a checkout root (both without
 * regard to letter case). */
export function platformEntryOf(path: string, isCheckoutRoot: (directory: string) => boolean): boolean {
  const parts = path.split("/");
  if (isPlatformRootEntry(parts[0]!)) return true;
  for (let index = 1; index < parts.length; index++)
    if (isCheckoutGitEntry(parts[index]!) && isCheckoutRoot(parts.slice(0, index).join("/"))) return true;
  return false;
}
