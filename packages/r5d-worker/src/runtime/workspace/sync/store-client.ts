import { WorkspaceError } from "../contracts";
import type { WorkspaceStorageClient } from "../storage-client";
import { StorageRefusalError, type StorageRefusalReason } from "../storage-refusals";
import { WORKSPACE_WIRE_LIMITS, WorkspaceGetAnswer, WorkspaceMissingAnswer, WorkspaceObjectsAnswer, WorkspacePublishAnswer, WorkspacePutAnswer } from "../storage-wire";
import type { ObjectKind } from "./format";

/** A snapshot as `workspace.get` answers it; an account with no
 * snapshot yet is `{ sequence: 0, root: null }`. `slot` (with an ack): the
 * sequence storage keeps for this worker, null when it no longer keeps the
 * acknowledged one (then it is no `have`). */
export type WorkspaceSnapshot = {
  sequence: number;
  root: string | null;
  checkouts: Record<string, { branchId: string; projectId: string }>;
  files: number;
  bytes: number;
  slot?: number | null;
};
/** An object `workspace.missing` lists: `size` is its stored length. */
export type MissingObject = { id: string; kind: ObjectKind; size: number };
/** An object in its stored form (the zlib deflate of header and content). */
export type StoredObject = { id: string; kind: ObjectKind; stored: Buffer };
/** A stored form too large to hold whole, read in slices for an upload;
 * `verify` (before the first slice) refuses a damaged local copy. */
export type LargeStoredObject = { id: string; kind: ObjectKind; length: number; slice(offset: number, length: number): Promise<Buffer>; verify(): Promise<void> };
/** Where a large object's ranges go as they arrive (a download): `end`
 * verifies and keeps it, `abort` drops what arrived. */
export type StoredSink = { write(part: Buffer): Promise<void>; end(): Promise<unknown>; abort(): Promise<void> };

/** The workspace store's worker methods, as the engine uses
 * them. The relay adds this worker's resource id to every request. */
export interface WorkspaceStore {
  /** The current snapshot; `ack` (a write) moves this worker's slot to the
   * sequence it integrated last, 0 dropping it. */
  get(ack?: number): Promise<WorkspaceSnapshot>;
  /** One page of the objects reachable from `want` but not from `have`. */
  missing(want: string, have: string | null, after?: string): Promise<{ objects: MissingObject[]; next: string | null }>;
  /** Reads objects (whole, or a large one in ranges) and hands each to
   * `each`, up to PARALLEL_READS at once and in any order; with `large`, a
   * large one's ranges go to its sink instead. */
  objects(wanted: readonly MissingObject[], each: (object: StoredObject) => Promise<void>, large?: (object: { id: string; kind: ObjectKind; size: number }) => Promise<StoredSink>): Promise<void>;
  /** Stores objects as this worker's uploads, in requests of at most 1 MiB
   * and 500 objects; a larger object in slices. */
  put(objects: AsyncIterable<StoredObject | LargeStoredObject> | Iterable<StoredObject | LargeStoredObject>): Promise<void>;
  publish(expected: number, root: string): Promise<{ sequence: number }>;
  /** The engine halts: a request that waits to be sent again to a busy
   * storage fails with its refusal at once, and of a large copy only what is
   * on its way still arrives. */
  halt?(): void;
}

/** Storage's typed reason for a refusal, if it gave one. */
export const refusalReason = (error: unknown): StorageRefusalReason | undefined => (error instanceof StorageRefusalError ? error.reason : undefined);

/** How long the store client waits before it sends a request storage
 * refused `busy` again: storage refuses before admitting it, so
 * nothing changed, while its decode gate stays full for seconds. Past the
 * last wait the refusal stands, and the cycle backs off. */
export const BUSY_RETRY_MS: readonly number[] = [2000, 4000, 8000];
const isBusy = (error: unknown) => error instanceof WorkspaceError && error.code === "busy" && error.rejectedBeforeAdmission;

/** How many reads of objects are on their way at once. One answers at most
 * 1 MiB, so one after another a large copy would mostly wait for the way to
 * the server and back. */
