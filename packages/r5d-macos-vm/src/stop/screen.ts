// Tells from the text on a VM's screen what macOS shows while it shuts down. The text comes from recognition on this Mac,
// so a letter may be wrong, a sentence spans several lines, and what lies behind a dialog is read with it.
import type { TextLine } from "../kvm/control";
import type { ScreenPoint } from "../kvm/screen";
import type { ShutdownWords } from "./macos-words";

/** What macOS shows, and where to click for it to go on. */
export type ShutdownScreen =
  /** The question whether to shut down now. Shut Down is its default button, which Return presses when recognition misses
   * the label. */
  | { kind: "confirm"; button: ScreenPoint | null }
  /** Terminal's question whether to end what runs in the worker's window. */
  | { kind: "worker-window"; button: ScreenPoint }
  /** An app didn't quit, so macOS stopped shutting down: its message, and the button to go on. */
  | { kind: "interrupted"; message: string; button: ScreenPoint | null }
  /** The menu of the login window's power button. */
  | { kind: "power-menu"; button: ScreenPoint }
  /** The login window, or the screen of a locked session: where its power button is. */
  | { kind: "login-window"; button: ScreenPoint };

/** The worker's Terminal window runs this script, whose name is in the window's title. */
const WORKER_SCRIPT = /start-worker\.command/i;
/** A Terminal window's title: `otti — start-worker.command — node ◂ start-worker.command — 120×30`. It ends with the
 * window's size, which a notification at the top right of the screen can cover or spoil. What the worker writes about the
 * VM's screen, `… (1200×736)`, isn't one. */
const TERMINAL_TITLE = /(?<![\d(])\d{2,3}\s?[×x]\s?\d{2,3}[^\w)]*$|\s[-–—]\s.*[-–—]\s?(\d{1,3}\S{0,5})?$/i;
const CLOCK = /^\d{1,2}\s?[:.]\s?\d{2}$/;

const center = (line: TextLine): ScreenPoint => ({ x: Math.round(line.x + line.width / 2), y: Math.round(line.y + line.height / 2) });
const bottom = (line: TextLine) => line.y + line.height;
const overlaps = (left: TextLine, right: TextLine) => left.x < right.x + right.width && right.x < left.x + left.width;

/** Letters and digits only, lowercase and without accents: recognition loses and invents the rest. */
export function plain(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Whether `text` holds `part`, both plain, with at most one wrong letter in eight. */
function holds(text: string, part: string): boolean {
  if (text.includes(part)) return true;
  const allowed = Math.floor(part.length / 8);
  if (!allowed) return false;
  // One of that many pieces and one more must be right: most texts have none, and need no closer look.
  const size = Math.floor(part.length / (allowed + 1));
  if (!Array.from({ length: allowed + 1 }, (_, index) => part.slice(index * size, (index + 1) * size)).some((piece) => text.includes(piece))) return false;
  // The fewest letters that change `part` into a piece of `text`.
  let previous = new Array<number>(text.length + 1).fill(0);
  for (let row = 1; row <= part.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= text.length; column += 1) {
      const same = part[row - 1] === text[column - 1] ? 0 : 1;
      current.push(Math.min(previous[column]! + 1, current[column - 1]! + 1, previous[column - 1]! + same));
    }
    previous = current;
  }
  return Math.min(...previous) <= allowed;
}

/** Whether `text` reads as the button `label`, one letter of a longer one aside. */
function reads(text: string, label: string): boolean {
  const left = plain(text);
  const right = plain(label);
  if (!right || Math.abs(left.length - right.length) > 1) return false;
  return left === right || (right.length >= 8 && holds(left, right));
}

/** The lines that go on under `first`: each close below the one before, and as far left or centered like it. */
function paragraphFrom(lines: readonly TextLine[], first: TextLine): TextLine[] {
  const paragraph = [first];
  for (const line of lines) {
    const last = paragraph[paragraph.length - 1]!;
    const near = line.height * 1.5;
    if (line.y <= last.y || line.y - bottom(last) > near || !overlaps(line, last)) continue;
    if (Math.abs(line.x - last.x) <= near || Math.abs(center(line).x - center(last).x) <= near) paragraph.push(line);
    if (paragraph.length === 8) break;
  }
  return paragraph;
}

