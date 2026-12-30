/**
 * Walking a subtree of the workspace: everything synchronized beneath a
 * path, with its lstat data, and the names the path rules refuse.
 *
 * - **What is yielded.** The start path itself first (path `""` for the
 *   workspace root), then everything synchronized beneath it: directories (so
 *   the engine can watch them), regular files and symbolic links, depth first.
 *   A symbolic link is never followed, and only real directories are entered;
 *   FIFOs, sockets and devices are skipped silently. Excluded directories
 *   (`Inclusion`) are never entered, and in a tracked-only directory only its
 *   tracked paths and the directories leading to them are, so a walk never
 *   looks inside `node_modules` that ignore rules exclude.
 * - **Order.** Git's: names by their bytes, a directory compared as `name/`
 *   (tree order). So the files of a walk come sorted by path, as in an index,
 *   and a directory comes right before what it holds.
 * - **Names.** Read as bytes. A name that is not valid UTF-8 is a problem
 *   (`unsafe_path`), with its evidence name (`\xNN` escapes) and the path's
 *   bytes as hex, and is not entered; so is a path that breaks
 *   `workspacePathViolation`. On macOS names are converted to NFC. Problems
 *   are yielded, never thrown, and only for what would be synchronized: an
 *   ignored name is no problem.
 * - **Unreadable content** (a directory the worker's account cannot list, an
 *   entry it cannot stat, ignore rules it cannot read) is a problem too
 *   (`unsafe_file`): the walk cannot see what is there, and treating it as
 *   gone would delete it everywhere. Where only the process lacked something
 *   for a moment (`passing`), the walk ends with that error.
 * - **Concurrency.** Filesystem calls go through one limiter (`concurrency`,
 *   default 32), and the directories after the current one are prepared
 *   ahead (`readAhead` per level, default 16), so a walk keeps the disk busy
 *   while it yields in order. An AbortSignal stops it: the generator throws
 *   the signal's reason, so a partial walk is never taken for a whole one.
 *
 * Entries carry what the walk decided: `scope` (the checkout root holding
 * the path, or `""`), `tracked` (its checkout's index tracks the file or
 * link) and, for a tracked-only directory, `trackedOnly`. File rules (size,
 * a link's target) are not checked here: an entry carries `size` and
 * `target` for them.
 */
import fs from "node:fs/promises";
import nodePath from "node:path";
import type { BigIntStats } from "node:fs";
import { windowsNativeLoaded, windowsSpecialFile } from "@ricsam/r5d-api/windows-native";
import { deletedSoon, keptForNow } from "../host-files";
import { WORKSPACE_LIMITS, workspaceNameViolation, workspacePathViolation, type TreeMode } from "./format";
import { nameless, passing, unreadableRule, vanished } from "./looks";
import { childRef, type ChildDecision, type ChildRef, type DirectoryState, type Inclusion, type UnreadRules } from "./scope";
import { joinPath, parentOf } from "./tree";

/** One synchronized directory, file or symbolic link, with its lstat data. */
export type WalkEntry = {
  path: string;
  kind: "dir" | "file" | "link";
  /** `40000`, `100644`, `100755` (the owner's execute bit, as Git decides) or `120000`. */
  mode: TreeMode;
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  nlink: number;
  /** A link's target, as `readlink` returns its bytes. */
  target?: Buffer;
  /** The innermost checkout root holding the path (a checkout root holds itself), or `""`. */
  scope: string;
  /** A file or link its checkout's index tracks. */
  tracked: boolean;
  /** A directory ignore rules exclude, entered for the tracked paths beneath it. */
  trackedOnly?: true;
};

/** A path the walk cannot take, as evidence (`PublicationRefusalPath`). */
export type WalkProblem = {
  problem: true;
  /** `unsafe_path`: the path rules; `unsafe_file`: the worker cannot read it. */
  code: "unsafe_path" | "unsafe_file";
  /** The path; for a name that is not valid UTF-8, written with `\xNN` escapes. */
  path: string;
  /** The path's bytes, when at most 4,096. */
  hex?: string;
  /** The rule it breaks, as a short clause about it ("is not valid UTF-8"). */
  rule: string;
  /** The checkout it lies in. */
  checkout?: string;
  /** For ignore rules that could not be read: the directory they apply to,
   * whose untracked paths are not yielded. */
  directory?: string;
  /** Windows: only for now, because another program keeps it to itself or a
   * virus scanner blocks it. */
  held?: true;
};

export type WalkItem = WalkEntry | WalkProblem;

