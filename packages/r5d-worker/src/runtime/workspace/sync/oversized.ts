/**
 * Files each worker has from its own Git checkout, never synchronized:
 * - tracked files over the file limit (`WORKSPACE_LIMITS.fileBytes`): a
 *   blob over it in the index, or a Git LFS pointer to content over it;
 * - on a worker whose Git does not run Git LFS, the tracked files at paths
 *   whose `filter` attribute is `lfs`: its Git checks their pointers out,
 *   and it must never receive their real content (`git commit -a` would
 *   commit it past Git LFS).
 *
 * The engine treats them as no opinion and keeps them following the
 * worker's own index (engine.ts, `gitProvidedStep`). This module lists
 * them (`listIndex`), tells Git LFS pointers and attributes apart
 * (`lfsPointerSize`, `holdsLfsPointer`, `lfsFiltered`, `lfsFilteredByFiles`), finds out
 * whether this worker's Git runs Git LFS (`lfsSetup`), downloads Git LFS
 * content (`downloadLfsContent`), and writes files from the index or asks
 * Git whether they match it (`checkoutFromIndex`, `modifiedOf`).
 */
import fs from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { executableFile } from "../../shell-command";
import { git, gitStream, gitTransportResult } from "../files";
import { gitPathWith, gitProgram } from "../git-program";
import { removeDirectory, WINDOWS } from "../host-files";
import { diskRules, unheldPath } from "./disk-rules";
import { WORKSPACE_LIMITS, type FileMode } from "./format";

/** LFS pointer files are about 130 bytes. */
export const POINTER_BYTES = { min: 100, max: 200 } as const;
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize ([0-9]{1,16})\n?$/;
/** The object a Git LFS pointer file names, or null when `content` is no
 * pointer. */
export function lfsPointerOf(content: Uint8Array): { oid: string; size: number } | null {
  if (content.length < POINTER_BYTES.min || content.length > POINTER_BYTES.max) return null;
  const match = LFS_POINTER.exec(Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString("latin1"));
  return match ? { oid: match[1]!, size: Number(match[2]) } : null;
}
/** The content size a Git LFS pointer file names, or null when `content`
 * is no pointer. */
export function lfsPointerSize(content: Uint8Array): number | null {
  return lfsPointerOf(content)?.size ?? null;
}
/** Paths per `git checkout`, `git check-attr` and `git diff-files`; on
 * Windows, whose command lines hold 32,767 characters, fewer long ones. */
const BATCH = 100;
const BATCH_CHARACTERS = WINDOWS ? 20_000 : Infinity;
function* batchesOf(paths: readonly string[]): Generator<string[]> {
  let batch: string[] = [], characters = 0;
  for (const file of paths) {
    if (batch.length === BATCH || (batch.length && characters + file.length > BATCH_CHARACTERS)) {
      yield batch;
      batch = [];
      characters = 0;
    }
    batch.push(file);
    characters += file.length + 3;
  }
  if (batch.length) yield batch;
}

/** A pointer candidate's verdict by its blob id (blobs never change): the
 * content size a Git LFS pointer names, or null for no pointer. */
export type PointerCache = Map<string, number | null>;
const POINTER_CACHE_ENTRIES = 100_000;
/** Records one verdict, the cache kept bounded. */
export function rememberPointer(cache: PointerCache, id: string, named: number | null) {
  if (cache.size >= POINTER_CACHE_ENTRIES) cache.clear();
  cache.set(id, named);
}

/** What a worker had of one file from its own Git: the index blob it wrote
 * there or found there unchanged, and the file's size, mtime, ctime and
 * inode then (ctime too: an in-place edit that restores the mtime, `touch
 * -r` or `rsync -t --inplace`, still changes it, as Git's index sees).
 * `unlisted`: since when the index no longer lists the path (kept for an
 * unstage); `local`: kept as a local file nobody synchronizes. */
export type ProvidedRecord = { blob: string; size: number; mtime: string; ctime?: string; ino: string; unlisted?: number; local?: true };
export const recordOf = (blob: string, st: BigIntStats): ProvidedRecord => ({ blob, size: Number(st.size), mtime: String(st.mtimeNs), ctime: String(st.ctimeNs), ino: String(st.ino) });
/** Whether the file is as its record saw it. A record without a ctime (a
 * build before it was kept) counts as changed. */
export const sameAsRecord = (record: ProvidedRecord, st: BigIntStats) =>
  st.isFile() && record.size === Number(st.size) && record.mtime === String(st.mtimeNs) && record.ctime === String(st.ctimeNs) && record.ino === String(st.ino);
