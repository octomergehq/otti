// The macOS VM host CLI's entry, for its own bin (main.ts, `r5d-macos-vm`) and
// for its front door, `otti-macos-vm` of `@octomerge/otti-macos-vm`: the
// package people install, which depends on this package at exactly its
// version and calls these.
import { initializeCliTelemetry, reportCliError, flushCliTelemetry } from "@ricsam/r5d-api/telemetry-node";
import { FRONT_DOOR_PACKAGES, OTTI_COMMANDS, R5D_COMMANDS, withCommandNames } from "@ricsam/r5d-api/command-names";
import { findCommandIndex, runCli } from "./cli";

declare const __R5D_PACKAGE_VERSION__: string;

/** Whether `argv` asks for the version, as `runCli` reads it. The front door
 * answers that itself, with its own name; this package's own answer stays
 * `r5d-macos-vm <version>`. */
export async function versionRequested(argv: readonly string[]): Promise<boolean> {
  return argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version";
}

/** The commands that never use the network: programs ask for them every few
 * seconds, also offline. The others read the server's error-reporting settings
 * first. */
const LOCAL_COMMANDS = ["list", "status"];

/** Drops output that nobody reads any more. A reader such as `grep -q` or
 * `head` closes the pipe once it has what it wants, which says nothing about
 * the command: without a listener Node would end it with a stack trace. */
function dropUnreadOutput(): void {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
}

/** Ends the process once it has written its output. Node keeps a process for
 * as long as a connection it opened takes, given up on or not: a server that
 * doesn't answer would hold a finished command for ten seconds, although
 * reading its settings is given up after 1.5. */
async function endProcess(exitCode: number): Promise<never> {
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))));
  process.exit(exitCode);
}

/** Run the CLI as `command`, the front door that started it, or as itself:
 * its help and its errors name the command. Ends the process with its exit
 * code. */
export async function runMacosVm(command?: "otti-macos-vm", args: readonly string[] = process.argv.slice(2)): Promise<void> {
  dropUnreadOutput();
  const names = command ? OTTI_COMMANDS : R5D_COMMANDS;
  let exitCode = 1;
  try {
    if (args.length && !args.includes("--help") && !args.includes("--version") && !LOCAL_COMMANDS.includes(args[findCommandIndex(args)] ?? ""))
      await initializeCliTelemetry("r5d-macos-vm", typeof __R5D_PACKAGE_VERSION__ === "string" ? __R5D_PACKAGE_VERSION__ : "development");
    exitCode = await runCli(args, { names });
    if (exitCode) {
      reportCliError(new Error("native_command_failed"), "native_command_failed");
      await flushCliTelemetry();
    }
  } catch (error) {
    reportCliError(error, "macos_vm_command_failed");
    await flushCliTelemetry();
    const message = withCommandNames(error instanceof Error ? error.message : String(error), names);
    // "Reinstall @ricsam/r5d-macos-vm" means the package its front door comes in.
    process.stderr.write(`${names.macosVm}: ${command ? message.replaceAll("@ricsam/r5d-macos-vm", FRONT_DOOR_PACKAGES[command]) : message}\n`);
  }
  await endProcess(exitCode);
}
