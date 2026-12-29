/**
 * A project repository's history over Git's own protocol.
 *
 * Every checkout of a project on this worker shares one repository
 * (`repositories/<project>`). With storage's `storage-git-protocol-v1` it is a
 * shallow, blobless partial clone whose promisor remote `otti` is storage:
 *
 * - `remote.otti.url` is `git://storage.otti.invalid/<project>` and
 *   `core.gitProxy` routes that host to the worker's own proxy
 *   (`<worker root>/bin/otti-git-proxy`, an absolute path), which carries each
 *   protocol v2 request through the worker's local socket and the relay to
 *   storage. Any Git command run in a checkout, by the platform, an agent or a
 *   person, can therefore fetch history (`git fetch --deepen`, `--unshallow`)
 *   and older file versions on demand (`git log -p`, `git blame`), without
 *   anything on PATH.
 * - Before the agent-facing rename that remote was `r5d`, at
 *   `git://storage.r5d.invalid/<project>`: the worker renames it
 *   (`adoptHistoryRemoteName`), at its start for every repository and
 *   whenever it sets the remote up.
 * - A checkout installs the last INSTALL_DEPTH commits of its branch,
 *   commits and directory listings only. The files the workspace sync
 *   delivered supply the current file contents (`completeTree`); storage sends
 *   only those they cannot: a dirty or missing file, a symlink, a file over
 *   32 MiB.
 * - Nothing here fetches by accident. Git fetches any object a command asks
 *   for that a partial clone lacks, commits included, with no negotiation:
 *   asking for a missing commit downloads its whole history. Existence checks
 *   therefore use `rev-list --missing=print`, which never fetches.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkspaceError } from "./contracts";
import { git, gitResult, gitTransportResult, readHostRegular } from "./files";
import { gitPath, replaceFile } from "./host-files";
import { historyChannelFailureSince } from "./history-channel-failures";
import { GitOid } from "./storage-wire";

export const HISTORY_REMOTE = "otti";
/** The host the proxy serves; `.invalid` never resolves, so nothing but the
 * proxy can answer for it. */
export const HISTORY_DOMAIN = "otti.invalid";
export const HISTORY_HOST = `storage.${HISTORY_DOMAIN}`;
/** The history remote's name and host before the agent-facing rename: only
 * ever recognized, to rename the remote (`adoptHistoryRemoteName`). */
const RETIRED_HISTORY_REMOTE = "r5d";
const RETIRED_HISTORY_HOST = "storage.r5d.invalid";
/** Commits a new checkout starts with. */
export const INSTALL_DEPTH = 50;
/** How far a checkout's history and its source branch's are deepened, at
 * most, to hold their merge base, so `git merge <source>` works. */
const MERGE_BASE_DEEPENING = [50, 100, 200, 400, 800];
const FETCH_TIMEOUT_MS = 180_000;
/** Below these, Git lacks `fetch --no-write-fetch-head` and dependable
 * partial clones in linked worktrees: such a worker keeps the bundle path. */
const MINIMUM_GIT = [2, 30] as const;
/** Working files larger than this are fetched rather than hashed: the
 * workspace sync carries none, and one may be a Git LFS file whose blob is
 * its pointer. */
const LARGEST_HASHED_FILE = 32 * 1024 * 1024;
const FETCH_BATCH = 5000;

let versionCheck: Promise<{ supported: boolean; version: string | null }> | undefined;
/** Whether this host's Git can hold shallow, blobless partial clones over
 * protocol v2. Read once per process. */
export function gitHistorySupport() {
  versionCheck ??= gitResult(os.tmpdir(), ["--version"]).then(
    ({ code, stdout }) => {
      const match = /git version (\d+)\.(\d+)/.exec(stdout.toString("utf8"));
      if (code !== 0 || !match) return { supported: false, version: null };
      const [major, minor] = [Number(match[1]), Number(match[2])];
      return { supported: major > MINIMUM_GIT[0] || (major === MINIMUM_GIT[0] && minor >= MINIMUM_GIT[1]), version: `${major}.${minor}` };
    },
    () => ({ supported: false, version: null }),
  );
  return versionCheck;
}

/** The repository's own configuration in file order, each entry as Git lists
 * it: its key (section and name in lower case, a subsection as written) and
 * its value. */
