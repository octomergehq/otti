import { z } from "zod";
import { OwnershipFence, RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { heldBranchNameSchema } from "@ricsam/r5d-api/branch-names";
import { OBJECT_KINDS, WORKSPACE_LIMITS } from "./workspace-objects";

/** Client-side v1 wire contract only. No server, control or catalog filesystem imports.
 * Keep matched to storage RPC; integration tests exercise the real authenticated parser.
 */
/** `chunkBytes` is this client's ceiling; the size actually used is negotiated
 * down to what the storage authority's `hello` advertises (`limits.chunkBytes`),
 * so a newer worker keeps talking to an older authority. A blob's chunks are
 * appended in order, one round-trip each: with 64 KiB chunks a 3 MB bundle
 * cost 32 round-trips through the relay — minutes per publication. */
export const STORAGE_LIMITS = { chunkBytes: 1024 * 1024, blobBytes: 128 * 1024 * 1024, requestBytes: 1536 * 1024, treeEntries: 200_000 } as const;
/** Chunk size assumed for an authority whose hello advertises no limits. */
export const LEGACY_CHUNK_BYTES = 64 * 1024;
export const StorageId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
export const GitOid = z.string().regex(/^[0-9a-f]{40}$/);
/** A branch name: the server's own rule (any name GitHub takes but for a few
 * exceptions, `@ricsam/r5d-api/branch-names`), as r5d holds names: without the
 * check that Unicode assigns every code point, which depends on the
 * runtime's tables (this worker's may be older than the server's that took
 * the name). A worker that holds such names reports `gitBranchNames`. */
export const BranchName = heldBranchNameSchema;
const mutation = { operationId: RuntimeId, fence: OwnershipFence, callerFence: OwnershipFence };
const Offset = z.number().int().min(0).max(STORAGE_LIMITS.blobBytes);

/**
 * The workspace store's wire, as workers call it: `workspace.get`,
 * `workspace.missing`, `workspace.objects.get`, `workspace.objects.put` and
 * `workspace.publish`. The server's own schemas add the server-only methods,
 * and `workerResourceId`: the relay sets it on every
 * worker request from the authenticated worker, so a worker never sends it.
 * On a worker's write it is the worker's own lease's resource id (the relay's
 * `worker/<personal worker id>` fence); storage refuses any other.
 *
 * Objects travel in their stored form (workspace-objects.ts): the zlib
 * deflate of Git's header and content, base64 on the wire. In these methods
 * an object's `size` is the length of that stored form, the bytes a transfer
 * moves; the content's length is in its header.
 *
 * Writes (`workspace.get` with `ack`, `objects.put`, `publish`) name the
 * storage fence (`fence`, from `hello`) and the caller's own (`callerFence`),
 * as other storage writes do, but no `operationId`: workspace methods write no
 * receipts. Each is idempotent from its inputs and the current state; a
 * caller whose answer was lost repeats it, or reads `workspace.get`.
 */
export const WORKSPACE_WIRE_LIMITS = {
  /** Stored-form bytes one `workspace.objects.put` carries (decoded), and
   * one `workspace.objects.get` answers. */
  objectBytes: 1024 * 1024,
  /** Objects one `workspace.objects.put` carries or one `workspace.objects.get` names. */
  objects: 500,
  /** Objects one `workspace.missing` page lists. */
  missingPage: 10_000,
  /** A stored object's length: the largest file's content, its header and
   * deflate's worst case for content that does not compress, from level 2
   * up (stored blocks: about 41,000 bytes over 128 MiB). Bun's zlib at level
   * 1 makes such content about 5.5% larger instead, so a writer never
   * deflates at level 1. A larger upload is refused, and a larger stored
   * file is never read. */
  storedObjectBytes: WORKSPACE_LIMITS.fileBytes + 64 * 1024,
  /** Objects one worker uploads in slices at once (an object larger than
   * `objectBytes` goes in several `objects.put`). */
  partialUploads: 4,
  /** A paging cursor's length. */
  cursorCharacters: 8192,
} as const;
export const ObjectId = z.string().regex(/^[0-9a-f]{40}$/);
export const ObjectKind = z.enum(OBJECT_KINDS as ["blob", "tree"]);
/** A snapshot's sequence: 1 for an account's first, one more for every
 * accepted write; 0 names no snapshot (an account with none). */
export const WorkspaceSequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** An opaque paging cursor: the `next` of the page before. */
export const WorkspaceCursor = z.string().min(1).max(WORKSPACE_WIRE_LIMITS.cursorCharacters);
const Base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, "Expected base64");
const base64Bytes = (value: string) => (value.length * 3) / 4 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
const StoredOffset = z.number().int().min(0).max(WORKSPACE_WIRE_LIMITS.storedObjectBytes);
/** One object of a `workspace.objects.put`: `data` its whole stored form, or,
 * with `offset` and `size` (its whole stored length), the slice starting at
 * `offset`. Slices go in order from 0; the one that reaches `size` completes
 * the object, and storage verifies it then. */
