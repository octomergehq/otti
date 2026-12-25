/**
 * Keys as a computer's keyboard presses them: macOS virtual key codes (the
 * keys of an ANSI Mac keyboard), the names a key step takes, and text broken
 * into key strokes. Keys are pressed rather than text entered, so which key
 * types a character depends on the computer's keyboard layout: a U.S.
 * keyboard's (`usKeyboard`) unless the computer's own is known (`KeyLayout`).
 */

/** macOS virtual key codes (Carbon's kVK_* values). */
export const KEY_CODE = {
  a: 0x00,
  s: 0x01,
  d: 0x02,
  f: 0x03,
  h: 0x04,
  g: 0x05,
  z: 0x06,
  x: 0x07,
  c: 0x08,
  v: 0x09,
  b: 0x0b,
  q: 0x0c,
  w: 0x0d,
  e: 0x0e,
  r: 0x0f,
  y: 0x10,
  t: 0x11,
  "1": 0x12,
  "2": 0x13,
  "3": 0x14,
  "4": 0x15,
  "6": 0x16,
  "5": 0x17,
  "=": 0x18,
  "9": 0x19,
  "7": 0x1a,
  "-": 0x1b,
  "8": 0x1c,
  "0": 0x1d,
  "]": 0x1e,
  o: 0x1f,
  u: 0x20,
  "[": 0x21,
  i: 0x22,
  p: 0x23,
  l: 0x25,
  j: 0x26,
  "'": 0x27,
  k: 0x28,
  ";": 0x29,
  "\\": 0x2a,
  ",": 0x2b,
  "/": 0x2c,
  n: 0x2d,
  m: 0x2e,
  ".": 0x2f,
  "`": 0x32,
  return: 0x24,
  tab: 0x30,
  space: 0x31,
  delete: 0x33,
  escape: 0x35,
  command: 0x37,
  shift: 0x38,
  capsLock: 0x39,
  option: 0x3a,
  control: 0x3b,
  keypadEnter: 0x4c,
  f5: 0x60,
  f6: 0x61,
  f7: 0x62,
  f3: 0x63,
  f8: 0x64,
  f9: 0x65,
  f11: 0x67,
  f10: 0x6d,
  f12: 0x6f,
  home: 0x73,
  pageUp: 0x74,
  forwardDelete: 0x75,
  f4: 0x76,
  end: 0x77,
  f2: 0x78,
  pageDown: 0x79,
  f1: 0x7a,
  left: 0x7b,
  right: 0x7c,
  down: 0x7d,
  up: 0x7e,
} as const;

/** The modifier keys a combination can hold. */
export const MODIFIER_CODES = {
  shift: KEY_CODE.shift,
  control: KEY_CODE.control,
  option: KEY_CODE.option,
  command: KEY_CODE.command,
} as const;

export type Modifier = keyof typeof MODIFIER_CODES;

const MODIFIER_NAMES: Record<string, Modifier> = {
  shift: "shift",
  ctrl: "control",
  control: "control",
  opt: "option",
  option: "option",
  alt: "option",
  cmd: "command",
  command: "command",
  meta: "command",
  super: "command",
};

/** Key names, in lower case and without `_` and `-`: `Page_Down` and `page-down` are `pagedown`. */
const NAMED_KEYS: Record<string, number> = {
  return: KEY_CODE.return,
  enter: KEY_CODE.return,
  tab: KEY_CODE.tab,
  space: KEY_CODE.space,
  spacebar: KEY_CODE.space,
  escape: KEY_CODE.escape,
  esc: KEY_CODE.escape,
  // A Mac's Delete key deletes backwards.
  delete: KEY_CODE.delete,
  backspace: KEY_CODE.delete,
  forwarddelete: KEY_CODE.forwardDelete,
  del: KEY_CODE.forwardDelete,
  up: KEY_CODE.up,
  down: KEY_CODE.down,
  left: KEY_CODE.left,
  right: KEY_CODE.right,
  arrowup: KEY_CODE.up,
  arrowdown: KEY_CODE.down,
  arrowleft: KEY_CODE.left,
  arrowright: KEY_CODE.right,
  uparrow: KEY_CODE.up,
  downarrow: KEY_CODE.down,
  leftarrow: KEY_CODE.left,
  rightarrow: KEY_CODE.right,
  home: KEY_CODE.home,
  end: KEY_CODE.end,
  pageup: KEY_CODE.pageUp,
  pagedown: KEY_CODE.pageDown,
  capslock: KEY_CODE.capsLock,
  keypadenter: KEY_CODE.keypadEnter,
  kpenter: KEY_CODE.keypadEnter,
  f1: KEY_CODE.f1,
  f2: KEY_CODE.f2,
  f3: KEY_CODE.f3,
  f4: KEY_CODE.f4,
  f5: KEY_CODE.f5,
  f6: KEY_CODE.f6,
  f7: KEY_CODE.f7,
  f8: KEY_CODE.f8,
  f9: KEY_CODE.f9,
  f10: KEY_CODE.f10,
  f11: KEY_CODE.f11,
  f12: KEY_CODE.f12,
};

