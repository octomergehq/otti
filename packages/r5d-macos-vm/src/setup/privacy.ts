// Switches on the privacy permissions of Terminal, where the worker runs, in System Settings → Privacy & Security in
// the VM, with the VM's KVM and text recognition: what a person would click. Setup does this when the permissions it
// writes into the VM's disk before the VM starts don't hold.
import { setTimeout as sleep } from "node:timers/promises";
import type { TextLine } from "../kvm/control";
import { pixelAt, type Pixels } from "../kvm/png";
import { centerOf, type ScreenPoint, type VmScreen } from "../kvm/screen";

/** A permission setup gives Terminal: the key check-privacy.command reports it under, and its pane in Privacy &
 * Security, by the titles it has had, the newest first. */
export type PrivacyPane = { keys: string[]; name: string; titles: RegExp[] };

export const PRIVACY_PANES: readonly PrivacyPane[] = [
  { keys: ["fullDiskAccess"], name: "Full Disk Access", titles: [/^full disk access$/i] },
  // macOS 27 calls Accessibility "System & App Protection Override", and has another Accessibility, for the apps made for
  // it. Posting input events comes with it.
  { keys: ["accessibility", "postEvents"], name: "Accessibility", titles: [/^system & app protection override$/i, /^accessibility$/i] },
  { keys: ["screenRecording"], name: "Screen & System Audio Recording", titles: [/^screen & system audio recording$/i, /^screen recording$/i] },
  { keys: ["inputMonitoring"], name: "Input Monitoring", titles: [/^input monitoring$/i] },
];

/** The panes that switch on the permissions check-privacy.command reported missing, by its keys. */
export function panesFor(missingKeys: readonly string[]): PrivacyPane[] {
  return PRIVACY_PANES.filter((pane) => pane.keys.some((key) => missingKeys.includes(key)));
}

const PRIVACY_LINK = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension";
const TERMINAL_PATH = "/System/Applications/Utilities/Terminal.app";

export type PrivacyWalker = {
  screen: VmScreen;
  /** Runs a command in the VM as its account. */
  run: (command: string) => Promise<void>;
  /** The account's password, which System Settings asks for. */
  password: string;
  /** Says what the walker does, for setup's output. */
  log: (message: string) => void;
};

/** Switches Terminal on in each of `panes`. Throws when System Settings shows something the walker doesn't know. */
export async function switchOnInPrivacySettings(walker: PrivacyWalker, panes: readonly PrivacyPane[]): Promise<void> {
  try {
    for (const pane of panes) await switchOnInPane(walker, pane);
  } finally {
    await walker.run("killall 'System Settings' >/dev/null 2>&1; true").catch(() => undefined);
  }
}

const textOf = (line: TextLine) => line.text.trim();
const findLine = (lines: readonly TextLine[], pattern: RegExp) => lines.find((line) => pattern.test(textOf(line)));
const hasLine = (lines: readonly TextLine[], pattern: RegExp) => findLine(lines, pattern) !== undefined;

/** What the walker remembers across one pane's screens. */
type PaneState = {
  passwords: number;
  /** The list of what a permission allows: what it showed when the walker last scrolled it, and which way. */
  consentShown: string;
  consentDirection: 1 | -1;
  switchClicks: number;
  addClicks: number;
  /** Looks in a row that found Terminal's switch off, and ones that found a screen the walker doesn't know. */
  offLooks: number;
  strangeLooks: number;
};

/** How often the walker clicks Terminal's switch, or the + button, before it gives up. */
const MOST_CLICKS = 3;
/** How many looks in a row have to find the switch off before the walker clicks it, and a strange screen before it gives
 * up: after an answer macOS takes a moment to switch the app on, or to close a sheet. */
const LOOKS_BEFORE_SWITCHING = 2;
const LOOKS_BEFORE_GIVING_UP = 4;
/** How far, in pixels, the walker scrolls the list of what a permission allows at a time. */
const CONSENT_STEP = 100;

/** A dialog System Settings shows on the way, and how the walker answers it. */
type Dialog = {
  name: string;
  applies: (lines: readonly TextLine[]) => boolean;
  answer: (lines: readonly TextLine[], walker: PrivacyWalker, state: PaneState) => Promise<void>;
};

