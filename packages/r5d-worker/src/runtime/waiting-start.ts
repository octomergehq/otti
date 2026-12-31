import { DISK_BUSY_CODE, DISK_BUSY_MESSAGE, ExecutorError, START_DISK_WAIT_MS, type StopReason } from "./protocol";

/**
 * A command's start whose record waits for the disk, in the worker and then in its keeper. Nothing of it runs before the
 * disk has the record, so until then it can be taken back, and it waits for START_DISK_WAIT_MS at the longest. After that
 * nothing starts any more: whoever asked is told so for certain, instead of hearing nothing and finding later that the
 * command ran after all, maybe beside the one they sent in its place.
 */
export class WaitingStart<Reason extends string = string> {
  /** Why it was taken back. */
  taken: Reason | null = null;
  private gone = false;
  private wake: () => void = () => {};
  /** Takes it back, unless it went on already: then false. */
  takeBack(reason: Reason): boolean {
    if (this.gone) return false;
    this.taken ??= reason;
    this.wake();
    return true;
  }
  /** Whether it goes on, which one that was taken back doesn't. From here on it can't be taken back. */
  goOn(): boolean {
    if (this.taken !== null) return false;
    return (this.gone = true);
  }
  /** Resolves once the disk has its record (`durable`), or at once when it is taken back. Throws what the disk refused the
   * record for, or that it took too long. */
  async recorded(durable: Promise<void>): Promise<void> {
    durable.catch(() => {});
    if (this.taken !== null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = new Promise<void>((resolve, reject) => {
      this.wake = resolve;
      timer = setTimeout(() => reject(new ExecutorError(DISK_BUSY_CODE, DISK_BUSY_MESSAGE, true)), START_DISK_WAIT_MS);
    });
    try {
      await Promise.race([durable, ended]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Whether a keeper, or every generation of them, has no record of a run. A keeper has one before anything of it runs. */
export const runNotFound = (error: unknown): boolean => error instanceof ExecutorError && error.code === "run_not_found";

/** The refusal of a start that the worker's stop reached before it was handed to the keeper. The server keeps it for the
 * worker's next start instead of being told (`personal/client.ts`). */
export const START_LEFT_CODE = "start_left_for_next_start";
const startLeft = () => new ExecutorError(START_LEFT_CODE, "The worker was stopped before it started this command.", true);
const startStopped = () => new ExecutorError("reconciliation_required", "It was stopped before it began, so nothing ran.", true);

/**
 * A worker's starts on their way to its keeper: their record waits for the disk, or the keeper hasn't answered yet. It may
 * know nothing of the run then, which says nothing about it, so meanwhile nobody asks it: a list or a report leaves the
 * run out, and a request about it waits (`answered`). Only a stop doesn't.
 */
export class StartsUnderWay {
  private readonly starts = new Map<string, { wait: WaitingStart<StopReason>; answered: Promise<void> }>();
  private stopping = false;
  has(operationId: string): boolean {
    return this.starts.has(operationId);
  }
  get operationIds(): string[] {
    return [...this.starts.keys()];
  }
  async answered(operationId: string): Promise<void> {
    await this.starts.get(operationId)?.answered;
  }
  /**
   * Hands a start over (`send`) once the disk has its record: `record` makes it, unless it is there from before, and
   * resolves then. While nothing was sent, the start can be taken back: what `record` or the disk failed with, or a stop,
   * is thrown, for certain, after `undo` took the record back. `undo` learns whether the same start may come again.
   */
  async run<T>(operationId: string, steps: { record: () => Promise<void>; undo: (again: boolean) => void; send: () => Promise<T> }): Promise<T> {
    const wait = new WaitingStart<StopReason>(), { promise: answered, resolve } = Promise.withResolvers<void>(), start = { wait, answered };
    if (this.stopping) wait.takeBack("worker_stopped");
    this.starts.set(operationId, start);
    try {
      try {
        await wait.recorded(steps.record());
      } catch (error) {
        steps.undo(true);
        throw error;
      }
      if (!wait.goOn()) {
        const again = wait.taken === "worker_stopped";
        steps.undo(again);
        throw again ? startLeft() : startStopped();
      }
      return await steps.send();
    } finally {
      if (this.starts.get(operationId) === start) this.starts.delete(operationId);
      resolve();
    }
  }
  /** Stops a run that may be on its way: one that was not sent yet is taken back, and `stopped` is the answer. One that was
   * is stopped by its keeper (`send`), a second time once the start was answered if the keeper didn't know it before. */
  async cancel<T>(operationId: string, send: () => Promise<T>, stopped: T, reason: StopReason = "requested"): Promise<T> {
    const start = this.starts.get(operationId);
    if (!start) return send();
    if (start.wait.takeBack(reason)) {
      await start.answered;
      return stopped;
    }
    try {
      return await send();
    } catch (error) {
      if (!runNotFound(error)) throw error;
    }
    await start.answered;
    return send();
  }
  /** The worker stops: what was not handed over yet isn't any more. */
  stop(): void {
    this.stopping = true;
    for (const start of this.starts.values()) start.wait.takeBack("worker_stopped");
  }
}
