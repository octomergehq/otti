import fs from "node:fs";
import path from "node:path";
import { createHash, type Hash } from "node:crypto";
import { decodeUploadChunk, validateUploadFile, type BrowserUploadFile } from "@ricsam/r5d-api/browser-upload";
import { syncDirectory } from "@ricsam/r5d-api/private-access";
import { BrowserFailure } from "./browser-failure";

type StagedFile = BrowserUploadFile & { path: string; offset: number; hash: Hash };
type Upload<T> = {
  tabId: string;
  sessionId?: string;
  targetKey?: string;
  directory: string;
  files: StagedFile[];
  target: T;
  attached: boolean;
  timer: ReturnType<typeof setTimeout>;
};

/** Owns only private, generated directories. Source paths are never accepted on the browser host. */
export class BrowserUploadStore<T> {
  private readonly directory: string;
  private readonly tombstones: string;
  private readonly uploads = new Map<string, Upload<T>>();
  private closed = false;

  constructor(
    root: string,
    private readonly releaseTarget: (target: T) => void = () => undefined,
  ) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    this.directory = fs.mkdtempSync(path.join(root, "run-"));
    this.tombstones = path.join(root, "identities");
    fs.mkdirSync(this.tombstones, { recursive: true, mode: 0o700 });
  }

  resume(id: string, tabId: string, files: unknown, sessionId?: string, targetKey?: string): boolean {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new BrowserFailure("browser_upload_invalid", "Invalid upload id.");
    if (!this.uploads.has(id)) {
      if (fs.existsSync(path.join(this.tombstones, id)))
        throw new BrowserFailure("browser_upload_id_expired", "Upload original-target-expired; use a new upload id only after inspecting the intended target.");
      return false;
    }
    const upload = this.get(id, tabId, sessionId, true);
    if (!Array.isArray(files) || JSON.stringify(files.map(validateUploadFile)) !== JSON.stringify(upload.files.map(({ filename, size }) => ({ filename, size }))) || upload.targetKey !== targetKey)
      throw new BrowserFailure("browser_upload_id_reused", "Upload id was reused with different metadata or target.");
    return true;
  }

  status(id: unknown, tabId: string, sessionId?: string) {
    const upload = this.get(id, tabId, sessionId, true);
    return { files: upload.files.map(({ filename, size, offset }) => ({ filename, size, offset })), attached: upload.attached };
  }

  begin(id: string, tabId: string, files: unknown, target: T, sessionId?: string, targetKey?: string): void {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new BrowserFailure("browser_upload_invalid", "Invalid upload id.");
    if (this.resume(id, tabId, files, sessionId, targetKey)) return;
    if (!Array.isArray(files) || files.length === 0 || files.length > 100) throw new BrowserFailure("browser_upload_invalid", "Upload requires between 1 and 100 files.");
    const metadata = files.map(validateUploadFile);
    const directory = fs.mkdtempSync(path.join(this.directory, "upload-"));
    try {
      const staged = metadata.map((file, index) => {
        const parent = path.join(directory, String(index));
        fs.mkdirSync(parent, { mode: 0o700 });
        const filePath = path.join(parent, file.filename);
        fs.closeSync(fs.openSync(filePath, "wx", 0o600));
        return { ...file, path: filePath, offset: 0, hash: createHash("sha256") };
      });
      // Commit identity before exposing a live transfer. Never restore a DOM target from selectors.
      const identity = fs.openSync(path.join(this.tombstones, id), "wx", 0o600);
      try { fs.writeFileSync(identity, JSON.stringify({ tabId, sessionId, targetKey, files: metadata })); fs.fsyncSync(identity); }
      finally { fs.closeSync(identity); }
      syncDirectory(this.tombstones);
      const timer = setTimeout(() => this.abort(id, tabId, sessionId), 30 * 60 * 1000);
      timer.unref();
      this.uploads.set(id, { tabId, sessionId, targetKey, directory, files: staged, target, attached: false, timer });
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private get(id: unknown, tabId: string, sessionId?: string, allowAttached = false): Upload<T> {
    const upload = typeof id === "string" ? this.uploads.get(id) : undefined;
    if (!upload || upload.tabId !== tabId || upload.sessionId !== sessionId)
      throw new BrowserFailure("browser_upload_missing", "Upload is missing, expired, or belongs to another tab or session.");
    if (upload.attached && !allowAttached) throw new BrowserFailure("browser_upload_already_attached", "Upload has already been attached.");
    if (!upload.attached) upload.timer.refresh();
    return upload;
  }

  append(id: unknown, tabId: string, index: unknown, offset: unknown, base64: unknown, sessionId?: string): void {
    const upload = this.get(id, tabId, sessionId);
    const file = typeof index === "number" && Number.isInteger(index) ? upload.files[index] : undefined;
    if (!file || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
      throw new BrowserFailure("browser_upload_invalid", "Invalid upload file index or chunk offset.");
    const bytes = decodeUploadChunk(base64);
    if (bytes.length && offset + bytes.length <= file.offset) {
      const fd = fs.openSync(file.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const existing = Buffer.alloc(bytes.length);
        if (fs.readSync(fd, existing, 0, existing.length, offset) !== bytes.length || !existing.equals(bytes))
          throw new BrowserFailure("browser_upload_chunk_conflict", "Upload retry bytes differ.");
      } finally { fs.closeSync(fd); }
      return;
    }
    if (offset !== file.offset) throw new BrowserFailure("browser_upload_invalid", "Invalid upload file index or chunk offset.");
    if (bytes.length === 0 || file.offset + bytes.length > file.size)
      throw new BrowserFailure("browser_upload_invalid", "Upload chunk does not match the declared file size.");
    const fd = fs.openSync(file.path, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    try {
      let written = 0;
      while (written < bytes.length) {
        const count = fs.writeSync(fd, bytes, written, bytes.length - written, file.offset + written);
        if (!count) throw new BrowserFailure("browser_upload_write_failed", "Could not write upload chunk.");
        written += count;
      }
    } finally {
      fs.closeSync(fd);
    }
    file.hash.update(bytes);
    file.offset += bytes.length;
  }

  assertLiveTarget(id: unknown, tabId: string, target: T, sessionId?: string): void {
    if (this.get(id, tabId, sessionId).target !== target) throw new BrowserFailure("browser_upload_target_replaced", "Upload original target changed.");
  }

  async ready(id: unknown, tabId: string, hashes: unknown, sessionId?: string): Promise<{ target: T; paths: string[]; files: BrowserUploadFile[] }> {
    const upload = this.get(id, tabId, sessionId);
    if (!Array.isArray(hashes) || hashes.length !== upload.files.length)
      throw new BrowserFailure("browser_upload_invalid", "Upload requires a checksum for every file.");
    for (const [index, file] of upload.files.entries()) {
      if (file.offset !== file.size || file.hash.copy().digest("hex") !== hashes[index])
        throw new BrowserFailure("browser_upload_incomplete", "Upload is incomplete or its checksum does not match.");
      const fd = await fs.promises.open(file.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const before = await fd.stat(), digest = createHash("sha256"), buffer = Buffer.alloc(512 * 1024);
        if (!before.isFile() || before.size !== file.size || before.nlink !== 1) throw new BrowserFailure("browser_upload_staging_changed", "Upload staged file changed.");
        let offset = 0;
        while (offset < file.size) {
          const { bytesRead: count } = await fd.read(buffer, 0, Math.min(buffer.length, file.size - offset), offset);
          if (!count) throw new BrowserFailure("browser_upload_staging_changed", "Upload staged file changed.");
          digest.update(buffer.subarray(0, count)); offset += count;
          await new Promise<void>(resolve => setImmediate(resolve));
          this.assertLiveTarget(id, tabId, upload.target, sessionId);
        }
        const after = await fd.stat();
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || digest.digest("hex") !== hashes[index])
          throw new BrowserFailure("browser_upload_staging_changed", "Upload staged checksum does not match.");
      } finally { await fd.close(); }
    }
    this.assertLiveTarget(id, tabId, upload.target, sessionId);
    return {
      target: upload.target,
      paths: upload.files.map((file) => file.path),
      files: upload.files.map(({ filename, size }) => ({ filename, size })),
    };
  }

  attached(id: string, tabId: string, sessionId?: string): void {
    const upload = this.get(id, tabId, sessionId);
    upload.attached = true;
    clearTimeout(upload.timer);
    // Keep bytes alive for File objects and delayed forms, including client disconnect/update.
  }

  abort(id: string, tabId: string, sessionId?: string): void {
    const upload = this.uploads.get(id);
    if (!upload) return;
    if (upload.tabId !== tabId || upload.sessionId !== sessionId) throw new BrowserFailure("browser_upload_missing", "Upload belongs to another tab or session.");
    if (upload.attached) return;
    this.remove(id, upload);
  }

  private remove(id: string, upload: Upload<T>): void {
    clearTimeout(upload.timer);
    this.uploads.delete(id);
    this.releaseTarget(upload.target);
    fs.rmSync(upload.directory, { recursive: true, force: true });
  }

  closeTab(tabId: string): void {
    for (const [id, upload] of this.uploads) if (upload.tabId === tabId) this.remove(id, upload);
  }

  /** Recovery cannot prove whether a pending attachment reached Chrome. Retain
   * staged bytes and tombstones; never auto-replay or expire uncertain inputs. */
  suspendForRecovery(): void {
    this.closed = true;
    for (const upload of this.uploads.values()) clearTimeout(upload.timer);
  }

  close(preserveAttached = true): void {
    if (this.closed) return;
    this.closed = true;
    let retained = false;
    for (const [id, upload] of this.uploads) {
      if (preserveAttached && upload.attached) {
        retained = true; clearTimeout(upload.timer); this.uploads.delete(id); this.releaseTarget(upload.target);
      } else this.remove(id, upload);
    }
    // Chrome can keep selected File objects after the client exits. Never remove those bytes.
    if (!retained) fs.rmSync(this.directory, { recursive: true, force: true });
  }
}
