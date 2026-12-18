import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { canonicalJson, RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { ApprovedWorkbench, WorkspaceError, type WorkspaceState } from "./contracts";
import { readRegular, sha256 } from "./files";
import { WorkspaceRunRecord, WorkspaceStateRecord, type ConversionEvidence, type WorkspaceStateStore } from "./state-store";

/**
 * Conversion of the former JSON state files into the workspace database.
 *
 * Before the database, every workbench kept `state/<id>/state.json` (its
 * metadata and every run record ever admitted) and a dynamic workbench also
 * its approved descriptor in `state/<id>/workbench.json`. A root is
 * converted the first time a release with the database opens it, one file
 * set per transaction:
 *
 * 1. The original bytes are read and validated strictly. Anything this release
 *    cannot represent exactly is refused, never guessed at.
 * 2. One transaction inserts the metadata, the descriptor and every run record
 *    under its original operation ID, reads them back, requires the canonical
 *    JSON of the read-back to equal that of the original, and records the
 *    evidence (source hashes, record count, content hash, where the original
 *    is retained). Nothing is executed or polled: operation IDs still point
 *    to the untouched native executor and relay receipt databases.
 * 3. Only after that commit are the originals renamed beside themselves as
 *    `*.pre-sqlite.json`. They are retained unchanged; no release reads them
 *    again, and a release from before the database fails closed on the
 *    missing `state.json` instead of acting on stale state.
 *
 * An interruption before the commit leaves the originals authoritative and
 * the conversion simply runs again. An interruption after it leaves an
 * original beside a committed record; the next open retires it only if its
 * bytes are exactly those the evidence recorded, and otherwise refuses to
 * choose between them.
 */
const LEGACY_STATE_MAX_BYTES = 256 * 1024 * 1024;
const LEGACY_MANIFEST_MAX_BYTES = 128 * 1024;

export const LegacyWorkspaceStateFile = z.object({ ...WorkspaceStateRecord.shape, runs: z.record(RuntimeId, WorkspaceRunRecord) }).strict();

/** `state.json` is retained as `state.pre-sqlite.json`, and so on. */
export const retainedName = (file: string) => file.replace(/\.json$/, ".pre-sqlite.json");

type Retained = { original: string; retained: string; digest: (evidence: ConversionEvidence) => string | null };

function refuse(message: string): never {
  throw new WorkspaceError("invalid_state", message);
}
async function exists(file: string) {
  return fs.lstat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}
async function readOptional(file: string, limit: number) {
  return readRegular(file, limit).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
function parseJson(bytes: Buffer, label: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    refuse(`${label} is not valid JSON; preserve it for review`);
  }
}
async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Renames converted originals aside once the database holds them. Only the
 * exact bytes the conversion evidence recorded are retired: anything else
 * beside a committed record is an ambiguity for review, not a choice to make. */
async function retireConverted(store: WorkspaceStateStore, root: string, source: string, files: Retained[]) {
  let renamed = false;
  for (const file of files) {
    const bytes = await readOptional(file.original, LEGACY_STATE_MAX_BYTES);
    if (!bytes) continue;
    const label = path.relative(root, file.original);
    const evidence = store.conversion(source);
    const digest = evidence ? file.digest(evidence) : null;
    if (!digest || sha256(bytes) !== digest)
      refuse(`${label} differs from the state held by the workspace database; preserve both for review`);
    const retained = await readOptional(file.retained, LEGACY_STATE_MAX_BYTES);
    if (retained && !retained.equals(bytes)) refuse(`${path.relative(root, file.retained)} differs from ${label}; preserve both for review`);
    // An identical copy is already retained; the duplicate original goes.
    if (retained) await fs.unlink(file.original);
    else await fs.rename(file.original, file.retained);
    renamed = true;
  }
  if (renamed) await syncDirectory(path.dirname(files[0]!.original));
}

/**
 * The database record of a workbench, after completing whatever conversion
 * its directory still holds. Null when neither the database nor a legacy
 * `state.json` knows the workbench. A dynamic workbench's descriptor is
 * checked by `validateManifest` before anything is written.
 */
export async function resolveWorkbenchRecord(
  store: WorkspaceStateStore,
  root: string,
  id: string,
  options: { dynamic: boolean; validateManifest?: (manifest: ReturnType<typeof ApprovedWorkbench.parse>) => void },
): Promise<{ manifest: unknown; state: WorkspaceState } | null> {
  const directory = path.join(root, "state", id);
  const state = path.join(directory, "state.json"),
    manifest = path.join(directory, "workbench.json");
  const source = path.relative(root, state);
  const files: Retained[] = [
    { original: state, retained: retainedName(state), digest: (evidence) => evidence.sourceSha256 },
    ...(options.dynamic ? [{ original: manifest, retained: retainedName(manifest), digest: (evidence: ConversionEvidence) => evidence.manifestSha256 }] : []),
  ];
  const existing = store.workbench(id);
  if (existing) {
    await retireConverted(store, root, source, files);
    return existing;
  }
  const stateBytes = await readOptional(state, LEGACY_STATE_MAX_BYTES);
  if (!stateBytes) {
    if (await exists(retainedName(state)))
      refuse(`${path.relative(root, retainedName(state))} was converted, but the workspace database has no record of it; restore the database before maintenance`);
    return null;
  }
  const original = parseJson(stateBytes, source);
  const legacy = LegacyWorkspaceStateFile.safeParse(original);
  if (!legacy.success) refuse(`${source} is not a workspace state this release can convert exactly; preserve it for review`);
  let manifestBytes: Buffer | null = null,
    descriptor: unknown = null;
  if (options.dynamic) {
    manifestBytes = await readOptional(manifest, LEGACY_MANIFEST_MAX_BYTES);
    if (!manifestBytes) refuse(`${source} has no workbench descriptor; an interrupted registration needs review`);
    descriptor = parseJson(manifestBytes, path.relative(root, manifest));
    const approved = ApprovedWorkbench.safeParse(descriptor);
    if (!approved.success || approved.data.id !== id) throw new WorkspaceError("wrong_binding", "Invalid durable dynamic workbench");
    options.validateManifest?.(approved.data);
  }
  const { runs, ...metadata } = legacy.data;
  const content = canonicalJson(original);
  const operationIds = Object.keys((original as { runs: Record<string, unknown> }).runs);
  store.transaction((tx) => {
    if (store.workbench(id)) refuse(`Workbench ${id} is already registered in the workspace database`);
    tx.insertWorkbench(id, descriptor, metadata);
    for (const operationId of operationIds) tx.insertRun(id, operationId, runs[operationId]!);
    // Validation before the database becomes authoritative: what the rows
    // hold must be exactly what the file held, record for record.
    const stored = store.workbench(id)!;
    if (canonicalJson({ ...stored.state, runs: store.runs(id) }) !== content || store.runCount(id) !== operationIds.length)
      refuse(`${source} did not convert exactly; it remains authoritative`);
    if (options.dynamic && canonicalJson(stored.manifest) !== canonicalJson(descriptor))
      refuse(`${path.relative(root, manifest)} did not convert exactly; it remains authoritative`);
    tx.recordConversion({
      source,
      kind: "workbench",
      workbenchId: id,
      sourceSha256: sha256(stateBytes),
      sourceBytes: stateBytes.length,
      manifestSource: options.dynamic ? path.relative(root, manifest) : null,
      manifestSha256: manifestBytes ? sha256(manifestBytes) : null,
      runs: operationIds.length,
      contentSha256: sha256(content),
      retainedAs: path.relative(root, retainedName(state)),
      manifestRetainedAs: options.dynamic ? path.relative(root, retainedName(manifest)) : null,
      convertedAt: new Date().toISOString(),
    });
  });
  await retireConverted(store, root, source, files);
  return store.workbench(id);
}
