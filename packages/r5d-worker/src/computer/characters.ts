/**
 * Characters typed without a key, for what no key of the keyboard layout types:
 * macOS lets a program that may control the computer hand an app any character
 * as a press of a key. It takes a millisecond and leaves the clipboard alone.
 * Every password field takes it, also one that refuses a paste, and an input
 * method lets it pass. An iPhone in the iOS Simulator doesn't take it: it is
 * told the key and not the character.
 *
 * The app that the worker runs in, such as Terminal, needs the permission
 * named Accessibility (System & App Protection Override on macOS 27), for the
 * whole Mac and not for chosen apps only. macOS says whether it has that
 * without asking anybody, and nothing here ever asks for it. Without it these
 * characters are pasted.
 */
import { z } from "zod";
import { MacScript } from "./mac-script";
import { SIMULATOR } from "./simulator";

/** The most UTF-16 units that one press of a key takes. */
const PRESS_UNITS = 20;
/** Later than this after they were asked for they aren't typed any more, and the script has that much longer to say so:
 * what is pasted instead must not come twice. */
const TYPED_WITHIN_MS = 1_000;
const SAYS_SO_MS = 500;

/** Types the characters of a question, each by its UTF-16 units, unless it is too late, this program may not, or the
 * Simulator is in front. */
const TYPE_CHARACTERS = `
ObjC.import("AppKit");
for (const [name, types] of Object.entries({
  AXIsProcessTrusted: ["bool", []],
  CGPreflightPostEventAccess: ["bool", []],
  CGEventCreateKeyboardEvent: ["void *", ["void *", "unsigned short", "bool"]],
  CGEventSetFlags: ["void", ["void *", "unsigned long long"]],
  CGEventKeyboardSetUnicodeString: ["void", ["void *", "unsigned long", "unsigned short *"]],
  CGEventPost: ["void", ["unsigned int", "void *"]],
  CFRelease: ["void", ["void *"]],
  calloc: ["unsigned short *", ["unsigned long", "unsigned long"]],
})) ObjC.bindFunction(name, types);
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput, output = $.NSFileHandle.fileHandleWithStandardOutput, units = $.calloc(${PRESS_UNITS}, 2);
  const type = ({ until, characters }) => {
    // It hears here what changed since: which app is in front, and whether it is still trusted.
    $.NSRunLoop.currentRunLoop.runModeBeforeDate($.NSDefaultRunLoopMode, $.NSDate.dateWithTimeIntervalSinceNow(0.001));
    // Once it was allowed, the first goes on to say so.
    if (!$.CGPreflightPostEventAccess() || !$.AXIsProcessTrusted()) return "not allowed";
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!front.isNil() && ObjC.unwrap(front.bundleIdentifier) === "${SIMULATOR}") return "simulator";
    if (Date.now() > until) return "late";
    for (const character of characters) {
      character.forEach((unit, at) => (units[at] = unit));
      for (const down of [true, false]) {
        const event = $.CGEventCreateKeyboardEvent(null, 0, down);
        $.CGEventSetFlags(event, 0);
        $.CGEventKeyboardSetUnicodeString(event, character.length, units);
        $.CGEventPost(0, event);
        $.CFRelease(event);
      }
    }
    return "typed";
  };
  for (let read = "", data; Number((data = input.availableData).length); ) {
    const lines = (read + ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding))).split("\\n");
    read = lines.pop();
    for (const line of lines) output.writeData($(JSON.stringify(type(JSON.parse(line))) + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  }
}`;
const Answer = z.enum(["typed", "not allowed", "simulator", "late"]);

export class Characters {
  private readonly script: MacScript<z.infer<typeof Answer>>;

  constructor(log: (line: string) => void) {
    this.script = new MacScript(TYPE_CHARACTERS, Answer, TYPED_WITHIN_MS + SAYS_SO_MS, (why) => log(`computer: characters that no key types couldn't be typed without one and are pasted: ${why}`));
  }

  /** Types them. False when they weren't: they have to be pasted. */
  async type(text: string): Promise<boolean> {
    const characters = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].flatMap(({ segment }) => (segment.length <= PRESS_UNITS ? [segment] : [...segment]));
    const units = characters.map((character) => Array.from({ length: character.length }, (_, at) => character.charCodeAt(at)));
    return (await this.script.ask(JSON.stringify({ until: Date.now() + TYPED_WITHIN_MS, characters: units }))) === "typed";
  }
  close(): void {
    this.script.close();
  }
}
