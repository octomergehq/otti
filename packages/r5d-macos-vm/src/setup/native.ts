import fs from "node:fs";
import { spawn } from "node:child_process";

/** A JSON event of the native runner's `--json` output. */
export type NativeEvent = { event: string; [key: string]: unknown };

/** How setup runs the native runner: its executable, the environment the CLI gives it and the storage folder. */
export type NativeRunner = {
  executable: string;
  env: NodeJS.ProcessEnv;
  stateRoot?: string;
};

export type NativeResult = { code: number; result: NativeEvent | null; error: NativeEvent | null };

function nativeArguments(runner: NativeRunner, args: readonly string[]): string[] {
  return [...args, "--json", ...(runner.stateRoot ? ["--state-root", runner.stateRoot] : [])];
}

function parseEvent(line: string): NativeEvent | null {
  if (!line.startsWith("{")) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" && typeof (value as NativeEvent).event === "string" ? (value as NativeEvent) : null;
  } catch {
    return null;
  }
}

/** Runs a native command to its end, passing each event to `onEvent`. `input` goes to its standard input. */
export function runNative(
  runner: NativeRunner,
  args: readonly string[],
  options: { input?: string; onEvent?: (event: NativeEvent) => void } = {},
): Promise<NativeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(runner.executable, nativeArguments(runner, args), {
      env: runner.env,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let result: NativeEvent | null = null;
    let error: NativeEvent | null = null;
    let stderrText = "";
    const handle = (line: string, fromStderr: boolean) => {
      const event = parseEvent(line.trim());
      if (!event) {
        if (fromStderr && line.trim()) stderrText += `${line.trim()}\n`;
        return;
      }
      if (event.event === "result") result = event;
      if (event.event === "error") error = event;
      options.onEvent?.(event);
    };
    for (const [stream, fromStderr] of [[child.stdout!, false], [child.stderr!, true]] as const) {
      let pending = "";
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) handle(line, fromStderr);
      });
      stream.on("end", () => {
        if (pending) handle(pending, fromStderr);
      });
    }
    child.once("error", reject);
    child.once("close", (code) => {
      if (!error && code !== 0 && stderrText) error = { event: "error", message: stderrText.trim() };
      resolve({ code: code ?? 1, result, error });
    });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}

/** Starts the VM's window in a process of its own, which keeps running after setup ends, writing its events to
 * `logPath`. */
export function startDetachedRunner(runner: NativeRunner, name: string, logPath: string): number {
  const log = fs.openSync(logPath, "a", 0o600);
  try {
    const child = spawn(runner.executable, nativeArguments(runner, ["start", "--name", name]), {
      env: runner.env,
      detached: true,
      stdio: ["ignore", log, log],
    });
    child.unref();
    if (!child.pid) throw new Error("Could not start the VM's window.");
    return child.pid;
  } finally {
    fs.closeSync(log);
  }
}

/** Starts the VM's window for as long as setup needs it, passing its events to `onEvent`. */
export function startAttachedRunner(
  runner: NativeRunner,
  name: string,
  onEvent: (event: NativeEvent) => void,
): { exited: Promise<number> } {
  const exited = runNative(runner, ["start", "--name", name], { onEvent }).then((result) => result.code);
  return { exited };
}

export function eventMessage(event: NativeEvent | null): string | null {
  return event && typeof event.message === "string" ? event.message : null;
}
