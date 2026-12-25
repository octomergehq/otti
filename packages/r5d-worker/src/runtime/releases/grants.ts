import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { canonicalJson, negotiateProtocol, type RuntimeHello } from "@ricsam/r5d-api/runtime-protocol";
import { underCwdRoot } from "../cwd-roots";
import {
  AdapterGrant,
  ExecutorError,
  EXECUTOR_CAPABILITY,
  type AdapterRegistration,
  type Principal,
  type ResolvedConfig,
} from "../protocol";

export const digest = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");
/** Who an adapter is: the identity the server minted for it, the principal it
 * speaks as and the secret it authenticates with. An upgrade may never change
 * any of it. Everything else the grant carries moves with a new build: the
 * attested artifact, and the delegated scope, which the caller's own
 * `grant_scope_exceeded` check above has already bounded to what the controller
 * holds. A worker that adopts a different workspace layout between releases
 * restates its `cwdRoots` exactly this way. */
const grantIdentity = (grant: AdapterGrant) => ({
  installationId: grant.installationId,
  workerId: grant.workerId,
  hello: grant.hello,
  id: grant.principal.id,
  ownerId: grant.principal.ownerId,
  role: grant.principal.role,
  tokenHash: grant.principal.tokenHash,
});
type Row = { id: string; owner: string; release: string; grant_json: string; digest: string; state: "registered" | "retired" };

/** Keeper-owned registry. Durable tombstones prevent token/owner/release rebinding after retirement.
 * Its rows are kept in memory: every request asks it who its principal is, and the keeper is the only
 * writer. A change counts at once and is saved when the store takes it (`save`). So a store that fails
 * leaves what runs readable and stoppable, also for the adapter a server's new release or a worker's
 * update brings meanwhile. */
