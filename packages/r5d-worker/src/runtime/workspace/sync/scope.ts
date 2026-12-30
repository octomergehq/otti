/**
 * `Inclusion`: the scope, whether a workspace path is synchronized.
 *
 * Paths are workspace-relative and `/`-separated; `""` is the workspace root.
 * A path is excluded when it is, or lies beneath:
 *
 * - one of the root's platform directories (`isPlatformRootEntry`, any case);
 * - a checkout's own `.git` at the checkout's root (`isCheckoutGitEntry`, any case);
 * - a file or link named `.git` (any case) anywhere else inside a checkout:
 *   a submodule's or a worktree's gitfile, Git data that points at paths of
 *   this worker only (a `.git` directory there, a cloned repository's, is
 *   content);
 * - a temporary file of the engine's apply step (`APPLY_TEMPORARY`), anywhere;
 * - a project's `.kept-after-restore` directory (`projects/<slug>/`'s, any
 *   case): the checkouts of branches a restore of the server's database
 *   lost, which a worker moved aside when the branch was created again
 *   (`isKeptAsideEntry`), its own and never synchronized;
 * - a submodule of a checkout: a gitlink (mode 160000) in its index, and
 *   everything beneath it;
 * - a path Git's ignore rules exclude, unless the checkout's index tracks it.
 *
 * Ignore rules are the `.gitignore` files from the workspace root down (the
 * root's own file applies to everything beneath it, checkouts included) and,
 * inside a checkout, its repository's `info/exclude` (lowest precedence). The
 * user's global excludes file never applies. Tracked paths are always
 * synchronized, even inside an ignored directory: such a directory is
 * `tracked-only`, and only the tracked paths beneath it, and the directories
 * leading to them, are synchronized. A directory that holds a checkout root
 * (or is one) is tracked-only rather than excluded when rules ignore it, so
 * that checkouts are never cut off. Where rules exist and can't be read, what
 * they may ignore is not known: beneath them everything that is not tracked is
 * left out too (`unread`), and the walk reports a problem.
 *
 * Caches:
 * - parsed `.gitignore` files per directory, validated against the file's
 *   stat whenever a walk lists the directory (or a `fresh` lookup lstats it),
 *   and dropped by `invalidateDirectory` when the watcher reports a change;
 * - per checkout, its tracked paths and gitlinks (one `git ls-files -z
 *   --stage`, keyed by workspace path) and its `info/exclude`, read again when
 *   the index's or the file's stat changes. `invalidateCheckout` makes the
 *   next use check them; a walk checks them whenever it enters the checkout's
 *   root. An index that cannot be read (missing, damaged, Git failing) never
 *   makes tracked files disappear: the last good read is kept and
 *   `checkoutStatus` says why. Git does not verify an index's checksum when it
 *   reads one (a damaged index can list nonsense without an error), so the
 *   checksum is verified here, and the index's stat must be the same before
 *   and after Git lists it.
 *
 * The `…Loaded` variants answer synchronously from what was read, for the
 * settling code: undefined until what they need has been read once.
 *
 * The decision is made one directory at a time from the root down, as Git's
 * `prep_exclude` does: `directory`/`enter` build a `DirectoryState` (what
 * decides its children), `classify` decides one child. `walk.ts` drives the
 * same steps while it lists directories; `explain` runs them for one path.
 */
import fs from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import nodePath from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { gitTransportResult } from "../files";
import { keptForNow } from "../host-files";
import { APPLY_TEMPORARY, evidenceName, isCheckoutGitEntry, isKeptAsideEntry, isPlatformRootEntry, WORKSPACE_LIMITS, workspacePathViolation, type FileMode } from "./format";
import { IgnoreFile, type IgnorePattern, type IgnoreRule } from "./ignore";
import { passing, unreadableWhy } from "./looks";
import { joinPath, parentOf, within } from "./tree";

/** A checkout as the engine knows it. Without `gitDir` (its files arrived,
 * its Git metadata is not installed yet) it has no tracked paths and no
 * submodules. */
export type CheckoutSpec = {
  /** Workspace-relative directory: `projects/<slug>/<branch>`. */
  root: string;
  /** Absolute path of the worktree's Git directory, which holds `index`. */
  gitDir?: string | null;
  /** Absolute path of the repository's common directory, which holds `info/exclude`. */
  commonDir?: string | null;
};

export type Decision = "included" | "excluded" | "tracked-only";

/** Why a path is not synchronized (or, for a tracked-only directory, why
 * only its tracked paths are). `path` is the entry that decided it: the path
 * itself, or the directory above it that is excluded. */
export type Exclusion =
  /** One of the workspace root's platform directories. */
  | { kind: "platform"; path: string }
  /** A checkout's own `.git`. */
  | { kind: "checkout-git"; path: string; checkout: string }
  /** A file or link named `.git` inside a checkout (a gitfile). */
  | { kind: "gitfile"; path: string; checkout: string }
  /** A temporary file the engine's apply step left (`APPLY_TEMPORARY`). */
  | { kind: "temporary"; path: string }
  /** A project's `.kept-after-restore` directory. */
  | { kind: "kept"; path: string }
  /** A checkout's submodule: a gitlink in its index. */
  | { kind: "submodule"; path: string; checkout: string }
  /** Ignore rules: `rule` is the deciding pattern. */
  | { kind: "ignored"; path: string; rule: IgnoreRule }
  /** Not known: ignore rules that apply to it could not be read. */
  | ({ kind: "unread" } & UnreadRules);

/** Ignore rules that could not be read, and why: those of the directory
 * `path`. What they say of a path that is not tracked is not known, so it is
 * no opinion: taken for not ignored, it would be synchronized. `passes`: the
 * reason does (`passing`). `held`: they are kept from everybody for now
 * (`keptForNow`). */
export type UnreadRules = { path: string; source: ".gitignore" | "info/exclude"; problem: string; passes?: boolean; held?: boolean };

export type Explanation = {
  decision: Decision;
  /** The innermost checkout root holding the path (a checkout root holds itself), or null. */
  checkout: string | null;
  /** `checkout ?? ""`: the scope of the large-content rule and of settling. */
  scope: string;
  /** A file or link its checkout's index tracks (always false for a directory). */
  tracked: boolean;
  /** Set when the decision is not `included`. */
  reason?: Exclusion;
};

