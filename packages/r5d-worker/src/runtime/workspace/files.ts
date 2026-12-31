import fs from "node:fs/promises";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readFileSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { safeTreePath, STORAGE_LIMITS } from "./storage-wire";
import { WorkspaceError } from "./contracts";
import { gitProgram } from "./git-program";
import { deleteEntries, directlyInside, openWithoutFollowing, patiently, removeDirectory, replaceFile, syncDirectory, WINDOWS } from "./host-files";
import { diskRules, unheldPath } from "./sync/disk-rules";
import { CLIENT_BUN_OPTIONS } from "@ricsam/r5d-api/client-launch";
import { privateAccessProblem, sameFile } from "@ricsam/r5d-api/private-access";
import { windowsCloseHandle, windowsHearInterrupts, windowsHoldProcess, windowsNativeLoaded, windowsTerminateJob, type WindowsHandle } from "@ricsam/r5d-api/windows-native";
import { objectHasher } from "./workspace-objects";

export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
/** A Git command is mid-flight. Owned by whoever is running it, and gone as soon
 * as it finishes, so it is never on its own evidence of a stuck checkout. */
export const WORKBENCH_OPERATION_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "rebase-merge",
  "rebase-apply",
  "index.lock",
] as const;
/** Publication refusals that leave the checkout holding unpublished conflict
 * state. Remediation is admitted against exactly these. */
export const WORKBENCH_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "conflict",
  "sync_conflict",
  "workbench_conflict",
  "workbench_operation_in_progress",
]);
/** The prefix of the server's installation IDs (`r5d-prod-1a2b3c4d`) that
 * the directories of an installation's state leave out:
 * `workspace/prod-1a2b3c4d`, and the same under `workspace-authority/`,
 * `remote/` and `remote-state/`. The ID itself stays as it is everywhere
 * else. State that earlier releases made keeps its `r5d-` directories until
 * it is moved (`personal/state-paths.ts`). */
const INSTALLATION_ID_PREFIX = "r5d-";
/** The directory name new state gives an installation: its ID without the
 * `r5d-` prefix, or the ID itself when it has none (a server's own IDs). */
export function installationDirectoryName(installationId: string): string {
  return installationId.startsWith(INSTALLATION_ID_PREFIX) && installationId.length > INSTALLATION_ID_PREFIX.length
    ? installationId.slice(INSTALLATION_ID_PREFIX.length)
    : installationId;
}
/** The names an installation's directory may have: its ID, which state that
 * earlier releases made uses, and `installationDirectoryName`. */
export function installationDirectoryNames(installationId: string): string[] {
  return [...new Set([installationId, installationDirectoryName(installationId)])];
}
export async function privateRoot(root: string, installationId: string) {
  if (
    !path.isAbsolute(root) ||
    path.normalize(root) !== root ||
    !installationDirectoryNames(installationId).includes(path.basename(root)) ||
    root.split(path.sep).some((p) => [".r5d", "r5d-dev", "legacy", "app-data"].includes(p.toLowerCase()))
  )
    throw new WorkspaceError("unsafe_root", "Use an independently allocated private new-installation root, never a legacy worktree");
  await noSymlinkAncestors(root);
  const st = await fs.lstat(root);
  if (!st.isDirectory() || privateAccessProblem(root, st, "directory"))
    throw new WorkspaceError("unsafe_root", "Root must already exist and be this user's alone (mode 0700; on Windows, an access list without other accounts)");
}
export async function noSymlinkAncestors(file: string) {
  let current = path.parse(file).root;
  for (const part of file.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) throw new WorkspaceError("unsafe_path", "Symlink path component rejected");
  }
}
/** The same for many paths, answered instead of thrown: whether `directory`
 * is reached without a symlink. `looked` holds what was found, so that a
 * directory above several of them is looked at once. */
export function reachedPlainly(directory: string, looked: Map<string, Promise<boolean>>): Promise<boolean> {
  let known = looked.get(directory);
  if (!known) {
    const above = path.dirname(directory);
    known = above === directory ? Promise.resolve(true) : Promise.all([reachedPlainly(above, looked), fs.lstat(directory)]).then(([plain, stat]) => plain && !stat.isSymbolicLink());
    looked.set(directory, known);
  }
  return known;
}
/** `rm -rf target`: everything beneath it that this user may delete is
 * deleted, and a symlink is removed, never followed. Directories this user
 * owns but may not list or write (a read-only module cache) are made
 * writable first, as `chmod -R u+w` before `rm -rf` would; on Windows, so are
 * read-only files (a nested repository's objects), and what another program has
 * open is tried again for a moment. Whatever stays fails the call with the
 * error of the first path that could not be deleted. A missing target is not
 * an error. */
export const removeTree = (target: string): Promise<void> => patiently(() => removeTreeOnce(target));
async function removeTreeOnce(target: string) {
  try {
    if (!WINDOWS) return await fs.rm(target, { recursive: true, force: true });
  } catch {
    // `fs.rm` stops at its first error and names only `target`. The walk
    // below goes on past each failure and keeps the path that caused it.
  }
  await deleteEntries(target, { force: true });
}
/** The mount points of Linux's mount table, sorted. */
export function linuxMountPoints(): string[] {
  const unescape = (value: string) => value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  const points = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map((line) => line.split(" ")[4]);
  return [...new Set(points.filter((point): point is string => !!point).map(unescape))].sort();
}
/** This machine's mount points, for a caller that deletes a tree: `removeTree`
 * would delete the files of a network folder or a disk image mounted beneath
 * it. None on Windows, whose mounted folders are links, which nothing follows.
 * Throws when it can't tell. */
export async function mountPoints(): Promise<string[]> {
  if (process.platform === "linux") return linuxMountPoints();
  if (process.platform !== "darwin") return [];
  // Each line: `/dev/disk4s1 on /Volumes/Disk (apfs, local, nodev)`.
  const table = await new Promise<string>((resolve, reject) =>
    execFile("/sbin/mount", { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout))));
  return [...new Set(table.split("\n").flatMap((line) => / on (\/.*) \([^()]*\)$/.exec(line)?.[1] ?? []))].sort();
}
export async function readRegular(file: string, limit = 32 * 1024 * 1024): Promise<Buffer> {
  await noSymlinkAncestors(file);
  return readRegularFile(file, limit);
}
/** `readRegular` in the thread, for a small file that nearly everything the worker
 * does looks at first. It needs none of the threads that other file system calls
 * run on, which may all be waiting for a busy disk (`store-log.ts`). */
