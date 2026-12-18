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

export function gitIdentityEnvironment(identity: GitIdentity): Record<string, string> {
  const { name, email } = GitIdentity.parse(identity);
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/** Only the final trailer paragraph is attribution; a quoted body line is not. */
export function appendGitCoAuthor(message: string, coAuthor: GitIdentity | null): string {
  if (!coAuthor) return message;
  const { name, email } = GitIdentity.parse(coAuthor);
  const trailer = `Co-authored-by: ${name} <${email}>`;
  const trimmed = message.trimEnd();
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n/);
  const tail = paragraphs.at(-1)!;
  const hasTrailers = paragraphs.length > 1 && tail.split(/\r?\n/).every(line => /^[A-Za-z][A-Za-z0-9-]*:\s+\S/.test(line) || /^[ \t]+\S/.test(line));
  if (hasTrailers && tail.split(/\r?\n/).some(line => line.trim().toLowerCase() === trailer.toLowerCase())) return message;
  return `${trimmed}${hasTrailers ? "\n" : "\n\n"}${trailer}\n`;
}
