// `start --detach` and `stop`: the commands about a VM's window that wait until the VM runs or has shut down. Others run
// in the native app.
import type { CommandNames } from "@ricsam/r5d-api/command-names";
import { validateVmName } from "./cli";
import { CommandFailure, CommandOutput } from "./command-output";
import type { NativeRunner } from "./setup/native";
import { DEFAULT_STOP_TIMEOUT_SECONDS, stopVm } from "./stop/stop";
import { startWindow } from "./window";

type Output = { write: (value: string | Uint8Array) => unknown };

export type VmCommandContext = { executable: string; env: NodeJS.ProcessEnv; names: CommandNames; stdout: Output };

const DEFAULT_NAME = "otti-macos";

type Request = { name: string; json: boolean; stateRoot?: string; force: boolean; timeoutSeconds: number };

function parse(args: readonly string[], command: "start" | "stop"): Request {
  const request: Request = { name: "", json: false, force: false, timeoutSeconds: DEFAULT_STOP_TIMEOUT_SECONDS };
  const commandIndex = args.findIndex((arg, index) => !arg.startsWith("-") && args[index - 1] !== "--state-root");
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (index === commandIndex) continue;
    const value = () => {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("-")) throw new CommandFailure(`Missing value for ${arg}.`, "usage");
      index += 1;
      return next;
    };
    if (arg === "--json") request.json = true;
    else if (arg === "--state-root") request.stateRoot = value();
    else if (arg === "--name" && !request.name) request.name = value();
    else if (command === "start" && arg === "--detach") continue;
    else if (command === "stop" && arg === "--force") request.force = true;
    else if (command === "stop" && arg === "--timeout") {
      const seconds = Number(value());
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3_600) throw new CommandFailure("--timeout takes 1 to 3600 seconds.", "usage");
      request.timeoutSeconds = seconds;
    } else if (!arg.startsWith("-") && !request.name) request.name = arg;
    else throw new CommandFailure(`Unknown or misplaced argument for ${command}: ${arg}`, "usage");
  }
  request.name ||= DEFAULT_NAME;
  try {
    validateVmName(request.name);
  } catch (error) {
    throw new CommandFailure(error instanceof Error ? error.message : String(error), "invalid_name");
  }
  return request;
}

async function run(
  args: readonly string[],
  context: VmCommandContext,
  command: "start" | "stop",
  work: (request: Request, runner: NativeRunner, output: CommandOutput) => Promise<number>,
): Promise<number> {
  let output = new CommandOutput("", args.includes("--json"), context.names, context.stdout);
  try {
    const request = parse(args, command);
    output = new CommandOutput(request.name, request.json, context.names, context.stdout);
    const runner: NativeRunner = {
      executable: context.executable,
      env: context.env,
      ...(request.stateRoot ? { stateRoot: request.stateRoot } : {}),
    };
    return await work(request, runner, output);
  } catch (error) {
    return output.failure(error);
  }
}

/** `start --detach`: opens the VM's window in a process of its own and returns once macOS runs in the VM, or its window
 * waits for this Mac's unlock. A VM that runs already is a success. */
export function runStartDetached(args: readonly string[], context: VmCommandContext): Promise<number> {
  return run(args, context, "start", async (request, runner, output) => {
    const { state, pid, path, started } = await startWindow(runner, request.name, (event) => output.pass(event));
    const message =
      state === "waiting for unlock"
        ? `VM ${request.name} waits in its window for this Mac to be unlocked, to resume where it was (process ${pid}).`
        : `VM ${request.name} runs ${started ? "in its own window" : "already"} (process ${pid}).`;
    return output.result(message, { state, pid, path });
  });
}

/** `stop`: shuts macOS in the VM down, or with --force cuts its power, and returns once it has. */
export function runStop(args: readonly string[], context: VmCommandContext): Promise<number> {
  return run(args, context, "stop", async (request, runner, output) => {
    const result = await stopVm(runner, request, (message) => output.state("stopping", message, { phase: "shutdown" }));
    const message = !result.accepted
      ? `VM ${request.name} isn't running.`
      : result.state === "saved"
        ? `Closed the window of VM ${request.name}, which keeps its saved state.`
        : `VM ${request.name} has stopped.`;
    return output.result(message, { ...result });
  });
}