/** What a checkout's tracked paths come from. */
export type IndexStatus =
  /** No Git metadata (`gitDir` not given): no tracked paths. */
  | { state: "none" }
  /** Not read yet. */
  | { state: "unloaded" }
  | { state: "loaded"; paths: number; submodules: number }
  /** The index could not be read now; the last good read is kept. */
  | { state: "stale"; problem: string; paths: number; submodules: number }
  /** The index has never been read: no tracked paths until it is. */
  | { state: "unreadable"; problem: string };

/** One entry of a directory, as `classify` meets it. */
export type ChildRef = {
  /** Its name (NFC on macOS), or null when the name is not valid UTF-8. */
  readonly name: string | null;
  /** Its workspace path; for a name that is not UTF-8, the evidence form (`\xNN` escapes). */
  readonly path: string;
  /** Its workspace path's bytes. */
  readonly bytes: Uint8Array;
  /** Where its name starts in `bytes`. */
  readonly basename: number;
};

export type ChildDecision = {
  readonly decision: Decision;
  /** A file or link its checkout's index tracks. */
  readonly tracked: boolean;
  /** Set when the decision is not `included`. */
  readonly reason?: Exclusion;
};

/** An included or tracked-only directory: what decides its children. */
export type DirectoryState = {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly trackedOnly: boolean;
  /** For a tracked-only directory: the ignore rule that excludes it. */
  readonly reason?: Exclusion;
  /** `.gitignore` files from the root down to this directory, outermost first. */
  readonly files: readonly IgnoreFile[];
  /** `info/exclude` of the checkout holding the children, applied last. */
  readonly exclude: IgnoreFile | null;
  /** The checkout holding the children: this directory when it is a checkout root. */
  readonly checkout: CheckoutState | null;
  readonly isCheckoutRoot: boolean;
  /** This directory's ignore rules could not be read, or those of one above it. */
  readonly unread?: UnreadRules;
};

/** What a walk's listing says about a directory's `.gitignore`: its name
 * and lstat data (or why there are none), or null when the directory has none. */
export type IgnoreHint = { name: string; stat: BigIntStats | null; error?: unknown } | null;

