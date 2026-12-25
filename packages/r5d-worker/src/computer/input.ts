/**
 * What a hand does with a pointer and a keyboard, as the events a computer's
 * window sends to it: moves, buttons and keys, with the short waits between
 * them that programs need to take them for a click, a drag or typing.
 */
import type { ComputerPoint } from "@ricsam/r5d-api/computer";
import { KEY_CODE, MODIFIER_CODES, type Combination, type Modifier, type Stroke } from "@ricsam/r5d-api/computer-keys";

/** The key of each character on the computer's keyboard layout. */
export type LayoutKeys = Record<string, { code: number; shift?: boolean; option?: boolean }>;

/** One event, in the screen's pixels: the pointer with the buttons it holds (1 left, 2 right), a key going down or up, a
 * scroll of what is under the pointer (positive shows what is below or to the right), a wait, or the account's password,
 * which only the window knows. */
export type InputEvent =
  | { type: "pointer"; x: number; y: number; buttons: number }
  | { type: "key"; code: number; down: boolean }
  | { type: "scroll"; pixelsX: number; pixelsY: number }
  | { type: "wait"; milliseconds: number }
  | { type: "password"; characters?: LayoutKeys };

const wait = (milliseconds: number): InputEvent => ({ type: "wait", milliseconds });
const pointer = (at: ComputerPoint, buttons: number): InputEvent => ({ type: "pointer", x: at.x, y: at.y, buttons });
const key = (code: number, down: boolean): InputEvent => ({ type: "key", code, down });

/** The events, with the modifier keys held around them. */
function holding(modifiers: readonly Modifier[], events: InputEvent[]): InputEvent[] {
  return [
    ...modifiers.flatMap((modifier) => [key(MODIFIER_CODES[modifier], true), wait(15)]),
    ...events,
    ...[...modifiers].reverse().flatMap((modifier) => [wait(15), key(MODIFIER_CODES[modifier], false)]),
  ];
}

export function moveEvents(to: ComputerPoint): InputEvent[] {
  return [pointer(to, 0), wait(40)];
}

export function clickEvents(at: ComputerPoint, click: { button?: "left" | "right"; count?: number; hold?: readonly Modifier[] } = {}): InputEvent[] {
  const button = click.button === "right" ? 2 : 1, events: InputEvent[] = [];
  for (let index = 0; index < (click.count ?? 1); index += 1) events.push(...(index ? [wait(70)] : []), pointer(at, button), wait(70), pointer(at, 0));
  return [pointer(at, 0), wait(60), ...holding(click.hold ?? [], events), wait(40)];
}

const DRAG_MOVES = 16;
/** Moves by a pixel aside and back at a drag's end, so that what is dragged rests before it is let go. Without them a list
 * in the iOS Simulator flies on by the speed of the last move, to more than twice the distance. */
const DRAG_RESTS = 12;
export function dragEvents(from: ComputerPoint, to: ComputerPoint, hold: readonly Modifier[] = []): InputEvent[] {
  const events: InputEvent[] = [pointer(from, 1), wait(120)];
  for (let move = 1; move <= DRAG_MOVES; move += 1) {
    const part = move / DRAG_MOVES;
    events.push(pointer({ x: Math.round(from.x + (to.x - from.x) * part), y: Math.round(from.y + (to.y - from.y) * part) }, 1), wait(16));
  }
  const beside = (value: number) => (value > 0 ? value - 1 : 1);
  const aside = Math.abs(to.x - from.x) < Math.abs(to.y - from.y) ? { x: beside(to.x), y: to.y } : { x: to.x, y: beside(to.y) };
  for (let rest = 1; rest <= DRAG_RESTS; rest += 1) events.push(pointer(rest % 2 ? aside : to, 1), wait(16));
  events.push(pointer(to, 0));
  return [pointer(from, 0), wait(60), ...holding(hold, events), wait(40)];
}

const SCROLL = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] } as const;
/** Scrolls by a distance in the screen's pixels, where the pointer is or at a point: `down` shows what is below. */
export function scrollEvents(direction: keyof typeof SCROLL, distance: number, at?: ComputerPoint, hold: readonly Modifier[] = []): InputEvent[] {
  const [x, y] = SCROLL[direction];
  return [...(at ? [pointer(at, 0), wait(40)] : []), ...holding(hold, [{ type: "scroll", pixelsX: x * distance, pixelsY: y * distance }])];
}

/** Presses the combinations one after the other. */
export function pressEvents(combinations: readonly Combination[]): InputEvent[] {
  return combinations.flatMap((combination, index) => [
    ...(index ? [wait(80)] : []),
    ...holding(combination.modifiers, [key(combination.code, true), wait(70), key(combination.code, false)]),
  ]);
}

/** Types the strokes, 22 ms each. */
export function strokeEvents(strokes: readonly Stroke[]): InputEvent[] {
  return strokes.flatMap((stroke) => {
    const held = [...(stroke.option ? [KEY_CODE.option] : []), ...(stroke.shift ? [KEY_CODE.shift] : [])];
    return [
      ...held.map((code) => key(code, true)),
      key(stroke.code, true),
      wait(10),
      key(stroke.code, false),
      ...held.reverse().map((code) => key(code, false)),
      wait(12),
    ];
  });
}

/** How long the window may take for the events, in milliseconds, with room to spare. */
export function inputTimeout(events: readonly InputEvent[]): number {
  return 15_000 + events.reduce((total, event) => total + (event.type === "wait" ? event.milliseconds * 3 : event.type === "password" ? 10_000 : 20), 0);
}
