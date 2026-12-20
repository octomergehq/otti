/**
 * `r5dctl queue`: an account's work queues. A queue is a named shared resource, such as a deployment or a machine,
 * that one job at a time holds. A job is a turn: it wakes a session with an optional message (`queue add`, for the
 * acting session or one that `-s` names), or starts a session from a prompt (`session start --queue`). The job in
 * progress holds the queue until someone marks it done (`queue done`), which hands the queue to the next job at
 * once; nothing else moves a queue. A job's lease (`--ttl`) only tells: when it runs out, the session holding the
 * queue and whoever added the job are told, and the queue stays held.
 */
import { randomUUID } from "node:crypto";
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import { clientCommandName } from "@ricsam/r5d-api/client-launch";
import { AGENT_MESSAGE_KINDS, isAgentMessageKind, type AgentMessageKind } from "@ricsam/r5d-api/message-kind";
import type { R5dctlClient, R5dctlQueue, R5dctlQueueActor, R5dctlQueueJob, R5dctlQueuePlacement } from "@ricsam/r5d-api";

/** A message's text as the command line gives it: its words, `-` for stdin, or a file. */
export type QueueMessageSource = { kind: "text"; text: string } | { kind: "stdin" } | { kind: "file"; path: string };

export type QueueCommand =
  | { action: "list"; queue?: string; finished?: number }
  | { action: "show"; queue: string; number: number }
  | { action: "create"; name: string; note?: string; ttlSeconds?: number }
  | { action: "set"; name: string; note?: string | null; ttlSeconds?: number }
  | { action: "delete"; name: string }
  | {
      action: "add";
      queue: string;
      sessionId: string;
      note: string;
      ttlSeconds?: number;
      placement?: R5dctlQueuePlacement;
      messageKind?: AgentMessageKind;
      message?: QueueMessageSource;
      requestId?: string;
    }
  | { action: "done"; queue: string; number: number; note?: string }
  | { action: "renew"; queue: string; number: number; ttlSeconds?: number }
  | { action: "move"; queue: string; number: number; placement: R5dctlQueuePlacement }
  | { action: "remove"; queue: string; number: number; reason?: string };

