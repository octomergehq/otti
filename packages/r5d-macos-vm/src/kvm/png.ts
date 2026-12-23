// Reads the pixels of the PNG screenshots the VM's runner writes, so that setup can find controls that have no text,
// such as a switch next to an app's name.
import zlib from "node:zlib";

/** An image's pixels, four bytes each (red, green, blue, alpha), row by row from the top left. */
export type Pixels = { width: number; height: number; data: Uint8Array };

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** Decodes a PNG of 8-bit RGB or RGBA pixels without interlacing, which is what the runner writes. */
export function decodePng(file: Uint8Array): Pixels {
  if (file.length < 8 || SIGNATURE.some((byte, index) => file[index] !== byte)) throw new Error("The screenshot isn't a PNG image.");
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  const compressed: Uint8Array[] = [];
  for (let offset = 8; offset + 8 <= file.length; ) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...file.subarray(offset + 4, offset + 8));
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      const [bitDepth, colorType, , , interlace] = body.subarray(8, 13);
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
        throw new Error("The screenshot is a PNG of a kind setup can't read (it reads 8-bit RGB or RGBA, not interlaced).");
      }
      channels = colorType === 6 ? 4 : 3;
    } else if (type === "IDAT") {
      compressed.push(body);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (!width || !height || !channels) throw new Error("The screenshot's PNG has no image header.");
  const raw = zlib.inflateSync(Buffer.concat(compressed));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error("The screenshot's PNG is cut short.");
  const data = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  let current = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const filter = raw[start];
    for (let index = 0; index < stride; index += 1) {
      const value = raw[start + 1 + index]!;
      const left = index >= channels ? current[index - channels]! : 0;
      const up = previous[index]!;
      const upLeft = index >= channels ? previous[index - channels]! : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) predicted = paeth(left, up, upLeft);
      else if (filter !== 0) throw new Error(`The screenshot's PNG has an unknown row filter ${filter}.`);
      current[index] = (value + predicted) & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      const from = x * channels;
      const to = (y * width + x) * 4;
      data[to] = current[from]!;
      data[to + 1] = current[from + 1]!;
      data[to + 2] = current[from + 2]!;
      data[to + 3] = channels === 4 ? current[from + 3]! : 255;
    }
    [previous, current] = [current, previous];
  }
  return { width, height, data };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  if (toLeft <= toUp && toLeft <= toUpLeft) return left;
  return toUp <= toUpLeft ? up : upLeft;
}

/** The color of the pixel at x, y. */
export function pixelAt(pixels: Pixels, x: number, y: number): [number, number, number] {
  const index = (Math.round(y) * pixels.width + Math.round(x)) * 4;
  return [pixels.data[index]!, pixels.data[index + 1]!, pixels.data[index + 2]!];
}
