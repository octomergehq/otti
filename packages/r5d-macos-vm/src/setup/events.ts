/** The steps `setup` reports, in order. The desktop app shows one row per step. */
export const SETUP_STEPS = [
  "check",
  "download",
  "install",
  "first-boot",
  "account",
  "start",
  "system",
  "tools",
  "permissions",
  "sign-in",
  "worker",
] as const;

export type SetupStep = (typeof SETUP_STEPS)[number];
export type StepState = "running" | "done" | "skipped" | "failed";

/** What each step is called where a person reads it. */
export const STEP_TITLES: Record<SetupStep, string> = {
  check: "Check this Mac",
  download: "Download macOS",
  install: "Install macOS",
  "first-boot": "Start macOS for the first time",
  account: "Create the account",
  start: "Start the VM",
  system: "Prepare macOS",
  tools: "Install the tools",
  permissions: "Check the privacy permissions",
  "sign-in": "Sign the worker in",
  worker: "Start the worker",
};

export type SignInRequest = { userCode: string; verificationUri: string; verificationUriComplete: string; expiresAt?: string };

type Output = { write: (value: string | Uint8Array) => unknown };

/** `setup`'s output: with --json one JSON object per line (the events below), else lines for a person.
 *
 * - `{"event":"step","step":"download","state":"running","title":"Download macOS","message":"…","fraction":0.42}`:
 *   a step starts, progresses (`fraction` from 0 to 1 when it is known), ends (`done`), isn't needed (`skipped`) or
 *   fails (`failed`, then an `error` event).
 * - `{"event":"sign-in","userCode":"…","verificationUri":"…","verificationUriComplete":"…","expiresAt":"…"}`: the
 *   worker's sign-in waits for approval of this code (the desktop app approves it; else open the URL).
 * - `{"event":"output","step":"tools","line":"…"}`: a line a command in the VM printed.
 * - `{"event":"warning","message":"…"}`, `{"event":"result","ok":true,…}`, `{"event":"error","ok":false,"step":…}`. An error a
 *   program may act on has a `code`: `vm_not_made_by_setup` for a VM that setup didn't make (it needs --adopt).
 *
 * Every event carries `vm`. */
export class SetupReporter {
  private progressLine = false;
  private readonly terminal: boolean;
  /** The whole percent last reported for a running step, so that progress is reported once per percent. */
  private readonly reportedPercent = new Map<SetupStep, string>();

  constructor(
    private readonly vm: string,
    private readonly json: boolean,
    private readonly out: Output,
    terminal?: boolean,
  ) {
    this.terminal = terminal ?? !!(process.stdout as { isTTY?: boolean }).isTTY;
  }

  step(step: SetupStep, state: StepState, message?: string, fraction?: number): void {
    if (state === "running" && fraction !== undefined) {
      const key = `${message ?? ""}:${Math.floor(Math.max(0, Math.min(1, fraction)) * 100)}`;
      if (this.reportedPercent.get(step) === key) return;
      this.reportedPercent.set(step, key);
    } else {
      this.reportedPercent.delete(step);
    }
    if (this.json) {
      this.emit({ event: "step", step, state, title: STEP_TITLES[step], ...(message ? { message } : {}), ...(fraction !== undefined ? { fraction } : {}) });
      return;
    }
    const text = message ?? STEP_TITLES[step];
    if (state === "running" && fraction !== undefined && fraction < 1) {
      const percent = `${Math.floor(Math.max(0, Math.min(1, fraction)) * 100)}%`;
      if (this.terminal) {
        this.write(`\r\u001b[2K… ${text} ${percent}`);
        this.progressLine = true;
      }
      return;
    }
    const mark = state === "done" ? "✓" : state === "skipped" ? "–" : state === "failed" ? "✗" : "…";
    this.line(`${mark} ${state === "skipped" ? `${STEP_TITLES[step]}: ${message ?? "already done"}` : text}`);
  }

  signIn(request: SignInRequest): void {
    if (this.json) {
      this.emit({ event: "sign-in", ...request });
      return;
    }
    const border = "─".repeat(request.userCode.length + 4);
    this.line(
      `  Approve the worker's sign-in with Full access: open ${request.verificationUriComplete}\n` +
        `  or open ${request.verificationUri} and enter this code:\n  ┌${border}┐\n  │  ${request.userCode}  │\n  └${border}┘`,
    );
  }

  output(step: SetupStep, line: string): void {
    if (this.json) this.emit({ event: "output", step, line });
  }

  warning(message: string): void {
    if (this.json) this.emit({ event: "warning", message });
    else this.line(`! ${message}`);
  }

  result(fields: Record<string, unknown>): void {
    if (this.json) this.emit({ event: "result", ok: true, ...fields });
  }

  error(step: SetupStep | null, message: string, code?: string): void {
    if (this.json) this.emit({ event: "error", ok: false, ...(step ? { step } : {}), ...(code ? { code } : {}), message });
    else this.line(`✗ ${message}`);
  }

  info(message: string): void {
    if (!this.json) this.line(`  ${message}`);
  }

  private emit(value: Record<string, unknown>): void {
    this.out.write(`${JSON.stringify({ ...value, vm: this.vm })}\n`);
  }

  private line(text: string): void {
    this.write(`${this.progressLine ? "\r\u001b[2K" : ""}${text}\n`);
    this.progressLine = false;
  }

  private write(text: string): void {
    this.out.write(text);
  }
}
