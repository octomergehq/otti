/** What a failed look at a path of the disk (`lstat`, `readdir`, `open`) says
 * about it. */
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";

const VANISHED = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
/** Nothing is there: it is missing, or something above it is no directory (any
 * more). No other failure says so (a directory the account may not enter, a
 * mount that does not answer), and what can't be looked at must not count as
 * deleted: that deletes it on every worker. */
export const vanished = (error: unknown) => VANISHED.has(codeOf(error));

const PASSING = new Set(["EMFILE", "ENFILE", "ENOMEM", "EAGAIN", "EINTR"]);
/** Nothing at all: the process or the system lacked something for a moment.
 * What meets this ends with the error, and is started again. */
export const passing = (error: unknown) => PASSING.has(codeOf(error));

/** The rule that a path breaks which can't be looked at, `why` a failure's code
 * or its message. */
export const unreadableRule = (how: "read" | "listed", why: string) => `cannot be ${how} by the worker's account (${why === "EACCES" || why === "EPERM" ? "permission denied" : why})`;
