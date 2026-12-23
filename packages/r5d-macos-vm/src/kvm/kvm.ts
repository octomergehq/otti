// `r5d-macos-vm kvm …`: the screen, keyboard and pointer of a running VM, for
// people's scripts and for agents (computer use). The VM's runner reads the
// guest's screen and sends input to the VM's own virtual keyboard and pointing
// device (VMKVM in the native app); these commands reach it on its control
// socket. They need no permission on the Mac and nothing in the guest, and
// work from the first boot screen on.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withCommandNames, type CommandNames } from "@ricsam/r5d-api/command-names";
import { controlSocketPath, requestRuntime, VmNotRunningError, type InputEvent, type RuntimeRequest, type RuntimeResponse, type ScreenRegion, type ScreenSize } from "./control";
import { KEY_CODE, KeyError, MODIFIER_CODES, parseCombination, strokesFor, type Combination } from "./keys";

export const KVM_HELP = `Usage: r5d-macos-vm kvm <action> [arguments] [options]

The screen, keyboard and pointer of a running VM, from its first boot screen
on, with nothing installed in the guest.

Actions:
  screenshot [--out <file.png>|-]        Save the screen as a PNG (default: a
                                         new file in the temporary folder) and
                                         print where, with its size
  click <x> <y> [--button left|right|middle] [--count <n>]
  move <x> <y>                           Move the pointer
  drag <x1> <y1> <x2> <y2> [--button left|right|middle]
  scroll <x> <y> up|down|left|right [<steps>]
  type <text> | --stdin                  Type text (U.S. keyboard layout)
  key <combination>...                   Press keys: return, escape, tab,
                                         cmd+space, cmd+shift+4, ctrl+c, f5…
  text [--region <x>,<y>,<width>,<height>]
                                         Read the text on the screen, on this
                                         Mac (English): one line each, after
                                         its box (x y width height)

Options:
  --name <name>          The VM (default otti-macos)
  --max-width <pixels>   Scale screenshots down to fit this width, and read
  --max-height <pixels>  coordinates in that scaled space (give the same values
                         to every command)
  --json                 Print the result as JSON
  --state-root <path>    The VM storage folder, as the VM was started with

Coordinates are screen pixels from the top left, as screenshots show them.
`;

const DEFAULT_VM = "otti-macos";
const VM_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const ACTIONS = ["screenshot", "click", "move", "drag", "scroll", "type", "key", "text"];
/** Pointer buttons, as the VM's pointing device takes them. */
const BUTTONS = { left: 1, right: 2, middle: 4 } as const;
/** The most characters one request to the runner types (about 15 seconds of typing). */
const TYPED_PER_REQUEST = 500;

export class KvmUsageError extends Error {
  override name = "KvmUsageError";
}

type KvmRequest = {
  action: string;
  name: string;
  stateRoot?: string;
  json: boolean;
  maxWidth?: number;
  maxHeight?: number;
  out?: string;
  region?: string;
  button: keyof typeof BUTTONS;
  count: number;
  stdin: boolean;
  positionals: string[];
};

function positiveInteger(value: string | undefined, option: string): number {
  const parsed = Number(value);
  if (!value || !Number.isInteger(parsed) || parsed <= 0) throw new KvmUsageError(`${option} takes a positive whole number.`);
  return parsed;
}

/** Reads `kvm`'s arguments (without the word kvm). Options may come anywhere; `--` ends them. */
export function parseKvmArguments(args: readonly string[]): KvmRequest {
  const request: KvmRequest = { action: "", name: DEFAULT_VM, json: false, button: "left", count: 1, stdin: false, positionals: [] };
  const values = ["--name", "--state-root", "--max-width", "--max-height", "--out", "--button", "--count", "--region"];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      request.positionals.push(...args.slice(index + 1));
      break;
    }
    if (values.includes(arg)) {
      const value = args[index + 1];
      if (value === undefined) throw new KvmUsageError(`Missing value for ${arg}.`);
      index += 1;
      if (arg === "--name") request.name = value;
      else if (arg === "--state-root") request.stateRoot = value;
      else if (arg === "--max-width") request.maxWidth = positiveInteger(value, arg);
      else if (arg === "--max-height") request.maxHeight = positiveInteger(value, arg);
      else if (arg === "--out") request.out = value;
      else if (arg === "--region") request.region = value;
      else if (arg === "--count") request.count = positiveInteger(value, arg);
      else if (arg === "--button") {
        if (value !== "left" && value !== "right" && value !== "middle") throw new KvmUsageError("--button is left, right or middle.");
        request.button = value;
      }
      continue;
    }
    if (arg === "--json") request.json = true;
    else if (arg === "--stdin") request.stdin = true;
    else if (arg.startsWith("--")) throw new KvmUsageError(`Unknown option ${arg}.`);
    else if (!request.action) request.action = arg;
    else request.positionals.push(arg);
  }
  if (!request.action) throw new KvmUsageError(`Name an action: ${ACTIONS.join(", ")}.`);
  if (!ACTIONS.includes(request.action)) throw new KvmUsageError(`Unknown action ${request.action}: use ${ACTIONS.join(", ")}.`);
  if (!VM_NAME.test(request.name)) {
    throw new KvmUsageError("VM names must start with a letter or number and contain at most 63 letters, numbers, dots, underscores, or hyphens.");
  }
  if (request.count > 3) throw new KvmUsageError("--count is at most 3 (a triple click).");
  return request;
}