export class AdapterGrantRegistry {
  private readonly rows = new Map<string, Row>();
  /** The rows the store does not have as they are here. */
  private readonly unsaved = new Set<string>();
  constructor(
    private readonly db: Database,
    private readonly config: ResolvedConfig,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS adapter_grants (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE, release TEXT NOT NULL UNIQUE,
      grant_json TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('registered','retired')))`);
    for (const row of db.query("SELECT * FROM adapter_grants").all() as Row[]) {
      this.rows.set(row.id, row);
      const written = JSON.parse(row.grant_json),
        grant = AdapterGrant.parse(written);
      // The digest covers the JSON as it was written, which for a grant an
      // older release stored lists a lane that parsing drops.
      if (
        digest(written) !== row.digest ||
        grant.installationId !== config.installationId ||
        grant.workerId !== config.workerId ||
        config.principals.some((p) => p.id === grant.principal.id || p.ownerId === grant.principal.ownerId)
      )
        throw new ExecutorError("grant_store_conflict");
    }
  }
  private change(row: Row): void {
    this.rows.set(row.id, row);
    this.unsaved.add(row.id);
  }
  /** Saves what changed; throws when the store does not take it, for the next call to save. */
  save(): void {
    for (const id of this.unsaved) {
      const row = this.rows.get(id)!;
      this.db
        .query("INSERT INTO adapter_grants VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET grant_json=excluded.grant_json,digest=excluded.digest,state=excluded.state")
        .run(row.id, row.owner, row.release, row.grant_json, row.digest, row.state);
      this.unsaved.delete(id);
    }
  }
  find(id: string): AdapterGrant | undefined {
    const row = this.rows.get(id);
    return row?.state === "registered" ? AdapterGrant.parse(JSON.parse(row.grant_json)) : undefined;
  }
  hasOwner(owner: string): boolean {
    return [...this.rows.values()].some(
      (row) => row.state === "registered" && AdapterGrant.parse(JSON.parse(row.grant_json)).principal.ownerId === owner,
    );
  }
  list(): AdapterRegistration[] {
    return [...this.rows.values()].map((row) => {
      const grant = AdapterGrant.parse(JSON.parse(row.grant_json));
      return {
        principalId: row.id,
        ownerId: grant.principal.ownerId,
        releaseId: grant.hello.releaseId,
        artifactDigest: grant.artifactDigest,
        grantDigest: row.digest,
        state: row.state,
      };
    });
  }
  register(controller: Principal, input: AdapterGrant, keeperHello: RuntimeHello, authoritativeOwner?: string): AdapterRegistration {
    if (controller.role !== "controller") throw new ExecutorError("forbidden");
    const grant = AdapterGrant.parse(input),
      p = grant.principal;
    if (grant.installationId !== this.config.installationId || grant.workerId !== this.config.workerId)
      throw new ExecutorError("wrong_resource");
    negotiateProtocol(keeperHello, grant.hello, [EXECUTOR_CAPABILITY]);
    if (grant.hello.role !== "worker-adapter" || grant.hello.instanceId !== p.ownerId) throw new ExecutorError("wrong_principal");
    // Controller provisioning grants bound the delegation; registering an adapter is not an escalation API.
    // Each of the adapter's roots must lie under one of the controller's, by real paths and by the rule
    // that admits a start (`underCwdRoot`, with the host's separator); one that can't be resolved exceeds it.
    if (
      p.userIds.some((id) => !controller.userIds.includes(id)) ||
      p.lanes.some((lane) => !controller.lanes.includes(lane)) ||
      p.credentialIds.some((id) => !controller.credentialIds.includes(id)) ||
      p.cwdRoots.some((root) => {
        let real: string;
        try {
          real = realpathSync(root);
        } catch {
          return true;
        }
        return !controller.cwdRoots.some((allowed) => underCwdRoot(allowed, real));
      })
    )
      throw new ExecutorError("grant_scope_exceeded");
    const hash = digest(grant),
      rows = [...this.rows.values()],
      old = this.rows.get(p.id);
    if (old) {
      // A tombstone is final whatever the grant now says.
      if (old.state === "retired") throw new ExecutorError("adapter_retired");
      if (old.digest !== hash) {
        // The personal worker *is* its own adapter: the keeper never launches
        // it, and `artifactDigest` is the worker hashing its own installed
        // module, so it moves with every release while the server-minted
        // identity (which folds only the admission release) stays put. Taking a
        // new build against a retained root therefore presented a grant that
        // differed in exactly that one field and was refused, leaving the unit
        // exiting 1 with no way forward: the principal id is deterministic, the
        // owner and release columns are UNIQUE and tombstones are permanent, so
        // neither a fresh identity nor retirement can recover the root
        // (releases 0.0.139 to 0.0.186).
        //
        // Only the adapter that currently holds the executor authority may
        // restate its own grant, and it may never restate who it is: the
        // identity below still has to match byte for byte, so a third party
        // cannot take over a live principal or swap the attested code behind
        // it. It does not hold the authority, which is fenced by the server.
        // What may move is the attested artifact and the delegated scope, and
        // the scope has already been bounded to the controller's own above.
        const prior = AdapterGrant.parse(JSON.parse(old.grant_json));
        if (p.ownerId !== authoritativeOwner || canonicalJson(grantIdentity(prior)) !== canonicalJson(grantIdentity(grant)))
          throw new ExecutorError("grant_identity_conflict");
        this.change({ ...old, grant_json: canonicalJson(grant), digest: hash });
      }
      return this.list().find((r) => r.principalId === p.id)!;
    }
    if (
      this.config.principals.some((s) => s.id === p.id || s.ownerId === p.ownerId) ||
      rows.some((row) => {
        const prior = AdapterGrant.parse(JSON.parse(row.grant_json));
        return prior.principal.ownerId === p.ownerId || prior.hello.releaseId === grant.hello.releaseId;
      })
    )
      throw new ExecutorError("grant_identity_conflict");
    if (rows.filter((row) => row.state === "registered").length + this.config.principals.filter((p) => p.role === "adapter").length >= 2)
      throw new ExecutorError("adapter_retention_blocked");
    this.change({ id: p.id, owner: p.ownerId, release: grant.hello.releaseId, grant_json: canonicalJson(grant), digest: hash, state: "registered" });
    return this.list().find((r) => r.principalId === p.id)!;
  }
  retire(controller: Principal, id: string, authoritativeOwner?: string): AdapterRegistration {
    if (controller.role !== "controller") throw new ExecutorError("forbidden");
    const row = this.list().find((row) => row.principalId === id);
    if (!row) throw new ExecutorError("adapter_not_found");
    if (row.ownerId === authoritativeOwner) throw new ExecutorError("adapter_is_authority");
    this.change({ ...this.rows.get(id)!, state: "retired" });
    return { ...row, state: "retired" };
  }
}