export type WalkOptions = {
  signal?: AbortSignal;
  /** Filesystem calls in flight at once. Default 32. */
  concurrency?: number;
  /** Directories prepared ahead of the one being yielded, per level. Default 16. */
  readAhead?: number;
  /** Whether the disk can hold an entry of this name (`DiskRules.holdsName`): one it can't is passed over with
   * everything beneath it, unread. Something made it all the same: `echo x > nul` in Git Bash makes a file `nul`, which
   * most programs on Windows can't open, and a directory of such a name can't even be listed. */
  holds?: ((name: string) => boolean) | null;
  /** Directories that are yielded without what is in them, which is not even read. */
  skips?: (directory: string) => boolean;
};

const DARWIN = process.platform === "darwin";
const WINDOWS = process.platform === "win32";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const EMPTY = new Uint8Array(0);
const ASCII_UPPER = /[A-Z]/g;
/** Printable ASCII without `/` and `\`: a name that cannot break the name rules. */
const PLAIN_NAME = /^[\x20-\x2e\x30-\x5b\x5d-\x7e]+$/;

class Limiter {
  private active = 0;
  /** Waiting calls, first at `head`: a directory of many entries queues them all. */
  private waiting: Array<() => void> = [];
  private head = 0;
  constructor(private readonly limit: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) this.active++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      // The slot passes straight to the next waiting call.
      if (this.head < this.waiting.length) {
        const next = this.waiting[this.head++]!;
        if (this.head > 1024 && this.head * 2 > this.waiting.length) {
          this.waiting = this.waiting.slice(this.head);
          this.head = 0;
        }
        next();
      } else this.active--;
    }
  }
}

type Walk = { inclusion: Inclusion; limiter: Limiter; signal?: AbortSignal; readAhead: number; holds?: ((name: string) => boolean) | null; skips?: (directory: string) => boolean; isDeleted: (file: string) => Promise<boolean> };
/** A directory to enter once the walk reaches it. */
type Descend = { descend: true; entry: WalkEntry; parent: DirectoryState; child: ChildRef; decided: ChildDecision };
type Item = WalkItem | Descend;
/** One directory's prepared items, as the walk yields them. */
type Frame = { items: Item[]; index: number; directories: number[]; next: number; ahead: Map<number, Promise<Item[]>> };

/** The absolute path of `ref`: a string, or bytes for a name that is not UTF-8. */
const absolute = (walk: Walk, ref: { name: string | null; path: string; bytes: Uint8Array }): string | Buffer =>
  !ref.path ? walk.inclusion.root : ref.name !== null ? `${walk.inclusion.root}/${ref.path}` : Buffer.concat([Buffer.from(`${walk.inclusion.root}/`), ref.bytes]);

function problem(code: WalkProblem["code"], ref: { path: string; bytes: Uint8Array }, rule: string, scope: string): WalkProblem {
  const bytes = Buffer.from(ref.bytes.buffer, ref.bytes.byteOffset, ref.bytes.byteLength);
  const found: WalkProblem = { problem: true, code, path: ref.path.slice(0, 16_384), rule };
  if (bytes.length <= 4096) found.hex = bytes.toString("hex");
  if (scope) found.checkout = scope;
  return found;
}

/** Ignore rules that could not be read. Of what they apply to, only tracked
 * paths are yielded. Where that is only for now, all of the directory waits. */
function unreadRules({ path, source, problem: why, passes, held }: UnreadRules, scope: string): WalkProblem {
  if (passes) throw new Error(`The ignore rules of ${JSON.stringify(path || ".")} (${source}) ${why}`);
  const file = source === ".gitignore" && !held ? joinPath(path, source) : path;
  const rule = `${file === path ? `has ${source === ".gitignore" ? "a" : "an"} ${source} that ` : ""}${why}, so its ignore rules could not be applied`;
  return { ...problem("unsafe_file", { path: file, bytes: Buffer.from(file) }, rule, scope), directory: path, ...(held ? { held } : {}) };
}
/** A path that a look at it failed for with `error`. */
function unreadable(ref: { path: string; bytes: Uint8Array }, how: "read" | "listed", error: unknown, scope: string): WalkProblem {
  const found = problem("unsafe_file", ref, unreadableRule(how, (error as NodeJS.ErrnoException).code ?? (error as Error).message), scope);
  return keptForNow(error) ? { ...found, held: true } : found;
}
/** Whether that look says nothing is there. On Windows also when it is refused
 * because someone deleted it and a program still has it open. */
