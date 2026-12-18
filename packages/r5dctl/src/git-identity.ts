/**
 * `r5dctl account git-identity get|set|reset` and `r5dctl -p <project> git-identity [get]|set|reset`: the name and
 * email commits are authored and committed with, and whether they credit the installation's co-author, for the
 * account (Settings → Git) or one project (its settings' Git identity). A project's own choice wins, else the
 * account's; the server resolves them for shells, agents and commits.
 */
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import { clientCommandName } from "@ricsam/r5d-api/client-launch";
import { R5dctlApiError, type R5dctlAccountGitIdentity, type R5dctlClient, type R5dctlGitIdentity, type R5dctlProjectDescription } from "@ricsam/r5d-api";

export type GitIdentityScope = "account" | "project";
/** `coAuthor`: on or off, or (for a project) `account`, its account's choice again. */
export type GitIdentityCommand =
  | { action: "get" }
  | { action: "set"; name?: string; email?: string; coAuthor?: "on" | "off" | "account" }
  | { action: "reset" };

export const ACCOUNT_GIT_IDENTITY_HELP_ENTRIES = [
  {
    usage: "account git-identity get",
    description:
      "Show the name and email your commits are authored and committed with in every project that doesn't choose its own (the identity you chose, else your sign-in name and verified email), and your co-author credit.",
  },
  {
    usage: "account git-identity set [--name <name>] [--email <email>] [--co-author on|off]",
    description:
      "Choose the name and email of your commits, such as a work address or a GitHub noreply address (a flag left out keeps the current value), or turn co-author credit on or off. Shells, agent commands and commits started afterwards use it.",
  },
  { usage: "account git-identity reset", description: "Commit with your sign-in name and verified email again." },
] as const;

export const PROJECT_GIT_IDENTITY_HELP_ENTRIES = [
  {
    usage: "-p <project> git-identity [get]",
    description:
      "Show the name and email a project's commits are authored and committed with, and whether they credit the co-author: the project's own choice, else your account's (account git-identity get).",
  },
  {
    usage: "-p <project> git-identity set [--name <name>] [--email <email>] [--co-author on|off|account]",
    description:
      "Give the project an identity of its own (a flag left out keeps the current value), or turn its co-author credit on or off, or back to your account's choice with --co-author account. Its shells, agent commands and commits started afterwards use it.",
  },
  {
    usage: "-p <project> git-identity reset",
    description: "Use your account's identity for the project's commits again. Its co-author choice stays: set --co-author account resets that.",
  },
] as const;

/** Notes `account git-identity --help` and `git-identity --help` add to their commands. */
export const GIT_IDENTITY_HELP_NOTES = [
  "A project's own identity wins, else the account's identity, else the sign-in name and verified email. Any valid email works, as with plain git: a git host credits a commit to whoever verified its address there.",
  "Shells and terminals that are already running keep the identity they started with; agents and the Git page use the new one from their next command or commit.",
];

const SET_FLAGS = new Set(["--name", "--email", "--co-author"]);