export const WorkspaceUpload = z.object({
  id: ObjectId,
  kind: ObjectKind,
  data: Base64.max(Math.ceil(WORKSPACE_WIRE_LIMITS.objectBytes / 3) * 4),
  offset: StoredOffset.optional(),
  size: z.number().int().min(1).max(WORKSPACE_WIRE_LIMITS.storedObjectBytes).optional(),
}).strict()
  .refine((upload) => (upload.offset === undefined) === (upload.size === undefined), "A slice names both its offset and the object's size")
  .refine((upload) => upload.size === undefined || upload.offset! + base64Bytes(upload.data) <= upload.size, "A slice ends past the object's size");
const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;
/** The worker methods of the workspace store, each with the fields `extra`
 * adds: none as a worker sends them; the server's schema adds the
 * relay's `workerResourceId`. */
export function workspaceWorkerRequests<Extra extends z.ZodRawShape>(extra: Extra) {
  return [
    /** The current snapshot. `ack`: the sequence of the snapshot the caller
     * integrated last (its base), which its slot then keeps; 0 when it has
     * none, which drops its slot. */
    z.object({ method: z.literal("workspace.get"), ack: WorkspaceSequence.optional(), fence: OwnershipFence.optional(), callerFence: OwnershipFence.optional(), ...extra }).strict()
      .refine((request) => {
        const { ack, fence, callerFence } = request as { ack?: number; fence?: unknown; callerFence?: unknown };
        return (ack === undefined) === (fence === undefined) && (ack === undefined) === (callerFence === undefined);
      }, "An ack names the storage fence and the caller's fence, and only an ack does"),
    /** Objects reachable from `want` but not from `have`, found by walking both
     * trees path by path and skipping equal ids; a page at a time (`after`). */
    z.object({ method: z.literal("workspace.missing"), want: ObjectId, have: ObjectId.optional(), after: WorkspaceCursor.optional(), ...extra }).strict(),
    /** Stored objects, whole, or one object from `offset`. */
    z.object({ method: z.literal("workspace.objects.get"), ids: z.array(ObjectId).min(1).max(WORKSPACE_WIRE_LIMITS.objects).refine(uniqueIds, "Each object may be named once"),
      offset: StoredOffset.optional(), ...extra }).strict()
      .refine((request) => {
        const { offset, ids } = request as { offset?: number; ids: readonly string[] };
        return offset === undefined || ids.length === 1;
      }, "An offset reads one object"),
    z.object({ method: z.literal("workspace.objects.put"), fence: OwnershipFence, callerFence: OwnershipFence,
      objects: z.array(WorkspaceUpload).min(1).max(WORKSPACE_WIRE_LIMITS.objects)
        .refine((objects) => uniqueIds(objects.map((object) => object.id)), "Each object may be named once")
        .refine((objects) => objects.reduce((sum, object) => sum + base64Bytes(object.data), 0) <= WORKSPACE_WIRE_LIMITS.objectBytes,
          "An upload carries at most 1 MiB of object data"), ...extra }).strict(),
    /** Makes `root` the snapshot after `expected` (0: the account's first). */
    z.object({ method: z.literal("workspace.publish"), fence: OwnershipFence, callerFence: OwnershipFence, expected: WorkspaceSequence, root: ObjectId, ...extra }).strict(),
  ] as const;
}
/** The worker methods of the workspace store, as a worker sends them. */
export const WorkspaceWorkerRequest = workspaceWorkerRequests({});

