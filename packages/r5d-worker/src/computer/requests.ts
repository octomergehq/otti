/**
 * The computers this worker reaches, for the agents of its account: what it
 * reports, and its answers to the server's requests
 * (`@ricsam/r5d-api/computer`).
 *
 * An `act` runs once. Its delivery is a row of the relay ledger, which is on
 * the disk before the first step, and before each step that row takes what ran
 * so far: a worker that was stopped, or whose machine went down, finds the row
 * after its start and answers from it (`interrupted`) instead of running the
 * steps again. What the row says of the last ones can be lost with the
 * machine's power, so an interrupted act always says that more may have been
 * done.
 */
import { createHash } from "node:crypto";
import {
  COMPUTER_LIMITS,
  COMPUTER_WITH_USER,
  ComputerActReceipt,
  computerImageSize,
  ComputerRequest,
  type ComputerActCommand,
  type ComputerLookAnswer,
  type ComputerLookCommand,
  type WorkerComputer,
} from "@ricsam/r5d-api/computer";
import { WorkspaceError } from "../runtime/workspace/contracts";
import { ComputerLostError, ComputerRefusedError, type ComputerDone } from "./connection";
import { ComputerLink } from "./link";
import { ComputerScreens } from "./screens";
import { runSteps } from "./steps";
import { labelsOf } from "./words";

/** How the screen comes to rest before a look: after steps, whose effect may take a moment to begin, and on its own. */
const AFTER_STEPS = { quietMilliseconds: 350, timeoutMilliseconds: 4_000 };
const ON_ITS_OWN = { quietMilliseconds: 150, timeoutMilliseconds: 1_500 };
/** How long a look waits for the last step to change something on the screen. */
const REACTS_MS = 500;
/** How long a request waits for a window whose connection was just lost. */
const BACK_MS = 5_000;
/** Cancelled acts that never began, remembered so that a late delivery doesn't run. */
const CANCELLED_KEPT = 200;

