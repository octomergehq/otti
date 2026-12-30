import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import zlib from "node:zlib";
import { once } from "node:events";
import { WorkspaceError } from "../contracts";
import { objectHasher, objectHeader, parseObjectHeader } from "../workspace-objects";
import { heldByProgram, replaceFile } from "../host-files";
import { makeDurable } from "./durable";
import { vanished } from "./looks";
import { decodeTree, deflateObject, encodeTree, EMPTY_TREE_ID, OBJECT_ID, objectId, objectPath, verifyObject, WORKSPACE_LIMITS, type ObjectKind, type TreeEntry } from "./format";

/** Raised for an object the local store does not hold (or holds damaged):
 * the caller fetches it from storage, or treats its base as lost. */
export class MissingObjectError extends WorkspaceError {
  constructor(readonly id: string) {
    super("object_missing", `The local workspace store lacks object ${id}`);
    this.name = "MissingObjectError";
  }
}

/** A directory of more entries than one may hold
 * (`WORKSPACE_LIMITS.directoryEntries`), refused before its tree is written:
 * no snapshot can hold it, and no tree of it can be read back
 * (`TreeDecoder`). `directory` is workspace-relative ("" the root). */
export class DirectoryEntriesError extends WorkspaceError {
  constructor(readonly directory: string, readonly entries: number, readonly limit: number) {
    super("workspace_too_large", `${directory ? JSON.stringify(directory) : "The workspace root"} would hold ${entries.toLocaleString("en-US")} entries; a directory may hold at most ${limit.toLocaleString("en-US")}`);
    this.name = "DirectoryEntriesError";
  }
}

/** How many entries the parsed trees kept in memory hold together (about
 * 150 bytes each). Enough for every tree of a workspace with hundreds of
 * branches: a first copy walks all of them several times. */
const TREE_CACHE_ENTRIES = 400_000;
/** How long walks of trees in memory go on without giving the event loop a turn. */
const TURN_MS = 20;
/** Ids known to be stored intact, an optimization that is dropped past this size. */
const KNOWN_IDS_LIMIT = 500_000;
const TEMPORARY = /^\.tmp-[0-9a-f]{16}$/;
/** Content (or a stored form) at least this large is read, written and
 * verified as a stream, never whole in memory: files up to the file limit
 * (`WORKSPACE_LIMITS.fileBytes`) keep the worker's memory bounded however
 * many of them change at once. */
export const STREAM_BYTES = 1024 * 1024;
/** The pieces a stream is read in. */
const CHUNK_BYTES = 1024 * 1024;
/** Streamed content is deflated fast, at level 2: never level 1, whose
 * quick strategy (static Huffman codes, no stored blocks) grows
 * incompressible data by 5.5%, so a file at the file limit would pass
 * storage's stored-object limit (`storedObjectBytes`, zlib's worst case)
 * and could never be uploaded. Level 2 keeps 128 MiB of random bytes within
 * 41 KB of their size (2.7 s against level 6's 3.4 s), and deflates text
 * 4.5 times as fast as level 6 (measured on a Linux x64 server). */
const STREAM_DEFLATE_LEVEL = 2;

/** A blob's content written in order, hashed and deflated as it comes. */
export type BlobWriter = { write(chunk: Buffer): Promise<void> };

/**
 * The worker's copy of workspace objects, in storage's stored form:
 * `<directory>/<id[0..2]>/<id[2..]>`, each the zlib deflate of Git's header
 * and content. Objects travel between storage and the worker in that form,
 * so a fetched object is written as it arrives (after verification) and an
 * upload reads the file as it is. It holds every object of the base, of the
 * disk tree, of a pending publication and of recorded conflicts (`engine.ts`
 * decides what is retained). A write goes to a temporary file in the same
 * directory and is renamed into place; `flush` makes what was written
 * durable before the state that names it commits. Every read verifies the
 * object's id: a damaged file is deleted and reads as a missing object,
 * never as wrong content, and writing the object again replaces it.
 */
