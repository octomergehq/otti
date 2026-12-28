import path from "node:path";
import { z } from "zod";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { BranchName, GitOid, StorageId } from "./storage-wire";
import type { HostExecutorClient } from "../client";
import type { OwnershipFence } from "@ricsam/r5d-api/runtime-protocol";

export const ApprovedWorkbench = z
  .object({
    id: StorageId,
    userId: RuntimeId,
    sessionId: RuntimeId,
    sharedSessionId: RuntimeId.optional(),
    repositoryId: StorageId,
    branch: BranchName,
    cwd: z.string().refine(path.isAbsolute),
    rootProfile: z.enum(["account", "project"]).default("project"),
    /** The project's slug: a linked checkout lives at projects/<slug>/<branch>. */
    slug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/).optional(),
    /** The project's identifying remote, the checkout's git `origin`. Not part
     * of the checkout's identity: a renamed repository keeps its checkout. */
    remoteUrl: z.string().max(2048).optional(),
    /** The layout before slugs, projects/<namespace>/<projectName>/<branch>.
     * Only durable manifests written before slugs carry these; the worker
     * rewrites them when it moves the checkout (`move-directory`). */
    namespace: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/).optional(),
    projectName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/).optional(),
    /** GitHub/local branch tip; canonical workspace snapshots never replace it. */
    baseCommitHash: GitOid.optional(),
  })
  .strict();
export type ApprovedWorkbench = z.input<typeof ApprovedWorkbench>;
/** Whether a project workbench is a linked checkout beneath projects/ (slug layout or the legacy one). */
export const linkedCheckoutConfig = (config: { slug?: string; namespace?: string; projectName?: string }) =>
  Boolean(config.slug || (config.namespace && config.projectName));
/** The checkout directory, relative to the workspace root, of a linked project workbench. */
export function linkedCheckoutSegments(config: { slug?: string; namespace?: string; projectName?: string; branch: string }): string[] | null {
  if (config.slug) return ["projects", config.slug, ...config.branch.split("/")];
  if (config.namespace && config.projectName) return ["projects", config.namespace, config.projectName, ...config.branch.split("/")];
  return null;
}
export const WorkspaceConfig = z
  .object({
    installationId: RuntimeId,
    root: z.string().refine(path.isAbsolute),
    workspaceRoot: z.string().refine(path.isAbsolute).optional(),
    workbenches: z.array(ApprovedWorkbench).max(100),
    dynamicWorkbenches: z.boolean().optional(),
  })
  .strict();
export type WorkspaceConfig = z.input<typeof WorkspaceConfig>;
export type ExecutorRoute = {
  client: Pick<HostExecutorClient, "start" | "poll" | "write" | "cancel"> & Partial<Pick<HostExecutorClient, "resize" | "subscribe" | "input" | "release" | "discard">>;
  workerFence: OwnershipFence;
};
/** Who a request is for. Its checkout is the one its conversation uses now, unless `workbenchId` names one: the
 * worker's own steps go over checkouts, and a conversation that used one last may have moved to another branch. */
export type WorkspaceIdentity = { userId: string; sessionId: string; workbenchId?: string };
export class WorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly rejectedBeforeAdmission = false,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}
/** A workbench's durable metadata. Its run records are separate rows of the
 * same worker-local database (`state-store.ts`), never part of this object. */
export type WorkspaceState = {
  initialized: boolean;
  head: string | null;
  /** Unchanged checkout metadata retained by automatic canonical publication. */
  publishedMetadata?: { head: string; indexHash: string };
  blocked: null | { code: string; message: string; operationId?: string; commit?: string };
  /** Inner HEAD the mirror is known to hold, for linked project checkouts. */
  mirroredHead?: string | null;
  /** Recover an interrupted metadata-only adoption without republishing a stale HEAD. */
  mirrorAdoption?: { from: string; to: string };
};
/** One admitted (or definitively rejected) shell operation, keyed by its
 * operation ID. A record without `sessionId` predates per-run sessions and
 * belongs to the workbench's own session. */
export type WorkspaceRun = {
  artifactEnvironment?: boolean;
  sessionId?: string;
  payloadHash: string;
  mutating: boolean;
  state: string;
  argv?: string[];
  cwd?: string;
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
};
