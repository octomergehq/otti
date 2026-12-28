import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { newClientConfigPath } from "@ricsam/r5d-api/client-connection";
import { findExecutable, searchPathOf } from "@ricsam/r5d-api/client-launch";
import { pathHasEarlierNames } from "@ricsam/r5d-api/client-names";
import { currentLockProcess, lockProcessRunning, sameClientReleaseVersion, selectedClientRelease, type LockProcess } from "@ricsam/r5d-api/client-update";
import { parseProcStat } from "../life-vest/processes";
import { canonicalPath, isRealDirectory, occupied, realPathOrNull, within } from "./state-paths";
import { MERGE_LINK_MARKER } from "./merge-links";

/**
 * What `move` moves of a machine besides its worker root (`state-move.ts`):
 * the clients' sign-in, from the folder earlier releases kept it in to
 * `~/.config/otti`, and each browser's state, from the browser's earlier base
 * to `~/.local/share/otti-browser`. Like the root, they move only by renames,
 * and a move back (`--to <the old root>`) returns them.
 *
 * - **The sign-in:** `config.json` and a two-step sign-in's pending request
 *   (`pending-auth.json`) move, and no link stays: the clients refuse a link
 *   at the earlier path, and with nothing there they read the new file
 *   (`defaultClientConfigPath`). The emptied earlier folder stays: it is how
 *   a move back knows the sign-in was there. Two different files are refused.
 * - **The browser's state:** the base with every state directory in it
 *   (`<base>/<key>`, one per server) moves to the current base, renamed when
 *   that doesn't exist yet, else entry by entry into it (a key in both is
 *   refused), and a link to the current base takes the earlier base's path.
 *   Every release finds a state through it: each resolves its base to its
 *   real path, those from before the current names too, so no launcher is
 *   stranded; a move back renames the current base back to the earlier path.
 *
 * Before anything changes, `move` refuses while a client of this machine
 * runs (`runningClients`), while a browser whose state moves, or the Chrome
 * it opened, runs (`browserStateBusy`), while a launcher installed on it is
 * from a release that doesn't know these paths (`installedLaunchers`): such a
 * launcher would look for the state and the sign-in at the earlier paths; and,
 * when the sign-in moves, while a state's launcher would start a release that
 * reads only the earlier sign-in file (`signInReleaseRefusal`).
 */

/** The folder the clients kept the sign-in in before `~/.config/otti`. */
export const EARLIER_SIGN_IN_DIRECTORY = () => path.join(os.homedir(), ".config", "r5d", "r5dctl");
/** Where they keep it now. */
export const SIGN_IN_DIRECTORY = () => path.dirname(newClientConfigPath());
/** The files the clients keep there: the sign-in, and the pending request of a two-step sign-in (`auth start`). */
export const SIGN_IN_FILES = ["config.json", "pending-auth.json"] as const;
/** The browser's base before `~/.local/share/otti-browser` (otti-browser's default base). */
export const EARLIER_BROWSER_BASE = () => path.join(os.homedir(), ".r5d", "personal-browser");
export const BROWSER_BASE = () => path.join(os.homedir(), ".local", "share", "otti-browser");
/** A browser's state directory in its base: the first 24 hex digits of the SHA-256 of its server's origin. */
const BROWSER_KEY = /^[0-9a-f]{24}$/;

export type Direction = "forward" | "back";

