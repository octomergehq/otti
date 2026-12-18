import { z } from "zod";

// Deliberately independent of legacy RPC and server startup modules. These wire
// projections match /api/v1; opaque transcript payloads are never commands.
const Id = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const Revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Kind = z.enum(["prompt", "steer", "stop", "force", "wake"]);
const Snapshot = z
  .object({
    userId: Id,
    sessionId: Id,
    state: z.enum(["idle", "queued", "running", "waiting", "blocked", "passive"]),
    revision: Revision,
    headId: Id.nullable(),
    activeRunId: Id.nullable(),
    waitUntil: z.string().nullable(),
  })
  .strict();
const Node = z.object({ nodeId: Id, parentId: Id.nullable(), revision: Revision, runId: Id.nullable(), payload: z.unknown() }).strict();
const Receipt = z.object({ id: Id, sequence: Revision, kind: Kind, payload: z.unknown(), appliedRunId: Id.nullable() }).strict();
const Hello = z
  .object({
    installationId: Id,
    instanceId: Id,
    releaseId: Id,
    role: z.enum(["web", "scheduler", "runner", "gateway", "worker-adapter", "browser-adapter", "executor", "keeper", "storage"]),
    protocol: z.object({ min: z.number().int().positive(), max: z.number().int().positive() }).strict(),
    capabilities: z.array(z.string().min(1).max(100)).max(100),
  })
  .strict();
const Negotiation = z.object({ hello: Hello, protocol: z.literal(1) }).strict();
const Page = z.object({ nodes: z.array(Node), nextCursor: Revision }).strict();
export type RuntimeSnapshot = z.infer<typeof Snapshot>;
export type RuntimeNode = z.infer<typeof Node>;
export type RuntimeReceipt = z.infer<typeof Receipt>;
export type RuntimeNegotiation = z.infer<typeof Negotiation>;
export type RuntimeNodesPage = z.infer<typeof Page>;
export type RuntimeInputKind = z.infer<typeof Kind>;
export interface RuntimeInput {
  readonly id: string;
  readonly kind: RuntimeInputKind;
  readonly payload: unknown;
}
export interface RuntimeIdentity {
  readonly installationId: string;
  readonly subject: string;
  readonly userId: string;
}
export interface RuntimeClientOptions extends RuntimeIdentity {
  /** An explicit isolated API origin, never inferred from a credential or transcript. */
  origin: string;
  token: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}
export class RuntimeClientError extends Error {
  constructor(
    readonly code: "configuration" | "transport" | "http" | "contract",
    readonly status?: number,
  ) {
    // Never include server bodies, tokens, input text, URLs, or raw fetch exceptions.
    super(code === "http" ? `Runtime request failed (HTTP ${status})` : `Runtime ${code} error`);
    this.name = "RuntimeClientError";
  }
}

/** Lossless, stable JSON freezes a request before the first attempt. */
export function runtimeJson(value: unknown): string {
  const seen = new Set<object>();
  function visit(item: unknown): unknown {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object" || !item || seen.has(item)) throw new RuntimeClientError("contract");
    seen.add(item);
    try {
      if (Array.isArray(item)) {
        if (Object.keys(item).length !== item.length) throw new RuntimeClientError("contract");
        return item.map(visit);
      }
      if (
        (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) ||
        Object.getOwnPropertySymbols(item).length
      )
        throw new RuntimeClientError("contract");
      const result = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(item).sort()) result[key] = visit((item as Record<string, unknown>)[key]);
      return result;
    } finally {
      seen.delete(item);
    }
  }
  return JSON.stringify(visit(value));
}
export function validateRuntimeId(id: string): string {
  const parsed = Id.safeParse(id);
  if (!parsed.success) throw new RuntimeClientError("configuration");
  return parsed.data;
}
export function normalizeRuntimeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeClientError("configuration");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  )
    throw new RuntimeClientError("configuration");
  return url.origin;
}

