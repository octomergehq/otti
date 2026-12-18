/** Project history over Git's own protocol, an additive feature workers
 * negotiate rather than refusing older foundations: `repository.uploadPack`
 * and `repository.uploadPackResponse` serve a project repository with Git
 * protocol v2 (`git upload-pack --stateless-rpc`, filters and depth
 * allowed), and `repository.heads` answers every branch head of many
 * repositories in one read. Optional: a worker keeps the whole-repository
 * bundle path against a foundation without it, and the application does not
 * call these methods itself. */
export const STORAGE_GIT_PROTOCOL_CAPABILITY = "storage-git-protocol-v1";
/** Archive records in the workspace store: `workspace.archive`,
 * `workspace.restore`, `workspace.dropArchives`, and the readers' `archive`.
 * Optional, like the Git protocol: storage advertises it, the server's archive
 * operations check for it and refuse until storage has it, and workers never
 * use it, so no release requires a storage upgrade for it. */
export const STORAGE_WORKSPACE_ARCHIVES_CAPABILITY = "storage-workspace-archives-v1";
/** Each account's own workspace limits: every workspace write may state
 * `limits` (files and bytes, from the account's
 * `account_limits`), which storage applies, capped at its hard maxima, in
 * place of the installation's defaults (`WORKSPACE_LIMITS`). Optional: the
 * server and the relay state them only to a storage that advertises it, and
 * every account has the defaults until then, so no release requires a
 * storage upgrade for it; workers never send them. */
export const STORAGE_WORKSPACE_LIMITS_CAPABILITY = "storage-workspace-limits-v1";
/** The workspace store: the `workspace.*` methods, each account's snapshots
 * and their objects. Required (STORAGE_REQUIREMENTS) from the release that
 * moves accounts to it and runs their operations on it. */
export const STORAGE_WORKSPACE_SNAPSHOTS_CAPABILITY = "storage-workspace-snapshots-v1";
/** `repository.deleteBranches` (refs deleted, no archive refs; the next
 * consolidation drops what only they reached) and `repository.delete` (a
 * whole project store). Required from the same release as the workspace
 * store: every branch and project deletion uses them. */
export const STORAGE_PROJECT_DELETIONS_CAPABILITY = "storage-project-deletions-v1";
/** Branches by any name GitHub takes (`@ricsam/r5d-api/branch-names`):
 * `BranchName` on the shared rule in every request, a store's refs read under
 * any name Git takes as a branch (`repositoryRefs`), and its published
 * `packed-refs` in Git's byte order. Optional, like archive records: storage
 * advertises it, and the server creates a branch whose name the former,
 * narrower rule refuses only where storage does, so no release requires a
 * storage upgrade for it, and no storage without it ever receives
 * such a name. Workers never check it: only the application creates
 * branches. */
export const STORAGE_GIT_BRANCH_NAMES_CAPABILITY = "storage-git-branch-names-v1";
/** Storage semantics required by this application and worker release. */
export const STORAGE_REQUIREMENTS = {
  protocol: { min: 1, max: 1 },
  capabilities: [
    "storage-catalog-cas-v1",
    "storage-persistent-repositories-v1",
    "storage-bounded-chunks-v1",
    "storage-force-publish-v1",
    "storage-symlinks-v1",
    "storage-definite-publication-v1",
    "storage-preparation-status-v1",
    "storage-pinned-exports-v1",
    "storage-lease-readiness-v1",
    // The workspace store, and project stores' deletions.
    STORAGE_WORKSPACE_SNAPSHOTS_CAPABILITY,
    STORAGE_PROJECT_DELETIONS_CAPABILITY,
  ],
} as const;
export function storageCompatibilityErrors(hello: { protocol: number; capabilities?: readonly string[] }) {
  return [
    ...(hello.protocol < STORAGE_REQUIREMENTS.protocol.min || hello.protocol > STORAGE_REQUIREMENTS.protocol.max ? ["storage protocol"] : []),
    ...STORAGE_REQUIREMENTS.capabilities.filter(capability => !hello.capabilities?.includes(capability)),
  ];
}
