import type { PublicationEvidence, PublicationRefusal, PublicationRefusalPath, PublicationSize } from "@ricsam/r5d-api/runtime-protocol";
import { formatBytes } from "../files";
import { capacityMessage, type StorageRefusalDetail } from "../storage-refusals";
import { linkTargetViolation, WORKSPACE_LIMITS } from "./format";
import { joinPath, within } from "./tree";

/** The limit on unexplained content: per checkout, and for the
 * workspace root outside checkouts, in one publication or one burst. */
export const UNEXPLAINED_LIMIT_BYTES = 5 * 1024 * 1024;
const MAX_REPORTED_PATHS = 50;

export const UNSAFE_PATH_RULE =
  "Every synchronized path must be valid UTF-8 and at most 4,096 characters, without backslashes or control characters, and without empty, '.' or '..' components";
export const UNSAFE_FILE_RULE = `Only regular files of at most ${formatBytes(WORKSPACE_LIMITS.fileBytes)} (a larger one Git tracks is left to Git), and symbolic links whose target is 1–4,096 bytes of UTF-8 without NUL, are synchronized`;
export const LARGE_CONTENT_RULE =
  "Files at paths this worker's synchronized base does not hold, that no project checkout's index tracks, are published automatically only up to 5 MiB per checkout, and per workspace root, at a time (a file moved or renamed within the workspace counts for nothing, a copy counts); the paths listed are the largest, whose bytes put a checkout or the root over that limit";

/** A path that breaks a path or file rule, with the sentence saying which;
 * or a directory of more entries than one may hold (`workspace_too_large`,
 * with the measurements storage would send: `storageDetail`). */
export type RuleProblem = {
  code: "unsafe_path" | "unsafe_file" | "workspace_too_large";
  path: string;
  hex?: string;
  rule: string;
  checkout?: string;
  storageDetail?: StorageRefusalDetail;
};

/** The directory `directory` ("" the root) would hold `entries` entries,
 * more than `limit` (`WORKSPACE_LIMITS.directoryEntries`): no snapshot can
 * hold it, so it stops the worker, named as storage names it. */
export function directoryEntriesProblem(directory: string, entries: number, limit: number, checkout?: string | null): RuleProblem {
  const storageDetail: StorageRefusalDetail = { measure: "directory", unit: "entries", measured: entries, limit, repository: "workspace" };
  return { code: "workspace_too_large", path: directory, rule: capacityMessage(storageDetail, "user"), storageDetail, ...(checkout ? { checkout } : {}) };
}

/** The file rules for one changed file or link of ours (its stat data, and
 * a link's target), or null when it may be synchronized. */
export function fileRuleProblem(file: { path: string; kind: "file" | "link"; size: number; target?: Uint8Array }, checkout?: string | null): RuleProblem | null {
  const where = checkout ? { checkout } : {};
  if (file.kind === "link") {
    const violation = file.target ? linkTargetViolation(file.target) : null;
    return violation ? { code: "unsafe_file", path: file.path, rule: violation, ...where } : null;
  }
  if (file.size > WORKSPACE_LIMITS.fileBytes)
    return { code: "unsafe_file", path: file.path, rule: `is ${formatBytes(file.size)}, over the ${formatBytes(WORKSPACE_LIMITS.fileBytes)} that synchronization carries per file`, ...where };
  return null;
}

const listed = (code: string, rule: string, paths: PublicationRefusalPath[]): PublicationRefusal =>
  ({ code, rule, paths: paths.slice(0, MAX_REPORTED_PATHS), omitted: Math.max(0, paths.length - MAX_REPORTED_PATHS) });

/** The refusals of path and file rule problems, path rules first, in path
 * order; then one per directory past the directory limit (its path with a
 * trailing slash, as the evidence names directories). */
