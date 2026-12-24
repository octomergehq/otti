import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { NativeArtifactManifest } from "./artifact-manifest";

export type CommandResult = { exitCode: number; stdout: string; stderr: string };
export type CommandRunner = (executable: string, args: readonly string[]) => Promise<CommandResult>;

export type RuntimeDependencies = {
  cacheRoot?: string;
  commandRunner?: CommandRunner;
  download?: (manifest: NativeArtifactManifest, destination: string) => Promise<void>;
  lockPollMs?: number;
  lockTimeoutMs?: number;
  staleLockMs?: number;
};

const LOCK_OWNER_FILE = "owner.json";
const TEMPORARY_ARCHIVE_SUFFIX = ".download";

async function ensurePrivateDirectory(directory: string, description: string): Promise<void> {
  try {
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await fs.promises.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Refusing to use ${description} because it is not a regular directory: ${directory}`);
  }
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error(`Refusing to use ${description} because it is not owned by the current user: ${directory}`);
  }
  await fs.promises.chmod(directory, 0o700);
}

/** The app's bundle ID, which names the cache of its native runners (below) and of its restore images. */
export const NATIVE_CACHE_NAME = "dev.octomerge.macos-vm";

export function defaultCacheRoot(): string {
  return path.join(os.homedir(), "Library", "Caches", NATIVE_CACHE_NAME);
}

export function runtimeDirectory(cacheRoot: string, manifest: NativeArtifactManifest): string {
  return path.join(cacheRoot, "runtimes", manifest.packageVersion);
}

export function nativeExecutablePath(runtimeDir: string, manifest: NativeArtifactManifest): string {
  return path.join(runtimeDir, manifest.appName, "Contents", "MacOS", manifest.executableName);
}

/** The executables of this Mac's processes. */
async function runningExecutables(runner: CommandRunner): Promise<string[]> {
  const result = await requireSuccessfulCommand(runner, "/bin/ps", ["-axo", "comm="], "Listing the running processes");
  return result.stdout.split("\n").map((line) => line.trim());
}

/** Removes the native runners of other versions, except one a VM's window still runs from: the app reads the text on the
 * VM's screen with its own executable. Returns the versions removed. */
export async function pruneObsoleteNativeRuntimes(
  currentExecutable: string,
  cacheRoot: string = defaultCacheRoot(),
  runner: CommandRunner = runCommand,
): Promise<string[]> {
  const runtimesRoot = path.resolve(cacheRoot, "runtimes");
  const currentRuntime = path.resolve(currentExecutable, "../../../../");
  if (path.dirname(currentRuntime) !== runtimesRoot) {
    throw new Error("Refusing to prune native runtimes because the active runtime is outside the managed cache.");
  }

  await ensurePrivateDirectory(path.resolve(cacheRoot), "native runtime cache");
  await ensurePrivateDirectory(runtimesRoot, "native runtimes directory");

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(runtimesRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const running = await runningExecutables(runner);
  const removed: string[] = [];
  const runtimeNamePattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !runtimeNamePattern.test(entry.name)) continue;
    const candidate = path.resolve(runtimesRoot, entry.name);
    if (candidate === currentRuntime || path.dirname(candidate) !== runtimesRoot) continue;
    if (running.some((executable) => executable.startsWith(`${candidate}${path.sep}`))) continue;
    const quarantine = path.join(runtimesRoot, `.prune-${process.pid}-${crypto.randomUUID()}`);
    try {
      await fs.promises.rename(candidate, quarantine);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    await fs.promises.rm(quarantine, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function removeStaleLock(lockPath: string, staleLockMs: number): Promise<boolean> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  if (Date.now() - stat.mtimeMs < staleLockMs) return false;

  let ownerPid: number | null = null;
  try {
    const owner = JSON.parse(await fs.promises.readFile(path.join(lockPath, LOCK_OWNER_FILE), "utf8")) as { pid?: unknown };
    if (Number.isSafeInteger(owner.pid) && (owner.pid as number) > 0) ownerPid = owner.pid as number;
  } catch {
    // A process can die before writing its owner record. Its directory is still stale by mtime.
  }
  if (ownerPid !== null) {
    try {
      process.kill(ownerPid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    }
  }

  const stalePath = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fs.promises.rename(lockPath, stalePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false;
  }
  await fs.promises.rm(stalePath, { recursive: true, force: true });
  return true;
}

async function withDirectoryLock<T>(
  lockPath: string,
  action: () => Promise<T>,
  options: { pollMs: number; timeoutMs: number; staleLockMs: number },
): Promise<T> {
  const startedAt = Date.now();
  await ensurePrivateDirectory(path.dirname(lockPath), "native runtime lock directory");

  while (true) {
    try {
      await fs.promises.mkdir(lockPath, { mode: 0o700 });
      await fs.promises.chmod(lockPath, 0o700);
      await fs.promises.writeFile(
        path.join(lockPath, LOCK_OWNER_FILE),
        `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`,
        { mode: 0o600 },
      );
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await removeStaleLock(lockPath, options.staleLockMs)) continue;
      if (Date.now() - startedAt >= options.timeoutMs) {
        throw new Error(`Timed out waiting for native runtime installation lock at ${lockPath}.`);
      }
      await delay(options.pollMs);
    }
  }

  try {
    return await action();
  } finally {
    await fs.promises.rm(lockPath, { recursive: true, force: true });
  }
}

export const runCommand: CommandRunner = (executable, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LANG: "C", LC_ALL: "C" },
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });

async function requireSuccessfulCommand(
  runner: CommandRunner,
  executable: string,
  args: readonly string[],
  description: string,
): Promise<CommandResult> {
  const result = await runner(executable, args);
  if (result.exitCode !== 0) {
    const detail = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(`${description} failed${detail ? `: ${detail}` : "."}`);
  }
  return result;
}

export async function downloadNativeArtifact(manifest: NativeArtifactManifest, destination: string): Promise<void> {
  const temporaryDestination = `${destination}${TEMPORARY_ARCHIVE_SUFFIX}`;
  await fs.promises.rm(temporaryDestination, { force: true });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5 * 60_000);
  let response: Response;
  try {
    response = await fetch(manifest.url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": `@ricsam/r5d-macos-vm/${manifest.packageVersion}` },
    });
  } catch (error) {
    clearTimeout(timeout);
    throw new Error(`Unable to download the native runtime: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    if (!response.ok || !response.body) throw new Error(`Native runtime download returned HTTP ${response.status}.`);
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) !== manifest.byteLength) {
      throw new Error(`Native runtime download length ${contentLength} does not match expected ${manifest.byteLength}.`);
    }

    const file = await fs.promises.open(temporaryDestination, "wx", 0o600);
    const hash = crypto.createHash("sha256");
    let byteLength = 0;
    try {
      for await (const value of response.body as unknown as AsyncIterable<Uint8Array>) {
        const chunk = Buffer.from(value);
        byteLength += chunk.byteLength;
        if (byteLength > manifest.byteLength) throw new Error("Native runtime download exceeded its signed byte length.");
        hash.update(chunk);
        await file.write(chunk);
      }
    } finally {
      await file.close();
    }

    if (byteLength !== manifest.byteLength) {
      throw new Error(`Native runtime download contained ${byteLength} bytes; expected ${manifest.byteLength}.`);
    }
    const digest = hash.digest("hex");
    if (!crypto.timingSafeEqual(Buffer.from(digest, "hex"), Buffer.from(manifest.sha256, "hex"))) {
      throw new Error("Native runtime checksum verification failed.");
    }
    await fs.promises.rename(temporaryDestination, destination);
  } finally {
    clearTimeout(timeout);
    await fs.promises.rm(temporaryDestination, { force: true });
  }
}

