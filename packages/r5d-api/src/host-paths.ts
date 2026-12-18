/**
 * Paths of a worker's or remote's host, as the server and the clients pass
 * them around: a shell's executable, a remote's working directory, a file
 * tool's path. A host path is absolute in its host's own syntax: `/…` on
 * macOS and Linux; on Windows a drive path (`C:\…`, also written `C:/…`) or a
 * UNC path (`\\server\share\…`), since a native Windows remote reports and
 * takes Windows paths. Nothing here touches the file
 * system, so the server can check what a Windows remote reports from Linux.
 */

/** A Windows drive path (`C:\…` or `C:/…`) or a UNC path (`\\server\share…`). */
export function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/?.][^\\/]*[\\/][^\\/]+/.test(value);
}

/** Absolute in some host's syntax: POSIX `/…`, or a Windows path. */
export function isHostAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsAbsolutePath(value);
}

/**
 * The Windows path of an MSYS (Git Bash) drive path: `/c/Users/r` is
 * `C:\Users\r`, `/d` is `D:\`. Git Bash shows every path in that form (its
 * `pwd` is `/c/Users/r`), so a native Windows remote takes it where it takes
 * an absolute path. Null for any other path.
 */
export function msysDrivePath(value: string): string | null {
  const match = /^\/([A-Za-z])(?:\/(.*))?$/.exec(value);
  if (!match) return null;
  return `${match[1]!.toUpperCase()}:\\${(match[2] ?? "").replace(/\//g, "\\")}`;
}