export class RuntimeClient {
  readonly origin: string;
  readonly identity: RuntimeIdentity;
  #token: string;
  #fetch: typeof globalThis.fetch;
  #timeout: number;
  #negotiated = false;
  constructor(options: RuntimeClientOptions) {
    this.origin = normalizeRuntimeOrigin(options.origin);
    this.identity = Object.freeze({
      installationId: validateRuntimeId(options.installationId),
      subject: validateRuntimeId(options.subject),
      userId: validateRuntimeId(options.userId),
    });
    if (!options.token || options.token.length > 8192 || /\s/.test(options.token)) throw new RuntimeClientError("configuration");
    this.#token = options.token;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeout = options.timeoutMs ?? 10_000;
    if (!Number.isFinite(this.#timeout) || this.#timeout < 1) throw new RuntimeClientError("configuration");
  }
  /** Drop the only client-held credential; this object must not be reused. */
  close() {
    this.#token = "";
    this.#negotiated = false;
  }
  async #request<T>(method: string, path: string, schema: z.ZodType<T>, body?: string, signal?: AbortSignal): Promise<T> {
    if (!this.#token) throw new RuntimeClientError("configuration");
    const timeout = AbortSignal.timeout(this.#timeout);
    let response: Response;
    try {
      response = await this.#fetch(`${this.origin}/api/v1/${path}`, {
        method,
        body,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: {
          authorization: `Bearer ${this.#token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
    } catch {
      throw new RuntimeClientError("transport");
    }
    if (!response.ok) throw new RuntimeClientError("http", response.status);
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new RuntimeClientError("contract");
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new RuntimeClientError("contract");
    return parsed.data;
  }
  async negotiate(signal?: AbortSignal): Promise<RuntimeNegotiation> {
    const required = ["durable-input-v1", "conversation-cursor-v1"];
    const result = await this.#request(
      "POST",
      "negotiate",
      Negotiation,
      runtimeJson({
        installationId: this.identity.installationId,
        instanceId: this.identity.subject,
        // v1 has no client role. This is a wire label, not an authorization claim;
        // the server still requires an authenticated user token for session APIs.
        releaseId: "runtime-client-v1",
        role: "web",
        protocol: { min: 1, max: 1 },
        capabilities: required,
      }),
      signal,
    ).catch((error) => {
      this.#negotiated = false;
      throw error;
    });
    if (
      result.hello.installationId !== this.identity.installationId ||
      result.hello.role !== "web" ||
      result.hello.protocol.min > 1 ||
      result.hello.protocol.max < 1 ||
      !required.every((c) => result.hello.capabilities.includes(c))
    ) {
      this.#negotiated = false;
      throw new RuntimeClientError("contract");
    }
    this.#negotiated = true;
    return result;
  }
  #path(sessionId: string) {
    if (!this.#negotiated) throw new RuntimeClientError("configuration");
    return `sessions/${encodeURIComponent(validateRuntimeId(sessionId))}`;
  }
  async #snapshot(method: "GET" | "PUT", sessionId: string, signal?: AbortSignal): Promise<RuntimeSnapshot> {
    const value = await this.#request(method, this.#path(sessionId), Snapshot, undefined, signal);
    if (value.sessionId !== sessionId || value.userId !== this.identity.userId) throw new RuntimeClientError("contract");
    return value;
  }
  createSession(sessionId: string, signal?: AbortSignal) {
    return this.#snapshot("PUT", sessionId, signal);
  }
  getSession(sessionId: string, signal?: AbortSignal) {
    return this.#snapshot("GET", sessionId, signal);
  }
  async acceptInput(sessionId: string, input: RuntimeInput, signal?: AbortSignal): Promise<RuntimeReceipt> {
    validateRuntimeId(input.id);
    if (!Kind.safeParse(input.kind).success) throw new RuntimeClientError("contract");
    const body = runtimeJson({ id: input.id, kind: input.kind, payload: input.payload });
    const expected = JSON.parse(body) as RuntimeInput;
    if (new TextEncoder().encode(body).byteLength > 250_000) throw new RuntimeClientError("configuration");
    const value = await this.#request("POST", `${this.#path(sessionId)}/inputs`, Receipt, body, signal);
    if (
      value.id !== expected.id ||
      value.kind !== expected.kind ||
      runtimeJson(value.payload) !== runtimeJson(expected.payload) ||
      value.sequence < 1
    )
      throw new RuntimeClientError("contract");
    return value;
  }
  async getNodes(sessionId: string, after = 0, signal?: AbortSignal): Promise<RuntimeNodesPage> {
    if (!Number.isSafeInteger(after) || after < 0) throw new RuntimeClientError("configuration");
    const result = await this.#request("GET", `${this.#path(sessionId)}/nodes?after=${after}`, Page, undefined, signal);
    if (result.nextCursor < after || result.nodes.some((node) => node.revision < 1 || node.revision > result.nextCursor))
      throw new RuntimeClientError("contract");
    return result;
  }
}
