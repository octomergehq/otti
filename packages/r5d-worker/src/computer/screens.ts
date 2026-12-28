/**
 * The user's own watching and use of the computer this worker reaches, from
 * the web app (`@ricsam/r5d-api/computer-takeover-protocol`): the live picture
 * for each page that shows it, and the pointer and the keyboard for the one
 * whose user took it over.
 *
 * The computer has one pointer and one keyboard. While the user has them, the
 * agents' steps are held off (`held`): one that runs stops after its current
 * step, and none begins. When they give it back, what they typed last is done
 * first (`finished`).
 */
import { COMPUTER_MAX_VIEWERS, COMPUTER_TAKEOVER_CAPABILITY, ServerToWorkerScreenFrame, type WorkerToServerScreenFrame } from "@ricsam/r5d-api/computer-takeover-protocol";
import { startTakeoverChannel, type TakeoverChannel, type TakeoverChannelOptions } from "@ricsam/r5d-api/takeover-channel";
import type { InputEvent } from "./input";
import { ScreenHand } from "./screen-hand";
import { ScreenStream } from "./screen-stream";

/** The user gets the screen this long after they asked for it at the latest, whatever an agent's step still does: the
 * window does one request after the other. */
const AGENT_ENDS_MS = 5_000;
/** What the user typed last may take this long after they gave the screen back. */
const LAST_KEYS_MS = 5_000;
/** Between two places of a moving pointer that others are shown. */
const POINTER_MS = 30;

export type ComputerScreensOptions = {
  /** The computer's name. */
  computer: string;
  /** The program that reaches its window; throws while it isn't there. */
  program(): string;
  /** Resolves once no agent's step runs on it. */
  agentsIdle(): Promise<unknown>;
  log(line: string): void;
};

