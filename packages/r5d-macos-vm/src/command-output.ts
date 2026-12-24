import type { CommandNames } from "@ricsam/r5d-api/command-names";
import { withCommandNames } from "@ricsam/r5d-api/command-names";
import type { NativeEvent } from "./setup/native";

type Output = { write: (value: string | Uint8Array) => unknown };

/** A command that failed, with what its `error` event says: a `code` a program may act on, and more fields. */
export class CommandFailure extends Error {
  override name = "CommandFailure";
  constructor(
    message: string,
    readonly code: string,
    readonly fields: Record<string, unknown> = {},
  ) {
    super(message);
  }

  /** The failure an `error` event of the native runner describes. */
  static of(event: NativeEvent | null, message: string): CommandFailure {
    return new CommandFailure(
      typeof event?.message === "string" ? event.message : message,
      typeof event?.code === "string" ? event.code : "runtime_failed",
    );
  }
}

/** What a command about one VM prints, as the native runner's commands do: with --json one event per line, its error
 * event on standard error; else lines for a person. */
export class CommandOutput {
  constructor(
    private readonly vm: string,
    private readonly json: boolean,
    private readonly names: CommandNames,
    private readonly out: Output = process.stdout,
    private readonly err: Output = process.stderr,
  ) {}

  /** What the command does meanwhile. */
  state(state: string, message: string, fields: Record<string, unknown> = {}): void {
    if (this.json) this.event({ event: "state", vm: this.vm, state, message: this.named(message), ...fields });
    else this.out.write(`${this.named(message)}\n`);
  }

  /** Passes an event of the VM's window on. */
  pass(event: NativeEvent): void {
    if (this.json) this.event(event);
    else if (typeof event.message === "string") this.out.write(`${event.message}\n`);
  }

  result(message: string, fields: Record<string, unknown>): number {
    if (this.json) this.event({ event: "result", ok: true, vm: this.vm, ...fields });
    else this.out.write(`${this.named(message)}\n`);
    return 0;
  }

  /** Prints a failure and returns the command's exit code. */
  failure(error: unknown): number {
    const failure = error instanceof CommandFailure ? error : null;
    const message = this.named(error instanceof Error ? error.message : String(error));
    if (this.json) {
      this.err.write(`${JSON.stringify({ event: "error", ok: false, ...(this.vm ? { vm: this.vm } : {}), code: failure?.code ?? "runtime_failed", message, ...failure?.fields })}\n`);
    } else {
      this.err.write(`${this.names.macosVm}: ${message}\n`);
    }
    return failure?.code === "usage" ? 2 : 1;
  }

  private named(message: string): string {
    return withCommandNames(message, this.names);
  }

  private event(event: Record<string, unknown>): void {
    this.out.write(`${JSON.stringify(event)}\n`);
  }
}