/** The lines that say `sentence`, in which `%@` stands for a name; null when none do. */
function sentenceLines(lines: readonly TextLine[], sentence: string): TextLine[] | null {
  const parts = sentence.split("%@").map(plain).filter((part) => part.length > 3);
  if (parts.length === 0) return null;
  for (const first of lines) {
    // The sentence begins on its first line.
    if (!parts[0]!.startsWith(plain(first.text).slice(0, 3)) && !sentence.startsWith("%@") && !/^\W*%@/.test(sentence)) continue;
    const paragraph = paragraphFrom(lines, first);
    for (let length = 1; length <= paragraph.length; length += 1) {
      const said = plain(paragraph.slice(0, length).map((line) => line.text).join(" "));
      if (!parts.every((part) => holds(said, part))) continue;
      // The name at the end may stand on a line of its own.
      const nameFollows = /%@\W*$/.test(sentence) && said.endsWith(parts[parts.length - 1]!.slice(-6));
      return paragraph.slice(0, nameFollows ? length + 1 : length);
    }
  }
  return null;
}

/** The line that reads as the button `label` under `text` and near it, the nearest first. */
function buttonBelow(lines: readonly TextLine[], text: readonly TextLine[], label: string): TextLine | null {
  const last = text[text.length - 1]!;
  const height = Math.max(...text.map((line) => line.height));
  const left = Math.min(...text.map((line) => line.x)) - height * 12;
  const right = Math.max(...text.map((line) => line.x + line.width)) + height * 12;
  const near = lines.filter((line) => {
    const { x } = center(line);
    return line.y > last.y && line.y - bottom(last) < height * 22 && x > left && x < right && reads(line.text, label);
  });
  return near.sort((one, other) => one.y - other.y)[0] ?? null;
}

/** What macOS shows, when it is something that keeps it from shutting down; null for anything else. */
export function readShutdownScreen(
  lines: readonly TextLine[],
  words: readonly ShutdownWords[],
  screen: { width: number; height: number },
): ShutdownScreen | null {
  const sorted = [...lines].sort((one, other) => one.y - other.y || one.x - other.x);
  for (const language of words) {
    const question = sentenceLines(sorted, language.confirm);
    if (question) {
      const shutDown = buttonBelow(sorted, question, language.shutDown);
      // A text that quotes the question has no buttons under it. One of them will do: recognition misses labels on the
      // glass of macOS's dialogs, three of these four at once now and then, for as long as what is behind stands still.
      if (shutDown || [language.cancel, language.restart, language.sleep].some((label) => label && buttonBelow(sorted, question, label))) {
        return { kind: "confirm", button: shutDown ? center(shutDown) : null };
      }
    }
  }
  for (const language of words) {
    const question = sentenceLines(sorted, language.terminalQuestion);
    const terminate = question && buttonBelow(sorted, question, language.terminate);
    // Its Cancel isn't always read: recognition misses small labels now and then, the same ones at every try.
    if (question && terminate && isWorkerWindow(sorted, question[0]!)) return { kind: "worker-window", button: center(terminate) };
  }
  for (const language of words) {
    for (const template of language.interrupted) {
      const message = sentenceLines(sorted, template);
      const tryAgain = message && buttonBelow(sorted, message, language.tryAgain);
      if (message && (tryAgain || buttonBelow(sorted, message, language.cancel))) {
        return { kind: "interrupted", message: message.map((line) => line.text.trim()).join(" "), button: tryAgain ? center(tryAgain) : null };
      }
    }
  }
  for (const language of words) {
    // The power button's menu, at the top right of the login window: Restart, Shut Down and Sleep under each other.
    const corner = sorted.filter((line) => line.x > screen.width * 0.7 && line.y < screen.height * 0.25);
    const shutDown = corner.find((line) => reads(line.text, language.shutDown));
    if (shutDown && [language.restart, language.sleep].every((label) => corner.some((line) => reads(line.text, label) && overlaps(line, shutDown)))) {
      return { kind: "power-menu", button: center(shutDown) };
    }
  }
  // The login window and a locked session show the time in large digits at the top, and no menu bar.
  const clock = sorted.find((line) => CLOCK.test(line.text.trim()) && line.y < screen.height * 0.35 && line.height > screen.height * 0.07);
  if (clock) {
    // Its power button is the rightmost of the icons at the top right, 40 points from the edge and 16 from the top. The
    // digits are 83 pixels tall on a screen whose points are one pixel, and twice that on a HiDPI one.
    const scale = clock.height > 125 ? 2 : 1;
    return { kind: "login-window", button: { x: screen.width - 40 * scale, y: 16 * scale } };
  }
  return null;
}

/** Whether Terminal's question whose first line is `question` is about the worker's window: the nearest Terminal title
 * above it is the worker's. */
function isWorkerWindow(lines: readonly TextLine[], question: TextLine): boolean {
  const titles = lines.filter((line) => bottom(line) <= question.y && TERMINAL_TITLE.test(line.text.trim()) && line.x < question.x + question.width);
  const nearest = titles[titles.length - 1];
  return nearest !== undefined && WORKER_SCRIPT.test(nearest.text);
}