/** Whether two stats of one path show the same file, unchanged. */
export const sameStatOf = (left: BigIntStats, right: BigIntStats) =>
  left.isFile() && right.isFile() && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs && left.ino === right.ino;
/** Whether two records (either may be absent) say the same. */
export const sameRecord = (left: ProvidedRecord | undefined, right: ProvidedRecord | undefined) =>
  left === right ||
  (!!left && !!right && left.blob === right.blob && left.size === right.size && left.mtime === right.mtime && left.ctime === right.ctime && left.ino === right.ino && left.unlisted === right.unlisted && left.local === right.local);
/** Records of unlisted paths kept per checkout, the oldest dropped first. */
export const UNLISTED_RECORDS = 1000;

/** What the index of a checkout holds that matters here, by path
 * (relative to the checkout) and index blob. */
export type IndexListing = {
  /** Tracked files over the limit: a blob over it, or a Git LFS pointer to
   * content over it. */
  oversized: Map<string, string>;
  /** Of `oversized`, those whose blob is a Git LFS pointer. */
  lfsOversized: Set<string>;
  /** Other tracked files whose blob is a Git LFS pointer. */
  pointers: Map<string, string>;
  /** The blob of each of `want` that the index lists. */
  ids: Map<string, string>;
};

/** Lists the checkout at `cwd` (`git ls-files --format`); null when Git
 * cannot (no index yet, or a Git without `--format`). Pointer candidates
 * (blobs of a pointer's size) are read once per blob id (`cache`). */
export async function listIndex(cwd: string, gitDir: string, cache: PointerCache, want: ReadonlySet<string> = new Set()): Promise<IndexListing | null> {
  const limit = WORKSPACE_LIMITS.fileBytes;
  const listing: IndexListing = { oversized: new Map(), lfsOversized: new Set(), pointers: new Map(), ids: new Map() };
  const candidates: Array<{ id: string; path: string }> = [];
  let rest = "";
  const code = await gitStream(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "ls-files", "-z", "--format=%(objectmode) %(objectsize) %(objectname) %(path)"], async (chunk) => {
    const records = (rest + chunk.toString("utf8")).split("\0");
    rest = records.pop()!;
    for (const record of records) {
      const match = /^([0-7]+) ([0-9]+) ([0-9a-f]{40,64}) (.+)$/s.exec(record);
      if (!match) continue;
      const [, mode, sizeText, id, file] = match as unknown as [string, string, string, string, string];
      if (want.has(file)) listing.ids.set(file, id);
      // Regular files only: a gitlink or a symbolic link is never one of these.
      if (mode !== "100644" && mode !== "100755") continue;
      const size = Number(sizeText);
      if (size > limit) listing.oversized.set(file, id);
      else if (size >= POINTER_BYTES.min && size <= POINTER_BYTES.max) candidates.push({ id, path: file });
    }
  }, { timeoutMs: 120_000 }).catch(() => -1);
  if (code !== 0) return null;
  const unknown = [...new Set(candidates.map((candidate) => candidate.id))].filter((id) => !cache.has(id));
  if (unknown.length) {
    if (cache.size + unknown.length > POINTER_CACHE_ENTRIES) cache.clear();
    // `<id> blob <size>\n<content>\n` per object, read as it comes.
    let held = Buffer.alloc(0);
    const read = await gitStream(cwd, ["--git-dir", gitDir, "cat-file", "--batch"], async (chunk) => {
      held = Buffer.concat([held, chunk]);
      for (;;) {
        const newline = held.indexOf(0x0a);
        if (newline < 0) return;
        const header = /^([0-9a-f]{40,64}) (\w+) ([0-9]+)$/.exec(held.toString("latin1", 0, newline));
        if (!header) {
          held = held.subarray(newline + 1);
          continue;
        }
        const size = Number(header[3]);
        if (held.length < newline + 1 + size + 1) return;
        const content = held.subarray(newline + 1, newline + 1 + size);
        held = held.subarray(newline + 1 + size + 1);
        cache.set(header[1]!, lfsPointerSize(content));
      }
    }, { timeoutMs: 120_000, input: `${unknown.join("\n")}\n` }).catch(() => -1);
    if (read !== 0) return null;
  }
  for (const candidate of candidates) {
    const named = cache.get(candidate.id);
    if (named == null) continue;
    if (named > limit) {
      listing.oversized.set(candidate.path, candidate.id);
      listing.lfsOversized.add(candidate.path);
    } else listing.pointers.set(candidate.path, candidate.id);
  }
  return listing;
}

