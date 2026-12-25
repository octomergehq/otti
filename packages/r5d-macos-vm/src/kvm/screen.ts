// A running VM's screen, keyboard and pointer for programs: what `kvm`'s actions do, as calls. Setup uses it to answer
// what macOS asks on the VM's screen.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { controlSocketPath, requestRuntime, TEXT_TIMEOUT_MS, type InputEvent, type RuntimeRequest, type RuntimeResponse, type ScreenSize, type TextLine } from "./control";
import { KEY_CODE, MODIFIER_CODES, parseCombination, strokesFor, type Combination } from "./keys";
import { decodePng, type Pixels } from "./png";

export const wait = (milliseconds: number): InputEvent => ({ type: "wait", milliseconds });
export const pointer = (at: { x: number; y: number }, buttons: number): InputEvent => ({ type: "pointer", x: at.x, y: at.y, buttons });
export const key = (code: number, down: boolean): InputEvent => ({ type: "key", code, down });

/** Modifiers down, the key down and up, the modifiers up: what pressing `combination` sends. */
export function combinationEvents(combination: Combination): InputEvent[] {
  const events: InputEvent[] = [];
  for (const modifier of combination.modifiers) events.push(key(MODIFIER_CODES[modifier], true), wait(15));
  events.push(key(combination.code, true), wait(70), key(combination.code, false));
  for (const modifier of [...combination.modifiers].reverse()) events.push(wait(15), key(MODIFIER_CODES[modifier], false));
  return events;
}

/** The keystrokes that type `text` (U.S. keyboard layout). */
export function typingEvents(text: string): InputEvent[] {
  const events: InputEvent[] = [];
  for (const stroke of strokesFor(text)) {
    if (stroke.shift) events.push(key(KEY_CODE.shift, true));
    events.push(key(stroke.code, true), wait(10), key(stroke.code, false));
    if (stroke.shift) events.push(key(KEY_CODE.shift, false));
    events.push(wait(12));
  }
  return events;
}

/** How long the runner may take for `events`, with room to spare. */
export function timeoutFor(events: InputEvent[]): number {
  return 15_000 + events.reduce((total, event) => total + (event.type === "wait" ? event.milliseconds * 3 : 20), 0);
}

export type ScreenPoint = { x: number; y: number };

/** The center of a line of text the KVM read. */
export const centerOf = (line: TextLine): ScreenPoint => ({ x: Math.round(line.x + line.width / 2), y: Math.round(line.y + line.height / 2) });

/** The screen of running VM `name` (in storage `stateRoot`), in its pixels. */
export class VmScreen {
  constructor(readonly vm: { name: string; stateRoot?: string }) {}

  private async request(kvm: NonNullable<RuntimeRequest["kvm"]>, timeoutMs = 60_000): Promise<RuntimeResponse> {
    const socket = controlSocketPath(this.vm.name, this.vm.stateRoot);
    let response = await requestRuntime(socket, { command: "kvm", kvm }, timeoutMs);
    // The runner refuses a request it couldn't read whole before acting on it, so sending it again is safe.
    if (!response.ok && response.message === "Invalid control request.") response = await requestRuntime(socket, { command: "kvm", kvm }, timeoutMs);
    if (!response.ok) throw new Error(response.message ?? "The VM's KVM didn't answer.");
    return response;
  }

  private async send(events: InputEvent[]): Promise<void> {
    await this.request({ input: events }, timeoutFor(events));
  }

  /** The lines of text on the screen, read on this Mac. */
  async text(): Promise<TextLine[]> {
    return (await this.read()).lines;
  }

  /** The text on the screen, and the screen's size. An empty list of `languages` lets the runner tell the language. */
  async read(languages?: string[]): Promise<{ lines: TextLine[]; size: ScreenSize }> {
    const response = await this.request({ text: languages ? { languages } : {} }, TEXT_TIMEOUT_MS);
    return { lines: response.text ?? [], size: response.screen ?? { width: 0, height: 0 } };
  }

  /** What the screen shows once it has come to rest, or after five seconds: its text and its pixels, both of one
   * picture. */
  async look(): Promise<{ lines: TextLine[]; pixels: Pixels }> {
    const directory = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), "otti-macos-vm-screen-"));
    try {
      const file = path.join(directory, "screen.png");
      const response = await this.request({ settle: { quietMilliseconds: 400, timeoutMilliseconds: 5_000 }, screenshot: { path: file }, text: {} }, TEXT_TIMEOUT_MS);
      return { lines: response.text ?? [], pixels: decodePng(fs.readFileSync(file)) };
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  async click(at: ScreenPoint): Promise<void> {
    await this.send([pointer(at, 0), wait(60), pointer(at, 1), wait(80), pointer(at, 0)]);
  }

  /** Presses a combination such as `return` or `cmd+shift+g`. */
  async press(combination: string): Promise<void> {
    await this.send(combinationEvents(parseCombination(combination)));
  }

  async type(text: string): Promise<void> {
    await this.send(typingEvents(text));
  }

  /** Scrolls what is at `at` by `pixels`: positive shows what is below. */
  async scroll(at: ScreenPoint, pixels: number): Promise<void> {
    await this.send([pointer(at, 0), wait(30), { type: "scroll", pixelsX: 0, pixelsY: pixels }, wait(25)]);
  }
}
