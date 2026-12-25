import fs from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import picomatch from "picomatch";
import { z } from "zod";
import { WorkspaceError } from "./contracts";
import { agentFileError, readAgentFileBytes } from "./agent-files";
import { walkDirectoryTree, WORKSPACE_WALK_IGNORED, WORKSPACE_WALK_LIMITS } from "./walk";

export type WorkspaceSearchLimits = {
  /** Bytes of file content one search may read in total. */
  readonly bytes: number;
  /** Match lines reported before the result is marked truncated. */
  readonly matches: number;
  /** Bytes of reported match text. */
  readonly outputBytes: number;
  /** Characters kept from a matching line. */
  readonly lineChars: number;
  /** Wall-clock budget for regular-expression execution. */
  readonly matchTimeoutMs: number;
};
/** Bounds one text search regardless of what a checkout contains. */
export const WORKSPACE_SEARCH_LIMITS: WorkspaceSearchLimits = Object.freeze({
  bytes: 8 * 1024 * 1024,
  matches: 1000,
  outputBytes: 50_000,
  lineChars: 2000,
  matchTimeoutMs: 1000,
});

/** Inspect command: search text files under a path in one worker operation.
 * `glob` matches paths relative to `path` (a glob without a slash matches
 * base names). `limit` is clamped to the shared match bound. */
export const WorkspaceSearch = z.object({
  method: z.literal("search"),
  path: z.string().max(4096),
  pattern: z.string().min(1).max(1000),
  caseSensitive: z.boolean().optional(),
  glob: z.string().max(1000).optional(),
  limit: z.number().int().min(1).optional(),
  hostPath: z.boolean().optional(),
}).strict();
export type WorkspaceSearch = z.infer<typeof WorkspaceSearch>;

/** A match's `path` is relative to the searched directory, or empty when the
 * searched path was itself a file. */
export type WorkspaceSearchMatch = { path: string; line: number; text: string };
/** `unreadable` counts candidate files (and subdirectories) the worker account
 * may not read; they are skipped and said so, without marking the result
 * truncated. */
export type WorkspaceSearchResult = { directory: string; matches: WorkspaceSearchMatch[]; truncated: boolean; unreadable?: number };

/** A glob without a slash matches base names anywhere under the searched
 * directory; one with a slash matches the whole relative path. picomatch's
 * `basename` option silently fails slash patterns, so it is applied only to
 * slash-free globs. */
export function globMatcher(glob: string): (relative: string) => boolean {
  return glob.includes("/") ? picomatch(glob, { dot: true }) : picomatch(glob, { basename: true, dot: true });
}

/** Validates a search pattern before any file is touched. A leading `(?i)`,
 * the inline flag models trained on ripgrep and PCRE emit, is folded into
 * case-insensitivity because JavaScript has no inline flag syntax. */
export function compileSearchPattern(pattern: string, caseSensitive: boolean): { source: string; caseSensitive: boolean } {
  let source = pattern;
  if (source.startsWith("(?i)")) { source = source.slice(4); caseSensitive = false; }
  if (!source) throw new WorkspaceError("invalid_pattern", "Invalid regular expression", true);
  try { new RegExp(source, caseSensitive ? "" : "i"); } catch { throw new WorkspaceError("invalid_pattern", "Invalid regular expression", true); }
  return { source, caseSensitive };
}

/** Decodes a file as UTF-8 text, or returns null for binary or non-UTF-8 content. */
export function decodeSearchText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
}

/** Runs `code` in a disposable thread, so that a hostile pattern cannot stall
 * the process's event loop; the thread is terminated at the budget. `code`
 * has the pattern as `r`, the data as `workerData`, and posts its result. */
function matchInThread<T>(code: string, pattern: string, caseSensitive: boolean, data: Record<string, unknown>, timeoutMs: number): Promise<T> {
  const compiled = compileSearchPattern(pattern, caseSensitive);
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      "const {parentPort,workerData}=require('node:worker_threads');" +
      "const r=new RegExp(workerData.source,workerData.caseSensitive?'':'i');" + code,
      { eval: true, workerData: { ...data, source: compiled.source, caseSensitive: compiled.caseSensitive } },
    );
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new WorkspaceError("pattern_budget", "Search pattern exceeded its execution budget; narrow the pattern", true));
    }, timeoutMs);
    worker.once("message", (value) => { clearTimeout(timer); void worker.terminate(); resolve(value); });
    worker.once("error", (error) => { clearTimeout(timer); void worker.terminate(); reject(error); });
  });
}

/** The lines of the files that match the pattern (`matchInThread`). `maximum`
 * bounds reported matches. */
