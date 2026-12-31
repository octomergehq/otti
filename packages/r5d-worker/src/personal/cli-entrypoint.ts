import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promises as fs, realpathSync } from "node:fs";
import { currentClientLaunch } from "@ricsam/r5d-api/client-launch";
import { othersMayChange, privateFixCommand } from "@ricsam/r5d-api/private-access";
import { WorkerSettingError } from "./state-paths";

const PACKAGE_NAME = "@ricsam/r5dctl";

/** Whether a package file is one only this user (or the system) may change:
 * on macOS and Linux owned by this user or root and not writable for the
 * `writable` bits; on Windows, whose modes and owners say nothing there, by
 * its owner and access list (`othersMayChange`). */
function trustedPackageFile(file: string, stat: import("node:fs").Stats, writable: number): boolean {
  if (process.platform === "win32") return !othersMayChange(file, stat);
  return !(stat.mode & writable) && [0, process.getuid?.()].includes(stat.uid);
}

type ResolutionDependencies = {
  bundled?: string;
  resolvePackage?: (specifier: string) => string;
  which?: (command: string) => string | null;
};

export type PersonalCliEntrypoint = {
  entrypoint: string;
  version: string;
  source: "explicit" | "bundled" | "path";
};

function packageMain(moduleUrl: string): string {
  const module = fileURLToPath(moduleUrl);
  return path.join(path.dirname(module), path.extname(module) === ".cjs" ? "main.cjs" : "main.mjs");
}

function internalMain(moduleUrl: string): string {
  return path.join(path.dirname(fileURLToPath(moduleUrl)), "..", "internal-r5dctl.cjs");
}

/** What to do about an entrypoint refused for its links: Bun's global
 * install hard-links package files from its cache unless it runs with
 * `--backend=copyfile`, as the docs and Settings show it; npm's install
 * leaves each file one link. A worker a front door started reinstalls the
 * front doors (`@octomerge/otti-worker` and `@octomerge/otti`). The install
 * names no version: it gets the release npm's `latest` names, as the docs'
 * install does, `--exact` so that a later `bun update` keeps it. */
function linkedInstallFix(): string {
  const specs = currentClientLaunch("r5d-worker").command ? "@octomerge/otti-worker @octomerge/otti" : "@ricsam/r5d-worker @ricsam/r5dctl";
  return `Bun's global install hard-links package files unless it runs with --backend=copyfile. Reinstall the CLIs with: bun install --global --backend=copyfile --exact ${specs} --registry https://npm.octomerge.dev`;
}

async function inspectInternal(candidate: string): Promise<string> {
  const entrypoint = await fs.realpath(candidate);
  const stat = await fs.lstat(entrypoint);
  // npm legitimately installs executable package files as 0775 under a 0002
  // umask. The worker is already executing from that same package tree, so the
  // internal CLI shares its ownership boundary. World-writable bytes, links,
  // foreign ownership and non-files still fail closed.
  if (!stat.isFile() || stat.nlink !== 1 || !trustedPackageFile(entrypoint, stat, 0o002))
    throw untrusted(entrypoint, stat, 0o002);
  return entrypoint;
}

/** The refusal of a package file. Starting again changes nothing about it. */
const untrusted = (file: string, stat: import("node:fs").Stats, writable: number) =>
  new WorkerSettingError(`This worker doesn't run installed files that somebody else may have changed. ${file}: ${untrustedPackageFile(stat, writable, file)}`);

/** Why a package file is refused, and for links and on Windows what to do
 * instead: there every file made in a folder takes that folder's access list,
 * which on a second drive lets all accounts in, as a rule. */
