import fs from "node:fs";
import path from "node:path";
import { DOWNLOAD_RETENTION, GENERATED_DOWNLOAD_PREFIX } from "./browser-download-input";

/** A save the client did not finish: persistDownload's staging in browser-runtime.ts. */
const STAGING = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.download$/;
/** Playwright's copies of downloads in progress. The runtime deletes each copy
 * once its download is saved; one left behind by a client that stopped
 * meanwhile is an orphan. */
const PLAYWRIGHT_DIRECTORY = ".playwright";

export type DownloadsCleanup = { downloads: number; generated: number; bytes: number };
type Rule = { maxAgeMs: number; kind: "downloads" | "generated" };

/** Deletes what the downloads folder keeps longer than it needs, by
 * each file's modification time, which is when it was saved or written:
 *
 * - downloads (the files browser_list_downloads lists) 7 days after they were saved;
 * - the client's own files for one copy into a chat's artifacts
 *   (`.r5d-generated-*`), unfinished saves and Playwright's leftover copies
 *   24 hours after they were written.
 *
 * Recordings (`.r5d-profile-*`) keep their own retention (browser-profiling.ts);
 * other hidden names, directories and symbolic links are left alone. A file
 * that cannot be deleted now stays for the next sweep. */
export async function cleanDownloadsFolder(directory: string, now = Date.now()): Promise<DownloadsCleanup> {
  const result: DownloadsCleanup = { downloads: 0, generated: 0, bytes: 0 };
  const sweep = async (folder: string, rule: (name: string) => Rule | undefined) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch {
      return; // No such folder yet.
    }
    for (const entry of entries) {
      const applies = entry.isFile() ? rule(entry.name) : undefined;
      if (!applies) continue;
      const file = path.join(folder, entry.name);
      try {
        const stats = await fs.promises.lstat(file);
        if (!stats.isFile() || now - stats.mtimeMs < applies.maxAgeMs) continue;
        await fs.promises.unlink(file);
        result[applies.kind] += 1;
        result.bytes += stats.size;
      } catch {
        // Deleted meanwhile, or not deletable now: the next sweep tries again.
      }
    }
  };
  const downloads: Rule = { maxAgeMs: DOWNLOAD_RETENTION.downloadsMs, kind: "downloads" };
  const generated: Rule = { maxAgeMs: DOWNLOAD_RETENTION.generatedMs, kind: "generated" };
  await sweep(directory, (name) => (!name.startsWith(".") ? downloads : name.startsWith(GENERATED_DOWNLOAD_PREFIX) || STAGING.test(name) ? generated : undefined));
  await sweep(path.join(directory, PLAYWRIGHT_DIRECTORY), () => generated);
  return result;
}

const days = (ms: number) => ms / 86_400_000;
const hours = (ms: number) => ms / 3_600_000;
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** What a sweep deleted, for the client's output; null when it deleted nothing. */
export function downloadsCleanupLine(result: DownloadsCleanup): string | null {
  const parts = [
    ...(result.downloads ? [`${count(result.downloads, "download")} older than ${days(DOWNLOAD_RETENTION.downloadsMs)} days`] : []),
    ...(result.generated ? [`${count(result.generated, "screenshot, export or other copy", "screenshots, exports and other copies")} older than ${hours(DOWNLOAD_RETENTION.generatedMs)} hours`] : []),
  ];
  if (!parts.length) return null;
  return `Deleted ${parts.join(" and ")} from the downloads folder (${(result.bytes / 1_000_000).toFixed(1)} MB).`;
}

/** Sweeps the downloads folder at client start and then hourly, one sweep at a time. */
export class BrowserDownloadsCleanup {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  constructor(
    private readonly directory: string,
    private readonly log: (line: string) => void,
  ) {}

  start(): void {
    this.sweep();
    this.timer = setInterval(() => this.sweep(), DOWNLOAD_RETENTION.sweepIntervalMs);
    this.timer.unref?.();
  }

  /** Stops the hourly sweeps; one in progress finishes by itself. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private sweep(): void {
    if (this.running) return;
    this.running = cleanDownloadsFolder(this.directory)
      .then((result) => {
        const line = downloadsCleanupLine(result);
        if (line) this.log(line);
      })
      .catch(() => undefined)
      .finally(() => {
        this.running = undefined;
      });
  }
}
