import { z } from "zod";

/**
 * How long a message to an agent may be. The limit is one, wherever the text
 * is written and however it is sent: a chat's composer, a draft, a schedule or
 * a queued job, the CLI, the API and the MCP server. Longer text goes to the
 * agent as a file, which it reads in parts.
 *
 * It is counted in characters as a person counts them, not in bytes: the same
 * text fits in every language, and an emoji is one.
 */
export const MESSAGE_MAX_CHARACTERS = 200_000;

/** How many characters a text has: its Unicode code points, where `String.length` counts an emoji as two. */
export function messageLength(text: string): number {
  let length = 0;
  for (const _character of text) length++;
  return length;
}

/** How many characters `texts` have together, when a message may not have that many; null when they fit. */
export function excessMessageLength(...texts: string[]): number | null {
  // A text has at most as many characters as `length` says, so one that fits isn't counted.
  if (texts.reduce((total, text) => total + text.length, 0) <= MESSAGE_MAX_CHARACTERS) return null;
  const length = texts.reduce((total, text) => total + messageLength(text), 0);
  return length > MESSAGE_MAX_CHARACTERS ? length : null;
}

/** What a text of `length` characters is told. `subject` starts the sentence: "This message", "The prompt". */
export function messageTooLong(length: number, subject = "This message"): string {
  return `${subject} is too long: ${length.toLocaleString("en-US")} characters. A message can have up to ${MESSAGE_MAX_CHARACTERS.toLocaleString("en-US")}.`;
}

/** What a sender without the app's composer does with longer text. */
export const LONG_TEXT_AS_FILE = "Put longer text in a file and name the file in the message.";

/** A message's text in a request, whose refusal says how long it is and how long it may be. */
export function messageTextSchema(subject = "This message") {
  return z.string().max(MESSAGE_MAX_CHARACTERS, {
    error: (issue) => {
      const length = excessMessageLength(String(issue.input));
      return length === null ? undefined : `${messageTooLong(length, subject)} ${LONG_TEXT_AS_FILE}`;
    },
  });
}