export function ruleRefusals(problems: readonly RuleProblem[]): PublicationRefusal[] {
  const sorted = [...problems].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const entry = (problem: RuleProblem): PublicationRefusalPath =>
    ({ path: problem.path.slice(0, 16_384), ...(problem.hex && problem.hex.length <= 8200 ? { hex: problem.hex } : {}), rule: problem.rule.slice(0, 300), ...(problem.checkout ? { checkout: problem.checkout } : {}) });
  const refusals: PublicationRefusal[] = [];
  const paths = sorted.filter((problem) => problem.code === "unsafe_path").map(entry);
  const files = sorted.filter((problem) => problem.code === "unsafe_file").map(entry);
  if (paths.length) refusals.push(listed("unsafe_path", UNSAFE_PATH_RULE, paths));
  if (files.length) refusals.push(listed("unsafe_file", UNSAFE_FILE_RULE, files));
  for (const problem of sorted.filter((candidate) => candidate.code === "workspace_too_large").slice(0, 4))
    refusals.push({
      code: problem.code, rule: problem.rule.slice(0, 600),
      paths: [{ path: `${problem.path || "."}/`.slice(0, 16_384), ...(problem.checkout ? { checkout: problem.checkout } : {}) }],
      omitted: 0, ...(problem.storageDetail ? { storageDetail: problem.storageDetail } : {}),
    });
  return refusals;
}

/** One unexplained file: new to the base, tracked by no checkout, and not
 * moved there from another path (`moves.ts`). */
export type UnexplainedFile = { path: string; bytes: number; scope: string };
/** Unexplained bytes of one group: a whole directory that is new (the base
 * holds nothing at it and no checkout tracks anything beneath it), or a
 * single file. */
export type ContentGroup = { path: string; bytes: number; files: number; scope: string; extensions: Map<string, number> };
export type LargeContentMeasure = {
  size: PublicationSize;
  /** Groups, largest first. */
  groups: ContentGroup[];
  /** The scopes over the limit, and the refusal naming the groups responsible. */
  over: string[];
  refusal: PublicationRefusal | null;
};

/**
 * The large-content rule over the unexplained files one
 * publication (or one burst) would carry. `newDirectory(dir)` says whether a
 * directory is new as a whole; a file's group is its topmost new ancestor
 * beneath its scope, else the file. `allowed` scopes (a remediation that
 * confirmed them) are measured but never refused.
 */
export async function measureLargeContent(
  files: readonly UnexplainedFile[],
  newDirectory: (directory: string) => Promise<boolean>,
  options: { limitBytes?: number; allowed?: (scope: string) => boolean } = {},
): Promise<LargeContentMeasure> {
  const limit = options.limitBytes ?? UNEXPLAINED_LIMIT_BYTES;
  const known = new Map<string, boolean>();
  const isNew = async (directory: string) => {
    let value = known.get(directory);
    if (value === undefined) known.set(directory, (value = await newDirectory(directory)));
    return value;
  };
  const groups = new Map<string, ContentGroup>();
  const perScope = new Map<string, number>();
  let bytes = 0;
  for (const file of files) {
    bytes += file.bytes;
    perScope.set(file.scope, (perScope.get(file.scope) ?? 0) + file.bytes);
    // The ancestors beneath the scope, outermost first.
    const relative = file.scope ? file.path.slice(file.scope.length + 1) : file.path;
    const parts = relative.split("/");
    let group = file.path;
    let directory = file.scope;
    for (let index = 0; index < parts.length - 1; index++) {
      directory = joinPath(directory, parts[index]!);
      if (await isNew(directory)) {
        group = `${directory}/`;
        break;
      }
    }
    let entry = groups.get(group);
    if (!entry) groups.set(group, (entry = { path: group, bytes: 0, files: 0, scope: file.scope, extensions: new Map() }));
    entry.bytes += file.bytes;
    entry.files++;
    const base = file.path.slice(file.path.lastIndexOf("/") + 1), dot = base.lastIndexOf(".");
    const extension = dot > 0 && base.length - dot <= 12 ? base.slice(dot).toLowerCase() : "";
    entry.extensions.set(extension, (entry.extensions.get(extension) ?? 0) + file.bytes);
  }
  const sorted = [...groups.values()].sort((left, right) => right.bytes - left.bytes || (left.path < right.path ? -1 : 1));
  const over = [...perScope].filter(([scope, total]) => total > limit && !options.allowed?.(scope)).map(([scope]) => scope).sort();
  const overBytes = over.reduce((sum, scope) => sum + (perScope.get(scope) ?? 0), 0);
  const size: PublicationSize = {
    unexplainedBytes: over.length ? overBytes : bytes,
    unexplainedFiles: over.length ? files.filter((file) => over.includes(file.scope)).length : files.length,
    limitBytes: limit,
    measuredAll: true,
  };
  let refusal: PublicationRefusal | null = null;
  if (over.length) {
    // The largest groups of each scope over the limit, until what is left fits.
    const responsible: ContentGroup[] = [];
    for (const scope of over) {
      let remaining = perScope.get(scope) ?? 0;
      for (const group of sorted) {
        if (group.scope !== scope) continue;
        if (remaining <= limit) break;
        responsible.push(group);
        remaining -= group.bytes;
      }
    }
    responsible.sort((left, right) => right.bytes - left.bytes);
    refusal = listed("too_large", LARGE_CONTENT_RULE, responsible.map(groupEvidence));
  }
  return { size, groups: sorted, over, refusal };
}

