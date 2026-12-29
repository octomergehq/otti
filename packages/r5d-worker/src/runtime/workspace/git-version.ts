/**
 * The Git a worker runs, and the oldest one it supports.
 *
 * Every Git command of the worker runs `/usr/bin/git` (files.ts), whatever
 * else is on PATH, so a newer Git elsewhere on the machine does not count; on
 * Windows, Git for Windows (`git-program.ts`).
 * The worker needs Git 2.42: the workspace sync engine lists each checkout's
 * index with `git ls-files --format=%(objectmode) %(objectsize) …`
 * (`sync/oversized.ts`, `listIndex`), and `%(objectsize)` is Git 2.42's. That
 * listing finds the files a worker takes from its own Git instead of the
 * snapshot: tracked files over the 128 MiB file limit, and Git
 * LFS pointers. (A checkout's project history over Git's protocol needs Git
 * 2.30, `git-history.ts`.)
 *
 * A worker with an older Git still starts and synchronizes the workspace. It
 * warns when it starts (`gitStartupWarning`), and its workspace status names
 * the limitation (`gitBelowMinimum`): it does not handle tracked files over
 * the file limit or Git LFS pointers.
 */
import os from "node:os";
import { WORKER_MINIMUM_GIT } from "@ricsam/r5d-api/worker-state";
import { gitResult } from "./files";
import { GIT_FOR_WINDOWS_ADVICE, gitProgramName } from "./git-program";
import { WINDOWS } from "./host-files";

export type GitVersion = { major: number; minor: number; patch: number };
/** The oldest Git the worker supports: `ls-files --format=%(objectsize)` (Git
 * 2.42). r5d-api's WORKER_MINIMUM_GIT, which every requirement the product
 * states names too. */
export const MINIMUM_GIT: GitVersion = { ...WORKER_MINIMUM_GIT };

/** The version in what `git --version` printed, such as `git version 2.39.3
 * (Apple Git-145)` or `git version 2.47.1.windows.1`. `text` is the version
 * as printed, vendor suffix included. */
export function parseGitVersion(output: string): (GitVersion & { text: string }) | null {
  const match = /^git version ((\d{1,4})\.(\d{1,4})(?:\.(\d{1,4}))?[^\s()]{0,40}(?: \([^()\n]{1,40}\))?)/m.exec(output);
  if (!match) return null;
  return { major: Number(match[2]), minor: Number(match[3]), patch: Number(match[4] ?? 0), text: match[1]! };
}

export function gitAtLeast(version: GitVersion, minimum: GitVersion): boolean {
  if (version.major !== minimum.major) return version.major > minimum.major;
  if (version.minor !== minimum.minor) return version.minor > minimum.minor;
  return version.patch >= minimum.patch;
}

const shown = ({ major, minor, patch }: GitVersion) => `${major}.${minor}${patch ? `.${patch}` : ""}`;

let probe: Promise<(GitVersion & { text: string }) | null> | undefined;
/** What the probe found, once it has answered. */
let probed: (GitVersion & { text: string }) | null | undefined;
/** This worker's Git version, read once per process. Null when `/usr/bin/git
 * --version` answers with none: no Git there, or a Mac's `/usr/bin/git`
 * without Xcode or its Command Line Tools. */
export function gitVersion(): Promise<(GitVersion & { text: string }) | null> {
  probe ??= gitResult(os.tmpdir(), ["--version"]).then(
    ({ code, stdout }) => (code === 0 ? parseGitVersion(stdout.toString("utf8")) : null),
    () => null,
  ).then((version) => (probed = version));
  return probe;
}

/** For workspace status: this worker's Git and the minimum, when its Git is
 * older than MINIMUM_GIT (`version` as `major.minor[.patch]`, such as
 * `{ version: "2.39.3", minimum: "2.42" }`). Null when it will do, when its
 * version is unknown (the failure then speaks for itself), and before
 * `gitVersion` has answered. */
export function gitBelowMinimum(): { version: string; minimum: string } | null {
  if (!probed || gitAtLeast(probed, MINIMUM_GIT)) return null;
  return { version: shown(probed), minimum: shown(MINIMUM_GIT) };
}

const remedy = (minimum: GitVersion) =>
  WINDOWS
    ? `${GIT_FOR_WINDOWS_ADVICE}, version ${shown(minimum)} or newer, then restart r5d-worker`
    : `Install Git ${shown(minimum)} or newer as ${gitProgramName()} (on a Mac, update Xcode or its Command Line Tools), then restart r5d-worker`;

/** What a starting worker says about its Git; null when it will do. In
 * today's command names: the worker's start names them as its install has
 * them (main.ts, `workerNamed`). */
export async function gitStartupWarning(): Promise<string | null> {
  const version = await gitVersion();
  if (!version)
    return `${gitProgramName()} did not report a Git version. The worker runs Git from there and needs Git ${shown(MINIMUM_GIT)} or newer; workspace synchronization fails without it. ${remedy(MINIMUM_GIT)}.`;
  if (gitAtLeast(version, MINIMUM_GIT)) return null;
  return `${gitProgramName()} is Git ${version.text}, and the worker needs Git ${shown(MINIMUM_GIT)} or newer: the workspace sync engine lists each checkout's index with \`git ls-files --format=%(objectsize)\`, which Git ${shown(MINIMUM_GIT)} introduced. Until it has one, this worker does not handle the files it takes from its own Git instead of the workspace snapshot, tracked files over 128 MiB and Git LFS pointers; \`r5dctl workspace status\` names this. ${remedy(MINIMUM_GIT)}.`;
}
