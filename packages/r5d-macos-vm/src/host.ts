import { spawn } from "node:child_process";

export type HostInformation = {
  platform: NodeJS.Platform;
  architecture: string;
  macOSVersion: string;
};

function runSwVers(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sw_vers", ["-productVersion"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LANG: "C", LC_ALL: "C" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`sw_vers failed (${code ?? "signal"}): ${stderr.trim()}`));
    });
  });
}

export async function readHostInformation(): Promise<HostInformation> {
  return {
    platform: process.platform,
    architecture: process.arch,
    macOSVersion: process.platform === "darwin" ? await runSwVers() : "unknown",
  };
}

export function validateHostInformation(host: HostInformation): void {
  if (host.platform !== "darwin") throw new Error("r5d-macos-vm requires macOS.");
  if (host.architecture !== "arm64") throw new Error("r5d-macos-vm requires an Apple silicon Mac (arm64).");
  const match = /^(\d+)(?:\.(\d+))?/.exec(host.macOSVersion);
  if (!match || Number(match[1]) < 14) {
    throw new Error(`r5d-macos-vm requires macOS 14 or newer (found ${host.macOSVersion}).`);
  }
}
