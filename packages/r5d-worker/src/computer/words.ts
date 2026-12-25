/**
 * Finding words on a screen, in the lines a text recognizer read there.
 *
 * The recognizer reads what is drawn, which differs from what an agent means
 * by "Save" in four ways, each handled here:
 *
 * - It joins neighbouring labels into one line, such as the menus of a menu
 *   bar or the cells of a table row. A line is split into labels where the
 *   gap between two words is wider than text sets between words.
 * - It reads icons as characters: a magnifier as `Q` (`Q Search`), a round
 *   icon as `•` (`• Terminal`). Such pieces at a label's ends don't count.
 * - It gives plain characters for typographic ones (`Choose App...`,
 *   `Don't Allow`), and case varies, so both compare as equal.
 * - It misreads now and then (`Spotliaht`). That is never taken for a match:
 *   the lines most like the words are named instead, for the agent to choose.
 *
 * It says how certain it is of a line. Of those it doubts, only what is text
 * all the same becomes a label: small grey text, which it reads right.
 *
 * Words that are found several times are never picked from: every place is
 * answered, and the caller refuses.
 */
import type { ComputerTextLine } from "@ricsam/r5d-api/computer";

/** A line as it was read, with the box of each of its words, and how certain the recognizer is of it, from 0 to 1. */
export type ReadLine = ComputerTextLine & { words?: ComputerTextLine[]; confidence?: number };
/** A text of its own on the screen: its box, its words' boxes, and whether the recognizer is sure of it, or doubts it. */
export type Label = ComputerTextLine & { words: ComputerTextLine[]; sure: boolean; doubted: boolean };

/** Labels are read with a confidence of 1. At 0.5 stand small or dim texts, single digits and icons taken for characters,
 * at 0.3 icons and signs (`4口` for an icon, `我W` for ⌘W in a menu) beside small grey text (`No.47 >`). */
const SURE = 0.9;
const READ = 0.4;

/** Words further apart than this many line heights belong to different labels. Text sets a quarter to a half between
 * words, a menu bar well over one between menus. */
const LABEL_GAP = 0.8;
/** How alike a line must be to the words, from 0 to 1, to be named as close. */
const CLOSE = 0.6;

function unite(words: readonly ComputerTextLine[]): ComputerTextLine {
  const x = Math.min(...words.map((word) => word.x)), y = Math.min(...words.map((word) => word.y));
  return {
    text: words.map((word) => word.text).join(" "),
    x,
    y,
    width: Math.max(...words.map((word) => word.x + word.width)) - x,
    height: Math.max(...words.map((word) => word.y + word.height)) - y,
  };
}

/** A line's words, their boxes taken in proportion to their length when the recognizer gave none. */
function wordsOf(line: ReadLine): ComputerTextLine[] {
  if (line.words?.length) return line.words;
  const length = Math.max(1, line.text.length);
  return [...line.text.matchAll(/\S+/g)].map((match) => ({
    text: match[0],
    x: Math.round(line.x + (line.width * match.index) / length),
    y: line.y,
    width: Math.round((line.width * match[0].length) / length),
    height: line.height,
  }));
}

/** Labels row by row, each row from the left: the tops of the lines in one row differ by a pixel or two, so that lines
 * sorted by them come in a jumble. */
