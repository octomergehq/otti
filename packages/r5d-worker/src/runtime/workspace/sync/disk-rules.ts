/**
 * What this worker's disk can't hold the way the snapshot does. macOS and
 * Linux hold everything (but for names that differ only in case,
 * `case-collisions.ts`). Windows' file systems don't, and there the engine does
 * what Git for Windows does, so `git status` in a checkout stays clean:
 *
 * - **No executable bit.** Every file reads as not executable, so what the
 *   disk says is no opinion: a file keeps the mode this worker's disk tree has
 *   for it, else the snapshot's, else its checkout's index's, else it is an
 *   ordinary file. The mode changes from here only where the index's does
 *   (`git add --chmod=+x`, a checkout of another commit), which is how Git for
 *   Windows changes it (`core.fileMode=false`, `ModeKeeper`).
 * - **No symbolic links** without a right that most accounts lack. A link is a
 *   small text file that holds its target (`core.symlinks=false`), and a file
 *   where the disk tree has a link is that link, whatever it holds, as long as
 *   it can be a link's target.
 * - **Names it can't hold**: `< > : " | ? *`, a dot or a space at the end, and
 *   the names of devices (`nul`, `con.txt`). Such a path is no opinion, with
 *   everything beneath it, exactly as a name shadowed by another of its case
 *   group: never written, deleted or published from here. Some of them Windows
 *   takes without an error and stores elsewhere (`a:b` becomes a stream of the
 *   file `a`), so they are never tried.
 * - **What a virus scanner refuses**, by its content (`scanner.ts`).
 */
import path from "node:path";
import { windowsHoldsName } from "@ricsam/r5d-api/host-paths";
import { linkTargetViolation } from "./format";
import type { LocalObjectStore } from "./objects";
import { isDirectoryMode, joinPath } from "./tree";

export type DiskRules = {
  /** The disk keeps files' executable bit. */
  executableBit: boolean;
  /** The disk holds symbolic links; otherwise a link is a file with its target. */
  symbolicLinks: boolean;
  /** Whether the disk can hold an entry of this name; null: any name. */
  holdsName: ((name: string) => boolean) | null;
  /** A virus scanner may refuse files or take them away. */
  virusScanner: boolean;
};

const POSIX: DiskRules = { executableBit: true, symbolicLinks: true, holdsName: null, virusScanner: false };
const WINDOWS_RULES: DiskRules = { executableBit: false, symbolicLinks: false, holdsName: windowsHoldsName, virusScanner: true };

export function diskRules(platform: NodeJS.Platform = process.platform): DiskRules {
  return platform === "win32" ? WINDOWS_RULES : POSIX;
}

/** Whether a file that stands for a link still holds a link's target: one line
 * that a link may point at. Anything else someone wrote there is a file. */
export function isLinkText(content: Uint8Array): boolean {
  return linkTargetViolation(content) === null && !content.includes(0x0a);
}

/** The target of a real link on this disk as other workers take it: on
 * Windows, whose links are written with `\\`, with `/`. Null for one that names
 * a place on this computer (a junction always does), which is no use elsewhere:
 * such a link is not synchronized. */
export function portableLinkTarget(target: Buffer, platform: NodeJS.Platform = process.platform): Buffer | null {
  if (platform !== "win32") return target;
  const text = target.toString("utf8");
  if (path.win32.isAbsolute(text)) return null;
  return Buffer.from(text.replaceAll("\\", "/"));
}

/** Whether the disk can't hold `file` (workspace-relative): one of its names is one it can't. */
export function unheldPath(rules: DiskRules, file: string): boolean {
  if (!rules.holdsName || !file) return false;
  for (const name of file.split("/")) if (!rules.holdsName(name)) return true;
  return false;
}

const MEMO_ENTRIES = 50_000;
/** The outermost paths of the tree `root` (null: none) that the disk can't
 * hold. Memoized by tree id (`memo`): unchanged subtrees answer at once. */
export async function unheldPaths(store: LocalObjectStore, root: string | null, rules: DiskRules, memo: Map<string, readonly string[]>): Promise<readonly string[]> {
  const holds = rules.holdsName;
  if (!holds || !root) return [];
  const within = async (tree: string): Promise<readonly string[]> => {
    const known = memo.get(tree);
    if (known) return known;
    const found: string[] = [];
    for (const entry of await store.tree(tree)) {
      if (!holds(entry.name)) found.push(entry.name);
      else if (isDirectoryMode(entry.mode)) for (const inner of await within(entry.id)) found.push(joinPath(entry.name, inner));
    }
    if (memo.size >= MEMO_ENTRIES) memo.clear();
    memo.set(tree, found);
    return found;
  };
  return within(root);
}