export function readRegularNow(file: string, limit: number): Buffer {
  let current = path.parse(file).root;
  for (const part of file.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new WorkspaceError("unsafe_path", "Symlink path component rejected");
  }
  const descriptor = openSync(file, constants.O_RDONLY | (WINDOWS ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const st = fstatSync(descriptor);
    if (!st.isFile() || st.nlink !== 1 || st.size > limit || (WINDOWS && !sameFile(lstatSync(file), st)))
      throw new WorkspaceError("unsafe_file", "Only bounded single-link regular files accepted");
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
/** Link contents are portable metadata, never an instruction to read a target. */
export function symlinkTarget(bytes: Buffer): string {
  if (!bytes.length || bytes.length > 4096 || bytes.includes(0) || !Buffer.from(bytes.toString("utf8")).equals(bytes))
    throw new WorkspaceError("unsafe_path", "Symlink target must contain 1–4096 UTF-8 bytes without NUL", true);
  return bytes.toString("utf8");
}
export async function readSourceEntry(file: string): Promise<Buffer> {
  await noSymlinkAncestors(path.dirname(file));
  if ((await fs.lstat(file)).isSymbolicLink()) {
    const target = await fs.readlink(file);
    // As Git for Windows reads one.
    const bytes = Buffer.from(WINDOWS ? target.replaceAll("\\", "/") : target);
    symlinkTarget(bytes);
    return bytes;
  }
  return readRegular(file);
}
/** Host-wide tools follow ordinary directory symlinks while refusing a final
 * symlink and retaining the same bounded, single-link regular-file contract. */
export async function readHostRegular(file: string, limit = 32 * 1024 * 1024): Promise<Buffer> {
  return readRegularFile(file, limit);
}
async function readRegularFile(file: string, limit: number): Promise<Buffer> {
  // Windows has no O_NOFOLLOW (it is undefined there and ORs in as nothing):
  // a final link is refused by its lstat, and the file opened must be the one
  // checked (`sameFile`).
  const named = process.platform === "win32" ? await fs.lstat(file) : null;
  if (named?.isSymbolicLink()) throw new WorkspaceError("unsafe_file", "Only bounded single-link regular files accepted");
  const handle = await fs.open(file, constants.O_RDONLY | (named ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > limit || (named && !sameFile(named, st)))
      throw new WorkspaceError("unsafe_file", "Only bounded single-link regular files accepted");
    const bytes = await handle.readFile();
    if (bytes.length > limit) throw new WorkspaceError("unsafe_file", "File exceeded budget during read");
    return bytes;
  } finally {
    await handle.close();
  }
}
/** File-only migration capsules can omit Git's empty structural directories.
 * Restore only that directory skeleton after confirming the authority-owned
 * repository markers; refs, objects, indexes and configuration are untouched. */
export async function ensureAuthorityGitRepositoryLayout(repo: string) {
  await noSymlinkAncestors(repo);
  const repository = await fs.lstat(repo);
  if (!repository.isDirectory() || repository.isSymbolicLink()) throw new WorkspaceError("unsafe_git", "Authority Git repository is invalid");
  await readRegular(path.join(repo, "HEAD"), 4096);
  await readRegular(path.join(repo, "config"), 128 * 1024);
  for (const relative of ["objects", "objects/info", "objects/pack", "refs", "refs/heads", "refs/tags"]) {
    const target = path.join(repo, relative);
    let created = false;
    try {
      await fs.mkdir(target, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const entry = await fs.lstat(target);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new WorkspaceError("unsafe_git", "Authority Git structure is invalid");
    if (created) await syncDirectory(path.dirname(target));
  }
}
/** Writes `value` atomically: a private temporary file, fsync, rename, directory
 * fsync. Concurrent writers of the same file each get their own temporary name,
 * so neither fails on the other's; the rename that lands last wins, which is why
 * callers that share in-memory state also serialize their writes. */
export async function durableJson(file: string, value: unknown) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.next`;
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } catch (error) {
    await handle.close();
    await fs.rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  // A reader holding the file (another process of this worker, a scanner)
  // keeps Windows from replacing it for that moment.
  await replaceFile(temporary, file).catch(async (error: unknown) => {
    await fs.rm(temporary, { force: true });
    throw error;
  });
  await syncDirectory(path.dirname(file));
}
/** All Git operates in authority-created repos; NEVER workbench .git/config/index.
 * hash-object --no-filters and update-index --index-info replace git add/checkout.
 */
export type GitOptions = {
  /** One project's publication fits the default; a whole-workspace walk does not. */
  timeoutMs?: number;
  /** Commits that belong to the project's own history carry its identity, not
   * the platform's: the platform identity marks snapshots that hydration peels. */
  env?: Record<string, string>;
  /** A fetch's bound on what it writes, where someone outside the account chooses the size (a fork's pull request):
   * the bytes `repository`'s `objects/pack` may grow by while it runs, measured every second. Past them the process
   * ends and the operation fails with `too_large`. */
  packGrowth?: { repository: string; bytes: number };
  /** Hears the process's stderr as it comes, such as the progress `--progress` makes git write there (the server's
   * repository imports). A listener that throws is dropped. */
  onStderr?: (chunk: Buffer) => void;
  /** Ends the process early, as its deadline does: the operation fails. */
  signal?: AbortSignal;
};
/** Committers of platform-authored history that hydration peels so a checkout's
 * history is its own: per-project snapshots, and the one-time legacy import
 * that seeded canonical storage. */
export const PLATFORM_COMMIT_EMAILS: readonly string[] = ["workspace@invalid", "migration@r5d.dev"];
export const PLATFORM_COMMIT_EMAIL = PLATFORM_COMMIT_EMAILS[0]!;
export function git(cwd: string, args: string[], input?: Buffer | string, indexFile?: string, transport?: { token: string }, options: GitOptions = {}): Promise<Buffer> {
  return runGit(cwd, args, input, indexFile, transport, options).then(({ code, stdout }) => {
    if (code !== 0) throw new WorkspaceError("git_failed", "Bounded private Git operation failed; preserve state for inspection");
    return stdout;
  });
}
/** Some Git commands answer with their exit code (`merge-base --is-ancestor`,
 * `merge-tree`, `rev-parse --verify --quiet`). Only a killed or overflowing
 * process is a failure here; the caller interprets the code. */
export function gitResult(cwd: string, args: string[], input?: Buffer | string, options: GitOptions = {}): Promise<{ code: number; stdout: Buffer }> {
  return runGit(cwd, args, input, undefined, undefined, options);
}
/** A remote transfer that must be classified after it fails: the porcelain ref
 * status is on stdout, and connection or credential failures that happen
 * before any ref is negotiated are only on stderr (bounded tail, never the
 * token, which travels in a private environment header). A null transport is
 * a transfer whose credentials arrive through `options.env` (an SSH remote's
 * GIT_SSH_COMMAND) or that needs none. */
export async function gitTransportResult(
  cwd: string,
  args: string[],
  transport: { token: string } | null,
  options: GitOptions = {},
  input?: Buffer | string,
): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
  const stderr: Buffer[] = [];
  const result = await runGit(cwd, args, input, undefined, transport ?? undefined, options, stderr);
  return { ...result, stderr: Buffer.concat(stderr) };
}
/** The directories `withGitScratch` makes in a repository's. */
const SCRATCH_PREFIX = "tree-check-";
function runGit(
  cwd: string,
  args: string[],
  input?: Buffer | string,
  indexFile?: string,
  transport?: { token: string },
  options: GitOptions = {},
  errors?: Buffer[],
): Promise<{ code: number; stdout: Buffer }> {
  // The authority's own index files: beside the repository's index, or in a work space made there (`withGitScratch`).
  const place = indexFile && path.dirname(indexFile);
  if (place && place !== cwd && !(path.dirname(place) === cwd && path.basename(place).startsWith(SCRATCH_PREFIX)))
    throw new WorkspaceError("unsafe_path", "Index override must be authority-owned");
  if (options.signal?.aborted) return Promise.reject(new WorkspaceError("git_failed", "A private Git operation was ended before it began"));
  return new Promise((resolve, reject) => {
    const child = spawnGit(cwd, args, indexFile, transport, options);
    let bytes = 0,
      failed = false,
      settled = false,
      grew = false,
      ending: (() => void) | null = null;
    let watch: ReturnType<typeof setInterval> | null = null;
    let listener = options.onStderr ?? null;
    const output: Buffer[] = [];
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (watch) clearInterval(watch);
      options.signal?.removeEventListener("abort", fail);
      ending?.();
      done();
    };
    const failure = () => grew
      ? new WorkspaceError("too_large", `The fetch was larger than ${Math.round(options.packGrowth!.bytes / 1024 / 1024)} MiB`)
      : new WorkspaceError("git_failed", "Bounded private Git operation failed; preserve state for inspection");
    const fail = () => {
      if (failed) return;
      failed = true;
      ending = endGit(child, () => settle(() => reject(failure())));
    };
    const timer = setTimeout(fail, options.timeoutMs ?? 30_000);
    options.signal?.addEventListener("abort", fail, { once: true });
    if (options.packGrowth) {
      const { repository, bytes: limit } = options.packGrowth;
      const directory = path.join(repository, "objects", "pack");
      const packBytes = async () => {
        let sum = 0;
        for (const name of await fs.readdir(directory).catch(() => [] as string[])) sum += await fs.stat(path.join(directory, name)).then((stat) => stat.size, () => 0);
        return sum;
      };
      void packBytes().then((start) => {
        if (settled) return;
        watch = setInterval(() => void packBytes().then((now) => {
          if (now - start <= limit) return;
          grew = true;
          fail();
        }), 1_000);
      });
    }
    child.stdout!.on("data", (b: Buffer) => {
      bytes += b.length;
      if (bytes > 32 * 1024 * 1024) fail();
      else output.push(b);
    });
    child.stderr!.on("data", (b: Buffer) => {
      bytes += b.length;
      if (bytes > 32 * 1024 * 1024) fail();
      else {
        if (errors) {
          errors.push(b);
          // Keep only a bounded tail for classification.
          while (errors.length > 1 && errors.reduce((sum, chunk) => sum + chunk.length, 0) > 65_536) errors.shift();
        }
        if (listener) {
          try {
            listener(b);
          } catch {
            listener = null;
          }
        }
      }
    });
    child.on("error", (error) => settle(() => reject(error)));
    child.on("close", (code) =>
      settle(() => {
        if (failed || code === null) reject(failure());
        else resolve({ code, stdout: Buffer.concat(output) });
      }),
    );
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}
/** How long a private Git process ended early (its deadline, too much
 * output) has after SIGTERM, on which Git removes its lock files and its
 * filters end, before SIGKILL. */
export const GIT_TERM_GRACE_MS = 10_000;
/** Private Git processes running now, each its own process group's leader:
 * ended with this process. */
const runningGit = new Set<ChildProcess>();
let exitHook = false;
/** Windows: the job that holds each private Git process and what it started,
 * which ends them when its handle closes, so with this process at the latest. */
const gitJobs = new WeakMap<ChildProcess, WindowsHandle>();
/** Whether what this process starts takes Windows' Ctrl+C. */
let hearsInterrupts = false;
/** Windows' Ctrl+C for a private Git process, sent by a process of its own (`git-interrupt.ts`). */
const GIT_INTERRUPT_ENTRYPOINT = fileURLToPath(new URL(`./git-interrupt${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));
/** Sends `signal` to the private Git process `child` and every process it
 * started: its process group (a Git LFS filter, `git-lfs fetch`, ssh). Windows
 * has neither: SIGTERM is a Ctrl+C there, and SIGKILL the end of its job. */
function signalGit(child: ChildProcess, signal: NodeJS.Signals) {
  if (WINDOWS) {
    const job = gitJobs.get(child);
    if (signal === "SIGTERM" && child.pid) {
      const interrupt = spawn(process.execPath, [...CLIENT_BUN_OPTIONS, GIT_INTERRUPT_ENTRYPOINT, String(child.pid)], { stdio: "ignore", windowsHide: true });
      interrupt.on("error", () => undefined);
      interrupt.unref();
    } else if (job) windowsTerminateJob(job, 1);
    else child.kill();
    return;
  }
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Gone already.
    }
  }
}
/** Ends a private Git process early: SIGTERM to its process group, then
 * SIGKILL after `GIT_TERM_GRACE_MS`; a process outside the
 * group still holding its pipes is cut off 5 s after that (`abandon`), so
 * nothing waits for an orphan. Answers the cancel for when it ended. */
function endGit(child: ChildProcess, abandon: () => void): () => void {
  signalGit(child, "SIGTERM");
  let last: ReturnType<typeof setTimeout> | null = null;
  const kill = setTimeout(() => {
    signalGit(child, "SIGKILL");
    last = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      abandon();
    }, 5_000);
  }, GIT_TERM_GRACE_MS);
  return () => {
    clearTimeout(kill);
    if (last) clearTimeout(last);
  };
}
/** The private Git process every helper here runs: no hooks, attributes,
 * system or global configuration, nothing beneath a home directory, nor
 * network protocols (unless the transport boundary supplies them). Its own
 * process group (`detached`), so that ending it early ends the filters and
 * transports it started too (`endGit`); on Windows, in a job of its own. */