/** A group as evidence: its bytes, files, largest extensions and checkout. */
export function groupEvidence(group: ContentGroup): PublicationRefusalPath {
  const extensions = [...group.extensions].filter(([name]) => name).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, bytes]) => ({ name, bytes }));
  return { path: group.path, bytes: group.bytes, files: group.files, ...(extensions.length ? { extensions } : {}), ...(group.scope ? { checkout: group.scope } : {}) };
}

/** The one-line refusal a caller reads: the rule and the first paths,
 * JSON-quoted so that a name cannot run into the text. */
export function refusalLine(refusal: PublicationRefusal, size?: PublicationSize): string {
  const quoted = (entry: PublicationRefusalPath) => JSON.stringify(entry.path).slice(0, 300);
  const more = (shown: number) => {
    const rest = refusal.paths.length - shown + refusal.omitted;
    return rest > 0 ? `; and ${rest} more` : "";
  };
  const shown = refusal.paths.slice(0, 3);
  if (refusal.code === "too_large" && size)
    return `New content that no project checkout tracks totals ${formatBytes(size.unexplainedBytes)}, over the ${formatBytes(size.limitBytes)} the workspace publishes automatically per checkout or workspace root; responsible: ${shown.map((entry) => `${quoted(entry)} (${formatBytes(entry.bytes ?? 0)})`).join(", ")}${more(shown.length)}`;
  const count = refusal.paths.length + refusal.omitted;
  return `${count} path${count === 1 ? "" : "s"} cannot be synchronized: ${shown.map((entry) => `${quoted(entry)} ${entry.rule ?? ""}`.trim()).join("; ")}${more(shown.length)}`;
}

/** Evidence for a stop: every refusal in the order a cycle reports them
 * (path rules, then size, then file rules), with the size accounting. */
export function stopEvidence(refusals: PublicationRefusal[], size?: PublicationSize): PublicationEvidence {
  const order = (code: string) => (code === "unsafe_path" ? 0 : code === "too_large" ? 1 : code === "unsafe_file" ? 2 : 3);
  return { refusals: [...refusals].sort((left, right) => order(left.code) - order(right.code)).slice(0, 8), ...(size ? { size } : {}) };
}

/** The scopes (checkout roots, `""` the root) of evidence paths. */
export const scopesOf = (paths: Iterable<string>, scopeOf: (path: string) => string) => [...new Set([...paths].map(scopeOf))].sort();
/** Whether `path` lies in one of `scopes`, the root scope holding only what no other scope does. */
export const inScopes = (path: string, scopes: readonly string[], scopeOf: (path: string) => string) => scopes.includes(scopeOf(path)) || scopes.some((scope) => scope && within(path, scope));