/** How this worker's Git runs Git LFS: the `git-lfs` program and the
 * user's own `filter.lfs.*` configuration (global or system, as its
 * checkouts use it), passed on to the private Git as `-c` options. Null
 * where it does not: no `git-lfs`, or no filter configured (`git lfs
 * install` never ran), so its checkouts hold the pointers. */
export type LfsSetup = { binary: string; config: string[] };
let lfsKnown: { at: number; value: LfsSetup | null } | null = null;
const LFS_SETUP_TTL_MS = 60_000;
export function lfsSetup(): LfsSetup | null {
  if (lfsKnown && Date.now() - lfsKnown.at < LFS_SETUP_TTL_MS) return lfsKnown.value;
  let value: LfsSetup | null = null;
  const binary = lfsBinary();
  if (binary) {
    const listed = spawnSync(WINDOWS ? gitProgram().file : "git", ["config", "--get-regexp", "^filter\\.lfs\\."], { encoding: "utf8", timeout: 10_000, windowsHide: true, env: { ...process.env, HOME: process.env.HOME ?? os.homedir() } });
    const settings = new Map<string, string>();
    for (const line of (listed.status === 0 ? listed.stdout : "").split("\n")) {
      const space = line.indexOf(" ");
      if (space > 0) settings.set(line.slice(0, space), line.slice(space + 1));
    }
    if (settings.has("filter.lfs.process") || settings.has("filter.lfs.smudge"))
      value = { binary, config: [...settings].flatMap(([key, setting]) => ["-c", `${key}=${setting}`]) };
  }
  lfsKnown = { at: Date.now(), value };
  return value;
}
/** The `git-lfs` that this user's Git runs. On Windows it is part of Git for
 * Windows, beside its `git.exe`, which adds that directory to the search path
 * of what it starts; the user's own Path need not name it. */
function lfsBinary(): string | null {
  if (typeof Bun === "undefined") return null;
  const onPath = Bun.which("git-lfs");
  if (onPath || !WINDOWS) return onPath;
  try {
    const own = path.join(path.dirname(gitProgram().file), "git-lfs.exe");
    return executableFile(own) ? own : null;
  } catch {
    return null;
  }
}
/** The private Git's environment for Git LFS: where `git-lfs` is found. */
const lfsEnv = (lfs: LfsSetup | null) => (lfs ? { env: { PATH: gitPathWith(path.dirname(lfs.binary)) } } : {});

/** Of `paths` (relative to the checkout at `cwd`), those whose `filter`
 * attribute is `lfs` (`git check-attr`: the checkout's `.gitattributes`
 * files and its repository's `info/attributes`; the private Git reads no
 * global or system configuration); null when Git fails. */
export async function lfsFiltered(cwd: string, gitDir: string, paths: readonly string[]): Promise<Set<string> | null> {
  const filtered = new Set<string>();
  for (const batch of batchesOf(paths)) {
    let output: Buffer;
    try {
      output = await git(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "check-attr", "-z", "filter", "--", ...batch], undefined, undefined, undefined, { timeoutMs: 60_000 });
    } catch {
      return null;
    }
    // `<path>\0filter\0<value>\0` per path.
    const fields = output.toString("utf8").split("\0");
    for (let at = 0; at + 2 < fields.length; at += 3) if (fields[at + 2] === "lfs") filtered.add(fields[at]!);
  }
  return filtered;
}

/** As `lfsFiltered`, for many paths at once: `git check-attr --stdin`, one
 * process per 20,000 paths. Null when Git fails. */
export async function lfsFilteredStdin(cwd: string, gitDir: string, paths: readonly string[]): Promise<Set<string> | null> {
  const filtered = new Set<string>();
  for (let index = 0; index < paths.length; index += 20_000) {
    let output: Buffer;
    try {
      output = await git(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "check-attr", "--stdin", "-z", "filter"], `${paths.slice(index, index + 20_000).join("\0")}\0`, undefined, undefined, { timeoutMs: 120_000 });
    } catch {
      return null;
    }
    const fields = output.toString("utf8").split("\0");
    for (let at = 0; at + 2 < fields.length; at += 3) if (fields[at + 2] === "lfs") filtered.add(fields[at]!);
  }
  return filtered;
}
/** Whether attribute text names the lfs filter (a rule or a macro). */
export const NAMES_LFS_FILTER = /filter\s*=\s*lfs\b/;

/** As `lfsFiltered`, for a checkout not installed yet: by the
 * `.gitattributes` files of the tree it is written from (`attributes`,
 * paths relative to the checkout), which are written to a scratch work
 * tree beside an empty scratch repository in `scratch` for `git
 * check-attr`. Null when Git fails. */