/** Names for the characters that a combination can't spell with '+' itself, or that are awkward in a shell. */
const NAMED_CHARACTERS: Record<string, string> = {
  plus: "+",
  minus: "-",
  equal: "=",
  equals: "=",
  comma: ",",
  period: ".",
  slash: "/",
  backslash: "\\",
  semicolon: ";",
  quote: "'",
  backquote: "`",
  grave: "`",
  bracketleft: "[",
  bracketright: "]",
};

/** The characters a U.S. keyboard types with Shift, and the key that types each. */
const SHIFTED: Record<string, keyof typeof KEY_CODE> = {
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
  _: "-",
  "+": "=",
  "{": "[",
  "}": "]",
  "|": "\\",
  ":": ";",
  '"': "'",
  "<": ",",
  ">": ".",
  "?": "/",
  "~": "`",
};

/** One key stroke: a key, pressed with Shift, Option, both or neither. */
export type Stroke = { code: number; shift: boolean; option?: boolean };

/** The stroke that types a character on a keyboard layout, or null when no single one does. */
export type KeyLayout = (character: string) => Stroke | null;

/** A computer's keyboard: the layout its keys type by, and the one it uses while Command is held, when that is another
 * (as on Dvorak – QWERTY ⌘). */
export type Keyboard = { typing: KeyLayout; command?: KeyLayout };

export class KeyError extends Error {
  override name = "KeyError";
}

function codeOf(character: string): number | undefined {
  return (KEY_CODE as Record<string, number>)[character];
}

