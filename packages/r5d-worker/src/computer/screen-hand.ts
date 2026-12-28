/**
 * The user's hand on a computer: what they do in the web app with the pointer
 * and the keyboard, as the events its window sends.
 *
 * It has a connection to the window of its own for as long as the user has
 * the screen. Buttons stay pressed from one request to the next on it, which
 * is what makes a drag, and when it ends, whatever ended it, the window lets
 * go of everything it held.
 *
 * Events arrive as the network brings them: a tap is a move, a press and a
 * release at once. Programs take that for a click only with a moment between
 * them, which is added here where it is missing. Characters are typed by the
 * computer's own keyboard layout, whatever keyboard the user has (typing.ts).
 */
import { COMPUTER_MAX_PASTE, type ComputerNotice, type ComputerTakeoverInput } from "@ricsam/r5d-api/computer-takeover-protocol";
import type { ComputerPoint, ComputerScreen } from "@ricsam/r5d-api/computer";
import { KEY_CODE, KeyError, MODIFIER_CODES, parseCombination, US_KEYBOARD, type Modifier, type Stroke } from "@ricsam/r5d-api/computer-keys";
import { TAKEOVER_MODIFIER } from "@ricsam/r5d-api/takeover-protocol";
import { ComputerConnection, ComputerRefusedError, type ComputerDone, type ComputerWork } from "./connection";
import { deadKeys, NO_DEAD_KEYS } from "./dead-keys";
import { inputTimeout, strokeEvents, type InputEvent } from "./input";
import { loginInput, type LoginInput } from "./program";
import { simulatorInFront, typesAlike } from "./simulator";
import { PasteUnavailableError, pasteText, pastingParts, typedParts, type TypingPart } from "./typing";

/** What a program needs between two things a hand does, in milliseconds: a pointer that arrived somewhere before its
 * button goes down, a button that is down, and one that is up between two clicks. */
const HOVER_MS = 30;
const PRESS_MS = 50;
const RELEASED_MS = 40;
/** The longest distance of one scroll event. */
const MAX_SCROLL = 30_000;
/** Keys sent in one request: the user's next click waits no longer than for these. */
const STROKES_AT_ONCE = 40;
const EVENTS_AT_ONCE = 100;
const REPEATS_AT_ONCE = 20;
/** The most events of one press, with its modifiers. */
const PRESS_EVENTS = 20;
const MAX_QUEUED = 400;
const HELLO_TIMEOUT_MS = 15_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5_000;
/** A window that refuses everything is said once in this time. */
const COMPLAINS_MS = 5_000;

/** How long after a click, Tab or Return it is read again what the keyboard types into: at once, and twice more, one
 * after the other, since a dialog that asks for a password takes a moment to come. And how often on its own. */
const FOCUS_SETTLES_MS = 200;
const FOCUS_LATER_MS = [800, 1_500];
const FOCUS_CHECK_MS = 4_000;
/** How long typing waits for that, when a click has just changed it. */
const FOCUS_WAIT_MS = 700;
/** What was read this short a time ago is still true, also where a wrong guess would spoil a password. */
const FOCUS_SURE_MS = 1_000;
/** How long a letter with an accent waits for the layout's dead keys, which are read when the user takes the screen. */
const DEAD_KEYS_WAIT_MS = 1_000;

const BUTTONS = { left: 1, right: 2, middle: 4 } as const;
const NAMED_KEYS: Record<string, number> = {
  Enter: KEY_CODE.return,
  Tab: KEY_CODE.tab,
  Escape: KEY_CODE.escape,
  Backspace: KEY_CODE.delete,
  Delete: KEY_CODE.forwardDelete,
  ArrowLeft: KEY_CODE.left,
  ArrowRight: KEY_CODE.right,
  ArrowUp: KEY_CODE.up,
  ArrowDown: KEY_CODE.down,
  Home: KEY_CODE.home,
  End: KEY_CODE.end,
  PageUp: KEY_CODE.pageUp,
  PageDown: KEY_CODE.pageDown,
  F1: KEY_CODE.f1,
  F2: KEY_CODE.f2,
  F3: KEY_CODE.f3,
  F4: KEY_CODE.f4,
  F5: KEY_CODE.f5,
  F6: KEY_CODE.f6,
  F7: KEY_CODE.f7,
  F8: KEY_CODE.f8,
  F9: KEY_CODE.f9,
  F10: KEY_CODE.f10,
  F11: KEY_CODE.f11,
  F12: KEY_CODE.f12,
};
/** Keys after which the keyboard may type into something else. */
const MOVES_FOCUS = new Set(["Enter", "Tab", "Escape"]);

