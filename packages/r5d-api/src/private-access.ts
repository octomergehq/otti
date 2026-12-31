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
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { windowsCreatePrivateDirectory, windowsCreatePrivateFile, windowsFileAccess, windowsNativeLoaded, windowsUserSid, type WindowsGrant } from "./windows-native";

export type PrivateKind = "directory" | "file";

const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
/** Entries that stand for whoever owns or creates the file. */
const OWNER_RIGHTS = "S-1-3-4";
const CREATOR_OWNER = "S-1-3-0";
const EVERYONE = "S-1-1-0";

/** The well-known accounts a message names by their names. */
const ACCOUNT_NAMES: Record<string, string> = {
  [EVERYONE]: "Everyone",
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
 * the owner, app packages and their capabilities (`S-1-15-…`), which
 * are this user's own apps in Windows' app sandbox: they run as this user
 * with less, never as another account; and the sign-in to Windows that made the
 * file (`S-1-5-5-…`), which it names in a folder that passes no rights on. */
const otherAccount = (grant: WindowsGrant) =>
  !trustedOwner(grant.sid) && grant.sid !== OWNER_RIGHTS && grant.sid !== CREATOR_OWNER && !/^S-1-(?:15|5-5)-/.test(grant.sid);
const accountName = (sid: string) => ACCOUNT_NAMES[sid] ?? sid;

/** Whether Windows' functions answer in this process: not under Node, nor on a Bun before 1.4, whose calls throw. */
let native: boolean | undefined;
function nativeAnswers(): boolean {
  if (!windowsNativeLoaded()) return false;
  try {
    return (native ??= windowsUserSid() !== "");
  } catch {
    return (native = false);
  }
}

/** The command that makes `filename` this user's alone. On Windows it leaves SYSTEM in, for its virus scanner and
 * backups. The account goes by its SID there: a company's computer may know several of the same name, or none. */
export function privateFixCommand(filename: string, kind: PrivateKind, immutable = false): string {
  if (process.platform === "win32") {
    const all = kind === "directory" ? "(OI)(CI)F" : "F", domain = process.env.USERDOMAIN;
    const account = nativeAnswers() ? `*${windowsUserSid()}` : `${domain ? `${domain}\\` : ""}${os.userInfo().username}`;
    return `icacls "${filename}" /inheritance:r /grant:r "${account}:${all}" "*${SYSTEM}:${all}"`;
  }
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
  // What Windows says of every file on such a drive.
  if (access.owner === EVERYONE) return NO_RIGHTS_THERE;
  if (!trustedOwner(access.owner)) return `it belongs to another account (${accountName(access.owner)})`;
  const fix = `run ${privateFixCommand(filename, kind, options.immutable)}`;
  if (!access.grants) return `everyone can access it, since it has no access list; ${fix}`;
  const others = [...new Set(access.grants.filter((grant) => grant.mask & ACCESS && otherAccount(grant)).map((grant) => accountName(grant.sid)))];
  return others.length ? `other accounts can access it (${others.join(", ")}); ${fix}` : null;
}

/** Whether `directory` lies outside the user's profile on Windows, whose folders let nobody else in, as a rule. */
function outsideProfile(directory: string): boolean {
  const inside = path.relative(os.homedir(), path.resolve(directory));
  return inside.split(path.sep)[0] === ".." || path.isAbsolute(inside);
}

/** A file or directory that has to be this account's alone, and isn't or can't
 * be where it is. The message says why, for the person at the terminal. */
export class NotPrivateError extends Error {
  override name = "NotPrivateError";
}
const NO_RIGHTS_THERE = "its drive keeps no access rights, as one with FAT or exFAT doesn't, so every account can access it";
const OTHERS_ACCOUNTS_THERE = "its drive keeps files under accounts of its own, as a network drive does, so nobody can tell who else may read them";
const readableThere = (reason: string) => new NotPrivateError(`other accounts of this computer could read it there (${reason})`);

/** Without Windows' functions (under Node), `icacls` makes `target` this
 * account's alone. It comes with Windows, as `whoami` does. It reports success
 * also on a drive that keeps no access lists, or lists of its own, so what it
 * saves of the list afterwards decides: in SDDL, the same in every language. */
function makePrivateWithIcacls(target: string, kind: PrivateKind): void {
  const run = (program: string, args: string[]) =>
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", program), args, { encoding: "utf8", windowsHide: true, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const sid = /S-1-[\d-]+/.exec(run("whoami.exe", ["/user", "/fo", "csv", "/nh"]))?.[0];
    if (!sid) throw new Error("Windows doesn't say which account this is");
    const all = kind === "directory" ? "(OI)(CI)F" : "F";
    // First without entries of its own, which Windows gives what is made in a folder that passes no rights on.
    run("icacls.exe", [target, "/reset", "/q"]);
    run("icacls.exe", [target, "/inheritance:r", "/grant:r", `*${sid}:${all}`, `*${SYSTEM}:${all}`, `*${ADMINISTRATORS}:${all}`, "/q"]);
    const saved = path.join(os.tmpdir(), `otti-access-${randomUUID()}`);
    try {
      run("icacls.exe", [target, "/save", saved, "/q"]);
      const list = fs.readFileSync(saved, "utf16le"), accounts = [...list.matchAll(/\([^()]*;([^;()]+)\)/g)].map(([, account]) => account!);
      if (!accounts.length) throw readableThere(NO_RIGHTS_THERE);
      // SY and BA: SYSTEM and Administrators. LA: the computer's own Administrator, whose SID ends so.
      if (accounts.some((account) => account !== sid && !["SY", "BA"].includes(account) && !(account === "LA" && sid.endsWith("-500")))) throw readableThere(OTHERS_ACCOUNTS_THERE);
    } finally {
      fs.rmSync(saved, { force: true });
    }
  } catch (error) {
    if (error instanceof NotPrivateError) throw error;
    const said = String((error as { stderr?: unknown }).stderr ?? "").trim() || (error instanceof Error ? error.message : String(error));
    throw readableThere(said.split("\n")[0]!.trim().slice(0, 300));
  }
}

