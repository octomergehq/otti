import fs from "node:fs";
import path from "node:path";

export const MACOS_VM_PACKAGE_NAME = "@ricsam/r5d-macos-vm";
export const NATIVE_ARCHIVE_NAME = "OttiMacOSVM.app.zip";
export const NATIVE_APP_NAME = "OttiMacOSVM.app";
export const NATIVE_EXECUTABLE_NAME = "OttiMacOSVM";
export const NATIVE_BUNDLE_IDENTIFIER = "dev.octomerge.macos-vm";
export const NATIVE_MINIMUM_MACOS_VERSION = "14.0";
/** The host the notarized app is published on since the move to octomerge.dev. downloads.r5d.dev serves the same
 * files, and the manifests of the versions published before the move name it, so a version is released on one host
 * for good. */
export const NATIVE_ARTIFACT_HOST = "downloads.octomerge.dev";

const FORBIDDEN_VM_ARTIFACT_BASENAMES = new Set([
  "auxiliarystorage",
  "disk.img",
  "hardwaremodel",
  "machineidentifier",
  "restoreimage.ipsw",
  "savefile.vzvmsave",
]);
// VM bundles: `.ottivm`, and `.r5dvm` of earlier versions.
const FORBIDDEN_VM_ARTIFACT_EXTENSION = /\.(?:img|ipsw|ottivm|r5dvm|vzvmsave)$/i;

export type NativeArtifactManifest = {
  schemaVersion: 1;
  packageVersion: string;
  url: string;
  sha256: string;
  byteLength: number;
  archiveName: typeof NATIVE_ARCHIVE_NAME;
  appName: typeof NATIVE_APP_NAME;
  executableName: typeof NATIVE_EXECUTABLE_NAME;
  bundleIdentifier: typeof NATIVE_BUNDLE_IDENTIFIER;
  teamIdentifier: string;
  architecture: "arm64";
  minimumMacOSVersion: typeof NATIVE_MINIMUM_MACOS_VERSION;
};

export function expectedArtifactUrl(version: string): string {
  return `https://${NATIVE_ARTIFACT_HOST}/r5d-macos-vm/${encodeURIComponent(version)}/${NATIVE_ARCHIVE_NAME}`;
}

/**
 * Identify Apple restore media and machine-specific VM state that must never be
 * shipped in either the npm package or the separately hosted native archive.
 */
export function isForbiddenVirtualMachineArtifactPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return FORBIDDEN_VM_ARTIFACT_BASENAMES.has(basename) || FORBIDDEN_VM_ARTIFACT_EXTENSION.test(basename);
}

export function findForbiddenVirtualMachineArtifactPaths(paths: readonly string[]): string[] {
  return paths.filter(isForbiddenVirtualMachineArtifactPath);
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The native artifact manifest must contain a JSON object.");
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`The native artifact manifest field '${field}' must be a non-empty string.`);
  }
  return value;
}

export function parseNativeArtifactManifest(value: unknown, expectedPackageVersion: string): NativeArtifactManifest {
  const input = requireObject(value);
  if (input.schemaVersion !== 1) throw new Error("Unsupported native artifact manifest schema.");

  const packageVersion = requireString(input.packageVersion, "packageVersion");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(packageVersion)) {
    throw new Error("Native artifact packageVersion must be a semantic version.");
  }
  if (packageVersion !== expectedPackageVersion) {
    throw new Error(`Native artifact version ${packageVersion} does not match package version ${expectedPackageVersion}.`);
  }

  const url = requireString(input.url, "url");
  if (url !== expectedArtifactUrl(packageVersion)) {
    throw new Error(`Native artifact URL must be ${expectedArtifactUrl(packageVersion)}.`);
  }

  const sha256 = requireString(input.sha256, "sha256").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Native artifact sha256 must contain 64 hexadecimal characters.");

  const byteLength = input.byteLength;
  if (!Number.isSafeInteger(byteLength) || (byteLength as number) <= 0 || (byteLength as number) > 100 * 1024 * 1024) {
    throw new Error("Native artifact byteLength must be between 1 byte and 100 MiB.");
  }

  const teamIdentifier = requireString(input.teamIdentifier, "teamIdentifier");
  if (!/^[A-Z0-9]{10}$/.test(teamIdentifier)) {
    throw new Error("Native artifact teamIdentifier must be a 10-character Apple Team ID.");
  }

  const fixedFields = {
    archiveName: NATIVE_ARCHIVE_NAME,
    appName: NATIVE_APP_NAME,
    executableName: NATIVE_EXECUTABLE_NAME,
    bundleIdentifier: NATIVE_BUNDLE_IDENTIFIER,
    architecture: "arm64",
    minimumMacOSVersion: NATIVE_MINIMUM_MACOS_VERSION,
  } as const;
  for (const [field, expected] of Object.entries(fixedFields)) {
    if (input[field] !== expected) throw new Error(`Native artifact ${field} must be ${expected}.`);
  }

  return {
    schemaVersion: 1,
    packageVersion,
    url,
    sha256,
    byteLength: byteLength as number,
    archiveName: NATIVE_ARCHIVE_NAME,
    appName: NATIVE_APP_NAME,
    executableName: NATIVE_EXECUTABLE_NAME,
    bundleIdentifier: NATIVE_BUNDLE_IDENTIFIER,
    teamIdentifier,
    architecture: "arm64",
    minimumMacOSVersion: NATIVE_MINIMUM_MACOS_VERSION,
  };
}

export function readNativeArtifactManifest(filePath: string, expectedPackageVersion: string): NativeArtifactManifest {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read native artifact manifest at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseNativeArtifactManifest(value, expectedPackageVersion);
}

export function findFileUpward(startPath: string, fileName: string): string | null {
  let current = path.resolve(startPath);
  try {
    if (!fs.statSync(current).isDirectory()) current = path.dirname(current);
  } catch {
    current = path.dirname(current);
  }

  while (true) {
    const candidate = path.join(current, fileName);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function findPackageRoot(startPath: string): string | null {
  let current = path.resolve(startPath);
  try {
    if (!fs.statSync(current).isDirectory()) current = path.dirname(current);
  } catch {
    current = path.dirname(current);
  }

  let sourceRoot: string | null = null;
  while (true) {
    const packageJsonPath = path.join(current, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      try {
        const value = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
          name?: unknown;
          bin?: Record<string, unknown>;
        };
        if (value.name === MACOS_VM_PACKAGE_NAME && typeof value.bin?.["r5d-macos-vm"] === "string") return current;
      } catch {
        // Keep looking for the real package boundary.
      }
    }
    if (
      path.basename(current) === "r5d-macos-vm" &&
      fs.existsSync(path.join(path.dirname(current), "VERSION.txt"))
    ) {
      sourceRoot = current;
    }

    const parent = path.dirname(current);
    if (parent === current) return sourceRoot;
    current = parent;
  }
}

export function findPackageVersion(startPath: string): string {
  const packageRoot = findPackageRoot(startPath);
  if (packageRoot) {
    const packageJsonPath = path.join(packageRoot, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      try {
        const value = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { name?: unknown; version?: unknown };
        if (value.name === MACOS_VM_PACKAGE_NAME && typeof value.version === "string") return value.version;
      } catch {
        // Source checkouts use the shared VERSION.txt below.
      }
    }
    const localVersionPath = path.join(path.dirname(packageRoot), "VERSION.txt");
    if (fs.existsSync(localVersionPath)) {
      const version = fs.readFileSync(localVersionPath, "utf8").trim();
      if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) return version;
    }
  }

  throw new Error(`Unable to determine the installed ${MACOS_VM_PACKAGE_NAME} version.`);
}
