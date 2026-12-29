/**
 * The account workspace's objects and the workspace's path, file and size
 * rules, shared by the workspace store in storage and the worker's engine.
 * Dependency-free: Node built-ins only, no I/O.
 *
 * Objects are Git's objects, computed by this code, never by Git:
 *
 * - a blob is a file's bytes, or a symbolic link's target;
 * - a tree lists `<mode> <name>\0<20-byte id>` entries in Git's order (bytes
 *   of the name, a directory compared as `name + "/"`), with the modes
 *   `100644`, `100755`, `120000` and `40000`;
 * - an object's id is `sha1("<kind> <length>\0" + content)`;
 * - its stored form is the zlib deflate of that header and content, as Git
 *   stores a loose object. Storage and workers keep and transfer objects in
 *   that form; a store verifies an object's id when it writes it.
 *
 * Unlike Git, a workspace tree may hold entries named `.git` (a repository
 * someone put in the workspace), except at a checkout's root. Git refuses such
 * trees, so workspace trees are never handed to Git commands.
 */
import { createHash } from "node:crypto";
import { constants, deflateSync, inflateSync } from "node:zlib";

export type ObjectKind = "blob" | "tree";
export const OBJECT_KINDS: readonly ObjectKind[] = ["blob", "tree"];
/** Regular file, executable file, symbolic link, directory: the only modes a workspace tree holds. */
export type TreeMode = "100644" | "100755" | "120000" | "40000";
export const TREE_MODES: readonly TreeMode[] = ["100644", "100755", "120000", "40000"];
export const DIRECTORY_MODE: TreeMode = "40000";
export const SYMLINK_MODE: TreeMode = "120000";
export type TreeEntry = { name: string; mode: TreeMode; id: string };

/** A SHA-1 object id: 40 lowercase hex digits. */
export const OBJECT_ID = /^[0-9a-f]{40}$/;
export const isObjectId = (value: unknown): value is string => typeof value === "string" && OBJECT_ID.test(value);
/** The tree with no entries. Only a checkout's root may be the empty tree. */
export const EMPTY_TREE_ID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** The blob of an empty file. */
export const EMPTY_BLOB_ID = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/** The workspace's limits, the same on every worker and in storage
 * (`fileBytes` replaced an earlier 32 MiB file rule). `files` and `bytes` are
 * the installation's defaults: an account's own limits (`account_limits`)
 * replace them in storage, up to its hard maxima
 * (`STORAGE_LIMITS.workspace.maxFiles`, `maxBytes`).
 * The others are the same for every account. */
export const WORKSPACE_LIMITS = {
  /** A regular file's size: one limit for every file. GitHub refuses files
   * over 100 MiB, so every regular file a GitHub repository holds fits. A
   * tracked file over it is left to Git (never synchronized); storage
   * refuses an uploaded one. */
  fileBytes: 128 * 1024 * 1024,
  /** Files (regular files and symbolic links) in one workspace, by default. */
  files: 200_000,
  /** File content in one workspace, by path (a snapshot's `bytes`), by default. */
  bytes: 10 * 1024 * 1024 * 1024,
  /** Checkout directories in one workspace. */
  checkouts: 5_000,
  /** Entries of one directory (a tree), whatever an account's file limit:
   * the default file limit plus the checkouts limit, the most a tree could
   * hold while that was every account's limit (every entry of a tree a
   * snapshot holds has a file at or below it, except an empty checkout
   * root). A bigger tree is refused before it is written (a worker) and
   * while it is decoded (`TreeDecoder`): a tree's 128 MiB of content can
   * list 3.7 million entries, which would cost seconds and gigabytes to
   * decode. */
  directoryEntries: 205_000,
  /** A symbolic link's target: 1 to this many bytes of UTF-8 without NUL. */
  linkTargetBytes: 4096,
  /** A path's length, in characters (UTF-16 code units, as JavaScript counts them). */
  pathCharacters: 4096,
} as const;

/** The root's platform directories: never synchronized, never written over.
 * A tree at the workspace root that holds one of these names, matched by
 * `foldEntryName`, is refused.
 *
 * - `artifacts/`, `.incoming/`, `.artifact-cache/`, `.owned-artifact-transfers/`:
 *   session artifacts, uploads and transfers, per worker.
 * - `workbenches/`: the platform's per-worker workbenches of the layout before
 *   linked checkouts (`workbenches/<id>`, each with its own `repo/`; the
 *   worker's `expectedCwd` and workbench approval). Platform state that the
 *   old engine never published either. */
