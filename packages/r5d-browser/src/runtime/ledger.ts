/// <reference types="bun" />
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { RuntimeId, type OwnershipFence } from "@ricsam/r5d-api/runtime-protocol";
import { privateAccessProblem } from "@ricsam/r5d-api/private-access";
import { BrowserKeeperError, type BrowserOperation, type BrowserReceipt } from "./protocol";

export type LedgerOptions = {
  directory: string;
  installationId: string;
  userId: string;
  now?: () => number;
  retentionMs?: number;
  maxReceiptBytes?: number;
  maxTotalReceiptBytes?: number;
  maxOperations?: number;
  maxClaims?: number;
  maxLeaseMs?: number;
};
type Row = {
  operation_id: string;
  payload_hash: string;
  resource_type: string;
  resource_id: string;
  owner_id: string;
  epoch: number;
  state: BrowserReceipt["state"];
  result_json: string | null;
  reason: BrowserReceipt["reason"] | null;
};
type Claim = { owner_id: string; epoch: number; expires_at: number; released: number };

/** Local single-process authority. The exclusive SQLite lock is retained until close/crash. */
export class BrowserLedger {
  private readonly db: Database;
  private readonly now: () => number;
  readonly installationId: string;
  readonly userId: string;
  private readonly retentionMs: number;
  private readonly maxReceiptBytes: number;
  private readonly maxTotalReceiptBytes: number;
  private readonly maxOperations: number;
  private readonly maxClaims: number;
  private readonly maxLeaseMs: number;
  private retirementCursor = "";