const modifiersOf = (mask: number): Modifier[] => [
  ...(mask & TAKEOVER_MODIFIER.Control ? (["control"] as const) : []),
  ...(mask & TAKEOVER_MODIFIER.Alt ? (["option"] as const) : []),
  ...(mask & TAKEOVER_MODIFIER.Shift ? (["shift"] as const) : []),
  ...(mask & TAKEOVER_MODIFIER.Meta ? (["command"] as const) : []),
];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Mouse = Extract<ComputerTakeoverInput, { kind: "mouse" }>;
type Wheel = Extract<ComputerTakeoverInput, { kind: "wheel" }>;
type Press = { kind: "press"; code: number; modifiers: number };
type Shortcut = { kind: "shortcut"; key: string; modifiers: number };
/** What waits to be done: a press of a key by its code, or something that depends on the computer's keyboard. */
type Queued = Mouse | Wheel | Press | Shortcut | { kind: "text" | "paste"; text: string } | { kind: "password" };
/** Whether the very same press waits behind one: of a key that is held down, whose repeats come faster than it is done. */
const repeats = (press: Press | Shortcut, next: Queued | undefined): boolean =>
  next?.kind === press.kind && next.modifiers === press.modifiers && (next.kind === "press" ? next.code : next.key) === (press.kind === "press" ? press.code : press.key);

/** The character a combination names. Option changes what a key types, so with it held the key's own place says which it is. */
function shortcutKey(event: Extract<ComputerTakeoverInput, { kind: "key" }>): string {
  const place = event.modifiers & TAKEOVER_MODIFIER.Alt ? /^(?:Key([A-Z])|Digit([0-9]))$/.exec(event.code) : null;
  const key = place ? (place[1] ?? place[2])!.toLowerCase() : event.key;
  return key === " " ? "space" : key;
}

export type ScreenHandOptions = {
  program: string;
  /** The screen as the user sees it: input meant for another size is dropped. */
  screen(): ComputerScreen | null;
  /** Something the user did had no effect that the picture shows. */
  notice(code: ComputerNotice, message?: string): void;
  /** A password field got the focus, or lost it. */
  passwordField(focused: boolean): void;
  /** What is sent now, for others who watch. */
  sends(events: readonly InputEvent[]): void;
  log(line: string): void;
};

export class ScreenHand {
  private connection: ComputerConnection | null = null;
  private readonly focus: Focus;
  private queue: Queued[] = [];
  private draining = false;
  /** Settles when all that was queued is done. */
  private doing: Promise<void> = Promise.resolve();
  private finishing = false;
  private closed = false;
  /** What this hand holds, and where its pointer is. */
  private at: ComputerPoint | null = null;
  private buttons = 0;
  private held: Modifier[] = [];
  /** When the window will have done what was sent, and what the next event waits for. */
  private clock = 0;
  private arrived = 0;
  private pressed = 0;
  private released = 0;
  private complained = 0;

  constructor(private readonly options: ScreenHandOptions) {
    this.focus = new Focus(options);
    this.connect();
  }

