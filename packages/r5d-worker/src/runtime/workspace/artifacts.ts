import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { constants, type Stats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { noSymlinkAncestors, durableJson, readRegular } from "./files";
import { WorkspaceError, type WorkspaceIdentity } from "./contracts";

export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
/** Original bytes per batched transfer chunk. Base64 grows it to 873,816
 * characters, which leaves the relay's 1 MB action budget room for the
 * envelope. Workers before the batched protocol took 64 KiB chunks. */
export const ARTIFACT_CHUNK_BYTES = 640 * 1024;
export const LEGACY_ARTIFACT_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BASE64 = Math.ceil(ARTIFACT_CHUNK_BYTES / 3) * 4;
/** A record made within this window of the file's own modification time is
 * not trusted: a same-size rewrite inside one timestamp tick would be
 * invisible to metadata (git's racy-clean rule). Such a copy is hashed once
 * more and trusted from then on. */
export const ARTIFACT_RACY_WINDOW_MS = 2000;
export const DEFAULT_ARTIFACT_CACHE_BYTES = 4 * 1024 * 1024 * 1024;
/** A cached object used this recently survives eviction even over budget. */
export const ARTIFACT_CACHE_MIN_IDLE_MS = 24 * 60 * 60 * 1000;
/** An interrupted transfer keeps its partial bytes this long. */
export const ARTIFACT_PARTIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COLLECTION_INTERVAL_MS = 60 * 60 * 1000;
const RECORD_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Filename = z
  .string()
  .min(1)
  .max(200)
  .refine((name) => name !== "." && name !== ".." && !/[\\/\0]/.test(name));
const Size = z.number().int().min(0).max(MAX_ARTIFACT_BYTES);
/** Immutable content is identified by the SHA-256 and size of its original bytes. */
export const SessionArtifactIdentity = z.object({ filename: Filename, sha256: Sha256, size: Size }).strict();
export type SessionArtifactIdentity = z.infer<typeof SessionArtifactIdentity>;
export const SessionArtifactManifest = z.array(SessionArtifactIdentity).max(1000);
export type SessionArtifactManifest = z.infer<typeof SessionArtifactManifest>;
/** One bounded read: which of a session's artifacts this worker already
 * holds, which it still needs and from which offset each resumes. */
export const SessionArtifactCheck = z.object({ method: z.literal("artifacts"), manifest: SessionArtifactManifest }).strict();
export type SessionArtifactCheck = z.infer<typeof SessionArtifactCheck>;
export const SessionArtifactCheckResult = z
  .object({
    ready: z.array(Filename).max(1000),
    missing: z.array(z.object({ filename: Filename, sha256: Sha256, size: Size, nextOffset: Size }).strict()).max(1000),
    /** Session copies that no longer hold the manifest's bytes. Artifacts are
     * immutable inputs, so this is reported rather than silently repaired. */
    conflicts: z.array(z.object({ filename: Filename, code: z.string().min(1).max(100) }).strict()).max(1000),
    cacheHits: z.number().int().nonnegative(),
    rehashed: z.number().int().nonnegative(),
  })
  .strict();
export type SessionArtifactCheckResult = z.infer<typeof SessionArtifactCheckResult>;
export const SessionArtifactChunk = z
  .object({
    method: z.literal("materializeArtifact"),
    id: RuntimeId,
    filename: Filename,
    sha256: Sha256,
    size: Size,
    offset: Size,
    base64: z.string().max(MAX_CHUNK_BASE64),
    seal: z.boolean(),
    /** `zstd`: `base64` carries one zstd frame holding `rawLength` original bytes. */
    encoding: z.literal("zstd").optional(),
    rawLength: z.number().int().min(0).max(ARTIFACT_CHUNK_BYTES).optional(),
  })
  .strict();
export type SessionArtifactChunk = z.infer<typeof SessionArtifactChunk>;
export const SessionArtifactChunkResult = z
  .object({ filename: Filename, sha256: Sha256, size: Size, nextOffset: Size, complete: z.boolean() })
  .strict();
export type SessionArtifactChunkResult = z.infer<typeof SessionArtifactChunkResult>;
/** What the worker sets in every agent shell: the managed root (`$OTTI_ROOT`
 * of portable paths) and the conversation. The server may not send them
 * (`runtime/protocol.ts`), nor may a shell's own request. */
export const RESERVED_ARTIFACT_ENV = ["OTTI_ROOT", "OTTI_SESSION_ID"] as const;
/** Session working memory: ordinary synchronized files under `$OTTI_ROOT/memory/<session-id>/`. */
export const SESSION_MEMORY_DIRECTORY = "memory";

type ZstdZlib = {
  constants: { ZSTD_c_compressionLevel: number };
  zstdCompressSync?: (buffer: Uint8Array, options?: { params?: Record<number, number> }) => Buffer;
  zstdDecompressSync?: (buffer: Uint8Array, options?: { maxOutputLength?: number }) => Buffer;
};
const zstd = zlib as unknown as ZstdZlib;
/** Whether this runtime's zlib carries zstd (Bun 1.2+, Node 22.15+). */
export const ARTIFACT_ZSTD_SUPPORTED = typeof zstd.zstdCompressSync === "function" && typeof zstd.zstdDecompressSync === "function";
export function compressArtifactChunk(bytes: Buffer, level = 3): Buffer | null {
  if (!zstd.zstdCompressSync) return null;
  return zstd.zstdCompressSync(bytes, { params: { [zstd.constants.ZSTD_c_compressionLevel]: level } });
}
/** Decompresses one chunk within its declared size: a frame that is truncated,
 * corrupt or that would expand past `rawLength` is refused before anything is
 * written. */
export function decompressArtifactChunk(frame: Buffer, rawLength: number): Buffer {
  if (!zstd.zstdDecompressSync) throw new WorkspaceError("invalid_artifact_chunk", "This worker cannot decompress zstd artifact chunks", true);
  let bytes: Buffer;
  try {
    bytes = zstd.zstdDecompressSync(frame, { maxOutputLength: Math.max(1, rawLength) });
  } catch {
    throw new WorkspaceError("invalid_artifact_chunk", "Compressed artifact chunk is truncated, corrupt or larger than declared", true);
  }
  if (bytes.length !== rawLength) throw new WorkspaceError("invalid_artifact_chunk", "Compressed artifact chunk does not hold its declared bytes", true);
  return bytes;
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const metrics = {
  checks: 0,
  files: 0,
  ready: 0,
  rehashed: 0,
  cacheHits: 0,
  missing: 0,
  conflicts: 0,
  chunks: 0,
  bytesReceived: 0,
  bytesDecoded: 0,
  zstdChunks: 0,
  publications: 0,
  verificationFailures: 0,
  collections: 0,
  evictions: 0,
  staleParts: 0,
};
/** Bounded, content-free counters since this process started. */
export function sessionArtifactMetrics() {
  return { ...metrics };
}
const locks = new Map<string, Promise<unknown>>();
/** Serializes work on one cached object within this process: concurrent
 * sessions transferring identical content share its staging file. */
async function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const task = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  locks.set(key, task);
  try {
    return await task;
  } finally {
    if (locks.get(key) === task) locks.delete(key);
  }
}
const collections = new Map<string, number>();
type Layout = { sessionDirectory: string; objects: string; incoming: string; records: string; account: string };
type ObjectRecord = { version: 1; sha256: string; size: number; dev: number; ino: number; mtimeMs: number; verifiedAt: number; lastUsedAt: number };
type SessionRecord = { version: 1; filename: string; sha256: string; size: number; dev: number; ino: number; mtimeMs: number; verifiedAt: number };
type CopyState = { state: "ready" } | { state: "absent" } | { state: "conflict"; code: string };
const stat = (file: string) =>
  fs.lstat(file).then(
    (value) => value,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
/** Metadata proves content only while every recorded field still matches and
 * the record itself was made clear of the file's own modification time. */
function trusted(record: { sha256: string; size: number; dev: number; ino: number; mtimeMs: number; verifiedAt: number } | null, st: Stats, sha256: string, size: number) {
  return (
    !!record &&
    st.isFile() &&
    record.sha256 === sha256 &&
    record.size === size &&
    st.size === size &&
    record.dev === st.dev &&
    record.ino === st.ino &&
    record.mtimeMs === st.mtimeMs &&
    record.verifiedAt - st.mtimeMs >= ARTIFACT_RACY_WINDOW_MS
  );
}
async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
/** Creates each level in turn, so a symlinked parent is refused before anything
 * is created beneath it. An existing directory is accepted unchanged. */
async function privateDirectories(directories: readonly string[]) {
  for (const directory of directories) {
    await fs.mkdir(directory, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    await noSymlinkAncestors(directory);
  }
}
function configuredCacheBudget() {
  const value = Number(process.env.OTTI_ARTIFACT_CACHE_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_ARTIFACT_CACHE_BYTES;
}
/** Session artifacts never join repository snapshots or another session's env.
 *
 * Content lives once per account under the cache root, immutable and named by
 * its SHA-256; each session gets its own writable copy (a clone where the
 * filesystem supports it) under `$OTTI_ROOT/artifacts/<session-id>/`. Verified
 * objects and session copies carry sidecar records so an unchanged file is
 * trusted by metadata instead of being hashed on every shell call. */
export class SessionArtifactStore {
  constructor(
    readonly workspaceRoot: string,
    readonly cacheRoot = path.join(workspaceRoot, ".artifact-cache"),
    private readonly options: { cacheBudgetBytes?: number } = {},
  ) {}
  /** The session's memory folder exists before its first shell or host-path file
   * operation on this worker, including after a transfer or rehydration. Git does
   * not carry an empty directory, so every worker creates it on demand; files
   * written there synchronize with the workspace like any other.
   * Advisory: a damaged path (a file, a symlink) is reported by the tool that
   * uses it rather than refusing an unrelated command, and nothing is created
   * through a symlinked component. */
  async ensureMemory(identity: WorkspaceIdentity): Promise<boolean> {
    try {
      const sessionId = RuntimeId.parse(identity.sessionId);
      const memory = path.join(this.workspaceRoot, SESSION_MEMORY_DIRECTORY),
        folder = path.join(memory, sessionId);
      await privateDirectories([this.workspaceRoot, memory, folder]);
      // A file where the folder belongs is left for the tool to report.
      return (await fs.lstat(folder)).isDirectory();
    } catch {
      return false;
    }
  }
  async environment(identity: WorkspaceIdentity) {
    const sessionId = RuntimeId.parse(identity.sessionId);
    RuntimeId.parse(identity.userId);
    const root = this.workspaceRoot;
    await privateDirectories([root, path.join(root, "artifacts"), path.join(root, "artifacts", sessionId)]);
    await this.ensureMemory(identity);
    return { OTTI_ROOT: root, OTTI_SESSION_ID: sessionId };
  }
  private async layout(identity: WorkspaceIdentity): Promise<Layout> {
    const userId = RuntimeId.parse(identity.userId),
      sessionId = RuntimeId.parse(identity.sessionId);
    const account = path.join(this.cacheRoot, sha(userId));
    const layout = {
      account,
      sessionDirectory: path.join(this.workspaceRoot, "artifacts", sessionId),
      objects: path.join(account, "objects"),
      incoming: path.join(account, "incoming"),
      records: path.join(account, "sessions", sessionId),
    };
    await privateDirectories([this.cacheRoot, account, layout.objects, layout.incoming, path.join(account, "sessions"), layout.records]);
    return layout;
  }
  private async record<T>(file: string): Promise<T | null> {
    try {
      return JSON.parse((await readRegular(file, 4096)).toString()) as T;
    } catch {
      // A missing or damaged record is a miss: the file is hashed again.
      return null;
    }
  }
  private sessionRecordPath(layout: Layout, filename: string) {
    return path.join(layout.records, `${sha(filename)}.json`);
  }
  /** Whether the session's copy holds exactly the manifest's bytes. */
  private async sessionCopyState(layout: Layout, file: SessionArtifactIdentity, now: number): Promise<CopyState> {
    const destination = path.join(layout.sessionDirectory, file.filename);
    const st = await stat(destination);
    if (!st) return { state: "absent" };
    if (st.isSymbolicLink() || !st.isFile()) return { state: "conflict", code: "artifact_changed" };
    const recordPath = this.sessionRecordPath(layout, file.filename);
    const record = await this.record<SessionRecord>(recordPath);
    if (record?.filename === file.filename && trusted(record, st, file.sha256, file.size)) return { state: "ready" };
    if (st.size !== file.size || (await digest(destination)) !== file.sha256) return { state: "conflict", code: "artifact_changed" };
    metrics.rehashed++;
    await durableJson(recordPath, { version: 1, ...file, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, verifiedAt: now } satisfies SessionRecord);
    return { state: "ready" };
  }
  /** The cached object's path when it verifiably holds `sha256`, else null.
   * Content-addressed storage never holds other bytes under a name, so a
   * corrupt or damaged object is removed rather than kept. Callers hold the
   * object's lock. */
  private async verifiedObject(layout: Layout, sha256: string, size: number, now: number): Promise<string | null> {
    const objectPath = path.join(layout.objects, sha256),
      recordPath = `${objectPath}.json`;
    const st = await stat(objectPath);
    if (!st) return null;
    const record = await this.record<ObjectRecord>(recordPath);
    if (!st.isSymbolicLink() && trusted(record, st, sha256, size)) {
      if (now - record!.lastUsedAt >= RECORD_TOUCH_INTERVAL_MS) await durableJson(recordPath, { ...record!, lastUsedAt: now }).catch(() => {});
      return objectPath;
    }
    if (!st.isSymbolicLink() && st.isFile() && st.size === size && (await digest(objectPath)) === sha256) {
      metrics.rehashed++;
      await durableJson(recordPath, { version: 1, sha256, size, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, verifiedAt: now, lastUsedAt: now } satisfies ObjectRecord);
      return objectPath;
    }
    metrics.verificationFailures++;
    await fs.rm(objectPath, { force: true });
    await fs.rm(recordPath, { force: true });
    return null;
  }
  /** Copies (clones where the filesystem can) a verified object into the
   * session directory without ever replacing a file already there. */
  private async publishCopy(layout: Layout, objectPath: string, destination: string): Promise<"published" | "existed"> {
    const temporary = path.join(layout.incoming, `${path.basename(objectPath)}.${randomBytes(6).toString("hex")}.copy`);
    const install = async (source: string) => {
      try {
        await fs.link(source, destination);
        return "published" as const;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return "existed" as const;
        throw error;
      }
    };
    try {
      await fs.copyFile(objectPath, temporary, constants.COPYFILE_FICLONE);
      await fs.chmod(temporary, 0o600);
      let outcome: "published" | "existed";
      try {
        outcome = await install(temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        // The cache and the session directory sit on different filesystems:
        // stage the copy beside its destination instead.
        const local = path.join(layout.sessionDirectory, `.r5d-materialize-${randomBytes(6).toString("hex")}`);
        try {
          await fs.copyFile(temporary, local, constants.COPYFILE_FICLONE);
          await fs.chmod(local, 0o600);
          outcome = await install(local);
        } finally {
          await fs.rm(local, { force: true });
        }
      }
      if (outcome === "published") {
        await syncDirectory(layout.sessionDirectory);
        metrics.publications++;
      }
      return outcome;
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  /** The session holds a copy of the verified object under `file.filename`, or
   * the copy it already holds is proven to be that content. Callers hold the
   * object's lock. */
  private async ensureSessionCopy(layout: Layout, file: SessionArtifactIdentity, objectPath: string, now: number) {
    const destination = path.join(layout.sessionDirectory, file.filename);
    let state = await this.sessionCopyState(layout, file, now);
    if (state.state === "absent") {
      await noSymlinkAncestors(layout.sessionDirectory);
      if ((await this.publishCopy(layout, objectPath, destination)) === "published") {
        const st = await fs.lstat(destination);
        await durableJson(this.sessionRecordPath(layout, file.filename), { version: 1, ...file, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, verifiedAt: now } satisfies SessionRecord);
        return;
      }
      state = await this.sessionCopyState(layout, file, now);
    }
    if (state.state === "conflict")
      throw new WorkspaceError(
        "artifact_changed",
        `${file.filename}: the session copy of this artifact was modified on the worker. Artifacts under $OTTI_ROOT/artifacts/$OTTI_SESSION_ID are immutable inputs; remove the modified copy to have it materialized again`,
        true,
      );
  }
  /** Where an interrupted transfer of this content resumes, discarding a
   * partial that belongs to another declared size. */
  private async partialOffset(layout: Layout, file: SessionArtifactIdentity) {
    const partPath = path.join(layout.incoming, `${file.sha256}.part`),
      bindingPath = `${partPath}.json`;
    const binding = await this.record<{ sha256: string; size: number }>(bindingPath);
    const st = await stat(partPath);
    if (st && !st.isSymbolicLink() && st.isFile() && binding?.sha256 === file.sha256 && binding.size === file.size && st.size <= file.size) return st.size;
    await fs.rm(partPath, { force: true });
    await fs.rm(bindingPath, { force: true });
    return 0;
  }
  /** One request answers the whole manifest: unchanged copies are trusted by
   * their records, absent copies are cloned from the account cache when it
   * holds their content, and only what is truly missing is asked for. */
  async check(identity: WorkspaceIdentity, input: unknown): Promise<SessionArtifactCheckResult> {
    const { manifest } = SessionArtifactCheck.parse(input);
    const now = Date.now();
    await this.environment(identity);
    const layout = await this.layout(identity);
    const result: SessionArtifactCheckResult = { ready: [], missing: [], conflicts: [], cacheHits: 0, rehashed: 0 };
    const names = new Set<string>(),
      rehashedBefore = metrics.rehashed;
    for (const file of manifest) {
      if (names.has(file.filename)) throw new WorkspaceError("invalid_input", "An artifact manifest names each file once", true);
      names.add(file.filename);
      const copy = await this.sessionCopyState(layout, file, now);
      if (copy.state === "conflict") {
        result.conflicts.push({ filename: file.filename, code: copy.code });
        continue;
      }
      if (copy.state === "ready") {
        result.ready.push(file.filename);
        continue;
      }
      const objectPath = path.join(layout.objects, file.sha256);
      const outcome = await locked(objectPath, async (): Promise<CopyState> => {
        const object = await this.verifiedObject(layout, file.sha256, file.size, now);
        if (!object) return { state: "absent" };
        try {
          await this.ensureSessionCopy(layout, file, object, now);
          return { state: "ready" };
        } catch (error) {
          if (error instanceof WorkspaceError && error.code === "artifact_changed") return { state: "conflict", code: error.code };
          throw error;
        }
      });
      if (outcome.state === "ready") {
        result.ready.push(file.filename);
        result.cacheHits++;
        metrics.cacheHits++;
      } else if (outcome.state === "conflict") result.conflicts.push({ filename: file.filename, code: outcome.code });
      else result.missing.push({ ...file, nextOffset: await this.partialOffset(layout, file) });
    }
    result.rehashed = metrics.rehashed - rehashedBefore;
    metrics.checks++;
    metrics.files += manifest.length;
    metrics.ready += result.ready.length;
    metrics.missing += result.missing.length;
    metrics.conflicts += result.conflicts.length;
    void this.maybeCollect(now);
    return result;
  }
  /** Applies one chunk of an object's original bytes. Chunks arrive in order
   * and may be repeated; the sealing chunk verifies the whole object before it
   * is published, immutably, into the account cache and copied to the session. */
  async materialize(identity: WorkspaceIdentity, input: unknown): Promise<SessionArtifactChunkResult> {
    const chunk = SessionArtifactChunk.parse(input);
    if ((chunk.encoding === undefined) !== (chunk.rawLength === undefined))
      throw new WorkspaceError("invalid_artifact_chunk", "rawLength accompanies a compressed chunk", true);
    const frame = Buffer.from(chunk.base64, "base64");
    if (frame.toString("base64") !== chunk.base64) throw new WorkspaceError("invalid_artifact_chunk", "Invalid bounded artifact bytes", true);
    const bytes = chunk.encoding === "zstd" ? decompressArtifactChunk(frame, chunk.rawLength!) : frame;
    if (bytes.length > ARTIFACT_CHUNK_BYTES || chunk.offset + bytes.length > chunk.size)
      throw new WorkspaceError("invalid_artifact_chunk", "Invalid bounded artifact bytes", true);
    metrics.chunks++;
    metrics.bytesReceived += frame.length;
    metrics.bytesDecoded += bytes.length;
    if (chunk.encoding) metrics.zstdChunks++;
    const now = Date.now();
    await this.environment(identity);
    const layout = await this.layout(identity);
    const file = { filename: chunk.filename, sha256: chunk.sha256, size: chunk.size };
    const objectPath = path.join(layout.objects, chunk.sha256);
    return locked(objectPath, async () => {
      const existing = await this.verifiedObject(layout, chunk.sha256, chunk.size, now);
      if (existing) {
        await this.ensureSessionCopy(layout, file, existing, now);
        return { ...file, nextOffset: chunk.size, complete: true };
      }
      const partPath = path.join(layout.incoming, `${chunk.sha256}.part`),
        bindingPath = `${partPath}.json`;
      const binding = await this.record<{ sha256: string; size: number }>(bindingPath);
      if (binding && (binding.sha256 !== chunk.sha256 || binding.size !== chunk.size))
        throw new WorkspaceError("artifact_payload_mismatch", "Artifact content identity is already bound to another size", true);
      if (!binding) await durableJson(bindingPath, { sha256: chunk.sha256, size: chunk.size });
      const handle = await fs.open(partPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      let staged: number;
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size > chunk.size || chunk.offset > st.size)
          throw new WorkspaceError("artifact_offset_mismatch", `Artifact chunk is out of order: ${st.size} bytes are staged`, true);
        const overlap = Math.min(bytes.length, st.size - chunk.offset);
        if (overlap > 0) {
          const existingBytes = Buffer.alloc(overlap);
          const read = await handle.read(existingBytes, 0, overlap, chunk.offset);
          if (read.bytesRead !== overlap || !existingBytes.equals(bytes.subarray(0, overlap)))
            throw new WorkspaceError("artifact_payload_mismatch", "Retried artifact bytes differ", true);
        }
        let written = overlap;
        while (written < bytes.length) {
          const result = await handle.write(bytes, written, bytes.length - written, chunk.offset + written);
          if (!result.bytesWritten) throw new Error("Artifact write stopped");
          written += result.bytesWritten;
        }
        await handle.sync();
        staged = Math.max(st.size, chunk.offset + bytes.length);
      } finally {
        await handle.close();
      }
      if (!chunk.seal) return { ...file, nextOffset: staged, complete: false };
      if (staged !== chunk.size || (await digest(partPath)) !== chunk.sha256) {
        await fs.rm(partPath, { force: true });
        await fs.rm(bindingPath, { force: true });
        metrics.verificationFailures++;
        throw new WorkspaceError("artifact_digest_mismatch", "Artifact checksum is incomplete or invalid; the partial transfer was discarded", true);
      }
      await fs.chmod(partPath, 0o400);
      await fs.rename(partPath, objectPath);
      const st = await fs.lstat(objectPath);
      await durableJson(`${objectPath}.json`, { version: 1, sha256: chunk.sha256, size: chunk.size, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, verifiedAt: now, lastUsedAt: now } satisfies ObjectRecord);
      await syncDirectory(layout.objects);
      await fs.rm(bindingPath, { force: true });
      await this.ensureSessionCopy(layout, file, objectPath, now);
      return { ...file, nextOffset: chunk.size, complete: true };
    });
  }
  /** Bounded retention: partial transfers older than their TTL go, and when an
   * account's verified objects exceed the budget the least recently used ones
   * that have been idle for a day go first. Session copies are independent
   * files and are never touched; nothing outside the cache root is. */
  async collectGarbage(input: { budgetBytes?: number; now?: number } = {}) {
    const now = input.now ?? Date.now(),
      budget = input.budgetBytes ?? this.options.cacheBudgetBytes ?? configuredCacheBudget();
    const summary = { objects: 0, bytes: 0, evicted: 0, freedBytes: 0, staleParts: 0 };
    const accounts = await fs.readdir(this.cacheRoot, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const account of accounts) {
      if (!account.isDirectory()) continue;
      const incoming = path.join(this.cacheRoot, account.name, "incoming"),
        objects = path.join(this.cacheRoot, account.name, "objects");
      for (const name of await fs.readdir(incoming).catch(() => [] as string[])) {
        if (!name.endsWith(".part")) continue;
        const partPath = path.join(incoming, name),
          st = await stat(partPath);
        if (!st || now - st.mtimeMs < ARTIFACT_PARTIAL_TTL_MS) continue;
        await locked(path.join(objects, name.slice(0, -".part".length)), async () => {
          await fs.rm(partPath, { force: true });
          await fs.rm(`${partPath}.json`, { force: true });
        });
        summary.staleParts++;
      }
      const entries: Array<{ objectPath: string; size: number; lastUsedAt: number }> = [];
      for (const name of await fs.readdir(objects).catch(() => [] as string[])) {
        if (!name.endsWith(".json")) continue;
        const record = await this.record<ObjectRecord>(path.join(objects, name));
        if (record?.version !== 1) continue;
        entries.push({ objectPath: path.join(objects, name.slice(0, -".json".length)), size: record.size, lastUsedAt: record.lastUsedAt });
      }
      let total = entries.reduce((sum, entry) => sum + entry.size, 0);
      summary.objects += entries.length;
      summary.bytes += total;
      entries.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      for (const entry of entries) {
        if (total <= budget || now - entry.lastUsedAt < ARTIFACT_CACHE_MIN_IDLE_MS) break;
        await locked(entry.objectPath, async () => {
          await fs.rm(entry.objectPath, { force: true });
          await fs.rm(`${entry.objectPath}.json`, { force: true });
        });
        total -= entry.size;
        summary.evicted++;
        summary.freedBytes += entry.size;
      }
    }
    metrics.collections++;
    metrics.evictions += summary.evicted;
    metrics.staleParts += summary.staleParts;
    return summary;
  }
  private async maybeCollect(now: number) {
    if (now - (collections.get(this.cacheRoot) ?? 0) < COLLECTION_INTERVAL_MS) return;
    collections.set(this.cacheRoot, now);
    try {
      await this.collectGarbage({ now });
    } catch {
      // Retention is best effort; the next check tries again after the interval.
    }
  }
}
async function digest(filename: string) {
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}
