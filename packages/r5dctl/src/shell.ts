import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import type { Readable, Writable } from "node:stream";
import { formatTerminalExit, terminalExitStatus as exitStatus, terminalSignal } from "@ricsam/r5d-api/terminal-exit";
import type { ShellName } from "@ricsam/r5d-api/client-identity";

type ShellInput = Readable & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => unknown };
type ShellOutput = Writable & { columns?: number; rows?: number; isTTY?: boolean };
export type RunR5dctlShellOptions = {
  baseUrl: string;
  credential: string;
  projectId: string;
  branchName: string;
  /** The conversation whose worker and checkout the shell uses. */
  sessionId?: string;
  /** The worker the shell runs on. An agent shell's credential names its own. */
  workerLabel?: string;
  command?: string;
  /** A PTY for the command even when r5dctl's input or output is not a terminal (`--tty`). */
  tty?: boolean;
  /** Bash, zsh or sh instead of the worker's default shell, or on a
   * native Windows remote pwsh, powershell or cmd. */
  shell?: ShellName;
  stdin?: ShellInput;
  stdout?: ShellOutput;
  stderr?: Writable;
  signalTarget?: Pick<NodeJS.EventEmitter, "on" | "off">;
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  /** Sent with every request: r5dctl's own version headers. */
  headers?: Record<string, string>;
};
const terminalSize = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) && value! > 0 ? Math.min(500, Math.max(1, Math.floor(value!))) : fallback;
type TerminalEvent =
  | { type: "output"; data: string; stream?: "stderr" }
  | { type: "exit"; exitCode: number | null; signal?: string | number | null; reason?: string | null };
type StopSignal = "SIGHUP" | "SIGTERM" | "SIGPIPE" | "SIGINT";

/** A terminal request the server refused, with its code. */
class TerminalRequestError extends Error {
  constructor(readonly code: string | undefined, message: string) {
    super(message);
    this.name = "TerminalRequestError";
  }
}
/** A retried request given up because r5dctl itself is stopping. */
class Interrupted extends Error {}
/** Refusals of an EOF, input or resize that raced the command's own exit: the
 * exit status decides, not them. */
const RACED_EXIT = new Set(["run_not_running", "stdin_closed"]);
/** Input with NUL (Ctrl-Space, Ctrl-@) that the worker cannot deliver yet:
 * refused before anything of it was sent, and the shell goes on. */
const NUL_INPUT_UNSUPPORTED = "nul_input_unsupported";
/** Answers that describe the worker or the server being away, never the
 * shell: a worker restarting into an update, a release switch, a web
 * deployment. The keeper keeps the shell meanwhile, so the same request is
 * repeated under its identity, as the Shell page does. */
const WORKER_AWAY = new Set([
  "selected_worker_unavailable",
  "personal_resource_disconnected",
  "personal_worker_initializing",
  "personal_worker_updating",
  "personal_worker_authority_rotating",
  "maintenance_paused",
]);
/** Those that say it isn't connected at all. */
const WORKER_DISCONNECTED = new Set(["selected_worker_unavailable", "personal_resource_disconnected"]);
/** How long such an outage, or the network, may last before r5dctl gives up. */
const OUTAGE_WINDOW_MS = 3 * 60_000;
/** A terminal's person is told once the worker hasn't answered for this many
 * seconds: its update only pauses a shell for a few. */
const AWAY_NOTICE_SECONDS = 10;
/** Longer than the server holds a request that waits for a worker's answer. An
 * attempt nobody answers ends then, as a lost network leaves one. */
const ATTEMPT_MS = 35_000;
/** How long leaving a shell whose worker is away tries to close it. */
const LEAVE_WINDOW_MS = 2_000;
/** A stopping r5dctl tries this long to close its shell; one it could not
 * close is hung up anyway, 10 minutes after r5dctl left. */
const CLOSE_WINDOW_MS = 10_000;
/** How long a command without a terminal waits for r5dctl's input to show
 * whether it has already ended (an agent's closed stdin, `</dev/null`), so
 * the command can start with its stdin closed. Input that is still
 * open shows nothing and costs this once; ended or arriving input answers at
 * once. */