  constructor(options: LedgerOptions) {
    this.installationId = RuntimeId.parse(options.installationId);
    this.userId = RuntimeId.parse(options.userId);
    this.now = options.now ?? Date.now;
    const positive = (value: number) => {
      if (!Number.isSafeInteger(value) || value < 1) throw new BrowserKeeperError("invalid_limits");
      return value;
    };
    this.retentionMs = positive(options.retentionMs ?? 24 * 60 * 60 * 1000);
    this.maxReceiptBytes = positive(options.maxReceiptBytes ?? 16 * 1024 * 1024);
    this.maxTotalReceiptBytes = positive(options.maxTotalReceiptBytes ?? 64 * 1024 * 1024);
    this.maxOperations = positive(options.maxOperations ?? 100_000);
    this.maxClaims = positive(options.maxClaims ?? 4096);
    this.maxLeaseMs = positive(options.maxLeaseMs ?? 5 * 60 * 1000);
    // A dedicated private directory, never a real Chrome profile or a project artifact folder.
    fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    const directory = fs.lstatSync(options.directory);
    const directoryProblem = !directory.isDirectory() || directory.isSymbolicLink() ? "it is not a directory" : privateAccessProblem(options.directory, directory, "directory");
    if (directoryProblem) {
      throw new BrowserKeeperError("unsafe_state_directory", `Directory ${options.directory} is not private: ${directoryProblem}. It must be a directory of yours that only you can access.`);
    }
    const filename = path.join(options.directory, "operations.sqlite");
    try {
      const fd = fs.openSync(filename, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      fs.closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    for (const file of [filename, `${filename}-journal`, `${filename}-wal`, `${filename}-shm`]) {
      if (!fs.existsSync(file)) {
        // existsSync follows links, so also reject dangling links.
        try {
          if (fs.lstatSync(file).isSymbolicLink()) throw new BrowserKeeperError("unsafe_ledger_file", `File ${file} is not private: it is a symbolic link.`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        continue;
      }
      const stats = fs.lstatSync(file);
      // On Windows a file's owner and access list say who may read it (private-access.ts).
      const owned = process.platform === "win32" ? !privateAccessProblem(file, stats, "file") : (stats.mode & 0o077) === 0 && stats.uid === directory.uid;
      if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1 || !owned) {
        throw new BrowserKeeperError("unsafe_ledger_file", `File ${file} is not private: it must be a regular file of yours, with one link, that only you can access (mode 600).`);
      }
    }
    this.db = new Database(filename, { strict: true });
    try {
      this.db.exec(
        "PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;",
      );
      this.db.exec("BEGIN EXCLUSIVE; COMMIT;");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), installation_id TEXT NOT NULL, user_id TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS claims (
          resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, owner_id TEXT NOT NULL,
          epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL, released INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(resource_type, resource_id)
        );
        CREATE TABLE IF NOT EXISTS operations (
          operation_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, resource_type TEXT NOT NULL,
          resource_id TEXT NOT NULL, owner_id TEXT NOT NULL, epoch INTEGER NOT NULL, state TEXT NOT NULL,
          result_json TEXT, result_bytes INTEGER NOT NULL DEFAULT 0, reason TEXT, accepted_at INTEGER NOT NULL, finished_at INTEGER
        );
      `);
      this.db.query("INSERT OR IGNORE INTO identity VALUES (1, ?, ?, 1)").run(this.installationId, this.userId);
      const identity = this.db.query("SELECT * FROM identity WHERE singleton=1").get() as {
        installation_id: string;
        user_id: string;
        version: number;
      };
      if (identity.installation_id !== this.installationId || identity.user_id !== this.userId || identity.version !== 1) {
        throw new BrowserKeeperError("wrong_ledger_identity", `The action receipts in ${filename} belong to another account or installation.`);
      }
      // No payloads or browser handles survive this process. Even accepted work is not replayed.
      this.db
        .query("UPDATE operations SET state='unknown', reason='keeper_restarted', finished_at=? WHERE state IN ('accepted','running')")
        .run(this.now());
      this.prune();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  assertIdentity(installationId: string, userId: string): void {
    if (installationId !== this.installationId || userId !== this.userId) throw new BrowserKeeperError("wrong_identity");
  }

  private claimRow(fence: OwnershipFence): Claim | null {
    return this.db
      .query("SELECT owner_id, epoch, expires_at, released FROM claims WHERE resource_type=? AND resource_id=?")
      .get(fence.resourceType, fence.resourceId) as Claim | null;
  }

  assertFence(fence: OwnershipFence): void {
    if (fence.installationId !== this.installationId) throw new BrowserKeeperError("wrong_identity");
    const claim = this.claimRow(fence);
    if (!claim || claim.released || claim.owner_id !== fence.ownerId || claim.epoch !== fence.epoch || claim.expires_at <= this.now()) {
      throw new BrowserKeeperError("stale_fence");
    }
  }

  claim(fence: OwnershipFence, expiresAt: number, renew = false): void {
    const now = this.now();
    if (expiresAt <= now || expiresAt - now > this.maxLeaseMs) throw new BrowserKeeperError("invalid_lease");
    const previous = this.claimRow(fence);
    if (renew) this.assertFence(fence);
    else if (
      previous &&
      (fence.epoch < previous.epoch ||
        (fence.epoch === previous.epoch && (previous.owner_id !== fence.ownerId || previous.released || previous.expires_at <= now)))
    )
      throw new BrowserKeeperError("stale_fence");
    if (previous && fence.epoch === previous.epoch && expiresAt < previous.expires_at) throw new BrowserKeeperError("lease_regression");
    if (!previous && this.count("claims") >= this.maxClaims) throw new BrowserKeeperError("claim_capacity");
    this.db
      .query(
        `INSERT INTO claims VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT(resource_type, resource_id) DO UPDATE SET owner_id=excluded.owner_id, epoch=excluded.epoch, expires_at=excluded.expires_at, released=0`,
      )
      .run(fence.resourceType, fence.resourceId, fence.ownerId, fence.epoch, expiresAt);
  }

  release(fence: OwnershipFence): void {
    this.assertFence(fence);
    this.db.query("UPDATE claims SET released=1 WHERE resource_type=? AND resource_id=?").run(fence.resourceType, fence.resourceId);
  }

  private count(table: "claims" | "operations"): number {
    return (this.db.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  }

  find(operation: BrowserOperation, hash: string): BrowserReceipt | null {
    const row = this.db.query("SELECT * FROM operations WHERE operation_id=?").get(operation.operationId) as Row | null;
    if (!row) return null;
    if (row.payload_hash !== hash || row.resource_type !== operation.fence.resourceType || row.resource_id !== operation.fence.resourceId) {
      throw new BrowserKeeperError("operation_conflict");
    }
    return this.receipt(row);
  }

  admit(operation: BrowserOperation, hash: string): void {
    if (this.count("operations") >= this.maxOperations) throw new BrowserKeeperError("operation_capacity");
    this.db
      .query(
        `INSERT INTO operations (operation_id, payload_hash, resource_type, resource_id, owner_id, epoch, state, accepted_at)
      VALUES (?, ?, ?, ?, ?, ?, 'accepted', ?)`,
      )
      .run(
        operation.operationId,
        hash,
        operation.fence.resourceType,
        operation.fence.resourceId,
        operation.fence.ownerId,
        operation.fence.epoch,
        this.now(),
      );
  }

  running(operationId: string): void {
    this.db.query("UPDATE operations SET state='running' WHERE operation_id=? AND state='accepted'").run(operationId);
  }

  finish(
    operationId: string,
    state: "completed" | "cancelled" | "unknown",
    resultJson: string | null,
    reason?: BrowserReceipt["reason"],
  ): void {
    const bytes = resultJson === null ? 0 : Buffer.byteLength(resultJson);
    if (bytes > this.maxReceiptBytes || bytes > this.maxTotalReceiptBytes) {
      resultJson = null;
      reason = "receipt_too_large";
    }
    this.db
      .query(
        "UPDATE operations SET state=?, result_json=?, result_bytes=?, reason=?, finished_at=? WHERE operation_id=? AND state IN ('accepted','running')",
      )
      .run(state, resultJson, resultJson === null ? 0 : bytes, reason ?? null, this.now(), operationId);
    this.prune();
  }

  prune(): void {
    // Keep ID/hash/epoch tombstones forever within a hard admission cap: never turn pruning into replay.
    this.db
      .query("UPDATE operations SET result_json=NULL, result_bytes=0 WHERE result_json IS NOT NULL AND finished_at<=?")
      .run(this.now() - this.retentionMs);
    let total = (this.db.query("SELECT COALESCE(SUM(result_bytes), 0) AS total FROM operations").get() as { total: number }).total;
    if (total > this.maxTotalReceiptBytes) {
      const rows = this.db
        .query("SELECT operation_id, result_bytes FROM operations WHERE result_bytes>0 ORDER BY finished_at, rowid")
        .all() as { operation_id: string; result_bytes: number }[];
      const clear = this.db.query("UPDATE operations SET result_json=NULL, result_bytes=0 WHERE operation_id=?");
      this.db.transaction(() => {
        for (const row of rows) {
          if (total <= this.maxTotalReceiptBytes) break;
          clear.run(row.operation_id);
          total -= row.result_bytes;
        }
      })();
    }
  }

  private receipt(row: Row): BrowserReceipt {
    return {
      protocol: 1,
      installationId: this.installationId,
      userId: this.userId,
      operationId: row.operation_id,
      payloadHash: row.payload_hash,
      state: row.state,
      resultAvailable: row.result_json !== null,
      ...(row.result_json !== null ? { result: JSON.parse(row.result_json) } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    };
  }

  /** The authenticated personal relay has durably taken ownership of these
   * receipts. Its admission check prevents their IDs from being dispatched
   * after this deletion; generic keeper callers retain the normal tombstones. */
  retirementCandidates(limit = 256): string[] {
    const ids = (this.db.query("SELECT operation_id FROM operations WHERE state NOT IN ('accepted','running') AND operation_id > ? ORDER BY operation_id LIMIT ?")
      .all(this.retirementCursor, Math.max(1, Math.min(256, limit))) as { operation_id: string }[]).map(row => row.operation_id);
    this.retirementCursor = ids.at(-1) ?? "";
    return ids;
  }
  retire(operationId: string): void {
    this.db.query("DELETE FROM operations WHERE operation_id=? AND state NOT IN ('accepted','running')").run(operationId);
  }

  close(): void {
    this.db.close();
  }
}
