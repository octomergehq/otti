/**
 * The live picture of a computer's screen for one viewer: a page in the web
 * app that shows it.
 *
 * It has a connection to the computer's window of its own, since a request
 * that waits for the next picture holds up the ones after it. The window says
 * when it shows another picture, and only then one is encoded and sent. At
 * most TAKEOVER_FRAME_WINDOW travel unacknowledged, so a slow viewer gets
 * fewer pictures rather than late ones; one on a slow connection also gets
 * smaller ones. A picture of a change is quick; one that stays is sent again
 * as sharp as it gets, since a screen is mostly text.
 *
 * A picture the viewer still has is named instead of sent: a blinking text
 * cursor on a screen that stands still costs nothing then.
 */
import { createHash } from "node:crypto";
import type { ComputerScreen } from "@ricsam/r5d-api/computer";
import { COMPUTER_ALIVE_MS, type ComputerTakeoverConfiguration, type ComputerTakeoverState, type WorkerToServerScreenFrame } from "@ricsam/r5d-api/computer-takeover-protocol";
import { encodeTakeoverFrame, TAKEOVER_KEPT_FRAMES, TAKEOVER_MAX_FRAME_BYTES, TAKEOVER_STALL_MS, TakeoverFlow } from "@ricsam/r5d-api/takeover-protocol";
import type { TakeoverChannel } from "@ricsam/r5d-api/takeover-channel";
import { ComputerConnection, type ComputerDone } from "./connection";
import { findComputerProgram } from "./program";

const HELLO_TIMEOUT_MS = 15_000;
/** A window answers within milliseconds, also while an agent types: one that takes this long hangs. */
const ANSWER_TIMEOUT_MS = 8_000;
/** How long one request waits for another picture: a change of the viewer's settings waits as long. */
const STILL_MS = 400;
/** Between two pictures: 25 a second at most. */
const PICTURE_MS = 40;
/** What the pictures are like, from a good connection to a slow one: the quality of one that shows a change (relative to
 * what the viewer asked for) and of one that stays, how long the screen stands still before it is sent again as one that
 * stays, and the size of the quick ones. macOS's scale: text is easy to read from 30 on, and 70 looks like the screen. */
const LEVELS = [
  { quick: 1, stays: 70, afterMs: 700, scale: 1 },
  { quick: 0.75, stays: 60, afterMs: 1_000, scale: 1 },
  { quick: 0.55, stays: 50, afterMs: 1_500, scale: 0.7 },
] as const;
/** A picture's way to the viewer and back takes longer than this on a slow connection, and less than that on a good one. */
const SLOW_MS = 600;
const GOOD_MS = 200;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 5_000;

type Sent = { at: number; screen: ComputerScreen; image: boolean };

export class ScreenStream {
  /** The screen in the picture that the viewer shows: what its input is meant for. */
  shown: ComputerScreen | null = null;
  private connection: ComputerConnection | null = null;
  private readonly flow = new TakeoverFlow();
  private state: ComputerTakeoverState = { answers: false, password: false, passwordField: false };
  private started = false;
  private paused = false;
  private stopped = false;
  /** The connection was ended here, by a pause: that says nothing about the window. */
  private ended = false;
  private wake: (() => void) | null = null;
  private readonly alive: ReturnType<typeof setInterval>;
  /** Pictures on their way to the viewer. */
  private readonly sent = new Map<number, Sent>();
  /** The images the viewer keeps, the last one at the end. */
  private kept: { frame: number; digest: string }[] = [];
  private last = "";
  private lastAt = 0;
  /** Which of LEVELS the connection to the viewer has, since when, and how long pictures take on it. */
  private level = 0;
  private levelSince = Date.now();
  private takes = 0;
  /** The quality pictures stay under after one came out too large for the relay. */
  private cap = 95;

  constructor(
    readonly streamId: string,
    private configuration: ComputerTakeoverConfiguration,
    private readonly channel: Pick<TakeoverChannel, "text" | "binary">,
    private readonly log: (line: string) => void,
  ) {
    this.alive = setInterval(() => {
      if (this.started && !this.paused) this.text({ type: "state", streamId, state: this.state });
    }, COMPUTER_ALIVE_MS);
    this.alive.unref?.();
    void this.run().catch((error: unknown) => this.log(`computer: the live picture ended: ${error instanceof Error ? error.message : String(error)}`));
  }

  get showing(): boolean {
    return this.started && !this.paused;
  }
  configure(configuration: ComputerTakeoverConfiguration): void {
    this.configuration = configuration;
  }
  pause(): void {
    this.paused = true;
    if (!this.connection) return;
    this.ended = true;
    this.connection.end("the viewer paused");
  }
  resume(): void {
    this.paused = false;
    this.wake?.();
  }
  acknowledge(frame: number, missed = false): void {
    const sent = this.sent.get(frame);
    for (const earlier of this.sent.keys()) if (earlier <= frame) this.sent.delete(earlier);
    if (missed) {
      // The viewer doesn't have it, or not the one it names: the next is sent anew.
      this.kept = [];
      this.last = "";
    } else if (sent) {
      this.shown = sent.screen;
      if (sent.image) this.measure(Date.now() - sent.at);
    }
    this.flow.acknowledge(frame);
    this.wake?.();
  }
  /** Changes what the viewer shows around the picture. */
  tell(change: Partial<ComputerTakeoverState>): void {
    const before = JSON.stringify(this.state);
    this.state = { ...this.state, ...change };
    if (this.stopped) return;
    if (!this.started) {
      this.started = true;
      this.text({ type: "started", streamId: this.streamId, state: this.state });
    } else if (JSON.stringify(this.state) !== before) this.text({ type: "state", streamId: this.streamId, state: this.state });
  }
  stop(): void {
    this.stopped = true;
    clearInterval(this.alive);
    this.connection?.end("nobody watches any more");
    this.wake?.();
  }