function spawnGit(cwd: string, args: string[], indexFile?: string, transport?: { token: string }, options: GitOptions = {}) {
  const program = gitProgram();
  if (WINDOWS && !hearsInterrupts && windowsNativeLoaded()) {
    windowsHearInterrupts();
    hearsInterrupts = true;
  }
  const child = spawn(
    program.file,
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "protocol.allow=never",
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      "-c",
      "pack.threads=1",
      "-c",
      "pack.windowMemory=16m",
      // A pack's path can pass 260 characters before the repository says so itself.
      ...(WINDOWS ? ["-c", "core.longpaths=true"] : []),
      ...args,
    ],
    {
      cwd,
      env: {
        ...program.env,
        // HOME holds nothing. Git takes its global excludes from
        // HOME (`core.excludesFile`'s default, `$HOME/.config/git/ignore`,
        // which GIT_CONFIG_GLOBAL leaves in place), libcurl and git-lfs a
        // `.netrc`, gpg its home; the cwd, HOME before, is often a checkout,
        // whose files a repository ships. /dev/null is no directory: nothing
        // is ever found beneath it, and nobody can put anything there.
        HOME: "/dev/null",
        LANG: "C",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "Destination Workspace",
        GIT_AUTHOR_EMAIL: "workspace@invalid",
        GIT_COMMITTER_NAME: "Destination Workspace",
        GIT_COMMITTER_EMAIL: "workspace@invalid",
        // Only the reviewed GitHub import/push boundary supplies this option.
        // Tokens are process-private environment values, never argv, URLs or diagnostics.
        ...(transport ? { GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${transport.token}`).toString("base64")}`, GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false", GIT_CONFIG_KEY_2: "credential.helper", GIT_CONFIG_VALUE_2: "" } : {}),
        ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
        ...(options.env ?? {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      ...(WINDOWS ? { windowsHide: true } : { detached: true }),
    },
  );
  runningGit.add(child);
  if (WINDOWS && child.pid && windowsNativeLoaded()) {
    const job = windowsHoldProcess(child.pid);
    if (job) {
      gitJobs.set(child, job);
      child.once("exit", () => {
        gitJobs.delete(child);
        windowsCloseHandle(job);
      });
    }
  }
  child.once("exit", () => runningGit.delete(child));
  child.once("error", () => runningGit.delete(child));
  if (!exitHook) {
    exitHook = true;
    // A private Git outlives no worker: its group ends with this process, and
    // on Windows its job does by itself.
    if (!WINDOWS)
      process.once("exit", () => {
        for (const running of runningGit) signalGit(running, "SIGTERM");
      });
  }
  return child;
}
/** A private Git process whose standard output is too large to hold (a
 * blob up to the file limit): each piece goes to `each` in order, and the
 * process waits while `each` does. Answers the exit code; a kill (the
 * deadline, or `each` failing) is a failure. */
export function gitStream(cwd: string, args: string[], each: (chunk: Buffer) => Promise<void>, options: GitOptions & { input?: Buffer | string } = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawnGit(cwd, args, undefined, undefined, options);
    let failed: unknown = null;
    let settled = false;
    let ending: (() => void) | null = null;
    let pending: Promise<void> = Promise.resolve();
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ending?.();
      done();
    };
    const failure = () => new WorkspaceError("git_failed", "Bounded private Git operation failed; preserve state for inspection");
    const fail = (error: unknown) => {
      if (failed) return;
      failed = error;
      ending = endGit(child, () => settle(() => reject(failed)));
      // What it still prints is dropped, so its end is seen.
      child.stdout?.resume();
    };
    const timer = setTimeout(() => fail(failure()), options.timeoutMs ?? 30_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      if (failed) return;
      child.stdout!.pause();
      pending = pending.then(() => each(chunk)).then(
        () => {
          if (!failed) child.stdout!.resume();
        },
        (error) => fail(error),
      );
    });
    child.stderr!.on("data", () => {});
    child.on("error", (error) => settle(() => reject(error)));
    child.on("close", (code) => {
      void pending.then(() =>
        settle(() => {
          if (failed || code === null) reject(failed ?? failure());
          else resolve(code);
        }),
      );
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(options.input);
  });
}
/* Synchronization never interprets file contents, and no file or
 * directory name decides what is published: not `.env`, a key file,
 * `node_modules` or `dist`, which can hold anything and be called anything.
 * Structural path rules (`safeTreePath`), file types, sizes and the project's
 * own ignore files are the only rules; the workspace's synchronization
 * additionally leaves the platform's per-worker directories
 * (`PLATFORM_ROOT_ENTRIES`, workspace-objects.ts) on the worker. */
export type TreeEntry = { file: string; mode: "100644" | "100755" | "120000" | "160000"; oid: string };
export async function selectedTree(repo: string, commit: string): Promise<TreeEntry[]> {
  if (!/^[0-9a-f]{40}$/.test(commit) || (await git(repo, ["cat-file", "-t", commit])).toString().trim() !== "commit")
    throw new WorkspaceError("invalid_tip", "Selected tip must be a SHA-1 commit");
  const raw = await git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (!Buffer.from(raw.toString("utf8")).equals(raw)) throw new WorkspaceError("unsafe_path", "Non-UTF8 tree names unsupported");
  const records = raw.toString("utf8").split("\0").filter(Boolean);
  if (records.length > STORAGE_LIMITS.treeEntries)
    throw new WorkspaceError("too_large", `The branch's tree has ${records.length} entries, over the ${STORAGE_LIMITS.treeEntries} a snapshot carries`);
  const entries: TreeEntry[] = [];
  for (const record of records) {
    const match = /^(?:(100644|100755|120000) blob|(160000) commit) ([0-9a-f]{40})\t(.+)$/.exec(record);
    if (!match) throw new WorkspaceError("unsafe_tree", "Special tree modes unsupported");
    safeTreePath(match[4]!);
    entries.push({ file: match[4]!, mode: (match[1] ?? match[2]) as TreeEntry["mode"], oid: match[3]! });
  }
  return entries;
}
/** Bytes as a reader reads them: binary units, the limit's own (5 MiB). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} byte${bytes === 1 ? "" : "s"}`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}
/** How much content that nobody tracks or ignores a checkout's snapshot
 * (`snapshotTree`) carries without asking: what the workspace's snapshot
 * does not hold yet (`SnapshotOptions.accepted`). A size, never a name: a
 * dependency tree, build output or a cache can be called anything. */
export const UNEXPLAINED_CONTENT_LIMIT_BYTES = 5 * 1024 * 1024;
const MEASURE_BATCH = 64;
/** The unexplained directory a path lies in, as a whole: its shallowest
 * ancestor that holds nothing explained (`app/node_modules/`, `build/`,
 * whatever it is called), or the path itself when its own directory holds
 * explained files. */
function unexplainedGroup(file: string, explainedDirectories: ReadonlySet<string>): string {
  for (let end = file.indexOf("/"); end !== -1; end = file.indexOf("/", end + 1)) {
    const directory = file.slice(0, end);
    if (!explainedDirectories.has(directory)) return `${directory}/`;
  }
  return file;
}
/** Refuses a snapshot whose unexplained files (neither tracked, ignored nor
 * already published) total more than the limit, before any of them is read
 * or hashed. The refusal names the directories (or files) whose bytes put the
 * total over the limit, largest first, as the account workspace's size
 * refusal does: never a name rule, which only sees the trees it was told
 * about. */
async function refuseUnexplainedContent(cwd: string, unexplained: readonly string[], explained: Iterable<string>, limit: number) {
  if (limit === Number.POSITIVE_INFINITY) return;
  const explainedDirectories = new Set<string>();
  for (const file of explained)
    for (let end = file.indexOf("/"); end !== -1; end = file.indexOf("/", end + 1)) explainedDirectories.add(file.slice(0, end));
  const groups = new Map<string, { bytes: number; files: number }>();
  // Past the entry budget the totals are lower bounds; the entry count refuses then anyway.
  const measured = Math.min(unexplained.length, STORAGE_LIMITS.treeEntries);
  let total = 0;
  for (let index = 0; index < measured; index += MEASURE_BATCH) {
    const batch = unexplained.slice(index, Math.min(index + MEASURE_BATCH, measured));
    const stats = await Promise.all(
      batch.map((file) =>
        fs.lstat(path.join(cwd, file)).catch((error) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        }),
      ),
    );
    batch.forEach((file, position) => {
      const stat = stats[position];
      if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) return;
      total += stat.size;
      const key = unexplainedGroup(file, explainedDirectories);
      const group = groups.get(key) ?? { bytes: 0, files: 0 };
      group.bytes += stat.size;
      group.files++;
      groups.set(key, group);
    });
  }
  if (total <= limit) return;
  const responsible: Array<[string, { bytes: number; files: number }]> = [];
  let remaining = total;
  for (const entry of [...groups].sort((a, b) => b[1].bytes - a[1].bytes || (a[0] < b[0] ? -1 : 1))) {
    if (remaining <= limit) break;
    responsible.push(entry);
    remaining -= entry[1].bytes;
  }
  const shown = responsible.slice(0, 3).map(([name, group]) =>
    `${JSON.stringify(name).slice(0, 300)} (${formatBytes(group.bytes)} in ${group.files} file${group.files === 1 ? "" : "s"})`);
  const more = responsible.length - shown.length;
  throw new WorkspaceError(
    "too_large",
    `Unpublished content that this checkout neither tracks nor ignores totals ${formatBytes(total)}${measured < unexplained.length ? " or more" : ""}, over the ${formatBytes(limit)} automatic publication limit; responsible: ${shown.join(", ")}${more > 0 ? `; and ${more} more` : ""}`,
  );
}
export async function materializeTree(repo: string, destination: string, entries: TreeEntry[], limit: number, message: string) {
  let total = 0;
  for (const entry of entries) {
    const target = path.join(destination, entry.file);
    if (entry.mode === "160000") {
      // A gitlink is an inert leaf pointer. Hydration creates only the empty
      // mount point and never fetches or traverses the submodule repository.
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      continue;
    }
    const bytes = await git(repo, ["cat-file", "blob", entry.oid]);
    if ((total += bytes.length) > limit) throw new WorkspaceError("too_large", message);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await noSymlinkAncestors(path.dirname(target));
    if (entry.mode === "120000" && diskRules().symbolicLinks) await fs.symlink(symlinkTarget(bytes), target);
    else await fs.writeFile(target, bytes, { mode: entry.mode === "100755" ? 0o700 : 0o600, flag: "wx" });
  }
}
/** What a checkout snapshot counts as explained beyond what the checkout
 * tracks or ignores, and how much else it carries. */
