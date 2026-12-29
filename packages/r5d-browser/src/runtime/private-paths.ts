import fs from "node:fs";
import path from "node:path";
import { privateAccessProblem, sameFile } from "@ricsam/r5d-api/private-access";
import { BrowserKeeperError } from "./protocol";

const octal = (stat: fs.Stats) => (stat.mode & 0o777).toString(8).padStart(3, "0");

/** A refused private path. The code alone crosses the keeper's control wire;
 * the message names the path, the part of it that failed and why, for the
 * person starting a client. */
function refused(code: string, filename: string, kind: "directory" | "file", reason: string) {
  return new BrowserKeeperError(code, `${kind === "directory" ? "Directory" : "File"} ${filename} is not private: ${reason}.`);
}

function linkReason(link: string, filename: string) {
  let target: string | undefined, real: string | undefined;
  try { target = fs.readlinkSync(link); } catch { /* Name the link without its target. */ }
  // A path through a link has a real path to use instead; a linked file itself has none.
  if (link !== filename) try { real = resolveExistingPath(filename); } catch { /* No real path to suggest. */ }
  return `${link} is a symbolic link${target ? ` to ${target}` : ""}${real && real !== filename ? `; use the real path ${real}` : ""}`;
}

/** `filename` with the symbolic links of its existing part resolved, and the
 * part that does not exist yet appended as given: where a directory that
 * `fs.mkdirSync(…, { recursive: true })` creates really is. */
export function resolveExistingPath(filename: string): string {
  const missing: string[] = [];
  let existing = path.resolve(filename);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...missing);
    } catch (error) {
      const parent = path.dirname(existing);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === existing) throw error;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** Whether a group is this user's own: the one that Linux systems give each user, with nobody else in it. Where the umask
 * is 002, as on Ubuntu, that group may write to every directory the user makes, `~/.config` included. As OpenSSH on Debian
 * and Ubuntu, this asks for every other user of the group, whom `/etc/group` names or whose first group it is in
 * `/etc/passwd`. An answer that these files don't give counts as no. */
function isOwnGroup(gid: number): boolean {
  if (process.platform !== "linux" || gid === 0) return false;
  const uid = process.getuid?.();
  try {
    const [users, groups] = ["/etc/passwd", "/etc/group"].map((file) =>
      fs
        .readFileSync(file, "utf8")
        .split("\n")
        .map((line) => line.split(":")),
    );
    const names = users!.filter((user) => Number(user[2]) === uid && user.length > 3).map((user) => user[0]!);
    const group = groups!.filter((entry) => entry.length > 3 && Number(entry[2]) === gid);
    return (
      names.length > 0 &&
      group.length > 0 &&
      group.every((entry) => entry[3]!.split(",").every((member) => !member || names.includes(member))) &&
      users!.every((user) => user.length <= 3 || Number(user[3]) !== gid || Number(user[2]) === uid)
    );
  } catch {
    return false;
  }
}

/** Reject symlink ancestors, non-canonical paths and writable-by-other-user
 * ancestors. On Windows, whose modes and owners say nothing, the ancestors are
 * checked for links only, and the path itself by its owner and access list
 * (private-access.ts). */
export function assertPrivatePath(filename: string, kind: "directory" | "file", immutable = false): void {
  if (!path.isAbsolute(filename) || path.normalize(filename) !== filename)
    throw refused("noncanonical_private_path", filename, kind, "the path must be absolute and normalized");
  const root = path.parse(filename).root;
  // Below the root: `/`, or on Windows a drive (`C:\`) or a share.
  const components = filename.slice(root.length).split(path.sep).filter(Boolean);
  if (components.length === 0) throw refused("unsafe_private_path", filename, kind, "it is the filesystem root");
  let current = root;
  for (let i = 0; i < components.length; i++) {
    current = path.join(current, components[i]!);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw refused("linked_private_path", filename, kind, linkReason(current, filename));
    const leaf = i === components.length - 1;
    if (!leaf) {
      if (!stat.isDirectory()) throw refused("unsafe_private_ancestor", filename, kind, `${current} is not a directory`);
      if (process.platform === "win32") continue;
      if (stat.uid !== 0 && stat.uid !== process.getuid?.())
        throw refused("unsafe_private_ancestor", filename, kind, `${current} belongs to another user (uid ${stat.uid})`);
      // /tmp is acceptable: its sticky bit protects our owned private child from unrelated users.
      const othersWrite = (stat.mode & 0o002) !== 0 || ((stat.mode & 0o020) !== 0 && !isOwnGroup(stat.gid));
      if (othersWrite && (stat.mode & 0o1000) === 0)
        throw refused("unsafe_private_ancestor", filename, kind, `other users can write to ${current} (mode ${octal(stat)}) and it has no sticky bit`);
      continue;
    }
    if (kind === "directory" ? !stat.isDirectory() : !stat.isFile())
      throw refused("unsafe_private_path", filename, kind, `it is not a ${kind === "directory" ? "directory" : "regular file"}`);
    const access = privateAccessProblem(current, stat, kind, { immutable });
    if (access) throw refused("unsafe_private_path", filename, kind, access);
    if (kind === "file" && stat.nlink !== 1) throw refused("unsafe_private_path", filename, kind, `it has ${stat.nlink} hard links`);
    if (immutable && (stat.mode & 0o222) !== 0)
      throw refused("unsafe_private_path", filename, kind, `it must be read-only (mode ${octal(stat)}); run ${process.platform === "win32" ? `attrib +R "${current}"` : `chmod 400 ${current}`}`);
  }
}

export function readPrivateFile(filename: string, maximumBytes: number, immutable = false): Buffer {
  assertPrivatePath(filename, "file", immutable);
  // Windows has no O_NOFOLLOW: there the file opened must be the one just checked.
  const checked = process.platform === "win32" ? fs.lstatSync(filename) : undefined;
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (checked ? !sameFile(checked, stat) : stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) ||
      (immutable && (stat.mode & 0o222) !== 0)
    )
      throw refused("unsafe_private_file", filename, "file", "it changed while it was opened");
    if (stat.size > maximumBytes) throw refused("unsafe_private_file", filename, "file", `it is larger than ${maximumBytes} bytes`);
    const bytes = fs.readFileSync(fd);
    if (bytes.byteLength > maximumBytes) throw refused("private_file_too_large", filename, "file", `it grew beyond ${maximumBytes} bytes while it was read`);
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

export function makePrivateDirectory(directory: string): void {
  // Callers validate the parent first; never recursively traverse an untrusted child.
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  assertPrivatePath(directory, "directory");
}