  /** Does what the user did, after what they did before. */
  input(event: ComputerTakeoverInput): void {
    const last = this.queue.at(-1);
    if (event.kind === "key") {
      // A key held down repeats as presses: held on the computer, a slow connection would repeat it far too often.
      if (event.type === "up") return;
      const code = Object.hasOwn(NAMED_KEYS, event.key) ? NAMED_KEYS[event.key]! : null;
      if (code !== null) return this.add({ kind: "press", code, modifiers: event.modifiers }, MOVES_FOCUS.has(event.key));
      if ([...event.key].length !== 1) return;
      if (event.modifiers & (TAKEOVER_MODIFIER.Control | TAKEOVER_MODIFIER.Meta)) return this.add({ kind: "shortcut", key: shortcutKey(event), modifiers: event.modifiers }, false);
      return this.input({ kind: "text", text: event.key });
    }
    // Moves and turns of the wheel that wait behind a slow window become one, and so does what is typed meanwhile.
    if (event.kind === "mouse" && event.type === "move" && last?.kind === "mouse" && last.type === "move") this.queue[this.queue.length - 1] = event;
    else if (event.kind === "wheel" && last?.kind === "wheel" && last.modifiers === event.modifiers) this.queue[this.queue.length - 1] = { ...event, deltaX: last.deltaX + event.deltaX, deltaY: last.deltaY + event.deltaY };
    else if (event.kind === "text" && last?.kind === "text" && last.text.length + event.text.length <= COMPUTER_MAX_PASTE) this.queue[this.queue.length - 1] = { kind: "text", text: last.text + event.text };
    else return this.add(event.kind === "text" || event.kind === "paste" ? { ...event, text: event.text.replace(/\r\n?/g, "\n") } : event, event.kind === "mouse" && event.type === "up");
  }
  /** Has the window type the account's password. */
  password(): void {
    this.add({ kind: "password" }, false);
  }

  /** Takes nothing more, does what is still to do, for this long at most, and lets go: the user may give the screen back
   * right after they typed something. */
  async finish(withinMs: number): Promise<void> {
    this.finishing = true;
    await Promise.race([this.doing, sleep(withinMs)]);
    this.close();
  }
  close(): void {
    this.closed = true;
    this.queue = [];
    this.focus.close();
    this.connection?.end("the user gave the screen back");
  }

  private add(event: Queued, movesFocus: boolean): void {
    if (this.closed || this.finishing) return;
    this.queue.push(event);
    // A window that takes nothing for a while: what came first is long out of date.
    if (this.queue.length > MAX_QUEUED) this.queue.splice(0, this.queue.length - MAX_QUEUED);
    if (movesFocus) this.focus.moves();
    if (!this.draining) this.doing = this.drain();
  }

