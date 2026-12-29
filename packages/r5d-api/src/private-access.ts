/**
 * Whether a client's state file or directory is this user's alone:
 * the rule the clients check their private paths by, on every platform.
 *
 * On macOS and Linux a path is private when this user owns it and its mode
 * grants nothing to the group or others. On Windows modes say nothing (every
 * file reads 0666, every directory 0777, and every owner uid 0): there it is
 * private when its owner is this account, SYSTEM or Administrators, and its
 * access list lets nobody else in. A directory in
 * the user's profile is that by inheritance, which is where the clients keep
 * their state; one elsewhere, such as under `C:\`, lets Authenticated Users in.
 * SYSTEM and Administrators may access everything on Windows anyway, so they
 * count as this account here.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { windowsCreatePrivateDirectory, windowsFileAccess, windowsUserSid, type WindowsGrant } from "./windows-native";

export type PrivateKind = "directory" | "file";

const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
/** Entries that stand for whoever owns or creates the file. */
const OWNER_RIGHTS = "S-1-3-4";
const CREATOR_OWNER = "S-1-3-0";

/** The well-known accounts a message names by their names. */
const ACCOUNT_NAMES: Record<string, string> = {
  "S-1-1-0": "Everyone",
  "S-1-5-11": "Authenticated Users",
  "S-1-5-32-545": "Users",
  "S-1-5-32-546": "Guests",
  "S-1-5-32-547": "Power Users",
  "S-1-5-4": "INTERACTIVE",
  "S-1-5-7": "ANONYMOUS LOGON",
  "S-1-5-19": "LOCAL SERVICE",
  "S-1-5-20": "NETWORK SERVICE",
  [SYSTEM]: "SYSTEM",
  [ADMINISTRATORS]: "Administrators",
};

/** Any right that reads, writes, deletes or changes the permissions of a
 * file or directory: everything but reading its attributes and its security
 * descriptor, synchronizing with it, and traversing (or executing) it, which
 * Windows lets everyone do anyway ("Bypass traverse checking"). */
const ACCESS =
  0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x20000000 | 0x40000000 | 0x80000000;
/** The rights of ACCESS that change it: write, append, write extended
 * attributes or attributes, delete (a child too), change its permissions or
 * its owner, and the generic write and all. */
const WRITE = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;

const octal = (stat: fs.Stats) => (stat.mode & 0o777).toString(8).padStart(3, "0");
const trustedOwner = (sid: string) => sid === windowsUserSid() || sid === SYSTEM || sid === ADMINISTRATORS;
/** Not someone else: this account, SYSTEM, Administrators, the stand-ins for
 * the owner, and app packages and their capabilities (`S-1-15-…`), which
 * are this user's own apps in Windows' app sandbox: they run as this user
 * with less, never as another account. */
const otherAccount = (grant: WindowsGrant) =>
  !trustedOwner(grant.sid) && grant.sid !== OWNER_RIGHTS && grant.sid !== CREATOR_OWNER && !grant.sid.startsWith("S-1-15-");
const accountName = (sid: string) => ACCOUNT_NAMES[sid] ?? sid;

/** The command that makes `filename` this user's alone. */
export function privateFixCommand(filename: string, kind: PrivateKind, immutable = false): string {
  if (process.platform === "win32") return `icacls "${filename}" /inheritance:r /grant:r "${os.userInfo().username}:${kind === "directory" ? "(OI)(CI)F" : "F"}"`;
  return `chmod ${kind === "directory" ? "700" : immutable ? "400" : "600"} ${filename}`;
}

/**
 * Why `filename`, whose `lstat` is `stat`, is not this user's alone: another
 * user owns it, or others may access it, with the command that fixes the
 * latter. Null when it is private. It says nothing about links, kinds or hard
 * links, which the callers check. On Windows it reads the file's owner and
 * access list, and throws when Windows can't say.
 */
