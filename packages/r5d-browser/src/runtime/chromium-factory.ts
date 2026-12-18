import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { z } from "zod";
import { BrowserRuntime } from "../browser-runtime";
import { browserRuntimeExecutor } from "./browser-executor";
import { freshBrowserRun } from "./isolated-root";
import { readPrivateFile } from "./private-paths";
import { BrowserKeeperError } from "./protocol";
import type { BrowserExecutor } from "./keeper";

const origin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.origin === value && url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port;
  } catch {
    return false;
  }
}, "Only explicit loopback fake-site HTTP origins are supported");
/** Declarative built-in factory approval, NOT an arbitrary JS module or Chromium argument escape hatch. */
export const ChromiumFactoryApproval = z
  .object({
    kind: z.literal("isolated-chromium-v1"),
    executablePath: z.string().refine(path.isAbsolute),
    allowedOrigins: z.array(origin).min(1).max(16),
  })
  .strict();
export type ChromiumFactoryApproval = z.infer<typeof ChromiumFactoryApproval>;
export function loadApprovedChromiumFactory(filename: string, sha256: string): ChromiumFactoryApproval {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new BrowserKeeperError("invalid_factory_digest");
  const bytes = readPrivateFile(filename, 16 * 1024, true);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new BrowserKeeperError("factory_digest_mismatch");
  const parsed = ChromiumFactoryApproval.safeParse(JSON.parse(bytes.toString("utf8")));
  if (!parsed.success) throw new BrowserKeeperError("unapproved_browser_factory");
  // The actual browser binary is part of the trusted installed release, never executable adapter input.
  const stat = fs.lstatSync(parsed.data.executablePath);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o022) !== 0 ||
    (stat.mode & 0o111) === 0 ||
    fs.realpathSync(parsed.data.executablePath) !== parsed.data.executablePath
  )
    throw new BrowserKeeperError("unsafe_chromium_executable");
  return parsed.data;
}

export type ChromiumKeeperIdentity = {
  runId: string;
  browserPid: number;
  keeperPid: number;
  profile: string;
  downloads: string;
  uploads: string;
};
export async function createIsolatedChromiumRuntime(input: {
  runs: string;
  approval: ChromiumFactoryApproval;
}): Promise<{ executor: BrowserExecutor; identity: ChromiumKeeperIdentity }> {
  const approval = ChromiumFactoryApproval.parse(input.approval);
  const run = freshBrowserRun(input.runs);
  const context = await chromium.launchPersistentContext(run.profile, {
    executablePath: approval.executablePath,
    headless: true,
    acceptDownloads: true,
    downloadsPath: run.downloads,
    serviceWorkers: "block",
    viewport: null,
    // Never inherit account credentials, personal HOME, DISPLAY, proxy, or Chrome environment overrides.
    env: { PATH: "/usr/bin:/bin", HOME: run.home, TMPDIR: path.dirname(input.runs), LANG: "C.UTF-8" },
    args: [
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ],
  });
  let runtime: BrowserRuntime | undefined;
  try {
    const allowed = new Set(approval.allowedOrigins);
    await context.route("**/*", (route) => {
      return allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient");
    });
    await context.routeWebSocket("**/*", (socket) => socket.close());
    const browser = context.browser();
    if (!browser) throw new BrowserKeeperError("chromium_process_unavailable");
    const cdp = await browser.newBrowserCDPSession();
    const info = await cdp.send("SystemInfo.getProcessInfo");
    await cdp.detach();
    const pid = info.processInfo.find((entry) => entry.type === "browser")?.id;
    if (!pid || !Number.isSafeInteger(pid)) throw new BrowserKeeperError("chromium_process_unavailable");
    runtime = new BrowserRuntime(context, run.downloads, run.uploads);
    const executor = browserRuntimeExecutor(runtime);
    const identity = {
      runId: run.id,
      browserPid: pid,
      keeperPid: process.pid,
      profile: run.profile,
      downloads: run.downloads,
      uploads: run.uploads,
    };
    fs.writeFileSync(path.join(run.directory, "identity.json"), JSON.stringify(identity), { flag: "wx", mode: 0o600 });
    return {
      identity,
      executor: {
        execute: executor.execute,
        dispose: async () => {
          // Close Chromium BEFORE deleting its profile/media. Failed close preserves the root for maintenance.
          await context.close();
          runtime?.closeUploads();
          fs.rmSync(run.directory, { recursive: true });
        },
      },
    };
  } catch (error) {
    await context.close();
    runtime?.closeUploads();
    fs.rmSync(run.directory, { recursive: true });
    throw error;
  }
}
