import { z } from "zod";

/** A Git author and committer: the account's or a project's, as its owner chose it, never one inferred from a
 * repository's history. */
export const GitIdentity = z.object({
  name: z.string().trim().min(1).max(200).regex(/^[^<>\x00-\x1f\x7f]+$/),
  email: z.string().email().max(254).regex(/^[^<>\s\x00-\x1f\x7f]+$/),
}).strict();
export type GitIdentity = z.infer<typeof GitIdentity>;

/** A project's own author and committer and co-author (null: none), which the
 * server's grant names for each project whose settings choose either; every
 * other project uses the grant's `gitIdentity` and `gitCoAuthor`. */
export const ProjectGitAttribution = z.object({ identity: GitIdentity, coAuthor: GitIdentity.nullable() }).strict();
export type ProjectGitAttribution = z.infer<typeof ProjectGitAttribution>;
