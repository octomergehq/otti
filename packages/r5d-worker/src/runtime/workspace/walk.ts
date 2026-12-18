import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { describeAgentEntry, type AgentEntryKind } from "./agent-files";

/** Directory names never descended by find/grep: dependency trees, build
 * output and package-manager caches. The worker walks a checkout locally, so
 * this list decides what a search sees; it is shared with the server so its
 * per-directory fallback (older workers, virtual directories) agrees.
 *
 * Package-manager caches are here deliberately: `npm install` writes a deep
 * hash-sharded `.npm/_cacache` into the checkout whenever its cache resolves
 * there, and before this walk moved to the worker a single find over it cost
 * one network round-trip per directory — enough to exhaust the agent's tool
 * timeout and strand a workspace-remediation run. */
export const WORKSPACE_WALK_IGNORED: ReadonlySet<string> = new Set([
  ".git", "node_modules", ".next", "dist", "build", "coverage", ".cache", ".r5d", ".r5d-next", ".venv", "venv", "__pycache__",
  ".npm", ".pnpm-store", ".yarn", ".bun", ".turbo", ".parcel-cache", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".gradle", ".tox", ".svelte-kit", ".nuxt", ".terraform",
]);

/** Bounds a walk regardless of what a checkout contains. */
export const WORKSPACE_WALK_LIMITS = Object.freeze({
  /** Entries reported before the result is marked truncated. */
  entries: 2000,
  /** Nesting depth below the walked directory. */
  depth: 32,
  /** Names read from any single directory; a larger directory truncates. */
  directoryEntries: 200_000,
});

/** Inspect command: walk a directory tree in one worker operation. */
export const WorkspaceWalk = z.object({
  method: z.literal("walk"),
  path: z.string().max(4096),
  hostPath: z.boolean().optional(),
}).strict();
export type WorkspaceWalk = z.infer<typeof WorkspaceWalk>;

/** One walked entry. A symlink is reported, typed by what it points to, with
 * its link text (`link`); one that does not resolve is `broken`. Special files
 * (FIFOs, sockets, devices) are `other`. */
export type WorkspaceWalkEntry = { path: string; type: "file" | "directory" | "other"; size: number | null } & Pick<AgentEntryKind, "link" | "broken" | "special">;
/** `unreadable` counts subdirectories the worker account may not list; they
 * are skipped, as `find` skips them, and do not make the result truncated. */
export type WorkspaceWalkResult = { directory: string; entries: WorkspaceWalkEntry[]; truncated: boolean; unreadable?: number };

/** Breadth-first walk of `root`, reporting paths relative to it (POSIX). The
 * root is followed like any explicit path, symlinks included. Names in
 * `ignored` are neither reported nor descended. Symlinks inside the tree are
 * reported, typed by their targets, but only real directories are descended —
 * `find`'s default — and a directory reached twice (a bind mount of an
 * ancestor) is not walked again, so no walk can loop. The result is sorted by
 * path and bounded by `limits`. */
export async function walkDirectoryTree(
  root: string,
  options: { ignored?: ReadonlySet<string>; limits?: typeof WORKSPACE_WALK_LIMITS } = {},
): Promise<{ entries: WorkspaceWalkEntry[]; truncated: boolean; unreadable?: number }> {
  const ignored = options.ignored ?? WORKSPACE_WALK_IGNORED, limits = options.limits ?? WORKSPACE_WALK_LIMITS;
  const entries: WorkspaceWalkEntry[] = [], queue: Array<{ relative: string; depth: number }> = [{ relative: "", depth: 0 }];
  const visited = new Set<string>();
  let truncated = false, unreadable = 0;
  while (queue.length) {
    const next = queue.shift()!;
    const directory = next.relative ? path.join(root, next.relative) : root;
    let names: Dirent[];
    try {
      const identity = await fs.stat(directory);
      const key = `${identity.dev}:${identity.ino}`;
      if (visited.has(key)) continue;
      visited.add(key);
      names = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A directory removed or replaced mid-walk is not the caller's error.
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      // Nor is one below the root that this account may not list.
      if (next.relative && (code === "EACCES" || code === "EPERM")) { unreadable++; continue; }
      throw error;
    }
    if (names.length > limits.directoryEntries) { truncated = true; continue; }
    names.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of names) {
      if (ignored.has(entry.name)) continue;
      if (entries.length >= limits.entries) { truncated = true; break; }
      const relative = next.relative ? path.posix.join(next.relative, entry.name) : entry.name;
      const kind = await describeAgentEntry(path.join(directory, entry.name), entry);
      if (!kind) continue;
      const { modifiedAt: _modifiedAt, ...reported } = kind;
      entries.push({ path: relative, ...reported });
      if (kind.type === "directory" && kind.link === undefined) {
        if (next.depth < limits.depth) queue.push({ relative, depth: next.depth + 1 });
        else truncated = true;
      }
    }
    if (entries.length >= limits.entries) break;
  }
  return {
    entries: entries.sort((a, b) => a.path.localeCompare(b.path)),
    truncated: truncated || queue.length > 0,
    ...(unreadable ? { unreadable } : {}),
  };
}
