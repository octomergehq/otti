import { z } from "zod";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { ExecutorCredential } from "../runtime/protocol";

/** The relay request a remote answers: `r5d-worker start --remote`.
 * A remote holds no workspace, so its requests name no workbench. Commands:
 *
 * - `status`: its label, working directory and private root (read);
 * - `start` (an agent command, an `OperationEnvelope`) and `open` (a PTY):
 *   new work, run by its keeper in its working directory;
 * - `poll` (read), `write`, `resize`, `cancel` (controls) of a run, by
 *   `operationId` and, for controls, `actionId`;
 * - `read`, `list`, `walk`, `search`, `fileWriteResult` (reads) and
 *   `fileWrite` (a mutation): the agent's file tools, with host paths;
 * - `artifactSource` (read): bytes of a file for an upload or a copy.
 *
 * `sessionId` is the conversation the work belongs to (for a terminal a
 * person opened on the Shell page, the branch's terminal session). */
export const PersonalRemoteRequest = z
  .object({
    protocol: z.literal(1),
    userId: RuntimeId,
    sessionId: RuntimeId,
    kind: z.literal("remote"),
    command: z.record(z.string(), z.unknown()),
    credentials: z.array(ExecutorCredential).max(32).optional(),
  })
  .strict();
export type PersonalRemoteRequest = z.infer<typeof PersonalRemoteRequest>;

/** Definite refusal of anything that needs a workspace, sent to a remote. */
export const WORKER_WITHOUT_WORKSPACE = "worker_without_workspace";
/** Definite refusal of a remote request sent to a worker with a workspace. */
export const REMOTE_REQUIRED = "remote_required";
/** A run started on a remote is named `remote:<label>:<id>` to the agent, so
 * its polls and controls find the remote again without another parameter. */
export const remoteRunId = (label: string, operationId: string) => `remote:${label}:${operationId}`;
export function parseRemoteRunId(runId: unknown): { label: string; operationId: string } | null {
  const match = typeof runId === "string" ? /^remote:([A-Za-z0-9][A-Za-z0-9_.-]{0,62}):(.+)$/.exec(runId) : null;
  return match ? { label: match[1]!, operationId: match[2]! } : null;
}
