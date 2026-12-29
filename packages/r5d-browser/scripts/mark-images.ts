/**
 * Generates src/mark-images.ts: the mark as the agents' Chrome wears it, on its icon in the Dock (src/dock-icon.ts) and
 * in its tab bar (src/window-theme.ts).
 *
 * The generated file is committed, so building the package doesn't need this script. It needs @napi-rs/canvas
 * (`bun add -d @napi-rs/canvas` if it isn't installed).
 *
 * Usage: bun scripts/mark-images.ts
 */
import fs from "node:fs";
import path from "node:path";
import { createCanvas, loadImage, type Image, type SKRSContext2D } from "@napi-rs/canvas";

/** The mark's head, eyes and hands, with its arms in `arms`: lighter on a dark ground, where their own violet would not
 * be seen. */
const mark = (arms: string) => `<svg width="660" height="640" viewBox="-1 2 66 64" xmlns="http://www.w3.org/2000/svg">
<path d="M27.5 31A55.11 55.11 0 0 1 22 55M21.5 30A14.54 14.54 0 0 1 8 44.5M36.5 31A55.11 55.11 0 0 0 42 55M42.5 30A14.54 14.54 0 0 0 56 44.5" fill="none" stroke="${arms}" stroke-width="5.6" stroke-linecap="round"/>
<circle cx="32" cy="20" r="16" fill="#06b6d4"/>
<path d="M23.8 17.9a2.2 2.2 0 0 1 4.4 0v4.2a2.2 2.2 0 0 1 -4.4 0ZM35.8 17.9a2.2 2.2 0 0 1 4.4 0v4.2a2.2 2.2 0 0 1 -4.4 0Z" fill="#fff"/>
${[[8, 44.5], [22, 55], [42, 55], [56, 44.5]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="6.6" fill="#fff" stroke="#06b6d4" stroke-width="2.6"/><circle cx="${x}" cy="${y}" r="2.3" fill="#8b5cf6"/>`).join("")}
</svg>`;

/** The mark in white alone, for a ground of any color; its eyes are holes. */
const whiteMark = `<svg width="660" height="640" viewBox="-1 2 66 64" xmlns="http://www.w3.org/2000/svg">
<path d="M27.5 31A55.11 55.11 0 0 1 22 55M21.5 30A14.54 14.54 0 0 1 8 44.5M36.5 31A55.11 55.11 0 0 0 42 55M42.5 30A14.54 14.54 0 0 0 56 44.5" fill="none" stroke="#fff" stroke-width="5.6" stroke-linecap="round"/>
<path d="M16.8 55a5.2 5.2 0 1 0 10.4 0a5.2 5.2 0 1 0 -10.4 0ZM2.8 44.5a5.2 5.2 0 1 0 10.4 0a5.2 5.2 0 1 0 -10.4 0ZM36.8 55a5.2 5.2 0 1 0 10.4 0a5.2 5.2 0 1 0 -10.4 0ZM50.8 44.5a5.2 5.2 0 1 0 10.4 0a5.2 5.2 0 1 0 -10.4 0ZM16 20a16 16 0 1 0 32 0a16 16 0 1 0 -32 0ZM23.8 17.9a2.2 2.2 0 0 1 4.4 0v4.2a2.2 2.2 0 0 1 -4.4 0ZM35.8 17.9a2.2 2.2 0 0 1 4.4 0v4.2a2.2 2.2 0 0 1 -4.4 0Z" fill="#fff" fill-rule="evenodd"/>
</svg>`;

const load = (svg: string) => loadImage(Buffer.from(svg));

function png(width: number, height: number, draw: (context: SKRSContext2D) => void): string {
  const canvas = createCanvas(width, height);
  draw(canvas.getContext("2d"));
  return canvas.toBuffer("image/png").toString("base64");
}

/** The badge at the bottom right of an app icon of 512 px, and nothing else. */
const DOCK_ICON_SIZE = 512;
function dockBadge(image: Image): string {
  return png(DOCK_ICON_SIZE, DOCK_ICON_SIZE, (context) => {
    const size = 270;
    const corner = DOCK_ICON_SIZE - size - 14;
    context.save();
    context.shadowColor = "rgba(0, 0, 0, 0.35)";
    context.shadowBlur = 18;
    context.shadowOffsetY = 6;
    context.fillStyle = "#fff";
    context.beginPath();
    context.arc(corner + size / 2, corner + size / 2, size / 2, 0, Math.PI * 2);
    context.fill();
    context.restore();
    const width = size * 0.74;
    const height = (width * image.height) / image.width;
    context.drawImage(image, corner + (size - width) / 2, corner + (size - height) / 2, width, height);
  });
}

/**
 * The picture that Chrome draws behind the tabs, from the window's left edge, and repeats beyond its width. It lays the
 * picture 16 px above the tabs, whose bar is 41 px high, so the middle of the bar is 37 px down.
 *
 * Chrome knows nothing of the marks in it: tabs cover them, and between two tabs and around the "+" a few px of the bar
 * show through. A mark in a wrong place is seen in part there, or under the window's buttons. So `places` looks for places
 * where tabs cover a mark whole or leave it free, in the windows Chrome opens and with the tabs people have, and where a
 * whole mark stays free at the right end however many tabs there are.
 */
const BAR = { width: 2700, height: 76, middle: 37, mark: 25 };
function tabBar(image: Image, middles: number[], scale: number): string {
  return png(BAR.width * scale, BAR.height * scale, (context) => {
    context.scale(scale, scale);
    const height = (BAR.mark * image.height) / image.width;
    // Each from a whole pixel: sharp, and the same pixels every time, which pack well.
    for (const x of middles) context.drawImage(image, Math.floor(x - BAR.mark / 2), BAR.middle - height / 2, BAR.mark, height);
  });
}

/** Chrome's tab bar, measured in Chrome 159: where the first tab begins, what the window keeps free after the last one,
 * how much of that its own buttons take at the right end, and the widths of its windows on the screen with their weight.
 * The heaviest is one in which Chrome opens a window. */
type TabBar = { first: number; reserved: number; buttons: number; windows: Record<number, number> };
const TAB_BARS: Record<"darwin" | "win32" | "linux", TabBar> = {
  darwin: { first: 125, reserved: 85, buttons: 0, windows: { 1200: 12, 1280: 1, 1440: 2, 1470: 1, 1512: 2, 1728: 2, 1920: 1 } },
  win32: { first: 38, reserved: 222, buttons: 140, windows: { 931: 10, 1186: 5, 824: 2, 1280: 1, 1536: 1, 1707: 1, 1920: 2 } },
  linux: { first: 42, reserved: 184, buttons: 104, windows: { 945: 5, 1046: 3, 1200: 3, 1280: 1, 1920: 2 } },
};
const WIDEST_TAB = 238;
/** How much each number of tabs counts. */
const TAB_COUNTS: Record<number, number> = { 1: 12, 2: 10, 3: 7, 4: 5, 5: 4, 6: 3, 7: 2, 8: 2, 9: 1, 10: 1, 12: 1 };

function places({ first, reserved, buttons, windows }: TabBar): number[] {
  const half = BAR.mark / 2;
  /** What a mark in the middle `x` costs: seen in part it costs one, under the window's buttons three; whole beside four
   * or more tabs it earns one. */
  const cost = (x: number): number => {
    let total = 0;
    for (const [window, windowWeight] of Object.entries(windows))
      for (const [count, countWeight] of Object.entries(TAB_COUNTS)) {
        const width = Number(window);
        const tabs = Number(count);
        const tab = Math.min(WIDEST_TAB, (width - reserved - first) / tabs);
        const plus = first + tab * tabs + 16;
        const [from, to] = [x - half, x + half];
        const between = Array.from({ length: tabs }, (_, index) => first + tab * (index + 1)).some((gap) => Math.min(to, gap + 4) - Math.max(from, gap - 4) > 1);
        const underPlus = to > plus - 15 && from < plus + 15;
        const each =
          from >= width ? 0
          : buttons && to > width - buttons ? 3
          : underPlus ? (from >= plus - 15 && to <= plus + 15 ? 0 : 1)
          : from < plus ? (between ? 1 : 0)
          : tabs >= 4 && from >= plus + 16 && to <= width - buttons - 6 ? -1
          : 0;
        total += each * windowWeight * countWeight;
      }
    return total;
  };
  // The cheapest row of marks, 160 to 250 px apart and best 200: each mark's best row so far, from left to right.
  type Row = { cost: number; previous?: number };
  const rows = new Map<number, Row>();
  for (let x = first + 20; x <= BAR.width - 100; x += 1) {
    const own = cost(x);
    let best: Row | undefined = x - first >= 180 && x - first <= 370 ? { cost: own + Math.abs(x - first - 300) / 100 } : undefined;
    for (let step = 160; step <= 250; step += 1) {
      const row = rows.get(x - step);
      const total = row && row.cost + own + 0.2 * Math.abs(step - 200);
      if (total !== undefined && (!best || total < best.cost)) best = { cost: total, previous: x - step };
    }
    if (best) rows.set(x, best);
  }
  let [last] = [...rows].filter(([x]) => x > BAR.width - 300).sort(([, a], [, b]) => a.cost - b.cost)[0]!;
  const middles = [last];
  for (let previous = rows.get(last)!.previous; previous !== undefined; previous = rows.get(last)!.previous) middles.unshift((last = previous));
  return middles;
}

const [own, onDark, white] = await Promise.all([load(mark("#8b5cf6")), load(mark("#c4b5fd")), load(whiteMark)]);
const badge = dockBadge(own!);
const bars = Object.entries(TAB_BARS).map(([platform, bar]) => {
  const middles = places(bar);
  const [colored, plain] = [onDark!, white!].map((image) => [tabBar(image, middles, 1), tabBar(image, middles, 2)]);
  return { platform, middles, colored: colored!, white: plain! };
});

fs.writeFileSync(
  path.join(import.meta.dir, "..", "src", "mark-images.ts"),
  `/** The mark as the agents' Chrome wears it, as PNGs in base64. Generated by scripts/mark-images.ts; don't edit it by hand. */

