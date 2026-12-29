/**
 * Paths of a worker's or remote's host, as the server and the clients pass
 * them around: a shell's executable, a remote's working directory, a file
 * tool's path. A host path is absolute in its host's own syntax: `/…` on
 * macOS and Linux; on Windows a drive path (`C:\…`, also written `C:/…`) or a
 * UNC path (`\\server\share\…`), since a worker that runs natively on
 * Windows reports and takes Windows paths. Nothing here touches the file
 * system, so the server can check what such a worker reports from Linux.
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
 * `pwd` is `/c/Users/r`), so a worker on Windows takes it where it takes an
 * absolute path. Null for any other path.
 */
export function msysDrivePath(value: string): string | null {
  const match = /^\/([A-Za-z])(?:\/(.*))?$/.exec(value);
  if (!match) return null;
  return `${match[1]!.toUpperCase()}:\\${(match[2] ?? "").replace(/\//g, "\\")}`;
}

const WINDOWS_FORBIDDEN = /[<>:"|?*]/;
/** The names Windows gives to devices, in any directory and with any extension. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.| *$)/i;

/** Whether Windows' file systems can hold an entry called `name`, as every program there can open it. */
export function windowsHoldsName(name: string): boolean {
  const last = name.charCodeAt(name.length - 1);
  return last !== 0x2e && last !== 0x20 && !WINDOWS_FORBIDDEN.test(name) && !WINDOWS_DEVICE.test(name);
}

/** Whether Windows' file systems can hold the path `file`, written with `/`: every name of it. */
export const windowsHoldsPath = (file: string): boolean => file.split("/").every(windowsHoldsName);

/** A Windows path as Git Bash writes it: `C:\Users\r` is `/c/Users/r`. */
export function msysPath(windowsPath: string): string {
  const drive = /^([A-Za-z]):[\\/]?(.*)$/s.exec(windowsPath);
  if (drive) return `/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, "/")}`;
  return windowsPath.replace(/\\/g, "/");
}