const gone = async (walk: Walk, error: unknown, file: string | Buffer) =>
  vanished(error) || (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") && typeof file === "string" && (await walk.isDeleted(file)));

function entryOf(path: string, kind: WalkEntry["kind"], st: BigIntStats, scope: string, decided: ChildDecision): WalkEntry {
  const entry: WalkEntry = {
    path,
    kind,
    mode: kind === "dir" ? "40000" : kind === "link" ? "120000" : (st.mode & 0o100n) !== 0n ? "100755" : "100644",
    size: Number(st.size),
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    ino: st.ino,
    nlink: Number(st.nlink),
    scope,
    tracked: decided.tracked,
  };
  if (decided.decision === "tracked-only") entry.trackedOnly = true;
  return entry;
}

const kindOf = (st: BigIntStats): WalkEntry["kind"] | null => (st.isDirectory() ? "dir" : st.isFile() ? "file" : st.isSymbolicLink() ? "link" : null);

/** The path rules for an entry of a directory that met them: only its name
 * and the path's length can break them. */
function pathViolation(ref: ChildRef): string | null {
  if (ref.path.length <= WORKSPACE_LIMITS.pathCharacters && (PLAIN_NAME.test(ref.name!) || !workspaceNameViolation(ref.name!))) return null;
  return workspacePathViolation(ref.path) ?? workspaceNameViolation(ref.name!);
}

const isIgnoreFileName = (name: string | null, caseInsensitive: boolean) =>
  name === ".gitignore" || (caseInsensitive && name !== null && name.replace(ASCII_UPPER, (letter) => letter.toLowerCase()) === ".gitignore");

/** A name read from disk: its text (NFC on macOS), or null when it is not UTF-8. */
function decodeName(raw: Buffer): string | null {
  let ascii = true;
  for (let index = 0; index < raw.length; index++)
    if (raw[index]! >= 0x80) {
      ascii = false;
      break;
    }
  if (ascii) return raw.toString("latin1");
  let name: string;
  try {
    name = utf8.decode(raw);
  } catch {
    return null;
  }
  return DARWIN ? name.normalize("NFC") : name;
}

/** Git's order of tree entries: name bytes, a directory's with `/` after it. */
function compareNames(a: Uint8Array, aDirectory: boolean, b: Uint8Array, bDirectory: boolean): number {
  const aLength = a.length + (aDirectory ? 1 : 0), bLength = b.length + (bDirectory ? 1 : 0);
  const shared = Math.min(aLength, bLength);
  for (let index = 0; index < shared; index++) {
    const x = index < a.length ? a[index]! : 0x2f, y = index < b.length ? b[index]! : 0x2f;
    if (x !== y) return x - y;
  }
  return aLength - bLength;
}

/** An entry that `lstat` failed for with `error`, although it is no file or
 * link but something that is skipped, as a socket is elsewhere: Windows refuses
 * to say anything about its AF_UNIX sockets. */
function skippedSpecial(file: string | Buffer, error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (!WINDOWS || typeof file !== "string" || (code !== "EACCES" && code !== "EPERM" && !nameless(error)) || !windowsNativeLoaded()) return false;
  return windowsSpecialFile(nodePath.normalize(file));
}

type Listed = { ref: ChildRef; name: Uint8Array; stat: BigIntStats | null; error?: unknown; duplicate?: boolean };
type Slot = { name: Uint8Array; directory: boolean; item: Item; gone?: boolean };

/** Reads, decides and orders one directory's entries. `child` is null for
 * the workspace root. */
async function prepare(walk: Walk, parent: DirectoryState | null, child: ChildRef | null, decided: ChildDecision | null): Promise<Item[]> {
  const { inclusion, limiter, signal } = walk;
  if (signal?.aborted) return [];
  const here = child ?? { name: "", path: "", bytes: EMPTY, basename: 0 };
  // A tracked-only directory's children are decided by its checkout's index
  // alone, so they can be filtered before anything is read about them.
  let state = decided?.decision === "tracked-only" ? await inclusion.enter(parent!, child!, decided, { fresh: true }) : undefined;
  let names: Buffer[];
  try {
    names = await limiter.run(() => fs.readdir(absolute(walk, here), { encoding: "buffer" }));
  } catch (error) {
    if (!child || passing(error)) throw error;
    if (await gone(walk, error, absolute(walk, child))) return [];
    return [unreadable(child, "listed", error, inclusion.isCheckoutRoot(child.path) ? child.path : (parent?.checkout?.root ?? ""))];
  }
  if (signal?.aborted) return [];

  const listed: Listed[] = [];
  const seen = DARWIN ? new Set<string>() : null;
  for (const raw of names) {
    const text = decodeName(raw);
    if (walk.holds && text !== null && !walk.holds(text)) continue;
    // On macOS the name's UTF-8 is that of its NFC form.
    const name = text !== null && DARWIN ? Buffer.from(text) : raw;
    const ref = childRef(here, text ?? raw, name);
    if (state && !inclusion.mayInclude(state, ref)) continue;
    const item: Listed = { ref, name, stat: null };
    if (seen && text !== null) {
      if (seen.has(text)) item.duplicate = true;
      seen.add(text);
    }
    listed.push(item);
  }
  await Promise.all(
    listed.map(async (item) => {
      try {
        item.stat = await limiter.run(() => fs.lstat(absolute(walk, item.ref), { bigint: true }));
      } catch (error) {
        if (passing(error)) throw error;
        if (!skippedSpecial(absolute(walk, item.ref), error) && !(await gone(walk, error, absolute(walk, item.ref)))) item.error = error;
      }
    }),
  );
  if (signal?.aborted) return [];
  if (!state) {
    const ignore = listed.find((item) => isIgnoreFileName(item.ref.name, inclusion.caseInsensitive));
    const hint = ignore ? { name: ignore.ref.name!, stat: ignore.stat, error: ignore.error } : null;
    state = parent ? await inclusion.enter(parent, child!, decided!, { ignore: hint, fresh: true }) : await inclusion.rootDirectory({ ignore: hint, fresh: true });
  }
  const scope = state.checkout?.root ?? "";

  const slots: Slot[] = [];
  if (state.unread?.path === state.path) slots.push({ name: EMPTY, directory: false, item: unreadRules(state.unread, scope) });
  if (state.isCheckoutRoot && state.checkout?.held) slots.push({ name: EMPTY, directory: false, item: { ...problem("unsafe_file", here, "has an index that can't be read for now", scope), held: true } });
  const links: Array<{ ref: ChildRef; entry: WalkEntry; slot: Slot }> = [];
  for (const { ref, name, stat, error, duplicate } of listed) {
    if (error) {
      // What it is cannot be known: a problem unless it is excluded either way.
      if (inclusion.mayInclude(state, ref)) slots.push({ name, directory: false, item: unreadable(ref, "read", error, scope) });
      continue;
    }
    const kind = stat && kindOf(stat);
    if (!kind) continue;
    const directory = kind === "dir";
    const decision = inclusion.classify(state, ref, directory);
    if (decision.decision === "excluded") continue;
    const violation = ref.name === null ? "is not valid UTF-8" : duplicate ? "has the same name as another entry of its directory once converted to NFC" : pathViolation(ref);
    if (violation) {
      slots.push({ name, directory, item: problem("unsafe_path", ref, violation, scope) });
      continue;
    }
    const entry = entryOf(ref.path, kind, stat!, directory && inclusion.isCheckoutRoot(ref.path) ? ref.path : scope, decision);
    const slot: Slot = { name, directory, item: directory && !walk.skips?.(ref.path) ? { descend: true, entry, parent: state, child: ref, decided: decision } : entry };
    slots.push(slot);
    if (kind === "link") links.push({ ref, entry, slot });
  }
  await Promise.all(
    links.map(async ({ ref, entry, slot }) => {
      try {
        entry.target = await limiter.run(() => fs.readlink(absolute(walk, ref), { encoding: "buffer" }));
      } catch (error) {
        if (passing(error)) throw error;
        // Gone, or no longer a link: the watcher reports what replaced it.
        if (vanished(error) || (error as NodeJS.ErrnoException).code === "EINVAL") slot.gone = true;
        else slot.item = unreadable(ref, "read", error, scope);
      }
    }),
  );
  slots.sort((a, b) => compareNames(a.name, a.directory, b.name, b.directory));
  const items: Item[] = [];
  for (const slot of slots) if (!slot.gone) items.push(slot.item);
  return items;
}

/** A frame for one prepared directory, its first directories already being prepared. */
function frame(walk: Walk, items: Item[]): Frame {
  const directories: number[] = [];
  for (let index = 0; index < items.length; index++) if ("descend" in items[index]!) directories.push(index);
  const created: Frame = { items, index: 0, directories, next: 0, ahead: new Map() };
  readAhead(walk, created);
  return created;
}

/** Starts preparing the frame's next directories, up to `readAhead` at once. */
function readAhead(walk: Walk, frame: Frame) {
  while (frame.ahead.size < walk.readAhead && frame.next < frame.directories.length && !walk.signal?.aborted) {
    const index = frame.directories[frame.next++]!;
    const item = frame.items[index] as Descend;
    const prepared = prepare(walk, item.parent, item.child, item.decided);
    // Awaited when the walk gets there; a walk stopped early never does.
    prepared.catch(() => undefined);
    frame.ahead.set(index, prepared);
  }
}

/** Yields the prepared items depth first, from one generator: a stack of
 * frames, not a generator per directory. */
async function* emit(walk: Walk, first: Item[]): AsyncGenerator<WalkItem, void, undefined> {
  const stack: Frame[] = [frame(walk, first)];
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    if (top.index >= top.items.length) {
      stack.pop();
      continue;
    }
    walk.signal?.throwIfAborted();
    const index = top.index++;
    const item = top.items[index]!;
    if (!("descend" in item)) {
      yield item;
      continue;
    }
    yield item.entry;
    const prepared = top.ahead.get(index) ?? prepare(walk, item.parent, item.child, item.decided);
    top.ahead.delete(index);
    readAhead(walk, top);
    stack.push(frame(walk, await prepared));
  }
}