const QUEUE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const JOB_REF = /^([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)#([1-9][0-9]{0,9})$/;
const DURATION = /^(\d+)(s|m|h)?$/;

export const QUEUE_HELP_ENTRIES = [
  {
    usage: "[--json] queue list [<queue>] [--finished <n>]",
    description:
      "List the account's work queues, or one: the job in progress with the session holding the queue and its lease, the waiting jobs in order, each with what it does and why it can't start now if it can't, and the latest finished jobs (5 unless --finished names how many, at most 100).",
  },
  {
    usage: "[--json] queue show <queue>#<n>",
    description: "Show one job, such as release#12: what it wakes or starts, its message or prompt, its state and lease, and its history (who added, moved, renewed or marked it done, and when).",
  },
  {
    usage: "[--json] queue create <queue> [--note <text>] [--ttl <duration>]",
    description:
      "Create a work queue: a shared resource one job at a time holds, such as a deployment or a machine. Its name is 1 to 40 lowercase letters, digits and hyphens. --note says what it is for; --ttl is a new job's lease (60m unless given), from 1 minute to 24 hours.",
  },
  {
    usage: "[--json] queue set <queue> [--note <text>|--no-note] [--ttl <duration>]",
    description: "Change a queue's note, or the lease of the jobs added to it from now.",
  },
  {
    usage: "[--json] queue delete <queue>",
    description: "Delete a queue that no job waits in or holds, with its finished jobs. A queue created again under its name keeps numbering its jobs where it stopped, so a job's reference is never reused.",
  },
  {
    usage:
      "[--json] [-s <session-id>] queue add <queue> --note <text> [--ttl <duration>] [--to-front|--ahead-of <job>|--behind <job>] [--kind <kind>] [--request-id <uuid>] [\"<message>\"|-|--prompt-file <path>]",
    description:
      "For orchestrating several big tasks that share one thing or must follow each other (see queue --help), not for the steps of one task. Add a job that wakes a session when it's the job's turn: the acting session (-s, else OTTI_SESSION_ID: an agent shell's own session), with the optional message, which it reads at its turn (--kind says what it asks: direction, question, answer, report or notification). When the queue is free, the job is in progress at once: for the acting session's own job, this answer is its turn. Otherwise it waits at the back of the line, or where --to-front, --ahead-of or --behind put it, and its session is woken (wake reason queue_turn) when the job before it is marked done: an agent ends its turn or calls wait meanwhile. To add a job that starts a new session, use session start --queue. --request-id makes a retry add nothing twice.",
  },
  {
    usage: "[--json] queue done <job> [--note <text>]",
    description:
      "Mark the job in progress done: the only way a job ends. It hands the queue at once to the next waiting job whose session can take work: that session is woken, or the session the job starts is started. The holding session runs it when its work is done; anyone in the account may, for one that can't, and the holder and whoever added the job are told. --note says how it went. Marking a done job done again changes nothing.",
  },
  {
    usage: "[--json] queue renew <job> [--ttl <duration>]",
    description: "Restart the lease of the job in progress from now: its --ttl, else the job's own lease. A lease that runs out ends nothing: the holder and whoever added the job are told once, and the queue stays held.",
  },
  {
    usage: "[--json] queue move <job> --to-front|--to-back|--ahead-of <job>|--behind <job>",
    description: "Move a waiting job in line. A job names another of the same queue as release#13, or by its number alone.",
  },
  {
    usage: "[--json] queue remove <job> [--reason <text>]",
    description: "Take a waiting job out of its queue: it won't get its turn. Whoever added it is told, with the reason, when it wasn't them. A job in progress ends when it is marked done instead.",
  },
] as const;

/** Notes `queue --help` adds to its commands. */
export const QUEUE_HELP_NOTES = [
  "What it's for: orchestrating several big tasks, across sessions, that compete for one shared thing (such as a deployment or a",
  "machine) or must follow each other. It is not for ordinary sequencing within one task: there, do the next step yourself, wait for",
  "your own command or subagent, or message the other session directly with session prompt. Nothing uses a queue by itself.",
  "A work queue holds jobs in order. One job at a time is in progress, and its session holds the queue until someone marks the job done; that",
  "hands the queue at once to the next waiting job whose session can take work. A job whose session is stopped or archived, or whose worker",
  "is offline, keeps its place, and the jobs behind it go first meanwhile. Nothing else moves a queue: no timer, lease or outcome.",
  "A job is named <queue>#<number>, such as release#12, and a number is never reused. In a shell command, quote it if your shell gives # a",
  "meaning ('release#12').",
  "A job's turn wakes its session with a notice (wake reason queue_turn) that names the job, its lease and the message, or starts its",
  "session from the prompt of session start --queue, with the same note after the prompt in its first message. Durations are whole",
  "seconds or 90s, 30m or 2h.",
  "Anyone in the account, a person or an agent, may add, move, remove and mark jobs done; each job's history records who did what.",
];

/** `--ttl` and the like: whole seconds, or with s, m or h; 1 second to 24 hours (the server counts less than a minute as one). */
export function parseQueueDuration(value: string, flag = "--ttl"): number {
  const match = DURATION.exec(value.trim());
  if (!match) throw new CliValidationError(`Invalid ${flag}. Expected whole seconds (3600) or a duration such as 90s, 30m or 2h`);
  const amount = Number(match[1]);
  const seconds = match[2] === "h" ? amount * 3600 : match[2] === "m" ? amount * 60 : amount;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86_400) throw new CliValidationError(`Invalid ${flag}. Use a duration between 1 minute and 24 hours`);
  return seconds;
}

function requireQueueName(value: string | undefined, command: string): string {
  const name = value?.trim();
  if (!name) throw new CliValidationError(`Name the queue: ${command}`);
  if (!QUEUE_NAME.test(name)) throw new CliValidationError(`Invalid queue name ${JSON.stringify(name)}: 1 to 40 lowercase letters, digits and hyphens, starting and ending with a letter or digit`);
  return name;
}

/** A job reference: `<queue>#<number>`. */
export function parseQueueJobRef(value: string | undefined, what = "the job"): { queue: string; number: number } {
  const match = JOB_REF.exec(value?.trim() ?? "");
  if (!match) throw new CliValidationError(`Name ${what} as <queue>#<number>, such as release#12 (in a shell command, quote it if your shell gives # a meaning)`);
  return { queue: match[1]!, number: Number(match[2]) };
}