export async function localGitConfig(repo: string): Promise<Array<[string, string]>> {
  const { code, stdout } = await gitResult(repo, ["config", "--local", "--list", "-z"]);
  if (code !== 0) throw new WorkspaceError("git_failed", `The repository's Git configuration could not be read (git config --list: exit ${code})`, true);
  return stdout.toString("utf8").split("\0").filter(Boolean).map((entry) => {
    const newline = entry.indexOf("\n");
    return newline < 0 ? [entry, ""] : [entry.slice(0, newline), entry.slice(newline + 1)];
  });
}
/** A configuration key as Git lists it: section and name in lower case. */
function listedKey(key: string) {
  const first = key.indexOf("."), last = key.lastIndexOf(".");
  return first === last ? key.toLowerCase() : `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}${key.slice(last).toLowerCase()}`;
}
const values = (config: ReadonlyArray<[string, string]>, key: string) => config.filter(([name]) => name === listedKey(key)).map(([, value]) => value);
/** A remote of the configuration: whether it has any setting, and its URLs. */
function configuredRemote(config: ReadonlyArray<[string, string]>, name: string) {
  return { configured: config.some(([key]) => key.startsWith(`remote.${name}.`)), urls: values(config, `remote.${name}.url`) };
}
/** Whether a remote's one URL is storage's, under the name of either release:
 * a renamed remote keeps its earlier URL until the settings follow. */
const historyUrls = (urls: string[]) => urls.length === 1 && [HISTORY_HOST, RETIRED_HISTORY_HOST].some((host) => urls[0]!.startsWith(`git://${host}/`));
/** Whether the configuration has storage's history remote, under either name. */
export const hasHistoryRemote = (config: ReadonlyArray<[string, string]>) =>
  [HISTORY_REMOTE, RETIRED_HISTORY_REMOTE].some((name) => historyUrls(configuredRemote(config, name).urls));
/** Whether the repository still has storage's history remote under its name
 * from before the agent-facing rename. */
export async function hasRetiredHistoryRemote(repo: string) {
  return historyUrls(configuredRemote(await localGitConfig(repo), RETIRED_HISTORY_REMOTE).urls);
}
/** A remote `otti` the user made: never changed, so the history remote is not set up. */
export const HISTORY_REMOTE_TAKEN_CODE = "history_remote_taken";
/** A value pattern of `git config` (a POSIX extended regular expression)
 * that matches exactly `value`. */