/** Sends `body` to the VM's runner as a `kvm` request. */
async function kvmRequest(request: KvmRequest, names: CommandNames, body: RuntimeRequest["kvm"], timeoutMs = 10_000): Promise<RuntimeResponse> {
  const vm = request.name === DEFAULT_VM ? "" : ` ${request.name}`;
  let response: RuntimeResponse;
  try {
    response = await requestRuntime(controlSocketPath(request.name, request.stateRoot), { command: "kvm", kvm: body }, timeoutMs);
  } catch (error) {
    if (error instanceof VmNotRunningError) {
      throw new Error(`VM ${request.name} isn't running. Start it with ${names.macosVm} start${vm}${request.stateRoot ? ` --state-root ${request.stateRoot}` : ""}.`);
    }
    throw error;
  }
  if (!response.ok) {
    if (response.message === "Unknown control command.") {
      throw new Error(
        `VM ${request.name} runs in an earlier version of the app, which has no KVM. Shut it down (${names.macosVm} stop${vm}) and start it again with this version (${names.macosVm} start${vm}).`,
      );
    }
    throw new Error(response.message ?? `VM ${request.name}'s KVM didn't answer.`);
  }
  return response;
}

/** The coordinate space of a screen `width` × `height` fitted into `--max-width` × `--max-height`: its size, and how
 * many screen pixels one of its units is. */
export function coordinateSpace(width: number, height: number, maxWidth?: number, maxHeight?: number) {
  const fit = Math.min(1, maxWidth ? maxWidth / width : 1, maxHeight ? maxHeight / height : 1);
  return { width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)), scale: 1 / fit };
}

type Space = ReturnType<typeof coordinateSpace> & { screen: ScreenSize };

function coordinate(value: string | undefined, label: string, limit: number): number {
  const parsed = Number(value);
  if (value === undefined || value === "" || !Number.isFinite(parsed)) throw new KvmUsageError(`${label} is missing or isn't a number.`);
  if (parsed < 0 || parsed >= limit) throw new KvmUsageError(`${label} ${value} is off the screen (0 to ${limit - 1}).`);
  return parsed;
}

/** A point given in `space`, as screen pixels. */
function point(space: Space, x: string | undefined, y: string | undefined): { x: number; y: number } {
  const px = coordinate(x, "x", space.width);
  const py = coordinate(y, "y", space.height);
  return {
    x: Math.min(space.screen.width - 1, Math.round(px * space.scale)),
    y: Math.min(space.screen.height - 1, Math.round(py * space.scale)),
  };
}

function expectPositionals(request: KvmRequest, count: number, usage: string) {
  if (request.positionals.length !== count) throw new KvmUsageError(`Usage: kvm ${usage}`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks).toString("utf8");
}

const wait = (milliseconds: number): InputEvent => ({ type: "wait", milliseconds });
const pointer = (at: { x: number; y: number }, buttons: number): InputEvent => ({ type: "pointer", x: at.x, y: at.y, buttons });
const key = (code: number, down: boolean): InputEvent => ({ type: "key", code, down });

/** Modifiers down, the key down and up, the modifiers up: what pressing `combination` sends. */
function combinationEvents(combination: Combination): InputEvent[] {
  const events: InputEvent[] = [];
  for (const modifier of combination.modifiers) events.push(key(MODIFIER_CODES[modifier], true), wait(15));
  events.push(key(combination.code, true), wait(70), key(combination.code, false));
  for (const modifier of [...combination.modifiers].reverse()) events.push(wait(15), key(MODIFIER_CODES[modifier], false));
  return events;
}

/** How long the runner may take for `events`, with room to spare. */
function timeoutFor(events: InputEvent[]): number {
  return 15_000 + events.reduce((total, event) => total + (event.type === "wait" ? event.milliseconds * 3 : 20), 0);
}

function defaultScreenshotPath(name: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(path.resolve(os.tmpdir()), `${name}-screen-${stamp}.png`);
}

type Output = { write: (value: string | Uint8Array) => unknown };
type ActionResult = { text: string; json: Record<string, unknown> } | null;

