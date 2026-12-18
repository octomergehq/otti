/**
 * Paths as agents write them for the worker's managed root: `$OTTI_ROOT`
 * is the root agents' shells know as OTTI_ROOT (the account workspace on a
 * worker, the remote's private root on a remote), so `$OTTI_ROOT/…` names the
 * same file on any machine, and `$OTTI_ROOT/artifacts/$OTTI_SESSION_ID/<file>`
 * a conversation's own artifact.
 */
import path from "node:path";
import { WorkspaceError } from "./contracts";

export const PORTABLE_ROOT = "$OTTI_ROOT";

/** Whether `value` is the portable root itself or a path beneath it. */
export const isPortablePath = (value: string) => value === PORTABLE_ROOT || value.startsWith(`${PORTABLE_ROOT}/`);

/** `target` as a portable path: `$OTTI_ROOT` for `root` itself,
 * `$OTTI_ROOT/<path>` beneath it, else null. */
export function portablePath(root: string, target: string): string | null {
  const relative = path.relative(root, target);
  if (relative === "") return PORTABLE_ROOT;
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return `${PORTABLE_ROOT}/${relative.split(path.sep).join("/")}`;
}

/** The portable root's name before the agent-facing rename.
 * The rename is a clean cut: a path that starts with it is refused, never
 * resolved, and never taken as a relative path, which would create a
 * directory of that name. The refusal names no replacement. */
const RETIRED_PORTABLE_ROOT = "$R5D_ROOT";
export const RETIRED_PORTABLE_ROOT_MESSAGE = "Paths starting with $R5D_ROOT are not accepted.";

/** Whether the first segment of `value` is the retired portable root. A
 * checkout path (`checkout`) may start with slashes, which name the
 * checkout's own root. */
export function isRetiredPortablePath(value: string, checkout = false) {
  return (checkout ? value.replace(/^\/+/, "") : value).split("/", 1)[0] === RETIRED_PORTABLE_ROOT;
}

/** Refuses such a path before anything is read or written (`isRetiredPortablePath`). */
export function refuseRetiredPortableRoot(value: string, checkout = false) {
  if (isRetiredPortablePath(value, checkout)) throw new WorkspaceError("unsafe_path", RETIRED_PORTABLE_ROOT_MESSAGE, true);
}