export class LocalObjectStore {
  /** Parsed trees, most recently used last, and their entries together. */
  private readonly trees = new Map<string, TreeEntry[]>();
  private treeEntries = 0;
  /** When the event loop last had its turn in a walk of trees. */
  private turnAt = 0;
  /** Ids this process wrote or read intact. */
  private readonly known = new Set<string>();
  /** Files written since the last flush. */
  private readonly unsynced = new Set<string>();
  private constructor(readonly directory: string) {}
  static async open(directory: string) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const store = new LocalObjectStore(directory);
    // Temporary files of writes an earlier process did not finish.
    await store.removeTemporaries();
    return store;
  }
  /** Whether its directory is still there. */
  isInPlace(): Promise<boolean> {
    return fs.stat(this.directory).then((stat) => stat.isDirectory(), (error: unknown) => !vanished(error));
  }
  private file(id: string) {
    if (!OBJECT_ID.test(id)) throw new WorkspaceError("invalid_input", "Invalid object id");
    return path.join(this.directory, objectPath(id));
  }
  /** Whether the store holds the object: a file whose content was never
   * checked counts, and a damaged one is found (and deleted) when read. */
  async has(id: string): Promise<boolean> {
    if (id === EMPTY_TREE_ID || this.known.has(id) || this.trees.has(id)) return true;
    return fs.access(this.file(id)).then(() => true, () => false);
  }
  /** The stored form, verified. A damaged file is deleted. A blob of
   * `STREAM_BYTES` or more is read by the stream methods instead. */
  async stored(id: string): Promise<{ kind: ObjectKind; stored: Buffer; data: Buffer }> {
    if (id === EMPTY_TREE_ID) return { kind: "tree", stored: deflateObject("tree", Buffer.alloc(0)), data: Buffer.alloc(0) };
    let stored: Buffer;
    try {
      stored = await fs.readFile(this.file(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MissingObjectError(id);
      throw error;
    }
    try {
      const object = verifyObject(id, stored);
      this.remembered(id);
      return { kind: object.kind, stored, data: object.data };
    } catch {
      // A power loss can leave a file empty or short: it holds nothing.
      await this.discard(id);
      throw new MissingObjectError(id);
    }
  }
  /** The object's kind and content. */
  async get(id: string): Promise<{ kind: ObjectKind; data: Buffer }> {
    const { kind, data } = await this.stored(id);
    return { kind, data };
  }
  async blob(id: string): Promise<Buffer> {
    const object = await this.get(id);
    if (object.kind !== "blob") throw new WorkspaceError("invalid_state", `Object ${id} is a ${object.kind}, not a blob`);
    return object.data;
  }
  /** Blob `id`'s content, or null for one of `STREAM_BYTES` or more, which is
   * read as a stream (`blobToFile`). */
  async smallBlob(id: string): Promise<Buffer | null> {
    // Small in both forms, as nearly all are: inflated once, after two calls.
    if (id !== EMPTY_TREE_ID && (await fs.stat(this.file(id)).then((stat) => stat.size < STREAM_BYTES, () => false))) {
      try {
        const { data } = verifyObject(id, await fs.readFile(this.file(id)), "blob", STREAM_BYTES - 1);
        this.remembered(id);
        return data;
      } catch {
        // Large, damaged or gone: found out below.
      }
    }
    return (await this.size(id)) >= STREAM_BYTES ? null : this.blob(id);
  }
  /** A tree's entries, in Git's order. The result is shared: never mutate
   * it. A walk of trees in memory waits for nothing and would hold the event
   * loop up for seconds in a large workspace, so it gets a turn here now and then. */
  async tree(id: string): Promise<readonly TreeEntry[]> {
    if (id === EMPTY_TREE_ID) return [];
    if (performance.now() - this.turnAt > TURN_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      this.turnAt = performance.now();
    }
    const cached = this.trees.get(id);
    if (cached) {
      this.trees.delete(id);
      this.trees.set(id, cached);
      return cached;
    }
    const object = await this.get(id);
    if (object.kind !== "tree") throw new WorkspaceError("invalid_state", `Object ${id} is a ${object.kind}, not a tree`);
    const entries = decodeTree(object.data);
    this.remember(id, entries);
    return entries;
  }
  private remember(id: string, entries: TreeEntry[]) {
    this.forgetTree(id);
    this.trees.set(id, entries);
    // One more for the tree itself: many hold a single entry.
    this.treeEntries += entries.length + 1;
    while (this.treeEntries > TREE_CACHE_ENTRIES && this.trees.size > 1) this.forgetTree(this.trees.keys().next().value!);
  }
  private forgetTree(id: string) {
    const known = this.trees.get(id);
    if (!known) return;
    this.trees.delete(id);
    this.treeEntries -= known.length + 1;
  }
  private remembered(id: string) {
    if (this.known.size >= KNOWN_IDS_LIMIT) this.known.clear();
    this.known.add(id);
  }
  /** Whether the object is stored intact; a damaged file is deleted. */
  private async intact(id: string): Promise<boolean> {
    if (id === EMPTY_TREE_ID || this.known.has(id)) return true;
    try {
      await this.stored(id);
      return true;
    } catch (error) {
      if (error instanceof MissingObjectError) return false;
      throw error;
    }
  }
  async putBlob(data: Uint8Array): Promise<string> {
    const id = objectId("blob", data);
    if (!(await this.intact(id))) await this.write(id, deflateObject("blob", data));
    return id;
  }
  /** Stores the tree of `entries` (the directory `directory`, for a refusal). */
  async putTree(entries: readonly TreeEntry[], directory = ""): Promise<string> {
    if (entries.length > WORKSPACE_LIMITS.directoryEntries) throw new DirectoryEntriesError(directory, entries.length, WORKSPACE_LIMITS.directoryEntries);
    const data = encodeTree(entries);
    const id = objectId("tree", data);
    if (!(await this.intact(id))) await this.write(id, deflateObject("tree", data));
    this.remember(id, decodeTree(data));
    return id;
  }
  /** Stores an object in its stored form as storage sent it, refusing one
   * that is not object `id`. It takes the place of a copy nobody checked,
   * which may be damaged. */
  async putStored(id: string, stored: Uint8Array): Promise<ObjectKind> {
    let object: ReturnType<typeof verifyObject>;
    try {
      object = verifyObject(id, stored);
    } catch {
      throw new WorkspaceError("invalid_response", `Storage sent object ${id} with other content`);
    }
    if (!this.known.has(id)) await this.write(id, stored);
    if (object.entries) this.remember(id, object.entries);
    return object.kind;
  }
  private async write(id: string, stored: Uint8Array) {
    if (id === EMPTY_TREE_ID) return;
    const target = this.file(id);
    const temporary = path.join(path.dirname(target), `.tmp-${randomBytes(8).toString("hex")}`);
    const put = () => fs.writeFile(temporary, stored, { mode: 0o600, flag: "wx" });
    await put().catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await put();
    });
    await replaceFile(temporary, target);
    this.remembered(id);
    this.unsynced.add(target);
  }

  // ---- Streams: content too large to hold whole ------------------------------

  /** A temporary file for a stream, in the store's `00/` directory (its
   * name is never an object's), removed at open if a process left it. */
  private async temporaryFile() {
    const directory = path.join(this.directory, "00");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    return path.join(directory, `.tmp-${randomBytes(8).toString("hex")}`);
  }
  /** Moves a verified stored form at `temporary` into place as object `id`. */
  private async adopt(id: string, temporary: string) {
    const target = this.file(id);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await replaceFile(temporary, target);
    this.forgetTree(id);
    this.remembered(id);
    this.unsynced.add(target);
  }
  /** Stores a blob of `size` bytes whose content `fill` writes in order,
   * hashing and deflating it as it comes, and answers its id; or null when
   * `fill` answers false (its source changed while it was read) or wrote
   * another length: nothing is kept then. */
  async putBlobStream(size: number, fill: (writer: BlobWriter) => Promise<boolean>): Promise<string | null> {
    const temporary = await this.temporaryFile();
    const out = await fs.open(temporary, "wx", 0o600);
    const deflate = zlib.createDeflate({ level: STREAM_DEFLATE_LEVEL });
    const hasher = objectHasher("blob", size);
    let written = 0;
    const draining = (async () => {
      for await (const chunk of deflate) await out.write(chunk as Buffer);
    })();
    const push = async (chunk: Buffer) => {
      if (!deflate.write(chunk)) await once(deflate, "drain");
    };
    let id: string | null = null;
    try {
      await push(objectHeader("blob", size));
      let ok = await fill({
        async write(chunk) {
          written += chunk.length;
          if (written > size) return;
          hasher.update(chunk);
          await push(chunk);
        },
      });
      deflate.end();
      await draining;
      if (written !== size) ok = false;
      if (ok) id = hasher.digest();
    } finally {
      deflate.destroy();
      await draining.catch(() => undefined);
      await out.close();
      if (!id) await fs.rm(temporary, { force: true });
    }
    if (!id) return null;
    if (this.known.has(id)) {
      await fs.rm(temporary, { force: true });
      return id;
    }
    try {
      await this.adopt(id, temporary);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return id;
  }
  /** Stores the file open as `handle` (`size` bytes) as a blob in a stream:
   * null when it changed while it was read (`stable` checks it after). */
  async putBlobHandle(handle: fs.FileHandle, size: number, stable?: () => Promise<boolean>): Promise<string | null> {
    return this.putBlobStream(size, async (writer) => {
      for (let position = 0; position < size; ) {
        const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (!bytesRead) return false;
        await writer.write(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
        position += bytesRead;
      }
      // Longer than it was: changed while it was read.
      const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, size);
      if (bytesRead) return false;
      return stable ? stable() : true;
    });
  }
  /** Stores the file at `absolute` as a blob in a stream (a line merge's result). */
  async putBlobFile(absolute: string): Promise<string> {
    const handle = await fs.open(absolute, "r");
    try {
      const { size } = await handle.stat();
      const id = await this.putBlobHandle(handle, size);
      if (!id) throw new WorkspaceError("invalid_state", `${absolute} changed while it was stored`);
      return id;
    } finally {
      await handle.close();
    }
  }
  /** Reads object `id`'s content in a stream: `each` gets the header (kind,
   * length), then the content in pieces. The id is verified at the end: a
   * damaged object is discarded and raises MissingObjectError (after `each`
   * saw some of it: callers write to a temporary place first). */
  private async streamObject(id: string, each: StreamVisitor, stopAfter = Infinity): Promise<{ kind: ObjectKind; length: number }> {
    try {
      const header = await inflateFile(this.file(id), id, each, stopAfter);
      if (stopAfter === Infinity) this.remembered(id);
      return header;
    } catch (error) {
      if (error instanceof MissingFileError) throw new MissingObjectError(id);
      if (!(error instanceof DamagedObjectError)) throw error;
      // A power loss can leave a file empty or short: it holds nothing.
      await this.discard(id);
      throw new MissingObjectError(id);
    }
  }
  /** An object's kind and content length, from its header: the first bytes
   * of its stored form, inflated alone (no stream), unverified. */
  async header(id: string): Promise<{ kind: ObjectKind; length: number }> {
    if (id === EMPTY_TREE_ID) return { kind: "tree", length: 0 };
    const handle = await fs.open(this.file(id), "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new MissingObjectError(id);
      throw error;
    });
    let start: Buffer;
    try {
      const buffer = Buffer.alloc(256);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      start = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    try {
      const parsed = parseObjectHeader(zlib.inflateSync(start, { finishFlush: zlib.constants.Z_SYNC_FLUSH }));
      return { kind: parsed.kind, length: parsed.length };
    } catch {
      // Too short or damaged to read a header from: the stream read decides.
      return this.streamObject(id, {}, 1);
    }
  }
  /** A blob's content length, from its header (one small read). */
  async size(id: string): Promise<number> {
    return (await this.header(id)).length;
  }
  /** The first `bytes` of a blob's content (the text test of a line merge). */
  async blobHead(id: string, bytes: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let held = 0;
    await this.streamObject(id, { chunk: (data) => { if (held < bytes) { parts.push(data.subarray(0, bytes - held)); held += Math.min(data.length, bytes - held); } } }, bytes);
    return Buffer.concat(parts);
  }
  /** Writes blob `id`'s content to the new file `target` in a stream,
   * verified: a damaged object leaves no file and raises MissingObjectError. */
  async blobToFile(id: string, target: string, options: { mode: number; flag?: string }): Promise<void> {
    const out = await fs.open(target, options.flag ?? "wx", options.mode);
    try {
      const { kind } = await this.streamObject(id, { chunk: async (data) => { await out.write(data); } });
      if (kind !== "blob") throw new WorkspaceError("invalid_state", `Object ${id} is a ${kind}, not a blob`);
    } catch (error) {
      await out.close().catch(() => undefined);
      await fs.rm(target, { force: true });
      throw error;
    }
    await out.close();
  }
  /** Verifies a stored object in a stream (a damaged one is discarded and
   * raises MissingObjectError). */
  async verify(id: string): Promise<void> {
    if (id === EMPTY_TREE_ID || this.known.has(id)) return;
    await this.streamObject(id, {});
  }
  /** The length of the stored form, and a slice of it (for an upload). */
  async storedLength(id: string): Promise<number> {
    if (id === EMPTY_TREE_ID) return deflateObject("tree", Buffer.alloc(0)).length;
    return (await fs.stat(this.file(id)).catch(() => { throw new MissingObjectError(id); })).size;
  }
  async storedSlice(id: string, offset: number, length: number): Promise<Buffer> {
    const handle = await fs.open(this.file(id), "r").catch(() => { throw new MissingObjectError(id); });
    try {
      const slice = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(slice, 0, length, offset);
      return slice.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
  /** A stored form arriving in pieces (a large object's ranges), written to
   * a temporary file and verified as a stream before it becomes object `id`. */
  async receiveStored(id: string): Promise<{ write(part: Buffer): Promise<void>; end(): Promise<ObjectKind>; abort(): Promise<void> }> {
    const temporary = await this.temporaryFile();
    const out = await fs.open(temporary, "wx", 0o600);
    let closed = false;
    const close = async () => {
      if (!closed) await out.close();
      closed = true;
    };
    return {
      write: async (part) => { await out.write(part); },
      abort: async () => {
        await close();
        await fs.rm(temporary, { force: true });
      },
      end: async () => {
        await close();
        // Verified where it lies: read as the object it claims to be.
        try {
          const header = await inflateFile(temporary, id, {});
          await this.adopt(id, temporary);
          return header.kind;
        } catch (error) {
          if (error instanceof DamagedObjectError) throw new WorkspaceError("invalid_response", `Storage sent object ${id} with other content`);
          throw error;
        } finally {
          await fs.rm(temporary, { force: true });
        }
      },
    };
  }
  /** Makes every object written since the last flush durable (files and
   * their directories, `durable.ts`), before the state that names them
   * commits. One flush at a time: a second waits for the first, whose
   * objects may be its own. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing.catch(() => undefined);
    if (!this.unsynced.size) return;
    const files = [...this.unsynced];
    this.unsynced.clear();
    this.flushing = makeDurable({ root: this.directory, files, directories: [this.directory] });
    try {
      await this.flushing;
    } catch (error) {
      for (const file of files) this.unsynced.add(file);
      throw error;
    } finally {
      this.flushing = null;
    }
  }
  private flushing: Promise<void> | null = null;
  private async discard(id: string) {
    this.forgetTree(id);
    this.known.delete(id);
    await fs.rm(this.file(id), { force: true });
  }
  /** Deletes objects; a missing one is no error. */
  async delete(ids: Iterable<string>): Promise<number> {
    let deleted = 0;
    for (const id of ids) {
      if (id === EMPTY_TREE_ID) continue;
      this.forgetTree(id);
      this.known.delete(id);
      // One a scanner has open stays for the next collection (Windows).
      await fs.rm(this.file(id), { force: true }).then(() => { deleted++; }, (error: unknown) => { if (!heldByProgram(error)) throw error; });
    }
    return deleted;
  }
  /** Every object id the store holds (a write in progress is no object yet). */
  async *list(): AsyncGenerator<string> {
    const prefixes = await fs.readdir(this.directory).catch(() => [] as string[]);
    for (const prefix of prefixes.sort()) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
      const names = await fs.readdir(path.join(this.directory, prefix)).catch(() => [] as string[]);
      for (const name of names) if (/^[0-9a-f]{38}$/.test(name)) yield prefix + name;
    }
  }
  /** Removes the temporary files of writes an earlier process left (at open,
   * before any write of this one). */
  private async removeTemporaries() {
    const prefixes = await fs.readdir(this.directory).catch(() => [] as string[]);
    for (const prefix of prefixes) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
      for (const name of await fs.readdir(path.join(this.directory, prefix)).catch(() => [] as string[]))
        if (TEMPORARY.test(name)) await fs.rm(path.join(this.directory, prefix, name), { force: true });
    }
  }
}