export type FileEntryMode = "100644" | "100755" | "120000";
export type SnapshotOptions = {
  /** Paths, relative to the checkout, that the workspace's snapshot already
   * holds (the sync engine's base). Published content is not measured again:
   * the snapshot refuses what the workspace's synchronization would refuse in
   * this checkout, not what it already took (a remediation's confirmation
   * included). Asked only when the checkout holds files it neither tracks nor
   * ignores. */
  accepted?: () => Promise<ReadonlySet<string> | undefined>;
  /** The unexplained-content limit; a confirmed large publication lifts it. */
  unexplainedLimitBytes?: number;
  /** A linked checkout's view from the sync engine, in place of
   * the 128 MiB export (`maxBytes`, and whole files of at most 32 MiB) that a
   * legacy workbench and the time before the engine opens use: `blob` answers
   * a file's blob id where the engine knows the file
   * as the disk holds it now (its stat cache, or its record of a file over
   * the file limit its Git wrote), so it is not read again; every other file
   * is hashed as a stream, each at most `fileBytes`, `totalBytes` in all. The
   * tree is only compared then (`write-tree --missing-ok`). `mode` answers the
   * mode the workspace has for a file, which a disk without modes (Windows)
   * can't tell: an untracked file may be another worker's executable. */
  engine?: { blob: (file: string, st: BigIntStats) => string | null; mode: (file: string) => Promise<FileEntryMode | null>; fileBytes: number; totalBytes: number };
  /** Where the snapshot does its Git work, for a caller that goes on to diff
   * the tree (`withGitScratch`): the tree is written there, with every file
   * version that neither the checkout's HEAD nor its index has. Without it, a
   * snapshot uses the repository's own index, so its caller holds the
   * repository's queue. */
  scratch?: GitScratch;
};
/** Git work space beside a repository: a directory for index files, and the
 * environment in which Git reads the repository's objects and writes new ones
 * to an object directory of the work space. */
