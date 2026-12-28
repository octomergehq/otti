/**
 * What differs in the iOS Simulator: the clipboards of its devices, the layouts
 * they type by, and where an iPhone's or iPad's screen is, which takes fingers
 * instead of a wheel.
 *
 * Each device has a clipboard of its own. The Simulator hands it what comes on the
 * Mac's clipboard, but in its own time: after about half a second, and after
 * ten and more right after its start on a busy Mac. cmd+v pastes what the
 * device has by then, which would be what the user copied some time before. So
 * a paste there waits until the devices have the text (typing.ts). They get
 * one thing after the other: once they have it, nothing older follows.
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { posix as path } from "node:path";
import { z } from "zod";
import { hostEnvironment } from "../runtime/host-environment";
import type { ScreenWindow } from "./windows";

export const SIMULATOR = "com.apple.iphonesimulator";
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

const Devices = z.object({ devices: z.record(z.string(), z.array(z.object({ udid: z.string(), name: z.string(), deviceTypeIdentifier: z.string().optional() }))) });

const run = (file: string, args: readonly string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, [...args], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, env: hostEnvironment() }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

export type Simulator = {
  /** The devices that run, and whether the clipboard of each holds `text`: which of them is in front can't be told. */
  devices(text: string): Promise<{ name: string; holds: boolean }[]>;
};

/** The `simctl` of the Simulator's own Xcode, whichever is selected. */
const simctlOf = (simulator: string) => path.join(simulator, "../../usr/bin/simctl");

/** The Simulator when it is the app in front, which gets what is typed. macOS names that app to anyone who asks. */
export async function simulatorInFront(): Promise<Simulator | null> {
  if (process.platform !== "darwin") return null;
  const front = (await run("/usr/bin/lsappinfo", ["front"])).trim(), app = await run("/usr/bin/lsappinfo", ["info", front]);
  const place = /^\s*bundle path="([^"]+)"/m.exec(app)?.[1];
  if (/^\s*bundleID="([^"]+)"/m.exec(app)?.[1] !== SIMULATOR || !place) return null;
  const simctl = simctlOf(place);
  return {
    async devices(text) {
      const { devices } = Devices.parse(JSON.parse(await run(simctl, ["list", "devices", "booted", "--json"])));
      const running = Object.entries(devices).flatMap(([runtime, entries]) => (HAS_CLIPBOARD.test(runtime) ? entries : []));
      return Promise.all(running.map(async ({ udid, name }) => ({ name, holds: (await run(simctl, ["pbpaste", udid])).normalize("NFC") === text.normalize("NFC") })));
    },
  };
}

/** The devices whose screen is touched. A watch is turned by its crown, for which the Simulator takes the wheel. */
const TOUCHED = new Set(["iPhone", "iPad"]);
const DeviceTypes = z.object({ devicetypes: z.array(z.object({ identifier: z.string(), bundlePath: z.string(), productFamily: z.string().optional() })) });
const Side = z.number().min(0).max(1_000);
const Chrome = z.object({ images: z.object({ sizing: z.object({ leftWidth: Side, topHeight: Side }), padding: z.object({ width: Side, height: Side }).optional() }) });
const CHROMES = "/Library/Developer/DeviceKit/Chrome";
/** A device that stands upright: its screen in points, and how far its frame goes beyond it at the sides and at the ends. */
type Device = { width: number; height: number; sides: number; ends: number };
/** What a window has above the device, in points: its title and its buttons. With and without the device's frame, upright
 * and on its side. Another version of Xcode may have some points more or less. */
const ABOVE = { upright: { framed: 78, bare: 69 }, onSide: { framed: 62, bare: 52 } };
const ABOVE_OFF_BY = 30;

/** The screen of an iPhone or iPad within its window, in points of the Mac's screen, and how many of them are a point of the
 * device's. */
export type TouchScreen = { x: number; y: number; width: number; height: number; scale: number };
/** That of a window of the Simulator; null when it shows another device. The Simulator tells it to nobody but assistive
 * programs, which need a permission. So it follows from the size of the window and those of the devices that run, whose
 * frames Xcode has beside it. */
export async function touchScreen(window: ScreenWindow): Promise<TouchScreen | null> {
  if (window.app !== SIMULATOR || !window.path) return null;
  let best: { off: number; width: number; height: number; below: number; scale: number } | null = null;
  for (const device of await touchedDevices(simctlOf(window.path)))
    for (const upright of [true, false])
      for (const framed of [true, false]) {
        const sides = framed ? device.sides : 0, ends = framed ? device.ends : 0;
        const [width, height, beside, below] = upright ? [device.width, device.height, sides, ends] : [device.height, device.width, ends, sides];
        const scale = window.width / (width + 2 * beside), above = window.height - scale * (height + 2 * below);
        const off = Math.abs(above - ABOVE[upright ? "upright" : "onSide"][framed ? "framed" : "bare"]);
        if (off <= ABOVE_OFF_BY && off < (best?.off ?? Number.POSITIVE_INFINITY)) best = { off, width: scale * width, height: scale * height, below: scale * below, scale };
      }
  return best && { x: (window.width - best.width) / 2, y: window.height - best.below - best.height, width: best.width, height: best.height, scale: best.scale };
}
async function touchedDevices(simctl: string): Promise<Device[]> {
  const [{ devices }, { devicetypes }] = await Promise.all([
    run(simctl, ["list", "devices", "booted", "--json"]).then((json) => Devices.parse(JSON.parse(json))),
    run(simctl, ["list", "devicetypes", "--json"]).then((json) => DeviceTypes.parse(JSON.parse(json))),
  ]);
  const types = new Set(Object.values(devices).flat().map((device) => device.deviceTypeIdentifier));
  return Promise.all(devicetypes.filter((type) => types.has(type.identifier) && TOUCHED.has(type.productFamily ?? "")).map((type) => deviceOf(type.bundlePath)));
}
async function deviceOf(bundle: string): Promise<Device> {
  const names = ["mainScreenWidth", "mainScreenHeight", "mainScreenScale", "chromeIdentifier"];
  const profile = (await run("/usr/libexec/PlistBuddy", [...names.flatMap((name) => ["-c", `Print ${name}`]), path.join(bundle, "Contents/Resources/profile.plist")])).trim().split("\n");
  const [width, height, scale] = z.array(z.coerce.number().positive()).length(3).parse(profile.slice(0, 3)), chrome = profile[3]?.split(".").at(-1) ?? "";
  const { sizing, padding = { width: 0, height: 0 } } = Chrome.parse(JSON.parse(await fs.readFile(path.join(CHROMES, `${chrome}.devicechrome/Contents/Resources/chrome.json`), "utf8"))).images;
  return { width: width! / scale!, height: height! / scale!, sides: sizing.leftWidth + padding.width, ends: sizing.topHeight + padding.height };
}
