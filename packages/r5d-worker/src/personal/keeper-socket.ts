import path from "node:path";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { privateAccessProblem } from "@ricsam/r5d-api/private-access";
import { WindowsApiError, windowsCreatePrivateDirectory, windowsUserSid } from "@ricsam/r5d-api/windows-native";
import { WINDOWS_SOCKET_PATH_MAX } from "../runtime/protocol";
import { privateDirectory } from "../runtime/storage";
import { FIRST_KEEPER_GENERATION } from "./keeper-generations";

/**
 * Where a worker's keeper listens, for each of its generations (keeper-generations.ts).
 *
 * On macOS and Linux, `<state>/<generation>/executor.sock`, in the generation's own state directory.
 *
 * On Windows, AF_UNIX takes at most WINDOWS_SOCKET_PATH_MAX (107) bytes of path, which that layout exceeds for many
 * roots. There the socket is `<root>\personal\<worker key>.sock`, beside the worker's state directory in the root's
 * private directory, and a later generation's `<worker key>-<n>.sock`: the root and 47 bytes. A root in a profile
 * folder with a long name is too long for that as well (`C:\Users\<name>\.local\share\otti-desktop\worker` leaves
 * 18 bytes for the name), and so may be a root given with --root. Such a socket goes to a folder of this account's
 * own in `%ProgramData%` instead (`windowsKeeperFolder`), whose path has the same length whatever the profile's or
 * the root's: `otti-<account>\<state>.sock`, and `<state>-<n>.sock` for a later generation, 73 bytes at most in
 * `C:\ProgramData`. Only the socket goes there, while its keeper runs: the state stays in the root. A socket that
 * fits beside the state stays there, so a keeper that runs keeps its socket when its worker updates.
 */
export function keeperSocketPath(stateRoot: string, generation: string = FIRST_KEEPER_GENERATION): string {
  if (process.platform !== "win32") return path.join(stateRoot, generation, "executor.sock");
  const suffix = generation === FIRST_KEEPER_GENERATION ? "" : generation.slice(FIRST_KEEPER_GENERATION.length);
  const beside = path.join(path.dirname(stateRoot), `${path.basename(stateRoot)}${suffix}.sock`);
  if (Buffer.byteLength(beside) <= WINDOWS_SOCKET_PATH_MAX) return beside;
  const own = path.join(windowsKeeperFolder(), `${windowsStateKey(stateRoot)}${suffix}.sock`);
  if (Buffer.byteLength(own) <= WINDOWS_SOCKET_PATH_MAX) return own;
  const root = path.dirname(path.dirname(stateRoot));
  throw new Error(
    `${KEEPER_SOCKET_LIMIT}, and neither place for it is that short: ${beside} (${Buffer.byteLength(beside)} bytes), beside the worker's state, nor ${own} (${Buffer.byteLength(own)} bytes), in %ProgramData%. A root of at most ${WINDOWS_SOCKET_PATH_MAX - (Buffer.byteLength(beside) - Buffer.byteLength(root))} bytes (--root) fits it beside the state.`,
  );
}

/** Where a worker with a workspace listens for the Git proxies of its checkouts (git-channel.ts): `git.sock` in its
 * state directory, or on Windows, when that is longer than Windows takes, `<state>-git.sock` in this account's folder
 * in `%ProgramData%`, as a keeper's socket goes. */
export function gitChannelSocketPath(stateRoot: string): string {
  const own = path.join(stateRoot, "git.sock");
  if (process.platform !== "win32" || Buffer.byteLength(own) <= WINDOWS_SOCKET_PATH_MAX) return own;
  return path.join(windowsKeeperFolder(), `${windowsStateKey(stateRoot)}-git.sock`);
}

/** How a message about the keeper's socket path begins, on Windows. */
const KEEPER_SOCKET_LIMIT = `Windows takes at most ${WINDOWS_SOCKET_PATH_MAX} bytes for the path of the keeper's socket`;