  private connect(pause = RECONNECT_MIN_MS): void {
    const connection = new ComputerConnection(this.options.program), since = Date.now();
    this.connection = connection;
    connection.hello(HELLO_TIMEOUT_MS).catch((error: unknown) => connection.end(error instanceof Error ? error.message : "the window refused the connection"));
    void connection.ended.then(async (why) => {
      if (this.connection !== connection || this.closed) return;
      this.connection = null;
      // The window let go of what was held.
      this.buttons = 0;
      this.held = [];
      if (pause === RECONNECT_MIN_MS) this.options.log(`computer: the user's input lost the computer's window (${why}); connecting again`);
      await sleep(pause);
      if (!this.closed) this.connect(Date.now() - since > 2 * RECONNECT_MAX_MS ? RECONNECT_MIN_MS : Math.min(RECONNECT_MAX_MS, pause * 2));
    });
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length && !this.closed) {
        const next = this.queue[0]!;
        try {
          if (next.kind === "mouse" || next.kind === "wheel" || next.kind === "press") await this.send(this.motions());
          else {
            this.queue.shift();
            if (next.kind === "shortcut") await this.shortcut(next);
            else if (next.kind === "password") await this.typePassword();
            else await this.type(next.kind, next.text);
          }
        } catch (error) {
          this.failed(error);
        }
      }
    } finally {
      this.draining = false;
    }
  }
  private failed(error: unknown): void {
    // A lost window connects again by itself. A screen of another size shows itself: what was meant for the old one is dropped.
    if (!(error instanceof ComputerRefusedError)) return;
    if (error.code === "no_password" || error.code === "keychain_locked") return this.options.notice(error.code, error.message);
    if (error.code !== "screen_changed" && Date.now() - this.complained >= COMPLAINS_MS) {
      this.complained = Date.now();
      this.options.notice("input_failed", error.message);
    }
    // Whether the refused events pressed or let go of something isn't known any more: let go of all.
    const held = this.held, at = this.at;
    this.buttons = 0;
    this.held = [];
    const screen = error.screen;
    void this.connection
      ?.kvm({ input: [...held.map((modifier): InputEvent => ({ type: "key", code: MODIFIER_CODES[modifier], down: false })), ...(at ? [this.pointer(screen ? inside(at, screen) : at)] : [])] }, 5_000)
      .catch(() => undefined);
  }

  /** What the pointer and single keys do, up to the first that needs more, as the window's events. */
  private motions(): InputEvent[] {
    const events: InputEvent[] = [];
    this.clock = Math.max(this.clock, Date.now());
    while (events.length < EVENTS_AT_ONCE) {
      const next = this.queue[0];
      if (next?.kind === "mouse") this.mouse(next, events);
      else if (next?.kind === "wheel") this.wheel(next, events);
      else if (next?.kind === "press") this.press(next.code, modifiersOf(next.modifiers), events, events.length + PRESS_EVENTS < EVENTS_AT_ONCE && repeats(next, this.queue[1]));
      else break;
      this.queue.shift();
    }
    return events;
  }
  private mouse(event: Mouse, events: InputEvent[]): void {
    const screen = this.options.screen();
    if (!screen) return;
    const to = inside(event, screen);
    if (event.type === "move") return this.move(to, events);
    const button = BUTTONS[event.button === "none" ? "left" : event.button];
    if (event.type === "down") {
      this.move(to, events);
      this.until(Math.max(this.arrived + HOVER_MS, this.released + RELEASED_MS), events);
      this.hold(modifiersOf(event.modifiers), events);
      this.buttons |= button;
      events.push(this.pointer(to));
      this.pressed = this.clock;
      return;
    }
    if (!(this.buttons & button)) return;
    this.move(to, events);
    this.until(this.pressed + PRESS_MS, events);
    this.buttons &= ~button;
    events.push(this.pointer(to));
    this.released = this.clock;
    if (!this.buttons) this.hold([], events);
  }
  private wheel(event: Wheel, events: InputEvent[]): void {
    const screen = this.options.screen();
    if (!screen) return;
    this.move(inside(event, screen), events);
    const modifiers = modifiersOf(event.modifiers);
    if (!this.buttons) this.hold(modifiers, events);
    const distance = (delta: number) => Math.max(-MAX_SCROLL, Math.min(MAX_SCROLL, delta));
    events.push({ type: "scroll", pixelsX: distance(event.deltaX), pixelsY: distance(event.deltaY) });
    if (!this.buttons && modifiers.length) this.hold([], events);
  }
  /** One press of a key, with the modifiers held around it. `again`: the same press follows in the same request. The
   * modifiers stay down for it, and this one takes no longer than a plain key: the repeats of a key that is held down
   * would otherwise go on long after it was let go. */
  private press(code: number, modifiers: readonly Modifier[], events: InputEvent[], again: boolean): void {
    this.hold(modifiers, events);
    events.push({ type: "key", code, down: true });
    this.wait(modifiers.length && !again ? 40 : 12, events);
    events.push({ type: "key", code, down: false });
    this.wait(12, events);
    if (!this.buttons && !again) this.hold([], events);
  }

  private pointer(at: ComputerPoint): InputEvent {
    this.at = at;
    return { type: "pointer", x: at.x, y: at.y, buttons: this.buttons };
  }
  private move(to: ComputerPoint, events: InputEvent[]): void {
    if (this.at?.x === to.x && this.at.y === to.y) return;
    events.push(this.pointer(to));
    this.arrived = this.clock;
  }
  /** Presses and lets go of modifier keys until exactly these are held. */
  private hold(wanted: readonly Modifier[], events: InputEvent[]): void {
    const change = [...this.held.filter((modifier) => !wanted.includes(modifier)).map((modifier) => ({ modifier, down: false })), ...wanted.filter((modifier) => !this.held.includes(modifier)).map((modifier) => ({ modifier, down: true }))];
    for (const { modifier, down } of change) {
      events.push({ type: "key", code: MODIFIER_CODES[modifier], down });
      this.wait(12, events);
    }
    this.held = [...wanted];
  }
  private wait(milliseconds: number, events: InputEvent[]): void {
    events.push({ type: "wait", milliseconds });
    this.clock += milliseconds;
  }
  private until(time: number, events: InputEvent[]): void {
    if (this.clock < time) this.wait(Math.ceil(time - this.clock), events);
  }

  /** Sends events, of which the points are for the screen as the user sees it. */
  private async send(events: InputEvent[]): Promise<void> {
    if (!events.length) return;
    this.options.sends(events);
    const screen = events.some((event) => event.type === "pointer") ? this.options.screen() : null;
    await this.kvm({ ...(screen ? { screen } : {}), input: events });
  }
  private kvm(work: ComputerWork): Promise<ComputerDone> {
    // While the connection is made again, what the user does is lost, as on any remote desktop.
    if (!this.connection) return Promise.reject(new Error("The window doesn't answer"));
    return this.connection.kvm(work, inputTimeout(work.input ?? []) + (work.after?.timeoutMilliseconds ?? 0) + (work.settle?.timeoutMilliseconds ?? 0));
  }

  /** A combination whose key is named by its character, such as cmd+c: the computer's layout has its place. */
  private async shortcut(shortcut: Shortcut): Promise<void> {
    const { keyboard } = await this.focus.current("layout"), events: InputEvent[] = [];
    let combination: ReturnType<typeof parseCombination>, times = 1;
    try {
      // With Shift held the character is the shifted one, which the layout finds with its Shift.
      combination = parseCombination([...modifiersOf(shortcut.modifiers), shortcut.key].join("+"), keyboard);
    } catch (error) {
      if (error instanceof KeyError) return;
      throw error;
    }
    for (; times < REPEATS_AT_ONCE && repeats(shortcut, this.queue[0]); times += 1) this.queue.shift();
    this.clock = Math.max(this.clock, Date.now());
    for (let press = 1; press <= times; press += 1) this.press(combination.code, combination.modifiers, events, press < times);
    await this.send(events);
    // It may have opened something to type into. The layout of the keys changes with Space alone.
    this.focus.moves(shortcut.key === "space" ? "layout" : "focus");
  }

  private async type(kind: "text" | "paste", text: string): Promise<void> {
    const { login, parts } = kind === "paste" ? await this.pasting(text) : await this.typing(text.normalize("NFC"));
    for (const part of parts) {
      if (this.closed) return;
      if ("strokes" in part) await this.strokes(part.strokes);
      else await this.paste(part.paste, login);
    }
  }
  private async pasting(text: string): Promise<{ login: LoginInput; parts: TypingPart[] }> {
    const login = await this.focus.current();
    return { login, parts: pastingParts(text, login) };
  }
  private async typing(text: string): Promise<{ login: LoginInput; parts: TypingPart[] }> {
    const login = await this.focus.current(), single = [...text].every((character) => login.keyboard.typing(character));
    if (single) return { login, parts: typedParts(text, login, NO_DEAD_KEYS) };
    // How the others are typed depends on whether a password field has the focus, which it may have got by itself.
    const now = await this.focus.sure(), dead = await Promise.race([deadKeys(now.layout, this.options.log), sleep(DEAD_KEYS_WAIT_MS).then(() => NO_DEAD_KEYS)]);
    const alike = [...text].every((character) => now.keyboard.typing(character) || !dead.has(character) || typesAlike(now.layout, character));
    return { login: now, parts: typedParts(text, now, alike || (await simulatorInFront().catch(() => undefined)) === null ? dead : NO_DEAD_KEYS) };
  }
  private async strokes(strokes: Stroke[]): Promise<void> {
    for (let start = 0; start < strokes.length && !this.closed; start += STROKES_AT_ONCE) await this.send(strokeEvents(strokes.slice(start, start + STROKES_AT_ONCE)));
  }
  private async paste(text: string, login: LoginInput): Promise<void> {
    try {
      const goOn = () => {
        if (this.closed) throw new Error("the user gave the screen back");
      };
      const { taken } = await pasteText(text, login, { program: this.options.program, kvm: (work) => this.kvm(work), press: (events) => this.send(events), goOn });
      if (login.secure && !taken) this.options.notice("paste_refused");
    } catch (error) {
      if (!(error instanceof PasteUnavailableError)) throw error;
      this.options.notice("cannot_type", error.message);
    }
  }
  /** Only into a password field: anywhere else the password would be readable. */
  private async typePassword(): Promise<void> {
    const login = await this.focus.read();
    if (!login.secure) return this.options.notice("no_password_field");
    await this.send([{ type: "password", ...(login.characters ? { characters: login.characters } : {}) }]);
  }
}

