import { z } from "zod";

/**
 * A message's sender title: the display title above a message that
 * `r5dctl session prompt --sender` sets. It is a caller-supplied label, never
 * an identity: the recipient sees the sending session's verified id and name
 * from the credential. The server accepts at most
 * MESSAGE_SENDER_MAX_LENGTH characters (UTF-16 code units, as JavaScript and
 * zod count them). r5dctl refuses a longer `--sender` before sending it, and
 * shortens its default, an agent shell's session name, which may be longer:
 * nothing limits a session name's length.
 */
export const MESSAGE_SENDER_MAX_LENGTH = 200;

/**
 * Why r5d refuses `title` as a sender title, or null when it accepts it:
 * `subject` (the option or field that carried it), the limit and the title's
 * length, such as `--sender takes at most 200 characters; this one has 252`.
 */
export function messageSenderRefusal(title: string, subject: string): string | null {
  if (title.length <= MESSAGE_SENDER_MAX_LENGTH) return null;
  return `${subject} takes at most ${MESSAGE_SENDER_MAX_LENGTH} characters; this one has ${title.length}`;
}

/**
 * `title` as a sender title r5d accepts: unchanged when it fits, otherwise cut
 * between characters (never inside a surrogate pair) with "…" in place of
 * the rest, MESSAGE_SENDER_MAX_LENGTH characters at most.
 */
export function shortenMessageSender(title: string): string {
  if (title.length <= MESSAGE_SENDER_MAX_LENGTH) return title;
  let kept = "";
  for (const character of title) {
    if (kept.length + character.length > MESSAGE_SENDER_MAX_LENGTH - 1) break;
    kept += character;
  }
  return `${kept.trimEnd()}…`;
}

/**
 * A sender title in a request: trimmed, 1 to MESSAGE_SENDER_MAX_LENGTH
 * characters. A longer one's issue message is its messageSenderRefusal, which
 * names `subject`; a request's refusal adds the field's path (`sender: …`).
 */
export function messageSenderSchema(subject = "A sender title") {
  return z
    .string()
    .trim()
    .min(1)
    .max(MESSAGE_SENDER_MAX_LENGTH, { error: (issue) => messageSenderRefusal(String(issue.input), subject) ?? undefined });
}