export type GitScratch = { directory: string; env: { GIT_OBJECT_DIRECTORY: string; GIT_ALTERNATE_OBJECT_DIRECTORIES: string } };
/** Runs `work` with a work space of its own, removed after it: nothing a look
 * at a checkout writes stays in the repository, and no other Git work there
 * meets it, so it needs no queue. */
export async function withGitScratch<T>(repo: string, work: (scratch: GitScratch) => Promise<T>): Promise<T> {
  const objects = path.resolve(repo, (await git(repo, ["rev-parse", "--git-path", "objects"])).toString().trim());
  const directory = await fs.mkdtemp(path.join(repo, SCRATCH_PREFIX));
  try {
    const own = path.join(directory, "objects");
    await fs.mkdir(own, { mode: 0o700 });
    return await work({ directory, env: { GIT_OBJECT_DIRECTORY: own, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects } });
  } finally {
    await removeDirectory(directory, { force: true });
  }
}
/** `work` for every item, `size` at a time. Each turn waits for the file
 * system's threads, which the sync engine keeps busy while it writes a
 * checkout: thousands of turns, one after the other, would add up. */
export async function inBatches<T, R>(items: readonly T[], work: (item: T) => R | Promise<R>, size = 256): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += size) results.push(...(await Promise.all(items.slice(index, index + size).map((item) => work(item)))));
  return results;
}
/** Those of `files` (relative to `cwd`) that lie in no linked folder: Git for
 * Windows lists what a junction leads to as if it were in the checkout. */
