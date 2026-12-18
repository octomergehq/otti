import { errorDiagnostics } from "./error-diagnostics";
import {
  canonicalJson,
  negotiateProtocol,
  operationPayloadHash,
  RuntimeHello,
  RUNTIME_PROTOCOL,
} from "@ricsam/r5d-api/runtime-protocol";
import { BrowserLedger, type LedgerOptions } from "./ledger";
import { BROWSER_KEEPER_CAPABILITY, BrowserKeeperError, BrowserKeeperMessage, BrowserOperation, type BrowserReceipt } from "./protocol";

/** Granted by the authenticated transport, NEVER inferred from hello or request fields. */
export type BrowserAdapterPrincipal = { installationId: string; userId: string; ownerId: string };
/** This object and its browser handles live in the keeper, not in a replaceable socket adapter. */
export interface BrowserExecutor {
  execute(operation: BrowserOperation): Promise<unknown>;
  /** Keeper maintenance only; called after drain while still holding the exclusive ledger lock. */
  dispose?(): Promise<void>;
}
export type BrowserKeeperOptions = LedgerOptions & {
  executor: BrowserExecutor;
  instanceId: string;
  releaseId: string;
  maxInFlight?: number;
  maxPayloadBytes?: number;
};

export class BrowserKeeper {
  readonly hello: RuntimeHello;
  private readonly ledger: BrowserLedger;
  private readonly executor: BrowserExecutor;
  private readonly inFlight = new Map<string, Promise<BrowserReceipt>>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly maxInFlight: number;
  private readonly maxPayloadBytes: number;
  private readonly pruneTimer: ReturnType<typeof setInterval>;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private storageFailed = false;

  constructor(options: BrowserKeeperOptions) {
    this.hello = RuntimeHello.parse({
      installationId: options.installationId,
      instanceId: options.instanceId,
      releaseId: options.releaseId,
      role: "keeper",
      protocol: { min: RUNTIME_PROTOCOL, max: RUNTIME_PROTOCOL },
      capabilities: [BROWSER_KEEPER_CAPABILITY],
    });
    this.maxInFlight = options.maxInFlight ?? 128;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 2 * 1024 * 1024;
    if (![this.maxInFlight, this.maxPayloadBytes].every((value) => Number.isSafeInteger(value) && value > 0)) {
      throw new BrowserKeeperError("invalid_limits");
    }
    this.ledger = new BrowserLedger(options);
    this.executor = options.executor;
    this.pruneTimer = setInterval(
      () => {
        try {
          this.ledger.prune();
        } catch {
          this.storageFailed = true;
        }
      },
      Math.min(options.retentionMs ?? 60_000, 60_000),
    );
    this.pruneTimer.unref();
  }

  /** Callable versioned boundary. Transport disconnect is deliberately not an AbortSignal. */
  async handle(input: unknown, principal: BrowserAdapterPrincipal): Promise<BrowserReceipt | { ok: true } | null> {
    try {
      return await this.handleRequest(input, principal);
    } catch (error) {
      if (error instanceof BrowserKeeperError) throw error;
      this.storageFailed = true;
      throw new BrowserKeeperError("storage_unavailable");
    }
  }

