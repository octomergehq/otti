/**
 * A script of macOS's own JavaScript that stays and answers questions: each is
 * a line of its input, and the answer a line of JSON. /usr/bin/osascript runs
 * it, which every Mac has. It takes 0.1 s to start and then a few milliseconds
 * for an answer, so it is one process for as long as the user has the screen.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { z } from "zod";
import { hostEnvironment } from "../runtime/host-environment";
import { lastLine } from "./program";

/** After it failed it is asked again no sooner than this. */
const AGAIN_MS = 30_000;

export class MacScript<Answer> {
  private child: ChildProcessWithoutNullStreams | null = null;
  /** Takes the answer to the question that was asked, or why there is none. */
  private answered: ((answer: string | Error) => void) | null = null;
  /** Questions wait for the one before them. */
  private tail: Promise<unknown> = Promise.resolve();
  private failedAt = Number.NEGATIVE_INFINITY;
  private complained = false;
  private closed = process.platform !== "darwin";

  /** `failed` is told once why there was no answer, when it first happens. */
  constructor(
    private readonly source: string,
    private readonly answer: z.ZodType<Answer>,
    private readonly timeoutMs: number,
    private readonly failed: (why: string) => void,
  ) {}

  /** The answer to a line, for which the script is started when it doesn't run; null when there is none. */
  ask(question = ""): Promise<Answer | null> {
    const answer = this.tail.then(async () => {
      if (this.closed || Date.now() - this.failedAt < AGAIN_MS) return null;
      try {
        return this.answer.parse(JSON.parse(await this.line(question)));
      } catch (error) {
        if (this.closed) return null;
        this.failedAt = Date.now();
        this.end();
        if (!this.complained) this.failed(error instanceof Error ? error.message.slice(0, 300) : String(error));
        this.complained = true;
        return null;
      }
    });
    this.tail = answer;
    return answer;
  }
  close(): void {
    this.closed = true;
    this.end();
  }

  private line(question: string): Promise<string> {
    const child = (this.child ??= this.start());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.answered?.(new Error(`no answer within ${this.timeoutMs / 1000} s`)), this.timeoutMs);
      this.answered = (answer) => {
        clearTimeout(timer);
        this.answered = null;
        if (typeof answer === "string") resolve(answer);
        else reject(answer);
      };
      child.stdin.write(`${question}\n`);
    });
  }
  private start(): ChildProcessWithoutNullStreams {
    const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", this.source], { stdio: ["pipe", "pipe", "pipe"], env: hostEnvironment() });
    let said = "";
    const ended = (why: string) => {
      if (this.child !== child) return;
      this.child = null;
      this.answered?.(new Error(why));
    };
    child.once("error", (error) => ended(error.message));
    child.once("close", () => ended(lastLine(said) || "it ended"));
    child.stdin.on("error", () => undefined);
    child.stderr.setEncoding("utf8").on("data", (text: string) => (said = (said + text).slice(-2_000)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child === child) this.answered?.(line);
    });
    return child;
  }
  private end(): void {
    const child = this.child;
    this.child = null;
    this.answered?.(new Error("it was ended"));
    child?.kill("SIGKILL");
  }
}
