/**
 * The characters a keyboard layout types with a dead key: an accent first,
 * which types nothing by itself, then the letter it goes on. So a U.S.
 * keyboard types ä (option+u, a) and é (option+e, e). The program (program.ts)
 * names what a single key types, and no more.
 *
 * macOS knows them (`UCKeyTranslate`). /usr/bin/osascript asks it, which every
 * Mac has and which needs no permission for this. That takes 0.15 s, 0.35 s on
 * a layout with many accents, and is done once for each layout.
 */
import { z } from "zod";
import type { Stroke } from "@ricsam/r5d-api/computer-keys";
import { run } from "./program";

/** The strokes of each character that takes more than one. */
export type DeadKeys = ReadonlyMap<string, readonly Stroke[]>;
export const NO_DEAD_KEYS: DeadKeys = new Map();

const READ_TIMEOUT_MS = 10_000;
/** A layout that couldn't be read is read again after this long. */
const AGAIN_MS = 60_000;

/** Modifier keys as `UCKeyTranslate` takes them. */
const SHIFT = 2;
const OPTION = 8;
/**
 * Prints the strokes of the characters, each a key code and its modifiers, for the layout with the given ID.
 *
 * It presses every key after every accent it finds, and again after those of a second accent (Greek has letters with
 * two). `UCKeyTranslate` tells the accent that waits in the lower half of its state, and in the upper half the one that
 * it has just used. Layouts with more accents than any language has mean something else by them, such as the digits of a
 * character's number (Unicode Hex Input).
 */
const READ_DEAD_KEYS = `
ObjC.import("Carbon");
function run([id]) {
  ObjC.bindFunction("TISCreateInputSourceList", ["id", ["id", "bool"]]);
  ObjC.bindFunction("TISGetInputSourceProperty", ["id", ["id", "id"]]);
  ObjC.bindFunction("UCKeyTranslate", ["int", ["void *", "unsigned short", "unsigned short", "unsigned int", "unsigned int", "unsigned int", "unsigned int *", "unsigned long", "unsigned long *", "unsigned short *"]]);
  const room = (type) => (ObjC.bindFunction("calloc", [type, ["unsigned long", "unsigned long"]]), $.calloc(16, 8));
  const waits = room("unsigned int *"), length = room("unsigned long *"), units = room("unsigned short *");
  const source = $.TISCreateInputSourceList($({ TISPropertyInputSourceID: id }), true).objectAtIndex(0);
  const layout = $.TISGetInputSourceProperty(source, $("TISPropertyUnicodeKeyLayoutData")).bytes, keyboard = $.LMGetKbdType();
  const found = {}, seen = new Set();
  for (let accents = [{ accent: 0, strokes: [] }], more; accents.length && accents.length <= 50; accents = more) {
    more = [];
    for (const before of accents)
      for (const modifiers of [0, ${SHIFT}, ${OPTION}, ${SHIFT | OPTION}])
        for (let code = 0; code <= 50; code += 1) {
          waits[0] = before.accent;
          if ($.UCKeyTranslate(layout, code, 0, modifiers, keyboard, 0, waits, 16, length, units) !== 0) continue;
          const accent = Number(waits[0]) & 0xffff, strokes = [...before.strokes, [code, modifiers]];
          if (accent) {
            if (!seen.has(accent)) more.push({ accent, strokes });
            seen.add(accent);
            continue;
          }
          const text = Array.from({ length: Number(length[0]) }, (_, index) => String.fromCharCode(units[index])).join("").normalize("NFC");
          if (strokes.length > 1 && [...text].length === 1 && text >= " " && !(text in found)) found[text] = strokes;
        }
  }
  return JSON.stringify(found);
}`;
const Found = z.record(z.string().min(1).max(2), z.array(z.tuple([z.number().int().min(0).max(127), z.number().int().min(0).max(SHIFT | OPTION)])).min(2).max(4));

const layouts = new Map<string, Promise<DeadKeys>>();

/** The dead keys of a layout, by its ID: none on another system than macOS, or when it can't be read. */
export function deadKeys(layout: string | undefined, log: (line: string) => void): Promise<DeadKeys> {
  if (process.platform !== "darwin" || !layout) return Promise.resolve(NO_DEAD_KEYS);
  let keys = layouts.get(layout);
  if (!keys) {
    keys = read(layout).catch((error: unknown) => {
      log(`computer: macOS didn't say how letters with accents are typed on ${layout} (${error instanceof Error ? error.message.slice(0, 300) : String(error)}); they are pasted`);
      setTimeout(() => layouts.delete(layout), AGAIN_MS).unref?.();
      return NO_DEAD_KEYS;
    });
    layouts.set(layout, keys);
  }
  return keys;
}

async function read(layout: string): Promise<DeadKeys> {
  const found = Found.parse(JSON.parse(await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", READ_DEAD_KEYS, layout], READ_TIMEOUT_MS)));
  return new Map(
    Object.entries(found).map(([character, strokes]) => [
      character,
      strokes.map(([code, modifiers]): Stroke => ({ code, shift: (modifiers & SHIFT) !== 0, ...(modifiers & OPTION ? { option: true } : {}) })),
    ]),
  );
}