/** A point as a pixel of the screen. */
const inside = (point: ComputerPoint, screen: ComputerScreen): ComputerPoint => ({
  x: Math.min(screen.width - 1, Math.max(0, Math.floor(point.x))),
  y: Math.min(screen.height - 1, Math.max(0, Math.floor(point.y))),
});

/**
 * What the keyboard types into, while the user has the screen: whether a
 * password field has the focus, and the layout of the keys, which macOS
 * changes for one. The program says it, one process each time, so it is asked
 * after what may have moved the focus and now and then, not for every key.
 */
class Focus {
  private known: LoginInput | null = null;
  private readAt = 0;
  /** Reads one after the other: the last one says what is true now. */
  private reading: Promise<unknown> = Promise.resolve();
  private due: ReturnType<typeof setTimeout> | undefined;
  /** The focus may have moved since it was read, and with it the layout of the keys may have changed. */
  private moved = true;
  private layoutMoved = true;
  private later: number[] = [];
  private readonly waiting: ((login: LoginInput) => void)[] = [];
  private told = false;
  private complained = false;
  private closed = false;

  constructor(private readonly options: Pick<ScreenHandOptions, "program" | "passwordField" | "log">) {
    this.schedule(0);
  }

  /** Something may have moved the focus. `focus`: it can't have changed the layout. */
  moves(what: "focus" | "layout" = "layout"): void {
    this.moved = true;
    this.layoutMoved ||= what === "layout";
    this.later = [...FOCUS_LATER_MS];
    this.schedule(FOCUS_SETTLES_MS);
  }
  close(): void {
    this.closed = true;
    clearTimeout(this.due);
  }

