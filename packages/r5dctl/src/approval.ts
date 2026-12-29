/**
 * A request that waits for the account's owner: what gives lasting access (a new key, a new computer, a new person) the
 * server lets a command do once the owner approved it in the app. The command says where, waits until they decide and
 * then goes on by itself. Its notes go to stderr, so `--json` output stays whole. An agent's command doesn't wait
 * (`waitsWithOwner`).
 */
import { R5dctlApiError, type ApprovalReference, type R5dctlClient } from "@ricsam/r5d-api";

const POLL_MS = 2_000;
/** After this many failed checks in a row the command gives up waiting; the request itself keeps waiting. */
const MAX_FAILURES = 30;

/**
 * Whether the command waits until the owner decides: at a terminal, and in a script that has a sign-in or an API key of its
 * own. An agent's command ends with the server's words instead. The owner may decide in an hour, when the agent's shell
 * call has long returned and its turn is over: nobody would read what the command says then, and until then it would hold
 * one of the worker's command slots. The server tells the agent's session once they decided, and the agent runs the command
 * again. A shell that a person opened in the app has a session's credential as well, and a terminal.
 */
export const waitsWithOwner = (reader: "person" | "agent", atTerminal: boolean): boolean => reader === "person" || atTerminal;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Until when, as a person reads it: "14:03", or with its date on another day. */
function until(iso: string): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** Resolves once the owner approved the request; throws when they denied it or it ended. */
export async function waitForApproval(client: Pick<R5dctlClient, "approvals">, approval: ApprovalReference, write: (text: string) => void = (text) => void process.stderr.write(text)): Promise<void> {
  let failures = 0;
  let said = false;
  for (;;) {
    let current: (ApprovalReference & { what?: string }) | null = null;
    try {
      current = await client.approvals.status(approval.id);
      failures = 0;
    } catch (error) {
      // The request is gone, or this sign-in is: nothing to wait for.
      if (error instanceof R5dctlApiError && error.status >= 400 && error.status < 500 && error.status !== 429) throw error;
      if (++failures >= MAX_FAILURES) throw new Error(`Could not see whether the request was approved. It still waits at ${approval.url}: once it is approved, run this command again.`);
    }
    if (current && !said) {
      said = true;
      if (current.status === "pending")
        write(`This needs the approval of the account's owner: ${current.what ?? "what this command does"}.\nWaiting for it at ${current.url} until ${until(current.expiresAt)}. Ctrl-C stops waiting, and the request stays.\n`);
    }
    if (current?.status === "approved" || current?.status === "used") return write("Approved.\n");
    if (current?.status === "denied") throw new Error(`The account's owner denied this request: ${current.what ?? "what this command does"}.`);
    // Nobody decided it in time, or this command slept through the hour that an approval counts.
    if (current?.status === "expired") throw new Error("This request has ended. Run the command again to ask once more.");
    await pause(POLL_MS);
  }
}
