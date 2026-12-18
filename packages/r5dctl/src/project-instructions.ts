/**
 * `r5dctl -p <project> instructions [get]|set|delete`: a project's private AGENTS.md, which every conversation
 * in the project receives beside the account's and the repository's AGENTS.md. It is a file of the account workspace
 * outside every checkout (`$OTTI_ROOT/project-instructions/<project ID>/AGENTS.md`), never committed: what the
 * project's agents need but its repository must not hold. Private from the repository, not secret. The account's
 * AGENTS.md is `account instructions`; both are saved the same way, with conflict checks and no worker.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import { clientCommandName } from "@ricsam/r5d-api/client-launch";
import { R5dctlApiError, R5dctlProjectInstructionsError, type R5dctlClient } from "@ricsam/r5d-api";

/** Where `set` reads the file's new content: a file, or stdin. */
type InstructionsSource = { kind: "file"; path: string } | { kind: "stdin" };
export type ProjectInstructionsCommand = { action: "get" } | { action: "set"; source: InstructionsSource } | { action: "delete" };

/** The most a save writes, and the most of it a system prompt holds: 32 KiB of UTF-8. The server checks it too. */
const PRIVATE_INSTRUCTIONS_BYTES = 32 * 1024;

export const PROJECT_INSTRUCTIONS_HELP_ENTRIES = [
  {
    usage: "-p <project> instructions [get]",
    description:
      "Write the project's private AGENTS.md exactly to stdout, nothing when there is none; --json prints its path, content, updatedAt and exists (false when there is no file). Every conversation in the project receives it, on every branch, beside the account's and the repository's AGENTS.md.",
  },
  {
    usage: "-p <project> instructions set (--file <path>|--stdin)",
    description:
      "Replace the project's private AGENTS.md with conflict checks, at most 32 KiB of UTF-8; no online worker needed. Empty input saves an empty file, which gives agents nothing: instructions delete removes the file.",
  },
  {
    usage: "-p <project> instructions delete",
    description: "Delete the project's private AGENTS.md; like set, it deletes only the version it read and keeps one saved since. Succeeds when there is none; no online worker needed.",
  },
] as const;

/** Notes `instructions --help` adds to its commands. */
export const PROJECT_INSTRUCTIONS_HELP_NOTES = [
  "A project's private AGENTS.md holds what its agents need but its repository must not hold, such as where its private deployment material lives. It is a file of your workspace outside every checkout, $OTTI_ROOT/project-instructions/<project ID>/AGENTS.md, so it is never committed, stays put when the project is renamed and is deleted with the project.",
  "It is private from the repository, not secret: it is part of the system prompt, which teammates reading a shared conversation see. Keep secrets in environment variables and name them in it.",
  "Edits reach every conversation in the project at its next model request. Files and stdin are read only when explicitly selected, and input is saved exactly as given.",
];

/** Parses `get`, `set …` or `delete`. Parser errors never repeat a value given. */
export function parseProjectInstructionsCommand(action: string | undefined, operands: readonly string[]): ProjectInstructionsCommand {
  if (action === undefined || action === "get" || action === "delete") {
    if (operands.length) throw new CliValidationError(`instructions ${action ?? "get"} does not accept arguments`);
    return { action: action ?? "get" };
  }
  if (action !== "set") throw new CliValidationError("Use instructions get, instructions set (--file <path>|--stdin) or instructions delete");
  let source: InstructionsSource | undefined;
  for (let index = 0; index < operands.length; index++) {
    const arg = operands[index]!;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    if (flag !== "--file" && flag !== "--stdin") throw new CliValidationError("instructions set takes --file <path> or --stdin");
    if (source) throw new CliValidationError("Give exactly one of --file or --stdin");
    if (flag === "--stdin") {
      if (equals > 0) throw new CliValidationError("--stdin does not accept a value");
      source = { kind: "stdin" };
      continue;
    }
    const value = equals > 0 ? arg.slice(equals + 1) : operands[++index];
    if (!value || (equals < 0 && value.startsWith("--"))) throw new CliValidationError("Missing path for --file");
    source = { kind: "file", path: value };
  }
  if (!source) throw new CliValidationError("instructions set requires exactly one of --file or --stdin");
  return { action: "set", source };
}