/** Runs `kvm` with `args` (without the word kvm). Returns the exit code. */
export async function runKvm(
  args: readonly string[],
  io: { stdout?: Output; stderr?: Output; names: CommandNames },
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const names = io.names;
  if (args.length === 0 || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    stdout.write(withCommandNames(KVM_HELP, names));
    return 0;
  }
  let request: KvmRequest | null = null;
  try {
    request = parseKvmArguments(args);
    const result = await runAction(request, names, stdout);
    if (result !== null) {
      if (request.json) stdout.write(`${JSON.stringify({ ok: true, vm: request.name, ...result.json })}\n`);
      else if (result.text) stdout.write(`${result.text}\n`);
    }
    return 0;
  } catch (error) {
    const message = withCommandNames(error instanceof Error ? error.message : String(error), names);
    // A key or a character the KVM can't press is a mistake in the arguments, as a bad option is.
    const usage = error instanceof KvmUsageError || error instanceof KeyError;
    if (request?.json ?? args.includes("--json")) {
      stderr.write(`${JSON.stringify({ event: "error", ok: false, code: usage ? "usage" : "kvm_failed", message })}\n`);
    } else {
      stderr.write(`${names.macosVm}: ${message}${usage ? `\nRun ${names.macosVm} kvm --help for the actions and options.` : ""}\n`);
    }
    return usage ? 2 : 1;
  }
}