/** This account's folder in `%ProgramData%` for the workers' sockets that don't fit beside their state
 * (`keeperSocketPath`, `gitChannelSocketPath`): `otti-` and the first 16 hex digits of the SHA-256 of the account's SID, which no other
 * account's folder has. */
export function windowsKeeperFolder(): string {
  const programData = process.env.ProgramData || process.env.ALLUSERSPROFILE || `${process.env.SystemDrive || "C:"}\\ProgramData`;
  return path.join(path.resolve(programData), `otti-${createHash("sha256").update(windowsUserSid()).digest("hex").slice(0, 16)}`);
}

/** A state directory's name in this account's folder: the first 24 hex digits of the SHA-256 of its path, in lower
 * case as Windows compares paths, so that each of the account's roots has its own. */
function windowsStateKey(stateRoot: string): string {
  return createHash("sha256").update(path.resolve(stateRoot).toLowerCase()).digest("hex").slice(0, 24);
}

/** The sockets of `stateRoot`'s worker that went to this account's folder: the folder, and the name their files
 * start with (`<name>.sock` and `<name>-<n>.sock` for its keepers, `<name>-git.sock`). */
export function windowsKeeperFolderSockets(stateRoot: string): { folder: string; name: string } {
  return { folder: windowsKeeperFolder(), name: windowsStateKey(stateRoot) };
}

/** Whether `socketPath` is in this account's folder in `%ProgramData%`. */
export function inWindowsKeeperFolder(socketPath: string): boolean {
  return process.platform === "win32" && path.dirname(socketPath).toLowerCase() === windowsKeeperFolder().toLowerCase();
}

/**
 * Makes the directory a keeper's socket goes in, on Windows, as private as the socket must be: nobody else may make
 * a socket in it or reach one, which the executor's client checks before its first request. Beside the state, that
 * is the root's `personal` directory, private as a directory in the profile is (`privateDirectory`); in
 * `%ProgramData%`, this account's folder (`prepareWindowsKeeperFolder`). Nothing on macOS and Linux, where the
 * generation's own state directory holds its socket.
 */
export function prepareKeeperSocketDirectory(socketPath: string): void {
  if (process.platform !== "win32") return;
  if (inWindowsKeeperFolder(socketPath)) prepareWindowsKeeperFolder();
  else privateDirectory(path.dirname(socketPath));
}

/**
 * Makes this account's folder in `%ProgramData%` (`windowsKeeperFolder`) with an access list of its own that lets
 * only this account, SYSTEM and Administrators in: every account may add a folder there, and one made otherwise
 * would let them all read it. A folder that is there already must be this account's and let nobody else in, as this
 * makes it. Throws an Error that says what to do when it isn't, or can't be made.
 */
export function prepareWindowsKeeperFolder(): void {
  const folder = windowsKeeperFolder();
  const why = `The worker's sockets go in ${folder}, since their paths beside the worker's state would be longer than Windows takes (${WINDOWS_SOCKET_PATH_MAX} bytes)`;
  let made: boolean;
  try {
    made = windowsCreatePrivateDirectory(folder);
  } catch (error) {
    if (!(error instanceof WindowsApiError)) throw error;
    // 3: the folder above it is missing; 5: this account may not add a folder there (Windows lets every account).
    const reason =
      error.code === 3 ? `${path.dirname(folder)} doesn't exist` : error.code === 5 ? `this account may not add a folder to ${path.dirname(folder)}` : error.message;
    throw new Error(`${why}. That folder can't be made: ${reason}. An administrator can make it, owned by this account and open to nobody else.`);
  }
  if (made) return;
  const stat = lstatSync(folder);
  // Without privateAccessProblem's icacls command: a folder made again is this account's and private, whoever made
  // the one there.
  const problem = !stat.isDirectory() || stat.isSymbolicLink() ? "it is not a folder" : privateAccessProblem(folder, stat, "directory")?.replace(/; run .*$/s, "");
  if (problem) throw new Error(`${why}. That folder can't be used: ${problem}. Delete it (as an administrator, if another account owns it): the worker makes it again when it starts.`);
}