export async function lfsFilteredByFiles(
  scratch: string,
  attributes: ReadonlyArray<{ path: string; data: Uint8Array }>,
  paths: readonly string[],
  // `info`: a repository's `info/attributes`, which Git reads before every
  // `.gitattributes` (written to the scratch repository's own).
  // `ignoreCase`: the checkout's file system folds case, so patterns match
  // as its Git's do (`core.ignorecase`), not as the state directory's.
  options: { info?: Uint8Array; ignoreCase?: boolean } = {},
): Promise<Set<string> | null> {
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(path.join(scratch, "attributes-"));
  try {
    const repository = path.join(directory, "repository.git"), tree = path.join(directory, "tree");
    await git(directory, ["init", "-q", "--bare", repository], undefined, undefined, undefined, { timeoutMs: 30_000 });
    if (options.info) {
      await fs.mkdir(path.join(repository, "info"), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(repository, "info", "attributes"), options.info, { mode: 0o600 });
    }
    for (const file of attributes) {
      // What this disk can't hold is never written, and so has no attributes.
      if (unheldPath(diskRules(), file.path)) continue;
      await fs.mkdir(path.dirname(path.join(tree, file.path)), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(tree, file.path), file.data, { mode: 0o600 });
    }
    await fs.mkdir(tree, { recursive: true, mode: 0o700 });
    const filtered = new Set<string>();
    for (let index = 0; index < paths.length; index += 1000) {
      const output = await git(tree, [...(options.ignoreCase ? ["-c", "core.ignorecase=true"] : []), "--git-dir", repository, "--work-tree", tree, "check-attr", "-z", "--stdin", "filter"], `${paths.slice(index, index + 1000).join("\0")}\0`, undefined, undefined, { timeoutMs: 60_000 });
      const fields = output.toString("utf8").split("\0");
      for (let at = 0; at + 2 < fields.length; at += 3) if (fields[at + 2] === "lfs") filtered.add(fields[at]!);
    }
    return filtered;
  } catch {
    return null;
  } finally {
    await removeDirectory(directory, { force: true }).catch(() => undefined);
  }
}

/** How long `downloadLfsContent` gives Git LFS's downloads (`git lfs
 * fetch`) and `checkoutFromIndex` the checkout that writes the files; and
 * how a checkout whose downloads failed for a reason that may pass tries
 * them again: the first wait, doubling to the most, for so many attempts.
 * Mutable, as `WORKSPACE_LIMITS`. */
export const RESTORE_LIMITS = { fetchMs: 10 * 60_000, checkoutMs: 10 * 60_000, retryMs: 30_000, retryMaxMs: 10 * 60_000, retryAttempts: 4 };
/** What `downloadLfsContent` could not bring into the local store: `absent`,
 * the files whose content is not there; `retry`, whether another attempt
 * may succeed (it failed for a reason that may pass, or ran past its
 * deadline); `reason`, why, for the log (Git LFS's own message). */
export type LfsDownload = { absent: string[]; retry: boolean; reason: string | null };
/** Git LFS failures another attempt would meet again: credentials refused
 * or missing (401, 403, a proxy's 407), the repository not found (404),
 * GitHub's 403 for a repository over its data quota or LFS budget, or
 * disabled, and any other client error but a timeout
 * (408) or rate limit (429), which git-lfs 3.5 prints garbled ("Client
 * error &{...} from HTTP 407"). An object the server does not have ("Object
 * does not exist", `[404]`) is tried again: a commit reaches
 * the other workers through storage, its Git LFS objects the server only
 * with its worker's push, so it may not be uploaded yet. Git LFS prints a
 * server's own message without its status, so these are told apart by
 * their text. */
const LFS_DEFINITE_FAILURE =
  /credentials for \S+ not found|authentication required|authorization error|access to this object is denied|over its data quota|exceeded its LFS budget|repository is disabled|repository not found|repository or object not found|\[40[137]\]|\b40[13]\b|client error(?![\s\S]*from HTTP 4(?:08|29)\b)/i;
/** Git LFS's own message from its standard error, for the log: its first
 * line that says why, without a URL's credentials or git-lfs's garbled
 * request dump, bounded. */
function lfsReason(stderr: string): string | null {
  const line = stderr
    .split("\n")
    .map((text) => text.trim())
    .find((text) => text && !/^fatal: could not read (username|password)|^error: failed to fetch some objects|^errors logged to|^use `git lfs logs last`/i.test(text));
  if (!line) return null;
  return line
    .replace(/^batch response:\s*/i, "")
    .replace(/^\[[0-9a-f]{64}\]\s*/, "")
    .replace(/^(client error|server error)\s*&\{.*?\}(?:s\(MISSING\))?/i, "$1")
    .replace(/(\w+:\/\/)[^/@\s]+@/g, "$1")
    .slice(0, 200);
}
const duration = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);