async function outsideLinks(cwd: string, files: readonly string[]): Promise<string[]> {
  const verdicts = new Map<string, boolean>([[".", false]]);
  const linked = async (directory: string): Promise<boolean> => {
    let verdict = verdicts.get(directory);
    if (verdict === undefined) {
      verdict = (await linked(path.posix.dirname(directory))) || (await fs.lstat(path.join(cwd, directory)).then((stat) => stat.isSymbolicLink(), () => false));
      verdicts.set(directory, verdict);
    }
    return verdict;
  };
  const found: string[] = [];
  for (const file of files) if (!(await linked(path.posix.dirname(file)))) found.push(file);
  return found;
}
/** What `files` hold now, as index entries, for a snapshot with the sync
 * engine's view of the checkout (`SnapshotOptions.engine`). `held`: whether
 * the repository has this version of a file, as its HEAD's or its index's;
 * `modeOf`: a file's mode. */
async function engineEntries(
  repo: string,
  cwd: string,
  files: string[],
  engine: NonNullable<SnapshotOptions["engine"]>,
  scratch: GitScratch | undefined,
  held: (file: string, oid: string) => boolean,
  modeOf: (file: string, st: BigIntStats) => Promise<FileEntryMode>,
) {
  const entries: Array<{ file: string; value: string }> = [];
  let hashed = 0;
  await inBatches([...new Set(files.map((file) => path.dirname(path.join(cwd, file))))], noSymlinkAncestors);
  // A part at a time: other work of the process runs in between.
  for (let from = 0; from < files.length; from += 256) {
    const part = await inBatches(files.slice(from, from + 256), async (file) => {
      const absolute = path.join(cwd, file), st = await fs.lstat(absolute, { bigint: true });
      return { file, absolute, st, known: st.isFile() ? engine.blob(file, st) : null };
    });
    for (const { file, st, known } of part) {
      if (known || st.isSymbolicLink()) continue;
      if (st.isFile() && Number(st.size) > engine.fileBytes)
        throw new WorkspaceError("too_large", `${JSON.stringify(file)} is ${formatBytes(Number(st.size))}, over the ${formatBytes(engine.fileBytes)} file limit, and not as this worker's Git last wrote it: commit it with Git in a terminal`);
      if ((hashed += Number(st.size)) > engine.totalBytes)
        throw new WorkspaceError("too_large", `The checkout's files this worker hashes again total more than ${formatBytes(engine.totalBytes)}, the workspace's limit`);
    }
    // The engine may know none of them, such as after a checkout was restored:
    // a Git process for each would take minutes on a busy machine.
    const oids = await inBatches(part, ({ absolute, st, known }) => known ?? (st.isFile() ? regularBlobId(absolute, engine.fileBytes) : null), 32);
    for (const [index, { file, absolute, st }] of part.entries()) {
      let oid = oids[index];
      if (st.isSymbolicLink())
        oid = (await git(repo, ["hash-object", ...(scratch ? ["-w"] : []), "--stdin", "--no-filters"], await readSourceEntry(absolute), undefined, undefined, scratch ? { env: scratch.env } : {})).toString().trim();
      // To be diffed, a version has to be in an object directory.
      else if (!oid || (scratch && !held(file, oid))) oid = await hashRegularStream(repo, absolute, engine.fileBytes, scratch);
      entries.push({ file, value: `${await modeOf(file, st)} ${oid}\t${file}\0` });
    }
  }
  return entries;
}
export async function snapshotTree(
  repo: string,
  cwd: string,
  canonicalHead?: string | null,
  maxBytes = 128 * 1024 * 1024,
  options: SnapshotOptions = {},
) {
  const scratch = options.scratch, written = scratch ? { env: scratch.env } : {};
  const treeIndex = scratch ? path.join(scratch.directory, "index") : undefined;
  // Never run Git against workbench config. Inspect state markers and a bounded index copy
  // using our own repository instead; preserve staged entries and unresolved conflicts.
  const metadata = path.join(cwd, ".git");
  let workbenchIndex: string | null = null;
  if (
    await fs.lstat(metadata).then(
      () => true,
      (e) => {
        if (e.code === "ENOENT") return false;
        throw e;
      },
    )
  ) {
    await noSymlinkAncestors(metadata);
    const metadataStat = await fs.lstat(metadata);
    let gitDirectory = metadata;
    if (metadataStat.isFile()) {
      const marker = (await readRegular(metadata, 4096)).toString("utf8").trim();
      const match = /^gitdir: (.+)$/.exec(marker);
      if (!match || !path.isAbsolute(match[1]!)) throw new WorkspaceError("unsafe_git", "Invalid linked worktree metadata");
      gitDirectory = path.normalize(match[1]!);
      if (!directlyInside(gitDirectory, path.join(repo, "worktrees"))) throw new WorkspaceError("unsafe_git", "Linked worktree belongs to another repository");
      await noSymlinkAncestors(gitDirectory);
    } else if (!metadataStat.isDirectory()) throw new WorkspaceError("unsafe_git", "Invalid worktree metadata");
    // An operation marker only proves that a Git command is mid-flight, not that
    // anything is wrong: an agent resolving a cherry-pick owns these for as long
    // as the resolution takes, and `index.lock` exists for milliseconds during
    // every ordinary write. Publication still refuses, but the condition is
    // transient by construction, so it is reported separately from an actually
    // stuck checkout and must persist before it becomes a durable incident.
    for (const name of WORKBENCH_OPERATION_MARKERS) {
      if (
        await fs.lstat(path.join(gitDirectory, name)).then(
          () => true,
          (e) => {
            if (e.code === "ENOENT") return false;
            throw e;
          },
        )
      )
        throw new WorkspaceError(
          "workbench_operation_in_progress",
          "Git merge/rebase/index operation remains in progress; preserve and resolve it before publication",
        );
    }
    const index = path.join(gitDirectory, "index");
    if (
      await fs.lstat(index).then(
        () => true,
        (e) => {
          if (e.code === "ENOENT") return false;
          throw e;
        },
      )
    ) {
      const copy = path.join(scratch?.directory ?? repo, "inspection-index");
      await fs.writeFile(copy, await readRegular(index, 8 * 1024 * 1024), { mode: 0o600 });
      if ((await git(repo, ["ls-files", "--unmerged", "-z"], undefined, copy)).length)
        throw new WorkspaceError("workbench_conflict", "Unmerged index entries retained; resolve explicitly before publication");
      workbenchIndex = copy;
    }
  }
  const canonical = canonicalHead ? await selectedTree(repo, canonicalHead) : [];
  const indexedGitlinks = new Map<string, string>();
  const indexedFiles = new Map<string, string>();
  const knownModes = new Map<string, FileEntryMode>();
  for (const entry of canonical) if (entry.mode !== "160000") knownModes.set(entry.file, entry.mode);
  if (workbenchIndex) {
    const indexed = await git(repo, ["ls-files", "--stage", "-z"], undefined, workbenchIndex);
    if (!Buffer.from(indexed.toString()).equals(indexed)) throw new WorkspaceError("unsafe_path", "Non-UTF8 index names unsupported");
    for (const record of indexed.toString().split("\0").filter(Boolean)) {
      const match = /^(100644|100755|120000|160000) ([0-9a-f]{40}) 0\t(.+)$/.exec(record);
      if (!match) throw new WorkspaceError("unsafe_tree", "Malformed workbench index entry");
      safeTreePath(match[3]!);
      if (match[1] === "160000") indexedGitlinks.set(match[3]!, match[2]!);
      else {
        indexedFiles.set(match[3]!, match[2]!);
        knownModes.set(match[3]!, match[1] as FileEntryMode);
      }
    }
  }
  // Where the disk keeps no modes (Windows), a file has the workspace's, else
  // the index's, else the head's.
  const rules = diskRules();
  const modeOf = async (file: string, st: { mode: number | bigint; isSymbolicLink(): boolean }): Promise<FileEntryMode> => {
    if (st.isSymbolicLink()) return "120000";
    if (rules.executableBit) return Number(st.mode) & 0o111 ? "100755" : "100644";
    return (await options.engine?.mode(file)) ?? knownModes.get(file) ?? "100644";
  };
  const canonicalGitlinks = new Map(canonical.filter(entry => entry.mode === "160000").map(entry => [entry.file, entry.oid]));
  const gitlinks = new Map([...canonicalGitlinks, ...indexedGitlinks]);
  for (const file of [...gitlinks.keys()]) {
    const entry = await fs.lstat(path.join(cwd, file)).catch(error => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!entry) gitlinks.delete(file);
    else if (!entry.isDirectory() || entry.isSymbolicLink()) gitlinks.delete(file);
  }
  const gitlinkRoots: string[] = [];
  for (const file of [...gitlinks.keys()].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))) {
    let parent = path.posix.dirname(file);
    let nested = false;
    while (parent !== ".") {
      if (gitlinks.has(parent)) {
        nested = true;
        break;
      }
      parent = path.posix.dirname(parent);
    }
    if (nested) gitlinks.delete(file);
    else gitlinkRoots.push(file);
  }
  await git(repo, ["read-tree", "--empty"], undefined, treeIndex);
  const listing = await git(repo, [
    `--work-tree=${cwd}`,
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ".",
    ...gitlinkRoots.map(file => `:(exclude,literal)${file}`),
  ], undefined, treeIndex);
  if (!Buffer.from(listing.toString()).equals(listing)) throw new WorkspaceError("unsafe_path", "Non-UTF8 names unsupported");
  const listed = listing.toString().split("\0").filter(Boolean);
  const beneathGitlink = (file: string) => {
    let current = file;
    while (true) {
      if (gitlinks.has(current)) return true;
      const parent = path.posix.dirname(current);
      if (parent === "." || parent === current) return false;
      current = parent;
    }
  };
  const headFiles = new Map(canonical.filter(entry => entry.mode !== "160000").map(entry => [entry.file, entry.oid]));
  const tracked = [...new Set([...headFiles.keys(), ...indexedFiles.keys()])];
  // Git ignore rules govern newly discovered files, never delete accepted tracked source.
  // A directory in a tracked file's place is not that file: Git lists what it holds.
  const exists = await inBatches(tracked, (file) => fs.lstat(path.join(cwd, file)).then((st) => !st.isDirectory(), error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }));
  const files = [...new Set([...(WINDOWS ? await outsideLinks(cwd, listed) : listed), ...tracked.filter((_, index) => exists[index])])]
    // A stray `nul` that Git Bash made (Windows) is no part of the workspace.
    .filter(file => !beneathGitlink(file) && !unheldPath(rules, file))
    .sort();
  // What nobody tracks, ignores or already published is measured before
  // anything is read or hashed, whatever it is called. Until then a
  // `node_modules` segment was refused by name, whatever its size, and a
  // dependency tree under any other name went through unnoticed.
  const trackedFiles = new Set(tracked), untracked = files.filter((file) => !trackedFiles.has(file));
  const accepted = (untracked.length ? await options.accepted?.() : undefined) ?? new Set<string>();
  await refuseUnexplainedContent(
    cwd,
    untracked.filter((file) => !accepted.has(file)),
    [...trackedFiles, ...accepted],
    options.unexplainedLimitBytes ?? UNEXPLAINED_CONTENT_LIMIT_BYTES,
  );
  if (files.length + gitlinks.size > STORAGE_LIMITS.treeEntries)
    throw new WorkspaceError("too_large", `The checkout holds ${files.length + gitlinks.size} files, over the ${STORAGE_LIMITS.treeEntries} a snapshot carries`);
  let size = 0;
  const records: Array<{ file: string; value: string }> = [...gitlinks].map(([file, oid]) => ({
    file,
    value: `160000 ${oid}\t${file}\0`,
  }));
  const engine = options.engine;
  for (const file of files) safeTreePath(file);
  if (engine) records.push(...(await engineEntries(repo, cwd, files, engine, scratch, (file, oid) => headFiles.get(file) === oid || indexedFiles.get(file) === oid, modeOf)));
  else for (const file of files) {
    const bytes = await readSourceEntry(path.join(cwd, file));
    if ((size += bytes.length) > maxBytes)
      throw new WorkspaceError("too_large", `The checkout's files total more than ${formatBytes(maxBytes)}, the most a snapshot carries`);
    const st = await fs.lstat(path.join(cwd, file));
    const oid = (await git(repo, ["hash-object", "-w", "--stdin", "--no-filters"], bytes, undefined, undefined, written)).toString().trim();
    records.push({ file, value: `${await modeOf(file, st)} ${oid}\t${file}\0` });
  }
  await git(repo, ["update-index", "-z", "--index-info"], records.sort((a, b) => a.file.localeCompare(b.file)).map(record => record.value).join(""), treeIndex);
  if (!engine) return (await git(repo, ["write-tree"], undefined, treeIndex, undefined, written)).toString().trim();
  const writeTree = async (env: Record<string, string>) => (await git(repo, ["write-tree", "--missing-ok"], undefined, treeIndex, undefined, { env })).toString().trim();
  // Only compared, a tree is never kept: no check leaves a dangling one behind.
  return scratch ? writeTree(scratch.env) : withGitScratch(repo, ({ env }) => writeTree(env));
}
/** A regular file opened to be hashed: without following a link, single-link, at most `limit` bytes. */
async function openBounded(file: string, limit: number) {
  const handle = await openWithoutFollowing(file);
  const st = await handle.stat().catch(async (error) => { await handle.close(); throw error; });
  if (st.isFile() && st.nlink === 1 && st.size <= limit) return { handle, size: st.size };
  await handle.close();
  throw new WorkspaceError("unsafe_file", "Only bounded single-link regular files accepted");
}
/** The id `git hash-object --no-filters` gives a regular file (`openBounded`),
 * read in this process; null when its size changed while it was read. */
