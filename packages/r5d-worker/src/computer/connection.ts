/**
 * One connection to a computer's window: the program (program.ts), run with
 * the window's protocol on its standard input and output.
 *
 * A request is one line of JSON, and so is its answer; an answer with `bytes`
 * is followed by that many raw bytes, a picture. Requests are answered in
 * order, so one is under way at a time. The window releases every key and
 * button when the connection ends, whatever ended it.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { z } from "zod";
import { ComputerScreen } from "@ricsam/r5d-api/computer";
import { hostEnvironment } from "../runtime/host-environment";
import type { InputEvent } from "./input";
import { lastLine } from "./program";
import type { ReadLine } from "./words";

/** The version of the window's protocol this worker speaks. */
export const COMPUTER_PROTOCOL = 1;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_PICTURE_BYTES = 64 * 1024 * 1024;

/** The window ended the connection, or stopped answering on it. What was sent last may have been done. */
export class ComputerLostError extends Error {
  override name = "ComputerLostError";
}
/** The window refused a request. Every code but `kvm_failed` means that nothing of its input was sent. */
export class ComputerRefusedError extends Error {
  override name = "ComputerRefusedError";
  constructor(
    readonly code: string,
    message: string,
    readonly screen?: ComputerScreen,
  ) {
    super(message);
  }
}

const Hello = z.object({ protocol: z.number().int(), vm: z.string().max(200).optional(), app: z.string().max(100).optional(), screen: ComputerScreen, password: z.boolean() });
export type ComputerHello = z.infer<typeof Hello>;

/** A `kvm` request: its parts are done in this order. */
export type ComputerWork = {
  /** Waits until the screen shows another picture than this one, at most this long. */
  after?: { picture: number; timeoutMilliseconds: number };
  /** The screen the input is for: refused, with nothing sent, when it has another size by now. */
  screen?: ComputerScreen;
  input?: InputEvent[];
  /** Waits until the picture stayed the same for `quietMilliseconds`, at most `timeoutMilliseconds`. */
  settle?: { quietMilliseconds: number; timeoutMilliseconds: number };
  /** The text on the screen, with the box of each word. It is read as English, or with an empty list of `languages` in
   * the language the recognizer tells. */
  text?: { words: true; languages?: string[] };
  image?: { format: "png" | "jpeg"; quality?: number; maxWidth: number; maxHeight: number };
};
const coordinate = z.number().transform((value) => Math.round(value));
const size = z.number().transform((value) => Math.max(0, Math.round(value)));
const Read = z.object({ text: z.string().transform((text) => text.slice(0, 2_000)), x: coordinate, y: coordinate, width: size, height: size });
const Done = z.object({
  screen: ComputerScreen,
  /** The number of the picture shown at the end: it changes whenever the picture does. */
  picture: z.number(),
  settled: z.boolean().optional(),
  text: z.array(Read.extend({ confidence: z.number().optional(), words: z.array(Read).optional() })).optional(),
  image: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
});
export type ComputerDone = Omit<z.infer<typeof Done>, "text"> & { text?: ReadLine[]; bytes: Buffer | null };

type Answer = { answer: Record<string, unknown>; bytes: Buffer | null };

export class ComputerConnection {
  /** Resolves with why, once the connection ended. */
  readonly ended: Promise<string>;
  private readonly child: ChildProcessWithoutNullStreams | null = null;
  private why: string | null = null;
  /** Whether the program ran: macOS may refuse to start it, or end it at once. */
  ran = true;
  /** Whether the window said anything yet. */
  private heard = false;
  private announceEnd!: (why: string) => void;
  /** Requests wait for the one before them. */
  private tail: Promise<unknown> = Promise.resolve();
  private waiting: { id: string; resolve(answer: Answer): void; reject(error: Error): void } | null = null;
  private count = 0;
  private said = "";
  /** The answer line that is arriving. */
  private line: Buffer[] = [];
  private lineBytes = 0;
  /** The picture that is arriving, after its answer's line. */
  private picture: { answer: Record<string, unknown>; bytes: Buffer; filled: number } | null = null;