/** How long it is remembered that a file left a checkout's index. */
const LEFT_MS = 60_000;
/** How many directories' states `Inclusion` keeps. */
const STATES_KEPT = 1024;
type IgnoreSlot = { key: string | null; file: IgnoreFile | null; problem?: string; passes?: boolean; held?: boolean };
const unreadSlot = (error: NodeJS.ErrnoException): IgnoreSlot => ({ key: null, file: null, problem: `could not be read (${unreadableWhy(error.code ?? error.message)})`, passes: passing(error), held: keptForNow(error) });
/** The rules of the directory `path` that `slot` could not read. */
const unreadOf = (path: string, source: UnreadRules["source"], slot: IgnoreSlot): UnreadRules | undefined => (slot.problem ? { path, source, problem: slot.problem, passes: slot.passes, held: slot.held } : undefined);
const NO_IGNORE: IgnoreSlot = Object.freeze({ key: null, file: null });
const statKey = (st: BigIntStats) => `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const EMPTY = new Uint8Array(0);

const ASCII_UPPER = /[A-Z]/;
/** Git's case folding: ASCII only. */
const asciiFold = (value: string) => (ASCII_UPPER.test(value) ? value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase()) : value);
const foldBytes = (bytes: Uint8Array) => {
  const out = Buffer.from(bytes);
  for (let index = 0; index < out.length; index++) if (out[index]! >= 0x41 && out[index]! <= 0x5a) out[index]! += 0x20;
  return out;
};
/** The key of a path that is not UTF-8: no path holds NUL, so these never meet a string key. */
const rawKey = (bytes: Uint8Array) => `\0${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`;

/** A file or link that is included (shared: decisions are never mutated). */
const INCLUDED: ChildDecision = Object.freeze({ decision: "included", tracked: false });
const INCLUDED_TRACKED: ChildDecision = Object.freeze({ decision: "included", tracked: true });

/** A tracked file as its checkout's index lists it: its workspace path, its mode there, and a link's blob. */
export type IndexMode = { path: string; mode: FileMode; link?: string };

/** A checkout's index and `info/exclude`, as last read. */
export class CheckoutState {
  /** Tracked files and links, by workspace path (ASCII-folded on a case-insensitive filesystem). */
  tracked = new Set<string>();
  /** Directories beneath the root that hold tracked paths or gitlinks, by workspace path. */
  trackedDirs = new Set<string>();
  /** Gitlinks, by workspace path. */
  submodules = new Set<string>();
  /** Each tracked file that is not an ordinary one (executable, or a link), by key. */
  modes: ReadonlyMap<string, IndexMode> = new Map();
  /** What left the index lately, by key, and when it was read without it. */
  readonly left = new Map<string, number>();
  status: IndexStatus;
  exclude: IgnoreSlot = NO_IGNORE;
  /** The index's stat at the last good read. */
  indexKey: string | null = null;
  /** Which load of any checkout (`Inclusion.loadsBegun`) last found the index read or unchanged; 0: none. */
  indexLoad = 0;
  /** Its index or `info/exclude` must be checked before the next use. */
  dirty = true;
  /** Windows: its index can't be read for now (`keptForNow`): what it listed last stands. */
  held = false;
  loading: Promise<void> | null = null;
  constructor(readonly spec: Readonly<{ root: string; gitDir: string | null; commonDir: string | null }>) {
    this.status = spec.gitDir ? { state: "unloaded" } : { state: "none" };
  }
  get root() {
    return this.spec.root;
  }
  /** Whether there is a read to answer from (it may have been invalidated since). */
  get loaded() {
    return this.status.state !== "unloaded";
  }
}

export type InclusionOptions = {
  /** Absolute path of the workspace root. */
  root: string;
  /** The workspace's filesystem ignores letter case (`probeCaseInsensitive`):
   * ignore rules and tracked paths then match without regard to ASCII case, as
   * Git's `core.ignorecase` does. */
  caseInsensitive?: boolean;
  checkouts?: readonly CheckoutSpec[];
  /** Deadline of one `git ls-files`. */
  gitTimeoutMs?: number;
};

export class Inclusion {
  readonly root: string;
  readonly caseInsensitive: boolean;
  private readonly gitTimeoutMs: number;
  private checkouts = new Map<string, CheckoutState>();
  /** Checkout roots and every directory above one, folded. */
  private holders = new Set<string>();
  private readonly ignores = new Map<string, IgnoreSlot>();
  private readonly ignoreLoads = new Map<string, Promise<IgnoreSlot>>();
  /** What decides the entries of the directories asked about last (at most
   * STATES_KEPT, the latest last), so that a directory's files are decided
   * without a walk from the root for each. Whatever a state comes from
   * empties it when it changes (`forgetStates`). */
  private readonly states = new Map<string, DirectoryState | Exclusion>();
  private statesForgotten = 0;
  /** Ignore files that could not be read the last time, by their directory. */
  private readonly unread = { ".gitignore": new Set<string>(), "info/exclude": new Set<string>() };
  private readonly readAgain = new Set<string>();
  /** What a `.gitignore` held that is gone from a directory, or null: until it is
   * clear that somebody deleted it (`missing.ts`), what it keeps out stays out. */
  rulesOfMissing: ((directory: string) => Promise<{ id: string; content: Uint8Array } | null>) | null = null;

  constructor(options: InclusionOptions) {
    if (!nodePath.isAbsolute(options.root)) throw new Error("The workspace root must be an absolute path");
    this.root = nodePath.normalize(options.root).replace(/\/+$/, "") || "/";
    this.caseInsensitive = !!options.caseInsensitive;
    this.gitTimeoutMs = options.gitTimeoutMs ?? 60_000;
    this.setCheckouts(options.checkouts ?? []);
  }

  private fold(value: string) {
    return this.caseInsensitive ? asciiFold(value) : value;
  }

  /** Replaces the set of checkouts. A checkout whose description is unchanged
   * keeps what was read of it. */
  setCheckouts(specs: readonly CheckoutSpec[]) {
    const next = new Map<string, CheckoutState>();
    for (const given of specs) {
      const spec = { root: given.root, gitDir: given.gitDir ?? null, commonDir: given.commonDir ?? null };
      const violation = workspacePathViolation(spec.root);
      if (violation) throw new Error(`Checkout root ${JSON.stringify(spec.root)} ${violation}`);
      for (const directory of [spec.gitDir, spec.commonDir])
        if (directory !== null && !nodePath.isAbsolute(directory)) throw new Error(`Git directory ${JSON.stringify(directory)} of checkout ${spec.root} is not absolute`);
      const key = this.fold(spec.root);
      const existing = this.checkouts.get(key);
      const same = existing && existing.spec.root === spec.root && existing.spec.gitDir === spec.gitDir && existing.spec.commonDir === spec.commonDir;
      next.set(key, same ? existing : new CheckoutState(spec));
    }
    const holders = new Set<string>();
    for (const key of next.keys()) for (let path = key; path && !holders.has(path); path = parentOf(path)) holders.add(path);
    this.checkouts = next;
    this.holders = holders;
    this.forgetStates();
  }

  /** An ignore file, `info/exclude`, an index or the checkouts changed. */
  private forgetStates() {
    this.states.clear();
    this.statesForgotten++;
  }

  checkoutRoots(): string[] {
    return [...this.checkouts.values()].map((checkout) => checkout.root);
  }

  isCheckoutRoot(path: string): boolean {
    return this.checkouts.has(this.fold(path));
  }

  private checkoutStateOf(path: string): CheckoutState | null {
    for (let candidate = path; ; candidate = parentOf(candidate)) {
      const found = this.checkouts.get(this.fold(candidate));
      if (found) return found;
      if (!candidate) return null;
    }
  }

  /** The innermost checkout root holding `path` (a checkout root holds itself), or null. */
  checkoutOf(path: string): string | null {
    return this.checkoutStateOf(path)?.root ?? null;
  }

  /** The checkout root holding `path`, or `""` for the workspace root's scope. */
  scopeOf(path: string): string {
    return this.checkoutOf(path) ?? "";
  }

  checkoutStatus(root: string): IndexStatus | undefined {
    return this.checkouts.get(this.fold(root))?.status;
  }

  /** Reads the checkout's index and `info/exclude` where they changed
   * since the last read (or were never read). */
  async ensureLoaded(root: string): Promise<void> {
    const checkout = this.checkouts.get(this.fold(root));
    if (checkout) await this.ensureCheckout(checkout);
  }

  /** The gitlinks (submodule paths) of the checkout at `root` as its index
   * last listed them, as keys (ASCII-folded on a case-insensitive
   * filesystem): undefined until the index was read. */
  submodulesOf(root: string): ReadonlySet<string> | undefined {
    const checkout = this.checkouts.get(this.fold(root));
    if (!checkout || checkout.status.state === "none" || checkout.status.state === "unloaded" || checkout.status.state === "unreadable") return undefined;
    return checkout.submodules;
  }

  /** The files of the checkout at `root` that its index lists as executable
   * or as a link, by key: undefined until the index was read. Where the disk
   * keeps no modes, this is what says that one changed. */
  modesOf(root: string): ReadonlyMap<string, IndexMode> | undefined {
    const checkout = this.checkouts.get(this.fold(root));
    if (!checkout || checkout.status.state === "none" || checkout.status.state === "unloaded" || checkout.status.state === "unreadable") return undefined;
    return checkout.modes;
  }

  /** Loads of checkouts begun so far. An index whose `indexLoadOf` is higher
   * was looked at after this moment. */
  loadsBegun = 0;
  indexLoadOf(root: string): number {
    return this.checkouts.get(this.fold(root))?.indexLoad ?? 0;
  }

  /** The Git directory of the checkout at `root` (null: none given). */
  gitDirOf(root: string): string | null {
    return this.checkouts.get(this.fold(root))?.spec.gitDir ?? null;
  }

  /** The mode the index of the checkout holding `path` gives it, from what was
   * read; undefined when it does not track the path as a file or link. */
  indexModeLoaded(path: string): FileMode | undefined {
    const checkout = this.checkoutStateOf(path);
    const key = this.fold(path);
    if (!checkout || checkout.root === path || !checkout.tracked.has(key)) return undefined;
    return checkout.modes.get(key)?.mode ?? "100644";
  }

  /** The blob of the link the index of the checkout holding `path` lists
   * there, from what was read. */
  indexLinkLoaded(path: string): string | undefined {
    return this.checkoutStateOf(path)?.modes.get(this.fold(path))?.link;
  }

  /** Whether `path` is a gitlink of the checkout holding it, from what was
   * read (false until its index was read). */
  isSubmoduleLoaded(path: string): boolean {
    const checkout = this.checkoutStateOf(path);
    return !!checkout && checkout.root !== path && checkout.submodules.has(this.fold(path));
  }

  /** The key `submodulesOf` and the tracked sets use for a workspace path. */
  pathKey(path: string): string {
    return this.fold(path);
  }

  /** The `.gitignore` in `directory` changed (or the directory is gone);
   * with `recursive`, every directory beneath it too. */
  invalidateDirectory(directory: string, recursive = false) {
    this.forgetStates();
    this.ignores.delete(directory);
    this.ignoreLoads.delete(directory);
    if (!recursive) return;
    const prefix = directory ? `${directory}/` : "";
    for (const key of [...this.ignores.keys()]) if (key.startsWith(prefix)) this.ignores.delete(key);
    for (const key of [...this.ignoreLoads.keys()]) if (key.startsWith(prefix)) this.ignoreLoads.delete(key);
  }

  /** Forgets the rules read in these checkouts, if any were: their changes
   * were not reported until now. */
  forgetRulesIn(checkouts: readonly string[]) {
    for (const root of checkouts) if (this.ignores.has(root) || this.ignoreLoads.has(root)) this.invalidateDirectory(root, true);
  }

  /** The checkout's index or `info/exclude` changed: both are checked again
   * before the next use. */
  invalidateCheckout(root: string) {
    const checkout = this.checkouts.get(this.fold(root));
    if (checkout) checkout.dirty = true;
    this.forgetStates();
  }

  // ----- One path ----------------------------------------------------------

  /** Whether `path` is synchronized, and why not. `isDirectory` is what the
   * path is on disk (directory-only patterns match directories only). The
   * directories above `path` are taken to be real directories; the walk is
   * what checks the disk. `absent`: the disk does not hold its directory. */
  async explain(path: string, isDirectory: boolean, absent = false): Promise<Explanation> {
    if (!path) return { decision: "included", checkout: null, scope: "", tracked: false };
    const parent = await this.directory(parentOf(path), { absent });
    return this.finish(path, isDirectory, parent);
  }

  /** As `explain`, synchronously, from what is loaded (an invalidated read
   * included): undefined when a `.gitignore` above the path, or the index of
   * a checkout on the way, was never loaded. */
  explainLoaded(path: string, isDirectory: boolean): Explanation | undefined {
    if (!path) return { decision: "included", checkout: null, scope: "", tracked: false };
    const parent = this.directoryLoaded(parentOf(path));
    return parent && this.finish(path, isDirectory, parent);
  }

  private finish(path: string, isDirectory: boolean, parent: DirectoryState | Exclusion): Explanation {
    const checkout = this.checkoutOf(path);
    const scope = checkout ?? "";
    if (!("files" in parent)) return { decision: "excluded", checkout, scope, tracked: false, reason: parent };
    const decided = this.classify(parent, this.child(parent, path.slice(path.lastIndexOf("/") + 1)), isDirectory);
    return { decision: decided.decision, checkout, scope, tracked: decided.tracked, ...(decided.reason ? { reason: decided.reason } : {}) };
  }

  async decide(path: string, isDirectory: boolean, absent = false): Promise<Decision> {
    return (await this.explain(path, isDirectory, absent)).decision;
  }

  /** What excludes `path` (for a tracked-only directory, the ignore rule that
   * would), or null when it is included. */
  async excludedBy(path: string, isDirectory: boolean): Promise<Exclusion | null> {
    return (await this.explain(path, isDirectory)).reason ?? null;
  }

  /** Whether the index of the checkout holding `path` tracks it as a file or link. */
  async isTracked(path: string): Promise<boolean> {
    const checkout = this.checkoutStateOf(path);
    if (!checkout || checkout.root === path) return false;
    await this.ensureCheckout(checkout);
    return checkout.tracked.has(this.fold(path));
  }

  /** Whether the index listed a file until lately, and doesn't any more: Git took
   * it away, as `git rm`, `git stash` and another branch do. */
  async leftIndex(path: string): Promise<boolean> {
    if (await this.isTracked(path)) return false;
    const at = this.checkoutStateOf(path)?.left.get(this.fold(path));
    return at !== undefined && performance.now() - at <= LEFT_MS;
  }

  /** As `isTracked`, synchronously: undefined until the index of the
   * checkout holding `path` has been read (by `isTracked`, `explain`,
   * `decide` or a walk entering the checkout), then from the last read, also
   * while it is invalidated and not read again yet. */
  isTrackedLoaded(path: string): boolean | undefined {
    const checkout = this.checkoutStateOf(path);
    if (!checkout || checkout.root === path) return false;
    if (!checkout.loaded) return undefined;
    return checkout.tracked.has(this.fold(path));
  }

  /** Whether some checkout's index tracks a path at or beneath `directory`:
   * the checkout holding it, or any checkout whose root is it or lies beneath
   * it. A directory nothing explains is new content as a whole. */
  async tracksBeneath(directory: string): Promise<boolean> {
    const { inside, beneath } = this.checkoutsFor(directory);
    for (const checkout of inside ? [inside] : beneath) await this.ensureCheckout(checkout);
    return this.tracksBeneathLoaded(directory)!;
  }

  /** As `tracksBeneath`, synchronously: undefined until the index of each
   * checkout it depends on has been read. */
  tracksBeneathLoaded(directory: string): boolean | undefined {
    const { inside, beneath } = this.checkoutsFor(directory);
    if (inside) {
      if (!inside.loaded) return undefined;
      const key = this.fold(directory);
      return inside.trackedDirs.has(key) || inside.tracked.has(key) || inside.submodules.has(key);
    }
    if (beneath.some((checkout) => !checkout.loaded)) return undefined;
    return beneath.some((checkout) => checkout.tracked.size > 0 || checkout.submodules.size > 0);
  }

  /** The checkouts `tracksBeneath` depends on: the one `directory` lies
   * inside (strictly beneath its root), else every checkout at or beneath it. */
  private checkoutsFor(directory: string): { inside: CheckoutState | null; beneath: CheckoutState[] } {
    const holder = this.checkoutStateOf(directory);
    const key = this.fold(directory);
    if (holder && this.fold(holder.root) !== key) return { inside: holder, beneath: [] };
    if (key && !this.holders.has(key)) return { inside: null, beneath: [] };
    return { inside: null, beneath: [...this.checkouts.entries()].filter(([root]) => within(root, key)).map(([, checkout]) => checkout) };
  }

  // ----- One directory at a time (walk.ts) ---------------------------------

  /** The state of the directory at `path`, or what excludes it. `fresh`
   * checks each `.gitignore` above it and each checkout index on the way
   * against the disk instead of the caches. `absent`: the disk does not hold
   * the directory, so it has no `.gitignore`. */
  async directory(path: string, options: { fresh?: boolean; absent?: boolean } = {}): Promise<DirectoryState | Exclusion> {
    if (options.fresh || !path) {
      let state = await this.rootDirectory({ fresh: options.fresh });
      if (!path) return state;
      for (const name of path.split("/")) {
        const child = this.child(state, name);
        const decided = this.classify(state, child, true);
        if (decided.decision === "excluded") return decided.reason!;
        state = await this.enter(state, child, decided, { fresh: options.fresh });
      }
      return state;
    }
    const known = this.states.get(path);
    if (known) {
      this.states.delete(path);
      this.states.set(path, known);
      return known;
    }
    const forgotten = this.statesForgotten;
    const parent = await this.directory(parentOf(path));
    let state = parent;
    if ("files" in parent) {
      const child = this.child(parent, path.slice(path.lastIndexOf("/") + 1));
      const decided = this.classify(parent, child, true);
      state = decided.decision === "excluded" ? decided.reason! : await this.enter(parent, child, decided, options.absent ? { ignore: null } : {});
    }
    // Not when something it may come from changed meanwhile.
    if (forgotten === this.statesForgotten) {
      this.states.set(path, state);
      if (this.states.size > STATES_KEPT) this.states.delete(this.states.keys().next().value!);
    }
    return state;
  }

  private directoryLoaded(path: string): DirectoryState | Exclusion | undefined {
    const slot = this.ignores.get("");
    if (!slot) return undefined;
    let state = this.state(null, null, null, slot);
    if (!path) return state;
    for (const name of path.split("/")) {
      const child = this.child(state, name);
      const decided = this.classify(state, child, true);
      if (decided.decision === "excluded") return decided.reason!;
      const checkout = this.isCheckoutRoot(child.path) ? this.checkouts.get(this.fold(child.path))! : null;
      if (checkout && !checkout.loaded) return undefined;
      const childSlot = decided.decision === "included" ? this.ignores.get(child.path) : NO_IGNORE;
      if (!childSlot) return undefined;
      state = this.state(state, child, decided, childSlot, checkout);
    }
    return state;
  }

  /** The workspace root's state. `ignore` is what a listing of the root says
   * about its `.gitignore`. */
  async rootDirectory(options: { ignore?: IgnoreHint; fresh?: boolean } = {}): Promise<DirectoryState> {
    return this.state(null, null, null, await this.ignoreOf("", options));
  }

  /** A directory entry of `parent`, by its name (a string, or the bytes of a
   * name that is not valid UTF-8). */
  child(parent: DirectoryState, name: string | Uint8Array): ChildRef {
    return childRef(parent, name);
  }

  /** Decides one entry of `parent`: a file or link (`isDirectory` false) or
   * a directory. Synchronous: everything it needs is in `parent`. */
  classify(parent: DirectoryState, child: ChildRef, isDirectory: boolean): ChildDecision {
    const name = child.name;
    if (name !== null) {
      if (!parent.path && isPlatformRootEntry(name)) return { decision: "excluded", tracked: false, reason: { kind: "platform", path: child.path } };
      if (parent.isCheckoutRoot && isCheckoutGitEntry(name)) return { decision: "excluded", tracked: false, reason: { kind: "checkout-git", path: child.path, checkout: parent.path } };
      // Deeper in a checkout, a gitfile is a submodule's or a worktree's
      // Git data (`gitdir: <a path of this worker>`); Git never tracks a
      // `.git` entry. A `.git` directory is a cloned repository's: content.
      if (!isDirectory && parent.checkout && !parent.isCheckoutRoot && isCheckoutGitEntry(name))
        return { decision: "excluded", tracked: false, reason: { kind: "gitfile", path: child.path, checkout: parent.checkout.root } };
      if (APPLY_TEMPORARY.test(name)) return { decision: "excluded", tracked: false, reason: { kind: "temporary", path: child.path } };
      if (!parent.checkout && isKeptAsideEntry(parent.path, name)) return { decision: "excluded", tracked: false, reason: { kind: "kept", path: child.path } };
    }
    const checkout = parent.checkout;
    let key: string | null = null;
    let tracked = false;
    if (checkout) {
      key = this.trackedKey(child);
      if (checkout.submodules.size && checkout.submodules.has(key)) return { decision: "excluded", tracked: false, reason: { kind: "submodule", path: child.path, checkout: checkout.root } };
      tracked = !isDirectory && checkout.tracked.has(key);
    }
    if (parent.trackedOnly) {
      if (tracked) return INCLUDED_TRACKED;
      return { decision: isDirectory && this.holdsTracked(checkout, key, child) ? "tracked-only" : "excluded", tracked: false, reason: parent.reason! };
    }
    // Tracked paths are synchronized whatever the rules say.
    if (tracked) return INCLUDED_TRACKED;
    if (parent.unread) return { decision: isDirectory && this.holdsTracked(checkout, key, child) ? "tracked-only" : "excluded", tracked: false, reason: { kind: "unread", ...parent.unread } };
    const match = this.lastMatch(parent, child, isDirectory);
    if (!match || match.pattern.negative) return INCLUDED;
    const reason: Exclusion = { kind: "ignored", path: child.path, rule: match.file.rule(match.pattern) };
    return { decision: isDirectory && this.holdsTracked(checkout, key, child) ? "tracked-only" : "excluded", tracked: false, reason };
  }

  /** Whether a directory holds tracked paths, gitlinks or checkout roots. */
  private holdsTracked(checkout: CheckoutState | null, key: string | null, child: ChildRef): boolean {
    return (checkout !== null && key !== null && checkout.trackedDirs.has(key)) || (child.name !== null && this.holders.has(this.fold(child.path)));
  }

  /** Whether `child` of `parent` could be synchronized at all, whatever it
   * turns out to be on disk: false when it is excluded both as a file and as
   * a directory. Lets a walk skip `lstat` in a tracked-only directory. */
  mayInclude(parent: DirectoryState, child: ChildRef): boolean {
    return this.classify(parent, child, false).decision !== "excluded" || this.classify(parent, child, true).decision !== "excluded";
  }

  /** The state of `child`, an included or tracked-only directory of `parent`.
   * `ignore` is what a listing of `child` says about its `.gitignore` (left
   * out, the disk is checked when nothing is cached, or always when `fresh`);
   * `fresh` also checks a checkout's index and `info/exclude` against the
   * disk when `child` is its root. */
  async enter(parent: DirectoryState, child: ChildRef, decided: ChildDecision, options: { ignore?: IgnoreHint; fresh?: boolean } = {}): Promise<DirectoryState> {
    if (child.name === null || decided.decision === "excluded") throw new Error("Only an included or tracked-only directory can be entered");
    const checkout = this.isCheckoutRoot(child.path) ? this.checkouts.get(this.fold(child.path))! : null;
    if (checkout) await this.ensureCheckout(checkout, options.fresh);
    const slot = decided.decision === "included" ? await this.ignoreOf(child.path, options) : NO_IGNORE;
    return this.state(parent, child, decided, slot, checkout);
  }

  private state(parent: DirectoryState | null, child: ChildRef | null, decided: ChildDecision | null, slot: IgnoreSlot, root: CheckoutState | null = null): DirectoryState {
    const file = slot.file && !slot.file.empty ? slot.file : null;
    const files = parent ? (file ? [...parent.files, file] : parent.files) : file ? [file] : [];
    const path = child?.path ?? "";
    const unread = parent?.unread ?? unreadOf(path, ".gitignore", slot) ?? (root ? unreadOf(path, "info/exclude", root.exclude) : undefined);
    return {
      path,
      bytes: child?.bytes ?? EMPTY,
      trackedOnly: decided?.decision === "tracked-only",
      ...(decided?.reason ? { reason: decided.reason } : {}),
      files,
      exclude: root ? root.exclude.file : (parent?.exclude ?? null),
      checkout: root ?? parent?.checkout ?? null,
      isCheckoutRoot: !!root,
      ...(unread ? { unread } : {}),
    };
  }

  /** The key of a path in its checkout's sets: the workspace path (ASCII-folded on a case-insensitive filesystem). */
  private trackedKey(child: ChildRef): string {
    if (child.name !== null) return this.fold(child.path);
    return rawKey(this.caseInsensitive ? foldBytes(child.bytes) : child.bytes);
  }

  private lastMatch(parent: DirectoryState, child: ChildRef, isDirectory: boolean): { file: IgnoreFile; pattern: IgnorePattern } | null {
    for (let index = parent.files.length - 1; index >= 0; index--) {
      const file = parent.files[index]!;
      const pattern = file.lastMatch(child.bytes, child.basename, isDirectory, this.caseInsensitive);
      if (pattern) return { file, pattern };
    }
    const exclude = parent.exclude;
    const pattern = exclude?.lastMatch(child.bytes, child.basename, isDirectory, this.caseInsensitive);
    return exclude && pattern ? { file: exclude, pattern } : null;
  }

  // ----- .gitignore files ----------------------------------------------------

  private async ignoreOf(directory: string, options: { ignore?: IgnoreHint; fresh?: boolean }): Promise<IgnoreSlot> {
    let hint = options.ignore;
    if (hint === undefined) {
      if (!options.fresh) {
        const known = this.ignores.get(directory), loading = this.ignoreLoads.get(directory);
        if (known && !known.problem) return known;
        if (loading) return loading;
      }
      // No listing to go by: the file's stat decides whether what is cached still holds.
      const name = ".gitignore";
      const stat = await fs.lstat(nodePath.join(this.root, directory, name), { bigint: true }).catch((error: NodeJS.ErrnoException) => error);
      if (stat instanceof Error) {
        if (stat.code === "ENOENT" || stat.code === "ENOTDIR") hint = null;
        else return this.remember(directory, unreadSlot(stat));
      } else hint = { name, stat };
    }
    if (hint?.error) return this.remember(directory, unreadSlot(hint.error as NodeJS.ErrnoException));
    if (hint === null || !hint.stat) {
      const missing = await this.rulesOfMissing?.(directory);
      if (!missing) return this.remember(directory, NO_IGNORE);
      const key = `missing:${missing.id}`, known = this.ignores.get(directory);
      return known?.key === key ? known : this.remember(directory, { key, file: IgnoreFile.parse(missing.content, { directory, source: joinPath(directory, ".gitignore") }) });
    }
    const stat = hint.stat;
    // Git reads no patterns from a symbolic link or a directory named `.gitignore`.
    if (!stat.isFile()) return this.remember(directory, { key: `other:${statKey(stat)}`, file: null });
    const known = this.ignores.get(directory) ?? (await this.ignoreLoads.get(directory));
    if (known && known.key === statKey(stat)) return known;
    return this.loadIgnore(directory, hint.name);
  }

  private remember(directory: string, slot: IgnoreSlot): IgnoreSlot {
    this.noteRead(".gitignore", directory, slot);
    this.ignoreLoads.delete(directory);
    const before = this.ignores.get(directory);
    this.ignores.set(directory, slot);
    if (before && before !== slot) this.forgetStates();
    return slot;
  }

  private noteRead(source: UnreadRules["source"], directory: string, slot: IgnoreSlot) {
    if (slot.problem) this.unread[source].add(directory);
    else if (this.unread[source].delete(directory)) this.readAgain.add(directory);
  }
  /** The directories whose ignore rules could be read again since the last
   * call. Meanwhile nothing beneath them that is not tracked was decided. */
  takeReadAgain(): string[] {
    const directories = [...this.readAgain];
    this.readAgain.clear();
    return directories;
  }

  private loadIgnore(directory: string, name: string): Promise<IgnoreSlot> {
    const load: Promise<IgnoreSlot> = readIgnoreFile(nodePath.join(this.root, directory, name), directory, joinPath(directory, name)).then((slot) => {
      if (this.ignoreLoads.get(directory) === load) this.remember(directory, slot);
      return slot;
    });
    this.ignoreLoads.set(directory, load);
    return load;
  }

  // ----- Checkouts -----------------------------------------------------------

  private async ensureCheckout(checkout: CheckoutState, fresh = false): Promise<void> {
    if (checkout.loading) return checkout.loading;
    if (!fresh && !checkout.dirty && checkout.loaded) return;
    checkout.loading = this.loadCheckout(checkout).finally(() => {
      checkout.loading = null;
    });
    return checkout.loading;
  }

  /** Loads the checkout's tracked paths and `info/exclude`, as far as their
   * files changed since the last read. */
  async loadCheckout(checkout: CheckoutState): Promise<void> {
    // An invalidation while this runs marks the checkout dirty again.
    checkout.dirty = checkout.held = false;
    const load = ++this.loadsBegun;
    const { gitDir, commonDir } = checkout.spec, exclude = checkout.exclude;
    if (commonDir) {
      const file = nodePath.join(commonDir, "info", "exclude");
      const st = await fs.stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => error);
      if (st instanceof Error) checkout.exclude = st.code === "ENOENT" || st.code === "ENOTDIR" ? NO_IGNORE : unreadSlot(st);
      else if (!st.isFile()) checkout.exclude = NO_IGNORE;
      else if (checkout.exclude.key !== statKey(st)) checkout.exclude = await readIgnoreFile(file, checkout.root, file, true);
      // Read again at the next use.
      if (checkout.exclude.problem) checkout.dirty = true;
      this.noteRead("info/exclude", checkout.root, checkout.exclude);
    } else checkout.exclude = NO_IGNORE;
    if (checkout.exclude !== exclude) this.forgetStates();
    if (!gitDir) {
      checkout.status = { state: "none" };
      checkout.tracked = new Set();
      checkout.trackedDirs = new Set();
      checkout.submodules = new Set();
      checkout.modes = new Map();
      return;
    }
    const index = nodePath.join(gitDir, "index");
    const unread = (error: NodeJS.ErrnoException) => {
      if (keptForNow(error)) {
        checkout.dirty = checkout.held = true;
        this.forgetStates();
      }
      keepLastRead(checkout, error.code === "ENOENT" ? "the index does not exist" : `the index could not be read (${error.code})`);
    };
    for (let attempt = 1; ; attempt++) {
      const st = await fs.stat(index, { bigint: true }).catch((error: NodeJS.ErrnoException) => error);
      if (st instanceof Error) return unread(st);
      const key = statKey(st);
      if (key === checkout.indexKey && checkout.status.state === "loaded") return void (checkout.indexLoad = load);
      // Git does not verify an index's checksum when it reads one, so a
      // damaged index can list nonsense without failing: verify it here.
      const content = await fs.readFile(index).catch((error: NodeJS.ErrnoException) => error);
      if (content instanceof Error) return unread(content);
      if (!indexChecksumHolds(content)) {
        if (attempt < 3 && (await sameStat(index, key)) === false) continue;
        return keepLastRead(checkout, "the index is damaged: its checksum does not match its content");
      }
      let listing: { code: number; stdout: Buffer; stderr: Buffer };
      try {
        // Read-only, with the Git directory named explicitly: never a
        // repository found by searching upward from a checkout whose `.git`
        // file is missing or wrong.
        listing = await gitTransportResult(gitDir, [`--git-dir=${gitDir}`, "ls-files", "-z", "--stage"], null, { timeoutMs: this.gitTimeoutMs });
      } catch (error) {
        return keepLastRead(checkout, `git ls-files failed: ${(error as Error).message}`.slice(0, 300));
      }
      // The index Git listed must be the one verified: Git replaces it whole
      // (a new file renamed into place), so an unchanged stat means the same file.
      if (!(await sameStat(index, key))) {
        if (attempt < 3) continue;
        checkout.dirty = true;
        // Read again at the next use, which a state kept from now on would spare.
        this.forgetStates();
        return keepLastRead(checkout, "the index kept changing while it was read");
      }
      if (listing.code !== 0) {
        const said = listing.stderr.toString("utf8").trim().split("\n").pop()?.slice(0, 240);
        return keepLastRead(checkout, `git ls-files exited with code ${listing.code}${said ? `: ${said}` : ""}`);
      }
      const parsed = parseStageListing(listing.stdout, this.caseInsensitive, checkout.root), now = performance.now();
      for (const file of checkout.tracked) if (!parsed.tracked.has(file)) checkout.left.set(file, now);
      for (const [file, at] of checkout.left) if (now - at > LEFT_MS || parsed.tracked.has(file)) checkout.left.delete(file);
      checkout.tracked = parsed.tracked;
      checkout.trackedDirs = parsed.trackedDirs;
      checkout.submodules = parsed.submodules;
      checkout.modes = parsed.modes;
      checkout.indexKey = key;
      checkout.indexLoad = load;
      checkout.status = { state: "loaded", paths: parsed.tracked.size, submodules: parsed.submodules.size };
      this.forgetStates();
      return;
    }
  }
}

/** Whether the file's stat still has `key`. */
const sameStat = (file: string, key: string) => fs.stat(file, { bigint: true }).then((st) => statKey(st) === key, () => false);

/** Whether an index file ends with the checksum of what precedes it: SHA-1
 * or SHA-256, or the all-zero trailer `index.skipHash` writes. */
function indexChecksumHolds(index: Buffer): boolean {
  if (index.length < 12 + 20 || index.toString("latin1", 0, 4) !== "DIRC") return false;
  for (const [algorithm, length] of [["sha1", 20], ["sha256", 32]] as const) {
    if (index.length < 12 + length) continue;
    const trailer = index.subarray(index.length - length);
    if (trailer.every((byte) => byte === 0)) return true;
    if (createHash(algorithm).update(index.subarray(0, index.length - length)).digest().equals(trailer)) return true;
  }
  return false;
}

/** The entry `name` (a string, or the bytes of a name that is not valid
 * UTF-8) of the directory at `directory.path`, whose UTF-8 is
 * `directory.bytes`. `nameBytes`, when given, is the name's UTF-8. */
export function childRef(directory: { readonly path: string; readonly bytes: Uint8Array }, name: string | Uint8Array, nameBytes?: Uint8Array): ChildRef {
  const text = typeof name === "string" ? name : null;
  const own = nameBytes ?? (typeof name === "string" ? encoder.encode(name) : name);
  let bytes: Uint8Array = own;
  if (directory.path) {
    bytes = Buffer.allocUnsafe(directory.bytes.length + 1 + own.length);
    bytes.set(directory.bytes, 0);
    bytes[directory.bytes.length] = 0x2f;
    bytes.set(own, directory.bytes.length + 1);
  }
  const path = text !== null ? joinPath(directory.path, text) : evidenceName(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return { name: text, path, bytes, basename: bytes.length - own.length };
}

/** The index could not be read: keep the last good read, and say so. */
function keepLastRead(checkout: CheckoutState, problem: string) {
  if (checkout.indexKey !== null) checkout.status = { state: "stale", problem, paths: checkout.tracked.size, submodules: checkout.submodules.size };
  else checkout.status = { state: "unreadable", problem };
}

/** Reads one ignore file. A `.gitignore` is never followed through a
 * symbolic link (Git's `open_nofollow`); `info/exclude` is (`follow`). */
async function readIgnoreFile(file: string, directory: string, source: string, follow = false): Promise<IgnoreSlot> {
  let handle: fs.FileHandle;
  try {
    // Windows has no O_NOFOLLOW: a link is told by its name's own stat.
    if (!follow && process.platform === "win32" && (await fs.lstat(file)).isSymbolicLink()) return { key: "link", file: null };
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return NO_IGNORE;
    if (code === "ELOOP") return { key: "link", file: null };
    return unreadSlot(error as NodeJS.ErrnoException);
  }
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return { key: `other:${statKey(st)}`, file: null };
    if (st.size > BigInt(WORKSPACE_LIMITS.fileBytes)) return { key: statKey(st), file: null, problem: `is larger than the file limit (${WORKSPACE_LIMITS.fileBytes / 1024 / 1024} MiB), so its rules were not applied` };
    const content = await handle.readFile();
    return { key: statKey(st), file: IgnoreFile.parse(content, { directory, source }) };
  } catch (error) {
    return unreadSlot(error as NodeJS.ErrnoException);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Adds every directory above `path` and beneath the checkout root (whose
 * path is `rootLength` long) to `into`. */
function addParents(into: Set<string>, path: string, rootLength: number) {
  for (let slash = path.lastIndexOf("/"); slash > rootLength; slash = path.lastIndexOf("/", slash - 1)) {
    const directory = path.slice(0, slash);
    if (into.has(directory)) return;
    into.add(directory);
  }
}

/** One entry of it that is no ordinary file: `<mode> <id> <stage>`. */
const indexMode = (path: string, record: string): IndexMode => {
  const [mode, id] = record.split(" ", 2) as [FileMode, string];
  return { path, mode, ...(mode === "120000" ? { link: id } : {}) };
};
/** `git ls-files -z --stage` of the checkout at `root`: `<mode> <id>
 * <stage>\t<path>\0` per entry, keyed by workspace path. A conflicted path
 * appears once per stage; a gitlink at any stage makes it a submodule. */
export function parseStageListing(output: Buffer, caseInsensitive: boolean, root: string): { tracked: Set<string>; trackedDirs: Set<string>; submodules: Set<string>; modes: Map<string, IndexMode> } {
  const tracked = new Set<string>(), trackedDirs = new Set<string>(), submodules = new Set<string>(), modes = new Map<string, IndexMode>();
  const prefix = caseInsensitive ? asciiFold(`${root}/`) : `${root}/`;
  let text: string | null = null;
  try {
    text = utf8.decode(output);
  } catch {
    // Some name is not UTF-8: entry by entry below.
  }
  if (text !== null) {
    for (const record of text.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const path = prefix + (caseInsensitive ? asciiFold(record.slice(tab + 1)) : record.slice(tab + 1));
      (record.startsWith("160000 ") ? submodules : tracked).add(path);
      if (record.startsWith("100755 ") || record.startsWith("120000 ")) modes.set(path, indexMode(`${root}/${record.slice(tab + 1)}`, record));
      addParents(trackedDirs, path, root.length);
    }
    return { tracked, trackedDirs, submodules, modes };
  }
  const head = Buffer.from(prefix);
  const keyOf = (bytes: Uint8Array) => {
    try {
      return prefix + utf8.decode(bytes);
    } catch {
      return rawKey(Buffer.concat([head, bytes]));
    }
  };
  let start = 0;
  while (start < output.length) {
    let end = output.indexOf(0, start);
    if (end < 0) end = output.length;
    const record = output.subarray(start, end);
    start = end + 1;
    const tab = record.indexOf(0x09);
    if (tab < 0) continue;
    const name = caseInsensitive ? foldBytes(record.subarray(tab + 1)) : record.subarray(tab + 1);
    const mode = record.subarray(0, 7).toString("latin1"), key = keyOf(name);
    (mode === "160000 " ? submodules : tracked).add(key);
    if (mode === "100755 " || mode === "120000 ") modes.set(key, indexMode(`${root}/${record.subarray(tab + 1).toString("utf8")}`, record.subarray(0, tab).toString("latin1")));
    for (let slash = name.lastIndexOf(0x2f); slash > 0; slash = name.lastIndexOf(0x2f, slash - 1)) trackedDirs.add(keyOf(name.subarray(0, slash)));
  }
  return { tracked, trackedDirs, submodules, modes };
}

/** Whether the filesystem holding `directory` ignores letter case: creates a
 * probe file there, looks it up by its upper-case name, removes it. Name a
 * directory outside the synchronized tree on the same filesystem (or probe
 * before the watcher starts): the probe file is briefly visible. */
export async function probeCaseInsensitive(directory: string): Promise<boolean> {
  const name = `.r5d-case-probe-${randomBytes(8).toString("hex")}`;
  const file = nodePath.join(directory, name);
  const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const created = await handle.stat({ bigint: true });
    const other = await fs.lstat(nodePath.join(directory, name.toUpperCase()), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return !!other && other.ino === created.ino && other.dev === created.dev;
  } finally {
    await handle.close();
    await fs.rm(file, { force: true });
  }
}

/** A short sentence for evidence: why `reason` keeps a path out. */
export function describeExclusion(reason: Exclusion): string {
  switch (reason.kind) {
    case "platform":
      return `${JSON.stringify(reason.path)} is one of the workspace root's platform directories, which are never synchronized`;
    case "checkout-git":
      return `${JSON.stringify(reason.path)} is the checkout's own .git, which is never synchronized`;
    case "gitfile":
      return `${JSON.stringify(reason.path)} is a gitfile in ${JSON.stringify(reason.checkout)} (a submodule's or a worktree's Git data), which is never synchronized`;
    case "temporary":
      return `${JSON.stringify(reason.path)} is a temporary file of the workspace synchronization, which is never synchronized`;
    case "kept":
      return `${JSON.stringify(reason.path)} holds checkouts of branches a restore of the server's database lost, which this worker moved aside and never synchronizes`;
    case "submodule":
      return `${JSON.stringify(reason.path)} is a submodule of ${JSON.stringify(reason.checkout)}, which is never synchronized`;
    case "ignored":
      return `${JSON.stringify(reason.path)} is ignored by ${JSON.stringify(reason.rule.pattern)} (${reason.rule.source}:${reason.rule.line})`;
    case "unread":
      return `the ${reason.source} of ${JSON.stringify(reason.path || ".")} ${reason.problem}, so whether it ignores the path is not known`;
  }
}
