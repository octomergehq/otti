/**
 * How a text gets onto a computer. Keys type what its keyboard layout has keys
 * for. The rest is pasted, and so is a long text, since each key takes 22 ms.
 */
import { KEY_CODE, parseCombination, type Stroke } from "@ricsam/r5d-api/computer-keys";
import type { ComputerDone, ComputerWork } from "./connection";
import { pressEvents, type InputEvent } from "./input";
import { beginPaste, type LoginInput } from "./program";
import { simulatorInFront } from "./simulator";

/** Text longer than this is pasted: a key takes 22 ms. */
const LONG_TEXT = 200;
/** Parts of a short text that are pasted one by one, with the tabs and newlines between them pressed. */
const PASTED_PARTS = 10;
/** A program reads the clipboard in its own time after cmd+v. What was there comes back once the screen changed, for
 * which it has `shows`, and no sooner than after `takes`. An app in the iOS Simulator is further away. */
const IN_MACOS = { shows: 1_000, takes: 400 };
const IN_SIMULATOR = { shows: 5_000, takes: 1_500 };
/** How long the Simulator's devices may take to get a text, and to lose one. */
const ARRIVES_MS = 20_000;
const LEAVES_MS = 5_000;
/** How the screen comes to rest after a paste. */
const PASTED = { quietMilliseconds: 150, timeoutMilliseconds: 1_500 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type TypingPart = { strokes: Stroke[] } | { paste: string };

/** The strokes and pastes that type `text`, in order. A long text's newlines are pasted with it, except at its end. */
export function typingParts(text: string, login: LoginInput): TypingPart[] {
  const strokesOf = (part: string) => {
    const strokes = [...part].map((character) => (login.known || /[\n\t]/.test(character) ? login.keyboard.typing(character) : null));
    return strokes.every((stroke) => stroke !== null) ? (strokes as Stroke[]) : null;
  };
  const long = [...text].length > LONG_TEXT;
  const strokes = login.known ? strokesOf(text) : null;
  if (strokes && (!long || login.secure)) return [{ strokes }];
  const parts = long ? null : text.split(/([\n\t]+)/).filter(Boolean);
  if (parts && parts.length <= 2 * PASTED_PARTS)
    return parts.map((part) => {
      const keys = strokesOf(part);
      return keys ? { strokes: keys } : { paste: part };
    });
  const end = /\n+$/.exec(text)?.[0] ?? "", body = text.slice(0, text.length - end.length);
  return [
    ...(body ? [{ paste: body }] : []),
    ...(end ? [{ strokes: [...end].map(() => ({ code: KEY_CODE.return, shift: false })) }] : []),
  ];
}

/** The same for a text that the user pastes. Its tabs and newlines are part of it: pressed, they would leave the field,
 * or send the form or the message. */
export function pastingParts(text: string, login: LoginInput): TypingPart[] {
  return login.secure || !/[\n\t]/.test(text) ? typingParts(text, login) : [{ paste: text }];
}

/** Pastes `text` with cmd+v, and puts back what was on the clipboard, when macOS lets it: `kept` says it didn't.
 * `taken`: whether the screen changed, which a password field that takes no pasted text doesn't. Rejects before anything
 * was pressed when cmd+v wouldn't paste the text.
 *
 * In the iOS Simulator cmd+v pastes what its devices have by then, who get the text later than the Mac (simulator.ts):
 * the paste waits for it. `goOn` is asked meanwhile, and throws when nobody wants the text any more. */
export async function pasteText(
  text: string,
  login: LoginInput,
  computer: { program: string; kvm(work: ComputerWork): Promise<ComputerDone>; press(events: InputEvent[]): Promise<void>; goOn(): void },
): Promise<{ kept: boolean; taken: boolean }> {
  const within = async (ms: number, holds: () => Promise<boolean>) => {
    for (const until = Date.now() + ms; !(await holds().catch(() => false)); await sleep(100)) {
      computer.goOn();
      if (Date.now() >= until) return false;
    }
    return true;
  };
  const simulator = await simulatorInFront().catch(() => undefined), { shows, takes } = simulator ? IN_SIMULATOR : IN_MACOS;
  // The same text pasted just before: they still have it, with what was there before on its way to them.
  if (simulator) await within(LEAVES_MS, async () => !(await simulator.devices(text)).some((device) => device.holds));
  const clipboard = await beginPaste(computer.program, text).catch((error: unknown) => {
    throw new PasteUnavailableError(error instanceof Error ? error.message.slice(0, 300) : String(error));
  });
  try {
    if (simulator) {
      let devices: { name: string; holds: boolean }[] = [];
      const arrived = await within(ARRIVES_MS, async () => (devices = await simulator.devices(text)).every((device) => device.holds));
      if (!arrived) throw new PasteUnavailableError(notHandedOver(devices));
    }
    // Which app is in front isn't known: a second is what the Simulator mostly needs.
    if (simulator === undefined) await sleep(1_000);
    const { picture } = await computer.kvm({}), pressed = Date.now();
    await computer.press(pressEvents([parseCombination("cmd+v", login.keyboard)]));
    const shown = await computer.kvm({ after: { picture, timeoutMilliseconds: shows }, settle: PASTED });
    await sleep(Math.max(0, pressed + takes - Date.now()));
    return { kept: !clipboard.restores, taken: shown.picture !== picture };
  } finally {
    await clipboard.end();
  }
}

function notHandedOver(devices: readonly { name: string; holds: boolean }[]): string {
  const without = devices.filter((device) => !device.holds).map((device) => device.name), late = `within ${ARRIVES_MS / 1000} s`;
  if (without.length === devices.length) return `the iOS Simulator's device didn't get the text ${late}. Automatically Sync Pasteboard may be off in the Simulator's Edit menu.`;
  return `${without.length} of the ${devices.length} simulated devices that run didn't get the text ${late}, and a paste waits for all of them: ${without.join(", ")}. Shut down those that aren't needed.`;
}

/** The computer's clipboard can't be used for this text: nothing was pasted. */
export class PasteUnavailableError extends Error {
  override name = "PasteUnavailableError";
}