/** The stroke that types `character` on a U.S. keyboard, or null when none does. */
export function usKeyboard(character: string): Stroke | null {
  if (character === "\n" || character === "\r") return { code: KEY_CODE.return, shift: false };
  if (character === "\t") return { code: KEY_CODE.tab, shift: false };
  if (character === " ") return { code: KEY_CODE.space, shift: false };
  if (/^[A-Z]$/.test(character)) return { code: codeOf(character.toLowerCase())!, shift: true };
  const plain = /^[a-z0-9`\-=[\]\\;',./]$/.test(character) ? codeOf(character) : undefined;
  if (plain !== undefined) return { code: plain, shift: false };
  const base = Object.hasOwn(SHIFTED, character) ? SHIFTED[character] : undefined;
  return base ? { code: KEY_CODE[base], shift: true } : null;
}

/** The keyboard of a computer that names no layout of its own. */
export const US_KEYBOARD: Keyboard = { typing: usKeyboard };

/** The layout a computer names the keys of: `characters` holds the stroke of each character one key types on it. The
 * keys that type a newline, a tab and a space are the same on every layout. */
export function namedKeyLayout(characters: Record<string, { code: number; shift?: boolean; option?: boolean }>): KeyLayout {
  return (character) => {
    if (/^[\n\r\t ]$/.test(character)) return usKeyboard(character);
    const key = Object.hasOwn(characters, character) ? characters[character]! : null;
    return key && { code: key.code, shift: key.shift === true, ...(key.option ? { option: true } : {}) };
  };
}

/** The stroke that types `character` on a U.S. keyboard. */
export function strokeFor(character: string): Stroke {
  const stroke = usKeyboard(character);
  if (stroke) return stroke;
  throw new KeyError(
    `${JSON.stringify(character)} can't be typed: keys type what a U.S. keyboard's keys type (letters, digits, punctuation, space, tab and newline).`,
  );
}

/** The strokes that type `text` on a U.S. keyboard; the error names the first character that can't be typed. */
export function strokesFor(text: string): Stroke[] {
  return [...text].map((character) => strokeFor(character));
}

/** A key combination: modifiers held while one key is pressed. */
export type Combination = { modifiers: Modifier[]; code: number };

/** The parts of `cmd+shift+4`. A `+` that is the key itself is its last part, as in `cmd++` and `+`. */
function combinationParts(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === "+") return ["+"];
  const plus = /^(.+)\+\s*\+$/s.exec(trimmed);
  const parts = (plus ? plus[1]! : trimmed).split("+").map((part) => part.trim()).filter(Boolean);
  return plus ? [...parts, "+"] : parts;
}

/** Reads a combination such as `cmd+space`, `shift+tab`, `return`, `cmd+shift+4` or `f5`. A single character as the
 * key is the key that types it, so `cmd+?` holds Shift too, but `cmd+S` is `cmd+s`, as menus write it: a letter with
 * modifiers holds Shift only when Shift is named. A modifier alone presses that key. A character the given layout has
 * no key for is a U.S. keyboard's key: macOS reads combinations that way on a layout without Latin letters. */
export function parseCombination(text: string, keyboard: Keyboard = US_KEYBOARD): Combination {
  const parts = combinationParts(text);
  if (parts.length === 0) throw new KeyError("A key is missing: name one, such as return, cmd+space or shift+tab.");
  const keyName = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1).length ? parseModifiers(parts.slice(0, -1).join("+")) : [];
  // One character is a key of its own: `-` and `_` are characters, not a name's separators.
  const single = [...keyName].length === 1, name = keyName.toLowerCase().replace(/[_-]/g, "");
  if (!single && Object.hasOwn(NAMED_KEYS, name)) return { modifiers, code: NAMED_KEYS[name]! };
  const character = single ? (modifiers.length && /^[A-Z]$/.test(keyName) ? keyName.toLowerCase() : keyName) : Object.hasOwn(NAMED_CHARACTERS, name) ? NAMED_CHARACTERS[name]! : null;
  if (character !== null) {
    const layout = (modifiers.includes("command") && keyboard.command) || keyboard.typing;
    const stroke = layout(character) ?? strokeFor(character);
    if (stroke.shift && !modifiers.includes("shift")) modifiers.push("shift");
    if (stroke.option && !modifiers.includes("option")) modifiers.push("option");
    return { modifiers, code: stroke.code };
  }
  const alone = Object.hasOwn(MODIFIER_NAMES, name) ? MODIFIER_NAMES[name] : undefined;
  if (alone && parts.length === 1) return { modifiers: [], code: MODIFIER_CODES[alone] };
  throw new KeyError(
    `${keyName} isn't a key this knows: use a character, return, tab, space, escape, delete, forwarddelete, up, down, left, right, home, end, pageup, pagedown or f1 to f12.`,
  );
}

/** Combinations to press one after the other, separated by spaces: `tab tab return`. Spaces around a `+` belong to its
 * combination, as in `cmd + space`. */
export function parseCombinations(text: string, keyboard: Keyboard = US_KEYBOARD): Combination[] {
  const presses = text.trim().replace(/\s*\+\s*/g, "+").split(/\s+/).filter(Boolean);
  if (!presses.length) throw new KeyError("A key is missing: name one, such as return, cmd+space or shift+tab.");
  return presses.map((press) => parseCombination(press, keyboard));
}

/** Whether any of these combinations names its key by a character, which the keyboard layout decides the place of. */
export function namesCharacters(text: string): boolean {
  return text.trim().replace(/\s*\+\s*/g, "+").split(/\s+/).some((press) => {
    const key = combinationParts(press).at(-1) ?? "";
    return [...key].length === 1 || Object.hasOwn(NAMED_CHARACTERS, key.toLowerCase().replace(/[_-]/g, ""));
  });
}

/** Modifier keys to hold, such as `cmd` or `cmd+shift`. */
export function parseModifiers(text: string): Modifier[] {
  const modifiers: Modifier[] = [];
  for (const part of text.split(/[+\s,]+/).filter(Boolean)) {
    const name = part.toLowerCase();
    const modifier = Object.hasOwn(MODIFIER_NAMES, name) ? MODIFIER_NAMES[name] : undefined;
    if (!modifier) throw new KeyError(`${part} isn't a modifier: use cmd, option, control or shift.`);
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  if (!modifiers.length) throw new KeyError("A modifier is missing: use cmd, option, control or shift.");
  return modifiers;
}
