// The macOS VM host CLI's entry, for its own bin (main.ts, `r5d-macos-vm`) and
// for its front door, `otti-macos-vm` of `@octomerge/otti-macos-vm`: the
// package people install, which depends on this package at exactly its
// version and calls these.
import { initializeCliTelemetry, reportCliError, flushCliTelemetry } from "@ricsam/r5d-api/telemetry-node";
import { FRONT_DOOR_PACKAGES, OTTI_COMMANDS, R5D_COMMANDS, withCommandNames } from "@ricsam/r5d-api/command-names";
import { runCli } from "./cli";

declare const __R5D_PACKAGE_VERSION__: string;

/** Whether `argv` asks for the version, as `runCli` reads it. The front door
 * answers that itself, with its own name; this package's own answer stays
 * `r5d-macos-vm <version>`. */
export async function versionRequested(argv: readonly string[]): Promise<boolean> {
  return argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version";
}

/** Run the CLI as `command`, the front door that started it, or as itself:
 * its help and its errors name the command. Sets the process's exit code. */
export async function runMacosVm(command?: "otti-macos-vm", args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const names = command ? OTTI_COMMANDS : R5D_COMMANDS;
  try {
    if (args.length && !args.includes("--help") && !args.includes("--version"))
      await initializeCliTelemetry("r5d-macos-vm", typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development");
    const exitCode = await runCli(args, { names });
    if (exitCode) {
      reportCliError(new Error("native_command_failed"), "native_command_failed");
      await flushCliTelemetry();
    }
    process.exitCode = exitCode;
  } catch (error) {
    reportCliError(error, "macos_vm_command_failed");
    await flushCliTelemetry();
    const message = withCommandNames(error instanceof Error ? error.message : String(error), names);
    // "Reinstall @ricsam/r5d-macos-vm" means the package its front door comes in.
    process.stderr.write(`${names.macosVm}: ${command ? message.replaceAll("@ricsam/r5d-macos-vm", FRONT_DOOR_PACKAGES[command]) : message}\n`);
    process.exitCode = 1;
  }
}