export class ComputerScreens {
  private channel: TakeoverChannel | null = null;
  private readonly streams = new Map<string, ScreenStream>();
  /** Who has the pointer and the keyboard. */
  private user: { streamId: string; hand: ScreenHand } | null = null;
  private finishing: Promise<unknown> = Promise.resolve();
  /** Where the pointer is, as far as anything here put it there. */
  private pointer: { x: number; y: number; pressed: boolean } | null = null;
  private showing: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: ComputerScreensOptions) {}

  /** Whether the user has the pointer and the keyboard, so that agents don't. */
  get held(): boolean {
    return this.user !== null;
  }
  /** Resolves once what the user did last is done, after they gave the screen back. */
  async finished(): Promise<void> {
    await this.finishing;
  }

  /** Opens the socket on which the server asks for the screen, once: called whenever it says that it does. */
  connect(channel: Pick<TakeoverChannelOptions, "url" | "credential" | "version" | "connect">): void {
    if (this.channel || this.closed) return;
    this.channel = startTakeoverChannel({
      ...channel,
      capabilities: [COMPUTER_TAKEOVER_CAPABILITY],
      handle: (frame) => this.handle(frame),
      lost: () => this.lost(),
      log: this.options.log,
      announcement: "computer: its screen can be watched and taken over in the web app",
    });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stream of this.streams.values()) this.text({ type: "stopped", streamId: stream.streamId, code: "worker_stopping", message: "Its worker is stopping." });
    this.lost();
    this.channel?.close("worker stopping");
  }

  /** What an agent's step sends to the window, for those who watch. */
  agentSends(events: readonly InputEvent[]): void {
    this.show(events, null);
  }

  private text(frame: WorkerToServerScreenFrame): void {
    this.channel?.text(frame);
  }
  /** The server's socket ended, and every viewer's with it. */
  private lost(): void {
    this.release();
    for (const stream of this.streams.values()) stream.stop();
    this.streams.clear();
  }

  private handle(received: unknown): void {
    const parsed = ServerToWorkerScreenFrame.safeParse(received);
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.type === "hello" || frame.type === "ping") return;
    if (frame.type === "start") {
      const { streamId } = frame;
      if (this.streams.has(streamId)) return;
      const refuse = (code: string, message: string) => this.text({ type: "stopped", streamId, code, message });
      if (frame.computer !== this.options.computer) return refuse("computer_unknown", `This worker reaches no computer named ${frame.computer}.`);
      if (this.streams.size >= COMPUTER_MAX_VIEWERS) return refuse("viewer_limit", `At most ${COMPUTER_MAX_VIEWERS} pages show one screen at a time.`);
      this.streams.set(streamId, new ScreenStream(streamId, frame.configuration, { text: (sent) => this.channel?.text(sent), binary: (bytes) => this.channel?.binary(bytes) ?? false }, this.options.log));
      if (this.pointer) this.text({ type: "pointer", streamId, ...this.pointer });
      return;
    }
    const stream = this.streams.get(frame.streamId);
    if (!stream) return;
    const hand = this.user?.streamId === stream.streamId ? this.user.hand : null;
    switch (frame.type) {
      case "configure":
        return stream.configure(frame.configuration);
      case "pause":
        return stream.pause();
      case "resume":
        return stream.resume();
      case "ack":
        return stream.acknowledge(frame.frame, frame.missed);
      case "control":
        if (frame.on) return void this.take(stream);
        return hand ? this.release() : undefined;
      case "input":
        return hand?.input(frame.event);
      case "password":
        return hand?.password();
      case "stop":
        if (hand) this.release();
        stream.stop();
        this.streams.delete(stream.streamId);
    }
  }

  /** Gives the user the pointer and the keyboard, once the step an agent is at is over. */
  private async take(stream: ScreenStream): Promise<void> {
    const { streamId } = stream;
    if (this.user?.streamId !== streamId) {
      this.release();
      let program: string;
      try {
        program = this.options.program();
      } catch {
        // Its state says that the window doesn't answer.
        return this.text({ type: "control", streamId, on: false });
      }
      const hand: ScreenHand = new ScreenHand({
        program,
        screen: () => stream.shown,
        notice: (code, message) => this.text({ type: "notice", streamId, code, ...(message ? { message: message.slice(0, 1_000) } : {}) }),
        passwordField: (passwordField) => {
          if (this.user?.hand === hand) stream.tell({ passwordField });
        },
        front: (front) => {
          if (this.user?.hand === hand) stream.tell({ front });
        },
        sends: (events) => this.show(events, streamId),
        log: this.options.log,
      });
      this.user = { streamId, hand };
      await Promise.race([Promise.all([this.finishing, this.options.agentsIdle()]), new Promise((resolve) => setTimeout(resolve, AGENT_ENDS_MS))]);
    }
    if (this.user?.streamId === streamId) this.text({ type: "control", streamId, on: true });
  }
  private release(): void {
    const user = this.user;
    this.user = null;
    if (!user) return;
    this.finishing = Promise.all([this.finishing, user.hand.finish(LAST_KEYS_MS)]);
    this.streams.get(user.streamId)?.tell({ passwordField: false, front: null });
  }

  /** Shows the pointer's way to everyone who watches but `except`, in the time it takes: the pictures don't show it. */
  private show(events: readonly InputEvent[], except: string | null): void {
    const last = events.findLastIndex((event) => event.type === "pointer");
    if (last < 0) return;
    const path = events.slice(0, last + 1);
    this.showing = this.showing.then(async () => {
      let told = 0;
      for (const event of path) {
        if (event.type === "wait") {
          if (this.streams.size) await new Promise((resolve) => setTimeout(resolve, event.milliseconds));
          continue;
        }
        if (event.type !== "pointer") continue;
        const pressed = event.buttons !== 0, now = Date.now();
        const passes = pressed === this.pointer?.pressed && now - told < POINTER_MS && event !== path.at(-1);
        this.pointer = { x: event.x, y: event.y, pressed };
        if (passes) continue;
        told = now;
        for (const stream of this.streams.values()) if (stream.showing && stream.streamId !== except) this.text({ type: "pointer", streamId: stream.streamId, ...this.pointer });
      }
    });
  }
}