/** A refusal before anything changed: the move names it and stops. */
export class MachineRefusal extends Error {}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const isLink = (target: string) => {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
};
const linkTarget = (target: string) => {
  try {
    return readlinkSync(target);
  } catch {
    return null;
  }
};
const isFile = (target: string) => {
  try {
    return lstatSync(target).isFile();
  } catch {
    return false;
  }
};
const writable = (directory: string) => {
  try {
    accessSync(directory, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
/** The device of `target`, or of the nearest directory above it that exists. */
function deviceOf(target: string): number {
  for (let current = target; ; current = path.dirname(current)) {
    try {
      return statSync(current).dev;
    } catch (error) {
      if (path.dirname(current) === current) throw error;
    }
  }
}
function syncDirectory(directory: string) {
  try {
    const fd = openSync(directory, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort: the renames are done.
  }
}
/** A directory this move makes, private as the clients make theirs. */
function privateDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}
/** `~/…` for a path in the home directory, for what the move prints. */
export const tilde = (value: string) => {
  const home = os.homedir();
  return value === home ? "~" : value.startsWith(home + path.sep) ? `~${value.slice(home.length)}` : value;
};
/** `value` as one word of a shell command. */
export const shellWord = (value: string) => (/^[A-Za-z0-9_./~:@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);

/** Whether `target` has one of the clients' earlier names (`pathHasEarlierNames`)
 * below the home directory, or anywhere when it is outside it: a home that
 * itself has one (`/home/r5d`) doesn't make every path in it earlier. */
export function hasEarlierNames(target: string): boolean {
  for (const home of [...new Set([os.homedir(), realPathOrNull(os.homedir()) ?? os.homedir()])])
    if (target !== home && target.startsWith(home + path.sep)) return pathHasEarlierNames(path.relative(home, target));
  return pathHasEarlierNames(target);
}

let cachedUserName: { name: string | null } | null = null;
/** This process's user name, from its uid: `id -un`, else the passwd file.
 * Not `os.userInfo()`: Bun takes the name there from USER, which a clean
 * environment (`env -i`, a service, `setpriv`) leaves unset ("unknown"), and
 * which `su` without `-` leaves naming the user before. Null when nothing
 * names it. */
export function userName(): string | null {
  if (cachedUserName) return cachedUserName.name;
  let name: string | null = null;
  for (const id of ["/usr/bin/id", "/bin/id"]) {
    if (!existsSync(id)) continue;
    const result = spawnSync(id, ["-un"], { encoding: "utf8", timeout: 10_000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
    const found = result.status === 0 ? (result.stdout ?? "").trim() : "";
    if (/^[^\s:/]+$/.test(found)) {
      name = found;
      break;
    }
  }
  if (name === null)
    try {
      const uid = process.getuid?.();
      for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
        const [entry, , id] = line.split(":");
        if (entry && id !== undefined && Number(id) === uid) {
          name = entry;
          break;
        }
      }
    } catch {
      // No passwd file to read.
    }
  if (name === null) {
    const fallback = os.userInfo().username;
    if (fallback && fallback !== "unknown") name = fallback;
  }
  cachedUserName = { name };
  return name;
}

// ---------------------------------------------------------------------------
// The sign-in

export type SignInPlan = {
  direction: Direction;
  from: string;
  to: string;
  /** Each file to move, or to drop where the other place holds the same bytes. */
  files: { name: string; action: "move" | "same" }[];
};

/** The sign-in files to move in `direction`, or null when there are none:
 * forward, the earlier folder's files to `~/.config/otti`; back, the files of
 * `~/.config/otti` to the earlier folder, where a forward move left it empty
 * (no `config.json`). Reads only; throws MachineRefusal. */
export function planSignIn(direction: Direction): SignInPlan | null {
  const earlier = EARLIER_SIGN_IN_DIRECTORY(), current = SIGN_IN_DIRECTORY();
  let earlierStat;
  try {
    earlierStat = lstatSync(earlier);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null;
    throw new MachineRefusal(`${earlier} can't be read (${errorCode(error) ?? error}).`);
  }
  if (!earlierStat.isDirectory()) throw new MachineRefusal(`${earlier}, where earlier releases kept the sign-in, is not a directory${earlierStat.isSymbolicLink() ? ` but a link to ${linkTarget(earlier)}` : ""}: move its files to ${current} by hand, or remove it if the sign-in is not there.`);
  if (direction === "back" && (occupied(path.join(earlier, "config.json")) || !isFile(path.join(current, "config.json")))) return null;
  const [from, to] = direction === "forward" ? [earlier, current] : [current, earlier];
  const files: SignInPlan["files"] = [];
  for (const name of SIGN_IN_FILES) {
    const source = path.join(from, name), target = path.join(to, name);
    if (!occupied(source)) continue;
    if (!isFile(source)) throw new MachineRefusal(`${source} is not a regular file${isLink(source) ? ` but a link to ${linkTarget(source)}, which the clients refuse` : ""}: put the file itself there, or remove it.`);
    if (!occupied(target)) {
      files.push({ name, action: "move" });
      continue;
    }
    if (!isFile(target)) throw new MachineRefusal(`${target} is in the way of ${source}: it is not a regular file.`);
    let same = false;
    try {
      same = readFileSync(source).equals(readFileSync(target));
    } catch (error) {
      throw new MachineRefusal(`${source} and ${target} can't both be read (${errorCode(error) ?? error}), so the move can't tell whether they hold the same sign-in.`);
    }
    if (!same)
      throw new MachineRefusal(
        `${source} and ${target} both exist and differ. Either may hold sign-ins the clients use, so neither is chosen: keep the one that holds them${name === "config.json" ? " (auth status shows a file's sign-in: otti --config <file> auth status)" : ""}, remove the other, and run the move again.`,
      );
    files.push({ name, action: "same" });
  }
  if (!files.length) return null;
  if (occupied(to) && !isRealDirectory(to)) throw new MachineRefusal(`${to} is not a directory, so the sign-in can't move there.`);
  if (!writable(from) || (isRealDirectory(to) ? !writable(to) : !writable(nearestDirectory(to))))
    throw new MachineRefusal(`You may not change ${from} or ${to}, between which the sign-in moves.`);
  if (deviceOf(from) !== deviceOf(to))
    throw new MachineRefusal(`${to} is on another file system than ${from}: a move only renames, so move the sign-in's files (${files.map((file) => file.name).join(", ")}) by hand.`);
  return { direction, from, to, files };
}
function nearestDirectory(target: string): string {
  for (let current = path.dirname(target); ; current = path.dirname(current)) if (isRealDirectory(current) || path.dirname(current) === current) return current;
}

/** Moves the planned sign-in files. Each is one rename (or the removal of an
 * identical copy), so a run that stopped part way is finished by the next. */
export function moveSignIn(plan: SignInPlan): string[] {
  privateDirectory(plan.to);
  const done: string[] = [];
  for (const file of plan.files) {
    const source = path.join(plan.from, file.name), target = path.join(plan.to, file.name);
    if (!occupied(source)) continue;
    if (file.action === "same") unlinkSync(source);
    else renameSync(source, target);
    done.push(file.action === "same" ? `${tilde(source)} removed: ${tilde(target)} holds the same` : `${tilde(source)} → ${tilde(target)}`);
  }
  syncDirectory(plan.from);
  syncDirectory(plan.to);
  return done;
}

// ---------------------------------------------------------------------------
// The browser's state

export type BrowserState = {
  key: string;
  /** Where it is now, and where it goes. */
  directory: string;
  destination: string;
  /** The server it is bound to (its `binding.json`), when it says. */
  origin: string | null;
};
/**
 * The move of the browser's base: `earlier` (`~/.r5d/personal-browser`, its
 * directory resolved) and `current` (`~/.local/share/otti-browser`, at its
 * real path when it exists). Forward, `rename` renames the earlier base to
 * the current one, which doesn't exist yet; `entries` moves its entries into
 * the current one, which holds others already; then a link to the current
 * base takes the earlier path. Back, `rename` renames the current base to the
 * earlier path, where its link was. `finish`: what a run that stopped left
 * (only the link to put in place, or the emptied base to replace by it).
 */
export type BrowserPlan = { direction: Direction; earlier: string; current: string; method: "rename" | "entries" | "finish"; states: BrowserState[]; entries: string[]; notes: string[] };
/** The entries a browser base's move keeps beside the earlier base, by what each is: the link to the current base, made
 * before the earlier base leaves its path and renamed into it right after; the earlier base emptied of its entries, set
 * aside before its link takes its place; the link set aside while a move back puts the base there again. */
const besideBase = (earlier: string, what: "link" | "old" | "unlinked") => path.join(path.dirname(earlier), `.${path.basename(earlier)}.otti-move-${what}`);

function bindingOrigin(directory: string): string | null {
  try {
    const value = JSON.parse(readFileSync(path.join(directory, "binding.json"), "utf8")) as { origin?: unknown };
    return typeof value.origin === "string" ? value.origin : null;
  } catch {
    return null;
  }
}
/** The browser states (`<base>/<key>`, directories themselves) of a base. */
function browserStates(base: string, destination: string): BrowserState[] {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return [];
  }
  return names
    .filter((name) => BROWSER_KEY.test(name) && isRealDirectory(path.join(base, name)))
    .sort()
    .map((key) => ({ key, directory: path.join(base, key), destination: path.join(destination, key), origin: bindingOrigin(path.join(base, key)) }));
}
const isEmptyDirectory = (directory: string) => {
  try {
    return isRealDirectory(directory) && readdirSync(directory).length === 0;
  } catch {
    return false;
  }
};

/** The move of the browser's base in `direction`, or null when there is
 * nothing to move. Reads only; throws MachineRefusal. Every state of the base
 * moves, leftovers of servers that are gone too: a link at the earlier path
 * leads every release, those from before the current names included, to them. */
export function planBrowsers(direction: Direction): BrowserPlan | null {
  const given = EARLIER_BROWSER_BASE(), currentGiven = BROWSER_BASE();
  let earlier: string, current: string;
  try {
    earlier = path.join(canonicalPath(path.dirname(given)), path.basename(given));
    current = realPathOrNull(currentGiven) ?? path.join(canonicalPath(path.dirname(currentGiven)), path.basename(currentGiven));
  } catch (error) {
    throw new MachineRefusal(`The browser's bases ${given} and ${currentGiven} can't be resolved (${errorCode(error) ?? error}).`);
  }
  const notes: string[] = [];
  const link = besideBase(earlier, "link"), old = besideBase(earlier, "old"), unlinked = besideBase(earlier, "unlinked");
  const leadsHere = (entry: string) => isLink(entry) && linkTarget(entry) === current;
  const plan = (method: BrowserPlan["method"], states: BrowserState[], entries: string[] = []): BrowserPlan => ({ direction, earlier, current, method, states, entries, notes });
  let stat;
  try {
    stat = lstatSync(earlier);
  } catch {
    stat = null;
  }
  if (direction === "forward") {
    if (!stat) return leadsHere(link) && isRealDirectory(current) ? plan("finish", []) : null;
    if (stat.isSymbolicLink()) {
      if (realPathOrNull(earlier) === current) return isEmptyDirectory(old) ? plan("finish", []) : null;
      notes.push(`${tilde(earlier)} is a link to ${linkTarget(earlier)}: no browser state is moved from it`);
      return null;
    }
    if (!stat.isDirectory()) {
      notes.push(`${tilde(earlier)} is not a directory: no browser state is moved from it`);
      return null;
    }
    if (occupied(link) && !leadsHere(link)) throw new MachineRefusal(`${link} is in the way of the link the move leaves at ${earlier}: remove it, and run the move again.`);
    if (occupied(old) && !isEmptyDirectory(old)) throw new MachineRefusal(`${old} is in the way of the move of ${earlier}: look at it, and remove it if nothing of the browser's is in it.`);
    const entries = readdirSync(earlier).sort();
    if (!entries.length) {
      if (isRealDirectory(current)) return plan("finish", []);
      notes.push(`${tilde(earlier)} is empty: nothing of a browser is moved from it`);
      return null;
    }
    const states = browserStates(earlier, current);
    let method: BrowserPlan["method"] = "rename";
    if (occupied(current)) {
      if (!isRealDirectory(current)) throw new MachineRefusal(`${current}, where the browser's state goes, is not a directory.`);
      method = "entries";
      for (const name of entries) {
        const there = path.join(current, name);
        if (!occupied(there) || name === ".DS_Store") continue;
        throw new MachineRefusal(
          BROWSER_KEY.test(name)
            ? `The browser for ${bindingOrigin(path.join(earlier, name)) ?? `the state ${name}`} has state in two places, ${path.join(earlier, name)} and ${there}. Either may hold its Chrome profile with your sign-ins, so neither is moved: move the one you don't keep out of the way (or remove it), and run the move again.`
            : `${path.join(earlier, name)} and ${there} both exist, and the move puts neither over the other: take one of them out of the way, and run the move again.`,
        );
      }
    }
    const others = entries.filter((name) => !states.some((state) => state.key === name) && name !== ".DS_Store");
    if (others.length) notes.push(`${others.map((name) => tilde(path.join(earlier, name))).join(", ")} ${others.length === 1 ? "is no browser state, and moves" : "are no browser states, and move"} with the base`);
    if (!writable(path.dirname(earlier)) || (method === "rename" ? !writable(nearestDirectory(current)) : !writable(current) || !writable(earlier)))
      throw new MachineRefusal(`You may not change ${earlier} or ${current}, between which the browser's state moves.`);
    if (deviceOf(earlier) !== deviceOf(current))
      throw new MachineRefusal(`${current} is on another file system than ${earlier}: a move only renames, so that Chrome's profiles keep every file as it is. Move the browser's state by other means.`);
    return plan(method, states, entries);
  }
  // Back: the earlier path is the link a forward move left, or a run that
  // stopped set it aside.
  if (stat?.isSymbolicLink() && realPathOrNull(earlier) === current && isRealDirectory(current)) {
    if (occupied(unlinked)) throw new MachineRefusal(`${unlinked} is in the way of the move back of ${earlier}: remove it, and run the move again.`);
    if (!writable(path.dirname(earlier)) || !writable(path.dirname(current))) throw new MachineRefusal(`You may not change ${path.dirname(earlier)} or ${path.dirname(current)}, between which the browser's state moves back.`);
    return plan("rename", browserStates(current, earlier));
  }
  if (isLink(unlinked) && linkTarget(unlinked) === current && (isRealDirectory(current) || isRealDirectory(earlier))) return plan("finish", isRealDirectory(current) ? browserStates(current, earlier) : []);
  return null;
}

/** What of a browser state runs (`browserStateBusy`): why it may not move,
 * and the Chrome main processes that have one of its profiles open, which
 * the browser's Ctrl+C leaves running. */
export type BrowserBusy = { reasons: string[]; chromes: number[] };

/** Why a browser state may not move now: its client, its launcher, a Chrome
 * on its profiles, or another process that works in it. A Chrome's helpers
 * (`--type=…`, its crash handler) quit with it, so they are named only when
 * no Chrome main process is. Empty when nothing of it runs. */
export function browserStateBusy(directory: string, processes: MachineProcess[]): BrowserBusy {
  const reasons: string[] = [];
  const sessions = sessionDirectories(directory);
  const locks = [path.join("cli-updates", "launcher.json"), "run.lock", ...sessions.map((session) => path.join("sessions", session, "run.lock"))];
  for (const relative of locks) {
    const holder = lockHolder(path.join(directory, relative));
    if (holder) reasons.push(holder.move ? `a move of it runs (PID ${holder.pid}, ${relative})` : `its ${relative.endsWith("launcher.json") ? "launcher" : "client"} runs (PID ${holder.pid}, ${relative})`);
  }
  const chromes = new Map<number, string>();
  for (const profile of ["chrome-profile", ...sessions.map((session) => path.join("sessions", session, "chrome-profile"))]) {
    const full = path.join(directory, profile);
    for (const entry of processes) if (chromeOn(entry, full) === "main" && !chromes.has(entry.pid)) chromes.set(entry.pid, profile);
    const owner = profileLockOwner(full, processes);
    if (owner?.chrome !== undefined) {
      if (!chromes.has(owner.chrome)) chromes.set(owner.chrome, profile);
    } else if (owner) reasons.push(`${owner.who} holds its Chrome profile (${profile}/SingletonLock)${owner.hint ? `: ${owner.hint}` : ""}`);
  }
  for (const [pid, profile] of chromes) reasons.push(`Chrome (PID ${pid}) has its profile open (${profile})`);
  for (const entry of processesWorkingIn(directory, processes)) {
    if (chromes.has(entry.pid) || (chromes.size && isChromeHelper(entry))) continue;
    reasons.push(`a process works in it: ${describeProcess(entry, directory)}`);
  }
  return { reasons: [...new Set(reasons)], chromes: [...chromes.keys()] };
}
function sessionDirectories(directory: string): string[] {
  try {
    return readdirSync(path.join(directory, "sessions"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
/** A process of Chrome's own that quits with its main process: a helper
 * (`--type=renderer`, `gpu-process`, …) or its crash handler. */
const isChromeHelper = (entry: MachineProcess) => entry.command.includes(" --type=") || /(?:^|[\\/])chrome_crashpad_handler(?:\s|$)/.test(entry.command);
/** Whether a process is Chrome on the profile `profile`, by its command line
 * (`--user-data-dir=<profile>`, at the path given or its real path): its main
 * process, which quitting Chrome ends, or one of its helpers. */
function chromeOn(entry: MachineProcess, profile: string): "main" | "helper" | null {
  const places = [...new Set([profile, realPathOrNull(profile) ?? profile])];
  const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!places.some((place) => new RegExp(`--user-data-dir=${escaped(place)}(?=$|\\s|["'])`).test(entry.command))) return null;
  return isChromeHelper(entry) ? "helper" : "main";
}
/** Who holds a Chrome profile, by its `SingletonLock` link (`<host>-<pid>`):
 * a lock of another host holds it (Chrome there may still use it), and one of
 * this host while its process runs: `chrome` when that is Chrome on the
 * profile (its main process). Null when it is free. */
function profileLockOwner(profile: string, processes: MachineProcess[]): { who: string; hint?: string; chrome?: number } | null {
  const lock = path.join(profile, "SingletonLock");
  if (!isLink(lock) && !occupied(lock)) return null;
  const target = linkTarget(lock);
  const match = target ? /^(.*)-(\d+)$/.exec(target) : null;
  if (!match) return { who: `a lock this move can't read${target ? ` (${target})` : ""}`, hint: "remove it if no Chrome uses the profile" };
  const host = match[1]!, pid = Number(match[2]);
  const here = [os.hostname(), os.hostname().replace(/\.local$/, "")];
  if (process.platform === "linux" && !here.includes(host)) return { who: `Chrome on another host, ${host} (PID ${pid})`, hint: "remove the lock if no Chrome runs there any more" };
  const running = processes.find((entry) => entry.pid === pid);
  if (!running) return null;
  if (chromeOn(running, profile) === "main") return { who: `Chrome (PID ${pid})`, chrome: pid };
  // On Linux only a Chrome on this profile counts: a reused PID is another process.
  if (process.platform === "linux") return null;
  return { who: `the process its lock names (PID ${pid}: ${shownCommand(running.command)})`, hint: `if that is no Chrome on this profile, the lock is stale: remove it (rm ${shellWord(lock)})` };
}

/** Moves the browser's base as planned, by renames that leave nothing at the
 * earlier path for longer than one rename (two while a move back puts the
 * base there again). `onStarted` is called once a state moved. */
export function moveBrowsers(plan: BrowserPlan, onStarted: () => void): string[] {
  const { earlier, current } = plan;
  const link = besideBase(earlier, "link"), old = besideBase(earlier, "old"), unlinked = besideBase(earlier, "unlinked");
  const leadsHere = (entry: string) => isLink(entry) && linkTarget(entry) === current;
  const done: string[] = [];
  /** The link at the earlier path, made beside it first, in place of the emptied earlier base. */
  const linkInPlace = () => {
    if (isRealDirectory(earlier)) {
      if (!occupied(link)) symlinkSync(current, link);
      renameSync(earlier, old);
      try {
        renameSync(link, earlier);
      } catch (error) {
        try {
          renameSync(old, earlier);
        } catch {
          // Named by the next run, which finds the emptied base set aside.
        }
        throw error;
      }
    } else if (!occupied(earlier) && leadsHere(link)) renameSync(link, earlier);
    if (isEmptyDirectory(old)) rmdirSync(old);
  };
  if (plan.direction === "forward") {
    if (plan.method === "rename" && isRealDirectory(earlier)) {
      privateDirectory(path.dirname(current));
      if (!occupied(link)) symlinkSync(current, link);
      try {
        renameSync(earlier, current);
      } catch (error) {
        try {
          unlinkSync(link);
        } catch {
          // The link beside the earlier base is the move's own.
        }
        throw error;
      }
      onStarted();
      try {
        renameSync(link, earlier);
      } catch (error) {
        // Nothing is at the earlier path: the base goes back there, if it can.
        try {
          renameSync(current, earlier);
        } catch {
          // Named by the next run.
        }
        throw error;
      }
      done.push(`${tilde(earlier)} → ${tilde(current)}, with a link at ${tilde(earlier)}`);
    } else {
      if (plan.method === "entries") {
        if (!occupied(link)) symlinkSync(current, link);
        for (const name of plan.entries) {
          const entry = path.join(earlier, name), there = path.join(current, name);
          if (!occupied(entry)) continue;
          if (name === ".DS_Store" && occupied(there)) unlinkSync(entry);
          else {
            renameSync(entry, there);
            onStarted();
          }
        }
      }
      linkInPlace();
      done.push(`${plan.states.length === 1 ? "1 state" : `${plan.states.length} states`} of ${tilde(earlier)} → ${tilde(current)}, with a link at ${tilde(earlier)}`);
    }
  } else {
    if (leadsHere(earlier)) {
      renameSync(earlier, unlinked);
      try {
        renameSync(current, earlier);
      } catch (error) {
        try {
          renameSync(unlinked, earlier);
        } catch {
          // Named by the next run, which finds the link set aside.
        }
        throw error;
      }
      onStarted();
    } else if (!occupied(earlier) && leadsHere(unlinked) && isRealDirectory(current)) {
      renameSync(current, earlier);
      onStarted();
    }
    if (leadsHere(unlinked) && isRealDirectory(earlier)) unlinkSync(unlinked);
    done.push(`${tilde(current)} → ${tilde(earlier)}, its link gone`);
  }
  syncDirectory(path.dirname(earlier));
  if (path.dirname(current) !== path.dirname(earlier) && isRealDirectory(path.dirname(current))) syncDirectory(path.dirname(current));
  return done;
}

// ---------------------------------------------------------------------------
// The releases the sign-in's move would strand

/** The file of a browser release that knows the current names, relative to
 * its directory in the update store: the browser's own marker
 * (`BROWSER_STATE_MARKER`, the browser's state-paths.ts). */
export const BROWSER_MARKER = path.join("node_modules", "@ricsam", "r5d-browser", "dist", "mjs", "state-paths.mjs");

/** A state the move refuses, as it lists it: the state (`what`), why
 * (`why`), and each way out, one per line. */
export type StateRefusal = { what: string; why: string; ways: string[] };
export const formatStateRefusal = (refusal: StateRefusal) => `${refusal.what}: ${refusal.why}.${refusal.ways.map((way) => `\n    ${way}`).join("")}`;
/** Where a leftover state of `container` (a worker root, a browser's base) is
 * set aside: beside it, `<container>-aside-<the key's first 8 digits>`. */
export const asidePath = (container: string, key: string) => path.join(path.dirname(container), `${path.basename(container)}-aside-${key.slice(0, 8)}`);

/** The first release every build of which knows the current names and
 * moves (`~/.local/share/otti`, `~/.config/otti`, `~/.local/share/otti-browser`,
 * `move`): some builds of the release before it know them too, but not all. */
const FIRST_RELEASE_WITH_CURRENT_NAMES = [0, 0, 198] as const;
/** Whether the release `version` (`0.0.198-prod.…`, `0.0.198-rev.…`) is one
 * every build of which knows the current names and moves; false where its
 * version alone can't tell. */
export function releaseKnowsCurrentNames(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+]|$)/.exec(version);
  if (!match) return false;
  for (let index = 0; index < 3; index++) {
    const part = Number(match[index + 1]), floor = FIRST_RELEASE_WITH_CURRENT_NAMES[index]!;
    if (part !== floor) return part > floor;
  }
  return true;
}
/** Whether a launcher's own release, `launcherVersion` (a state's
 * `bootstrap.json`), is known to know the current names and moves: by its
 * version, as this release (`version`), or as the release of a launcher
 * installed on this machine that has the marker files (`known`). */
export function launcherReleaseKnown(launcherVersion: string | null, version: string, known: string[]): boolean {
  return launcherVersion !== null && (releaseKnowsCurrentNames(launcherVersion) || [version, ...known].some((release) => sameClientReleaseVersion(launcherVersion, release)));
}

/**
 * Why the sign-in may not move to `~/.config/otti` while `state` is there:
 * the release its launcher would start reads only the earlier file (a
 * release from before the current names: `marker` is missing from its
 * directory in the update store), so after the move it would find no
 * sign-in, and never hear of a newer release. With no update selected, the
 * launcher starts its own release, the one `bootstrap.json` names: known when
 * that is one every build of which knows the current names, this release
 * (`version`), or that of a launcher installed on this machine that knows
 * them (`known`; `launcherReleaseKnown`). Null when the release knows them.
 * Reads only.
 */
export function signInReleaseRefusal(input: { client: "worker" | "browser"; state: string; what: string; aside: string; marker: string; version: string; known: string[]; notes: string[] }): StateRefusal | null {
  const { client, state, what, version } = input;
  const signIn = tilde(newClientConfigPath()), earlier = tilde(path.join(EARLIER_SIGN_IN_DIRECTORY(), "config.json"));
  const aside = `If it is a leftover, of a server that is gone or a ${client} you no longer use, set it aside: mv ${shellWord(state)} ${shellWord(input.aside)}`;
  const update = `If that ${client} is still in use, start it with automatic updates on until it runs this release (${version}) or a later one (its server chooses the release it updates to), stop it, then move.`;
  let selected: ReturnType<typeof selectedClientRelease>;
  try {
    selected = selectedClientRelease(state);
  } catch (error) {
    return { what, why: `its update store can't be read (${error instanceof Error ? error.message : String(error)}), so the move can't tell which release its launcher starts`, ways: [aside] };
  }
  if (selected.selected === "release") {
    if (!selected.installed)
      return { what, why: `its updates select ${selected.release.version}, which is not installed there (${tilde(selected.directory)})`, ways: [`If that ${client} is still in use, start it once, so that it installs that release again or replaces it, and stop it.`, aside] };
    if (existsSync(path.join(selected.directory, input.marker))) return null;
    return { what, why: `its updates selected ${selected.release.version}, a release that reads the sign-in only at ${earlier}: started after the move, it would find none`, ways: [update, aside] };
  }
  if (selected.enabled === false) {
    input.notes.push(`${what} has automatic updates off and no release selected: its launcher starts its own release, which must read the sign-in at ${signIn}, where it moves`);
    return null;
  }
  const launcherVersion = selected.version;
  if (launcherReleaseKnown(launcherVersion, version, input.known)) return null;
  return {
    what,
    why: `no update is selected yet, so its launcher starts its own release${launcherVersion ? ` (${launcherVersion})` : ""}, and the move can't tell whether that one reads the sign-in at ${signIn}, where it moves`,
    ways: [update, aside],
  };
}

/** The browser states of this machine, in the earlier base and in the
 * current one, each once (the earlier base may be a link to the current one). */
export function machineBrowserStates(): { key: string; directory: string; base: string; origin: string | null }[] {
  const found = new Map<string, { key: string; directory: string; base: string; origin: string | null }>();
  for (const base of [EARLIER_BROWSER_BASE(), BROWSER_BASE()]) {
    if (!isRealDirectory(base)) continue;
    for (const state of browserStates(base, base)) {
      const real = realPathOrNull(state.directory) ?? state.directory;
      if (!found.has(real)) found.set(real, { key: state.key, directory: state.directory, base, origin: state.origin });
    }
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Locks

/** A lock of a client's process while the process it names runs: the check
 * they make themselves (`lockProcessRunning`). `move` when a move holds it. */
export type Holder = { pid: number; move: boolean };
export function lockHolder(file: string): Holder | null {
  let owner: (Partial<LockProcess> & { move?: unknown }) | null;
  try {
    owner = JSON.parse(readFileSync(file, "utf8")) as Partial<LockProcess> & { move?: unknown };
  } catch {
    // Missing, or unreadable as a start finds a half-written one: stale.
    return null;
  }
  return owner && Number.isSafeInteger(owner.pid) && owner.pid! > 0 && lockProcessRunning(owner as LockProcess) ? { pid: owner.pid!, move: !!owner.move } : null;
}

/** The locks a move takes in a state it moves, so that no launcher, life
 * vest or client of any release starts on it meanwhile, and a second move
 * finds them taken. Each names this process with the move; one a move that
 * stopped left is stale once it exits. `extra` completes a lock whose owner
 * reads more than the process (a browser's run lock names its profile). */
export type MoveLock = { file: string; extra?: Record<string, unknown> };
export class MoveLocks {
  /** Each lock taken, by every path it may be at once its state moved. */
  private readonly taken: string[][] = [];
  constructor(private readonly move: { from: string; to: string }) {}
  take(label: string, locks: MoveLock[], elsewhere: (file: string) => string[] = () => []) {
    const ours = currentLockProcess();
    for (const lock of locks) {
      mkdirSync(path.dirname(lock.file), { recursive: true, mode: 0o700 });
      const holder = lockHolder(lock.file);
      if (holder) throw new MachineRefusal(`${label}: ${holder.move ? "another move of it" : "a process"} holds ${lock.file} (PID ${holder.pid}).`);
      if (occupied(lock.file)) unlinkSync(lock.file);
      let fd: number;
      try {
        fd = openSync(lock.file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        if (errorCode(error) === "EEXIST") throw new MachineRefusal(`${label}: another process took ${lock.file} as the move took it: a launcher, a client or another move started meanwhile.`);
        throw error;
      }
      try {
        writeFileSync(fd, JSON.stringify({ ...ours, ...lock.extra, move: this.move }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.taken.push([lock.file, ...elsewhere(lock.file)]);
    }
  }
  /** Gives up every lock this move took, wherever its state went. */
  release() {
    const ours = currentLockProcess();
    for (const candidates of this.taken.splice(0))
      for (const file of candidates)
        try {
          const owner = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; startTime?: unknown; move?: unknown };
          if (owner.pid === ours.pid && owner.startTime === ours.startTime && owner.move) unlinkSync(file);
        } catch {
          // Not there: the state is at another of its places.
        }
  }
}

/** The locks a move takes in a browser state: its launcher's, and its run
 * lock, which a browser started with automatic updates off takes instead. */
export function browserMoveLocks(directory: string): MoveLock[] {
  return [
    { file: path.join(directory, "cli-updates", "launcher.json") },
    { file: path.join(directory, "run.lock"), extra: { profilePath: path.join(directory, "chrome-profile"), token: `move-${randomBytes(12).toString("hex")}`, createdAt: new Date().toISOString() } },
  ];
}

// ---------------------------------------------------------------------------
// The machine's processes

/** A process of this user: its command line, its arguments when the system
 * gives them apart (Linux), its working directory (Linux) and its parent. */
export type MachineProcess = { pid: number; ppid: number; command: string; args: string[] | null; cwd: string };

/** This user's processes, but this one and those that started it (its
 * launcher, npx, a shell): on Linux from /proc, on macOS from `ps`. */
export function machineProcesses(): MachineProcess[] {
  const all = new Map<number, MachineProcess>();
  if (process.platform === "linux") {
    const uid = process.getuid?.();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        if (statSync(`/proc/${name}`).uid !== uid) continue;
        const stat = parseProcStat(readFileSync(`/proc/${name}/stat`, "utf8"));
        const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter((arg, index, list) => arg || index < list.length - 1);
        let cwd = "";
        try {
          cwd = readlinkSync(`/proc/${name}/cwd`);
        } catch {
          // Not ours to read.
        }
        all.set(Number(name), { pid: Number(name), ppid: stat?.ppid ?? 0, command: args.join(" ").trim(), args, cwd });
      } catch {
        // Exited while listed.
      }
    }
  } else if (process.platform === "darwin") {
    const ps = spawnSync("/bin/ps", ["-A", "-ww", "-o", "pid=,ppid=,uid=,command="], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
    for (const line of (ps.stdout ?? "").split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (match && Number(match[3]) === process.getuid?.()) all.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), command: match[4]!, args: null, cwd: "" });
    }
  }
  const skip = new Set<number>([process.pid]);
  for (let pid = process.ppid; pid > 1 && !skip.has(pid); pid = all.get(pid)?.ppid ?? 0) skip.add(pid);
  return [...all.values()].filter((entry) => !skip.has(entry.pid));
}

/** A command line as the move prints it: credentials a person may have
 * passed on it (`--token`, `--api-key`, an enrollment or pairing token, a
 * token-shaped word) are left out, and it is cut at 200 characters. */
export function shownCommand(command: string): string {
  return command
    .replace(/(--(?:token|api-key|enroll|pair)(?:=|\s+))\S+/g, "$1…")
    .replace(/\b(?:r5d|r5da|r5dm|r5de|r5dp|otti)_[A-Za-z0-9_.-]{16,}/g, "[credential]")
    .replace(/\br5da1\.[A-Za-z0-9_.-]{16,}/g, "[credential]")
    .slice(0, 200);
}

/** Processes whose command line names `directory`, or whose working
 * directory is in it. */
export function processesWorkingIn(directory: string, processes: MachineProcess[]): MachineProcess[] {
  const real = realPathOrNull(directory);
  const places = [...new Set([directory, ...(real ? [real] : [])])];
  const names = (value: string) => places.some((place) => value === place || value.includes(place + path.sep) || value.includes(`${place} `) || value.endsWith(place));
  return processes.filter((entry) => places.some((place) => within(entry.cwd, place)) || names(entry.command));
}
/** A process as the move names it: its PID, its working directory when that
 * is in `directory`, and its command line (`shownCommand`). */
function describeProcess(entry: MachineProcess, directory: string): string {
  const real = realPathOrNull(directory);
  const inside = [directory, ...(real ? [real] : [])].some((place) => within(entry.cwd, place));
  return `PID ${entry.pid}${inside ? ` (working directory ${entry.cwd})` : ""}: ${shownCommand(entry.command)}`;
}
/** Processes whose command line names `directory`, or whose working
 * directory is in it, as the move names them. */
export function processesIn(directory: string, processes: MachineProcess[]): string[] {
  return processesWorkingIn(directory, processes).map((entry) => describeProcess(entry, directory));
}

/** The commands of the clients, as their launchers and processes name them. */
const CLIENT_COMMANDS = new Set(["otti-worker", "r5d-worker", "otti-browser", "r5d-browser", "otti", "r5dctl"]);
/** A client's own files: its packages, front doors and the worker's bundled CLI. */
const CLIENT_FILES = /[\\/](?:@ricsam[\\/](?:r5d-worker|r5d-browser|r5dctl)|@octomerge[\\/](?:otti-worker|otti-browser|otti))[\\/]|[\\/]internal-r5dctl\.cjs(?:\s|$)|[\\/](?:Octomerge|Otti Desktop)\.app[\\/]|[\\/]otti-desktop(?:\s|$)/;
/** What runs a client's command file: its first line names Node, or Bun runs it. */
const SCRIPT_RUNNER = /^(?:node|nodejs|bun)(?:[0-9.]*)?$/;

/** Whether a process is a client of the machine: otti, a worker, a browser
 * (their launchers, life vests, keepers and terminal helpers), the desktop app.
 * A client's command counts as the program itself, or as the script Node or
 * Bun runs, never as any other argument (an editor's file named `otti`). */
export function isClientProcess(entry: MachineProcess): boolean {
  if (CLIENT_FILES.test(entry.command)) return true;
  const [program, script] = entry.args ?? entry.command.split(" ");
  if (program && CLIENT_COMMANDS.has(path.basename(program))) return true;
  return !!program && !!script && SCRIPT_RUNNER.test(path.basename(program)) && CLIENT_COMMANDS.has(path.basename(script));
}

/** The clients of this machine that run: the sign-in and the states must not
 * move under them. */
export function runningClients(processes: MachineProcess[]): string[] {
  return processes.filter(isClientProcess).map((entry) => `PID ${entry.pid}: ${shownCommand(entry.command)}`);
}

// ---------------------------------------------------------------------------
// Installed launchers

export type InstalledLauncher = {
  client: "worker" | "browser";
  /** The command, as PATH or a service names it. */
  command: string;
  /** Where it was found: PATH, or the service file that names it. */
  source: string;
  /** The working package it starts, and its version. */
  packageDirectory: string;
  version: string | null;
  /** Whether that release knows these paths (its marker file). */
  current: boolean;
  /** Whether that release follows the links a merge leaves (a worker's: its
   * marker file of merges), which a start with the old root meets. */
  followsMerges: boolean;
  /** Who installed it, when its place says: Bun's global install or npm's. */
  installer: "bun" | "npm" | null;
};

/** The packages of a launcher, by its client: the front door and the working package. */
const LAUNCHER_PACKAGES = {
  worker: { frontDoor: "@octomerge/otti-worker", working: "@ricsam/r5d-worker", commands: ["otti-worker", "r5d-worker"], marker: path.join("dist", "mjs", "personal", "state-move.mjs") },
  browser: { frontDoor: "@octomerge/otti-browser", working: "@ricsam/r5d-browser", commands: ["otti-browser", "r5d-browser"], marker: path.join("dist", "mjs", "state-paths.mjs") },
} as const;

function readPackage(directory: string): { name: string; version: string | null } | null {
  try {
    const value = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return typeof value.name === "string" ? { name: value.name, version: typeof value.version === "string" ? value.version : null } : null;
  } catch {
    return null;
  }
}

/** The client package a command's file belongs to: the nearest directory above it whose package.json names a launcher's
 * package, or the package's own directory where that package.json is its build output's (`dist/mjs/package.json`,
 * which names the package too): the marker files are relative to the package's directory. */
function launcherPackage(file: string): { client: "worker" | "browser"; directory: string; name: string } | null {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return null;
  }
  let found = null as { client: "worker" | "browser"; directory: string; name: string } | null;
  for (let directory = path.dirname(real), depth = 0, above = 0; depth < 8 && above <= 2; directory = path.dirname(directory), depth++) {
    const pkg = readPackage(directory);
    if (found) {
      above++;
      if (pkg?.name === found.name) found = { client: found.client, name: found.name, directory };
    } else if (pkg)
      for (const client of ["worker", "browser"] as const)
        if (pkg.name === LAUNCHER_PACKAGES[client].frontDoor || pkg.name === LAUNCHER_PACKAGES[client].working) found = { client, directory, name: pkg.name };
    if (path.dirname(directory) === directory) break;
  }
  return found;
}

/** Where Node finds `name` from `directory`: `node_modules/<name>` in it or
 * in a directory above it. */
function resolvePackage(directory: string, name: string): string | null {
  for (let current = directory; ; current = path.dirname(current)) {
    if (path.basename(current) !== "node_modules") {
      const candidate = path.join(current, "node_modules", ...name.split("/"));
      if (readPackage(candidate)?.name === name) return candidate;
    }
    if (path.dirname(current) === current) return null;
  }
}

function describeLauncher(command: string, source: string): InstalledLauncher | null {
  const found = launcherPackage(command);
  if (!found) return null;
  const packages = LAUNCHER_PACKAGES[found.client];
  const working = found.name === packages.working ? found.directory : resolvePackage(found.directory, packages.working);
  if (!working) return null;
  // A checkout runs its sources: it is as current as they are.
  const checkout = !existsSync(path.join(working, "dist")) && existsSync(path.join(working, "src"));
  const normalized = working.split(path.sep).join("/");
  return {
    client: found.client,
    command,
    source,
    packageDirectory: working,
    version: readPackage(working)?.version ?? null,
    current: checkout || existsSync(path.join(working, packages.marker)),
    followsMerges: found.client !== "worker" || checkout || existsSync(path.join(working, path.relative(path.join("node_modules", ...packages.working.split("/")), MERGE_LINK_MARKER))),
    installer: /\/\.bun\/install\/global\//.test(normalized) || (process.env.BUN_INSTALL && normalized.startsWith(`${process.env.BUN_INSTALL.split(path.sep).join("/")}/install/global/`)) ? "bun" : /\/lib\/node_modules\//.test(normalized) ? "npm" : null,
  };
}

/** The service files of this machine that start this user's processes:
 * systemd's units and their drop-ins (`*.conf`) in this user's own directory,
 * and in the system's when they name this user (`User=`) or this user is root;
 * launchd's agents, and its daemons that name this user (`UserName`). */
export function serviceFiles(): { file: string; own: boolean }[] {
  const home = os.homedir();
  const user = userName(), uid = process.getuid?.();
  const entries = (directory: string) => {
    try {
      return readdirSync(directory, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const text = (file: string) => {
    try {
      return statSync(file).size > 1024 * 1024 ? "" : readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  const files: { file: string; own: boolean }[] = [];
  if (process.platform === "darwin") {
    for (const place of [path.join(home, "Library", "LaunchAgents"), "/Library/LaunchAgents", "/Library/LaunchDaemons"])
      for (const entry of entries(place)) {
        if (!entry.isFile() || !entry.name.endsWith(".plist")) continue;
        const file = path.join(place, entry.name);
        const daemon = place === "/Library/LaunchDaemons";
        files.push({ file, own: !daemon || (user !== null && new RegExp(`<key>UserName</key>\\s*<string>${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</string>`).test(text(file))) });
      }
    return files.sort((a, b) => (a.file < b.file ? -1 : 1));
  }
  const SYSTEMD_UNIT = /\.(?:service|socket|mount|automount|swap|target|path|timer|slice|scope)$/;
  for (const place of ["/etc/systemd/system", "/run/systemd/system", path.join(home, ".config", "systemd", "user")]) {
    const userPlace = place.startsWith(home);
    const units = new Map<string, string[]>();
    for (const entry of entries(place)) {
      const file = path.join(place, entry.name);
      if (entry.isFile() && SYSTEMD_UNIT.test(entry.name)) units.set(entry.name, [...(units.get(entry.name) ?? []), file]);
      else if (entry.isDirectory() && entry.name.endsWith(".d") && SYSTEMD_UNIT.test(entry.name.slice(0, -2)))
        for (const inner of entries(file))
          if (inner.isFile() && inner.name.endsWith(".conf")) units.set(entry.name.slice(0, -2), [...(units.get(entry.name.slice(0, -2)) ?? []), path.join(file, inner.name)]);
    }
    for (const unitFiles of units.values()) {
      const all = unitFiles.map(text).join("\n");
      const named = /^\s*User\s*=\s*(\S+)\s*$/m.exec(all)?.[1];
      const own = userPlace || (named !== undefined ? (user !== null && named === user) || named === String(uid) : uid === 0);
      for (const file of unitFiles) files.push({ file, own });
    }
  }
  return files.sort((a, b) => (a.file < b.file ? -1 : 1));
}

/** The commands a service file starts that may be a client's launcher: an
 * absolute path (systemd's `%h` for the home directory) whose name is a
 * client's command or that lies in a client's package. */
function serviceCommands(file: string): string[] {
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const home = os.homedir();
  const found = new Set<string>();
  for (const raw of content.split(/[\s"'<>=;]+/)) {
    const word = raw.replace(/^%h(?=\/)/, home).replace(/^~(?=\/)/, home);
    if (!path.isAbsolute(word)) continue;
    const name = path.basename(word);
    if (CLIENT_COMMANDS.has(name) || /[\\/](?:@ricsam[\\/](?:r5d-worker|r5d-browser)|@octomerge[\\/](?:otti-worker|otti-browser))[\\/]/.test(word)) found.add(word);
  }
  return [...found];
}

/** The worker and browser launchers installed on this machine for this user:
 * the commands PATH runs, and those this user's services start. Each command
 * counts on its own, also when two share a working package (`otti-worker` of
 * a front door and `r5d-worker` of an install of the working package itself,
 * in one global node_modules): reinstalling the front doors updates only one
 * of them. */
export function installedLaunchers(env: Record<string, string | undefined> = process.env): { launchers: InstalledLauncher[]; notes: string[] } {
  const launchers = new Map<string, InstalledLauncher>();
  const notes: string[] = [];
  const add = (launcher: InstalledLauncher | null) => {
    if (launcher && !launchers.has(`${launcher.command}\0${launcher.source}`)) launchers.set(`${launcher.command}\0${launcher.source}`, launcher);
  };
  for (const client of ["worker", "browser"] as const)
    for (const command of LAUNCHER_PACKAGES[client].commands) {
      const found = findExecutable(command, searchPathOf(env), env);
      if (found) add(describeLauncher(found, "PATH"));
    }
  for (const { file, own } of serviceFiles()) {
    if (!own) continue;
    for (const command of serviceCommands(file)) {
      const launcher = describeLauncher(command, file);
      if (launcher) add(launcher);
      else if (!existsSync(command)) notes.push(`${file} names ${command}, which is not there`);
    }
    let content = "";
    try {
      content = readFileSync(file, "utf8");
    } catch {
      // Unreadable: nothing to say about it.
    }
    for (const spec of content.match(/(?:@octomerge\/otti-(?:worker|browser)|@ricsam\/r5d-(?:worker|browser))@[0-9A-Za-z.+-]+/g) ?? [])
      notes.push(`${file} runs ${spec} with npx or bunx: make sure that release knows these paths, as this one does`);
  }
  return { launchers: [...launchers.values()], notes: [...new Set(notes)] };
}

/** A command's name without the extension Windows gives it. */
const commandName = (command: string) => path.basename(command).replace(/\.(?:cmd|exe|bat|ps1)$/i, "");

/** The command of each client's front door. */
const FRONT_DOOR_COMMANDS = { worker: "otti-worker", browser: "otti-browser" } as const;

/** Whether a launcher is a working package's own command on PATH
 * (`r5d-worker`, `r5d-browser`), which an install of that package itself put
 * there. */
const ownCommandOnPath = (launcher: InstalledLauncher) => launcher.source === "PATH" && /^r5d-(?:worker|browser)$/.test(commandName(launcher.command));

/** The command that removes the install a working package's own command comes from. */
const removalCommand = (launcher: InstalledLauncher) => {
  const name = LAUNCHER_PACKAGES[launcher.client].working;
  return launcher.installer === "npm" ? `npm uninstall -g ${name}` : `bun remove --global ${name}`;
};

/** Of the launchers a move checks, those from before these paths: the ones it
 * waits for (`blocking`), and the ones it only names (`leftovers`): a working
 * package's own command on PATH (`r5d-worker`, `r5d-browser`) while its
 * client's front door on PATH knows the paths. What sets a client up starts
 * the front door (Settings' commands; the macOS VM's worker window, which
 * prefers it), and reinstalling the front doors leaves that command at its
 * release, so it runs only when someone types it. A service that names it is
 * a launcher of its own, and waits. */
export function outdatedLaunchers(launchers: InstalledLauncher[], isCurrent: (launcher: InstalledLauncher) => boolean = (launcher) => launcher.current): { blocking: InstalledLauncher[]; leftovers: InstalledLauncher[] } {
  const frontDoorCurrent = (client: InstalledLauncher["client"]) =>
    launchers.some((launcher) => launcher.client === client && launcher.source === "PATH" && commandName(launcher.command) === FRONT_DOOR_COMMANDS[client] && isCurrent(launcher));
  const outdated = launchers.filter((launcher) => !isCurrent(launcher));
  const leftovers = outdated.filter((launcher) => ownCommandOnPath(launcher) && frontDoorCurrent(launcher.client));
  return { blocking: outdated.filter((launcher) => !leftovers.includes(launcher)), leftovers };
}

/** What a move says about a leftover launcher (`outdatedLaunchers`). */
export function leftoverLauncherNote(launcher: InstalledLauncher): string {
  const own = commandName(launcher.command);
  return launcher.current
    ? `${launcher.command} is ${LAUNCHER_PACKAGES[launcher.client].working} ${launcher.version ?? "(version unknown)"}, from a release that doesn't follow the links a merge leaves. ${FRONT_DOOR_COMMANDS[launcher.client]} follows them, and it is what a ${launcher.client} is set up to start, but ${own} started by hand with --root <the old root>, the root the merge emptied, would stop at them. Remove it when nothing starts it any more: ${removalCommand(launcher)}`
    : `${launcher.command} is ${LAUNCHER_PACKAGES[launcher.client].working} ${launcher.version ?? "(version unknown)"}, from a release that doesn't know these paths. ${FRONT_DOOR_COMMANDS[launcher.client]} knows them, and it is what a ${launcher.client} is set up to start, but ${own} started by hand would look for the state and the sign-in at the earlier ones. Remove it when nothing starts it any more: ${removalCommand(launcher)}`;
}

/** What a refusal for launchers from before these paths says to install:
 * the front doors at `version` (this release), with the installer each was
 * installed with: Bun's global install unless npm's installed it, as the
 * install commands of Settings and the docs do. A working package's own
 * command on PATH (`r5d-worker`, `r5d-browser`) comes from an install of that
 * package, which reinstalling the front doors leaves as it is: once they are
 * current, the move only names it (`outdatedLaunchers`), with the command
 * that removes it. */
export function launcherInstallAdvice(outdated: InstalledLauncher[], version: string): string {
  const at = /^\d+\.\d+\.\d+/.test(version) ? `@${version}` : "";
  const packages = [...new Set(outdated.flatMap((launcher) => (launcher.client === "worker" ? [`@octomerge/otti-worker${at}`, `@octomerge/otti${at}`] : [`@octomerge/otti-browser${at}`])))];
  const installers = new Set(outdated.map((launcher) => launcher.installer));
  const commands = [
    ...(installers.has("bun") || installers.has(null) ? [`bun install --global --backend=copyfile --exact ${packages.join(" ")} --registry https://npm.octomerge.dev`] : []),
    ...(installers.has("npm") ? [`npm install -g ${packages.join(" ")} --registry https://npm.octomerge.dev`] : []),
  ];
  const own = outdated.filter(ownCommandOnPath);
  const removals = [...new Set(own.map(removalCommand))];
  const ownCommands = [...new Set(own.map((launcher) => commandName(launcher.command)))];
  const them = ownCommands.length === 1 ? "it" : "them";
  return (
    `Install the CLIs again first, ${at ? `this release (${version}) or a later one` : "this release or a later one"}, as the install commands of Settings → Workers and Settings → Browser do:\n    ${commands.join("\n    ")}\n` +
    (own.length
      ? `${ownCommands.join(" and ")} ${ownCommands.length === 1 ? "comes from an install of its client's own package" : "come from installs of their clients' own packages"}, which those commands leave at ${ownCommands.length === 1 ? "its release" : "their releases"}: once the front doors know these paths, the move only names ${them}. Remove ${them} when nothing starts ${them} any more:\n    ${removals.join("\n    ")}\n`
      : "") +
    "A service that starts a launcher installed elsewhere must start the new one instead. Then run the move again."
  );
}