const PARALLEL_READS = 4;

/** The workspace store through the relay's `account` scope. A request
 * storage refuses `busy` is sent again as it was (`whenNotBusy`): a slice
 * of an upload too, which storage took back, so it is never counted as
 * uploaded. `halt` ends those waits, and a large copy: what is on its way
 * still arrives, the rest comes with the next start. */
export function relayWorkspaceStore(client: WorkspaceStorageClient): WorkspaceStore {
  const base64 = (bytes: Buffer) => bytes.toString("base64");
  let halted = false;
  const stopping = () => new WorkspaceError("authority_closed", "The workspace synchronization is stopping", true);
  const waits = new Set<() => void>();
  const whenNotBusy = async <T>(send: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        if (!isBusy(error) || attempt >= BUSY_RETRY_MS.length || halted) throw error;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            waits.delete(done);
            resolve();
          };
          const timer = setTimeout(done, BUSY_RETRY_MS[attempt]);
          waits.add(done);
        });
        if (halted) throw error;
      }
    }
  };
  const read = <T>(request: Parameters<WorkspaceStorageClient["read"]>[0]) => whenNotBusy(() => client.read<T>(request));
  const write = <T>(request: Parameters<WorkspaceStorageClient["workspaceWrite"]>[0]) => whenNotBusy(() => client.workspaceWrite<T>(request));
  /** Reads `batch`, whatever an answer holds of it: whole objects while they
   * fit and, when the first does not, its slice from `offset`. A large one's
   * slices go to its sink as they come (never whole in memory). */
  const readBatch = async (batch: readonly MissingObject[], each: (object: StoredObject) => Promise<void>, large?: (object: { id: string; kind: ObjectKind; size: number }) => Promise<StoredSink>) => {
    let queue = [...batch];
    const partial = new Map<string, { kind: ObjectKind; parts: Buffer[]; size: number; offset: number; sink: StoredSink | null }>();
    try {
      while (queue.length) {
        const first = partial.get(queue[0]!.id);
        if (first && halted) throw stopping();
        const ids = first ? [queue[0]!.id] : queue.slice(0, WORKSPACE_WIRE_LIMITS.objects).map((object) => object.id);
        const value = WorkspaceObjectsAnswer.parse(await read({ method: "workspace.objects.get", ids, ...(first ? { offset: first.offset } : {}) }));
        if (!value.objects.length) throw new WorkspaceError("invalid_response", "Storage answered no object of a workspace read");
        const answered = new Set<string>();
        for (const object of value.objects) {
          const data = Buffer.from(object.data, "base64");
          let held = partial.get(object.id);
          if (!held) {
            held = { kind: object.kind, parts: [], size: object.size, offset: 0, sink: null };
            if (large && data.length < object.size) held.sink = await large({ id: object.id, kind: object.kind, size: object.size });
          }
          if (object.offset !== held.offset || object.size !== held.size) throw new WorkspaceError("invalid_response", `Storage sent object ${object.id} out of order`);
          if (held.sink) await held.sink.write(data);
          else held.parts.push(data);
          held.offset += data.length;
          if (held.offset < held.size) {
            if (!data.length) throw new WorkspaceError("invalid_response", `Storage sent an empty range of object ${object.id}`);
            partial.set(object.id, held);
            continue;
          }
          partial.delete(object.id);
          answered.add(object.id);
          if (held.sink) await held.sink.end();
          else await each({ id: object.id, kind: held.kind, stored: Buffer.concat(held.parts) });
        }
        queue = queue.filter((object) => !answered.has(object.id));
      }
    } finally {
      for (const held of partial.values()) await held.sink?.abort().catch(() => undefined);
    }
  };
  return {
    halt() {
      halted = true;
      for (const done of [...waits]) done();
    },
    async get(ack) {
      const value = WorkspaceGetAnswer.parse(ack === undefined
        ? await read({ method: "workspace.get" })
        : await write({ method: "workspace.get", ack }));
      if (value.sequence === 0) return { sequence: 0, root: null, checkouts: {}, files: 0, bytes: 0, ...(value.slot !== undefined ? { slot: value.slot } : {}) };
      const snapshot = value as Extract<typeof value, { root: string }>;
      return {
        sequence: snapshot.sequence, root: snapshot.root, files: snapshot.files, bytes: snapshot.bytes,
        checkouts: Object.fromEntries(Object.entries(snapshot.checkouts).map(([directory, entry]) => [directory, { branchId: entry.branchId, projectId: entry.projectId }])),
        ...(snapshot.slot !== undefined ? { slot: snapshot.slot } : {}),
      };
    },
    async missing(want, have, after) {
      const value = WorkspaceMissingAnswer.parse(await read({ method: "workspace.missing", want, ...(have ? { have } : {}), ...(after ? { after } : {}) }));
      return { objects: value.objects, next: value.next ?? null };
    },
    async objects(wanted, each, large) {
      // As many as one answer holds whole, by their size, or one large one.
      const batches: MissingObject[][] = [];
      let bytes = Infinity;
      for (const object of wanted) {
        if (bytes + object.size > WORKSPACE_WIRE_LIMITS.objectBytes || batches.at(-1)!.length >= WORKSPACE_WIRE_LIMITS.objects) {
          batches.push([]);
          bytes = 0;
        }
        batches.at(-1)!.push(object);
        bytes += object.size;
      }
      let failure: { error: unknown } | null = null;
      await Promise.all(Array.from({ length: Math.min(PARALLEL_READS, batches.length) }, async () => {
        for (let batch = batches.shift(); batch && !failure; batch = batches.shift()) {
          await readBatch(batch, each, large).catch((error: unknown) => void (failure ??= { error }));
          if (halted && batches.length) failure ??= { error: stopping() };
        }
      }));
      if (failure) throw (failure as { error: unknown }).error;
    },
    async put(objects) {
      let batch: Array<{ id: string; kind: ObjectKind; data: string }> = [], bytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        WorkspacePutAnswer.parse(await write({ method: "workspace.objects.put", objects: batch }));
        batch = [];
        bytes = 0;
      };
      for await (const object of objects) {
        const length = "stored" in object ? object.stored.length : object.length;
        if (length > WORKSPACE_WIRE_LIMITS.objectBytes) {
          // In slices, in order; storage verifies the object with its last one.
          await flush();
          if (!("stored" in object)) await object.verify();
          const sliceOf = (offset: number) =>
            "stored" in object ? Promise.resolve(object.stored.subarray(offset, offset + WORKSPACE_WIRE_LIMITS.objectBytes)) : object.slice(offset, Math.min(WORKSPACE_WIRE_LIMITS.objectBytes, length - offset));
          let offset = 0;
          while (offset < length) {
            const slice = await sliceOf(offset);
            let answer;
            try {
              answer = WorkspacePutAnswer.parse(await write({ method: "workspace.objects.put", objects: [{ id: object.id, kind: object.kind, data: base64(slice), offset, size: length }] }));
            } catch (error) {
              const reason = refusalReason(error);
              // Where the upload stands (0 after a storage restart): go on from there.
              if (reason?.code === "offset_mismatch" && reason.id === object.id && reason.offset <= length) {
                offset = reason.offset;
                continue;
              }
              throw error;
            }
            const held = answer.objects.find((entry) => entry.id === object.id);
            if (!held) throw new WorkspaceError("invalid_response", `Storage did not answer the upload of object ${object.id}`);
            if (held.complete) break;
            offset = held.offset;
          }
          continue;
        }
        const stored = "stored" in object ? object.stored : await object.slice(0, length);
        if (batch.length >= WORKSPACE_WIRE_LIMITS.objects || bytes + stored.length > WORKSPACE_WIRE_LIMITS.objectBytes) await flush();
        batch.push({ id: object.id, kind: object.kind, data: base64(stored) });
        bytes += stored.length;
      }
      await flush();
    },
    async publish(expected, root) {
      return WorkspacePublishAnswer.parse(await write({ method: "workspace.publish", expected, root }));
    },
  };
}