/** Downloads the Git LFS content of `files` (relative to `cwd`; `lfsPaths`:
 * their index blobs, Git LFS pointers) that the local store lacks, before
 * any file changes (`git lfs fetch --include` of those paths, at most
 * `RESTORE_LIMITS.fetchMs`): `git checkout` unlinks each file
 * of its batch before Git LFS writes it, so a download in it that fails or
 * runs long left the files missing, and a deadline in it could leave
 * `index.lock`. From origin, the project's remote, where the checkout has
 * one (the branch may track a remote of the user's), as Git
 * LFS's own choice otherwise (`lfs.url`, the only remote). */
export async function downloadLfsContent(cwd: string, gitDir: string, files: readonly string[], lfsPaths: ReadonlyMap<string, string>, lfs: LfsSetup): Promise<LfsDownload> {
  const content = files.filter((file) => lfsPaths.has(file));
  if (!content.length) return { absent: [], retry: false, reason: null };
  const [media, named] = await Promise.all([lfsMediaDirectory(cwd, gitDir, lfs), pointersOf(cwd, gitDir, [...new Set(content.map((file) => lfsPaths.get(file)!))])]);
  const local = async (file: string) => {
    const pointer = named?.get(lfsPaths.get(file)!);
    if (!media || !pointer) return false;
    const st = await fs.stat(path.join(media, pointer.oid.slice(0, 2), pointer.oid.slice(2, 4), pointer.oid)).catch(() => null);
    return !!st?.isFile() && st.size === pointer.size;
  };
  let absent: string[] = [];
  for (const file of content) if (!(await local(file))) absent.push(file);
  if (!absent.length) return { absent, retry: false, reason: null };
  const origin = await git(cwd, ["--git-dir", gitDir, "config", "--get", "remote.origin.url"], undefined, undefined, undefined, { timeoutMs: 30_000 }).then(() => true, () => false);
  let definite = false, transient = false;
  let reason: string | null = null;
  for (const batch of batchesOf(absent)) {
    const fetched = await gitTransportResult(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "lfs", "fetch", `--include=${batch.map(lfsIncludePattern).join(",")}`, ...(origin ? ["origin"] : [])], null, {
      timeoutMs: RESTORE_LIMITS.fetchMs,
      ...lfsEnv(lfs),
    }).catch(() => null);
    if (!fetched) {
      // Ended at its deadline.
      transient = true;
      reason ??= `the download ran past ${duration(RESTORE_LIMITS.fetchMs)}`;
    } else if (fetched.code !== 0) {
      const stderr = fetched.stderr.toString("utf8");
      if (LFS_DEFINITE_FAILURE.test(stderr)) definite = true;
      else transient = true;
      const said = lfsReason(stderr);
      reason ??= said ? `git-lfs: ${JSON.stringify(said)}` : null;
    }
  }
  const still: string[] = [];
  for (const file of absent) if (!(await local(file))) still.push(file);
  absent = still;
  return { absent, retry: absent.length > 0 && transient && !definite, reason: absent.length ? reason ?? "its Git LFS server failed" : null };
}
/** How a file of the checkout at `cwd` compares with the version Git
 * writes there for its index blob: `equal`, `prefix` (a
 * strict prefix of it, as a write cut off leaves it), or `other` (anything
 * else: the user's); null where it cannot be read. That version is, at a
 * Git LFS path (`lfsPath`) of a worker whose Git runs Git LFS, the Git LFS
 * object its pointer names, where the local store has it (its pointer
 * otherwise: a content that did not download); elsewhere the blob, and
 * where Git converts it on checkout (an `eol` attribute or setting,
 * `ident`, `working-tree-encoding`, a smudge filter: the raw blob differs)
 * exactly what checkout writes (`git checkout-index` into `scratch`). One
 * comparer per run: Git LFS's store is asked once. */