/** Another job of `queue` that a placement names: `release#13`, or `13` alone. */
function placementJob(value: string, queue: string | undefined, flag: string): number {
  const text = value.trim();
  if (/^[1-9][0-9]{0,9}$/.test(text)) return Number(text);
  const ref = parseQueueJobRef(text, `the job ${flag} names`);
  if (queue && ref.queue !== queue) throw new CliValidationError(`${flag} names ${text}, a job of another queue: a job moves only within its own queue`);
  return ref.number;
}

/** The placement flags of `queue add`, `queue move` and `session start --queue`: at most one. */
export function parseQueuePlacement(values: ReadonlyMap<string, string>, booleans: ReadonlySet<string>, queue: string | undefined, allowBack = false): R5dctlQueuePlacement | undefined {
  const given = [
    ...(booleans.has("--to-front") ? ["--to-front"] : []),
    ...(allowBack && booleans.has("--to-back") ? ["--to-back"] : []),
    ...(values.has("--ahead-of") ? ["--ahead-of"] : []),
    ...(values.has("--behind") ? ["--behind"] : []),
  ];
  if (given.length > 1) throw new CliValidationError(`Use one of ${given.join(", ")}`);
  if (booleans.has("--to-front")) return { at: "front" };
  if (allowBack && booleans.has("--to-back")) return { at: "back" };
  if (values.has("--ahead-of")) return { at: "ahead", job: placementJob(values.get("--ahead-of")!, queue, "--ahead-of") };
  if (values.has("--behind")) return { at: "behind", job: placementJob(values.get("--behind")!, queue, "--behind") };
  return undefined;
}

type Parsed = { positionals: string[]; values: Map<string, string>; booleans: Set<string> };
/** The operands of a queue command: value flags (`--flag value` or `--flag=value`), boolean flags and positionals;
 * `-` alone is an operand (stdin), and `--` ends the flags. */
function parseOperands(args: readonly string[], valueFlags: readonly string[], booleanFlags: readonly string[], command: string): Parsed {
  const parsed: Parsed = { positionals: [], values: new Map(), booleans: new Set() };
  let flags = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (flags && arg === "--") {
      flags = false;
      continue;
    }
    if (flags && booleanFlags.includes(arg)) {
      if (parsed.booleans.has(arg)) throw new CliValidationError(`${arg} may only be given once`);
      parsed.booleans.add(arg);
      continue;
    }
    const inline = flags ? valueFlags.find((flag) => arg.startsWith(`${flag}=`)) : undefined;
    if (flags && (inline || valueFlags.includes(arg))) {
      const flag = inline ?? arg;
      if (parsed.values.has(flag)) throw new CliValidationError(`${flag} may only be given once`);
      const value = inline ? arg.slice(flag.length + 1) : args[++index];
      if (value === undefined || (!inline && value.startsWith("--") && value !== "-")) throw new CliValidationError(`Missing value for ${flag}`);
      parsed.values.set(flag, value);
      continue;
    }
    if (flags && arg.startsWith("-") && arg !== "-") throw new CliValidationError(`Unknown ${command} flag: ${arg}`);
    parsed.positionals.push(arg);
  }
  return parsed;
}
function oneLine(value: string | undefined, flag: string, max: number): string {
  const text = (value ?? "").trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text) || text.length > max) throw new CliValidationError(`${flag} takes one line of text, at most ${max} characters`);
  return text;
}
function noOperands(parsed: Parsed, command: string) {
  if (parsed.positionals.length) throw new CliValidationError(`Unexpected ${command} argument: ${parsed.positionals[0]}`);
}

/**
 * Parses `queue <action> ...`. `session` is the acting session of `queue add` (-s, else OTTI_SESSION_ID); -p and -b
 * name nothing here.
 */