const INPUT_SETTLE_MS = 100;
/** The most characters one input request carries; the API takes 100,000. */
const INPUT_CHUNK = 65_536;

/** The status `r5dctl shell` exits with: the command's own, or 128 + the
 * signal that ended it. A command the worker ended (a stop, a limit, a
 * hangup) never exits 0, whatever code the terminal reported. */
export function terminalExitStatus(event: { exitCode: number | null; signal?: unknown; reason?: unknown }): number {
  return exitStatus(event, constants.signals);
}

/** Input split into requests the API takes, never inside a surrogate pair. */
function inputChunks(data: string): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < data.length; ) {
    let end = Math.min(data.length, start + INPUT_CHUNK);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
    chunks.push(data.slice(start, end));
    start = end;
  }
  return chunks;
}
/** Keystrokes with each run of NUL (Ctrl-Space, Ctrl-@) apart: a
 * worker that cannot deliver NUL refuses the whole request it is in, and the
 * keys typed around it must still arrive. */
function nulApart(data: string): string[] {
  return data.split(/(\0+)/).filter((part) => part !== "");
}

/** Original CLI behavior, using durable HTTP PTY handles instead of process-owned WebSockets. */
export async function runR5dctlShell(options: RunR5dctlShellOptions): Promise<number> {
  const stdin = options.stdin ?? process.stdin,
    stdout = options.stdout ?? process.stdout,
    stderr = options.stderr ?? process.stderr;
  const signals: Pick<NodeJS.EventEmitter, "on" | "off"> = options.signalTarget ?? process;
  const interactive = options.command === undefined;
  if (interactive && !stdin.isTTY) throw new Error("Interactive shell requires a TTY. Use `shell -c <command>` for non-interactive use.");
  if (!options.credential) throw new Error("Authentication required. Run `r5dctl auth login` or provide a token or API key.");
  // A command gets a terminal when r5dctl runs in one, as `ssh -t` gives it
  // one: its input and output are both terminals, or `--tty` asks for it.
  // From a script, an agent or a pipe it runs without a PTY: its stdout
  // and stderr apart and exactly as it writes them, r5dctl's input its stdin.
  const askPty = interactive || options.tty === true || (stdin.isTTY === true && stdout.isTTY === true);
  const base = new URL(
    `/api/product/projects/${encodeURIComponent(options.projectId)}/branches/${encodeURIComponent(options.branchName)}/terminal`,
    options.baseUrl,
  );
  if (!["http:", "https:"].includes(base.protocol)) throw new Error("Unsupported base URL protocol");
  const endpoint = (query: Record<string, string> = {}) => {
    const target = new URL(base);
    if (options.workerLabel) target.searchParams.set("workerLabel", options.workerLabel);
    for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
    return target.toString();
  };
  const performFetch = options.fetch ?? fetch;
  let stoppedBy: StopSignal | undefined;
  /** The shell is over for r5dctl: what `interruptible` requests still wait
   * for is given up, so that nothing keeps the process alive. */
  const over = new AbortController();
  /** The seconds since the worker last answered, counted while this machine is
   * awake, the code of the last refusal since, and whether the person at the
   * terminal was told. */
  let quietSeconds = 0,
    awayCode: string | undefined,
    awayTold = false;
  /** One terminal request. A network failure, a server error or an answer
   * that the worker is away is repeated with the same body, whose identity
   * the server and the keeper deduplicate, for at most `windowMs`.
   * `interruptible` requests give up as soon as r5dctl is stopping. */
  async function request<T>(body?: unknown, query?: Record<string, string>, retry: { windowMs?: number; attemptMs?: number; interruptible?: boolean } = {}): Promise<T> {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const deadline = Date.now() + (retry.windowMs ?? OUTAGE_WINDOW_MS);
    const attemptMs = retry.attemptMs ?? (retry.interruptible ? ATTEMPT_MS : undefined);
    for (let attempt = 0; ; attempt++) {
      let problem: unknown, response: Response | undefined, answer = "";
      try {
        response = await performFetch(endpoint(query), {
          method: body === undefined ? "GET" : "POST",
          redirect: "error",
          headers: {
            ...options.headers,
            Authorization: `Bearer ${options.credential}`,
            "Content-Type": "application/json",
            ...(options.sessionId ? { "x-r5d-session-id": options.sessionId } : {}),
          },
          body: serialized,
          ...(attemptMs ? { signal: AbortSignal.any([AbortSignal.timeout(attemptMs), ...(retry.interruptible ? [over.signal] : [])]) } : {}),
        });
        answer = await response.text();
      } catch (error) {
        problem = error;
        response = undefined;
      }
      if (response && response.status >= 500) problem = new TerminalRequestError(undefined, `Terminal request failed (${response.status})`);
      else if (response) {
        const result = JSON.parse(answer);
        if (response.ok) {
          quietSeconds = 0;
          awayCode = undefined;
          if (awayTold) {
            awayTold = false;
            redraw();
          }
          return result as T;
        }
        const code = typeof result?.error === "string" ? result.error : undefined;
        problem = new TerminalRequestError(code, typeof result?.message === "string" ? result.message : code ?? `Terminal request failed (${response.status})`);
        if (!WORKER_AWAY.has(code ?? "")) throw problem;
        awayCode = code;
      }
      if (retry.interruptible && (stoppedBy || over.signal.aborted)) throw new Interrupted();
      if (Date.now() >= deadline) throw problem;
      await sleep(Math.min(2_000, 100 * (attempt + 1)), undefined, retry.interruptible ? { signal: over.signal } : undefined).catch(() => {});
    }
  }
  let ptyId: string | undefined,
    pending: Promise<unknown> = Promise.resolve(),
    failure: unknown,
    // Once the command has exited, input still queued is not sent.
    exited = false,
    raw = false;
  const priorRaw = stdin.isRaw ?? false;
  const send = (command: Record<string, unknown>, retry: { windowMs?: number; interruptible?: boolean } = { interruptible: true }) => {
    const body = { ...command, id: randomUUID(), ptyId };
    pending = pending
      .then(() => ((exited && command.method === "input") || (retry.interruptible && over.signal.aborted) ? undefined : request(body, undefined, retry)))
      .catch((error) => {
        // Input still waiting out an outage gives way to a stop's close.
        if (error instanceof Interrupted) return;
        // An EOF or resize sent while the command was exiting: its exit decides.
        if (error instanceof TerminalRequestError && RACED_EXIT.has(error.code ?? "")) return;
        // A keystroke the worker could not take: the person reads why
        // and the shell goes on, as after a key a terminal ignores. Piped
        // input stops r5dctl instead: its command would miss those bytes.
        if (error instanceof TerminalRequestError && error.code === NUL_INPUT_UNSUPPORTED && command.method === "input" && stdin.isTTY) {
          stderr.write(raw ? `\r\n${error.message}\r\n` : `${error.message}\n`);
          return;
        }
        failure ??= error;
      });
  };
  // r5dctl's input as the command's: text, then its end (`eof`), which closes
  // a command's stdin or sends a PTY its end-of-file character. What arrives
  // before the shell is open waits for it.
  const decoder = new StringDecoder("utf8");
  let inputSeen = false,
    inputEnded = false,
    early = "",
    earlyEnd = false;
  const forward = (data: string, eof: boolean) => {
    if (ptyId === undefined) {
      early += data;
      earlyEnd ||= eof;
      return;
    }
    if (exited || (!data && !eof)) return;
    const chunks = inputChunks(data);
    if (!chunks.length) chunks.push("");
    chunks.forEach((chunk, index) => send({ method: "input", data: chunk, ...(eof && index === chunks.length - 1 ? { eof: true } : {}) }));
  };
  let workerLabel: string | undefined;
  const tellAway = () => {
    if (++quietSeconds < AWAY_NOTICE_SECONDS || awayTold) return;
    awayTold = true;
    // Without a refusal that says so, it may as well be the network here, or the server that restarts.
    const what = WORKER_DISCONNECTED.has(awayCode ?? "") ? `${workerLabel ?? "The worker"} is disconnected. Waiting for it` : `No answer from ${workerLabel ?? "the worker"}. Waiting for one`;
    stderr.write(`\r\n${what} (Ctrl+C to leave).\r\n`);
  };
  /** That line went over the shell's own screen. Once the worker answers
   * again, a change of the size has a shell show its prompt and a program that
   * fills the screen draw it again. */
  const redraw = () => {
    const cols = terminalSize(stdout.columns, 80), rows = terminalSize(stdout.rows, 24);
    for (const size of [rows > 1 ? rows - 1 : rows + 1, rows]) send({ method: "resize", cols, rows: size });
  };
  /** Ctrl-C while the worker is away can't reach the shell: it leaves it. The
   * worker hangs a shell up by itself 10 minutes after r5dctl is gone. */
  const leave = () => {
    if (stoppedBy) return;
    stoppedBy = "SIGINT";
    over.abort();
    pending = request({ method: "close", id: randomUUID(), ptyId }, undefined, { windowMs: 0, attemptMs: LEAVE_WINDOW_MS }).catch(() => {});
  };
  const input = (chunk: string | Buffer) => {
    if (chunk.length) inputSeen = true;
    const data = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (awayTold && data.includes("\u0003")) return leave();
    // Keystrokes travel with NUL apart; piped input stays whole, since a
    // refusal of any of it ends r5dctl anyway.
    if (stdin.isTTY) for (const part of nulApart(data)) forward(part, false);
    else forward(data, false);
  };
  const inputEnd = () => {
    inputEnded = true;
    // An interactive shell ends with `exit`, not with the end of r5dctl's input.
    if (!interactive) forward(decoder.end(), true);
  };
  const resize = () => send({ method: "resize", cols: terminalSize(stdout.columns, 80), rows: terminalSize(stdout.rows, 24) });
  const interrupt = () => send({ method: "input", data: "\u0003" });
  // Ending r5dctl ends its shell, as ending ssh does: a stop signal, a hangup
  // (its terminal window closed) or a closed output. Ctrl-C stops a command
  // without a PTY the same way, since it has no terminal to interrupt it.
  const stop = (signal: StopSignal) => {
    if (stoppedBy) return;
    stoppedBy = signal;
    send({ method: "close" }, { windowMs: CLOSE_WINDOW_MS });
  };
  const terminate = () => stop("SIGTERM");
  const hangup = () => stop("SIGHUP");
  const stopInterrupted = () => stop("SIGINT");
  const outputLost = (error: NodeJS.ErrnoException) => stop(error.code === "EPIPE" ? "SIGPIPE" : "SIGHUP");
  let pty = askPty,
    watch: ReturnType<typeof setInterval> | undefined;
  try {
    // Input that is no terminal is read from the start: a command without a
    // PTY whose input has already ended then starts with its stdin closed,
    // and no EOF can cross its exit.
    if (!stdin.isTTY) {
      stdin.on("data", input);
      stdin.on("end", inputEnd);
      if (!askPty && !inputEnded && !inputSeen)
        await new Promise<void>((resolve) => {
          const settled = () => {
            clearTimeout(timer);
            stdin.off("data", settled);
            stdin.off("end", settled);
            resolve();
          };
          const timer = setTimeout(settled, INPUT_SETTLE_MS);
          stdin.on("data", settled);
          stdin.on("end", settled);
        });
    }
    const opened = await request<{ ptyId: string; workerLabel: string; pty?: boolean; stdinClosed?: boolean }>({
      method: "open",
      id: randomUUID(),
      cols: terminalSize(stdout.columns, 80),
      rows: terminalSize(stdout.rows, 24),
      ...(options.command === undefined ? {} : { command: options.command }),
      ...(options.shell ? { shell: options.shell } : {}),
      ...(askPty ? {} : { pty: false, ...(inputEnded && !inputSeen ? { stdin: "closed" } : {}) }),
    });
    if (!opened.ptyId) throw new Error("Terminal did not acknowledge its durable run identity");
    ptyId = opened.ptyId;
    workerLabel = opened.workerLabel || workerLabel;
    // What the worker opened: one that predates commands without a PTY opens
    // a PTY with its input open however it was asked.
    pty = opened.pty !== false;
    if (opened.stdinClosed === true) {
      stdin.off("data", input);
      stdin.off("end", inputEnd);
    } else {
      if (early || earlyEnd) forward(early, earlyEnd);
      if (pty && stdin.isTTY && stdin.setRawMode) {
        stdin.setRawMode(true);
        raw = true;
      }
      if (stdin.isTTY) {
        stdin.on("data", input);
        stdin.on("end", inputEnd);
      }
    }
    stdout.on("error", outputLost);
    if (pty) signals.on("SIGWINCH", resize);
    signals.on("SIGTERM", terminate);
    signals.on("SIGHUP", hangup);
    // In raw mode Ctrl-C reaches the PTY as input; without raw mode it is a
    // signal to r5dctl, which a PTY gets as Ctrl-C and a command without one
    // as a stop.
    if (!raw) signals.on("SIGINT", pty ? interrupt : stopInterrupted);
    if (raw) watch = setInterval(tellAway, 1_000);
    let cursor = 0,
      stderrCursor = 0;
    while (!stoppedBy) {
      if (failure) throw failure;
      let page: { events: TerminalEvent[]; nextCursor: number; nextStderrCursor?: number };
      try {
        page = await request(undefined, { ptyId, after: String(cursor), stderrAfter: String(stderrCursor) }, { interruptible: true });
      } catch (error) {
        if (error instanceof Interrupted) break;
        throw error;
      }
      const nextStderrCursor = page.nextStderrCursor ?? stderrCursor;
      if (!Number.isSafeInteger(page.nextCursor) || page.nextCursor < cursor || !Number.isSafeInteger(nextStderrCursor) || nextStderrCursor < stderrCursor)
        throw new Error("Invalid terminal output cursor");
      for (const event of page.events) {
        if (stoppedBy) break;
        if (event.type === "output") (event.stream === "stderr" ? stderr : stdout).write(event.data);
        else if (event.type === "exit") {
          exited = true;
          // Keep command stdout pipeable: an ending the worker or a signal
          // caused is explained on stderr, after a carriage return on a
          // terminal's screen.
          if (event.reason != null || terminalSignal(event.signal)) {
            const text = formatTerminalExit(event);
            stderr.write(pty && (stderr as { isTTY?: boolean }).isTTY ? `\r\n${text}\r\n` : `${text}\n`);
          }
          await pending;
          if (failure) throw failure;
          return terminalExitStatus(event);
        }
      }
      cursor = page.nextCursor;
      stderrCursor = nextStderrCursor;
      if (!stoppedBy) await new Promise((resolve) => setTimeout(resolve, options.pollIntervalMs ?? 150));
    }
    await pending;
    if (failure) throw failure;
    return 128 + constants.signals[stoppedBy!];
  } finally {
    clearInterval(watch);
    over.abort();
    stdin.off("data", input);
    stdin.off("end", inputEnd);
    // A flowing stdin keeps the process alive after the shell ended.
    stdin.pause();
    // A hung-up output may still report a late write failure; keep it handled.
    if (!stoppedBy) stdout.off("error", outputLost);
    signals.off("SIGWINCH", resize);
    signals.off("SIGTERM", terminate);
    signals.off("SIGHUP", hangup);
    signals.off("SIGINT", interrupt);
    signals.off("SIGINT", stopInterrupted);
    // A terminal that hung up may refuse its mode back.
    try {
      if (raw) stdin.setRawMode?.(priorRaw);
    } catch {
      /* Nothing left to restore. */
    }
  }
}