export async function regularBlobId(file: string, limit: number): Promise<string | null> {
  const { handle, size } = await openBounded(file, limit);
  try {
    const hasher = objectHasher("blob", size), chunk = Buffer.allocUnsafe(Math.min(size, 1024 * 1024) + 1);
    for (let read = 0; ; ) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, read);
      if (!bytesRead) return read === size ? hasher.digest() : null;
      if ((read += bytesRead) > size) return null;
      hasher.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}
/** `git hash-object --stdin --no-filters` of a regular file, streamed into
 * Git: opened without following a link, single-link, at most `limit` bytes
 * (also while it is read: a file growing past it fails). Written to `scratch`
 * when there is one, never to the repository. */
async function hashRegularStream(repo: string, file: string, limit: number, scratch?: GitScratch): Promise<string> {
  const { handle } = await openBounded(file, limit);
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawnGit(repo, ["hash-object", ...(scratch ? ["-w"] : []), "--stdin", "--no-filters"], undefined, undefined, scratch ? { env: scratch.env } : {});
      const output: Buffer[] = [];
      let failed: unknown = null,
        settled = false,
        ending: (() => void) | null = null,
        read = 0;
      const failure = () => new WorkspaceError("git_failed", "Bounded private Git operation failed; preserve state for inspection");
      const settle = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ending?.();
        done();
      };
      const fail = (error: unknown) => {
        if (failed) return;
        failed = error;
        stream.destroy();
        ending = endGit(child, () => settle(() => reject(failed)));
      };
      const timer = setTimeout(() => fail(failure()), 10 * 60_000);
      child.stdout!.on("data", (chunk: Buffer) => output.push(chunk));
      child.stderr!.on("data", () => undefined);
      child.on("error", (error) => settle(() => reject(error)));
      child.on("close", (code) =>
        settle(() => {
          if (failed || code !== 0) reject(failed ?? failure());
          else resolve(Buffer.concat(output).toString("utf8").trim());
        }),
      );
      child.stdin!.on("error", () => undefined);
      // One byte past the limit at most: enough to see the file grew past it.
      const stream = createReadStream("", { fd: handle.fd, autoClose: false, start: 0, end: limit });
      stream.on("data", (chunk) => {
        read += chunk.length;
        if (read > limit) fail(new WorkspaceError("unsafe_file", "Only bounded single-link regular files accepted"));
      });
      stream.on("error", (error) => fail(error));
      stream.pipe(child.stdin!);
    });
  } finally {
    await handle.close();
  }
}