/** A checkout of a snapshot: the branch whose checkout lives at its directory. */
export const WorkspaceCheckout = z.object({ branchId: RuntimeId, projectId: StorageId }).strict();
/** `{ [directory]: checkout }`: only the server's structural writes change it. */
export const WorkspaceCheckouts = z.record(z.string().min(1).max(4096), WorkspaceCheckout);
/** An account's snapshot: its root tree, its checkouts, and its files'
 * count and bytes (regular files and symbolic links, by path). */
export const WorkspaceSnapshot = z.object({
  sequence: z.number().int().positive(),
  root: ObjectId,
  checkouts: WorkspaceCheckouts,
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type WorkspaceSnapshot = z.infer<typeof WorkspaceSnapshot>;
/** `workspace.get`'s answer: the current snapshot, or `{ sequence: 0 }` for
 * an account with none. With an `ack`, `slot` is the sequence the caller's
 * slot keeps now, or null when storage no longer keeps the acknowledged
 * snapshot: its objects may be gone, so it is no `have` for `missing`. */
export const WorkspaceGetAnswer = z.union([
  WorkspaceSnapshot.extend({ slot: WorkspaceSequence.nullable().optional() }),
  z.object({ sequence: z.literal(0), slot: WorkspaceSequence.nullable().optional() }),
]);
export type WorkspaceGetAnswer = z.infer<typeof WorkspaceGetAnswer>;
/** `workspace.missing`'s page: at most 10,000 objects, each once, in the
 * order of a walk of `want` (a tree before its entries); `next` is the
 * cursor of the next page, absent after the last. */
export const WorkspaceMissingAnswer = z.object({
  objects: z.array(z.object({ id: ObjectId, kind: ObjectKind, size: z.number().int().nonnegative() })),
  next: WorkspaceCursor.optional(),
});
export type WorkspaceMissingAnswer = z.infer<typeof WorkspaceMissingAnswer>;
/** `workspace.objects.get`'s answer: objects in the order asked, as many
 * whole ones as fit in 1 MiB of stored bytes; when the first does not fit,
 * its slice from `offset`. `size` is an object's whole stored length:
 * `offset + data` short of it means more to read (ask again with `offset`).
 * Ask again for the ids it did not answer. */
export const WorkspaceObjectsAnswer = z.object({
  objects: z.array(z.object({ id: ObjectId, kind: ObjectKind, size: z.number().int().positive(), offset: z.number().int().nonnegative(), data: z.string() })),
});
export type WorkspaceObjectsAnswer = z.infer<typeof WorkspaceObjectsAnswer>;
/** `workspace.objects.put`'s answer, per object: the stored bytes storage
 * holds of it (`offset`), and whether it is complete: stored and verified,
 * kept as the caller's upload until its next accepted publish. */
export const WorkspacePutAnswer = z.object({
  objects: z.array(z.object({ id: ObjectId, offset: z.number().int().nonnegative(), complete: z.boolean() })),
});
export type WorkspacePutAnswer = z.infer<typeof WorkspacePutAnswer>;
/** `workspace.publish`'s answer: the sequence of the snapshot `root` is now
 * (the same for an exact repeat of an accepted publish). */
export const WorkspacePublishAnswer = z.object({ sequence: z.number().int().positive() });
export type WorkspacePublishAnswer = z.infer<typeof WorkspacePublishAnswer>;

/** The storage methods this client (storage-client.ts) declares, as storage
 * accepts them (the server's own schemas hold the full set, its own methods
 * included). Three callers use it: a worker's client, the server's project
 * store calls (`canonicalWorkspaceStorage`, such as
 * `repository.createBranch`) and a seeding tool that imports into storage. */
export const StorageRequest = z.discriminatedUnion("method", [
  ...WorkspaceWorkerRequest,
  z.object({ method: z.literal("hello") }).strict(),
  z.object({ method: z.literal("repository.get"), repositoryId: StorageId, branch: BranchName }).strict(),
  z
    .object({
      method: z.literal("repository.bundle"),
      repositoryId: StorageId,
      snapshot: z.string().uuid().nullable(),
      offset: Offset,
      limit: z.number().int().min(1).max(STORAGE_LIMITS.chunkBytes),
    })
    .strict(),
  z.object({ method: z.literal("operation.get"), lookupId: RuntimeId }).strict(),
  // Project history over Git's protocol (`storage-git-protocol-v1`).
  z.object({ method: z.literal("repository.heads"), repositoryIds: z.array(StorageId).min(1).max(512) }).strict(),
  z.object({ method: z.literal("repository.uploadPack"), repositoryId: StorageId, request: z.string().max(Math.ceil((1024 * 1024) / 3) * 4),
    limit: z.number().int().min(1).max(STORAGE_LIMITS.chunkBytes) }).strict(),
  z.object({ method: z.literal("repository.uploadPackResponse"), repositoryId: StorageId, transfer: z.string().uuid(), offset: Offset,
    limit: z.number().int().min(1).max(STORAGE_LIMITS.chunkBytes) }).strict(),
  z.object({ method: z.literal("repository.provision"), ...mutation, repositoryId: StorageId }).strict(),
  z.object({ method: z.literal("repository.createBranch"), ...mutation, repositoryId: StorageId, branch: BranchName, sourceCommit: GitOid }).strict(),
  z
    .object({
      method: z.literal("repository.publish"),
      ...mutation,
      repositoryId: StorageId,
      branch: BranchName,
      expectedHead: GitOid.nullable(),
      commit: GitOid,
      bundleId: StorageId,
      /** A mirror publishes whatever head the checkout has, rewinds included;
       * the head compare-and-set still applies. */
      force: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("blob.append"),
      ...mutation,
      blobId: StorageId,
      kind: z.enum(["blob", "artifact", "log"]),
      offset: Offset,
      data: z.string().max(Math.ceil(STORAGE_LIMITS.chunkBytes / 3) * 4),
      seal: z.boolean(),
    })
    .strict(),
]);
export type StorageRequest = z.infer<typeof StorageRequest>;
export type StorageMutation = Extract<StorageRequest, { operationId: string }>;
/** A workspace store write a worker sends: no receipt, both fences. */
export type WorkspaceWorkerWrite = Extract<StorageRequest, { method: "workspace.objects.put" | "workspace.publish" }> | Extract<StorageRequest, { method: "workspace.get" }>;
/** Why `value` is not a portable Git tree path, as a short clause about the
 * path, or null when it is one. Storage applies the same rule to every
 * publication; naming the clause lets a refusal say which rule a path broke,
 * not only that one did. */
export function treePathViolation(value: string): string | null {
  if (!value) return "is empty";
  if (value.length > 4096) return "is longer than 4,096 characters";
  if (value.includes("\\")) return "contains a backslash (\\)";
  const control = /[\x00-\x1f\x7f]/.exec(value);
  if (control) return `contains the control character U+${control[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  for (const part of value.split("/")) {
    if (!part) return "has an empty path component (a leading, trailing or doubled /)";
    if (part === "." || part === "..") return `has a '${part}' path component`;
    if (part.toLowerCase() === ".git") return `has a component named '${part}', which Git reserves for repository metadata`;
  }
  return null;
}
export function safeTreePath(value: string) {
  const violation = treePathViolation(value);
  if (violation) throw Object.assign(new Error(`Unsafe Git tree path: it ${violation}`), { code: "unsafe_path" });
}