export const PLATFORM_ROOT_ENTRIES = ["artifacts", ".incoming", ".artifact-cache", ".owned-artifact-transfers", "workbenches"] as const;
/** The entry a checkout's root may not hold: its own Git data. */
export const CHECKOUT_GIT_ENTRY = ".git";

/** An object, a tree or a stored form that breaks the format. `code` is the
 * storage refusal it maps to: a malformed object is `invalid_input`, a name
 * that breaks the workspace's name rules `unsafe_path`. */
export class WorkspaceObjectError extends Error {
  constructor(readonly code: "invalid_input" | "unsafe_path" | "unsafe_file", message: string) {
    super(message);
    this.name = "WorkspaceObjectError";
  }
}
/** A tree of more entries than one directory may hold (`limit`), refused
 * while it is decoded: no snapshot can hold it. Storage refuses it as
 * `workspace_too_large`; to a caller that does not tell it apart it is a
 * malformed object (`invalid_input`). */
export class TreeEntriesError extends WorkspaceObjectError {
  constructor(readonly limit: number) {
    super("invalid_input", `A tree holds more than ${limit.toLocaleString("en-US")} entries`);
    this.name = "TreeEntriesError";
  }
}
const invalid = (message: string): never => {
  throw new WorkspaceObjectError("invalid_input", message);
};

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
/** A lone UTF-16 surrogate: the string has no UTF-8 encoding. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL = /[\x00-\x1f\x7f]/;
const toBuffer = (data: Uint8Array) => (Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength));

/** `"<kind> <length>\0"`, the header an object's id and stored form begin with. */
export function objectHeader(kind: ObjectKind, length: number): Buffer {
  if (!OBJECT_KINDS.includes(kind)) invalid("Unknown object kind");
  if (!Number.isSafeInteger(length) || length < 0) invalid("Invalid object length");
  return Buffer.from(`${kind} ${length}\0`, "latin1");
}

/** `sha1("<kind> <length>\0" + data)`. */
export function objectId(kind: ObjectKind, data: Uint8Array): string {
  return createHash("sha1").update(objectHeader(kind, data.byteLength)).update(data).digest("hex");
}
export const blobId = (data: Uint8Array) => objectId("blob", data);

/** An object's id from its content in pieces, for content too large to hold
 * at once: `update` the content in order, `digest` once it is complete. */
export function objectHasher(kind: ObjectKind, length: number) {
  const hash = createHash("sha1").update(objectHeader(kind, length));
  let seen = 0;
  return {
    update(chunk: Uint8Array) {
      seen += chunk.byteLength;
      if (seen > length) invalid("Object content is longer than its header says");
      hash.update(chunk);
    },
    digest(): string {
      if (seen !== length) invalid("Object content is shorter than its header says");
      return hash.digest("hex");
    },
  };
}

/** Git's tree order: the bytes of each name, a directory's compared as `name + "/"`. */
export function compareTreeEntries(a: Pick<TreeEntry, "name" | "mode">, b: Pick<TreeEntry, "name" | "mode">): number {
  return Buffer.compare(sortKey(a), sortKey(b));
}
const sortKey = (entry: Pick<TreeEntry, "name" | "mode">) => Buffer.from(entry.mode === DIRECTORY_MODE ? `${entry.name}/` : entry.name, "utf8");

/** Why `name` cannot name a tree entry at all, or null: empty, `.` or `..`,
 * holding `/` or NUL, or not valid UTF-8. These are format rules; the
 * workspace's further name rules are `workspaceNameViolation`'s. */
export function entryNameFormatViolation(name: string): string | null {
  if (!name) return "is empty";
  if (name === "." || name === "..") return `is '${name}'`;
  if (name.includes("/")) return "contains a slash";
  if (name.includes("\0")) return "contains NUL";
  if (LONE_SURROGATE.test(name)) return "is not valid UTF-8";
  return null;
}

/** Why `name` breaks the workspace's rules for one path component, or null:
 * the format rules, a backslash or a control character. `.git` is allowed:
 * only a checkout's root may not hold it (`platformEntryViolation`). */
