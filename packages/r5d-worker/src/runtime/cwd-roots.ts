import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

/**
 * Whether a directory lies under one of a principal's `cwdRoots`, as the
 * executor decides where the principal may start a command and what a
 * controller may grant an adapter. `directory` is a real path already; the root
 * is resolved here, so a link can't lead a start out of its roots. A root that
 * can't be resolved, such as a directory that was deleted or a drive that is
 * gone, holds nothing.
 */
export function underCwdRoot(root: string, directory: string): boolean {
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    return false;
  }
  // On Windows `relative` compares without regard to case and answers with
  // backslashes, and a path on another drive or share comes back absolute.
  const rel = relative(real, directory);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