  /** What is typed into now. Right after a click it waits a moment for what the click did, unless only the `layout` of
   * the keys is wanted and that is the same. */
  async current(wanted: "focus" | "layout" = "focus"): Promise<LoginInput> {
    if (this.known && !(wanted === "focus" ? this.moved : this.layoutMoved)) return this.known;
    const read = new Promise<LoginInput>((resolve) => this.waiting.push(resolve));
    return this.known ? Promise.race([read, sleep(FOCUS_WAIT_MS).then(() => this.known!)]) : read;
  }
  /** The same, read a moment ago at most. */
  async sure(): Promise<LoginInput> {
    const login = await this.current();
    return Date.now() - this.readAt <= FOCUS_SURE_MS ? login : this.read();
  }
  read(): Promise<LoginInput> {
    clearTimeout(this.due);
    const read = this.reading.then(() => this.ask());
    this.reading = read;
    return read;
  }
  private async ask(): Promise<LoginInput> {
    this.moved = false;
    this.layoutMoved = false;
    const login = await loginInput(this.options.program).catch((error: unknown): LoginInput => {
      if (!this.complained) this.options.log(`computer: the program didn't say what has the focus and which keyboard layout is on (${error instanceof Error ? error.message.slice(0, 300) : String(error)}); typing by a U.S. keyboard's keys`);
      this.complained = true;
      return this.known ?? { secure: false, known: true, keyboard: US_KEYBOARD };
    });
    this.known = login;
    this.readAt = Date.now();
    // Ready by the time a letter needs them.
    void deadKeys(login.layout, this.options.log);
    if (login.secure !== this.told && !this.closed) this.options.passwordField(login.secure);
    this.told = login.secure;
    // Something moved the focus meanwhile: what waits for it waits for the next answer.
    if (!this.moved) for (const resolve of this.waiting.splice(0)) resolve(login);
    this.schedule(this.moved ? FOCUS_SETTLES_MS : (this.later.shift() ?? FOCUS_CHECK_MS));
    return login;
  }
  private schedule(ms: number): void {
    clearTimeout(this.due);
    if (this.closed) return;
    this.due = setTimeout(() => void this.read(), ms);
    this.due.unref?.();
  }
}