export function workspaceNameViolation(name: string): string | null {
  const format = entryNameFormatViolation(name);
  if (format) return format;
  if (name.includes("\\")) return "contains a backslash (\\)";
  const control = CONTROL.exec(name);
  if (control) return `contains the control character U+${control[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  return null;
}

/** Why `path` (relative to the workspace root, components joined by `/`)
 * breaks the workspace's path rules, as a clause about it, or null. Like
 * storage-wire.ts's `treePathViolation`, except that a component may be named
 * `.git`: valid UTF-8, at most 4,096 characters, no backslash or control
 * character, no empty, `.` or `..` component. Project stores and every other
 * caller of `treePathViolation` keep refusing `.git` components. */
export function workspacePathViolation(path: string): string | null {
  if (!path) return "is empty";
  if (path.length > WORKSPACE_LIMITS.pathCharacters) return "is longer than 4,096 characters";
  if (LONE_SURROGATE.test(path)) return "is not valid UTF-8";
  if (path.includes("\\")) return "contains a backslash (\\)";
  const control = CONTROL.exec(path);
  if (control) return `contains the control character U+${control[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  for (const part of path.split("/")) {
    if (!part) return "has an empty path component (a leading, trailing or doubled /)";
    if (part === "." || part === "..") return `has a '${part}' path component`;
  }
  return null;
}

/** Why `target` cannot be a symbolic link's target, or null: 1 to 4,096
 * bytes of UTF-8 without NUL. */
export function linkTargetViolation(target: Uint8Array): string | null {
  if (!target.byteLength) return "is an empty symbolic link target";
  if (target.byteLength > WORKSPACE_LIMITS.linkTargetBytes) return "is a symbolic link target longer than 4,096 bytes";
  if (target.includes(0)) return "is a symbolic link target containing NUL";
  try {
    utf8.decode(target);
  } catch {
    return "is a symbolic link target that is not valid UTF-8";
  }
  return null;
}

/** Why a regular file of `size` bytes breaks the file rules, or null; the
 * clause names its size. The limit is `WORKSPACE_LIMITS.fileBytes` alone. */
export function fileSizeViolation(size: number): string | null {
  const mib = (bytes: number) => Number((bytes / (1024 * 1024)).toFixed(1));
  return size > WORKSPACE_LIMITS.fileBytes ? `is a file of ${mib(size)} MiB (${size} bytes), larger than ${mib(WORKSPACE_LIMITS.fileBytes)} MiB` : null;
}

/** Code points HFS+ ignores in a name (Git's `is_hfs_dotgit` list): there
 * `.gi\u200Ct` resolves to `.git`. */
const HFS_IGNORABLE = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;
/** A name as a case-insensitive filesystem may resolve it, for matching the
 * platform's entries: without the code points HFS+ ignores, then
 * compatibility-normalized and lowercased, so that `.GIT`, `ARTIFACTS`, a
 * long s (`artifactſ`) or `.g\u200Dit` match too. It may match more names
 * than any one filesystem does; it must never match fewer. */
export const foldEntryName = (name: string) => name.replace(HFS_IGNORABLE, "").normalize("NFKC").replace(HFS_IGNORABLE, "").toLowerCase();
const PLATFORM_ROOT = new Set<string>(PLATFORM_ROOT_ENTRIES);
/** Whether `name`, at the workspace root, is one of the root's platform directories. */
export const isPlatformRootEntry = (name: string) => PLATFORM_ROOT.has(foldEntryName(name));
/** Whether `name`, at a checkout's root, is the checkout's own `.git`. */
export const isCheckoutGitEntry = (name: string) => foldEntryName(name) === CHECKOUT_GIT_ENTRY;

/** Why an entry `name` in the directory `directory` (`""` for the workspace
 * root) is one of the platform's entries, or null: a root platform directory
 * at the root, `.git` at a checkout's root. Checked without regard to case,
 * so on a case-insensitive filesystem no synchronized name replaces them. */
export function platformEntryViolation(directory: string, name: string, checkoutRoots: { has(path: string): boolean }): string | null {
  if (!directory && isPlatformRootEntry(name)) return "is one of the workspace root's platform directories, which are never synchronized";
  if (checkoutRoots.has(directory) && isCheckoutGitEntry(name)) return "is a checkout's own .git, which is never synchronized";
  return null;
}

/** Encodes a tree: sorts a copy of `entries` in Git's order and writes them.
 * Refuses an unknown mode, an invalid id, a name `entryNameFormatViolation`
 * refuses, and a name given twice. */
export function encodeTree(entries: readonly TreeEntry[]): Buffer {
  const names = new Set<string>();
  for (const entry of entries) {
    if (!TREE_MODES.includes(entry.mode)) invalid("A tree entry has an unknown mode");
    if (!isObjectId(entry.id)) invalid("A tree entry has an invalid object id");
    const violation = entryNameFormatViolation(entry.name);
    if (violation) invalid(`A tree entry's name ${violation}`);
    if (names.has(entry.name)) invalid("A tree names an entry twice");
    names.add(entry.name);
  }
  const sorted = [...entries].sort(compareTreeEntries);
  const parts: Buffer[] = [];
  for (const entry of sorted) parts.push(Buffer.from(`${entry.mode} ${entry.name}\0`, "utf8"), Buffer.from(entry.id, "hex"));
  return Buffer.concat(parts);
}

/** A tree's id from its entries. */
export const treeId = (entries: readonly TreeEntry[]) => objectId("tree", encodeTree(entries));

/** Decodes a tree, strictly and within the bounds `TreeDecoder` keeps. Throws `WorkspaceObjectError`. */
export function decodeTree(data: Uint8Array, maxEntries?: number): TreeEntry[] {
  const decoder = new TreeDecoder(maxEntries);
  decoder.push(data);
  return decoder.end();
}

/** The UTF-8 bytes of a tree entry's name, at most: a longer name has more
 * characters than a path may (each UTF-16 code unit takes at most 3 bytes). */
const NAME_BYTES = 3 * WORKSPACE_LIMITS.pathCharacters;

/**
 * Decodes a tree from its content in pieces of any size, as they arrive
 * (`push` each in order, then `end`), strictly: every entry `<mode>
 * <name>\0<20 bytes>` with one of the four modes (no zero-padded mode), a
 * name `entryNameFormatViolation` accepts, names unique and in Git's order.
 * It stops at what no snapshot can hold, before decoding the rest: an entry
 * past `maxEntries` (`TreeEntriesError`, the directory limit by default),
 * and a name longer than a path may be (`unsafe_path`), refused as soon as
 * its bytes say so. `check` sees each entry as it is decoded (a caller's own
 * rules, applied as the content arrives). Only the entries and one partial
 * entry are held: names are ordered by their bytes in place, never copied
 * per entry. Throws `WorkspaceObjectError`.
 */
export class TreeDecoder {
  readonly entries: TreeEntry[] = [];
  private readonly names = new Set<string>();
  /** The last entry's name bytes and whether it is a directory, kept across pieces. */
  private previous: { name: Buffer; directory: boolean } | null = null;
  private pending: Buffer = Buffer.alloc(0);
  constructor(private readonly maxEntries: number = WORKSPACE_LIMITS.directoryEntries, private readonly check?: (entry: TreeEntry) => void) {}
  push(data: Uint8Array) {
    const bytes = this.pending.length ? Buffer.concat([this.pending, toBuffer(data)]) : toBuffer(data);
    let position = 0;
    let last: { start: number; end: number; directory: boolean } | null = null;
    while (position < bytes.length) {
      // Each search looks only as far as a valid entry may reach.
      const space = bytes.subarray(0, Math.min(bytes.length, position + 7)).indexOf(0x20, position);
      if (space < 0) {
        if (bytes.length - position >= 7) invalid("A tree entry has no valid mode");
        break;
      }
      const nul = bytes.subarray(0, Math.min(bytes.length, space + 2 + NAME_BYTES)).indexOf(0, space + 1);
      if (nul < 0) {
        if (bytes.length - (space + 1) > NAME_BYTES) throw new WorkspaceObjectError("unsafe_path", `A tree entry's name is longer than ${WORKSPACE_LIMITS.pathCharacters.toLocaleString("en-US")} characters`);
        break;
      }
      if (nul + 21 > bytes.length) break;
      const mode = bytes.toString("latin1", position, space) as TreeMode;
      if (!TREE_MODES.includes(mode)) invalid("A tree entry has an unknown mode");
      const raw = bytes.subarray(space + 1, nul);
      let name: string;
      try {
        name = utf8.decode(raw);
      } catch {
        return invalid("A tree entry's name is not valid UTF-8");
      }
      const violation = entryNameFormatViolation(name);
      if (violation) invalid(`A tree entry's name ${violation}`);
      if (name.length > WORKSPACE_LIMITS.pathCharacters)
        throw new WorkspaceObjectError("unsafe_path", `A tree entry's name is longer than ${WORKSPACE_LIMITS.pathCharacters.toLocaleString("en-US")} characters`);
      if (this.names.has(name)) invalid("A tree names an entry twice");
      const directory = mode === DIRECTORY_MODE;
      const before = last ? { name: bytes.subarray(last.start, last.end), directory: last.directory } : this.previous;
      if (before && compareNameBytes(before.name, before.directory, raw, directory) >= 0) invalid("A tree's entries are not in Git's order");
      if (this.entries.length >= this.maxEntries) throw new TreeEntriesError(this.maxEntries);
      this.names.add(name);
      last = { start: space + 1, end: nul, directory };
      const entry: TreeEntry = { name, mode, id: bytes.toString("hex", nul + 1, nul + 21) };
      this.entries.push(entry);
      this.check?.(entry);
      position = nul + 21;
    }
    // Once per piece: the last name, for the next piece's first entry.
    if (last) this.previous = { name: Buffer.from(bytes.subarray(last.start, last.end)), directory: last.directory };
    // What is left is less than one entry: kept apart from the piece it came in.
    this.pending = position < bytes.length ? Buffer.from(bytes.subarray(position)) : Buffer.alloc(0);
  }
  /** The entries, once the content has ended; refuses an entry cut short. */
  end(): TreeEntry[] {
    if (this.pending.length) invalid("A tree entry is truncated");
    return this.entries;
  }
}

/** Git's order of two entries by their names' bytes, a directory's compared
 * as `name/` (`compareTreeEntries`), without building either key. */
function compareNameBytes(a: Buffer, aDirectory: boolean, b: Buffer, bDirectory: boolean): number {
  const shared = Math.min(a.length, b.length);
  const head = Buffer.compare(a.subarray(0, shared), b.subarray(0, shared));
  if (head) return head;
  // One name ends here (or both do): its next byte is its `/` or nothing.
  const x = a.length > shared ? a[shared]! : aDirectory ? 0x2f : -1;
  const y = b.length > shared ? b[shared]! : bDirectory ? 0x2f : -1;
  return x === y ? 0 : x < y ? -1 : 1;
}

/** Git's loose-object form: zlib deflate of the header and the content. */
export function deflateObject(kind: ObjectKind, data: Uint8Array, level = 6): Buffer {
  return deflateSync(Buffer.concat([objectHeader(kind, data.byteLength), toBuffer(data)]), { level });
}

/** Parses `"<kind> <length>\0"` at the start of an inflated object, or throws:
 * a kind other than blob or tree, a length with a leading zero. */
export function parseObjectHeader(inflated: Uint8Array): { kind: ObjectKind; length: number; headerBytes: number } {
  const bytes = toBuffer(inflated);
  const nul = bytes.indexOf(0);
  if (nul < 0 || nul > 32) return invalid("An object has no valid header");
  const match = /^(blob|tree) (0|[1-9][0-9]{0,15})$/.exec(bytes.toString("latin1", 0, nul));
  if (!match) return invalid("An object's header is not a blob or tree header");
  const length = Number(match[2]);
  if (!Number.isSafeInteger(length)) return invalid("An object's length is out of range");
  return { kind: match[1] as ObjectKind, length, headerBytes: nul + 1 };
}

/** Inflates a stored object: its kind and content. Refuses a malformed header
 * and content of another length than the header says (bytes after the zlib
 * stream's end are ignored, as zlib ignores them). Inflates at most
 * `maxLength` content bytes (the file limit by default). */
export function inflateObject(stored: Uint8Array, maxLength: number = WORKSPACE_LIMITS.fileBytes): { kind: ObjectKind; data: Buffer } {
  let inflated: Buffer;
  try {
    inflated = inflateSync(toBuffer(stored), { maxOutputLength: maxLength + 64 });
  } catch {
    return invalid("An object's stored form is not valid zlib data, or its content is too large");
  }
  const { kind, length, headerBytes } = parseObjectHeader(inflated);
  if (inflated.length - headerBytes !== length) invalid("An object's content is not as long as its header says");
  return { kind, data: inflated.subarray(headerBytes) };
}

/** Inflates `stored` and checks that it is object `id` (and of `kind`, when
 * given): its kind and content. A tree is also decoded strictly, within
 * `TreeDecoder`'s bounds. */
export function verifyObject(id: string, stored: Uint8Array, kind?: ObjectKind, maxLength?: number): { kind: ObjectKind; data: Buffer; entries?: TreeEntry[] } {
  if (!isObjectId(id)) invalid("Invalid object id");
  const object = inflateObject(stored, maxLength);
  if (kind && object.kind !== kind) invalid(`The object is a ${object.kind}, not a ${kind}`);
  if (objectId(object.kind, object.data) !== id) invalid("The object's content does not match its id");
  return object.kind === "tree" ? { ...object, entries: decodeTree(object.data) } : object;
}

/** The length of an object's content, as its header says, from the start of
 * its stored form. */
export function storedObjectLength(stored: Uint8Array): number {
  return parseObjectHeader(inflateSync(toBuffer(stored).subarray(0, 512), { finishFlush: constants.Z_SYNC_FLUSH })).length;
}

/** Where an object lives below an `objects/` directory: `<id[0..2]>/<id[2..]>`. */
export function objectPath(id: string): string {
  if (!isObjectId(id)) invalid("Invalid object id");
  return `${id.slice(0, 2)}/${id.slice(2)}`;
}

/** The UTF-8 bytes of a path or name. */
export const utf8Bytes = (value: string) => encoder.encode(value);