  private text(frame: WorkerToServerScreenFrame): void {
    this.channel.text(frame);
  }
  /** Waits until something happens, or for this long. */
  private rest(ms?: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = null;
        resolve();
      };
      const timer = ms === undefined ? undefined : setTimeout(done, ms);
      this.wake = done;
    });
  }

  /** One connection to the window after another, until nobody watches. */
  private async run(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      if (this.paused) {
        await this.rest();
        continue;
      }
      const since = Date.now(), program = await findComputerProgram();
      this.ended = false;
      if (program && !this.stopped && !this.paused) await this.follow(program);
      if (this.stopped || this.paused || this.ended) continue;
      this.tell({ answers: false });
      failures = Date.now() - since > RETRY_MAX_MS ? 0 : failures + 1;
      await this.rest(Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures));
    }
  }

  /** Sends what the window shows for as long as the connection lasts. */
  private async follow(program: string): Promise<void> {
    const connection = new ComputerConnection(program);
    this.connection = connection;
    try {
      const { password } = await connection.hello(HELLO_TIMEOUT_MS);
      this.tell({ answers: true, password });
      /** The number of the picture the viewer has, with which settings, whether it is as sharp as it gets, and since when. */
      let picture: number | null = null, settings = this.configuration, sharp = false, since = 0;
      while (!this.stopped && !this.paused) {
        if (!this.flow.open()) {
          await this.rest(TAKEOVER_STALL_MS + 50);
          continue;
        }
        let stays = false;
        if (picture !== null && settings === this.configuration && this.last) {
          const now = await connection.kvm({ after: { picture, timeoutMilliseconds: STILL_MS } }, ANSWER_TIMEOUT_MS);
          stays = now.picture === picture;
          // Nothing new: at most the same once more, sharper.
          if (stays && settings === this.configuration && (sharp || Date.now() - since < LEVELS[this.level]!.afterMs)) continue;
        }
        const next = await this.picture(connection, stays);
        if (!next) continue;
        if (next.done.picture !== picture) since = Date.now();
        sharp = stays;
        settings = next.settings;
        picture = next.done.picture;
      }
    } catch {
      // The window ended the connection, or refused a picture, as while its display starts: a new connection finds out.
    } finally {
      if (this.connection === connection) this.connection = null;
      connection.end("the live picture ended");
    }
  }

  /** Has the window encode what it shows now, and sends it. */
  private async picture(connection: ComputerConnection, stays: boolean): Promise<{ done: ComputerDone; settings: ComputerTakeoverConfiguration } | null> {
    const settings = this.configuration, level = LEVELS[this.level]!, pause = this.lastAt + PICTURE_MS - Date.now();
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
    const quality = Math.max(20, Math.min(this.cap, stays ? Math.max(level.stays, settings.quality) : Math.round(settings.quality * level.quick)));
    const size = (pixels: number) => Math.max(160, Math.round(pixels * (stays ? 1 : level.scale)));
    const done = await connection.kvm({ image: { format: "jpeg", quality, maxWidth: size(settings.maxWidth), maxHeight: size(settings.maxHeight) } }, ANSWER_TIMEOUT_MS);
    if (this.stopped || this.paused) return null;
    const bytes = done.bytes!;
    if (bytes.length > TAKEOVER_MAX_FRAME_BYTES && quality > 20) {
      this.cap = Math.max(20, quality - 15);
      return null;
    }
    this.show(done, bytes);
    return { done, settings };
  }
  private show(done: ComputerDone, bytes: Uint8Array): void {
    const digest = createHash("sha1").update(bytes).digest("base64");
    // The very picture the viewer has: nothing to show.
    if (digest === this.last) return;
    const kept = this.kept.find((entry) => entry.digest === digest), frame = this.flow.next, { width, height } = done.screen;
    if (!this.channel.binary(encodeTakeoverFrame({ streamId: this.streamId, frame, width, height, ...(kept ? { same: kept.frame } : {}) }, kept ? new Uint8Array(0) : bytes))) return;
    this.flow.advance();
    this.last = digest;
    this.lastAt = Date.now();
    this.sent.set(frame, { at: this.lastAt, screen: { width, height }, image: !kept });
    if (kept) return;
    this.kept = [...this.kept.slice(-(TAKEOVER_KEPT_FRAMES - 1)), { frame, digest }];
  }

  /** Follows how long a picture takes to the viewer and back: a slow connection gets smaller ones. */
  private measure(ms: number): void {
    this.takes = this.takes ? this.takes * 0.6 + ms * 0.4 : ms;
    const since = Date.now() - this.levelSince;
    const next = this.takes > SLOW_MS && since > 1_500 ? this.level + 1 : this.takes < GOOD_MS && since > 5_000 ? this.level - 1 : this.level;
    if (next === this.level || next < 0 || next >= LEVELS.length) return;
    this.level = next;
    this.levelSince = Date.now();
    this.takes = 0;
  }
}
