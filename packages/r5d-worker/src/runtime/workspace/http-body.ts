/** Byte-bounded streaming reader. The deadline covers reading only, never downstream effects.
 * Cancellation is best effort and is deliberately NOT awaited: a poisoned underlying
 * source may return a cancellation promise that never settles.
 */
export class BodyReadError extends Error {
  constructor(readonly code: "body_too_large" | "body_timeout" | "body_missing") {
    super(code);
  }
}
export async function readBoundedBody(body: ReadableStream<Uint8Array> | null, limit: number, timeoutMs: number): Promise<Buffer> {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new Error("Invalid body budget");
  if (!body) throw new BodyReadError("body_missing");
  const reader = body.getReader();
  const deadline = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BodyReadError("body_timeout")), timeoutMs);
  });
  // One fixed allocation: 1-byte chunks must not cause unbounded Buffer/array
  // metadata overhead, and tiny views must not retain huge backing allocations.
  const bytes = Buffer.allocUnsafe(limit);
  let size = 0,
    complete = false;
  const reading = (async () => {
    while (true) {
      // Also bound synchronous/zero-byte streams which can starve the timer callback.
      if (performance.now() >= deadline) throw new BodyReadError("body_timeout");
      const next = await reader.read();
      if (next.done) {
        complete = true;
        return bytes.subarray(0, size);
      }
      if (next.value.byteLength > limit - size) throw new BodyReadError("body_too_large");
      bytes.set(next.value, size);
      size += next.value.byteLength;
    }
  })();
  try {
    // Race once, not per chunk (which would retain a timeout reaction per chunk).
    return await Promise.race([reading, timeout]);
  } finally {
    clearTimeout(timer);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