/** The input of `set`, exactly as given: UTF-8, never changed. */
function readSource(source: InstructionsSource): string {
  try {
    const location = source.kind === "stdin" ? 0 : source.path.startsWith("~/") ? path.join(os.homedir(), source.path.slice(2)) : source.path;
    // Fatal decoding rejects malformed input instead of silently changing its bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(location));
  } catch {
    throw new Error(source.kind === "stdin" ? "Could not read UTF-8 input from stdin" : "Could not read the input file as UTF-8");
  }
}

/** A request's refusal said for people, never repeating what was submitted: the server's own text for missing access,
 * a project that isn't there, the size bound; otherwise the status and code alone. */
async function instructionsRequest<T>(request: () => Promise<T>, projectRef: string): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof R5dctlProjectInstructionsError || !(error instanceof R5dctlApiError)) throw error;
    const body = (error.body ?? null) as { error?: unknown; code?: unknown } | null;
    const code = body && typeof body.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(body.code) ? body.code : undefined;
    if (error.status === 403 && code === "credential_scope_required" && typeof body?.error === "string") throw new Error(body.error);
    if (error.status === 404 && (code === "project_not_found" || !code)) throw new Error(`No project ${projectRef} in your account`);
    if (code === "private_instructions_too_large") throw new Error(`A project's private AGENTS.md holds at most 32 KiB (${PRIVATE_INSTRUCTIONS_BYTES.toLocaleString("en-US")} bytes of UTF-8); nothing was saved`);
    if (code === "project_deleting") throw new Error(`Project ${projectRef} is being deleted, and its private AGENTS.md with it; nothing was saved`);
    throw new Error(`Project instructions request failed (HTTP ${error.status}${code ? `, ${code}` : ""})`);
  }
}

/** Runs a parsed command for project `projectRef` (its slug or ID). */
export async function executeProjectInstructionsCommand(client: R5dctlClient, command: ProjectInstructionsCommand, options: { json: boolean; projectRef: string }): Promise<void> {
  const write = (data: unknown, human: string) => process.stdout.write(options.json ? `${JSON.stringify(data, null, 2)}\n` : human);
  const { projectRef } = options;
  // The project's ID names its file; its slug names it for people.
  const project = await instructionsRequest(() => client.projects.describe(projectRef), projectRef);
  const where = { project: { id: project.id, slug: project.slug }, path: `$OTTI_ROOT/project-instructions/${project.id}/AGENTS.md` };
  if (command.action === "get") {
    const result = await instructionsRequest(() => client.projects.instructions.get(project.id), projectRef);
    write({ ...where, content: result.content, updatedAt: result.updatedAt, exists: result.exists }, result.content);
    return;
  }
  if (command.action === "delete") {
    const result = await instructionsRequest(() => client.projects.instructions.delete(project.id), projectRef);
    write(
      { success: true, ...where, deleted: result.deleted },
      result.deleted
        ? `The private AGENTS.md of ${project.slug} is deleted. Its agents receive no private instructions from their next model request.\n`
        : `${project.slug} has no private AGENTS.md; nothing was deleted.\n`,
    );
    return;
  }
  const content = readSource(command.source);
  if (new TextEncoder().encode(content).length > PRIVATE_INSTRUCTIONS_BYTES)
    throw new CliValidationError(`A project's private AGENTS.md holds at most 32 KiB (${PRIVATE_INSTRUCTIONS_BYTES.toLocaleString("en-US")} bytes of UTF-8); nothing was saved`);
  const result = await instructionsRequest(() => client.projects.instructions.set(project.id, content), projectRef);
  write(
    { success: true, ...where, updatedAt: result.updatedAt },
    `The private AGENTS.md of ${project.slug} is saved (${where.path}). Every conversation in the project receives it from its next model request.\n` +
      (content.trim() ? "" : `It holds no instructions, so agents receive nothing from it: ${clientCommandName("r5dctl")} -p ${project.slug} instructions delete removes it.\n`),
  );
}