function decodePackedVersion(value: number): string {
  const major = value >>> 16;
  const minor = (value >>> 8) & 0xff;
  const patch = value & 0xff;
  return patch === 0 ? `${major}.${minor}` : `${major}.${minor}.${patch}`;
}

export function inspectMachOExecutable(filePath: string): { architecture: "arm64"; minimumMacOSVersion: string } {
  const data = fs.readFileSync(filePath);
  if (data.byteLength < 32 || data.readUInt32LE(0) !== 0xfeedfacf) {
    throw new Error("Native runtime executable is not a thin 64-bit Mach-O file.");
  }
  if (data.readInt32LE(4) !== 0x0100000c) throw new Error("Native runtime executable is not arm64.");
  if (data.readUInt32LE(12) !== 2) throw new Error("Native runtime Mach-O is not an executable.");

  const commandCount = data.readUInt32LE(16);
  const commandBytes = data.readUInt32LE(20);
  if (32 + commandBytes > data.byteLength) throw new Error("Native runtime Mach-O load commands are truncated.");

  let offset = 32;
  let minimumMacOSVersion: string | null = null;
  for (let index = 0; index < commandCount; index += 1) {
    if (offset + 8 > data.byteLength) throw new Error("Native runtime Mach-O load command is truncated.");
    const command = data.readUInt32LE(offset);
    const commandSize = data.readUInt32LE(offset + 4);
    if (commandSize < 8 || offset + commandSize > data.byteLength) throw new Error("Native runtime Mach-O load command is invalid.");
    if (command === 0x32) {
      if (commandSize < 24) throw new Error("Native runtime LC_BUILD_VERSION command is invalid.");
      if (data.readUInt32LE(offset + 8) !== 1) throw new Error("Native runtime was not built for macOS.");
      minimumMacOSVersion = decodePackedVersion(data.readUInt32LE(offset + 12));
    } else if (command === 0x24 && minimumMacOSVersion === null) {
      if (commandSize < 16) throw new Error("Native runtime LC_VERSION_MIN_MACOSX command is invalid.");
      minimumMacOSVersion = decodePackedVersion(data.readUInt32LE(offset + 8));
    }
    offset += commandSize;
  }
  if (minimumMacOSVersion === null) throw new Error("Native runtime does not declare a minimum macOS version.");
  return { architecture: "arm64", minimumMacOSVersion };
}

