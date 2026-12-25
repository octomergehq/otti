import { spawn, spawnSync, type ChildProcessWithoutNullStreams, type SpawnSyncReturns } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ExecutorError } from "./protocol";
import { hostEnvironment } from "./host-environment";
import { jobHostArgument } from "./job-host";
import { JOB_HOST_ENTRYPOINT } from "./windows-jobs";

const windows = process.platform === "win32";

// Set only by the offline next-host bundler. Packaged keepers pin their adjacent Node binary;
// Source execution resolves the documented Node prerequisite from the keeper's
// startup PATH before constructing the helper's clean environment.
declare const R5D_PACKAGED_NODE: boolean;
const nodeExecutable =
  typeof R5D_PACKAGED_NODE !== "undefined" && R5D_PACKAGED_NODE
    ? fileURLToPath(new URL("./bin/node", import.meta.url))
    : (Bun.which("node") ?? "node");
const ptyHost = fileURLToPath(new URL("./pty-host.mjs", import.meta.url));

type PtyEvent = { event: string; pid?: number; id?: number; data?: string; exitCode?: number; signal?: number };
/** Whether node-pty loads in the terminal helper, as the keeper runs it: on
 * macOS (its spawn helper's mode) and on Windows, where the keeper, a Bun
 * process, never loads node-pty itself. Hidden on Windows: the keeper has no
 * console, and a console program it starts without one would open a window. */
export function preflightNativePty(): void {
  if (process.platform !== "darwin" && !windows) return;
  const result = spawnSync(nodeExecutable, [ptyHost, "--preflight"], {
    encoding: "utf8",
    timeout: windows ? 15_000 : 5000,
    env: windows ? hostEnvironment() : { PATH: "/usr/local/bin:/usr/bin:/bin" },
    windowsHide: true,
  });
  if (result.status !== 0 || typeof result.stdout !== "string" || result.stdout.trim() !== "pty-preflight-ok") throw new ExecutorError("pty_native_helper_unavailable", describePreflightFailure(result, nodeExecutable));
}
/** The keeper logs this as its startup failure: the helper's own
 * `pty_native_helper_*: <what to fix>` line, else how the helper's run ended.
 * Never any other output of the Node process. */
export function describePreflightFailure(result: Pick<SpawnSyncReturns<string>, "status" | "signal" | "stderr" | "error">, node: string): string {
  const reason = typeof result.stderr === "string" ? result.stderr.split("\n").find((line) => line.startsWith("pty_native_helper_")) : undefined;
  if (reason) return reason;
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return `pty_native_helper_unavailable: Node.js was not found ${/[\\/]/.test(node) ? `at ${node}` : "on PATH"}; install Node.js`;
  if (code === "ETIMEDOUT") return `pty_native_helper_unavailable: the helper did not answer within ${windows ? 15 : 5} s`;
  if (result.error) return `pty_native_helper_unavailable: ${node} could not start (${code ?? result.error.message})`;
  return `pty_native_helper_unavailable: the helper ${result.signal ? `was stopped by ${result.signal}` : `exited with code ${result.status}`}`;
}
/** Node native FD keeper is a daemon child; replacing adapters cannot signal it.
 * On Windows the helper runs in the terminal's job (`windows-jobs.ts`): the
 * job host starts it there, hidden, and everything it starts (the pseudo
 * console's host, the shell and what the shell starts, node-pty's own
 * console-list helper) is in that job too. */