export async function matchTextFiles(
  files: Array<{ path: string; text: string }>,
  pattern: string,
  caseSensitive: boolean,
  maximum: number,
  timeoutMs: number = WORKSPACE_SEARCH_LIMITS.matchTimeoutMs,
): Promise<{ matches: WorkspaceSearchMatch[]; truncated: boolean }> {
  const limits = { maximum: Math.max(1, Math.min(maximum, WORKSPACE_SEARCH_LIMITS.matches)), outputBytes: WORKSPACE_SEARCH_LIMITS.outputBytes, lineChars: WORKSPACE_SEARCH_LIMITS.lineChars };
  return matchInThread(
    "const matches=[];let truncated=false,bytes=0;" +
    "outer:for(const file of workerData.files){let n=0;for(const line of file.text.split('\\n')){n++;if(!r.test(line))continue;" +
    "const text=line.slice(0,workerData.lineChars),size=file.path.length+text.length+8;" +
    "if(matches.length>=workerData.maximum||bytes+size>workerData.outputBytes){truncated=true;break outer}" +
    "matches.push({path:file.path,line:n,text});bytes+=size}}" +
    "parentPort.postMessage({matches,truncated})",
    pattern, caseSensitive, { files, ...limits }, timeoutMs,
  );
}

/** Which of each text's lines match the pattern (`matchInThread`), one answer
 * per line: every one, for a caller that has the lines and bounds them. */
export async function matchLines(texts: string[][], pattern: string, timeoutMs: number = WORKSPACE_SEARCH_LIMITS.matchTimeoutMs): Promise<boolean[][]> {
  return matchInThread("parentPort.postMessage(workerData.texts.map(lines=>lines.map(line=>r.test(line))))", pattern, true, { texts }, timeoutMs);
}

/** Searches the tree under `root` (or `root` itself when it is a file) in
 * process: one walk with the shared ignore list, bounded reads of the files
 * the glob selects, and one thread-isolated match. Reads follow the agent's
 * host semantics (`./agent-files`): the root and symlinks to files are
 * followed and files with several hard links are searched like any other.
 * Files that vanish or are not UTF-8 text are skipped; files past the
 * remaining byte budget mark the result truncated; files this account may not
 * read (or that are not regular files) are counted as `unreadable`. */
export async function searchDirectoryTree(
  root: string,
  options: { pattern: string; caseSensitive?: boolean; glob?: string; limit?: number; label?: string; ignored?: ReadonlySet<string>; limits?: WorkspaceSearchLimits },
): Promise<{ matches: WorkspaceSearchMatch[]; truncated: boolean; unreadable?: number }> {
  const compiled = compileSearchPattern(options.pattern, options.caseSensitive ?? true);
  const limits = options.limits ?? WORKSPACE_SEARCH_LIMITS, label = options.label ?? root;
  const stat = await fs.stat(root).catch((error) => { throw agentFileError(error, label); });
  let candidates: Array<{ path: string; size: number | null }>, truncated = false, unreadable = 0;
  if (stat.isFile()) candidates = [{ path: "", size: stat.size }];
  else if (!stat.isDirectory())
    throw new WorkspaceError("special_file", `${label} is not a regular file or directory; only regular files can be searched`);
  else {
    const matches = options.glob ? globMatcher(options.glob) : () => true;
    const walked = await walkDirectoryTree(root, { ignored: options.ignored ?? WORKSPACE_WALK_IGNORED, limits: WORKSPACE_WALK_LIMITS });
    truncated = walked.truncated;
    unreadable = walked.unreadable ?? 0;
    candidates = walked.entries.filter((entry) => entry.type === "file" && matches(entry.path));
  }
  const files: Array<{ path: string; text: string }> = [];
  let budget = limits.bytes;
  for (const candidate of candidates) {
    if ((candidate.size ?? 0) > budget) { truncated = true; continue; }
    let bytes: Buffer;
    try { bytes = await readAgentFileBytes(candidate.path ? path.join(root, candidate.path) : root, candidate.path || label, budget); }
    catch (error) {
      // Removed or replaced mid-search: nothing to match. Grown past the
      // budget: skipped, and the result says it is incomplete. Unreadable by
      // this account, or no longer a regular file: skipped and counted.
      const code = error instanceof WorkspaceError ? error.code : (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "not_found") continue;
      if (code === "too_large") { truncated = true; continue; }
      if (error instanceof WorkspaceError) { unreadable++; continue; }
      throw error;
    }
    budget -= bytes.length;
    const text = decodeSearchText(bytes);
    if (text !== null) files.push({ path: candidate.path, text });
  }
  const matched = await matchTextFiles(files, compiled.source, compiled.caseSensitive, options.limit ?? limits.matches, limits.matchTimeoutMs);
  return { matches: matched.matches, truncated: truncated || matched.truncated, ...(unreadable ? { unreadable } : {}) };
}