export function indexVersionComparer(cwd: string, gitDir: string, lfs: LfsSetup | null, scratch: string) {
  let media: Promise<string | null> | null = null;
  return async (file: string, blob: string, lfsPath: boolean): Promise<"equal" | "prefix" | "other" | null> => {
    const target = path.join(cwd, file);
    if (lfsPath) {
      if (lfs) {
        media ??= lfsMediaDirectory(cwd, gitDir, lfs).catch(() => null);
        const [directory, named] = await Promise.all([media, pointersOf(cwd, gitDir, [blob])]);
        const pointer = named?.get(blob);
        if (directory && pointer) {
          const object = path.join(directory, pointer.oid.slice(0, 2), pointer.oid.slice(2, 4), pointer.oid);
          const st = await fs.stat(object).catch(() => null);
          if (st?.isFile() && st.size === pointer.size) {
            const verdict = await compareFiles(target, object);
            if (verdict !== "other") return verdict;
          }
        }
      }
      return compareWithBlob(cwd, gitDir, target, blob);
    }
    // The raw blob first, which is what checkout writes without a
    // conversion; with one, a prefix of the converted bytes is a prefix of
    // the blob up to its first converted byte, and only past it they differ.
    const raw = await compareWithBlob(cwd, gitDir, target, blob);
    return raw === "other" ? compareWithCheckout(cwd, gitDir, file, target, scratch) : raw;
  };
}
/** `target` against exactly what `git checkout-index` writes for `file`
 * (its conversions applied, the attributes from the index as checkout
 * takes them), into a temporary directory of `scratch`. */
async function compareWithCheckout(cwd: string, gitDir: string, file: string, target: string, scratch: string): Promise<"equal" | "prefix" | "other" | null> {
  await fs.mkdir(scratch, { recursive: true });
  const directory = await fs.mkdtemp(path.join(scratch, "checkout-"));
  try {
    await git(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "checkout-index", `--prefix=${directory}/`, "--", file], undefined, undefined, undefined, { timeoutMs: 10 * 60_000 });
    return await compareFiles(target, path.join(directory, file));
  } catch {
    return null;
  } finally {
    await removeDirectory(directory, { force: true });
  }
}
/** `file` against `expected`, both read a piece at a time. */
async function compareFiles(file: string, expected: string): Promise<"equal" | "prefix" | "other" | null> {
  const [left, right] = await Promise.all([fs.open(file, "r").catch(() => null), fs.open(expected, "r").catch(() => null)]);
  try {
    if (!left || !right) return null;
    const a = Buffer.alloc(1 << 20), b = Buffer.alloc(1 << 20);
    for (let position = 0; ; ) {
      const [x, y] = await Promise.all([left.read(a, 0, a.length, position), right.read(b, 0, b.length, position)]);
      const both = Math.min(x.bytesRead, y.bytesRead);
      if (!a.subarray(0, both).equals(b.subarray(0, both))) return "other";
      if (x.bytesRead < y.bytesRead) return "prefix";
      if (x.bytesRead > y.bytesRead) return "other";
      if (!x.bytesRead) return "equal";
      position += both;
    }
  } finally {
    await left?.close();
    await right?.close();
  }
}
/** `file` against the blob `blob` as `git cat-file` streams it. */
async function compareWithBlob(cwd: string, gitDir: string, file: string, blob: string): Promise<"equal" | "prefix" | "other" | null> {
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) return null;
  const decided = new Error("compared");
  let verdict: "prefix" | "other" | null = null;
  let position = 0;
  try {
    const code = await gitStream(cwd, ["--git-dir", gitDir, "cat-file", "blob", blob], async (chunk) => {
      const piece = Buffer.alloc(chunk.length);
      const { bytesRead } = await handle.read(piece, 0, chunk.length, position);
      position += bytesRead;
      if (!piece.subarray(0, bytesRead).equals(chunk.subarray(0, bytesRead))) verdict = "other";
      else if (bytesRead < chunk.length) verdict = "prefix";
      // Decided: Git need not stream the rest.
      if (verdict) throw decided;
    }, { timeoutMs: 10 * 60_000 }).catch((error) => (error === decided ? 0 : -1));
    if (verdict) return verdict;
    if (code !== 0) return null;
    // The blob ended here: equal where the file does too.
    const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, position);
    return bytesRead ? "other" : "equal";
  } finally {
    await handle.close();
  }
}

/** Writes `files` (relative to `cwd`) from the checkout's index, as `git
 * checkout -- <path>` does on this worker: through Git LFS where its Git
 * runs it (`lfs`), else Git LFS content as its pointer, as its own Git
 * writes it. Git LFS content comes from the local store
 * (`downloadLfsContent` first); `pointers`, those whose content is not
 * there, get their pointer (`GIT_LFS_SKIP_SMUDGE`), as a fast failure of a
 * download leaves it: `git status` is clean, nothing a `git commit -a`
 * could revert, and the version it replaces stays in the local Git LFS
 * store. */
