/**
 * How a text gets onto a computer. Keys type what its keyboard layout has keys
 * for. The rest is pasted, and so is a long text, since each key takes 22 ms.
 */
import { KEY_CODE, parseCombination, type Stroke } from "@ricsam/r5d-api/computer-keys";
import type { ComputerDone, ComputerWork } from "./connection";
import { pressEvents, type InputEvent } from "./input";
import { beginPaste, type LoginInput } from "./program";

/** Text longer than this is pasted: a key takes 22 ms. */
const LONG_TEXT = 200;
/** Parts of a short text that are pasted one by one, with the tabs and newlines between them pressed. */
const PASTED_PARTS = 10;
/** A program reads the clipboard in its own time after cmd+v: what was there comes back no sooner than this. */
const PASTE_TAKES_MS = 400;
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
 * was pressed when the clipboard can't be used. */
export async function pasteText(
  text: string,
  login: LoginInput,
  computer: { program: string; kvm(work: ComputerWork): Promise<ComputerDone>; press(events: InputEvent[]): Promise<void> },
): Promise<{ kept: boolean; taken: boolean }> {
  const clipboard = await beginPaste(computer.program, text).catch((error: unknown) => {
    throw new PasteUnavailableError(error instanceof Error ? error.message.slice(0, 300) : String(error));
  });
  try {
    const { picture } = await computer.kvm({}), pressed = Date.now();
    await computer.press(pressEvents([parseCombination("cmd+v", login.keyboard)]));
    const shown = await computer.kvm({ after: { picture, timeoutMilliseconds: 1_000 }, settle: PASTED });
    await sleep(Math.max(0, pressed + PASTE_TAKES_MS - Date.now()));
    return { kept: !clipboard.restores, taken: shown.picture !== picture };
  } finally {
    await clipboard.end();
  }
}

/** The computer's clipboard can't be used: nothing was pasted. */
export class PasteUnavailableError extends Error {
  override name = "PasteUnavailableError";
}
