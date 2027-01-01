import { z } from "zod";
import { createHash } from "node:crypto";
import { OwnershipFence } from "@ricsam/r5d-api/runtime-protocol";
import { LEGACY_CHUNK_BYTES, STORAGE_LIMITS, StorageRequest, type StorageMutation, type WorkspaceWorkerWrite } from "./storage-wire";
import { WorkspaceError } from "./contracts";
import { storageRefusal } from "./storage-refusals";
import { readBoundedBody } from "./http-body";

export type StorageTransport = (request: StorageRequest) => Promise<unknown>;
type MutationInput = StorageMutation extends infer T ? (T extends StorageMutation ? Omit<T, "fence" | "callerFence"> : never) : never;
/** A workspace store write as its caller names it: the client adds both fences. */
type WorkspaceWriteInput = WorkspaceWorkerWrite extends infer T ? (T extends WorkspaceWorkerWrite ? Omit<T, "fence" | "callerFence"> : never) : never;
/** The token provider must issue installation/user/subject/exact storageCallerScope grants.
 * HTTPS deployments inject a fetch implementation with private mTLS, never disable verification.
 * Transport failures are unknown delivery. This client NEVER automatically retries a mutation. */
export class WorkspaceStorageClient {
  /** The authority's greeting (fence, capabilities, limits) is reused for a
   * short window: every mutation used to pay a second round-trip for it, and a
   * fence that goes stale within the window is refused before admission by the
   * authority itself. Any transport failure discards it. */
  private greeting?: { value: StorageHello; at: number };
  constructor(
    readonly installationId: string,
    private readonly transport: StorageTransport,
    private readonly caller: () => Promise<OwnershipFence>,
    private readonly helloTtlMs = 10_000,
  ) {}
  static http(options: {
    installationId: string;
    url: string;
    token: (request: StorageRequest) => Promise<string>;
    caller: () => Promise<OwnershipFence>;
    fetch?: typeof fetch;
  }) {
    const url = new URL(options.url);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/internal/storage/v1/rpc" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
    )
      throw new WorkspaceError("invalid_storage_url", "Use private verified HTTPS or explicit loopback storage RPC");
    return new WorkspaceStorageClient(
      options.installationId,
      async (request) => {
        const response = await (options.fetch ?? fetch)(url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
          headers: { authorization: `Bearer ${await options.token(request)}`, "content-type": "application/json" },
          body: JSON.stringify({ protocol: 1, installationId: options.installationId, request }),
        });
        const bytes = await readBoundedBody(response.body, STORAGE_LIMITS.requestBytes, 30_000).catch(() => {
          throw new WorkspaceError("invalid_response", "Storage response exceeded byte/time budget; inspect original receipt, no retry");
        });
        let body: { protocol?: unknown; result?: unknown; error?: unknown; message?: unknown; detail?: unknown; reason?: unknown; rejectedBeforeAdmission?: unknown } | null;
        try {
          body = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          throw new WorkspaceError("invalid_response", `Storage answered HTTP ${response.status} without a JSON body`);
        }
        // Storage's own reason and measurements travel on; an older
        // authority's bare code gets a reason worded by its admission.
        if (!response.ok)
          throw storageRefusal({ code: body?.error, message: body?.message, detail: body?.detail, reason: body?.reason, rejectedBeforeAdmission: body?.rejectedBeforeAdmission === true, request });
        if (body?.protocol !== 1 || !("result" in body)) throw new WorkspaceError("invalid_response", "Invalid storage envelope");
        return body.result;
      },
      options.caller,
    );
  }
  async read<T>(request: Exclude<StorageRequest, StorageMutation>): Promise<T> {
    return this.transport(StorageRequest.parse(request)) as Promise<T>;
  }
  /** The authority's current greeting, fetched at most once per TTL (again after a sleep, and when the clock was set). */
  async hello(): Promise<StorageHello> {
    if (this.greeting && Math.abs(Date.now() - this.greeting.at) < this.helloTtlMs) return this.greeting.value;
    const value = StorageHello.parse(await this.read({ method: "hello" }));
    if (value.installationId !== this.installationId) throw new WorkspaceError("wrong_installation", "Storage authority belongs to another installation");
    this.greeting = { value, at: Date.now() };
    return value;
  }
  /** Bytes per blob chunk: this client's ceiling, negotiated down to what the
   * authority advertises (an authority predating the advertisement gets the
   * legacy size). */
  async chunkBytes(): Promise<number> {
    const advertised = (await this.hello()).limits?.chunkBytes ?? LEGACY_CHUNK_BYTES;
    return Math.max(1, Math.min(STORAGE_LIMITS.chunkBytes, advertised));
  }
  async mutate<T>(input: MutationInput): Promise<T> {
    const hello = await this.hello();
    const callerFence = OwnershipFence.parse(await this.caller());
    if (
      hello.fence.installationId !== this.installationId ||
      callerFence.installationId !== this.installationId ||
      callerFence.resourceType === "storage-authority"
    )
      throw new WorkspaceError("wrong_installation", "Separate installation-bound caller ownership required");
    try {
      return (await this.transport(StorageRequest.parse({ ...input, fence: hello.fence, callerFence }))) as T;
    } catch (error) {
      this.greeting = undefined;
      throw error;
    }
  }
  /** A workspace store write (`workspace.get` with `ack`, `objects.put`,
   * `publish`): no operation receipt, both fences, as `mutate` names them.
   * Each is idempotent from its inputs and the current state, so a caller
   * whose answer was lost repeats it; this client never does by itself. */
  async workspaceWrite<T>(input: WorkspaceWriteInput): Promise<T> {
    const hello = await this.hello();
    const callerFence = OwnershipFence.parse(await this.caller());
    if (hello.fence.installationId !== this.installationId || callerFence.installationId !== this.installationId || callerFence.resourceType === "storage-authority")
      throw new WorkspaceError("wrong_installation", "Separate installation-bound caller ownership required");
    try {
      return (await this.transport(StorageRequest.parse({ ...input, fence: hello.fence, callerFence }))) as T;
    } catch (error) {
      this.greeting = undefined;
      throw error;
    }
  }
  /** Downloads are read-only and pinned to one immutable export. A lost cache
   * handle (eviction or foundation replacement) restarts from zero; it is not
   * a working-tree conflict and must never elect a remediation agent. */
  async downloadBundle(repositoryId: string): Promise<Buffer> {
    const chunkBytes = await this.chunkBytes();
    for (let attempt = 0; attempt < 3; attempt++) {
      const chunks: Buffer[] = [];
      let offset = 0, snapshot: string | null = null, size = -1, hash = "";
      try {
        do {
          const chunk: { data: string; offset: number; nextOffset: number; size: number; snapshot: string; sha256: string } = await this.read({
            method: "repository.bundle", repositoryId, snapshot, offset, limit: chunkBytes,
          });
          const bytes = Buffer.from(chunk.data, "base64");
          if (
            chunk.data !== bytes.toString("base64") || bytes.length > chunkBytes ||
            chunk.offset !== offset || chunk.nextOffset !== offset + bytes.length || !bytes.length ||
            !Number.isSafeInteger(chunk.size) || chunk.size > STORAGE_LIMITS.blobBytes || chunk.nextOffset > chunk.size ||
            (snapshot && (snapshot !== chunk.snapshot || size !== chunk.size || hash !== chunk.sha256))
          ) throw new WorkspaceError("invalid_bundle", "Chunk identity/size/offset changed; no checkout performed");
          snapshot = chunk.snapshot;
          size = chunk.size;
          hash = chunk.sha256;
          offset = chunk.nextOffset;
          chunks.push(bytes);
        } while (offset < size);
        const bundle = Buffer.concat(chunks);
        if (createHash("sha256").update(bundle).digest("hex") !== hash)
          throw new WorkspaceError("invalid_bundle", "Bundle SHA256 mismatch");
        return bundle;
      } catch (error) {
        if (!(error instanceof WorkspaceError) || error.code !== "conflict") throw error;
      }
    }
    throw new WorkspaceError("mirror_advanced", "Repository download changed repeatedly; retry synchronization", true);
  }
  /** Uploads `bytes` as blob `blobId` in ordered, negotiated-size chunks; the
   * last append seals it. Each chunk is its own durable operation
   * (`<operationId>-chunk-<offset>`), so a repeated upload of the same bytes
   * settles against the original receipts. */
  async appendBlob(bytes: Buffer, blobId: string, operationId: string): Promise<void> {
    const chunkBytes = await this.chunkBytes();
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
      const end = Math.min(bytes.length, offset + chunkBytes);
      await this.mutate({
        method: "blob.append",
        operationId: `${operationId}-chunk-${offset}`,
        blobId,
        kind: "blob",
        offset,
        data: bytes.subarray(offset, end).toString("base64"),
        seal: end === bytes.length,
      });
    }
  }
}
const StorageHello = z
  .object({
    protocol: z.literal(1),
    installationId: z.string(),
    fence: OwnershipFence,
    capabilities: z.array(z.string()),
    limits: z.object({ chunkBytes: z.number().int().min(1).optional() }).passthrough().optional(),
  })
  .passthrough();
export type StorageHello = z.infer<typeof StorageHello>;
