/** Byte-bounded streaming reader. The deadline covers reading only, never downstream effects.
 * Cancellation is best effort and is deliberately NOT awaited: a poisoned underlying
 * source may return a cancellation promise that never settles.
 */
export class BodyReadError extends Error {
  constructor(readonly code: "body_too_large" | "body_timeout" | "body_missing") {
    super(code);
  }
}
export async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  timeoutMs: number,
  /** Optional admission before growing beyond a small prefix. Waiting counts against the same deadline. */
  growth?: { initialBytes: number; beforeGrow: (signal: AbortSignal) => Promise<void>; signal?: AbortSignal },
): Promise<Buffer> {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new Error("Invalid body budget");
  if (growth && (!Number.isSafeInteger(growth.initialBytes) || growth.initialBytes < 0)) throw new Error("Invalid initial body budget");
  if (!body) throw new BodyReadError("body_missing");
  const reader = body.getReader();
  const deadline = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BodyReadError("body_timeout")), timeoutMs);
  });
  // One fixed allocation, or a prefix and one growth: 1-byte chunks must not cause unbounded Buffer/array
  // metadata overhead, and tiny views must not retain huge backing allocations.
  let bytes = Buffer.allocUnsafe(growth ? Math.min(limit, growth.initialBytes) : limit);
  let growing: AbortController | undefined;
  const abort = () => {
    growing?.abort(growth?.signal?.reason);
    void reader.cancel().catch(() => {});
  };
  growth?.signal?.addEventListener("abort", abort, { once: true });
  let size = 0,
    complete = false;
  const reading = (async () => {
    growth?.signal?.throwIfAborted();
    while (true) {
      // Also bound synchronous/zero-byte streams which can starve the timer callback.
      if (performance.now() >= deadline) throw new BodyReadError("body_timeout");
      const next = await reader.read();
      growth?.signal?.throwIfAborted();
      if (next.done) {
        complete = true;
        return bytes.subarray(0, size);
      }
      if (next.value.byteLength > limit - size) throw new BodyReadError("body_too_large");
      if (growth && next.value.byteLength > bytes.length - size) {
        growing = new AbortController();
        await growth.beforeGrow(growing.signal);
        growing.signal.throwIfAborted();
        if (performance.now() >= deadline) throw new BodyReadError("body_timeout");
        const full = Buffer.allocUnsafe(limit);
        bytes.copy(full, 0, 0, size);
        bytes = full;
      }
      bytes.set(next.value, size);
      size += next.value.byteLength;
    }
  })();
  try {
    // Race once, not per chunk (which would retain a timeout reaction per chunk).
    return await Promise.race([reading, timeout]);
  } finally {
    clearTimeout(timer);
    growth?.signal?.removeEventListener("abort", abort);
    if (!complete) abort();
    reader.releaseLock();
  }
}