async function runAction(request: KvmRequest, names: CommandNames, stdout: Output): Promise<ActionResult> {
  if (request.action === "screenshot") {
    expectPositionals(request, 0, "screenshot [--out <file.png>|-]");
    const toStdout = request.out === "-";
    const file = toStdout
      ? path.join(fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), "otti-macos-vm-screen-")), "screen.png")
      : request.out ? path.resolve(request.out) : defaultScreenshotPath(request.name);
    try {
      const response = await kvmRequest(request, names, {
        screenshot: { path: file, ...(request.maxWidth ? { maxWidth: request.maxWidth } : {}), ...(request.maxHeight ? { maxHeight: request.maxHeight } : {}) },
      });
      const image = response.image!;
      const screen = response.screen!;
      if (toStdout) {
        stdout.write(fs.readFileSync(file));
        return null;
      }
      const scaled = image.width !== screen.width || image.height !== screen.height ? ` (screen ${screen.width}×${screen.height})` : "";
      return { text: `${image.path} ${image.width}×${image.height}${scaled}`, json: { path: image.path, width: image.width, height: image.height, screen } };
    } finally {
      if (toStdout) fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  }

  if (request.action === "type") {
    if (request.stdin && request.positionals.length) throw new KvmUsageError("Give the text as arguments or on stdin (--stdin), not both.");
    if (!request.stdin && request.positionals.length === 0) throw new KvmUsageError("Usage: kvm type <text>, or kvm type --stdin");
    const strokes = strokesFor(request.stdin ? await readStdin() : request.positionals.join(" "));
    for (let start = 0; start < strokes.length; start += TYPED_PER_REQUEST) {
      const events: InputEvent[] = [];
      for (const stroke of strokes.slice(start, start + TYPED_PER_REQUEST)) {
        if (stroke.shift) events.push(key(KEY_CODE.shift, true));
        events.push(key(stroke.code, true), wait(10), key(stroke.code, false));
        if (stroke.shift) events.push(key(KEY_CODE.shift, false));
        events.push(wait(12));
      }
      await kvmRequest(request, names, { input: events }, timeoutFor(events));
    }
    return { text: `Typed ${strokes.length} character${strokes.length === 1 ? "" : "s"}.`, json: { characters: strokes.length } };
  }

  if (request.action === "key") {
    if (request.positionals.length === 0) throw new KvmUsageError("Usage: kvm key <combination>...");
    const combinations = request.positionals.map((value) => parseCombination(value));
    const events = combinations.flatMap((combination, index) => [...(index > 0 ? [wait(80)] : []), ...combinationEvents(combination)]);
    await kvmRequest(request, names, { input: events }, timeoutFor(events));
    return { text: `Pressed ${request.positionals.join(", ")}.`, json: { keys: request.positionals } };
  }

  // The pointer's actions and text read coordinates in the space --max-width and --max-height give the current screen.
  const screen = (await kvmRequest(request, names, {})).screen!;
  const space: Space = { ...coordinateSpace(screen.width, screen.height, request.maxWidth, request.maxHeight), screen };
  const scaled = space.scale !== 1 ? ` (screen ${screen.width}×${screen.height})` : "";

  if (request.action === "text") {
    expectPositionals(request, 0, "text [--region <x>,<y>,<width>,<height>]");
    let region: ScreenRegion = {};
    if (request.region !== undefined) {
      const parts = request.region.split(",");
      if (parts.length !== 4) throw new KvmUsageError("--region is <x>,<y>,<width>,<height>.");
      const from = point(space, parts[0], parts[1]);
      const size = [parts[2], parts[3]].map((value, index) => {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) throw new KvmUsageError(`--region's ${index === 0 ? "width" : "height"} isn't a positive number.`);
        return Math.round(parsed * space.scale);
      });
      region = { x: from.x, y: from.y, width: size[0], height: size[1] };
    }
    const response = await kvmRequest(request, names, { text: region }, 60_000);
    // Boxes in the coordinates the other actions take.
    const lines = (response.text ?? []).map((line) => ({
      text: line.text,
      x: Math.round(line.x / space.scale),
      y: Math.round(line.y / space.scale),
      width: Math.round(line.width / space.scale),
      height: Math.round(line.height / space.scale),
      confidence: line.confidence,
    }));
    return {
      text: lines.length ? lines.map((line) => `${line.x} ${line.y} ${line.width} ${line.height}  ${line.text}`).join("\n") : `No text on the screen${scaled}.`,
      json: { lines, screen },
    };
  }
  const send = async (events: InputEvent[]) => {
    await kvmRequest(request, names, { input: events }, timeoutFor(events));
  };

  switch (request.action) {
    case "move": {
      expectPositionals(request, 2, "move <x> <y>");
      const at = point(space, request.positionals[0], request.positionals[1]);
      await send([pointer(at, 0)]);
      return { text: `Moved to ${request.positionals[0]},${request.positionals[1]}${scaled}.`, json: { ...at, screen } };
    }
    case "click": {
      expectPositionals(request, 2, "click <x> <y> [--button left|right|middle] [--count <n>]");
      const at = point(space, request.positionals[0], request.positionals[1]);
      const button = BUTTONS[request.button];
      const events: InputEvent[] = [pointer(at, 0), wait(40)];
      for (let index = 0; index < request.count; index += 1) {
        events.push(pointer(at, button), wait(70), pointer(at, 0), wait(index + 1 < request.count ? 70 : 40));
      }
      await send(events);
      const what = request.count === 1 ? "Clicked" : request.count === 2 ? "Double-clicked" : "Triple-clicked";
      return {
        text: `${what}${request.button === "left" ? "" : ` (${request.button})`} at ${request.positionals[0]},${request.positionals[1]}${scaled}.`,
        json: { ...at, button: request.button, count: request.count, screen },
      };
    }
    case "drag": {
      expectPositionals(request, 4, "drag <x1> <y1> <x2> <y2> [--button left|right|middle]");
      const from = point(space, request.positionals[0], request.positionals[1]);
      const to = point(space, request.positionals[2], request.positionals[3]);
      const button = BUTTONS[request.button];
      const events: InputEvent[] = [pointer(from, 0), wait(50), pointer(from, button), wait(120)];
      const steps = 16;
      for (let step = 1; step <= steps; step += 1) {
        events.push(
          pointer({ x: Math.round(from.x + ((to.x - from.x) * step) / steps), y: Math.round(from.y + ((to.y - from.y) * step) / steps) }, button),
          wait(16),
        );
      }
      events.push(wait(120), pointer(to, 0), wait(40));
      await send(events);
      return {
        text: `Dragged from ${request.positionals[0]},${request.positionals[1]} to ${request.positionals[2]},${request.positionals[3]}${scaled}.`,
        json: { from, to, button: request.button, screen },
      };
    }
    case "scroll": {
      if (request.positionals.length !== 3 && request.positionals.length !== 4) {
        throw new KvmUsageError("Usage: kvm scroll <x> <y> up|down|left|right [<steps>]");
      }
      const at = point(space, request.positionals[0], request.positionals[1]);
      const direction = request.positionals[2]!;
      // One step scrolls a line or so, as a notch of a mouse wheel does: positive deltas show what is below and to the
      // right.
      const delta = { down: { deltaX: 0, deltaY: 1 }, up: { deltaX: 0, deltaY: -1 }, right: { deltaX: 1, deltaY: 0 }, left: { deltaX: -1, deltaY: 0 } }[direction];
      if (!delta) throw new KvmUsageError("Scroll up, down, left or right.");
      const steps = request.positionals[3] === undefined ? 5 : positiveInteger(request.positionals[3], "steps");
      if (steps > 200) throw new KvmUsageError("Scroll at most 200 steps at a time.");
      const events: InputEvent[] = [pointer(at, 0), wait(30)];
      for (let step = 0; step < steps; step += 1) events.push({ type: "scroll", ...delta }, wait(25));
      await send(events);
      return { text: `Scrolled ${direction} ${steps} at ${request.positionals[0]},${request.positionals[1]}${scaled}.`, json: { ...at, direction, steps, screen } };
    }
  }
  throw new KvmUsageError(`Unknown action ${request.action}.`);
}
