/**
 * Ends one of the worker's own Git commands on Windows as Ctrl+C would, on
 * which Git removes its lock files: `<bun> git-interrupt.<ext> <pid>`.
 *
 * Windows delivers Ctrl+C only within a console. The worker has one of its own,
 * often the window a person started it in, so this process, which has nothing
 * to lose, joins the Git command's hidden console in its place, presses Ctrl+C
 * there and ends. Exit code 1: the command is gone, or took none.
 */
import { loadWindowsNative, windowsInterruptConsole } from "@ricsam/r5d-api/windows-native";

async function main() {
  const pid = Number(process.argv[2]);
  process.exit(Number.isSafeInteger(pid) && pid > 0 && (await loadWindowsNative()) && windowsInterruptConsole(pid) ? 0 : 1);
}

if (import.meta.main) void main();