  constructor(program: string) {
    this.ended = new Promise((resolve) => (this.announceEnd = resolve));
    try {
      this.child = spawn(program, ["guest-screen"], { stdio: ["pipe", "pipe", "pipe"], env: hostEnvironment(), windowsHide: true });
    } catch (error) {
      this.ran = false;
      this.end(error instanceof Error ? error.message : String(error));
      return;
    }
    this.child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => (this.said = `${this.said}${chunk.toString("utf8")}`.slice(-2_000)));
    this.child.stdin.on("error", () => undefined);
    this.child.once("error", (error) => {
      this.ran = this.child?.pid !== undefined;
      this.end(error.message);
    });
    this.child.once("close", (code, signal) => {
      if (this.why === null && signal && !this.heard) this.ran = false;
      this.end(lastLine(this.said) || (signal ? `its program was ended by ${signal}` : code ? `its program ended with status ${code}` : "the window closed it"));
    });
  }

  /** The first request of a connection. */
  async hello(timeoutMs: number): Promise<ComputerHello> {
    const { answer } = await this.request({ hello: { protocol: COMPUTER_PROTOCOL } }, timeoutMs);
    const hello = Hello.safeParse(answer);
    if (!hello.success) throw this.confused("the window greeted with something else than the protocol");
    return hello.data;
  }

  async kvm(work: ComputerWork, timeoutMs: number): Promise<ComputerDone> {
    const { answer, bytes } = await this.request({ kvm: work }, timeoutMs);
    const done = Done.safeParse(answer);
    if (!done.success || (work.image && (!done.data.image || !bytes))) throw this.confused("the window answered something else than the protocol");
    return { ...done.data, bytes };
  }

  /** Ends the connection: the window releases what is pressed. */
  end(why: string): void {
    if (this.why !== null) return;
    this.why = why;
    this.waiting?.reject(new ComputerLostError(why));
    this.waiting = null;
    this.picture = null;
    this.line = [];
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
      kill.unref?.();
      child.once("exit", () => clearTimeout(kill));
      child.kill("SIGTERM");
    }
    this.announceEnd(why);
  }
  private confused(why: string): ComputerLostError {
    this.end(why);
    return new ComputerLostError(why);
  }

  private request(body: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
    const answer = this.tail.then(
      () =>
        new Promise<Answer>((resolve, reject) => {
          if (this.why !== null || !this.child) return reject(new ComputerLostError(this.why ?? "it isn't connected"));
          const id = String((this.count += 1));
          const timer = setTimeout(() => this.end(`the window didn't answer within ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
          const settled = <T>(done: (value: T) => void) => (value: T) => {
            clearTimeout(timer);
            this.waiting = null;
            done(value);
          };
          this.waiting = { id, resolve: settled(resolve), reject: settled(reject) };
          this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
        }),
    );
    this.tail = answer.catch(() => undefined);
    return answer;
  }

  private receive(chunk: Buffer): void {
    this.heard = true;
    let rest = chunk;
    while (rest.length && this.why === null) {
      if (this.picture) {
        const taken = rest.copy(this.picture.bytes, this.picture.filled);
        this.picture.filled += taken;
        rest = rest.subarray(taken);
        if (this.picture.filled < this.picture.bytes.length) return;
        const { answer, bytes } = this.picture;
        this.picture = null;
        this.answered(answer, bytes);
        continue;
      }
      const end = rest.indexOf(10);
      this.line.push(end < 0 ? rest : rest.subarray(0, end));
      this.lineBytes += this.line.at(-1)!.length;
      if (this.lineBytes > MAX_LINE_BYTES) return this.end("the window answered a line that is too long");
      if (end < 0) return;
      rest = rest.subarray(end + 1);
      const text = Buffer.concat(this.line).toString("utf8");
      this.line = [];
      this.lineBytes = 0;
      if (!text.trim()) continue;
      let answer: Record<string, unknown> | null;
      try {
        answer = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
      } catch {
        answer = null;
      }
      const bytes = answer?.bytes ?? 0;
      if (!answer || !this.waiting || answer.id !== this.waiting.id || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_PICTURE_BYTES)
        return this.end("the window answered something else than the protocol");
      if (bytes) this.picture = { answer, bytes: Buffer.alloc(bytes), filled: 0 };
      else this.answered(answer, null);
    }
  }
  private answered(answer: Record<string, unknown>, bytes: Buffer | null): void {
    if (answer.ok === true) return this.waiting?.resolve({ answer, bytes });
    const screen = ComputerScreen.safeParse(answer.screen);
    this.waiting?.reject(new ComputerRefusedError(typeof answer.code === "string" ? answer.code.slice(0, 64) : "kvm_failed", typeof answer.message === "string" ? answer.message.slice(0, 1_000) : "", screen.success ? screen.data : undefined));
  }
}