function normalizeVersion(value: string): string {
  const parts = value.trim().split(".").map(Number);
  while (parts.length > 2 && parts.at(-1) === 0) parts.pop();
  return parts.join(".");
}

function requireRegularFile(filePath: string, description: string): void {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${description} is not a regular file.`);
}

function parseSigningValue(output: string, key: string): string | null {
  const line = output.split(/\r?\n/).find((candidate) => candidate.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim() : null;
}

export function codeSignatureUsesHardenedRuntime(output: string): boolean {
  const codeDirectoryLine = output.split(/\r?\n/).find((line) => line.startsWith("CodeDirectory "));
  if (!codeDirectoryLine) return false;
  const flags = /\bflags=0x[0-9a-f]+\(([^)]*)\)/i.exec(codeDirectoryLine)?.[1];
  return flags?.split(",").some((flag) => flag.trim() === "runtime") ?? false;
}

export async function verifyNativeApp(
  appPath: string,
  manifest: NativeArtifactManifest,
  runner: CommandRunner = runCommand,
): Promise<void> {
  const appStat = fs.lstatSync(appPath);
  if (!appStat.isDirectory() || appStat.isSymbolicLink()) throw new Error("Native runtime app is not a regular bundle directory.");

  const infoPlistPath = path.join(appPath, "Contents", "Info.plist");
  const executablePath = path.join(appPath, "Contents", "MacOS", manifest.executableName);
  requireRegularFile(infoPlistPath, "Native runtime Info.plist");
  requireRegularFile(executablePath, "Native runtime executable");

  const machO = inspectMachOExecutable(executablePath);
  if (machO.architecture !== manifest.architecture) throw new Error("Native runtime architecture does not match its manifest.");
  if (normalizeVersion(machO.minimumMacOSVersion) !== normalizeVersion(manifest.minimumMacOSVersion)) {
    throw new Error(`Native runtime minimum macOS version ${machO.minimumMacOSVersion} does not match ${manifest.minimumMacOSVersion}.`);
  }

  const identifier = await requireSuccessfulCommand(
    runner,
    "/usr/bin/plutil",
    ["-extract", "CFBundleIdentifier", "raw", "-o", "-", infoPlistPath],
    "Reading native runtime bundle identifier",
  );
  if (identifier.stdout.trim() !== manifest.bundleIdentifier) throw new Error("Native runtime bundle identifier is invalid.");
  const minimumVersion = await requireSuccessfulCommand(
    runner,
    "/usr/bin/plutil",
    ["-extract", "LSMinimumSystemVersion", "raw", "-o", "-", infoPlistPath],
    "Reading native runtime deployment target",
  );
  if (normalizeVersion(minimumVersion.stdout) !== normalizeVersion(manifest.minimumMacOSVersion)) {
    throw new Error("Native runtime Info.plist deployment target is invalid.");
  }

  await requireSuccessfulCommand(
    runner,
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", "--verbose=2", appPath],
    "Native runtime code-signature verification",
  );
  const signature = await requireSuccessfulCommand(
    runner,
    "/usr/bin/codesign",
    ["--display", "--verbose=4", appPath],
    "Reading native runtime code signature",
  );
  const signatureOutput = `${signature.stdout}\n${signature.stderr}`;
  if (parseSigningValue(signatureOutput, "Identifier") !== manifest.bundleIdentifier) {
    throw new Error("Native runtime code-signing identifier is invalid.");
  }
  if (parseSigningValue(signatureOutput, "TeamIdentifier") !== manifest.teamIdentifier) {
    throw new Error("Native runtime Apple Team ID is invalid.");
  }
  if (!codeSignatureUsesHardenedRuntime(signatureOutput)) {
    throw new Error("Native runtime is not signed with the hardened runtime.");
  }
  if (parseSigningValue(signatureOutput, "Notarization Ticket") !== "stapled") {
    throw new Error("Native runtime does not contain a stapled notarization ticket.");
  }

  const entitlements = await requireSuccessfulCommand(
    runner,
    "/usr/bin/codesign",
    ["--display", "--entitlements", ":-", appPath],
    "Reading native runtime entitlements",
  );
  const entitlementOutput = `${entitlements.stdout}\n${entitlements.stderr}`;
  const entitlementKeys = [...entitlementOutput.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]);
  if (entitlementKeys.length !== 1 || entitlementKeys[0] !== "com.apple.security.virtualization") {
    throw new Error("Native runtime contains entitlements other than com.apple.security.virtualization.");
  }
  if (!/<key>com\.apple\.security\.virtualization<\/key>\s*<true\s*\/>/s.test(entitlementOutput)) {
    throw new Error("Native runtime is missing the virtualization entitlement.");
  }

  const gatekeeper = await requireSuccessfulCommand(
    runner,
    "/usr/sbin/spctl",
    ["--assess", "--type", "execute", "--verbose=4", appPath],
    "Native runtime Gatekeeper assessment",
  );
  const gatekeeperOutput = `${gatekeeper.stdout}\n${gatekeeper.stderr}`;
  if (!/source=Notarized Developer ID/.test(gatekeeperOutput)) {
    throw new Error("Native runtime does not have an accepted Apple notarization assessment.");
  }
}

async function installRuntime(
  runtimeDir: string,
  manifest: NativeArtifactManifest,
  dependencies: Required<Pick<RuntimeDependencies, "commandRunner" | "download">>,
): Promise<void> {
  const runtimesRoot = path.dirname(runtimeDir);
  await ensurePrivateDirectory(runtimesRoot, "native runtimes directory");
  const workDir = await fs.promises.mkdtemp(path.join(runtimesRoot, ".install-"));
  try {
    const archivePath = path.join(workDir, manifest.archiveName);
    await dependencies.download(manifest, archivePath);
    const extractDir = path.join(workDir, "extract");
    await fs.promises.mkdir(extractDir, { mode: 0o700 });
    await requireSuccessfulCommand(
      dependencies.commandRunner,
      "/usr/bin/ditto",
      ["-x", "-k", "--noqtn", archivePath, extractDir],
      "Extracting native runtime",
    );
    const entries = await fs.promises.readdir(extractDir);
    if (entries.length !== 1 || entries[0] !== manifest.appName) {
      throw new Error(`Native runtime archive must contain only ${manifest.appName}.`);
    }
    const extractedApp = path.join(extractDir, manifest.appName);
    await verifyNativeApp(extractedApp, manifest, dependencies.commandRunner);

    const readyDir = path.join(workDir, "ready");
    await fs.promises.mkdir(readyDir, { mode: 0o700 });
    await fs.promises.rename(extractedApp, path.join(readyDir, manifest.appName));
    await fs.promises.writeFile(
      path.join(readyDir, "runtime.json"),
      `${JSON.stringify({ packageVersion: manifest.packageVersion, sha256: manifest.sha256 }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await fs.promises.rename(readyDir, runtimeDir);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

async function cachedRuntimeIsValid(runtimeDir: string, manifest: NativeArtifactManifest, runner: CommandRunner): Promise<boolean> {
  try {
    const marker = JSON.parse(await fs.promises.readFile(path.join(runtimeDir, "runtime.json"), "utf8")) as {
      packageVersion?: unknown;
      sha256?: unknown;
    };
    if (marker.packageVersion !== manifest.packageVersion || marker.sha256 !== manifest.sha256) return false;
    await verifyNativeApp(path.join(runtimeDir, manifest.appName), manifest, runner);
    return true;
  } catch {
    return false;
  }
}

export async function ensureNativeRuntime(manifest: NativeArtifactManifest, dependencies: RuntimeDependencies = {}): Promise<string> {
  const cacheRoot = dependencies.cacheRoot ?? defaultCacheRoot();
  const commandRunner = dependencies.commandRunner ?? runCommand;
  const download = dependencies.download ?? downloadNativeArtifact;
  const destination = runtimeDirectory(cacheRoot, manifest);
  await ensurePrivateDirectory(cacheRoot, "native runtime cache");
  await ensurePrivateDirectory(path.dirname(destination), "native runtimes directory");
  if (await cachedRuntimeIsValid(destination, manifest, commandRunner)) {
    return nativeExecutablePath(destination, manifest);
  }

  const lockPath = path.join(cacheRoot, "locks", `${manifest.packageVersion}.lock`);
  return withDirectoryLock(
    lockPath,
    async () => {
      if (!(await cachedRuntimeIsValid(destination, manifest, commandRunner))) {
        await fs.promises.rm(destination, { recursive: true, force: true });
        await installRuntime(destination, manifest, { commandRunner, download });
      }
      return nativeExecutablePath(destination, manifest);
    },
    {
      pollMs: dependencies.lockPollMs ?? 100,
      timeoutMs: dependencies.lockTimeoutMs ?? 5 * 60_000,
      staleLockMs: dependencies.staleLockMs ?? 10 * 60_000,
    },
  );
}