export const exactConfigValue = (value: string) => `^${value.replace(/[\\.[()*+?{|^$]/g, "\\$&")}$`;
/** The remote-tracking refs of remote `name`; a symbolic one with its target. */
async function remoteTrackingRefs(repo: string, name: string) {
  const prefix = `refs/remotes/${name}/`;
  return (await git(repo, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)", `refs/remotes/${name}`]))
    .toString("utf8").split("\n").filter((line) => line.startsWith(prefix)).map((line) => {
      const [ref, oid, target] = line.split(" ");
      return { ref: ref!, oid: oid!, target: target || null, branch: ref!.slice(prefix.length) };
    });
}

/**
 * The agent-facing rename of the repository's history remote: `r5d` becomes
 * `otti`, as `git remote rename` would rename it, but
 * with every remote-tracking ref in one transaction (`git remote rename`
 * moves them one by one, rewriting the packed refs each time: half a minute
 * for 3,000 branches). The remote's section moves, with every setting in it;
 * then what names it elsewhere: its default fetch refspec, the branches'
 * upstreams and push remotes, `remote.pushDefault`, and its remote-tracking
 * refs, a symbolic one (`git remote set-head`) pointing at the same branch
 * under `otti`. Each step finds its own leftovers, so a rename that stopped
 * part way is finished. A repository with both remotes (a release before the
 * rename set `r5d` up again) loses `r5d`'s section, its upstreams and refs
 * moving to `otti`. A remote `otti` that isn't storage's is the user's: the
 * repository is refused (`history_remote_taken`), and nothing of it
 * changes. A remote `r5d` that isn't storage's is the user's too: it stays,
 * with what tracks it. Idempotent; the caller holds the repository's queue.
 * Answers whether anything changed.
 */
export async function adoptHistoryRemoteName(repo: string): Promise<boolean> {
  let config = await localGitConfig(repo);
  const current = configuredRemote(config, HISTORY_REMOTE), retired = configuredRemote(config, RETIRED_HISTORY_REMOTE);
  if (current.configured && !historyUrls(current.urls))
    throw new WorkspaceError(
      HISTORY_REMOTE_TAKEN_CODE,
      `This project's repository on the worker has a remote named ${HISTORY_REMOTE} of its own (${current.urls.length ? current.urls.join(", ") : "without a URL"}), the name of the worker's remote for the project's history from storage, which the worker never changes: rename it (git remote rename ${HISTORY_REMOTE} <another name>, in any of the project's checkouts), and the worker sets its own up.`,
      true,
    );
  if (retired.configured && !historyUrls(retired.urls)) return false;
  let changed = false;
  if (retired.configured) {
    await git(repo, ["config", "--local", ...(current.configured
      ? ["--remove-section", `remote.${RETIRED_HISTORY_REMOTE}`]
      : ["--rename-section", `remote.${RETIRED_HISTORY_REMOTE}`, `remote.${HISTORY_REMOTE}`])]);
    changed = true;
    config = await localGitConfig(repo);
  }
  if (!configuredRemote(config, HISTORY_REMOTE).configured) return changed;
  const retiredRefspec = `+refs/heads/*:refs/remotes/${RETIRED_HISTORY_REMOTE}/*`;
  for (const [key, value] of config) {
    const renamed = key === `remote.${HISTORY_REMOTE}.fetch` && value === retiredRefspec ? `+refs/heads/*:refs/remotes/${HISTORY_REMOTE}/*`
      : value === RETIRED_HISTORY_REMOTE && (key === "remote.pushdefault" || /^branch\..+\.(?:remote|pushremote)$/s.test(key)) ? HISTORY_REMOTE
      : null;
    if (renamed === null) continue;
    await git(repo, ["config", "--local", "--replace-all", key, renamed, exactConfigValue(value)]);
    changed = true;
  }
  const leftovers = await remoteTrackingRefs(repo, RETIRED_HISTORY_REMOTE);
  if (leftovers.length) {
    const held = new Set((await remoteTrackingRefs(repo, HISTORY_REMOTE)).map((entry) => entry.branch));
    // A symbolic ref (`git remote set-head`) first: one left pointing at a ref
    // the transaction below deleted would be a broken ref, which Git skips
    // with a warning and this step could no longer find.
    for (const entry of leftovers.filter((entry) => entry.target)) {
      const prefix = `refs/remotes/${RETIRED_HISTORY_REMOTE}/`;
      const target = entry.target!.startsWith(prefix) ? `refs/remotes/${HISTORY_REMOTE}/${entry.target!.slice(prefix.length)}` : entry.target!;
      if (!held.has(entry.branch)) await git(repo, ["symbolic-ref", `refs/remotes/${HISTORY_REMOTE}/${entry.branch}`, target]);
      await git(repo, ["symbolic-ref", "--delete", entry.ref]);
    }
    const moves = leftovers.filter((entry) => !entry.target).flatMap((entry) => [
      ...(held.has(entry.branch) ? [] : [`create refs/remotes/${HISTORY_REMOTE}/${entry.branch} ${entry.oid}`]),
      `delete ${entry.ref} ${entry.oid}`,
    ]);
    // One transaction: every ref moves, or none.
    if (moves.length) await git(repo, ["update-ref", "-m", `remote: renamed ${RETIRED_HISTORY_REMOTE} to ${HISTORY_REMOTE}`, "--stdin"], `${moves.join("\n")}\n`, undefined, undefined, { timeoutMs: 120_000 });
    changed = true;
  }
  return changed;
}

/** Points the repository's `otti` remote at storage through `proxy`, as a
 * promisor remote, renaming the `r5d` remote of a release before the
 * agent-facing rename first (`adoptHistoryRemoteName`). Idempotent; the
 * caller remembers which repositories it set. Answers whether the rename
 * changed anything. */
export async function configureHistoryRemote(repo: string, repositoryId: string, proxy: string): Promise<boolean> {
  // Git starts it itself, on Windows by a path with `/`.
  proxy = gitPath(proxy);
  if (proxy.includes(" for ")) throw new WorkspaceError("history_unavailable", "The worker's Git proxy path cannot be named in core.gitProxy", true);
  const renamed = await adoptHistoryRemoteName(repo);
  const settings: Array<[string, string]> = [
    // Extensions (a partial clone's promisor remote) need format version 1.
    ["core.repositoryformatversion", "1"],
    [`remote.${HISTORY_REMOTE}.url`, `git://${HISTORY_HOST}/${repositoryId}`],
    [`remote.${HISTORY_REMOTE}.fetch`, `+refs/heads/*:refs/remotes/${HISTORY_REMOTE}/*`],
    [`remote.${HISTORY_REMOTE}.promisor`, "true"],
    [`remote.${HISTORY_REMOTE}.partialclonefilter`, "blob:none"],
    [`remote.${HISTORY_REMOTE}.tagOpt`, "--no-tags"],
    // `git fetch --all` and `git remote update` leave it out: without a
    // depth, every branch of the project with its whole history would come.
    [`remote.${HISTORY_REMOTE}.skipFetchAll`, "true"],
    ["extensions.partialClone", HISTORY_REMOTE],
    ["core.gitProxy", `${proxy} for ${HISTORY_DOMAIN}`],
    // The repository refuses every protocol it does not name (`protocol.allow
    // never`): git:// reaches only the proxy above, for that domain.
    ["protocol.git.allow", "always"],
  ];
  const config = await localGitConfig(repo);
  for (const [key, value] of settings) {
    const current = values(config, key);
    if (current.length === 1 && current[0] === value) continue;
    await git(repo, ["config", "--local", "--replace-all", key, value]);
  }
  return renamed;
}

/** Whether a linked checkout is on `branch`, and the branch at `commit`, as
 * Git's own files say: the checkout's `HEAD` (in `gitDirectory`), then the
 * branch's file, else its line in `packed-refs`, in the order Git reads them.
 * False wherever they don't say exactly that (`HEAD` elsewhere, another
 * commit, a symbolic branch, another ref storage, an unreadable file): only
 * Git can tell what holds then. */
export async function checkoutFilesAt(repo: string, gitDirectory: string, branch: string, commit: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const read = (file: string) =>
    readHostRegular(file).then((bytes) => bytes.toString("utf8"), (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  try {
    if ((await read(path.join(gitDirectory, "HEAD"))) !== `ref: ${ref}\n`) return false;
    const own = await read(path.join(repo, ...ref.split("/")));
    if (own !== null) return own === `${commit}\n`;
    return !!(await read(path.join(repo, "packed-refs")))?.includes(`\n${commit} ${ref}\n`);
  } catch {
    return false;
  }
}

/** Whether the repository holds `commit`, without fetching it. */
export async function localCommit(repo: string, commit: string) {
  GitOid.parse(commit);
  const { code, stdout } = await gitResult(repo, ["rev-list", "--missing=print", "--no-walk", commit]);
  return code === 0 && stdout.toString("utf8").trim() === commit;
}

/** The commits whose parents the repository does not hold (`.git/shallow`). */
export async function shallowBoundary(repo: string): Promise<string[]> {
  const content = await fs.readFile(path.join(repo, "shallow"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return content.split("\n").filter((line) => GitOid.safeParse(line).success);
}

/** Whether a new branch (or a commit fetched by id) comes shallow: into a
 * shallow or an empty repository. One that holds complete history (installed
 * through bundles, deepened with `--unshallow`, or whose branches all had
 * fewer commits than the depth) stays complete: Git writes a depth's boundary
 * into the repository's one shallow list, which applies to every branch, so a
 * depth fetch of a branch forked from `main` would cut `main`'s own complete
 * history to however many commits the depth leaves below the fork. */
async function installShallow(repo: string) {
  if ((await shallowBoundary(repo)).length) return true;
  const any = await gitResult(repo, ["rev-list", "-n", "1", "--all"]);
  return any.code !== 0 || !any.stdout.toString("utf8").trim();
}

/** Why a Git command failed, as Git (or, for a fetch, the worker's Git proxy)
 * said it: one bounded line. */
export function gitFailureLine(stderr: Buffer) {
  const text = stderr.toString("utf8");
  const remote = /remote error: ([^\n]+)/.exec(text)?.[1];
  const line = remote ?? text.split("\n").map((value) => value.trim()).filter(Boolean).at(-1) ?? "Git did not say why";
  return [...line].map((char) => (char.charCodeAt(0) < 32 ? " " : char)).join("").slice(0, 300);
}

/** The parents a commit object names, read from the object itself, past any
 * shallow boundary that hides them; null when the repository lacks it. */
async function objectParents(repo: string, commit: string): Promise<string[] | null> {
  const { code, stdout } = await gitResult(repo, ["cat-file", "commit", GitOid.parse(commit)]);
  if (code !== 0) return null;
  const header = stdout.toString("utf8").split("\n\n", 1)[0] ?? "";
  return header.split("\n").filter((line) => line.startsWith("parent ")).map((line) => GitOid.parse(line.slice(7).trim()));
}

/**
 * A depth fetch writes its boundary into the repository's one shallow list,
 * which applies to every branch: installing a branch with commits of its own
 * forked near another branch's tip cuts that branch's history by as many
 * commits (in one case `main`'s 50 dropped to 46 once a branch four commits
 * ahead of it was installed; one with 49 commits of its own
 * would leave `main` a single commit). A boundary the fetch added whose
 * parents the repository holds hides only history it has, so it goes again.
 * Every commit present has its history down to the list (Git keeps commits
 * connected; only file versions are left out), so the list stays true. Git's
 * own lock guards the file; a Git command changing it meanwhile keeps it.
 */
async function keepHeldHistory(repo: string, before: ReadonlySet<string>) {
  const after = await shallowBoundary(repo);
  const kept: string[] = [];
  for (const oid of after) {
    if (!before.has(oid)) {
      const parents = await objectParents(repo, oid);
      let held = !!parents?.length;
      for (const parent of parents ?? []) if (held) held = await localCommit(repo, parent);
      if (held) continue;
    }
    kept.push(oid);
  }
  if (kept.length === after.length) return;
  const file = path.join(repo, "shallow"), lock = `${file}.lock`;
  const handle = await fs.open(lock, "wx", 0o600).catch(() => null);
  if (!handle) return;
  let unchanged = false;
  // Git refuses every fetch that moves the list while its lock is there, so it
  // goes whatever fails, such as its write on a full disk.
  try {
    try {
      unchanged = (await shallowBoundary(repo)).join("\n") === after.join("\n");
      if (unchanged) await handle.writeFile(kept.map((oid) => `${oid}\n`).join(""));
    } finally {
      await handle.close();
    }
    if (!unchanged) return;
    if (kept.length) await replaceFile(lock, file);
    else await fs.rm(file, { force: true });
  } finally {
    await fs.rm(lock, { force: true }).catch(() => undefined);
  }
}

/** One fetch from storage: never tags, submodules or FETCH_HEAD, never blobs
 * unless named. `refspecs` name branches (`+refs/heads/b:refs/remotes/otti/b`)
 * or bare object ids. `objects` takes many file versions at once, sent
 * without negotiation, as Git's own on-demand fetches do: offered the
 * repository's heads, storage would leave out every version they reach. A
 * fetch that moved the shallow list keeps the history the repository held
 * (`keepHeldHistory`). */
async function fetch(repo: string, options: string[], refspecs: string[], objects?: string[]) {
  const before = objects ? null : new Set(await shallowBoundary(repo));
  const started = Date.now();
  const result = await gitTransportResult(
    repo,
    ["-c", "protocol.git.allow=always", ...(objects ? ["-c", "fetch.negotiationAlgorithm=noop"] : []), "fetch", "--quiet", "--no-tags", "--no-write-fetch-head",
      "--recurse-submodules=no", "--filter=blob:none", ...options, ...(objects ? ["--stdin"] : []), HISTORY_REMOTE, ...refspecs],
    null,
    { timeoutMs: FETCH_TIMEOUT_MS },
    objects ? `${objects.join("\n")}\n` : undefined,
  );
  if (result.code !== 0) {
    // What the worker's Git channel knows of the failure and Git doesn't (a
    // broken-off answer, a closed connection), for whoever reads the refusal.
    // The repository is `repositories/<id>` (authority.ts).
    const channel = historyChannelFailureSince(path.basename(repo), started);
    throw new WorkspaceError("history_fetch_failed", `Fetching history from storage failed: ${gitFailureLine(result.stderr)}${channel ? `; the worker's Git channel says ${channel}` : ""}`, true);
  }
  // Best effort: the fetch itself succeeded.
  if (before) await keepHeldHistory(repo, before).catch(() => undefined);
}
const trackingRef = (branch: string) => `refs/remotes/${HISTORY_REMOTE}/${branch}`;

/** Makes `commit` (the branch's head on storage) local: the branch is fetched,
 * shallow when it is new to a shallow or empty repository, else only what the
 * repository lacks. A head the branch moved past meanwhile is fetched by id. */
export async function fetchBranchHead(repo: string, branch: string, commit: string) {
  if (await localCommit(repo, commit)) return;
  const tracked = await gitResult(repo, ["rev-parse", "--verify", "--quiet", `${trackingRef(branch)}^{commit}`]);
  const depth = tracked.code !== 0 && (await installShallow(repo)) ? [`--depth=${INSTALL_DEPTH}`] : [];
  await fetch(repo, depth, [`+refs/heads/${branch}:${trackingRef(branch)}`]);
  if (!(await localCommit(repo, commit))) await fetch(repo, (await installShallow(repo)) ? [`--depth=${INSTALL_DEPTH}`] : [], [commit]);
  if (!(await localCommit(repo, commit))) throw new WorkspaceError("history_fetch_failed", "Storage did not send the branch's head", true);
}

/** Makes a commit no branch names any more (a recorded base) local. */
export async function fetchCommit(repo: string, commit: string) {
  if (await localCommit(repo, commit)) return;
  await fetch(repo, (await installShallow(repo)) ? [`--depth=${INSTALL_DEPTH}`] : [], [commit]);
  if (!(await localCommit(repo, commit))) throw new WorkspaceError("history_fetch_failed", "Storage did not send the requested commit", true);
}

/** `commit`'s first parent; null for a root. A shallow boundary is deepened
 * once per call so that peeling continues below it. */
export async function firstParentDeepening(repo: string, branch: string, commit: string): Promise<string | null> {
  const parents = async () =>
    (await git(repo, ["rev-list", "--parents", "-n", "1", commit])).toString("utf8").trim().split(/\s+/).slice(1);
  let found = await parents();
  if (!found.length && (await shallowBoundary(repo)).includes(commit)) {
    await fetch(repo, [`--deepen=${INSTALL_DEPTH}`], [`+refs/heads/${branch}:${trackingRef(branch)}`]);
    found = await parents();
  }
  return found[0] ? GitOid.parse(found[0]) : null;
}

/** Deepens a shallow checkout's branch and its source branch until their
 * merge base is in both histories, so `git merge`, `git rebase` and
 * `git log a..b` between them work. Bounded; a failure leaves the checkout
 * as it is (`git fetch --deepen` or `--unshallow` from otti gets the rest). */
export async function deepenToMergeBase(repo: string, branch: string, source: string) {
  if (branch === source || !(await shallowBoundary(repo)).length) return;
  const sourceRef = (await gitResult(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${source}^{commit}`])).code === 0
    ? `refs/heads/${source}`
    : trackingRef(source);
  if ((await gitResult(repo, ["rev-parse", "--verify", "--quiet", `${sourceRef}^{commit}`])).code !== 0)
    await fetch(repo, [`--depth=${INSTALL_DEPTH}`], [`+refs/heads/${source}:${trackingRef(source)}`]).catch(() => undefined);
  for (const by of [0, ...MERGE_BASE_DEEPENING]) {
    if (by) await fetch(repo, [`--deepen=${by}`], [`+refs/heads/${branch}:${trackingRef(branch)}`, `+refs/heads/${source}:${trackingRef(source)}`]);
    const base = await gitResult(repo, ["merge-base", `refs/heads/${branch}`, sourceRef]);
    if (base.code === 0 && base.stdout.toString("utf8").trim()) return;
    if (!(await shallowBoundary(repo)).length) return;
  }
}

/** Makes Git able to tell whether `commit` builds on `head`, both held here:
 * `commit` is the head of `branch` on storage, and the fetch that brought it
 * may have stopped at a depth short of `head`, which it is far ahead of. A
 * common ancestor doesn't settle it: a merge of another branch brings one
 * while the branch's own line is still cut above `head`. So the branch is
 * deepened for as long as the history is cut at a commit that `commit`
 * reaches and `head` doesn't; one amended or rebased on commits held here
 * costs no fetch. Bounded as above: answers whether it is settled, and if
 * not, the next call goes on from the depth this one reached. That ends at
 * the time `head` was made, however long the history: what builds on it isn't
 * older (with a day's leeway for clocks that differ). */
export async function connectHistory(repo: string, branch: string, head: string, commit: string): Promise<boolean> {
  let cuts: number[] = [];
  for (const by of [0, ...MERGE_BASE_DEEPENING]) {
    if (by) await fetch(repo, [`--deepen=${by}`], [`+refs/heads/${branch}:${trackingRef(branch)}`]);
    if ((await gitResult(repo, ["merge-base", "--is-ancestor", head, commit])).code === 0) return true;
    cuts = await cutTimes(repo, head, commit);
    if (!cuts.length) return true;
  }
  const made = Number.parseInt((await git(repo, ["rev-list", "--timestamp", "--no-walk", head])).toString("utf8"), 10);
  return cuts.every((time) => time < made - 24 * 3600);
}
/** When the commits were made at which this copy's history is cut, of those
 * that `commit` reaches and `head` doesn't, in seconds. */
async function cutTimes(repo: string, head: string, commit: string): Promise<number[]> {
  const boundary = new Set(await shallowBoundary(repo));
  if (!boundary.size) return [];
  // Such a commit has no parents here, as a root has none.
  const ends = (await git(repo, ["rev-list", "--timestamp", "--max-parents=0", `${head}..${commit}`])).toString("utf8").split("\n").map((line) => line.split(" "));
  return ends.filter(([, oid]) => oid && boundary.has(oid)).map(([time]) => Number(time));
}

/** Objects reachable from `target`'s tree (and not from `base`'s) that the
 * repository lacks. Never fetches. */
async function missingObjects(repo: string, target: string, base?: string) {
  const { code, stdout } = await gitResult(repo, ["rev-list", "--objects", "--missing=print", "--no-object-names", `${target}^{tree}`, ...(base ? ["--not", `${base}^{tree}`] : [])]);
  if (code !== 0) throw new WorkspaceError("unsafe_git", "The checkout's history is unreadable");
  return new Set(stdout.toString("utf8").split("\n").filter((line) => line.startsWith("?")).map((line) => line.slice(1)));
}

/**
 * Brings every file version of `target`'s tree into the repository: from the
 * checkout's working files when they hold exactly that version (verified by
 * its object id), else from storage in one request. With `base`, only the
 * versions `target` changed from it. The caller holds the repository's queue;
 * Git commands that follow (an index-only merge, `git diff`, `git status`)
 * then need no file versions from the network.
 */
export async function completeTree(repo: string, cwd: string, target: string, base?: string) {
  const missing = await missingObjects(repo, target, base);
  if (!missing.size) return { written: 0, fetched: 0 };
  // The versions the tree names, by path: only regular files, the kind a
  // working file can supply.
  const wanted = new Map<string, string>();
  const listing = base
    ? (await git(repo, ["diff-tree", "-r", "-z", "--no-renames", base, target])).toString("utf8").split("\0")
    : (await git(repo, ["ls-tree", "-r", "-z", "--full-tree", target])).toString("utf8").split("\0");
  if (base) {
    // Raw records: ":<old mode> <new mode> <old id> <new id> <status>", then the path.
    for (let index = 0; index + 1 < listing.length; index += 2) {
      const meta = /^:\d+ (\d+) [0-9a-f]{40} ([0-9a-f]{40}) /.exec(listing[index]!);
      if (meta && (meta[1] === "100644" || meta[1] === "100755") && missing.has(meta[2]!)) wanted.set(listing[index + 1]!, meta[2]!);
    }
  } else {
    for (const record of listing) {
      const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/s.exec(record);
      if (match && missing.has(match[2]!)) wanted.set(match[3]!, match[2]!);
    }
  }
  const candidates: string[] = [];
  for (const [file] of wanted) {
    if (file.includes("\n")) continue;
    const stat = await fs.lstat(path.join(cwd, file)).catch(() => null);
    if (stat?.isFile() && stat.size <= LARGEST_HASHED_FILE) candidates.push(file);
  }
  const written = new Set<string>();
  for (let index = 0; index < candidates.length; index += FETCH_BATCH) {
    const batch = candidates.slice(index, index + FETCH_BATCH);
    // Hashed as `git add` would (the checkout's attributes apply) and written
    // only where the file holds the very version the tree names.
    const hashed = (await git(cwd, ["hash-object", "--stdin-paths"], `${batch.join("\n")}\n`, undefined, undefined, { timeoutMs: 120_000 })).toString("utf8").trim().split("\n");
    const matching = batch.filter((file, position) => hashed[position] === wanted.get(file));
    if (!matching.length) continue;
    const stored = (await git(cwd, ["hash-object", "-w", "--stdin-paths"], `${matching.join("\n")}\n`, undefined, undefined, { timeoutMs: 120_000 })).toString("utf8").trim().split("\n");
    matching.forEach((file, position) => {
      if (stored[position] === wanted.get(file)) written.add(stored[position]!);
    });
  }
  const remaining = [...missing].filter((oid) => !written.has(oid));
  for (let index = 0; index < remaining.length; index += FETCH_BATCH)
    await fetch(repo, [], [], remaining.slice(index, index + FETCH_BATCH));
  const left = await missingObjects(repo, target, base);
  if (left.size) throw new WorkspaceError("history_fetch_failed", `Storage did not send ${left.size} file version${left.size === 1 ? "" : "s"} of the checkout's head`, true);
  return { written: written.size, fetched: remaining.length };
}

/**
 * What a publication's bundle leaves out, so that it uploads less: every
 * head storage holds that this repository has, its shallow boundary (storage
 * holds those commits: they came from it), and so everything reachable from
 * them. A head storage already holds entirely (a rewind) leaves out only its
 * parents, since a bundle carries at least one commit.
 */
export async function publicationExclusions(repo: string, head: string, storageHeads: readonly string[]) {
  const local = new Set(
    (await git(repo, ["for-each-ref", "--format=%(objectname)", "refs/heads", `refs/remotes/${HISTORY_REMOTE}`])).toString("utf8").split("\n").filter(Boolean),
  );
  const held: string[] = [];
  for (const oid of new Set(storageHeads)) if (local.has(oid) || (await localCommit(repo, oid))) held.push(oid);
  const exclusions = [...new Set([...held, ...(await shallowBoundary(repo))])].filter((oid) => oid !== head);
  const uncovered = exclusions.length ? await gitResult(repo, ["rev-list", "-n", "1", head, "--not", ...exclusions]) : null;
  if (!uncovered || (uncovered.code === 0 && uncovered.stdout.toString("utf8").trim())) return exclusions;
  const parents = (await git(repo, ["rev-list", "--parents", "-n", "1", head])).toString("utf8").trim().split(/\s+/).slice(1);
  return parents;
}

/** As many packs as Git itself lets a repository collect (`gc.autoPackLimit`). */
const PACKS = 50;
/** Keeps a repository close to the size of the history it holds, once small things pile up in it. The file versions
 * written from working files (loose, one compressed file each: an installation writes one per file) go into a pack:
 * `loose-objects` takes them as they are, a second's work, where a `repack` would first walk the whole history and
 * the index of every checkout. Past PACKS packs, of fetches mostly, all become one; that does walk them, for a minute
 * on a busy machine. Unreachable objects stay (`-k`): a checkout's index or a reflog may still need them. Every other
 * Git command works meanwhile, so nobody waits for it. */
export async function maintainPacks(repo: string, signal?: AbortSignal) {
  const counts = new Map(
    (await git(repo, ["count-objects", "-v"])).toString("utf8").split("\n").map((line) => line.split(": ") as [string, string]),
  );
  const count = (name: string) => Number(counts.get(name) ?? 0), run = (args: string[]) => git(repo, args, undefined, undefined, undefined, { timeoutMs: 600_000, signal });
  if (count("packs") > PACKS) await run(["repack", "-a", "-d", "-k", "-l", "-q"]);
  else if (count("count") - count("prune-packable") > 256) {
    await run(["maintenance", "run", "--task=loose-objects", "--quiet"]);
    await run(["prune-packed", "-q"]);
  }
}

/** The bundle path (a storage foundation without `storage-git-protocol-v1`):
 * an unbundled whole-project download is another full pack. Consolidating
 * after it keeps one copy of each object; unreachable ones stay. */
export async function repackAfterUnbundle(repo: string) {
  await git(repo, ["repack", "-a", "-d", "-k", "-l", "-q"], undefined, undefined, undefined, { timeoutMs: 600_000 });
}