export function privateAccessProblem(filename: string, stat: fs.Stats, kind: PrivateKind, options: { immutable?: boolean } = {}): string | null {
  if (process.platform === "win32") return windowsAccessProblem(filename, kind, options);
  if (stat.uid !== process.getuid?.()) return `it belongs to another user (uid ${stat.uid})`;
  if (stat.mode & 0o077) return `other users can access it (mode ${octal(stat)}); run ${privateFixCommand(filename, kind, options.immutable)}`;
  return null;
}

/** Windows' rule of `privateAccessProblem`, which needs no `stat`: the owner
 * and access list Windows reports for `filename` (following a link: check for
 * links first). Also for a file that can't be `stat`ed, such as an AF_UNIX
 * socket file (a reparse point, whose `lstat` fails with EACCES). Throws a
 * WindowsApiError when Windows can't say (code 2 or 3: there is no such file). */
export function windowsAccessProblem(filename: string, kind: PrivateKind, options: { immutable?: boolean } = {}): string | null {
  const access = windowsFileAccess(filename);
  if (!trustedOwner(access.owner)) return `it belongs to another account (${accountName(access.owner)})`;
  const fix = `run ${privateFixCommand(filename, kind, options.immutable)}`;
  if (!access.grants) return `everyone can access it, since it has no access list; ${fix}`;
  const others = [...new Set(access.grants.filter((grant) => grant.mask & ACCESS && otherAccount(grant)).map((grant) => accountName(grant.sid)))];
  return others.length ? `other accounts can access it (${others.join(", ")}); ${fix}` : null;
}

/** Makes `directory` and the parents of it that are missing, this user's alone:
 * with mode 0700 on macOS and Linux. On Windows they inherit the access list
 * of the directory they are made in, which in the user's profile lets nobody
 * else in; where it does (a second disk lets every account in), the first one
 * made gets an access list of its own, which the others inherit. One that is
 * there already stays as it is. */
export function makePrivateDirectories(directory: string): void {
  if (process.platform === "win32" && !fs.existsSync(directory)) {
    let first = path.resolve(directory);
    while (path.dirname(first) !== first && !fs.existsSync(path.dirname(first))) first = path.dirname(first);
    let open = false;
    try {
      open = windowsAccessProblem(path.dirname(first), "directory") !== null;
    } catch {
      // Windows can't say who may enter the parent: the caller looks at what it gets.
    }
    if (open) windowsCreatePrivateDirectory(first);
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

/** Whether someone other than this user owns `filename` or may change it, as
 * an installed client's entry must not: on macOS and Linux, another owner or
 * a mode that lets others write. */
export function othersMayChange(filename: string, stat: fs.Stats): boolean {
  if (process.platform === "win32") {
    const access = windowsFileAccess(filename);
    return !trustedOwner(access.owner) || !access.grants || access.grants.some((grant) => grant.mask & WRITE && otherAccount(grant));
  }
  return stat.uid !== process.getuid?.() || (stat.mode & 0o002) !== 0;
}

/** Whether two `stat`s are of the same file: on Windows, which has no
 * `O_NOFOLLOW`, how a read checks that the file it opened is the one it
 * checked (its volume and file index). */
export function sameFile(first: fs.Stats, second: fs.Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

/** Makes a rename into `directory` durable, as the clients' state files are
 * written (a temporary file, then a rename): an fsync of the directory.
 * Windows opens no directory as a file (EPERM), and NTFS journals its
 * directories, so there it does nothing. */
export function syncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Creates the private file `file` with `value`'s JSON, for a lock or an
 * identity that must not be there yet (EEXIST when it is). One that a full
 * disk does not take whole goes again: an empty one would stay in the way of
 * every later start. `durable`: an fsync of the file and its directory. */
export function createPrivateJson(file: string, value: unknown, options: { durable?: boolean } = {}): void {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    if (options.durable) fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  if (options.durable) syncDirectory(path.dirname(file));
}