export function parseQueueCommand(args: readonly string[], options: { session?: string; project?: string; branch?: string }, env: Record<string, string | undefined> = process.env): QueueCommand {
  const [action, ...rest] = args;
  if (options.project || options.branch) throw new CliValidationError("queue takes no -p or -b: queues belong to the account. A job that starts a session in a project is added with session start --queue");
  if (options.session && action !== "add") throw new CliValidationError("-s names the session a queue add job wakes; the other queue commands take no -s");
  switch (action) {
    case "list": {
      const parsed = parseOperands(rest, ["--finished"], [], "queue list");
      if (parsed.positionals.length > 1) throw new CliValidationError(`Unexpected queue list argument: ${parsed.positionals[1]}`);
      const finishedValue = parsed.values.get("--finished");
      const finished = finishedValue === undefined ? undefined : Number(finishedValue);
      if (finished !== undefined && (!Number.isSafeInteger(finished) || finished < 0 || finished > 100)) throw new CliValidationError("--finished takes a count from 0 to 100");
      return { action, ...(parsed.positionals[0] ? { queue: requireQueueName(parsed.positionals[0], "queue list [<queue>]") } : {}), ...(finished !== undefined ? { finished } : {}) };
    }
    case "show": {
      const parsed = parseOperands(rest, [], [], "queue show");
      if (parsed.positionals.length !== 1) throw new CliValidationError("Use queue show <queue>#<number>, such as queue show release#12");
      return { action, ...parseQueueJobRef(parsed.positionals[0]) };
    }
    case "create":
    case "set": {
      const parsed = parseOperands(rest, ["--note", "--ttl"], action === "set" ? ["--no-note"] : [], `queue ${action}`);
      if (parsed.positionals.length !== 1) throw new CliValidationError(`Use queue ${action} <queue> [--note <text>] [--ttl <duration>]`);
      const name = requireQueueName(parsed.positionals[0], `queue ${action} <queue>`);
      if (parsed.values.has("--note") && parsed.booleans.has("--no-note")) throw new CliValidationError("Use --note or --no-note, not both");
      const note = parsed.values.has("--note") ? oneLine(parsed.values.get("--note"), "--note", 300) : undefined;
      const ttlSeconds = parsed.values.has("--ttl") ? parseQueueDuration(parsed.values.get("--ttl")!) : undefined;
      if (action === "set") {
        if (note === undefined && ttlSeconds === undefined && !parsed.booleans.has("--no-note")) throw new CliValidationError("queue set changes --note, --no-note or --ttl: name at least one");
        return { action, name, ...(parsed.booleans.has("--no-note") ? { note: null } : note !== undefined ? { note } : {}), ...(ttlSeconds !== undefined ? { ttlSeconds } : {}) };
      }
      return { action, name, ...(note !== undefined ? { note } : {}), ...(ttlSeconds !== undefined ? { ttlSeconds } : {}) };
    }
    case "delete": {
      const parsed = parseOperands(rest, [], [], "queue delete");
      if (parsed.positionals.length !== 1) throw new CliValidationError("Use queue delete <queue>");
      return { action, name: requireQueueName(parsed.positionals[0], "queue delete <queue>") };
    }
    case "add": {
      const parsed = parseOperands(rest, ["--note", "--ttl", "--ahead-of", "--behind", "--kind", "--request-id", "--prompt-file"], ["--to-front"], "queue add");
      const [queueWord, ...words] = parsed.positionals;
      const queue = requireQueueName(queueWord, "queue add <queue> --note <text>");
      const sessionId = options.session?.trim() || env.OTTI_SESSION_ID?.trim();
      if (!sessionId) throw new CliValidationError("Name the session the job wakes with -s <session-id>; an agent shell adds its own session (OTTI_SESSION_ID)");
      if (!parsed.values.has("--note")) throw new CliValidationError("queue add needs --note: one line saying what the job is, for whoever reads the queue");
      const note = oneLine(parsed.values.get("--note"), "--note", 300);
      const promptFile = parsed.values.get("--prompt-file");
      if (promptFile !== undefined && words.length) throw new CliValidationError("Give the message once: as an argument, as - for stdin, or with --prompt-file <path>");
      const message: QueueMessageSource | undefined = promptFile !== undefined
        ? (promptFile === "-" ? { kind: "stdin" } : { kind: "file", path: promptFile })
        : words.length === 1 && words[0] === "-" ? { kind: "stdin" }
          : words.join(" ").trim() ? { kind: "text", text: words.join(" ").trim() } : undefined;
      const kind = parsed.values.get("--kind");
      if (kind !== undefined && !isAgentMessageKind(kind)) throw new CliValidationError(`--kind takes ${AGENT_MESSAGE_KINDS.join(", ")}`);
      if (kind !== undefined && !message) throw new CliValidationError("--kind says what the job's message asks of its session: give the message too");
      const requestId = parsed.values.get("--request-id")?.trim();
      if (requestId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) throw new CliValidationError("--request-id must be a UUID");
      const placement = parseQueuePlacement(parsed.values, parsed.booleans, queue);
      return {
        action, queue, sessionId, note,
        ...(parsed.values.has("--ttl") ? { ttlSeconds: parseQueueDuration(parsed.values.get("--ttl")!) } : {}),
        ...(placement ? { placement } : {}),
        ...(kind ? { messageKind: kind as AgentMessageKind } : {}),
        ...(message ? { message } : {}),
        ...(requestId ? { requestId } : {}),
      };
    }
    case "done": {
      const parsed = parseOperands(rest, ["--note"], [], "queue done");
      if (parsed.positionals.length !== 1) throw new CliValidationError("Use queue done <queue>#<number> [--note <text>]");
      const note = parsed.values.get("--note")?.trim();
      if (note !== undefined && note.length > 2000) throw new CliValidationError("--note holds at most 2000 characters");
      return { action, ...parseQueueJobRef(parsed.positionals[0]), ...(note ? { note } : {}) };
    }
    case "renew": {
      const parsed = parseOperands(rest, ["--ttl"], [], "queue renew");
      if (parsed.positionals.length !== 1) throw new CliValidationError("Use queue renew <queue>#<number> [--ttl <duration>]");
      return { action, ...parseQueueJobRef(parsed.positionals[0]), ...(parsed.values.has("--ttl") ? { ttlSeconds: parseQueueDuration(parsed.values.get("--ttl")!) } : {}) };
    }
    case "move": {
      const parsed = parseOperands(rest, ["--ahead-of", "--behind"], ["--to-front", "--to-back"], "queue move");
      if (parsed.positionals.length !== 1) throw new CliValidationError("Use queue move <queue>#<number> --to-front|--to-back|--ahead-of <job>|--behind <job>");
      const ref = parseQueueJobRef(parsed.positionals[0]);
      const placement = parseQueuePlacement(parsed.values, parsed.booleans, ref.queue, true);
      if (!placement) throw new CliValidationError("queue move needs one of --to-front, --to-back, --ahead-of <job> or --behind <job>");
      return { action, ...ref, placement };
    }
    case "remove": {
      const parsed = parseOperands(rest, ["--reason"], [], "queue remove");
      if (parsed.positionals.length !== 1) throw new CliValidationError("Use queue remove <queue>#<number> [--reason <text>]");
      const reason = parsed.values.get("--reason")?.trim();
      if (reason !== undefined && reason.length > 2000) throw new CliValidationError("--reason holds at most 2000 characters");
      return { action, ...parseQueueJobRef(parsed.positionals[0]), ...(reason ? { reason } : {}) };
    }
    default:
      throw new CliValidationError(
        [
          action ? `Unknown queue command: ${action}` : "Missing queue command",
          "Usage:",
          ...QUEUE_HELP_ENTRIES.map((entry) => `  ${clientCommandName("r5dctl")} ${entry.usage}`),
          `Run \`${clientCommandName("r5dctl")} queue --help\` for what each one does.`,
        ].join("\n"),
      );
  }
}

