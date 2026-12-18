import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RuntimeId, canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { assertPrivatePath, makePrivateDirectory, readPrivateFile } from "./private-paths";
import { BrowserKeeperError } from "./protocol";

export function isolatedBrowserRoot(root: string, installationId: string, userId: string): { ledger: string; runs: string } {
  RuntimeId.parse(installationId);
  RuntimeId.parse(userId);
  assertPrivatePath(root, "directory");
  // Chromium singleton sockets use TMPDIR below this root (Unix sockaddr_un is only ~104 bytes).
  if (Buffer.byteLength(root) > 48) throw new BrowserKeeperError("browser_root_path_too_long");
  const marker = path.join(root, "browser-keeper-root.json");
  const identity = canonicalJson({ version: 1, purpose: "isolated-chromium-keeper", installationId, userId });
  if (!fs.existsSync(marker)) {
    // Never adopt a Chrome profile, an existing ledger, a legacy runtime root or other user's files.
    if (fs.readdirSync(root).length !== 0) throw new BrowserKeeperError("root_not_empty");
    const fd = fs.openSync(marker, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o400);
    try {
      fs.writeFileSync(fd, identity);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const parent = fs.openSync(root, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(parent);
    } finally {
      fs.closeSync(parent);
    }
  }
  if (readPrivateFile(marker, 2048, true).toString("utf8") !== identity) throw new BrowserKeeperError("wrong_root_identity");
  const ledger = path.join(root, "ledger");
  const runs = path.join(root, "runs");
  makePrivateDirectory(ledger);
  makePrivateDirectory(runs);
  return { ledger, runs };
}

export function freshBrowserRun(runs: string): {
  id: string;
  directory: string;
  profile: string;
  downloads: string;
  uploads: string;
  home: string;
} {
  assertPrivatePath(runs, "directory");
  // Crash orphans are intentionally not reused or deleted: we cannot prove their Chromium has exited.
  if (fs.readdirSync(runs).length >= 32) throw new BrowserKeeperError("browser_run_capacity");
  const id = randomUUID();
  const directory = path.join(runs, id);
  fs.mkdirSync(directory, { mode: 0o700 });
  const profile = path.join(directory, "profile");
  const downloads = path.join(directory, "downloads");
  const uploads = path.join(directory, "uploads");
  const home = path.join(directory, "home");
  for (const child of [profile, downloads, uploads, home]) fs.mkdirSync(child, { mode: 0o700 });
  return { id, directory, profile, downloads, uploads, home };
}