  private async handleRequest(input: unknown, principal: BrowserAdapterPrincipal): Promise<BrowserReceipt | { ok: true } | null> {
    if (this.closing) throw new BrowserKeeperError("keeper_draining");
    if (this.storageFailed) throw new BrowserKeeperError("storage_unavailable");
    const parsed = BrowserKeeperMessage.safeParse(input);
    if (!parsed.success) throw new BrowserKeeperError("invalid_request");
    const { hello, request } = parsed.data;
    this.ledger.assertIdentity(principal.installationId, principal.userId);
    if (hello.instanceId !== principal.ownerId || hello.role !== "browser-adapter") throw new BrowserKeeperError("unauthorized_peer");
    try {
      negotiateProtocol(this.hello, hello, [BROWSER_KEEPER_CAPABILITY]);
    } catch {
      throw new BrowserKeeperError("incompatible_peer");
    }
    const operation = "operation" in request ? request.operation : null;
    const fence = operation?.fence ?? ("fence" in request ? request.fence : null);
    if (!fence) throw new BrowserKeeperError("invalid_request");
    this.ledger.assertIdentity(fence.installationId, operation?.userId ?? ("userId" in request ? request.userId : ""));
    if (fence.ownerId !== principal.ownerId) throw new BrowserKeeperError("unauthorized_owner");
    if (fence.resourceType === "browser-user" && fence.resourceId !== principal.userId) throw new BrowserKeeperError("wrong_identity");
    this.ledger.prune();
    if (request.method === "claim" || request.method === "renew") {
      this.ledger.claim(fence, request.expiresAt, request.method === "renew");
      return { ok: true };
    }
    if (request.method === "release") {
      this.ledger.release(fence);
      return { ok: true };
    }
    if (!operation) throw new BrowserKeeperError("invalid_request");
    // Snapshot caller-owned input BEFORE the async digest. Mutation cannot change the admitted effect.
    let frozen: BrowserOperation;
    try {
      const json = canonicalJson(operation);
      if (Buffer.byteLength(json) > this.maxPayloadBytes) throw new BrowserKeeperError("payload_too_large");
      frozen = BrowserOperation.parse(JSON.parse(json));
    } catch (error) {
      if (error instanceof BrowserKeeperError) throw error;
      throw new BrowserKeeperError("invalid_payload");
    }
    const hash = await operationPayloadHash(frozen);
    // Lease/owner may have changed during digest; all subsequent admission steps are synchronous.
    if (this.closing || this.storageFailed) throw new BrowserKeeperError("keeper_unavailable");
    this.ledger.assertFence(frozen.fence);
    const existing = this.ledger.find(frozen, hash);
    if (request.method === "inspect") return existing;
    if (existing) {
      const pending = this.inFlight.get(frozen.operationId);
      return pending ? structuredClone(await pending) : existing;
    }
    if (this.inFlight.size >= this.maxInFlight) throw new BrowserKeeperError("keeper_capacity");
    this.ledger.admit(frozen, hash); // FULL-synchronous commit before queuing/execution.
    const queueKey = `${frozen.fence.resourceType}:${frozen.fence.resourceId}`;
    const previous = this.queues.get(queueKey) ?? Promise.resolve();
    const pending = previous.then(() => this.perform(frozen, hash));
    this.inFlight.set(frozen.operationId, pending);
    const tail = pending
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        this.inFlight.delete(frozen.operationId);
        if (this.queues.get(queueKey) === tail) this.queues.delete(queueKey);
      });
    this.queues.set(queueKey, tail);
    return structuredClone(await pending);
  }

  private async perform(operation: BrowserOperation, hash: string): Promise<BrowserReceipt> {
    try {
      if (this.storageFailed) throw new BrowserKeeperError("storage_unavailable");
      // Higher epochs may finish admitted in-flight effects, but never start stale queued effects.
      try {
        this.ledger.assertFence(operation.fence);
      } catch {
        this.ledger.finish(operation.operationId, "cancelled", null, "stale_before_start");
        return this.ledger.find(operation, hash)!;
      }
      this.ledger.running(operation.operationId); // durable BEFORE calling browser code
      let resultJson: string | null = null;
      let uncertain = false;
      try {
        resultJson = canonicalJson(await this.executor.execute(operation));
      } catch (error) {
        try { console.error(JSON.stringify({ event: "browser_executor_uncertain", operationId: operation.operationId, sessionId: operation.sessionId, action: operation.kind, ...errorDiagnostics(error) })); } catch {}
        // A thrown timeout/navigation/disconnect may follow a click or upload. Do not call it retryable.
        uncertain = true;
      }
      this.ledger.finish(
        operation.operationId,
        uncertain ? "unknown" : "completed",
        resultJson,
        uncertain ? "executor_uncertain" : undefined,
      );
      return this.ledger.find(operation, hash)!; // receipt committed before reply, including late old-owner completion
    } catch {
      // Fail closed after storage trouble. A persisted running row becomes unknown on restart.
      this.storageFailed = true;
      throw new BrowserKeeperError("storage_unavailable");
    }
  }

  /** Personal transport only: call after authenticated server retirement, with
   * local delivery serialization held across preflight, execution and ACK. */
  retirementCandidates(): string[] { return this.ledger.retirementCandidates().filter(id => !this.inFlight.has(id)); }
  retire(operationId: string): void {
    if (this.inFlight.has(operationId)) throw new BrowserKeeperError("keeper_capacity");
    this.ledger.retire(operationId);
  }

  /** Maintenance only: adapter disconnection must NOT invoke close or executor disposal. */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    clearInterval(this.pruneTimer);
    return (this.closePromise = (async () => {
      await Promise.allSettled(this.inFlight.values());
      try {
        await this.executor.dispose?.();
      } finally {
        this.ledger.close();
      }
    })());
  }
}