/** The badge on Chrome's icon in the Dock: a picture of the icon's size, empty but for its bottom right. */
export const DOCK_BADGE =
  "${badge}";

/** The marks in the tab bar of each system's Chrome, for an ordinary screen and for one with twice the pixels: in color on
 * the dark violet of the browser's own windows, and in white on the color of a session's. */
export const TAB_BAR_MARKS: Record<"darwin" | "win32" | "linux", Record<"colored" | "white", readonly [once: string, twice: string]>> = {
${bars
  .map(
    ({ platform, middles, colored, white: plain }) => `  // Marks at ${middles.join(", ")} px.
  ${platform}: {
    colored: [
${colored.map((data) => `      "${data}",`).join("\n")}
    ],
    white: [
${plain.map((data) => `      "${data}",`).join("\n")}
    ],
  },`,
  )
  .join("\n")}
};
`,
);
const bytes = (data: string) => Buffer.from(data, "base64").length;
console.log("badge", bytes(badge), "bytes");
for (const { platform, middles, colored, white: plain } of bars) console.log(platform, middles.join(" "), [...colored, ...plain].map(bytes).join(" "), "bytes");
if (process.argv[2])
  for (const { platform, colored, white: plain } of bars)
    [...colored, ...plain].forEach((data, index) => fs.writeFileSync(path.join(process.argv[2]!, `${platform}-${["colored", "colored@2x", "white", "white@2x"][index]}.png`), Buffer.from(data, "base64")));