/** The dialogs of macOS 27.3.1 on the way to a permission, more specific ones first. */
export const PRIVACY_DIALOGS: readonly Dialog[] = [
  {
    name: "entering the account's password",
    applies: (lines) => hasLine(lines, /^modify settings$/i) && lines.some((line) => /enter your password|trying to modify/i.test(textOf(line))),
    answer: async (lines, walker, state) => {
      state.passwords += 1;
      if (state.passwords > 2) throw new Error("System Settings in the VM didn't take the account's password.");
      const field = findLine(lines, /^password$/i);
      if (field) await walker.screen.click(centerOf(field));
      await walker.screen.type(walker.password);
      await walker.screen.press("return");
    },
  },
  {
    // The + button of some panes opens a menu: Choose App…, then apps that asked for the permission.
    name: "choosing an app from the + menu",
    applies: (lines) => hasLine(lines, /^choose app\s*(\.\.\.|…)$/i),
    answer: async (lines, walker) => walker.screen.click(centerOf(findLine(lines, /^choose app\s*(\.\.\.|…)$/i)!)),
  },
  {
    name: "choosing Terminal in the file dialog",
    applies: (lines) => hasLine(lines, /^add$/i) && hasLine(lines, /^cancel$/i),
    answer: async (_lines, walker) => {
      // Go to the app by its path, which selects it, then Add.
      await walker.screen.press("cmd+shift+g");
      await sleep(1_200);
      await walker.screen.type(TERMINAL_PATH);
      await sleep(500);
      await walker.screen.press("return");
      await sleep(1_500);
      await walker.screen.press("return");
    },
  },
  {
    // Full Disk Access offers chosen folders instead, and Accessibility chosen apps to control.
    name: "giving Terminal the whole permission rather than a part of it",
    applies: (lines) => hasLine(lines, /^(bypass|override) system protections$/i),
    answer: async (lines, walker) => walker.screen.click(centerOf(findLine(lines, /^(bypass|override) system protections$/i)!)),
  },
  {
    // Full Disk Access and Accessibility list what they allow, each with an OK to press, before their button (Turn On
    // Full Disk Access, Allow System & App Protection Override) works.
    name: "acknowledging what the permission allows",
    applies: (lines) => lines.some((line) => /will not be able to protect/i.test(textOf(line))) && hasLine(lines, /^(turn on|allow) /i),
    answer: async (lines, walker, state) => {
      const heading = lines.find((line) => /will not be able to protect/i.test(textOf(line)))!;
      const button = findLine(lines, /^(turn on|allow) /i)!;
      // An OK at the list's top or bottom edge doesn't take clicks: scrolling brings it in.
      const ok = lines
        .filter((line) => /^ok$/i.test(textOf(line)) && line.y > heading.y + 60 && line.y < button.y - 60)
        .sort((left, right) => left.y - right.y)[0];
      if (ok) {
        await walker.screen.click(centerOf(ok));
        return;
      }
      // More may be below or above: scroll a step at a time to the end of the list, then back to its start, and press the
      // button once no OK showed on the way.
      const within = { x: centerOf(heading).x, y: Math.round((heading.y + button.y) / 2) };
      const shown = lines.filter((line) => line.y > heading.y && line.y < button.y).map(textOf).join("\n");
      if (shown !== state.consentShown) {
        state.consentShown = shown;
        await walker.screen.scroll(within, state.consentDirection * CONSENT_STEP);
      } else if (state.consentDirection === 1) {
        state.consentDirection = -1;
        await walker.screen.scroll(within, -CONSENT_STEP);
      } else {
        state.consentDirection = 1;
        state.consentShown = "";
        await walker.screen.click(centerOf(button));
      }
    },
  },
  {
    // Setup quits Terminal itself once every permission is on.
    name: "quitting Terminal later",
    applies: (lines) => hasLine(lines, /^(quit later|later)$/i) && lines.some((line) => /reopen|until it is quit|quit now/i.test(textOf(line))),
    answer: async (lines, walker) => walker.screen.click(centerOf(findLine(lines, /^(quit later|later)$/i)!)),
  },
];