// ---------------------------------------------------------------- output

const cli = () => clientCommandName("r5dctl");
/** A job reference as a shell command takes it: quoted, since some shells give # a meaning. */
const word = (ref: string) => `'${ref}'`;
const time = (value: string | null) => (value ? `${value.slice(0, 16).replace("T", " ")} UTC` : "—");
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;
const lease = (seconds: number) => (seconds % 3600 === 0 ? `${seconds / 3600} h` : `${Math.round(seconds / 60)} min`);

export function queueActorText(actor: R5dctlQueueActor | null | undefined): string {
  if (!actor) return "unknown";
  if (actor.kind === "user") return "the account's owner";
  if (actor.kind === "platform") return "the server";
  return `session ${actor.sessionId}${actor.sessionName ? ` ${JSON.stringify(actor.sessionName)}` : ""}`;
}
function sessionText(job: R5dctlQueueJob) {
  return `session ${job.sessionId}${job.sessionName ? ` ${JSON.stringify(job.sessionName)}` : ""}`;
}
/** What a job does at its turn, in one clause. */
function targetText(job: R5dctlQueueJob): string {
  if (job.kind === "start" && job.start)
    return `starts a session in ${job.start.projectPath} on ${job.start.worktree}, on worker ${job.start.worker}${job.start.model ? `, model ${job.start.model}${job.start.effort ? ` (${job.start.effort})` : ""}` : ""}`;
  return `wakes ${sessionText(job)}${job.message ? " with a message" : ""}`;
}
function jobLine(job: R5dctlQueueJob): string {
  if (job.state === "in_progress")
    return `${job.ref} ${JSON.stringify(job.note)}: ${job.kind === "start" ? `started ${sessionText(job)}` : `held by ${sessionText(job)}`} since ${time(job.startedAt)}, lease until ${time(job.expiresAt)}${job.overdue ? " (OVERDUE: it still holds the queue)" : ""}${job.turn && !job.turn.deliveredAt ? `; its turn is being delivered${job.lastError ? ` (${job.lastError})` : ""}` : ""}`;
  if (job.state === "waiting")
    return `${job.position ?? "?"}. ${job.ref} ${JSON.stringify(job.note)}: ${targetText(job)}; added by ${queueActorText(job.addedBy)}${job.blocker ? `. Can't start now: ${job.blocker.detail}` : ""}`;
  if (job.state === "done") return `${job.ref} ${JSON.stringify(job.note)}: done ${time(job.doneAt)} by ${queueActorText(job.doneBy)}${job.doneNote ? `: ${job.doneNote}` : ""}`;
  return `${job.ref} ${JSON.stringify(job.note)}: removed ${time(job.removedAt)} by ${queueActorText(job.removedBy)}${job.removedReason ? `: ${job.removedReason}` : ""}`;
}
export function renderQueue(queue: R5dctlQueue): string {
  const lines = [`${queue.name}${queue.note ? `: ${queue.note}` : ""} (lease ${lease(queue.ttlSeconds)})`];
  lines.push(queue.inProgress ? `  In progress: ${jobLine(queue.inProgress)}` : "  Free: no job holds it.");
  if (queue.waiting.length) lines.push(`  Waiting (${queue.waiting.length}):`, ...queue.waiting.map((job) => `    ${jobLine(job)}`));
  else lines.push("  Nothing waits.");
  if (queue.finished.length)
    lines.push(`  Finished (latest ${queue.finished.length} of ${queue.finishedCount}):`, ...queue.finished.map((job) => `    ${jobLine(job)}`));
  return `${lines.join("\n")}\n`;
}
export function renderQueueJob(job: R5dctlQueueJob): string {
  const lines = [
    `Job: ${job.ref}`,
    `Note: ${job.note}`,
    `State: ${job.state.replace("_", " ")}${job.state === "waiting" && job.position ? `, ${ordinal(job.position)} in line` : ""}${job.overdue ? " (overdue: it still holds the queue)" : ""}`,
    `Turn: ${targetText(job)}`,
    ...(job.kind === "wake" && job.messageKind ? [`Kind: ${job.messageKind}`] : []),
    `Added: ${time(job.addedAt)} by ${queueActorText(job.addedBy)}`,
    `Lease: ${lease(job.ttlSeconds)}${job.expiresAt && job.state === "in_progress" ? `, until ${time(job.expiresAt)}` : ""}`,
    ...(job.startedAt ? [`Started: ${time(job.startedAt)}`] : []),
    ...(job.turn ? [`Turn delivered: ${job.turn.deliveredAt ? `${time(job.turn.deliveredAt)} (${job.turn.result})` : "not yet"}`] : []),
    ...(job.blocker ? [`Can't start now: ${job.blocker.detail}`] : []),
    ...(job.lastError && !job.blocker ? [`Last error: ${job.lastError}`] : []),
    ...(job.doneAt ? [`Done: ${time(job.doneAt)} by ${queueActorText(job.doneBy)}${job.doneNote ? `: ${job.doneNote}` : ""}`] : []),
    ...(job.removedAt ? [`Removed: ${time(job.removedAt)} by ${queueActorText(job.removedBy)}${job.removedReason ? `: ${job.removedReason}` : ""}`] : []),
    `Session: ${job.sessionId}${job.sessionName ? ` ${JSON.stringify(job.sessionName)}` : ""}`,
  ];
  const text = job.kind === "start" ? job.start?.prompt : job.message;
  if (text) lines.push(job.kind === "start" ? "Prompt:" : "Message:", ...text.split("\n").map((line) => `  ${line}`));
  if (job.history.length) lines.push("History:", ...job.history.map((entry) => `  ${time(entry.at)} ${entry.action}${entry.by ? ` by ${queueActorText(entry.by)}` : ""}${entry.note ? `: ${entry.note}` : ""}`));
  return `${lines.join("\n")}\n`;
}

