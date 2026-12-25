/**
 * Keeps this worker connected to its computer's window, and knows whether the
 * window answers: only then is the computer reported.
 *
 * The connection ends when the VM is saved and resumed, when its window is
 * replaced, and when the program that carries it ends. Each time the program
 * is started again, at once after a connection that worked and with growing
 * pauses while it doesn't. While nothing else is asked, a small request every
 * `PING_MS` tells a window that hangs from one that has nothing to say.
 */
import { sharedFolder } from "./shared-folder";
import { ComputerConnection, ComputerLostError, type ComputerDone, type ComputerHello, type ComputerWork } from "./connection";
import { findComputerProgram } from "./program";
import { inputTimeout, type InputEvent } from "./input";

const HELLO_TIMEOUT_MS = 15_000;
/** Reading text takes a fraction of a second, but the first time after an update of macOS 40 s or more, while macOS
 * prepares its recognizer. */
const TEXT_TIMEOUT_MS = 90_000;
const PING_MS = 20_000;
/** The window does one request at a time, those of a command on the Mac too, so an answer may take a while. */
const PING_TIMEOUT_MS = 45_000;
const CHECK_MS = 5_000;
/** How often a VM without the program is looked at again: its shared folder may be mounted after the worker starts. */
const PROGRAM_CHECK_MS = 30_000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 30_000;
/** A connection that lasted this long worked. */
const WORKED_MS = 10_000;
const LOG_AGAIN_MS = 10 * 60_000;

export class ComputerLink {
  private connection: ComputerConnection | null = null;
  private hello: ComputerHello | null = null;
  private programFile: string | null = null;
  private answeredAt = 0;
  private closed = false;
  private stop!: () => void;
  private readonly stopped = new Promise<void>((resolve) => (this.stop = resolve));
  private running: Promise<void> | null = null;
  private logged: { why: string; at: number } | null = null;
  /** The picture on the screen after the last input, and when that was. */
  private touched: { picture: number; at: number } | null = null;

  constructor(
    private readonly log: (line: string) => void,
    /** Told what is sent to the window, as it is sent. */
    private readonly sends: (events: readonly InputEvent[]) => void,
  ) {}

  /** The computer, while its window answers. */
  get computer(): Pick<ComputerHello, "screen" | "password" | "protocol"> | null {
    return this.hello;
  }
  /** The program, whose other uses need no connection. */
  get program(): string {
    if (!this.programFile) throw new ComputerLostError("its program isn't there");
    return this.programFile;
  }

  /** Resolves once the window answers, or after this long: a connection that was lost usually comes back at once. */
  async back(limitMs: number): Promise<void> {
    for (const until = Date.now() + limitMs; !this.hello && this.programFile && !this.closed && Date.now() < until; ) await this.sleep(100);
  }

  /** Waits for the last input to change something on the screen, no longer than this after it: a program takes a moment
   * to react, and until then the screen looks at rest. */
  reaction(limitMs: number): Pick<ComputerWork, "after"> {
    const { touched } = this, left = touched ? touched.at + limitMs - Date.now() : 0;
    return touched && left > 0 ? { after: { picture: touched.picture, timeoutMilliseconds: left } } : {};
  }

  start(): void {
    sharedFolder.log = this.log;
    this.running ??= this.run().catch((error: unknown) => this.log(`computer: no screen for agents until the worker starts again: ${error instanceof Error ? error.message : String(error)}`));
  }
  async close(): Promise<void> {
    this.closed = true;
    this.stop();
    this.connection?.end("the worker stopped");
    await this.running;
  }

  /** Has the window do some work. Throws `ComputerLostError` when it doesn't answer, `ComputerRefusedError` when it
   * refuses. */
  async kvm(work: ComputerWork, limitMs = Number.POSITIVE_INFINITY): Promise<ComputerDone> {
    const connection = this.connection;
    if (!connection || !this.hello) throw new ComputerLostError("the window doesn't answer");
    const settle = work.settle?.timeoutMilliseconds ?? 0, after = work.after?.timeoutMilliseconds ?? 0;
    const timeout = inputTimeout(work.input ?? []) + settle + after + (work.text ? TEXT_TIMEOUT_MS : 0);
    if (work.input) this.sends(work.input);
    // A screen is in any language, and may hold several.
    const text = work.text ? { text: { ...work.text, languages: [] } } : {};
    const done = await connection.kvm({ ...work, ...text }, Math.max(1_000, Math.min(timeout, limitMs)));
    this.answeredAt = Date.now();
    if (this.connection === connection && this.hello) this.hello = { ...this.hello, screen: done.screen };
    if (work.input) this.touched = { picture: done.picture, at: this.answeredAt };
    return done;
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (!this.closed) {
      const program = await findComputerProgram();
      // This machine never has a computer of its own.
      if (program === undefined) return;
      this.programFile = program;
      if (program === null) {
        await this.pause(PROGRAM_CHECK_MS);
        continue;
      }
      const started = performance.now(), { why, ran } = await this.serve(program);
      if (this.closed) return;
      // It is there, but macOS doesn't run it: the folder it is in may have to be mounted anew.
      if (!ran && sharedFolder.holds(program) && (await sharedFolder.mountAnew(started))) continue;
      failures = performance.now() - started >= WORKED_MS ? 0 : failures + 1;
      if (this.logged?.why !== why || Date.now() - this.logged.at >= LOG_AGAIN_MS) {
        this.log(failures ? `computer: no screen for agents: ${why}; trying again` : `computer: the connection to the screen ended (${why}); connecting again`);
        this.logged = { why, at: Date.now() };
      }
      await this.pause(failures ? Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures) : RETRY_MIN_MS);
    }
  }
  /** One connection, from its start to its end: resolves with why it ended, and whether the program ran at all. */
  private async serve(program: string): Promise<{ why: string; ran: boolean }> {
    const connection = new ComputerConnection(program);
    this.connection = connection;
    try {
      const hello = await connection.hello(HELLO_TIMEOUT_MS);
      this.hello = hello;
      this.answeredAt = Date.now();
      if (sharedFolder.holds(program)) sharedFolder.works();
      this.log(`computer: agents can use this ${process.platform === "darwin" ? "VM's " : ""}screen (${hello.screen.width}×${hello.screen.height})`);
      this.logged = null;
      for (;;) {
        const ended = await Promise.race([connection.ended, this.sleep(CHECK_MS)]);
        if (typeof ended === "string") return { why: ended, ran: true };
        // Lost: the connection ends with why.
        if (Date.now() - this.answeredAt >= PING_MS) await this.kvm({}, PING_TIMEOUT_MS).catch(() => undefined);
      }
    } catch (error) {
      return { why: error instanceof Error && error.message ? error.message : "the window refused the connection", ran: connection.ran };
    } finally {
      this.hello = null;
      this.connection = null;
      this.touched = null;
      connection.end("the connection was given up");
    }
  }
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms).unref?.();
    });
  }
  private pause(ms: number): Promise<void> {
    return Promise.race([this.sleep(ms), this.stopped]);
  }
}