/** What a stream read of an object hands on: its header, then its content in pieces. */
type StreamVisitor = { header?(kind: ObjectKind, length: number): void | Promise<void>; chunk?(data: Buffer): void | Promise<void> };
class MissingFileError extends Error {}
class DamagedObjectError extends Error {}
/** A failure of the visitor (writing a copy, say): passed on as it is, never
 * taken for a damaged object. */
class VisitorFailure extends Error {
  constructor(readonly failure: unknown) {
    super("visitor failed");
  }
}
const visiting = async (fn: () => void | Promise<void>) => {
  try {
    await fn();
  } catch (error) {
    throw new VisitorFailure(error);
  }
};

/** Reads the stored form in `file` as object `id`, inflating it as a
 * stream: the header, then the content to `each`, the id verified at the
 * end (DamagedObjectError, also for a header past the file limit). With
 * `stopAfter`, it stops once that much content was read, unverified. */
async function inflateFile(file: string, id: string, each: StreamVisitor, stopAfter = Infinity): Promise<{ kind: ObjectKind; length: number }> {
  const handle = await fs.open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new MissingFileError(id);
    throw error;
  });
  const source = handle.createReadStream({ highWaterMark: CHUNK_BYTES });
  const inflate = zlib.createInflate();
  source.pipe(inflate);
  let head: Buffer | null = Buffer.alloc(0);
  let header: { kind: ObjectKind; length: number } | null = null;
  let hasher: ReturnType<typeof objectHasher> | null = null;
  let seen = 0;
  try {
    try {
      for await (const piece of inflate as AsyncIterable<Buffer>) {
        let data = piece;
        if (head) {
          head = Buffer.concat([head, data]);
          if (head.indexOf(0) < 0) {
            if (head.length > 64) throw new DamagedObjectError(id);
            continue;
          }
          const parsed = parseObjectHeader(head);
          if (parsed.length > WORKSPACE_LIMITS.fileBytes) throw new DamagedObjectError(id);
          const found = { kind: parsed.kind, length: parsed.length };
          header = found;
          hasher = objectHasher(parsed.kind, parsed.length);
          await visiting(() => each.header?.(found.kind, found.length));
          data = head.subarray(parsed.headerBytes);
          head = null;
        }
        if (!data.length) continue;
        seen += data.length;
        if (seen > header!.length) throw new DamagedObjectError(id);
        hasher!.update(data);
        await visiting(() => each.chunk?.(data));
        if (seen >= stopAfter) return header!;
      }
    } catch (error) {
      if (error instanceof VisitorFailure) throw error.failure;
      // zlib's own errors (a short or damaged file) and a bad header.
      throw new DamagedObjectError(id);
    }
    if (!header || hasher!.digest() !== id) throw new DamagedObjectError(id);
    return header;
  } finally {
    source.destroy();
    inflate.destroy();
    await handle.close().catch(() => undefined);
  }
}