/** Opens a pane of Privacy & Security and switches Terminal on there, adding it to the pane's list when it isn't in it. */
async function switchOnInPane(walker: PrivacyWalker, pane: PrivacyPane): Promise<void> {
  const { screen } = walker;
  const isTitle = (line: TextLine) => pane.titles.some((title) => title.test(textOf(line)));
  // Privacy & Security from its top, in a new window: the window's title is where a pane's title shows when it opens.
  await walker.run(`killall 'System Settings' >/dev/null 2>&1; sleep 1; open '${PRIVACY_LINK}'`);
  const toolbar = await waitForTopmost(screen, /^privacy & security$/i, 30_000);
  if (!toolbar) throw new Error("System Settings in the VM didn't show Privacy & Security.");
  // The window's right part, where a pane shows, starts left of its title, at its back and forward buttons; the
  // sidebar left of it lists settings with some of the same names, such as Accessibility.
  const inContent = (line: TextLine) => line.x >= toolbar.x - 90;
  const row = await findRow(screen, pane, { x: toolbar.x + 200, y: toolbar.y + 350 }, (line) => inContent(line) && line.y > toolbar.y + 20);
  if (!row) throw new Error(`Privacy & Security in the VM has no ${pane.name}.`);
  walker.log(`${pane.name}: opening it`);
  await screen.click(centerOf(row));
  await sleep(2_000);

  const state: PaneState = { passwords: 0, consentShown: "", consentDirection: 1, switchClicks: 0, addClicks: 0, offLooks: 0, strangeLooks: 0 };
  for (let round = 0; round < 40; round += 1) {
    const { lines, pixels } = await screen.look();
    const dialog = PRIVACY_DIALOGS.find((candidate) => candidate.applies(lines));
    if (dialog) {
      state.offLooks = state.strangeLooks = 0;
      walker.log(`${pane.name}: ${dialog.name}`);
      await dialog.answer(lines, walker, state);
      await sleep(1_500);
      continue;
    }
    if (!lines.some((line) => isTitle(line) && inContent(line) && Math.abs(line.y - toolbar.y) <= 12)) {
      state.strangeLooks += 1;
      if (state.strangeLooks >= LOOKS_BEFORE_GIVING_UP) throw new Error(`System Settings in the VM left ${pane.name} for a screen setup doesn't know.`);
      await sleep(1_000);
      continue;
    }
    state.strangeLooks = 0;
    // The pane's own heading, under the window's title, and the list under it.
    const heading =
      lines.filter((line) => isTitle(line) && inContent(line) && line.y > toolbar.y + 20).sort((left, right) => left.y - right.y)[0] ?? toolbar;
    const terminal = lines.find((line) => /^terminal$/i.test(textOf(line)) && inContent(line) && line.y > heading.y + 20);
    if (terminal) {
      // A list without switches (macOS 27's System & App Protection Override) allows the apps in it.
      const control = findSwitch(pixels, terminal);
      if (!control || control.on) {
        walker.log(`${pane.name}: Terminal is ${control ? "on" : "in the list"}`);
        return;
      }
      state.offLooks += 1;
      if (state.offLooks < LOOKS_BEFORE_SWITCHING) {
        await sleep(1_500);
        continue;
      }
      state.offLooks = 0;
      state.switchClicks += 1;
      if (state.switchClicks > MOST_CLICKS) throw new Error(`Terminal's switch in ${pane.name} doesn't turn on.`);
      walker.log(`${pane.name}: switching Terminal on`);
      await screen.click(control.center);
    } else {
      const add = findAddButton(pixels, heading);
      if (!add) throw new Error(`Setup can't find the + button of ${pane.name}'s list.`);
      state.addClicks += 1;
      if (state.addClicks > MOST_CLICKS) throw new Error(`Adding Terminal to ${pane.name} didn't work.`);
      walker.log(`${pane.name}: adding Terminal`);
      await screen.click(add);
    }
    await sleep(2_000);
  }
  throw new Error(`Terminal isn't on in ${pane.name} after 40 tries.`);
}

/** The row of `pane` in Privacy & Security's list, which is around `middle` and holds the lines that are `inList`. Looks
 * through the whole list for the pane's newest title before it takes an older one, which may be another pane's today. */