function inRows(labels: Label[]): Label[] {
  const middle = (label: Label) => label.y + label.height / 2, rows: Label[][] = [];
  for (const label of labels.sort((a, b) => middle(a) - middle(b))) {
    const row = rows.at(-1);
    if (row && middle(label) - middle(row[0]!) <= Math.min(label.height, row[0]!.height) / 2) row.push(label);
    else rows.push([label]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
}

/** The labels of the lines, in reading order, without the icons and signs that the recognizer only guessed at. */
export function labelsOf(lines: readonly ReadLine[]): Label[] {
  const labels = lines.flatMap((line) => {
    const parts: ComputerTextLine[][] = [];
    for (const word of wordsOf(line)) {
      const last = parts.at(-1)?.at(-1);
      // Either way round: a line of a right-to-left script starts at its right end.
      const gap = last ? Math.max(word.x - (last.x + last.width), last.x - (word.x + word.width)) : 0;
      if (last && gap <= LABEL_GAP * line.height) parts.at(-1)!.push(word);
      else parts.push([word]);
    }
    const confidence = line.confidence ?? 1, doubted = confidence < READ;
    return parts.filter((words) => !doubted || readsAsText(words)).map((words) => ({ ...unite(words), words, sure: confidence >= SURE, doubted }));
  });
  return inRows(labels);
}

/** Text as it is compared: without case and accents, and typographic characters as plain ones. */
export function plain(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201a\u201b\u2032\u00b4`]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    // Also `…` to `...`, ligatures to their letters, and accented letters to the letter and its mark.
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
/** `plain`, without what stands around a word (`Save…`, `(Save)`) and with the characters that look the same in a
 * screen's font as one: `I`, `l`, `1` and `|`, and `O` and `0`. */
function loose(text: string): string {
  return plain(text.replace(/[I1|]/g, "l").replace(/0/g, "O")).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

const holdsLetters = (text: string) => /[\p{L}\p{N}]/u.test(text);
/** Two letters or digits at least: an icon can read as one with full confidence (`O`). */
const isText = (text: string) => /[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(text);
/** Whether a piece before a label's words is likely an icon: one character, or signs alone. After them a digit is
 * likely part of the label (`Untitled 2`). */
const iconBefore = (text: string) => [...text].length === 1 || !holdsLetters(text);
const iconAfter = (text: string) => !holdsLetters(text) || ([...text].length === 1 && !/\p{N}/u.test(text));

/** A label's words without the icons at its ends. */
function withoutIcons(words: readonly ComputerTextLine[]): ComputerTextLine[] {
  const rest = [...words];
  while (rest.length > 1 && iconBefore(plain(rest[0]!.text))) rest.shift();
  while (rest.length > 1 && iconAfter(plain(rest.at(-1)!.text))) rest.pop();
  return rest;
}

const IDEOGRAPH = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Whether words that the recognizer doubts are text all the same: three letters or digits at least. The signs of a
 * menu's shortcut read as one or two ideographs beside a letter (`合就P` for ⇧⌘P), which no text is. */
function readsAsText(words: readonly ComputerTextLine[]): boolean {
  const letters = withoutIcons(words).flatMap((word) => word.text.match(/[\p{L}\p{N}]/gu) ?? []);
  const ideographs = letters.filter((letter) => IDEOGRAPH.test(letter)).length;
  return letters.length >= 3 && (ideographs === 0 || ideographs === letters.length);
}

type Piece = { key: string; word: number };
/** Where `wanted` stands in a label's pieces, as ranges of its words: anywhere, or (`whole`) only when nothing but
 * icons stands beside it. */
function runs(pieces: readonly Piece[], wanted: readonly string[], whole: boolean): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  for (let from = 0; from + wanted.length <= pieces.length; from += 1) {
    if (!wanted.every((word, index) => pieces[from + index]!.key === word)) continue;
    const to = from + wanted.length;
    if (whole && !(pieces.slice(0, from).every((piece) => iconBefore(piece.key)) && pieces.slice(to).every((piece) => iconAfter(piece.key)))) continue;
    found.push([pieces[from]!.word, pieces[to - 1]!.word + 1]);
  }
  return found;
}
/** Where `wanted` stands in a label's text between signs or spaces, such as `OttiHelper` in `OttiHelper.pkg`. */
function contained(label: Label, wanted: string): Array<[number, number]> {
  const keys = label.words.map((word) => plain(word.text)), text = keys.join(" "), found: Array<[number, number]> = [];
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const before = text[at - 1], after = text[at + wanted.length];
    if ((before && holdsLetters(before) && holdsLetters(wanted[0]!)) || (after && holdsLetters(after) && holdsLetters(wanted.at(-1)!))) continue;
    const wordAt = (offset: number) => {
      let end = 0;
      return keys.findIndex((key) => (end += key.length + 1) > offset);
    };
    found.push([wordAt(at), wordAt(at + wanted.length - 1) + 1]);
  }
  return found;
}

/** A place the words are at: their box, and the text of the label they are in. */
export type Place = ComputerTextLine;

/** The places the words are at. Labels that the recognizer doubts count only where no other holds the words. */
export function placesOf(words: string, labels: readonly Label[]): Place[] {
  const places = placesAmong(words, labels.filter((label) => !label.doubted));
  return places.length ? places : placesAmong(words, labels.filter((label) => label.doubted));
}
/** A label that is the words comes before one that only holds them, so that `Continue` is the button and not a sentence
 * about it; and the words as they are before the words read loosely. */
function placesAmong(words: string, labels: readonly Label[]): Place[] {
  const exact = plain(words).split(" ").filter(Boolean), free = words.trim().split(/\s+/).map(loose).filter(Boolean);
  if (!exact.length) return [];
  const pieces = (label: Label, key: (text: string) => string): Piece[] =>
    label.words.map((word, index) => ({ key: key(word.text), word: index })).filter((piece) => piece.key);
  const ways: Array<(label: Label) => Array<[number, number]>> = [
    (label) => runs(pieces(label, plain), exact, true),
    (label) => (free.length ? runs(pieces(label, loose), free, true) : []),
    (label) => runs(pieces(label, plain), exact, false),
    (label) => (free.length ? runs(pieces(label, loose), free, false) : []),
    (label) => contained(label, exact.join(" ")),
  ];
  for (const way of ways) {
    const places: Place[] = [];
    for (const label of labels) {
      for (const [from, to] of way(label)) {
        const place = { ...unite(label.words.slice(from, to)), text: label.text };
        // The same text read twice is one place.
        if (!places.some((other) => other.text === place.text && Math.abs(other.x - place.x) < place.height / 2 && Math.abs(other.y - place.y) < place.height / 2)) places.push(place);
      }
    }
    if (places.length) return places;
  }
  return [];
}

/** The text at a point, such as that of the button it is on: the label whose box, with the room a button leaves around
 * its text, holds the point. Null where there is none, as on a switch or a picture, or where the recognizer isn't sure:
 * no text says less than a wrong one. */
export function textAt(point: { x: number; y: number }, labels: readonly Label[]): string | null {
  let best: { text: string; away: number } | null = null;
  for (const label of labels) {
    const text = withoutIcons(label.words).map((word) => word.text).join(" ").trim();
    if (!label.sure || !isText(text)) continue;
    const beside = Math.max(label.x - point.x, point.x - (label.x + label.width), 0), above = Math.max(label.y - point.y, point.y - (label.y + label.height), 0);
    if (beside > label.height || above > label.height / 2) continue;
    if (!best || beside + above < best.away) best = { text, away: beside + above };
  }
  return best?.text ?? null;
}

/** Lines under each other, put together: what a text reads as that goes over several lines. */
function paragraphs(lines: readonly ReadLine[]): string[] {
  const open: Array<{ text: string; last: ReadLine }> = [];
  for (const line of [...lines].sort((a, b) => a.y - b.y)) {
    const middle = (of: ReadLine) => of.x + of.width / 2;
    const above = open.find(({ last }) => {
      const down = line.y - last.y;
      return down > last.height / 2 && down < last.height * 2.5 && (Math.abs(last.x - line.x) < line.height || Math.abs(middle(last) - middle(line)) < line.height);
    });
    if (above) Object.assign(above, { text: `${above.text} ${line.text}`, last: line });
    else open.push({ text: line.text, last: line });
  }
  return open.map((paragraph) => paragraph.text);
}

/** Whether the words show anywhere on the screen, also as a text that goes over several lines. */
export function showsWords(words: string, lines: readonly ReadLine[], labels = labelsOf(lines)): boolean {
  if (placesOf(words, labels).length > 0) return true;
  const wanted = plain(words);
  return wanted.includes(" ") && paragraphs(lines).some((paragraph) => plain(paragraph).includes(wanted));
}

/** How many single-character changes make `a` into `b`. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next.push(Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}
/** How alike the words and the part of a label most like them are, from 0 to 1. */
function likeness(wanted: string, label: Label): number {
  const keys = label.words.map((word) => plain(word.text)), count = wanted.split(" ").length;
  const alike = (text: string) => 1 - distance(wanted, text) / Math.max(1, wanted.length, text.length);
  let best = alike(keys.join(" "));
  for (const size of [count - 1, count, count + 1])
    for (let from = 0; size > 0 && from + size <= keys.length; from += 1) best = Math.max(best, alike(keys.slice(from, from + size).join(" ")));
  return best;
}
/** The labels, those most like the words first and the others in their order, and how many are like them. */
export function closestTo(words: string, labels: readonly Label[]): { labels: Label[]; close: number } {
  const wanted = plain(words);
  const rated = labels.map((label) => ({ label, likeness: likeness(wanted, label) }));
  const close = rated.filter((entry) => entry.likeness >= CLOSE).sort((a, b) => b.likeness - a.likeness);
  return { labels: [...close, ...rated.filter((entry) => entry.likeness < CLOSE)].map((entry) => entry.label), close: close.length };
}