export async function checkoutFromIndex(cwd: string, gitDir: string, files: readonly string[], lfs: LfsSetup | null, lfsPaths: ReadonlyMap<string, string> = new Map(), pointers: ReadonlySet<string> = new Set()): Promise<void> {
  const content = files.filter((file) => !pointers.has(file));
  const pointered = files.filter((file) => pointers.has(file));
  if (lfs) {
    // A file holding its pointer, the index's (written after a failed
    // download), matches the index to Git, which then leaves it as it is:
    // its stat is moved so Git writes the content it has now.
    const now = new Date();
    for (const file of content) if (lfsPaths.has(file) && (await holdsLfsPointer(path.join(cwd, file)))) await fs.utimes(path.join(cwd, file), now, now).catch(() => undefined);
  }
  for (const batch of batchesOf(content))
    await git(cwd, [...(lfs ? [...lfs.config, "-c", "lfs.skipdownloaderrors=true"] : []), "--git-dir", gitDir, "--work-tree", cwd, "--literal-pathspecs", "checkout", "--", ...batch], undefined, undefined, undefined, {
      timeoutMs: RESTORE_LIMITS.checkoutMs,
      ...lfsEnv(lfs),
    });
  for (const batch of batchesOf(pointered)) {
    const setup = lfsEnv(lfs);
    await git(cwd, [...(lfs?.config ?? []), "--git-dir", gitDir, "--work-tree", cwd, "--literal-pathspecs", "checkout", "--", ...batch], undefined, undefined, undefined, {
      timeoutMs: RESTORE_LIMITS.checkoutMs,
      env: { ...("env" in setup ? setup.env : {}), GIT_LFS_SKIP_SMUDGE: "1" },
    });
  }
}
/** A path as a pattern of Git LFS's `--include` (gitignore's wildmatch,
 * comma-separated): its special characters escaped, a comma matched by
 * `?` (over-including a sibling is only one more download). */
