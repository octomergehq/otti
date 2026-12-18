/**
 * The kind of a message sent to a session with `r5dctl session prompt --kind`:
 * what the message asks of its recipient, as its sender says. The
 * recipient reads it in the message's header, the chat labels the message
 * with it, and a fresh context's digest selects by it what it always quotes
 * on the server: a parent's latest direction,
 * question or answer word for word, never a notification, which the summary
 * request does not offer its model to quote either. When that model names no
 * messages to quote, the digest's rule quotes a parent's latest directions,
 * questions and answers and shortens its reports.
 *
 * A parent's message without a kind counts as a direction. A person's
 * message counts whatever its kind.
 *
 * Dependency-free, because the CLI, the server, the agent worker thread and
 * the web app all read it.
 */
export const AGENT_MESSAGE_KINDS = ["direction", "question", "answer", "report", "notification"] as const;
export type AgentMessageKind = (typeof AGENT_MESSAGE_KINDS)[number];

/** What each kind is for, as help texts and the agents' instructions say it. */
export const AGENT_MESSAGE_KIND_DESCRIPTIONS: Record<AgentMessageKind, string> = {
  direction:
    "it changes or adds to the recipient's work: an instruction, a decision, someone's answer passed on, or a change to or the end of an earlier direction",
  question: "it needs the recipient's answer or decision",
  answer: "it answers a question the recipient asked you in a message",
  report: "progress, results or findings",
  notification: "an acknowledgement, or a notice that something is ready or has started; it asks nothing new of the recipient",
};

/** How kinds read as labels, such as "Agent report" in the chat; machine contexts (CLI, API, headers) use the values. */
export const AGENT_MESSAGE_KIND_LABELS: Record<AgentMessageKind, string> = {
  direction: "Direction",
  question: "Question",
  answer: "Answer",
  report: "Report",
  notification: "Notification",
};

export function isAgentMessageKind(value: unknown): value is AgentMessageKind {
  return typeof value === "string" && (AGENT_MESSAGE_KINDS as readonly string[]).includes(value);
}

/** A recorded kind, or undefined for anything else: recorded messages are untrusted display data. */
export function normalizeAgentMessageKind(value: unknown): AgentMessageKind | undefined {
  return isAgentMessageKind(value) ? value : undefined;
}