const alreadyThere = (file: string) => Object.assign(new Error(`EEXIST: file already exists, open '${file}'`), { code: "EEXIST", path: file });

/** Runs `make`, one of Windows' functions. Where it fails, Node.js says why with `same`, its own way to make the same
 * thing: callers know its codes (no such folder, no right to write there, a full disk). */
function made(make: () => boolean, same: () => void, undo: () => void): boolean {
  try {
    return make();
  } catch (error) {
    same();
    undo();
    throw error;
  }
}

/** Why a file that this account has just made on Windows isn't its alone; null when it is. */
function newFileProblem(file: string): string | null {
  let problem: string | null;
  try {
    problem = windowsAccessProblem(file, "file");
  } catch {
    return "Windows doesn't say who may open files there";
  }
  if (problem?.startsWith("it belongs to another account")) return OTHERS_ACCOUNTS_THERE;
  return problem?.replace(/; run .*$/, "") ?? null;
}

/** Creates `file`, which must not be there yet (EEXIST when it is), as this
 * user's alone, and opens it to be written: with mode 0600 on macOS and Linux.
 * On Windows it has an access list of its own before anything is in it: what a
 * file would take from its folder shows only in the file. Throws a
 * NotPrivateError where others may read it all the same, such as on a drive that
 * keeps no access lists (FAT, exFAT). */
export function openPrivateFile(file: string): number {
  if (process.platform !== "win32") return fs.openSync(file, "wx", 0o600);
  if (nativeAnswers()) {
    const plain = () => fs.closeSync(fs.openSync(file, "wx", 0o600)), gone = () => fs.rmSync(file, { force: true });
    if (!made(() => windowsCreatePrivateFile(file), plain, gone)) throw alreadyThere(file);
    const fd = fs.openSync(file, "r+");
    // Now that it is open: Windows moves no folder with an open file in it, so nobody puts another one in its place.
    const problem = newFileProblem(file);
    if (!problem) return fd;
    fs.closeSync(fd);
    gone();
    throw readableThere(problem);
  }
  if (!outsideProfile(path.dirname(file))) return fs.openSync(file, "wx", 0o600);
  // Made in a directory that nobody else can enter: whoever opened it before it
  // has its list could read what is written later.
  const own = fs.mkdtempSync(path.join(path.dirname(file), ".private-"));
  try {
    makePrivateWithIcacls(own, "directory");
    const inside = path.join(own, "file");
    fs.closeSync(fs.openSync(inside, "wx", 0o600));
    makePrivateWithIcacls(inside, "file");
    if (fs.existsSync(file)) throw alreadyThere(file);
    fs.renameSync(inside, file);
  } finally {
    fs.rmSync(own, { recursive: true, force: true });
  }
  return fs.openSync(file, "r+");
}

/** Makes the directory `directory`, whose parent is there, this user's alone.
 * EEXIST when something is there already. */
export function makePrivateDirectory(directory: string): void {
  const plain = () => fs.mkdirSync(directory, { mode: 0o700 });
  if (process.platform !== "win32" || !nativeAnswers()) return plain();
  if (!made(() => windowsCreatePrivateDirectory(directory), plain, () => fs.rmdirSync(directory))) throw alreadyThere(directory);
}

/** Makes `directory` and the parents of it that are missing, this user's alone:
 * with mode 0700 on macOS and Linux. On Windows the first one made gets an
 * access list of its own, which the others inherit. One that is there already
 * stays as it is. */
export function makePrivateDirectories(directory: string): void {
  if (process.platform === "win32" && !fs.existsSync(directory) && nativeAnswers()) {
    let first = path.resolve(directory);
    while (path.dirname(first) !== first && !fs.existsSync(path.dirname(first))) first = path.dirname(first);
    made(() => windowsCreatePrivateDirectory(first), () => fs.mkdirSync(first, { mode: 0o700 }), () => fs.rmdirSync(first));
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
  const fd = openPrivateFile(file);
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