async function findRow(screen: VmScreen, pane: PrivacyPane, middle: ScreenPoint, inList: (line: TextLine) => boolean): Promise<TextLine | null> {
  for (const title of pane.titles) {
    let shown = "";
    // The list ends where two steps more show nothing new.
    for (let step = 0, still = 0; step < 20 && still < 2; step += 1) {
      const lines = (await screen.text()).filter(inList);
      const row = lines.find((line) => title.test(textOf(line)));
      if (row) return row;
      const text = lines.map(textOf).join("\n");
      still = text === shown ? still + 1 : 0;
      shown = text;
      await screen.scroll(middle, 400);
      await sleep(700);
    }
    await screen.scroll(middle, -20_000);
    await sleep(700);
  }
  return null;
}

/** The topmost line matching `pattern`, once one shows, or null after `timeoutMs`. */
async function waitForTopmost(screen: VmScreen, pattern: RegExp, timeoutMs: number): Promise<TextLine | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matches = (await screen.text()).filter((line) => pattern.test(textOf(line))).sort((left, right) => left.y - right.y);
    if (matches[0]) return matches[0];
    await sleep(1_000);
  }
  return null;
}

type Color = [number, number, number];
const difference = (left: Color, right: Color) => Math.max(...left.map((value, index) => Math.abs(value - right[index]!)));
const luminance = ([red, green, blue]: Color) => 0.299 * red + 0.587 * green + 0.114 * blue;

/** The switch on the row of `label` in a list: the first control right of the label, 24 to 60 pixels wide, and
 * whether it is on (an on switch has the accent color; an off one is gray). */
export function findSwitch(pixels: Pixels, label: TextLine): { center: ScreenPoint; on: boolean } | null {
  const y = Math.round(label.y + label.height / 2);
  const start = Math.round(label.x + label.width + 12);
  if (y < 0 || y >= pixels.height || start >= pixels.width) return null;
  const background = pixelAt(pixels, start, y);
  let left = -1;
  for (let x = start; x < pixels.width; x += 1) {
    if (difference(pixelAt(pixels, x, y), background) > 18) {
      left = x;
      break;
    }
  }
  if (left < 0) return null;
  // The switch ends where the row's background goes on for a while: its knob, the color of the background, is
  // narrower than that.
  let right = left;
  let quiet = 0;
  let colored = 0;
  for (let x = left; x < Math.min(pixels.width, left + 70) && quiet < 26; x += 1) {
    const color = pixelAt(pixels, x, y);
    if (difference(color, background) > 18) {
      right = x;
      quiet = 0;
    } else {
      quiet += 1;
    }
    if (Math.max(...color) - Math.min(...color) > 80) colored += 1;
  }
  const width = right - left + 1;
  if (width < 24 || width > 60) return null;
  return { center: { x: Math.round((left + right) / 2), y }, on: colored >= 4 };
}

/** The + button under a pane's list: the topmost plus sign below the pane's `heading`, in the column left of it. */
export function findAddButton(pixels: Pixels, heading: TextLine): ScreenPoint | null {
  const fromX = Math.max(8, Math.round(heading.x - 70));
  const toX = Math.min(pixels.width - 9, Math.round(heading.x + 10));
  const fromY = Math.max(8, Math.round(heading.y + heading.height + 20));
  for (let y = fromY; y < pixels.height - 8; y += 1) {
    for (let x = fromX; x < toX; x += 1) {
      if (isPlusSign(pixels, x, y)) return { x, y };
    }
  }
  return null;
}

/** Whether a small plus sign (about 9 pixels across) is centered at x, y: ink at its center and its four arms, the
 * background at its corners and around it. */
function isPlusSign(pixels: Pixels, x: number, y: number): boolean {
  const background = luminance(pixelAt(pixels, x + 7, y));
  const contrast = (dx: number, dy: number) => Math.abs(luminance(pixelAt(pixels, x + dx, y + dy)) - background);
  const ink = (dx: number, dy: number) => contrast(dx, dy) > 60;
  const blank = (dx: number, dy: number) => contrast(dx, dy) < 25;
  return (
    ink(0, 0) && ink(-4, 0) && ink(4, 0) && ink(0, -4) && ink(0, 4) &&
    blank(-4, -4) && blank(4, -4) && blank(-4, 4) && blank(4, 4) &&
    blank(-7, 0) && blank(0, -7) && blank(0, 7)
  );
}