export class WorkerComputers {
  /** The user's own watching and use of the screen, during which agents are held off. */
  readonly screens: ComputerScreens;
  private readonly link: ComputerLink;
  private readonly acts = new Map<string, { cancelled: boolean }>();
  private readonly cancelled = new Set<string>();
  private stopping = false;
  /** One act or look at a time: the screen is one. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      label: string;
      userId: string;
      log(line: string): void;
      /** Saves a file in a conversation's artifacts folder on this worker. */
      saveArtifact(sessionId: string, filename: string, bytes: Buffer): Promise<void>;
    },
  ) {
    this.screens = new ComputerScreens({ computer: options.label, program: () => this.link.program, agentsIdle: () => this.turn, log: options.log });
    this.link = new ComputerLink(options.log, (events) => this.screens.agentSends(events));
  }

  start(): void {
    this.link.start();
  }
  /** Lets no further step start: the worker is about to stop, and what runs ends after its current step. Whoever watches
   * is told, and connects again once it is back. */
  stop(): void {
    this.stopping = true;
    this.screens.close();
  }
  async close(): Promise<void> {
    this.stop();
    await this.link.close();
  }

  /** The computers whose window answers now. A VM's is named after its worker. */
  reported(): WorkerComputer[] {
    const computer = this.link.computer;
    return computer && !this.stopping ? [{ name: this.options.label, kind: "macos-vm", screen: computer.screen, password: computer.password, protocol: computer.protocol }] : [];
  }

  /** Runs an `act`. `journal` keeps what ran so far where a start after a crash finds it. A refusal ran nothing. */
  async act(raw: unknown, journal: (receipt: ComputerActReceipt) => void): Promise<ComputerActReceipt> {
    const command = this.command(raw);
    if (command.method !== "act") throw new WorkspaceError("invalid_request", "Not steps for a computer", true);
    const state = { cancelled: this.cancelled.delete(command.id) };
    this.acts.set(command.id, state);
    try {
      return await this.inTurn(async () => {
        await this.answering(command);
        return runSteps(command, { link: this.link, log: this.options.log, journal, halted: () => (state.cancelled ? "cancelled" : this.stopping ? "worker_stopped" : this.screens.held ? "user_took_over" : null) });
      });
    } finally {
      this.acts.delete(command.id);
    }
  }

  /** The receipt of an act that a stop of this worker interrupted, from what `journal` kept. */
  interrupted(raw: unknown, kept: unknown): ComputerActReceipt {
    const command = this.command(raw), receipt = ComputerActReceipt.safeParse(kept);
    if (!receipt.success || command.method !== "act") return { computer: command.computerName, ran: 0, failed: { step: 1, code: "worker_stopped", partial: true } };
    return { ...receipt.data, failed: { step: Math.min(receipt.data.ran + 1, COMPUTER_LIMITS.steps), code: "worker_stopped", partial: true } };
  }

  /** Answers a `look` or a `cancel`. */
  async answer(raw: unknown): Promise<unknown> {
    const command = this.command(raw);
    if (command.method === "cancel") {
      const act = this.acts.get(command.act);
      if (act) act.cancelled = true;
      else {
        this.cancelled.add(command.act);
        if (this.cancelled.size > CANCELLED_KEPT) this.cancelled.delete(this.cancelled.values().next().value!);
      }
      return { cancelled: act !== undefined };
    }
    if (command.method !== "look") throw new WorkspaceError("invalid_request", "Steps need a receipt", true);
    return this.inTurn(() => this.look(command, command.sessionId));
  }

  private command(raw: unknown) {
    const request = ComputerRequest.safeParse(raw);
    if (!request.success || request.data.userId !== this.options.userId) throw new WorkspaceError("invalid_request", "Invalid computer request", true);
    const { command, sessionId } = request.data;
    return { ...command, sessionId, computerName: "computer" in command ? command.computer : this.options.label };
  }
  private inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.turn.then(task);
    this.turn = result.catch(() => undefined);
    return result;
  }
  /** Refuses a request for a computer that isn't this one, or whose window doesn't answer. */
  private async answering(command: ComputerActCommand | ComputerLookCommand): Promise<void> {
    if (command.computer !== this.options.label) throw new WorkspaceError("computer_unknown", `This worker reaches no computer named ${command.computer}`, true);
    await this.screens.finished();
    if (this.screens.held) throw userHasScreen();
    await this.link.back(BACK_MS);
    if (!this.link.computer) throw new WorkspaceError("computer_unavailable", "The computer's window doesn't answer", true);
  }

  private async look(command: ComputerLookCommand, sessionId: string): Promise<ComputerLookAnswer> {
    await this.answering(command);
    try {
      return await this.seen(command, sessionId);
    } catch (error) {
      if (error instanceof ComputerLostError) throw new WorkspaceError("computer_unavailable", `The computer's window stopped answering (${error.message})`, true);
      if (error instanceof ComputerRefusedError) throw new WorkspaceError("computer_look_failed", error.message || "The computer's window couldn't show its screen", true);
      throw error;
    }
  }
  private async seen(command: ComputerLookCommand, sessionId: string): Promise<ComputerLookAnswer> {
    let done: ComputerDone, asked = this.link.computer!.screen;
    for (let attempt = 1; ; attempt += 1) {
      const size = computerImageSize(asked);
      done = await this.link.kvm({
        ...(attempt === 1 && command.settle ? this.link.reaction(REACTS_MS) : {}),
        settle: command.settle ? AFTER_STEPS : ON_ITS_OWN,
        ...(command.text ? { text: { words: true as const } } : {}),
        ...(command.image ? { image: { format: "png" as const, maxWidth: size.width, maxHeight: size.height } } : {}),
      });
      // A screen that got another size meanwhile is shown again, at the size its picture should have.
      if (attempt > 1 || !command.image || (done.screen.width === asked.width && done.screen.height === asked.height)) break;
      asked = done.screen;
    }
    // Taken over meanwhile: what the user does there now isn't the agent's to see.
    if (this.screens.held) throw userHasScreen();
    const answer: ComputerLookAnswer = { computer: command.computer, screen: done.screen, ...(done.settled === undefined ? {} : { settled: done.settled }) };
    if (command.text) answer.lines = labelsOf(done.text ?? []).slice(0, COMPUTER_LIMITS.lines).map(({ text, x, y, width, height }) => ({ text, x, y, width, height }));
    if (command.image && done.image && done.bytes) {
      const bytes = done.bytes;
      answer.image = { mediaType: "image/png", width: done.image.width, height: done.image.height, sha256: createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64") };
      if (command.save) {
        const saved = await this.options.saveArtifact(sessionId, command.save, bytes).then(
          () => true,
          (error: unknown) => {
            this.options.log(`computer: a screenshot could not be saved in its conversation's artifacts: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
            return false;
          },
        );
        answer.image.saved = saved;
      }
    }
    return answer;
  }
}
const userHasScreen = () => new WorkspaceError(COMPUTER_WITH_USER, "The user has taken over the computer's screen", true);
