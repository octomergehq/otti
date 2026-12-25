import type { OutputOrder, PollResult, StreamRead } from "./protocol";
import type { OutputChunk } from "./storage";

/**
 * Output a run delivered that its store did not take (a full disk, say). It
 * waits in the keeper's memory, in the order it arrived, until the store
 * takes it (`HostExecutor.recoverStore`), and is read from here meanwhile: a
 * run's saved output ends at the counts of its receipt (`saved`), and what
 * waits goes on from there. Once it is saved, every byte is at the offset it
 * was read at.
 */
export type HeldOutput = { chunks: readonly OutputChunk[]; saved: readonly [number, number] };
type Pair = [number, number];
const code = (chunk: OutputChunk) => (chunk.stream === "stdout" ? 0 : 1);

/** Where each stream ends, saved and held. */
export function heldEnds({ chunks, saved }: HeldOutput): Pair {
  const ends: Pair = [saved[0], saved[1]];
  for (const chunk of chunks) ends[code(chunk)] += chunk.data.length;
  return ends;
}

/** Where the last `max` bytes of a run start when all of them are held: per
 * stream, the first byte to read. Null when the saved output holds some of
 * them; `max` less what is held is what a tail takes of it then. */
export function heldTail(held: HeldOutput, max: number): Pair | null {
  const from = heldEnds(held);
  let budget = max;
  for (let index = held.chunks.length - 1; index >= 0 && budget > 0; index--) {
    const chunk = held.chunks[index]!, count = Math.min(chunk.data.length, budget);
    from[code(chunk)] -= count;
    budget -= count;
  }
  return budget > 0 ? null : from;
}

/** The held bytes of one stream from its byte `offset`, at most `max`. */
export function heldBytes(held: HeldOutput, stream: 0 | 1, offset: number, max: number): Buffer {
  const parts: Buffer[] = [];
  let start = held.saved[stream], budget = max;
  for (const chunk of held.chunks) {
    if (budget <= 0) break;
    if (code(chunk) !== stream) continue;
    const from = Math.max(0, offset - start), part = chunk.data.subarray(from, from + budget);
    start += chunk.data.length;
    if (!part.length) continue;
    parts.push(part);
    budget -= part.length;
  }
  return Buffer.concat(parts);
}

/**
 * Goes on with what is held where a read of the saved output ended (`read`,
 * from `from`), up to the poll's `max` bytes. `order` is the saved read's
 * order, or null for a read stream by stream: with it, both streams share
 * `max`, and held bytes follow only once the read took everything saved, in
 * the order they arrived, so that it still ends at a consistent cut; without
 * it, each stream has `max` bytes of its own.
 */
export function continueHeld(held: HeldOutput, read: { stdout: StreamRead; stderr: StreamRead }, from: readonly [number, number], max: number, order: OutputOrder | null): Omit<PollResult, "receipt"> {
  const streams = [read.stdout, read.stderr] as const;
  const bytes = streams.map((stream) => Buffer.from(stream.base64, "base64")) as [Buffer, Buffer];
  // The saved read starts and ends at the last saved byte at the latest; a
  // stream asked for from its held part on has nothing of it.
  const starts = streams.map((stream, s) => Math.max(Math.min(stream.offset ?? from[s]!, held.saved[s]!), from[s]!)) as Pair;
  const at = streams.map((stream, s) => Math.max(Math.min(stream.nextOffset, held.saved[s]!), from[s]!)) as Pair;
  const answer = (s: 0 | 1, more: Buffer[]): StreamRead => ({
    base64: more.length ? Buffer.concat([bytes[s], ...more]).toString("base64") : streams[s].base64,
    nextOffset: at[s],
    ...(starts[s] === from[s] ? {} : { offset: starts[s] }),
  });
  const whole = ([0, 1] as const).map((s) => streams[s].nextOffset >= held.saved[s]);
  if (!order) {
    const more = ([0, 1] as const).map((s) => (whole[s] ? heldBytes(held, s, at[s], max - bytes[s].length) : Buffer.alloc(0)));
    for (const s of [0, 1] as const) at[s] += more[s]!.length;
    return { stdout: answer(0, [more[0]!]), stderr: answer(1, [more[1]!]) };
  }
  const result: OutputOrder = order.map(([s, count]) => [s, count]), more: [Buffer[], Buffer[]] = [[], []];
  let budget = whole[0] && whole[1] ? max - bytes[0].length - bytes[1].length : 0;
  const start: Pair = [held.saved[0], held.saved[1]];
  for (const chunk of held.chunks) {
    if (budget <= 0) break;
    const s = code(chunk), part = chunk.data.subarray(Math.max(0, at[s] - start[s]));
    start[s] += chunk.data.length;
    if (!part.length) continue;
    const taken = part.subarray(0, budget), last = result.at(-1);
    more[s].push(taken);
    at[s] += taken.length;
    budget -= taken.length;
    if (last && last[0] === s) last[1] += taken.length;
    else result.push([s, taken.length]);
  }
  return { stdout: answer(0, more[0]), stderr: answer(1, more[1]), order: result };
}