/** What `queue add` and `session start --queue` answer: where the job is, and what happens next. `self`: the job
 * wakes the session that added it. */
export function renderQueueJobAdded(data: { job: R5dctlQueueJob; queue: R5dctlQueue }, self: boolean): string {
  const { job, queue } = data;
  if (job.state === "in_progress") {
    if (job.kind === "wake" && self)
      return `${job.ref} is in progress now: this session holds ${queue.name} until the job is marked done. This is its turn: go ahead.\nWhen the work is done: ${cli()} queue done ${word(job.ref)} --note "<how it went>", which hands ${queue.name} to the next job. Its lease runs until ${time(job.expiresAt)} (${lease(job.ttlSeconds)}); when it runs out, you and whoever added the job are only told. If you need longer: ${cli()} queue renew ${word(job.ref)} --ttl 30m.\n`;
    return `${job.ref} is in progress now: ${job.kind === "start" ? `its session ${job.sessionId} is starting` : `${sessionText(job)} is woken with its turn`}, and holds ${queue.name} until the job is marked done (lease until ${time(job.expiresAt)}).\n`;
  }
  const ahead = queue.inProgress ? `${queue.inProgress.ref} is in progress, held by ${sessionText(queue.inProgress)} until it is marked done, lease until ${time(queue.inProgress.expiresAt)}` : `no job holds ${queue.name}`;
  const lines = [`${job.ref} waits in queue ${queue.name}, ${ordinal(job.position ?? queue.waiting.length)} in line (${ahead}).`];
  if (job.blocker) lines.push(`It can't start now: ${job.blocker.detail}. The jobs behind it go first meanwhile.`);
  lines.push(
    job.kind === "start"
      ? `Its session (${job.sessionId}) starts from the prompt when it's the job's turn: when the job before it is marked done.`
      : self
        ? `This session is woken (wake reason queue_turn) when it's the job's turn: when the job before it is marked done. End your turn or call wait meanwhile.`
        : `${sessionText(job)[0]!.toUpperCase()}${sessionText(job).slice(1)} is woken${job.message ? " with your message" : ""} when it's the job's turn: when the job before it is marked done.`,
  );
  return `${lines.join("\n")}\n`;
}

