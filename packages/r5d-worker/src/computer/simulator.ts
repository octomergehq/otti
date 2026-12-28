/**
 * What differs in the iOS Simulator: the clipboards of its devices, and the
 * layouts they type by.
 *
 * Each device has a clipboard of its own. The Simulator hands it what comes on the
 * Mac's clipboard, but in its own time: after about half a second, and after
 * ten and more right after its start on a busy Mac. cmd+v pastes what the
 * device has by then, which would be what the user copied some time before. So
 * a paste there waits until the devices have the text (typing.ts). They get
 * one thing after the other: once they have it, nothing older follows.
 */
import { execFile } from "node:child_process";
import { posix as path } from "node:path";
import { z } from "zod";
import { hostEnvironment } from "../runtime/host-environment";

const SIMULATOR = "com.apple.iphonesimulator";
const LAYOUT_ID = "com.apple.keylayout.";
/** The runtimes whose devices have a clipboard: a watch and a TV have none. */
const HAS_CLIPBOARD = /\.SimRuntime\.(?:iOS|xrOS)-/;

/** The layouts by which an iPhone types as macOS does, each with the letters of other languages that its password fields
 * drop, without a sign, when they come by a dead key. While another layout is on, the iPhone types by the usual one of
 * its language: by the U.S. one for ABC – Extended. */
const TYPES_ALIKE: Record<string, string> = {
  ABC: "",
  US: "",
  British: "",
  Swedish: "",
  "Swedish-Pro": "",
  Finnish: "",
  Norwegian: "",
  Danish: "èìêîÈÌÊÎÑ",
  German: "",
  Austrian: "",
  French: "",
  "French-numerical": "",
  Dutch: "ÿŸ",
  "Spanish-ISO": "ÿŸ",
  "Italian-Pro": "ÿŸñÑ",
  "Brazilian-Pro": "ÿŸ",
  PolishPro: "üÜěĚďĎňůŮŰ",
  Czech: "őŐűŰģĢķĶļĻņŅŗŖųŲ",
};
/** Whether a character that takes a dead key on this layout, by its ID, comes out the same on an iPhone. An accent alone
 * may not. */
export function typesAlike(layout: string | undefined, character: string): boolean {
  const drops = layout?.startsWith(LAYOUT_ID) ? TYPES_ALIKE[layout.slice(LAYOUT_ID.length)] : undefined;
  return drops !== undefined && !drops.includes(character) && /[\p{L}^~`]/u.test(character);
}

const Devices = z.object({ devices: z.record(z.string(), z.array(z.object({ udid: z.string(), name: z.string() }))) });

const run = (file: string, args: readonly string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, [...args], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, env: hostEnvironment() }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

export type Simulator = {
  /** The devices that run, and whether the clipboard of each holds `text`: which of them is in front can't be told. */
  devices(text: string): Promise<{ name: string; holds: boolean }[]>;
};

/** The Simulator when it is the app in front, which gets what is typed. macOS names that app to anyone who asks. */
export async function simulatorInFront(): Promise<Simulator | null> {
  if (process.platform !== "darwin") return null;
  const front = (await run("/usr/bin/lsappinfo", ["front"])).trim(), app = await run("/usr/bin/lsappinfo", ["info", front]);
  const place = /^\s*bundle path="([^"]+)"/m.exec(app)?.[1];
  if (/^\s*bundleID="([^"]+)"/m.exec(app)?.[1] !== SIMULATOR || !place) return null;
  // The one of the same Xcode, whichever is selected.
  const simctl = path.join(place, "../../usr/bin/simctl");
  return {
    async devices(text) {
      const { devices } = Devices.parse(JSON.parse(await run(simctl, ["list", "devices", "booted", "--json"])));
      const running = Object.entries(devices).flatMap(([runtime, entries]) => (HAS_CLIPBOARD.test(runtime) ? entries : []));
      return Promise.all(running.map(async ({ udid, name }) => ({ name, holds: (await run(simctl, ["pbpaste", udid])).normalize("NFC") === text.normalize("NFC") })));
    },
  };
}
