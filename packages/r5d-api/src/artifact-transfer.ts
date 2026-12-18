import { z } from "zod";
import { RuntimeId } from "./runtime-protocol";

/** Transport bounds only. There is deliberately no aggregate artifact quota. */
export const ARTIFACT_TRANSFER_CHUNK_BYTES = 512 * 1024;
/** Both source and destination must advertise support before sending larger chunks. */
export const ARTIFACT_TRANSFER_LARGE_CHUNK_BYTES = 2 * 1024 * 1024;
export const ARTIFACT_TRANSFER_LARGE_CHUNKS_CAPABILITY = "artifact-transfer-large-chunks-v1";
/** 8 MiB raw = ~10.67 MiB base64: below the relay's 19 MB result/20 MB body caps.
 * Keep transfers sequential (one awaited chunk); never accumulate a whole file.
 * A distinct capability preserves the deployed v1 2 MiB write/download ceiling.
 */
export const ARTIFACT_TRANSFER_FAST_CHUNK_BYTES = 8 * 1024 * 1024;
export const ARTIFACT_TRANSFER_FAST_CHUNKS_CAPABILITY = "artifact-transfer-8m-chunks-v1";
export function artifactTransferChunkBytes(capabilities: unknown): number {
  const has = (name: string) => Array.isArray(capabilities) ? capabilities.includes(name)
    : !!capabilities && typeof capabilities === "object" && Object.prototype.hasOwnProperty.call(capabilities, name)
      && (capabilities as Record<string, unknown>)[name] === true;
  return has(ARTIFACT_TRANSFER_FAST_CHUNKS_CAPABILITY) ? ARTIFACT_TRANSFER_FAST_CHUNK_BYTES
    : has(ARTIFACT_TRANSFER_LARGE_CHUNKS_CAPABILITY) ? ARTIFACT_TRANSFER_LARGE_CHUNK_BYTES : ARTIFACT_TRANSFER_CHUNK_BYTES;
}
/** v1 only enlarged writes/browser downloads, not worker artifact/source reads. */
export function artifactTransferReadChunkBytes(capabilities: unknown): number {
  return artifactTransferChunkBytes(capabilities) === ARTIFACT_TRANSFER_FAST_CHUNK_BYTES
    ? ARTIFACT_TRANSFER_FAST_CHUNK_BYTES : ARTIFACT_TRANSFER_CHUNK_BYTES;
}
export function negotiateArtifactTransferChunkBytes(...capabilities: unknown[]): number {
  return capabilities.length ? Math.min(...capabilities.map(artifactTransferChunkBytes)) : ARTIFACT_TRANSFER_CHUNK_BYTES;
}
export const ArtifactFilename = z.string().min(1).max(200).refine(v => v !== "." && v !== ".." && !/[\\/\x00-\x1f\x7f]/.test(v) && new TextEncoder().encode(v).length <= 240);
export const ArtifactSha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ArtifactCommand = z.discriminatedUnion("op", [
  z.object({ op: z.literal("begin"), transferId: RuntimeId, filename: ArtifactFilename, size: Offset, sha256: ArtifactSha256.optional() }).strict(),
  z.object({ op: z.literal("status"), transferId: RuntimeId }).strict(),
  z.object({ op: z.literal("write"), transferId: RuntimeId, offset: Offset, base64: z.string().max(Math.ceil(ARTIFACT_TRANSFER_FAST_CHUNK_BYTES / 3) * 4) }).strict(),
  z.object({ op: z.literal("finish"), transferId: RuntimeId, sha256: ArtifactSha256.optional() }).strict(),
  z.object({ op: z.literal("cancel"), transferId: RuntimeId }).strict(),
  z.object({ op: z.literal("metadata"), filename: ArtifactFilename }).strict(),
  z.object({ op: z.literal("read"), filename: ArtifactFilename, offset: Offset, maxBytes: Offset.max(ARTIFACT_TRANSFER_FAST_CHUNK_BYTES).min(1).optional(), sha256: ArtifactSha256.optional() }).strict(),
  z.object({ op: z.literal("list") }).strict(),
  // Deletes one published file of the session's artifacts folder. A
  // worker advertises it with ARTIFACT_DELETE_CAPABILITY; deleting a missing
  // file reports `deleted: false`.
  z.object({ op: z.literal("delete"), filename: ArtifactFilename }).strict(),
]);
export type ArtifactCommand = z.infer<typeof ArtifactCommand>;
/** The worker deletes files of a session's artifacts folder on request (`op: "delete"`). */
export const ARTIFACT_DELETE_CAPABILITY = "artifactDelete";
export const ArtifactRequest = z.object({ kind: z.literal("artifact"), userId: RuntimeId, sessionId: RuntimeId, command: ArtifactCommand }).strict();
export type ArtifactRequest = z.infer<typeof ArtifactRequest>;
export const ArtifactMetadata = z.object({ filename: ArtifactFilename, size: Offset, sha256: ArtifactSha256, modifiedAt: z.string() }).strict();
export type ArtifactMetadata = z.infer<typeof ArtifactMetadata>;
export const ArtifactReceipt = ArtifactMetadata.omit({ sha256: true }).extend({ sha256: ArtifactSha256.optional(), transferId: RuntimeId, nextOffset: Offset, state: z.enum(["partial", "completed", "cancelled"]) });
export type ArtifactReceipt = z.infer<typeof ArtifactReceipt>;
export const ArtifactChunk = ArtifactMetadata.extend({ offset: Offset, nextOffset: Offset, base64: z.string(), eof: z.boolean() });
export type ArtifactChunk = z.infer<typeof ArtifactChunk>;
export const ArtifactSourceCommand = z.object({ method: z.literal("artifactSource"), op: z.enum(["metadata", "read"]), path: z.string().min(1).max(4096), offset: Offset.optional(), maxBytes: Offset.min(1).max(ARTIFACT_TRANSFER_FAST_CHUNK_BYTES).optional(), sha256: ArtifactSha256.optional() }).strict();