export class PtySession {
  pid = 0;
  /** The helper process that owns the terminal, for tests that end it the way a stop signal would. */
  get helperPid() {
    return this.child.pid ?? 0;
  }
  /** The run's process: the shell on macOS and Linux, whose process group a
   * stop signals; on Windows the job host, whose process group the helper
   * shares (`terminateRunJob`'s `hostPid`). */
  get runPid() {
    return windows ? (this.child.pid ?? 0) : this.pid;
  }
  private sequence = 0;
  private readonly pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
  private readonly child: ChildProcessWithoutNullStreams;
  private onDataCallback?: (data: Buffer) => void;
  private onExitCallback?: (event: { exitCode: number; signal: number }) => void;
  private readonly buffered: Buffer[] = [];
  private exit?: { exitCode: number; signal: number };
  readonly ready: Promise<void>;
  constructor(input: { argv: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; job?: string; verbatim?: true }) {
    const { job, ...start } = input;
    if (windows && !job) throw new ExecutorError("pty_helper_failed", "A terminal on Windows runs in a job of its own");
    // On Windows the job host joins the terminal's job and starts the helper
    // hidden, with these pipes; it is detached, as a command's is: no console
    // of its own and a process group apart from the keeper's.
    this.child = windows
      ? spawn(process.execPath, [JOB_HOST_ENTRYPOINT, jobHostArgument(job!, [nodeExecutable, ptyHost])], { env: hostEnvironment(), stdio: "pipe", detached: true, windowsHide: true })
      : spawn(nodeExecutable, [ptyHost], {
          env: hostEnvironment(),
          stdio: "pipe",
        });
    this.ready = new Promise<void>((resolve, reject) => {
      // Windows starts two programs before the shell (the job host and Node)
      // and may scan each on its first start.
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        reject(new ExecutorError("pty_start_timeout"));
      }, windows ? 15_000 : 5000);
      let buffer = "";
      const fail = () => {
        clearTimeout(timer);
        reject(new ExecutorError("pty_helper_failed"));
        for (const pending of this.pending.values()) pending.reject(new ExecutorError("pty_helper_failed"));
        this.pending.clear();
        this.deliverExit({ exitCode: -1, signal: 0 });
      };
      this.child.on("error", fail);
      this.child.stdin.on("error", fail);
      this.child.stdout.setEncoding("utf8");
      this.child.stdout.on("data", (data: string) => {
        buffer += data;
        if (buffer.length > 1024 * 1024) {
          this.child.kill("SIGKILL");
          fail();
          return;
        }
        while (buffer.includes("\n")) {
          const n = buffer.indexOf("\n");
          const event = JSON.parse(buffer.slice(0, n)) as PtyEvent;
          buffer = buffer.slice(n + 1);
          if (event.event === "ready") {
            this.pid = event.pid!;
            clearTimeout(timer);
            resolve();
          } else if (event.event === "data") {
            const bytes = Buffer.from(event.data!, "base64");
            if (this.onDataCallback) this.onDataCallback(bytes);
            else this.buffered.push(bytes);
          } else if (event.event === "exit") this.deliverExit({ exitCode: event.exitCode!, signal: event.signal ?? 0 });
          else if (event.event === "ack") {
            this.pending.get(event.id!)?.resolve();
            this.pending.delete(event.id!);
          } else if (event.event === "action-error") {
            this.pending.get(event.id!)?.reject(new ExecutorError("pty_write_unknown"));
            this.pending.delete(event.id!);
          } else fail();
        }
      });
      this.child.once("close", () => {
        if (!this.exit) fail();
      });
      this.child.stdin.write(JSON.stringify({ method: "start", ...start }) + "\n");
    });
  }
  private deliverExit(event: { exitCode: number; signal: number }): void {
    if (this.exit) return;
    this.exit = event;
    this.onExitCallback?.(event);
  }
  onData(callback: (data: Buffer) => void): void {
    this.onDataCallback = callback;
    for (const data of this.buffered.splice(0)) callback(data);
  }
  onExit(callback: (event: { exitCode: number; signal: number }) => void): void {
    this.onExitCallback = callback;
    if (this.exit) callback(this.exit);
  }
  private request(message: object): Promise<void> {
    if (this.exit) return Promise.reject(new ExecutorError("pty_exited"));
    const id = ++this.sequence;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ExecutorError("pty_write_unknown"));
      }, 2000);
      this.pending.set(id, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(JSON.stringify({ id, ...message }) + "\n");
    });
  }
  write(data: string) {
    return this.request({ method: "write", data });
  }
  resize(cols: number, rows: number) {
    return this.request({ method: "resize", cols, rows });
  }
  /** Stops reading what the terminal prints, so that its programs wait, and
   * reads it again. Input reaches it meanwhile. */
  pause(): void {
    this.tell({ method: "pause" });
  }
  resume(): void {
    this.tell({ method: "resume" });
  }
  /** A message the helper answers nothing to. False when it is gone. */
  private tell(message: object): boolean {
    if (this.exit || this.child.exitCode !== null || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  }
  /** Hangs the terminal up, as closing its window does: on Windows the helper
   * closes the pseudo console, whose programs get CTRL_CLOSE_EVENT, as a
   * POSIX terminal's get SIGHUP. False when the helper is gone. */
  hangup(): boolean {
    return this.tell({ method: "hangup" });
  }
  kill(signal = "SIGTERM") {
    // Windows has no signals: its terminals are hung up through the helper.
    if (windows) {
      this.hangup();
      return;
    }
    if (!Number.isSafeInteger(this.pid) || this.pid <= 1 || this.exit) return;
    try {
      process.kill(-this.pid, signal as NodeJS.Signals);
    } catch {
      /* Exit race; cleanup separately verifies group. */
    }
  }
}