/** Parses `get`, `set …` or `reset`. Parser errors never repeat a value given. */
export function parseGitIdentityCommand(scope: GitIdentityScope, action: string | undefined, operands: readonly string[]): GitIdentityCommand {
  const where = scope === "account" ? "account git-identity" : "git-identity";
  if (action === "get" || action === "reset") {
    if (operands.length) throw new CliValidationError(`${where} ${action} does not accept arguments`);
    return { action };
  }
  if (action !== "set") throw new CliValidationError(`Use ${where} get, ${where} set or ${where} reset`);
  const values = new Map<string, string>();
  for (let index = 0; index < operands.length; index++) {
    const arg = operands[index]!;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    if (!SET_FLAGS.has(flag)) throw new CliValidationError(`${where} set takes --name, --email and --co-author`);
    if (values.has(flag)) throw new CliValidationError(`${flag} is given more than once`);
    const value = equals > 0 ? arg.slice(equals + 1) : operands[++index];
    if (value === undefined || (equals < 0 && value.startsWith("--"))) throw new CliValidationError(`${flag} needs a value`);
    values.set(flag, value);
  }
  if (!values.size) throw new CliValidationError(`${where} set needs --name, --email or --co-author`);
  const name = values.get("--name")?.trim();
  const email = values.get("--email")?.trim();
  // eslint-disable-next-line no-control-regex
  if (name !== undefined && (!name || name.length > 200 || /[<>\x00-\x1f\x7f]/.test(name)))
    throw new CliValidationError("--name must be 1 to 200 characters, without < or > or control characters");
  // eslint-disable-next-line no-control-regex
  if (email !== undefined && (email.length > 254 || !/^[^\s<>@\x00-\x1f\x7f]+@[^\s<>@\x00-\x1f\x7f]+\.[^\s<>@\x00-\x1f\x7f]+$/.test(email)))
    throw new CliValidationError("--email must be an email address, such as you@example.com");
  const coAuthor = values.get("--co-author");
  const choices = scope === "account" ? ["on", "off"] : ["on", "off", "account"];
  if (coAuthor !== undefined && !choices.includes(coAuthor))
    throw new CliValidationError(`--co-author takes ${scope === "account" ? "on or off" : "on, off or account"}`);
  return {
    action: "set",
    ...(name !== undefined ? { name } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(coAuthor !== undefined ? { coAuthor: coAuthor as "on" | "off" | "account" } : {}),
  };
}

const UNSUPPORTED = "This server doesn't offer Git identities yet: it runs a release from before them";
/** The command that started this CLI, `otti` or `r5dctl`, for the commands its output suggests. */
const cli = () => clientCommandName("r5dctl");

/** "Name <email>", as git writes an author. */
export const formatGitIdentity = (identity: R5dctlGitIdentity) => `${identity.name} <${identity.email}>`;

/** A request's refusal said for people: the server's own text for missing access, a refused identity, a project that
 * isn't there; otherwise the status and code alone. */
async function gitIdentityRequest<T>(request: () => Promise<T>, projectRef?: string): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof R5dctlApiError)) throw error;
    const body = (error.body ?? null) as { error?: unknown; code?: unknown } | null;
    const code = body && typeof body.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(body.code) ? body.code : undefined;
    if (code === "invalid_git_identity") throw new Error("The server refused the identity: give a name without < or > and a valid email address");
    if (error.status === 403 && code === "credential_scope_required" && typeof body?.error === "string") throw new Error(body.error);
    if (error.status === 404 && projectRef) throw new Error(`No project ${projectRef} in your account`);
    throw new Error(`Git identity request failed (HTTP ${error.status}${code ? `, ${code}` : ""})`);
  }
}

/** The account's identity in use: the one it chose, else the sign-in's. */
const accountIdentity = (view: R5dctlAccountGitIdentity) => view.custom ?? view.signIn;

function coAuthorText(enabled: boolean, coAuthor: R5dctlGitIdentity | null, whose: string): string {
  if (!coAuthor) return "Co-author credit: not offered by this server";
  return `Co-author credit: ${enabled ? "on" : "off"} (${whose})${enabled ? `, adding Co-authored-by: ${formatGitIdentity(coAuthor)}` : ""}`;
}

function accountView(view: R5dctlAccountGitIdentity) {
  const identity = accountIdentity(view);
  return { identity, source: view.custom ? "account" : view.signIn ? "sign-in" : null, custom: view.custom, signIn: view.signIn, coAuthor: view.coAuthor };
}

function renderAccount(view: R5dctlAccountGitIdentity, saved?: string): string {
  const identity = accountIdentity(view);
  const lines = saved ? [saved] : [];
  lines.push(
    identity
      ? `Author and committer: ${formatGitIdentity(identity)} (${view.custom ? "chosen in Settings → Git" : "your sign-in name and verified email"})`
      : "Author and committer: none: your account has no verified email, so choose one with --name and --email",
  );
  if (view.custom && view.signIn) lines.push(`Sign-in name and email: ${formatGitIdentity(view.signIn)} (${cli()} account git-identity reset commits with them again)`);
  lines.push(coAuthorText(view.coAuthor.enabled, view.coAuthor.identity, "your account's"));
  lines.push(`A project can choose its own: ${cli()} -p <project> git-identity`);
  return `${lines.join("\n")}\n`;
}

function projectView(project: R5dctlProjectDescription, account: R5dctlAccountGitIdentity | null) {
  const fallback = account ? accountIdentity(account) : null;
  const own = project.gitIdentity ?? null;
  const choice = project.gitCoAuthorEnabled === true ? "on" : project.gitCoAuthorEnabled === false ? "off" : "account";
  return {
    project: { id: project.id, slug: project.slug },
    identity: own ?? fallback,
    source: own ? "project" : account?.custom ? "account" : account?.signIn ? "sign-in" : null,
    own,
    account: fallback,
    coAuthor: { enabled: project.gitCoAuthorEnabled ?? account?.coAuthor.enabled ?? false, choice, identity: account?.coAuthor.identity ?? null },
  };
}