export type QueueCommandDeps = {
  /** Reads a message given as `-` or a file, as session prompt does; its words are returned as they are. */
  readMessage: (source: QueueMessageSource, label: string) => Promise<string>;
};

export async function executeQueueCommand(client: Pick<R5dctlClient, "queues">, command: QueueCommand, deps: QueueCommandDeps, env: Record<string, string | undefined> = process.env): Promise<{ data: unknown; human: string }> {
  switch (command.action) {
    case "list": {
      const data = await client.queues.list({ ...(command.queue ? { queue: command.queue } : {}), ...(command.finished !== undefined ? { finished: command.finished } : {}) });
      return {
        data,
        human: data.queues.length ? data.queues.map(renderQueue).join("\n") : `No queues. Create one with ${cli()} queue create <queue> --note "<what it is for>".\n`,
      };
    }
    case "show": {
      const data = await client.queues.job(command.queue, command.number);
      return { data, human: renderQueueJob(data.job) };
    }
    case "create": {
      const data = await client.queues.create({ name: command.name, ...(command.note ? { note: command.note } : {}), ...(command.ttlSeconds !== undefined ? { ttlSeconds: command.ttlSeconds } : {}) });
      return { data, human: `Created queue ${data.name} (lease ${lease(data.ttlSeconds)}). Add a job with ${cli()} queue add ${data.name} --note "<what it is>".\n` };
    }
    case "set": {
      const data = await client.queues.update(command.name, { ...(command.note !== undefined ? { note: command.note } : {}), ...(command.ttlSeconds !== undefined ? { ttlSeconds: command.ttlSeconds } : {}) });
      return { data, human: `Queue ${data.name}: ${data.note ? `note ${JSON.stringify(data.note)}` : "no note"}, lease ${lease(data.ttlSeconds)} for jobs added from now.\n` };
    }
    case "delete": {
      const data = await client.queues.delete(command.name);
      return { data, human: `Deleted queue ${data.name} and its ${data.jobsDeleted} finished job${data.jobsDeleted === 1 ? "" : "s"}.\n` };
    }
    case "add": {
      const message = command.message ? await deps.readMessage(command.message, "The message") : undefined;
      const requestId = command.requestId ?? randomUUID();
      try {
        const data = await client.queues.add(command.queue, {
          requestId, note: command.note,
          ...(command.ttlSeconds !== undefined ? { ttlSeconds: command.ttlSeconds } : {}),
          ...(command.placement ? { placement: command.placement } : {}),
          target: { kind: "wake", sessionId: command.sessionId, ...(message ? { message } : {}), ...(command.messageKind ? { messageKind: command.messageKind } : {}) },
        });
        return { data, human: renderQueueJobAdded(data, command.sessionId === env.OTTI_SESSION_ID?.trim()) };
      } catch (error) {
        if (error instanceof Error && !command.requestId) error.message = `${error.message}\nRequest: ${requestId}. If the answer was lost, run the same command again with --request-id ${requestId}: it adds the job at most once.`;
        throw error;
      }
    }
    case "done": {
      const data = await client.queues.done(command.queue, command.number, command.note ? { note: command.note } : {});
      if (data.alreadyDone) return { data, human: `${data.job.ref} was done already (${time(data.job.doneAt)}, by ${queueActorText(data.job.doneBy)}): nothing changed.\n` };
      const next = data.next;
      const self = !!next && next.kind === "wake" && next.sessionId === env.OTTI_SESSION_ID?.trim() && next.turn?.result === "answered";
      const after = !next
        ? data.waiting
          ? `${data.job.queue} is free: none of its ${data.waiting} waiting job${data.waiting === 1 ? "" : "s"} can start now (${cli()} queue list ${data.job.queue} says why).`
          : `${data.job.queue} is free: nothing waits.`
        : self
          ? `${next.ref} is in progress now: this session holds ${next.queue} for it until it is marked done (lease until ${time(next.expiresAt)}). This is its turn: go ahead, and mark it done with ${cli()} queue done ${word(next.ref)} when its work is.`
          : `${next.ref} is in progress now: ${next.kind === "start" ? `its session ${next.sessionId} is starting` : `${sessionText(next)} is woken`}.`;
      return { data, human: `${data.job.ref} is done. ${after}\n` };
    }
    case "renew": {
      const data = await client.queues.renew(command.queue, command.number, command.ttlSeconds !== undefined ? { ttlSeconds: command.ttlSeconds } : {});
      return { data, human: `${data.job.ref}'s lease runs until ${time(data.job.expiresAt)}.\n` };
    }
    case "move": {
      const data = await client.queues.move(command.queue, command.number, command.placement);
      return {
        data,
        human: data.job.state === "in_progress"
          ? `${data.job.ref} moved to the front, and it is in progress now: the queue was free.\n`
          : `${data.job.ref} is ${ordinal(data.job.position ?? 0)} in line in queue ${data.job.queue}.\n`,
      };
    }
    case "remove": {
      const data = await client.queues.remove(command.queue, command.number, command.reason ? { reason: command.reason } : {});
      return { data, human: `${data.job.ref} was removed from queue ${data.job.queue}: it won't get its turn.\n` };
    }
  }
}