export const lfsIncludePattern = (file: string) =>
  file
    .replace(/[\\*?[\]]/g, "\\$&")
    .replace(/,/g, "?")
    .replace(/^([#!])/, "\\$1")
    .replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
/** Where Git LFS keeps the checkout's objects (`git lfs env`'s
 * `LocalMediaDir`), else the default beneath its common Git directory;
 * null when neither is known. */
async function lfsMediaDirectory(cwd: string, gitDir: string, lfs: LfsSetup): Promise<string | null> {
  const env = await git(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "lfs", "env"], undefined, undefined, undefined, { timeoutMs: 60_000, ...lfsEnv(lfs) }).catch(() => null);
  const named = env ? /^LocalMediaDir=(.+)$/m.exec(env.toString("utf8"))?.[1]?.trim() : undefined;
  if (named) return named;
  const common = await git(cwd, ["--git-dir", gitDir, "rev-parse", "--git-common-dir"], undefined, undefined, undefined, { timeoutMs: 30_000 }).catch(() => null);
  return common ? path.join(path.resolve(cwd, common.toString("utf8").trim()), "lfs", "objects") : null;
}
/** The Git LFS objects the pointer blobs `ids` name (`git cat-file
 * --batch`), by blob id; null when Git fails. */
async function pointersOf(cwd: string, gitDir: string, ids: readonly string[]): Promise<Map<string, { oid: string; size: number }> | null> {
  const named = new Map<string, { oid: string; size: number }>();
  let held = Buffer.alloc(0);
  const code = await gitStream(cwd, ["--git-dir", gitDir, "cat-file", "--batch"], async (chunk) => {
    held = Buffer.concat([held, chunk]);
    for (;;) {
      const newline = held.indexOf(0x0a);
      if (newline < 0) return;
      const header = /^([0-9a-f]{40,64}) (\w+) ([0-9]+)$/.exec(held.toString("latin1", 0, newline));
      if (!header) {
        held = held.subarray(newline + 1);
        continue;
      }
      const size = Number(header[3]);
      if (held.length < newline + 1 + size + 1) return;
      const pointer = lfsPointerOf(held.subarray(newline + 1, newline + 1 + size));
      if (pointer) named.set(header[1]!, pointer);
      held = held.subarray(newline + 1 + size + 1);
    }
  }, { timeoutMs: 120_000, input: `${ids.join("\n")}\n` }).catch(() => -1);
  return code === 0 ? named : null;
}

/** Whether the file at `file` (absolute) holds a Git LFS pointer (`st`:
 * its stat, when known). */
export async function holdsLfsPointer(file: string, st?: { size: number | bigint; isFile(): boolean } | null): Promise<boolean> {
  const known = st === undefined ? await fs.lstat(file).catch(() => null) : st;
  if (!known?.isFile() || Number(known.size) < POINTER_BYTES.min || Number(known.size) > POINTER_BYTES.max) return false;
  const data = await fs.readFile(file).catch(() => null);
  return !!data && lfsPointerSize(data) !== null;
}

/** Of `paths` (relative to `cwd`, present on disk), those Git finds
 * changed against the index (`git diff-files`, through Git LFS where this
 * worker's Git runs it); null when Git fails. */
export async function modifiedOf(cwd: string, gitDir: string, paths: readonly string[], lfs: LfsSetup | null): Promise<Set<string> | null> {
  const modified = new Set<string>();
  for (const batch of batchesOf(paths)) {
    let output: Buffer;
    try {
      output = await git(cwd, [...(lfs?.config ?? []), "--git-dir", gitDir, "--work-tree", cwd, "--literal-pathspecs", "diff-files", "--name-only", "-z", "--", ...batch], undefined, undefined, undefined, {
        timeoutMs: 10 * 60_000,
        ...lfsEnv(lfs),
      });
    } catch {
      return null;
    }
    for (const file of output.toString("utf8").split("\0")) if (file) modified.add(file);
  }
  return modified;
}

/** The index blobs of `paths` (relative to `cwd`) that the index lists now
 * (`git ls-files --stage`; of a conflicted path, its first stage); null when
 * Git fails. */
export async function indexBlobsOf(cwd: string, gitDir: string, paths: readonly string[]): Promise<Map<string, string> | null> {
  const blobs = new Map<string, string>();
  for (const batch of batchesOf(paths)) {
    let output: Buffer;
    try {
      output = await git(cwd, ["--git-dir", gitDir, "--work-tree", cwd, "--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...batch], undefined, undefined, undefined, { timeoutMs: 120_000 });
    } catch {
      return null;
    }
    for (const record of output.toString("utf8").split("\0")) {
      const match = /^[0-7]+ ([0-9a-f]{40,64}) [0-3]\t(.+)$/s.exec(record);
      if (match && !blobs.has(match[2]!)) blobs.set(match[2]!, match[1]!);
    }
  }
  return blobs;
}

/** The blobs commit `rev` holds at `paths` (absent: not listed); null when
 * Git fails. */
export async function blobsAt(cwd: string, gitDir: string, rev: string, paths: readonly string[]): Promise<Map<string, string> | null> {
  const blobs = new Map<string, string>();
  for (const batch of batchesOf(paths)) {
    let output: Buffer;
    try {
      output = await git(cwd, ["--git-dir", gitDir, "--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", rev, "--", ...batch], undefined, undefined, undefined, { timeoutMs: 120_000 });
    } catch {
      return null;
    }
    for (const record of output.toString("utf8").split("\0")) {
      const match = /^[0-7]+ blob ([0-9a-f]{40,64})\t(.+)$/s.exec(record);
      if (match) blobs.set(match[2]!, match[1]!);
    }
  }
  return blobs;
}

/** The files whose mode differs between commits `from` and `to` where one of
 * them has it executable or as a link, with what `to` has: null for an
 * ordinary file or none. Null when Git fails. */
export async function modesBetween(cwd: string, gitDir: string, from: string, to: string): Promise<Map<string, FileMode | null> | null> {
  const special = (mode: string | undefined): FileMode | null => (mode === "100755" || mode === "120000" ? mode : null);
  let output: Buffer;
  try {
    output = await git(cwd, ["--git-dir", gitDir, "diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-commit-id", from, to], undefined, undefined, undefined, { timeoutMs: 120_000 });
  } catch {
    return null;
  }
  const modes = new Map<string, FileMode | null>();
  // `:<mode> <mode> <id> <id> <status>`, then the path.
  const fields = output.toString("utf8").split("\0");
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [before, after] = fields[at]!.slice(1).split(" ");
    if (before !== after && (special(before) || special(after))) modes.set(fields[at + 1]!, special(after));
  }
  return modes;
}

/** Of `paths`, those commit `to` adds, changes or deletes against commit
 * `from` (`git diff-tree`, without rename detection); null when Git fails. */
export async function changedBetween(cwd: string, gitDir: string, from: string, to: string, paths: readonly string[]): Promise<Set<string> | null> {
  const changed = new Set<string>();
  for (const batch of batchesOf(paths)) {
    let output: Buffer;
    try {
      output = await git(cwd, ["--git-dir", gitDir, "--literal-pathspecs", "diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", "--name-only", from, to, "--", ...batch], undefined, undefined, undefined, { timeoutMs: 120_000 });
    } catch {
      return null;
    }
    for (const file of output.toString("utf8").split("\0")) if (file) changed.add(file);
  }
  return changed;
}
