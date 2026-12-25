/**
 * Runs the steps of an `act`, in order, up to the first that fails.
 *
 * Between two steps the screen comes to rest, so that a step meets what the
 * one before it brought up. A step that names words looks for them for a few
 * seconds, since what a click opens takes a moment to show. What a step does
 * is one request to the window, or a few: when one fails, the window has
 * released the keys and buttons it held.
 */
import type { ComputerActCommand, ComputerActReceipt, ComputerPoint, ComputerScreen, ComputerStep, ComputerStepFailureCode, ComputerTextLine } from "@ricsam/r5d-api/computer";
import { COMPUTER_LIMITS } from "@ricsam/r5d-api/computer";
import { KEY_CODE, parseCombination, parseCombinations, namesCharacters, US_KEYBOARD, type Stroke } from "@ricsam/r5d-api/computer-keys";
import { ComputerLostError, ComputerRefusedError, type ComputerDone, type ComputerWork } from "./connection";
import { clickEvents, dragEvents, moveEvents, pressEvents, scrollEvents, strokeEvents, type InputEvent } from "./input";
import type { ComputerLink } from "./link";
import { beginPaste, loginInput, type LoginInput } from "./program";
import { closestTo, labelsOf, placesOf, showsWords, textAt, type Label } from "./words";

/** How the screen comes to rest between two steps, and how long the first of them may take to change something on it. */
const BETWEEN = { quietMilliseconds: 150, timeoutMilliseconds: 1_500 };
const REACTS_MS = 300;
/** How long a step looks for its words, and the password step for a password field. */
const APPEARS_MS = 3_000;
/** Text longer than this is pasted: a key takes 22 ms. */
const LONG_TEXT = 200;
/** Keys sent in one request: an act that is cancelled stops after it. */
const STROKES_AT_ONCE = 100;
const PRESSES_AT_ONCE = 10;
/** Parts of a short text that are pasted one by one, with the tabs and newlines between them pressed. */
const PASTED_PARTS = 10;
/** A program reads the clipboard in its own time after cmd+v: what was there comes back no sooner than this. */
const PASTE_TAKES_MS = 400;
/** The last request of an act may go on this long after its time. */
const OVERTIME_MS = 5_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const middleOf = (line: ComputerTextLine): ComputerPoint => ({ x: Math.max(0, Math.round(line.x + line.width / 2)), y: Math.max(0, Math.round(line.y + line.height / 2)) });
const lineOf = ({ text, x, y, width, height }: ComputerTextLine): ComputerTextLine => ({ text, x, y, width, height });

type Failed = NonNullable<ComputerActReceipt["failed"]>;
class StepFailure extends Error {
  override name = "StepFailure";
  constructor(readonly failed: Omit<Failed, "step" | "partial">) {
    super(failed.code);
  }
}
const failure = (code: ComputerStepFailureCode, more: Partial<Omit<Failed, "step" | "code">> = {}) => new StepFailure({ code, ...more });

export type ActContext = {
  link: ComputerLink;
  log(line: string): void;
  /** Told before each step what ran so far: a worker that is stopped now knows it after its start. */
  journal(receipt: ComputerActReceipt): void;
  /** Why no more may be done, or null. */
  halted(): "cancelled" | "worker_stopped" | null;
};

export async function runSteps(command: ComputerActCommand, context: ActContext): Promise<ComputerActReceipt> {
  return new Act(command, context).run();
}

class Act {
  private readonly receipt: ComputerActReceipt;
  private readonly deadline: number;
  /** Whether something of the current step was sent, or may have been. */
  private sent = false;
  constructor(
    private readonly command: ComputerActCommand,
    private readonly context: ActContext,
  ) {
    this.receipt = { computer: command.computer, ran: 0 };
    this.deadline = Date.now() + command.budgetMs;
  }

  async run(): Promise<ComputerActReceipt> {
    for (const [index, step] of this.command.steps.entries()) {
      const number = index + 1;
      this.sent = false;
      try {
        this.goOn();
        this.context.journal(this.receipt);
        // A step that points reads the screen itself, once it is at rest.
        if (index > 0 && step.action !== "wait" && !("at" in step || "words" in step)) await this.kvm(this.atRest());
        await this.step(step, number, index > 0);
      } catch (error) {
        return { ...this.receipt, failed: { step: number, ...this.describe(error), ...(this.sent ? { partial: true } : {}) } };
      }
      this.receipt.ran = number;
    }
    return this.receipt;
  }

