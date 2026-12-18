import { execFile } from "node:child_process";
import { windowsAllowForeground, windowsForegroundProcessId, windowsNativeLoaded } from "@ricsam/r5d-api/windows-native";

const LSAPPINFO = "/usr/bin/lsappinfo";

function lsappinfo(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(LSAPPINFO, args, { timeout: 2000, maxBuffer: 64 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/** The process ID of the app in front: on macOS as Launch Services reports it
 * (`lsappinfo`, which needs no permission), on Windows the process of the
 * window in front. Null on other platforms, or when it cannot be read. */
export async function frontmostProcessId(): Promise<number | null> {
  if (process.platform === "win32") {
    if (!windowsNativeLoaded()) return null;
    try {
      return windowsForegroundProcessId();
    } catch {
      return null;
    }
  }
  if (process.platform !== "darwin") return null;
  try {
    const asn = (await lsappinfo(["front"])).trim();
    if (!/^ASN:0x[0-9a-f]+-0x[0-9a-f]+:?$/i.test(asn)) return null;
    const pid = Number(/"pid"\s*=\s*(\d+)/.exec(await lsappinfo(["info", "-only", "pid", asn]))?.[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Before Chrome activates a tab's window at the user's request: on
 * Windows, lets Chrome come to the front (`windowsAllowForeground`), which it
 * otherwise may not, since the user's input went to another program. Nothing
 * to do elsewhere: macOS decides itself (`becomesFrontmost`). */
export function allowToFront(pid: number): void {
  if (process.platform !== "win32" || !windowsNativeLoaded()) return;
  try {
    windowsAllowForeground(pid);
  } catch {
    // Chrome asks anyway; Windows then flashes it in the taskbar.
  }
}

/** Whether the app with this process ID comes to the front within
 * `timeoutMs`. macOS 14 and later activate an app only when the system finds it
 * appropriate, so Chrome's own activation request can be refused; Windows
 * refuses it while the session is locked. Null when the front app cannot be
 * read, for example on another platform. */
export async function becomesFrontmost(pid: number, timeoutMs = 1500): Promise<boolean | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const front = await frontmostProcessId();
    if (front === null) return null;
    if (front === pid) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}
