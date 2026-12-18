import os from "node:os";
import { globalInstaller, type ClientInstaller } from "@ricsam/r5d-api/client-launch";

const UPDATE_OUTPUT_LIMIT = 8_000;

export type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type CommandRunner = (argv: string[], options?: { cwd?: string }) => Promise<CommandResult>;

/** The commands an update installs and then checks: the front doors'
 * (`otti-worker`, `otti`) or the working packages' own (`r5d-worker`,
 * `r5dctl`). */
export type CliUpdateCommands = { worker: "otti-worker" | "r5d-worker"; cli: "otti" | "r5dctl" };
export const R5D_UPDATE_COMMANDS: CliUpdateCommands = { worker: "r5d-worker", cli: "r5dctl" };
export const FRONT_DOOR_UPDATE_COMMANDS: CliUpdateCommands = { worker: "otti-worker", cli: "otti" };

export type CliUpdateRequest = {
  workerPackageSpec: string;
  r5dctlPackageSpec: string;
  targetWorkerVersion: string;
  targetR5dctlVersion: string;
  /** The npm registry the server names, passed to Bun or npm with
   * `--registry`; their own configuration chooses when it is absent. */
  registry?: string;
  /** The commands these packages install; the working packages' when absent. */
  commands?: CliUpdateCommands;
};

export type CliUpdateResult = {
  installedWorkerVersion: string;
  installedR5dctlVersion: string;
};

function collectOutput(value: ReadableStream<Uint8Array> | number | undefined): Promise<string> {
  if (!value || typeof value === "number") {
    return Promise.resolve("");
  }
  return new Response(value).text();
}

export async function runCommand(argv: string[], options: { cwd?: string } = {}): Promise<CommandResult> {
  const child = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  const [stdout, stderr, exitCode] = await Promise.all([collectOutput(child.stdout), collectOutput(child.stderr), child.exited]);
  return { exitCode, stdout, stderr };
}

export type CliCommandName = "r5d-worker" | "r5dctl" | "otti-worker" | "otti";

export function parseCliVersion(cliName: CliCommandName, output: string): string | null {
  const escapedName = cliName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = output.trim().match(new RegExp(`(?:^|\\n)${escapedName}\\s+(\\S+)`));
  return match?.[1]?.trim() || null;
}

export function readInstalledCliVersion(cliName: CliCommandName): string | null {
  try {
    const result = Bun.spawnSync([cliName, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    if (result.exitCode !== 0) {
      return null;
    }
    return parseCliVersion(cliName, Buffer.from(result.stdout).toString("utf8"));
  } catch {
    return null;
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * How Update CLIs installs the CLIs: the way the command the worker
 * was started by was installed (`globalInstaller`: `otti-worker` for a front
 * door's install, else `r5d-worker`), the command it checks afterwards. Bun's
 * global install with `--backend=copyfile`, so that no package file is
 * hard-linked (the worker refuses linked files), run with the Bun the
 * worker runs on; otherwise npm's, as before. Either way no second copy lands
 * where PATH doesn't look.
 */
export function cliInstallCommand(input: Pick<CliUpdateRequest, "workerPackageSpec" | "r5dctlPackageSpec" | "registry">, installer: ClientInstaller | undefined): string[] {
  const registry = input.registry ? ["--registry", input.registry] : [];
  return installer === "bun"
    ? [process.execPath, "install", "--global", "--backend=copyfile", input.workerPackageSpec, input.r5dctlPackageSpec, ...registry]
    : ["npm", "install", "-g", "--omit=dev", input.workerPackageSpec, input.r5dctlPackageSpec, ...registry];
}

export function getManualCliUpdateCommand(input: Pick<CliUpdateRequest, "workerPackageSpec" | "r5dctlPackageSpec" | "registry">, installer: ClientInstaller | undefined): string {
  const specs = `${shellQuote(input.workerPackageSpec)} ${shellQuote(input.r5dctlPackageSpec)}${input.registry ? ` --registry ${shellQuote(input.registry)}` : ""}`;
  return installer === "bun" ? `bun install --global --backend=copyfile ${specs}` : `npm install -g --omit=dev ${specs}`;
}

function commandErrorDetail(result: CommandResult): string {
  const detail = `${result.stderr.trim()}${result.stderr.trim() && result.stdout.trim() ? "\n" : ""}${result.stdout.trim()}`.trim();
  if (!detail) {
    return `exit code ${result.exitCode}`;
  }
  return detail.slice(-UPDATE_OUTPUT_LIMIT);
}

async function readVerifiedVersion(cliName: CliCommandName, targetVersion: string, runner: CommandRunner): Promise<string> {
  const result = await runner([cliName, "--version"]);
  const installedVersion = result.exitCode === 0 ? parseCliVersion(cliName, result.stdout) : null;
  if (!installedVersion) {
    throw new Error(`${cliName} was installed but is not runnable: ${commandErrorDetail(result)}`);
  }
  if (installedVersion !== targetVersion) {
    throw new Error(`${cliName} ${installedVersion} was installed; expected ${targetVersion}`);
  }
  return installedVersion;
}

export async function installCliUpdate(
  input: CliUpdateRequest,
  runner: CommandRunner = runCommand,
  installer: ClientInstaller | undefined = globalInstaller("r5d-worker"),
): Promise<CliUpdateResult> {
  // Bun's global install runs from the home directory, so that a project's
  // bunfig.toml where the worker started doesn't change it.
  const result = await runner(cliInstallCommand(input, installer), installer === "bun" ? { cwd: os.homedir() } : {});
  if (result.exitCode !== 0) {
    throw new Error(`CLI update failed: ${commandErrorDetail(result)}\nRun manually: ${getManualCliUpdateCommand(input, installer)}`);
  }

  // The commands these packages put on PATH: a front door answers with its
  // own name and version.
  const commands = input.commands ?? R5D_UPDATE_COMMANDS;
  const [installedWorkerVersion, installedR5dctlVersion] = await Promise.all([
    readVerifiedVersion(commands.worker, input.targetWorkerVersion, runner),
    readVerifiedVersion(commands.cli, input.targetR5dctlVersion, runner),
  ]);
  return { installedWorkerVersion, installedR5dctlVersion };
}
