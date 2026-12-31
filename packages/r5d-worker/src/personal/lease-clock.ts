import { z } from "zod";

/** The worker's authority as an answer of the server carries it: when it ends
 * by the server's clock, and how much of it was left as the server answered
 * (a server from before that field names the first alone). */
const Lease = z.object({ workerFence: z.object({ epoch: z.number() }).passthrough(), leaseExpiresAt: z.coerce.number().int().positive(), leaseLastsMs: z.number().int() });

/** Two clocks this far apart are the same: computers that ask a time server
 * stay far within it. */
const CLOCKS_AGREE_MS = 10_000;
/** What an end by the server's clock leaves on this one while it is of use:
 * the keeper takes at most five minutes, and with less than this the authority
 * would be over between two polls. */
const LEFT_MS = { least: 25_000, most: 240_000 };
/** The keeper takes no end that is earlier than the one it has for the same
 * authority. Counted from two requests, the end of one lease differs by how
 * long each was on its way, never by more than this. */
const SAME_LEASE_MS = 60_000;

/** "45 s", "35 min", "8 h", "3 days" */
function roughly(ms: number): string {
  for (const [unit, most, word] of [[1000, 120, " s"], [60_000, 120, " min"], [3_600_000, 48, " h"]] as const) if (ms < unit * most) return `${Math.round(ms / unit)}${word}`;
  return `${Math.round(ms / 86_400_000)} days`;
}

/**
 * When a worker's authority ends by this computer's clock, which its keeper
 * goes by. That clock may be wrong by hours: where Windows and Linux share a
 * PC, in WSL after a sleep, with an empty battery. By the server's own time
 * such a computer's authority was over before it came, or ended too far ahead
 * to be believed, and the worker took no work. So the end is counted here from
 * when the request went out, by what the server says was left: a little early
 * by the way there, never late.
 *
 * Nothing changes where the server's time is of use as it is. Once it wasn't,
 * this process counts for good, also when somebody sets the clock right
 * meanwhile: the keeper finds the authority over, or refuses the earlier end,
 * and the worker registers anew, as after any lapse.
 */
export function leaseOnThisClock(apart: (by: string) => void) {
  let counts = false, last: { fence: string; epoch: number; until: number } | null = null;
  /** `answer` with its `leaseExpiresAt` by this clock; `sentAt` is when its request went out (this clock). */
  return <T extends object>(answer: T, sentAt: number, now = Date.now()): T => {
    const lease = Lease.safeParse(answer);
    if (!lease.success) return answer;
    const { leaseExpiresAt, leaseLastsMs, workerFence } = lease.data, fence = JSON.stringify(workerFence);
    // The server answered between the request and now, so a right clock has its time between those two.
    const server = leaseExpiresAt - leaseLastsMs, by = Math.max(sentAt - server, 0) || Math.min(now - server, 0), left = leaseExpiresAt - now;
    if (!counts && Math.abs(by) > CLOCKS_AGREE_MS && (left < LEFT_MS.least || left > LEFT_MS.most)) {
      counts = true;
      apart(`${roughly(Math.abs(by))} ${by > 0 ? "ahead of" : "behind"}`);
    }
    let until = counts ? sentAt + leaseLastsMs : leaseExpiresAt;
    if (last?.fence === fence && until < last.until && last.until - until < SAME_LEASE_MS) until = last.until;
    // A late answer may still name the authority before this one.
    if (!last || workerFence.epoch >= last.epoch) last = { fence, epoch: workerFence.epoch, until };
    return until === leaseExpiresAt ? answer : { ...answer, leaseExpiresAt: until };
  };
}