function renderProject(project: R5dctlProjectDescription, account: R5dctlAccountGitIdentity | null, saved?: string): string {
  const view = projectView(project, account);
  const lines = saved ? [saved] : [];
  lines.push(`Project: ${project.slug}`);
  lines.push(
    view.own
      ? `Author and committer: ${formatGitIdentity(view.own)} (this project's own)`
      : view.account
        ? `Author and committer: ${formatGitIdentity(view.account)} (your account's: ${cli()} account git-identity get)`
        : `Author and committer: your account's (${cli()} account git-identity get)`,
  );
  lines.push(coAuthorText(view.coAuthor.enabled, view.coAuthor.identity, view.coAuthor.choice === "account" ? "as your account" : "this project's choice"));
  return `${lines.join("\n")}\n`;
}

/** Runs a parsed command for the account, or with `projectRef` for that project. */
export async function executeGitIdentityCommand(
  client: R5dctlClient,
  command: GitIdentityCommand,
  options: { json: boolean; projectRef?: string },
): Promise<void> {
  const write = (data: unknown, human: string) => process.stdout.write(options.json ? `${JSON.stringify(data, null, 2)}\n` : human);
  const readAccount = async () => {
    const view = await gitIdentityRequest(() => client.account.gitIdentity.get());
    if (!view) throw new Error(UNSUPPORTED);
    return view;
  };

  if (!options.projectRef) {
    if (command.action === "get") {
      const view = await readAccount();
      write(accountView(view), renderAccount(view));
      return;
    }
    let identity: R5dctlGitIdentity | null | undefined;
    let coAuthor: boolean | undefined;
    if (command.action === "reset") identity = null;
    else {
      const current = await readAccount();
      if (command.name !== undefined || command.email !== undefined) {
        const base = accountIdentity(current);
        const name = command.name ?? base?.name, email = command.email ?? base?.email;
        if (!name || !email) throw new CliValidationError("Give both --name and --email: your account has no identity to keep the other from");
        identity = { name, email };
      }
      if (command.coAuthor !== undefined) {
        if (!current.coAuthor.identity) throw new CliValidationError("This server offers no co-author credit");
        coAuthor = command.coAuthor === "on";
      }
    }
    const view = await gitIdentityRequest(() => client.account.gitIdentity.set({ ...(identity !== undefined ? { identity } : {}), ...(coAuthor !== undefined ? { coAuthor } : {}) }));
    if (!view) throw new Error(UNSUPPORTED);
    write(
      { saved: true, ...accountView(view) },
      renderAccount(view, `Saved. Shells, agent commands and commits started from now on use it, in every project that doesn't choose its own.`),
    );
    return;
  }

  const projectRef = options.projectRef;
  const project = await gitIdentityRequest(() => client.projects.describe(projectRef), projectRef);
  if (project.gitIdentity === undefined) throw new Error(UNSUPPORTED);
  const account = await readAccount();
  if (command.action === "get") {
    write(projectView(project, account), renderProject(project, account));
    return;
  }
  const change: { gitIdentity?: R5dctlGitIdentity | null; gitCoAuthorEnabled?: boolean | null } = {};
  if (command.action === "reset") change.gitIdentity = null;
  else {
    if (command.name !== undefined || command.email !== undefined) {
      const base = project.gitIdentity ?? accountIdentity(account);
      const name = command.name ?? base?.name, email = command.email ?? base?.email;
      if (!name || !email) throw new CliValidationError("Give both --name and --email: there is no identity to keep the other from");
      change.gitIdentity = { name, email };
    }
    if (command.coAuthor !== undefined) {
      if (command.coAuthor !== "account" && !account.coAuthor.identity) throw new CliValidationError("This server offers no co-author credit");
      change.gitCoAuthorEnabled = command.coAuthor === "account" ? null : command.coAuthor === "on";
    }
  }
  const updated = await gitIdentityRequest(() => client.projects.update(project.id, change), projectRef);
  if (updated.gitIdentity === undefined) throw new Error(UNSUPPORTED);
  write(
    { saved: true, ...projectView(updated, account) },
    renderProject(updated, account, `Saved. ${updated.slug}'s shells, agent commands and commits started from now on use it.`),
  );
}