  /** Throws why the act goes no further, when it doesn't. */
  private goOn(): void {
    const halted = this.context.halted();
    if (halted) throw failure(halted);
    if (Date.now() >= this.deadline) throw failure("out_of_time");
  }
  private describe(error: unknown): Omit<Failed, "step" | "partial"> {
    if (error instanceof StepFailure) return error.failed;
    if (error instanceof ComputerLostError) return { code: "computer_lost", message: error.message };
    if (error instanceof ComputerRefusedError) {
      if (error.code === "screen_changed") return { code: "screen_changed", ...(error.screen ? { screen: error.screen } : {}) };
      if (error.code === "no_password" || error.code === "keychain_locked") return { code: error.code, message: error.message };
      return { code: "computer_failed", message: error.message };
    }
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error);
    this.context.log(`computer: a step failed unexpectedly: ${message}`);
    return { code: "computer_failed", message };
  }

  private kvm(work: ComputerWork): Promise<ComputerDone> {
    return this.context.link.kvm(work, this.deadline + OVERTIME_MS - Date.now());
  }
  /** Waits for what the step before brought up, until it stands still. */
  private atRest(): Pick<ComputerWork, "after" | "settle"> {
    return { ...this.context.link.reaction(REACTS_MS), settle: BETWEEN };
  }
  /** Sends input; `screen` is the size of the screen its points are for. */
  private async input(events: InputEvent[], screen?: ComputerScreen): Promise<void> {
    try {
      await this.kvm({ ...(screen ? { screen } : {}), input: events });
      this.sent = true;
    } catch (error) {
      if (!(error instanceof ComputerRefusedError) || error.code === "kvm_failed") this.sent = true;
      throw error;
    }
  }

  private async step(step: ComputerStep, number: number, settle: boolean): Promise<void> {
    switch (step.action) {
      case "click":
      case "double_click":
      case "right_click": {
        if (step.at) await this.hits(step.at, number, settle);
        const { at, screen } = await this.point(step, number);
        return this.input(clickEvents(at, { button: step.action === "right_click" ? "right" : "left", count: step.action === "double_click" ? 2 : 1, hold: step.hold }), screen);
      }
      case "move": {
        if (step.at && settle) await this.kvm(this.atRest());
        const { at, screen } = await this.point(step, number);
        return this.input(moveEvents(at), screen);
      }
      case "drag":
        return this.input(dragEvents(step.from, step.to, step.hold), this.command.screen);
      case "scroll": {
        if (step.at && settle) await this.kvm(this.atRest());
        if (!step.at && !step.words) return this.input(scrollEvents(step.direction, step.distance, undefined, step.hold));
        const { at, screen } = await this.point(step, number);
        return this.input(scrollEvents(step.direction, step.distance, at, step.hold), screen);
      }
      case "type":
        return this.type(step.text.replace(/\r\n?/g, "\n"), number);
      case "key":
        return this.press(step.keys);
      case "wait":
        return step.words ? this.waitFor(step.words, step.seconds) : this.wait(step.seconds);
      case "password":
        return this.password();
    }
  }

  /** Notes the text at a point that is about to be clicked: what a person reads afterwards, and what tells an agent that
   * its coordinates hit something else. A screen that can't be read is clicked all the same. */
  private async hits(at: ComputerPoint, number: number, settle: boolean): Promise<void> {
    const seen = await this.kvm({ ...(settle ? this.atRest() : {}), text: { words: true } }).catch((error: unknown) => {
      if (error instanceof ComputerRefusedError) return null;
      throw error;
    });
    const label = seen && textAt(at, labelsOf(seen.text ?? []));
    if (label) (this.receipt.pointed ??= []).push({ step: number, ...at, label: label.slice(0, 200) });
  }

  /** Where a step points: its point, or the middle of its words on the screen. */
  private async point(step: { at?: ComputerPoint; words?: string }, number: number): Promise<{ at: ComputerPoint; screen?: ComputerScreen }> {
    if (step.at) return { at: step.at, ...(this.command.screen ? { screen: this.command.screen } : {}) };
    const words = step.words!, until = Math.min(this.deadline, Date.now() + APPEARS_MS);
    for (;;) {
      const seen = await this.kvm({ ...this.atRest(), text: { words: true } }), labels = labelsOf(seen.text ?? []), places = placesOf(words, labels);
      if (places.length === 1) {
        const at = middleOf(places[0]!);
        (this.receipt.pointed ??= []).push({ step: number, ...at });
        return { at, screen: seen.screen };
      }
      // Words that show several times on a screen at rest stay ambiguous. Words that aren't there may still come.
      if (places.length > 1 && seen.settled !== false) throw failure("words_ambiguous", { lines: places.slice(0, COMPUTER_LIMITS.lines).map(lineOf) });
      if (!(await this.changes(seen.picture, until))) {
        if (places.length) throw failure("words_ambiguous", { lines: places.slice(0, COMPUTER_LIMITS.lines).map(lineOf) });
        throw failure("words_not_found", this.seen(words, labels));
      }
    }
  }
  private seen(words: string, labels: Label[]) {
    const closest = closestTo(words, labels);
    return { lines: closest.labels.slice(0, COMPUTER_LIMITS.lines).map(lineOf), close: Math.min(closest.close, COMPUTER_LIMITS.lines) };
  }
  /** Waits until the screen shows another picture, or until that time: whether it does. */
  private async changes(picture: number, until: number): Promise<boolean> {
    for (;;) {
      this.goOn();
      const left = until - Date.now();
      if (left <= 0) return false;
      if ((await this.kvm({ after: { picture, timeoutMilliseconds: Math.min(left, 500) } })).picture !== picture) return true;
    }
  }

  private async wait(seconds: number): Promise<void> {
    const until = Date.now() + seconds * 1_000;
    for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
      this.goOn();
      await sleep(Math.min(left, 250));
    }
  }
  private async waitFor(words: string, seconds: number): Promise<void> {
    const until = Math.min(this.deadline, Date.now() + seconds * 1_000);
    for (;;) {
      const seen = await this.kvm({ text: { words: true } }), lines = seen.text ?? [], labels = labelsOf(lines), read = Date.now();
      if (showsWords(words, lines, labels)) return;
      if (!(await this.changes(seen.picture, until))) throw failure("words_timeout", this.seen(words, labels));
      // Reading the screen is work for the Mac: not more than a few times a second while it keeps changing.
      await sleep(Math.max(0, read + 250 - Date.now()));
    }
  }

  private async press(keys: string): Promise<void> {
    // Only a character's key depends on the layout.
    const combinations = parseCombinations(keys, namesCharacters(keys) ? (await this.login()).keyboard : US_KEYBOARD);
    for (let start = 0; start < combinations.length; start += PRESSES_AT_ONCE) {
      if (start) this.goOn();
      await this.input(pressEvents(combinations.slice(start, start + PRESSES_AT_ONCE)));
    }
  }

  /** What the keyboard types into. A program that can't say it leaves a U.S. keyboard typing somewhere open. */
  private login(): Promise<LoginInput> {
    return loginInput(this.context.link.program).catch((error: unknown) => {
      this.context.log(`computer: the program didn't say what has the focus and which keyboard layout is on (${error instanceof Error ? error.message.slice(0, 300) : String(error)}); typing by a U.S. keyboard's keys`);
      return { secure: false, known: true, keyboard: US_KEYBOARD };
    });
  }

  /** Types with keys what the computer's layout has keys for. The rest is pasted, and so is a long text, whose newlines
   * are then pasted with it, except at its end. */
  private async type(text: string, number: number): Promise<void> {
    const login = await this.login();
    const strokes = login.known ? [...text].map((character) => login.keyboard.typing(character)) : null;
    const typable = strokes !== null && strokes.every((stroke) => stroke !== null);
    const long = [...text].length > LONG_TEXT;
    if (typable && (!long || login.secure)) return this.strokes(strokes as Stroke[]);
    const parts = long ? null : text.split(/([\n\t]+)/).filter(Boolean);
    if (!parts || parts.length > 2 * PASTED_PARTS) {
      const end = /\n+$/.exec(text)?.[0] ?? "", body = text.slice(0, text.length - end.length);
      if (body) await this.paste(body, number, login);
      return this.strokes([...end].map(() => ({ code: KEY_CODE.return, shift: false })));
    }
    for (const part of parts) {
      this.goOn();
      const keys = [...part].map((character) => (login.known || /[\n\t]/.test(character) ? login.keyboard.typing(character) : null));
      if (keys.every((stroke) => stroke !== null)) await this.strokes(keys as Stroke[]);
      else await this.paste(part, number, login);
    }
  }
  private async strokes(strokes: Stroke[]): Promise<void> {
    for (let start = 0; start < strokes.length; start += STROKES_AT_ONCE) {
      if (start) this.goOn();
      await this.input(strokeEvents(strokes.slice(start, start + STROKES_AT_ONCE)));
    }
  }

  private async paste(text: string, number: number, login: LoginInput): Promise<void> {
    const clipboard = await beginPaste(this.context.link.program, text).catch((error: unknown) => {
      throw failure("cannot_type", { message: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    });
    const sentBefore = this.sent;
    let taken = false;
    try {
      const { picture } = await this.kvm({}), pressed = Date.now();
      await this.input(pressEvents([parseCombination("cmd+v", login.keyboard)]));
      const shown = await this.kvm({ after: { picture, timeoutMilliseconds: 1_000 }, settle: BETWEEN });
      taken = shown.picture !== picture;
      await sleep(Math.max(0, pressed + PASTE_TAKES_MS - Date.now()));
    } finally {
      await clipboard.end();
    }
    // Nothing changed on the screen: the password field took nothing.
    if (login.secure && !taken) {
      this.sent = sentBefore;
      throw failure("paste_refused");
    }
    const pasted = (this.receipt.pasted ??= []), earlier = pasted.find((entry) => entry.step === number);
    const entry = earlier ?? { step: number };
    if (!earlier) pasted.push(entry);
    if (!clipboard.restores) entry.kept = true;
    if (login.secure) entry.secure = true;
  }

  /** The window types the account's password, which never reaches this worker, and only while a password field has the
   * focus: anywhere else it would be readable. */
  private async password(): Promise<void> {
    const until = Math.min(this.deadline, Date.now() + APPEARS_MS);
    let login: LoginInput;
    for (;;) {
      login = await loginInput(this.context.link.program).catch((error: unknown) => {
        throw failure("computer_failed", { message: `it can't be checked whether a password field has the focus: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}` });
      });
      if (login.secure) break;
      if (Date.now() >= until) throw failure("no_password_field");
      await sleep(250);
      this.goOn();
    }
    await this.input([{ type: "password", ...(login.characters ? { characters: login.characters } : {}) }]);
  }
}
