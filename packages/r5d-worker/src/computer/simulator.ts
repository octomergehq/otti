/**
 * The clipboards of the iOS Simulator's devices.
 *
 * Each device has one of its own. The Simulator hands it what comes on the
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
/** The runtimes whose devices have a clipboard: a watch and a TV have none. */
const HAS_CLIPBOARD = /\.SimRuntime\.(?:iOS|xrOS)-/;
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
