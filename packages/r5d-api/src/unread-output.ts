/**
 * A command's output that nobody reads any more. `head`, `grep -q` or a pager stop reading once they have what they
 * want, which says nothing about the command. Other programs end there without a word, through the signal the system
 * sends them (SIGPIPE). Node.js and Bun ignore that signal: each later write fails with EPIPE instead, and where nobody
 * listens for it, it ends the process with a crash text.
 */

const reader = new AbortController();
let dropping = false;

/** Aborted once the reader of this command's stdout is gone (`dropUnreadOutput`). What only prints as it goes, such as
 * following a conversation, has nothing left to do then. */
export const stdoutReader: AbortSignal = reader.signal;

/**
 * From now on, what this command prints after its reader left is dropped without a word: the command goes on with what
 * it does and ends with its own exit code. Output that fails for any other reason (a full disk) is not a reader's
 * choice: `command` says so on stderr, and the exit code is 1.
 *
 * Called before the command prints anything, and only by commands that end by themselves. A client that stays connected
 * (`start` of a worker or a browser) ends when nobody reads its log any more: a program that started one and is gone
 * leaves none running that way.
 */
export function dropUnreadOutput(command: string): void {
  if (dropping) return;
  dropping = true;
  let failed = false;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") return reader.abort();
    // A command that listens for it itself says what it means there.
    if (failed || process.stdout.listenerCount("error") > 1) return;
    failed = true;
    process.exitCode = 1;
    process.stderr.write(`${command}: the output could not be written: ${error.message}\n`);
  });
  // Nothing can be said where stderr is gone too.
  process.stderr.on("error", () => undefined);
}