export function untrustedPackageFile(stat: import("node:fs").Stats, writable = 0o002, file?: string): string {
  if (!stat.isFile()) return "it is not a regular file";
  if (stat.nlink !== 1) return `it has ${stat.nlink} hard links. ${linkedInstallFix()}`;
  if (process.platform === "win32") {
    if (!file) return "another account owns it or may change it";
    const parts = file.split(path.sep), packages = parts.indexOf("node_modules");
    const above = packages > 0 ? parts.slice(0, packages).join(path.sep) : path.dirname(file);
    // Installed at a drive's root: its packages alone, never the whole drive.
    const folder = packages > 0 && `${above}${path.sep}` === path.parse(file).root ? parts.slice(0, packages + 1).join(path.sep) : above;
    return `other accounts of this computer may change it, as in most folders outside your own. Keep them out of the folder it is installed in: ${privateFixCommand(folder, "directory")}`;
  }
  if (stat.mode & writable) return `other users can write it (mode ${(stat.mode & 0o777).toString(8).padStart(3, "0")})`;
  return `it belongs to another user (uid ${stat.uid})`;
}

async function inspectPackage(candidate: string): Promise<{ entrypoint: string; version: string }> {
  const entrypoint = await fs.realpath(candidate);
  const entrypointStat = await fs.lstat(entrypoint);
  if (!entrypointStat.isFile() || entrypointStat.nlink !== 1 || !trustedPackageFile(entrypoint, entrypointStat, 0o022))
    throw untrusted(entrypoint, entrypointStat, 0o022);
  let directory = path.dirname(entrypoint);
  for (let depth = 0; depth < 6; depth += 1) {
    const manifest = path.join(directory, "package.json");
    try {
      const stat = await fs.lstat(manifest);
      if (!stat.isFile() || stat.nlink !== 1 || !trustedPackageFile(manifest, stat, 0o022))
        throw untrusted(manifest, stat, 0o022);
      const parsed = JSON.parse(await fs.readFile(manifest, "utf8"));
      if (parsed?.name === PACKAGE_NAME) {
        if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(parsed.version))
          throw new Error("Invalid installed r5dctl package version");
        return { entrypoint, version: parsed.version };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error("Resolved r5dctl entrypoint is not inside an @ricsam/r5dctl package");
}

/** The CLI on PATH, for a worker run from source: `otti`, whose front door's
 * package has r5dctl's beside or below it, else
 * `r5dctl` itself. */
function onPath(which: (command: string) => string | null): string | null {
  const otti = which("otti");
  if (otti) {
    try {
      return packageMain(createRequire(realpathSync(otti)).resolve(`${PACKAGE_NAME}/cli`));
    } catch {
      // Not the front door's package layout: r5dctl itself, if there.
    }
  }
  return which("r5dctl");
}

/** Resolve the CLI that agent shells receive. Published workers always prefer
 * their exact npm dependency; PATH is only a development/source fallback. */
export async function resolvePersonalCliEntrypoint(
  explicit: string | undefined,
  workerVersion: string,
  dependencies: ResolutionDependencies = {},
): Promise<PersonalCliEntrypoint> {
  let source: PersonalCliEntrypoint["source"], candidate: string | null | undefined;
  if (explicit) {
    source = "explicit";
    candidate = explicit;
  } else {
    const bundled = dependencies.bundled ?? internalMain(import.meta.url);
    try {
      return { entrypoint: await inspectInternal(bundled), version: workerVersion, source: "bundled" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || workerVersion !== "development") throw error;
      try {
        const resolvePackage = dependencies.resolvePackage ?? ((specifier: string) => import.meta.resolve(specifier));
        candidate = packageMain(resolvePackage(`${PACKAGE_NAME}/cli`));
        source = "bundled";
      } catch {
        source = "path";
        candidate = onPath(dependencies.which ?? Bun.which);
      }
    }
  }
  if (!candidate) throw new Error("Install otti (@octomerge/otti) before starting this worker");
  const inspected = await inspectPackage(candidate);
  if (workerVersion !== "development" && inspected.version !== workerVersion)
    throw new Error(`r5d-worker ${workerVersion} requires its bundled r5dctl ${workerVersion}; resolved ${inspected.version}`);
  return { ...inspected, source };
}