/** Whether every directory above `path` is a real directory. */
async function realAncestors(root: string, path: string): Promise<boolean> {
  const ancestors: string[] = [];
  for (let slash = path.indexOf("/"); slash > 0; slash = path.indexOf("/", slash + 1)) ancestors.push(path.slice(0, slash));
  const real = await Promise.all(ancestors.map((directory) => fs.lstat(`${root}/${directory}`).then((st) => st.isDirectory(), (error) => {
    if (vanished(error)) return false;
    throw error;
  })));
  return real.every(Boolean);
}

/**
 * Everything synchronized at and beneath `start` (`""`: the whole
 * workspace), as the module comment describes. `start` must meet the path
 * rules. Nothing is yielded when `start` is excluded, missing, not reached
 * through real directories, or neither a directory, a file nor a link.
 */
export async function* walkIncluded(inclusion: Inclusion, start = "", options: WalkOptions = {}): AsyncGenerator<WalkItem, void, undefined> {
  const walk: Walk = { inclusion, limiter: new Limiter(Math.max(1, options.concurrency ?? 32)), signal: options.signal, readAhead: Math.max(1, options.readAhead ?? 16), holds: options.holds, skips: options.skips, isDeleted: deletedSoon() };
  walk.signal?.throwIfAborted();
  if (start && walk.holds && !start.split("/").every(walk.holds)) return;
  if (!start) {
    const st = await fs.lstat(inclusion.root, { bigint: true });
    if (!st.isDirectory()) throw new Error(`The workspace root ${inclusion.root} is not a directory`);
    yield entryOf("", "dir", st, "", { decision: "included", tracked: false });
    yield* emit(walk, await prepare(walk, null, null, null));
    return;
  }
  const violation = workspacePathViolation(start);
  if (violation) throw new Error(`Cannot walk ${JSON.stringify(start)}: the path ${violation}`);
  if (!(await realAncestors(inclusion.root, start))) return;
  const parent = await inclusion.directory(parentOf(start), { fresh: true });
  const unread = "files" in parent ? parent.unread : parent.kind === "unread" ? parent : undefined;
  if (unread) yield unreadRules(unread, inclusion.checkoutOf(unread.path) ?? "");
  if (!("files" in parent)) return;
  const ref = inclusion.child(parent, start.slice(start.lastIndexOf("/") + 1));
  const scope = parent.checkout?.root ?? "";
  let st: BigIntStats;
  try {
    st = await fs.lstat(absolute(walk, ref), { bigint: true });
  } catch (error) {
    if (passing(error)) throw error;
    if (skippedSpecial(absolute(walk, ref), error) || (await gone(walk, error, absolute(walk, ref)))) return;
    if (inclusion.mayInclude(parent, ref)) yield unreadable(ref, "read", error, scope);
    return;
  }
  const kind = kindOf(st);
  if (!kind) return;
  const decided = inclusion.classify(parent, ref, kind === "dir");
  if (decided.decision === "excluded") return;
  const entry = entryOf(start, kind, st, kind === "dir" && inclusion.isCheckoutRoot(start) ? start : scope, decided);
  if (kind === "link") {
    try {
      entry.target = await fs.readlink(absolute(walk, ref), { encoding: "buffer" });
    } catch (error) {
      if (passing(error)) throw error;
      if (vanished(error) || (error as NodeJS.ErrnoException).code === "EINVAL") return;
      yield unreadable(ref, "read", error, scope);
      return;
    }
  }
  walk.signal?.throwIfAborted();
  yield entry;
  if (kind === "dir") yield* emit(walk, await prepare(walk, parent, ref, decided));
}
