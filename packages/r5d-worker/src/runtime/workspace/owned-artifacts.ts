import fs from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ArtifactCommand, ArtifactReceipt, ArtifactSourceCommand, ARTIFACT_TRANSFER_CHUNK_BYTES, ARTIFACT_TRANSFER_FAST_CHUNK_BYTES, type ArtifactMetadata } from "@ricsam/r5d-api/artifact-transfer";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { noSymlinkAncestors, readRegular, removeTree } from "./files";
import { isRetiredPortablePath, RETIRED_PORTABLE_ROOT_MESSAGE } from "./portable-paths";
import { msysDrivePath, windowsHoldsName } from "@ricsam/r5d-api/host-paths";

const windows = process.platform === "win32";

export class ArtifactError extends Error {
  // Transfer operations are idempotent, but an I/O refusal can follow durable
  // partial progress. Callers must inspect status/resume, not infer rollback.
  readonly rejectedBeforeAdmission = true;
  readonly transferPartial = true;
  constructor(readonly code: string, message: string) { super(message); }
}
function fail(code: string, message: string): never { throw new ArtifactError(code, message); }
function translated(error: unknown): never {
  if (error instanceof ArtifactError) throw error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (error instanceof z.ZodError) fail("artifact_invalid_request", "Invalid artifact request");
  if (code === "ENOSPC" || code === "EDQUOT") fail("artifact_disk_full", "Worker artifact disk is full");
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") fail("artifact_permission_denied", "Worker artifact storage is not writable/readable");
  if (code === "ENOENT") fail("artifact_not_found", "Artifact or transfer not found");
  if (code === "unsafe_path" || code === "ELOOP" || code === "ENOTDIR") fail("artifact_unsafe_path", "Symlink path rejected");
  fail("artifact_io_error", `Worker artifact I/O failed (${code ?? "unknown"})`);
}
const Identity = z.object({ userId: RuntimeId, sessionId: RuntimeId }).strict();
type Identity = z.infer<typeof Identity>;
const Stored = ArtifactReceipt.extend({ userId: RuntimeId, sessionId: RuntimeId, expectedSha256: z.string().optional() }).strict();
type Stored = z.infer<typeof Stored>;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const locks = new Map<string, Promise<unknown>>();
async function serial<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(task);
  locks.set(key, result);
  try { return await result; } finally { if (locks.get(key) === result) locks.delete(key); }
}
async function syncDirectory(dir: string) {
  // Windows opens no directory for an fsync (EPERM), and NTFS journals its directories.
  if (process.platform === "win32") return;
  const h = await fs.open(dir, "r"); try { await h.sync(); } finally { await h.close(); }
}
async function directory(dir: string): Promise<void> {
  try { await noSymlinkAncestors(dir); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    await directory(path.dirname(dir));
    try { await fs.mkdir(dir, { mode: 0o700 }); await syncDirectory(path.dirname(dir)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  await noSymlinkAncestors(dir);
  if (!(await fs.lstat(dir)).isDirectory()) fail("artifact_unsafe_path", "Expected an artifact directory");
}
async function save(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const h = await fs.open(temp, "wx", 0o600);
    try { await h.writeFile(JSON.stringify(value)); await h.sync(); } finally { await h.close(); }
    await fs.rename(temp, file); await syncDirectory(path.dirname(file));
  } finally { await fs.unlink(temp).catch(() => {}); }
}
function version(s: Stats) { return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; }
async function regular(file: string, write = false, allowedLinks = 1) {
  const flags = (write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let h: Awaited<ReturnType<typeof fs.open>>;
  if (process.platform === "linux") {
    // Anchor every lookup to an already-open directory, not a mutable ancestor
    // pathname. O_NOFOLLOW applies separately to every component.
    const parts = path.resolve(file).split(path.sep).filter(Boolean);
    let parent = await fs.open(path.parse(file).root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      for (const part of parts.slice(0, -1)) {
        const next = await fs.open(`/proc/self/fd/${parent.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        await parent.close(); parent = next;
      }
      h = await fs.open(`/proc/self/fd/${parent.fd}/${parts.at(-1)!}`, flags);
    } finally { await parent.close(); }
  } else {
    // Node does not expose openat on macOS. Fail closed on observed changes;
    // unlike Linux's anchored traversal this cannot exclude coordinated ABA
    // ancestor swaps by another same-UID process.
    await noSymlinkAncestors(file);
    const canonical = await fs.realpath(file);
    h = await fs.open(file, flags);
    try {
      await noSymlinkAncestors(file);
      const named = await fs.lstat(file), opened = await h.stat();
      if (await fs.realpath(file) !== canonical || named.dev !== opened.dev || named.ino !== opened.ino) fail("artifact_unsafe_path", "Artifact path changed during open");
    } catch (e) { await h.close(); throw e; }
  }
  try {
    const s = await h.stat();
    if (!s.isFile() || s.nlink !== allowedLinks) fail("artifact_unsafe_path", "Only single-link regular files accepted");
    return h;
  } catch (e) { await h.close(); throw e; }
}
/** Hash using one bounded buffer; never allocate in proportion to total size. */
async function hashHandle(h: Awaited<ReturnType<typeof regular>>, size: number) {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(ARTIFACT_TRANSFER_CHUNK_BYTES);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await h.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) fail("artifact_source_changed", "File changed while hashing");
    hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
  }
  return hash.digest("hex");
}

const BLOCK_BYTES = ARTIFACT_TRANSFER_CHUNK_BYTES;
type Manifest = { handle: Awaited<ReturnType<typeof fs.open>>; metadata: ArtifactMetadata; version: string };
// Unlinked private manifests have no pathname lifecycle or shared cleanup scope.
// The registry is only a fallback for abandoned stores; eviction/close is explicit.
const manifestFinalizer = new FinalizationRegistry<Set<Manifest>>((manifests) => {
  for (const manifest of manifests) void manifest.handle.close().catch(() => {});
});

/** Worker-local durable transfer journal. The runtime is the sole writer; per-session
 * serialization also coordinates separate store instances in the same worker process.
 * A receipt is committed only after its bytes are fsynced. Surplus crash-tail bytes
 * are overwritten on retry. No expiry, eviction, aggregate limit or central copy.
 * A completed transfer's published file is an ordinary file: the journal
 * routes retries, it never pins the file's contents. */
export class OwnedArtifactStore {
  readonly root: string;
  /** The sessions' folders, each `<session id>/`. */
  readonly sessionsDirectory: string;
  private closed = false;
  private readonly manifests = new Map<string, Manifest>();
  private readonly ownedManifests = new Set<Manifest>();
  constructor(root: string) {
    this.root = path.resolve(root);
    this.sessionsDirectory = path.join(this.root, "artifacts");
    manifestFinalizer.register(this, this.ownedManifests);
  }
  async close(): Promise<void> {
    this.closed = true;
    await serial(`${this.root}:artifact-read`, async () => {
      this.manifests.clear();
      for (const manifest of this.ownedManifests) await manifest.handle.close();
      this.ownedManifests.clear();
    });
  }
  private async manifest(file: string, h: Awaited<ReturnType<typeof regular>>, before: Stats): Promise<Manifest> {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "r5d-artifact-digests-"));
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    const name = path.join(temp, "blocks");
    try {
      handle = await fs.open(name, "wx+", 0o600);
      await fs.unlink(name);
      await fs.rmdir(temp);
      const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(BLOCK_BYTES);
      for (let offset = 0, index = 0; offset < before.size; index++) {
        const length = Math.min(BLOCK_BYTES, before.size - offset);
        let read = 0;
        while (read < length) {
          const { bytesRead } = await h.read(buffer, read, length - read, offset + read);
          if (!bytesRead) fail("artifact_source_changed", "File changed while hashing");
          read += bytesRead;
        }
        const bytes = buffer.subarray(0, length);
        hash.update(bytes);
        const digest = createHash("sha256").update(bytes).digest();
        let written = 0;
        while (written < digest.length) {
          const result = await handle.write(digest, written, digest.length - written, index * 32 + written);
          if (!result.bytesWritten) fail("artifact_io_error", "Short digest write");
          written += result.bytesWritten;
        }
        offset += length;
      }
      if (version(await h.stat()) !== version(before)) fail("artifact_source_changed", "Artifact source changed during hash");
      const manifest = { handle, version: version(before), metadata: { filename: path.basename(file), size: before.size, sha256: hash.digest("hex"), modifiedAt: before.mtime.toISOString() } };
      const old = this.manifests.get(file);
      if (old) { await old.handle.close(); this.ownedManifests.delete(old); }
      if (!old && this.manifests.size >= 32) {
        const key = this.manifests.keys().next().value!;
        const evicted = this.manifests.get(key)!;
        await evicted.handle.close(); this.ownedManifests.delete(evicted); this.manifests.delete(key);
      }
      this.manifests.set(file, manifest); this.ownedManifests.add(manifest);
      return manifest;
    } catch (error) {
      await handle?.close().catch(() => {});
      // Only the exact paths created by this invocation; no directory sweep.
      await fs.unlink(name).catch(() => {});
      await fs.rmdir(temp).catch(() => {});
      throw error;
    }
  }
  private stateDir(i: Identity) { return path.join(this.root, ".owned-artifact-transfers", digest(i.userId), digest(i.sessionId)); }
  private publishedDir(i: Identity) { return path.join(this.sessionsDirectory, i.sessionId); }
  private receipt(s: Stored) {
    const { userId, sessionId, expectedSha256, sha256, ...receipt } = s;
    return { ...receipt, ...(sha256 === undefined ? {} : { sha256 }) };
  }
  private ownerFile(i: Identity) { return path.join(this.root, ".owned-artifact-transfers", "owners", digest(i.sessionId)); }
  private async requireOwner(i: Identity) {
    if ((await readRegular(this.ownerFile(i), 1024)).toString() !== i.userId) fail("artifact_wrong_principal", "Session artifacts belong to another account");
  }
  private async prepare(i: Identity) {
    const dir = this.stateDir(i);
    await directory(dir);
    // Publication paths omit account IDs for tool compatibility. Bind each session
    // durably to its account, rather than letting another account reuse that path.
    const owner = this.ownerFile(i), owners = path.dirname(owner);
    await directory(owners);
    try { await fs.lstat(owner); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      const temp = `${owner}.${randomUUID()}.tmp`;
      try {
        const h = await fs.open(temp, "wx", 0o600);
        try { await h.writeFile(i.userId); await h.sync(); } finally { await h.close(); }
        // Session serialization covers owner creation too; the sole worker
        // runtime publishes an all-or-nothing binding, never an empty file.
        await fs.rename(temp, owner);
        await syncDirectory(owners);
      } finally { await fs.unlink(temp).catch(() => {}); }
    }
    await this.requireOwner(i);
    await directory(this.publishedDir(i));
    return dir;
  }
  async dispatch(identity: Identity, raw: unknown): Promise<any> {
    try {
      const i = Identity.parse(identity), c = ArtifactCommand.parse(raw);
      return await serial(`${this.root}:${i.sessionId}`, async () => {
        const folder = this.publishedDir(i);
        // Only an upload makes a session's folder: a deleted conversation's
        // (`removeSession`), whose files a fork of it may still ask for, stays gone.
        if (c.op === "metadata" || c.op === "read" || c.op === "delete" || c.op === "list") {
          await this.requireOwner(i).catch((e) => { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; });
          if (c.op === "metadata" || c.op === "read") return this.readFile(path.join(folder, c.filename), c);
          const exists = await noSymlinkAncestors(folder).then(() => true, (e) => { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; return false; });
          if (!exists) return c.op === "list" ? [] : { filename: c.filename, deleted: false };
        }
        // The user deletes a file they uploaded: one entry of this
        // session's folder, a regular file or a link (the link alone goes).
        if (c.op === "delete") {
          const file = path.join(folder, c.filename);
          const stat = await fs.lstat(file).catch((e) => { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; return null; });
          if (!stat) return { filename: c.filename, deleted: false };
          if (!stat.isFile() && !stat.isSymbolicLink()) fail("artifact_unsafe_path", "Only files can be deleted");
          await fs.unlink(file);
          await syncDirectory(folder);
          return { filename: c.filename, deleted: true };
        }
        if (c.op === "list") {
          const result = [];
          const entries = await fs.opendir(folder);
          for await (const entry of entries) {
            if (!entry.isFile()) continue;
            const name = entry.name;
            const parsed = ArtifactCommand.safeParse({ op: "metadata", filename: name });
            if (!parsed.success) continue;
            const file = path.join(folder, name);
            const st = await fs.lstat(file);
            if (!st.isFile() || st.nlink !== 1) continue;
            if (result.length >= 1000) fail("artifact_listing_too_large", "Listing exceeds response budget; use metadata with an exact filename");
            result.push(await this.readFile(file, { op: "metadata" }));
          }
          return result;
        }
        const dir = await this.prepare(i);
        const journal = path.join(dir, `${digest(c.transferId)}.json`), partial = path.join(dir, `${digest(c.transferId)}.part`);
        // Publication links the partial here first, then renames it into place.
        const publishing = path.join(dir, `${digest(c.transferId)}.publish`);
        let s: Stored | undefined;
        try { s = Stored.parse(JSON.parse((await readRegular(journal, 8192)).toString())); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        if (s && (s.userId !== i.userId || s.sessionId !== i.sessionId || s.transferId !== c.transferId)) fail("artifact_binding_conflict", "Transfer identity mismatch");
        const missing = (e: unknown) => { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; return null; };
        // An empty partial, as a new or restarted transfer starts with. A
        // previous crash may have created it before its journal.
        const emptyPartial = async () => {
          try { const h = await fs.open(partial, "wx", 0o600); try { await h.sync(); } finally { await h.close(); } }
          catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
          const h = await regular(partial, true); try { await h.truncate(0); await h.sync(); } finally { await h.close(); }
        };
        if (s?.state === "completed") {
          // A crash between completion and unlinking the journal's partial
          // leaves it linked to the published file. The published file itself
          // is an ordinary file from completion on: nothing re-checks it.
          const a = await fs.lstat(partial).catch(missing), b = await fs.lstat(path.join(this.publishedDir(i), s.filename)).catch(missing);
          if (a && b && a.dev === b.dev && a.ino === b.ino) { await fs.unlink(partial); await syncDirectory(dir); }
        }
        if (c.op === "begin") {
          if (s) {
            if (s.filename !== c.filename || s.size !== c.size || s.expectedSha256 !== c.sha256) fail("artifact_binding_conflict", "Transfer ID is already bound to different content");
            if (s.state === "cancelled") { s.state = "partial"; await save(journal, s); }
            if (s.state === "completed") {
              // Beginning a completed transfer again sends its bytes again when
              // its file was since deleted or resized; otherwise it stands.
              const published = await fs.lstat(path.join(this.publishedDir(i), s.filename)).catch(missing);
              if (!published?.isFile() || published.size !== s.size) {
                await emptyPartial();
                const { sha256: _published, ...rest } = s;
                s = { ...rest, state: "partial", nextOffset: 0, modifiedAt: new Date().toISOString() };
                await save(journal, s);
              }
            }
            return this.receipt(s);
          }
          if (windows && !windowsHoldsName(c.filename)) fail("artifact_invalid_name", `Windows can't hold a file called ${JSON.stringify(c.filename)}: send it under another name`);
          await emptyPartial();
          s = { ...i, filename: c.filename, size: c.size, sha256: c.sha256, expectedSha256: c.sha256, modifiedAt: new Date().toISOString(), transferId: c.transferId, nextOffset: 0, state: "partial" };
          await save(journal, s); return this.receipt(s);
        }
        if (!s) fail("artifact_not_found", "Unknown artifact transfer");
        if (c.op === "status") return this.receipt(s);
        if (c.op === "cancel") { if (s.state !== "completed") { s.state = "cancelled"; await save(journal, s); } return this.receipt(s); }
        if (s.state === "cancelled") fail("artifact_cancelled", "Begin the same transfer to resume");
        if (c.op === "write") {
          const bytes = Buffer.from(c.base64, "base64");
          if (!bytes.length || bytes.length > ARTIFACT_TRANSFER_FAST_CHUNK_BYTES || bytes.toString("base64") !== c.base64) fail("artifact_invalid_chunk", "Invalid chunk size or encoding");
          if (c.offset > s.nextOffset || c.offset + bytes.length > s.size) fail("artifact_offset_mismatch", "Chunk does not match durable offset");
          // A retried chunk of a completed transfer: its bytes were published
          // and the file is no longer the transfer's to compare against.
          if (s.state === "completed") return this.receipt(s);
          const h = await regular(partial, true);
          try {
            if (c.offset < s.nextOffset) {
              if (c.offset + bytes.length > s.nextOffset) fail("artifact_offset_mismatch", "Partial overlap rejected");
              const existing = Buffer.alloc(bytes.length); const { bytesRead } = await h.read(existing, 0, existing.length, c.offset);
              if (bytesRead !== bytes.length || !existing.equals(bytes)) fail("artifact_chunk_conflict", "Retry differs from durable bytes");
              return this.receipt(s);
            }
            let written = 0;
            while (written < bytes.length) { const { bytesWritten } = await h.write(bytes, written, bytes.length - written, c.offset + written); if (!bytesWritten) fail("artifact_io_error", "Short artifact write"); written += bytesWritten; }
            await h.sync();
          } finally { await h.close(); }
          s.nextOffset += bytes.length; s.modifiedAt = new Date().toISOString(); await save(journal, s); return this.receipt(s);
        }
        if (s.state === "completed") {
          if (c.sha256 && c.sha256 !== s.sha256) fail("artifact_checksum_mismatch", "Completed checksum differs");
          return this.receipt(s);
        }
        if (s.nextOffset !== s.size) fail("artifact_incomplete", "Transfer is incomplete");
        const destination = path.join(this.publishedDir(i), s.filename);
        // Only this transfer's own leftover from a crash before its rename.
        await fs.unlink(publishing).catch(missing);
        let allowedLinks = 1;
        const partialStat = await fs.lstat(partial);
        if (partialStat.nlink === 2) {
          await noSymlinkAncestors(destination);
          const publishedStat = await fs.lstat(destination);
          if (partialStat.ino === publishedStat.ino && partialStat.dev === publishedStat.dev) allowedLinks = 2;
        }
        const h = await regular(partial, true, allowedLinks);
        let sha256: string;
        try {
          const before = await h.stat();
          if (before.size < s.nextOffset) fail("artifact_incomplete", "Partial bytes are shorter than the durable receipt");
          await h.truncate(s.size);
          const stamp = version(await h.stat());
          sha256 = await hashHandle(h, s.size);
          if (version(await h.stat()) !== stamp) fail("artifact_source_changed", "Partial bytes changed during checksum verification");
          await h.sync();
        } finally { await h.close(); }
        if ((c.sha256 && c.sha256 !== sha256) || (s.expectedSha256 && s.expectedSha256 !== sha256)) fail("artifact_checksum_mismatch", "Artifact SHA256 mismatch");
        // Publication replaces a file of the same name atomically, like any
        // other write to an ordinary file. The journal's partial stays
        // linked across a crash after the rename; the retry recognizes it.
        const published = await fs.lstat(destination).catch(missing);
        if (!published || published.dev !== partialStat.dev || published.ino !== partialStat.ino) {
          await fs.link(partial, publishing);
          try { await fs.rename(publishing, destination); }
          catch (e) { await fs.unlink(publishing).catch(() => {}); throw e; }
          await syncDirectory(this.publishedDir(i));
        }
        s.state = "completed"; s.sha256 = sha256; s.modifiedAt = (await fs.stat(destination)).mtime.toISOString();
        await save(journal, s);
        await fs.unlink(partial); await syncDirectory(dir);
        return this.receipt(s);
      });
    } catch (e) { translated(e); }
  }
  /** The sessions that have a folder here, by ID. A plain file is none, nor a
   * folder whose name is no session's. */
  async sessions(): Promise<string[]> {
    try {
      await noSymlinkAncestors(this.sessionsDirectory);
      const entries = await fs.readdir(this.sessionsDirectory, { withFileTypes: true });
      return entries.filter((entry) => !entry.isFile() && RuntimeId.safeParse(entry.name).success).map((entry) => entry.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }
  /**
   * Deletes a session's folder with everything in it, for a conversation the
   * server said is deleted (`personal/deleted-sessions.ts`). Links in it are
   * deleted, never followed, and so is one in the folder's own place. A folder
   * in which something is mounted (`mounts`, this machine's mount points)
   * stays whole: the files there aren't the conversation's. What can't be
   * deleted stays, and the call fails with the first such path (`removeTree`).
   * A folder that is gone is no failure: a deletion that was cut off half way
   * is done again.
   */
  async removeSession(sessionId: string, mounts: readonly string[]): Promise<"deleted" | "missing"> {
    const folder = path.join(this.sessionsDirectory, RuntimeId.parse(sessionId));
    return serial(`${this.root}:${sessionId}`, async () => {
      const stat = await noSymlinkAncestors(this.sessionsDirectory).then(() => fs.lstat(folder)).catch((e) => {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      });
      if (!stat) return "missing";
      if (!stat.isDirectory() && !stat.isSymbolicLink()) throw Object.assign(new Error("a file is in its place"), { code: "artifact_unsafe_path", path: folder });
      const mount = mounts.find((point) => point === folder || point.startsWith(folder + path.sep));
      if (mount !== undefined) throw Object.assign(new Error("something is mounted there"), { code: "artifact_mounted", path: mount });
      await removeTree(folder);
      return "deleted";
    });
  }
  private async readFile(file: string, command: { op: "read" | "metadata"; offset?: number; maxBytes?: number; sha256?: string }): Promise<any> {
    return serial(`${this.root}:artifact-read`, async () => {
    if (this.closed) fail("artifact_store_closed", "Artifact store is closed");
    const h = await regular(file);
    try {
      const before = await h.stat(), stamp = version(before);
      // Metadata/immutable-completion checks always hash current content. Reads
      // may reuse the manifest, but stat equality alone never authenticates bytes.
      let manifest = this.manifests.get(file);
      if (command.op === "metadata" || !manifest || manifest.version !== stamp ||
        (command.sha256 && command.sha256 !== manifest.metadata.sha256)) manifest = await this.manifest(file, h, before);
      const metadata = manifest.metadata;
      if (command.sha256 && command.sha256 !== metadata.sha256) fail("artifact_source_changed", "Artifact source checksum changed");
      if (command.op === "metadata") return metadata;
      const offset = command.offset ?? 0;
      if (offset > before.size) fail("artifact_offset_mismatch", "Read offset exceeds file size");
      const buffer = Buffer.alloc(Math.min(command.maxBytes ?? ARTIFACT_TRANSFER_CHUNK_BYTES, before.size - offset));
      const block = Buffer.allocUnsafe(BLOCK_BYTES);
      for (let start = Math.floor(offset / BLOCK_BYTES) * BLOCK_BYTES; start < offset + buffer.length; start += BLOCK_BYTES) {
        const length = Math.min(BLOCK_BYTES, before.size - start);
        let read = 0;
        while (read < length) {
          const { bytesRead } = await h.read(block, read, length - read, start + read);
          if (!bytesRead) fail("artifact_source_changed", "Artifact source shortened during read");
          read += bytesRead;
        }
        const expected = Buffer.alloc(32);
        const digestRead = await manifest.handle.read(expected, 0, 32, (start / BLOCK_BYTES) * 32);
        if (digestRead.bytesRead !== 32 || !createHash("sha256").update(block.subarray(0, length)).digest().equals(expected))
          fail("artifact_source_changed", "Artifact source block checksum changed");
        const from = Math.max(offset, start), to = Math.min(offset + buffer.length, start + length);
        // Return the verified bytes, never a second read of the mutable source.
        block.copy(buffer, from - offset, from - start, to - start);
      }
      if (version(await h.stat()) !== stamp) fail("artifact_source_changed", "Artifact source changed during read");
      return { ...metadata, offset, nextOffset: offset + buffer.length, base64: buffer.toString("base64"), eof: offset + buffer.length === before.size };
    } finally { await h.close(); }
    });
  }
  async source(identity: Identity, raw: unknown, metadata: { cwd: string; r5dRoot: string; workbench?: { rootProfile?: string } }): Promise<any> {
    try {
      const i = Identity.parse(identity), c = ArtifactSourceCommand.parse(raw);
      // The portable root before the agent-facing rename is refused, never
      // read as a directory of that name (`portable-paths.ts`).
      if (isRetiredPortablePath(c.path)) fail("artifact_unsafe_path", RETIRED_PORTABLE_ROOT_MESSAGE);
      let input = c.path.replace(/^\$OTTI_ROOT(?=\/|$)/, () => metadata.r5dRoot).replace(/\$OTTI_SESSION_ID(?=\/|$)/g, () => i.sessionId);
      if (input.startsWith("~/") || (windows && input.startsWith("~\\"))) input = path.join(os.homedir(), input.slice(2));
      // Git Bash's form of a Windows drive path: `/c/…` is `C:\…`.
      else if (windows) input = msysDrivePath(input) ?? input;
      const file = path.resolve(metadata.cwd, input), artifacts = path.join(metadata.r5dRoot, "artifacts", i.sessionId);
      // Windows' paths name the same file whatever their case.
      const fold = (value: string) => (windows ? value.toLowerCase() : value);
      const inside = (root: string) => fold(file).startsWith(fold(path.resolve(root) + path.sep));
      const relative = path.relative(metadata.r5dRoot, file).split(path.sep);
      // Account-root benches must not turn other sessions/private transfer state
      // into upload sources. Project benches are confined to their own cwd.
      if ((!inside(metadata.cwd) && !inside(artifacts)) || (relative[0] === "artifacts" && !inside(artifacts)) || relative[0] === ".owned-artifact-transfers" || relative.includes(".git")) fail("artifact_unsafe_path", "Source must be in the approved workbench or this session's artifacts");
      await noSymlinkAncestors(file);
      if (fold(await fs.realpath(file)) !== fold(file)) fail("artifact_unsafe_path", "Source is not canonical");
      return await this.readFile(file, c);
    } catch (e) { translated(e); }
  }
}
