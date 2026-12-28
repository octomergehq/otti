/**
 * How large the values of an environment may be: an account's and a project's
 * variables, secrets and secret files, in UTF-8 bytes.
 *
 * One limit for every kind of entry, and one that every machine can hand to a
 * command. Linux starts no program with an environment variable of more than
 * 131,072 bytes ("Argument list too long"), its name, the `=` and a closing
 * NUL included, and a name has at most 128 characters. macOS and Windows take
 * larger ones, but an entry goes to every machine of its account.
 *
 * What one command gets together, the account's entries and its project's, has
 * a limit too: it travels to its machine in one request of at most 1,000,000
 * bytes, with the command itself, the Git credentials and what JSON adds.
 */
export const ENVIRONMENT_VALUE_MAX_BYTES = 128_000;
export const ENVIRONMENT_TOTAL_MAX_BYTES = 512_000;

/** The code of a refusal for one value over its limit, and for values that are too large together. */
export const ENVIRONMENT_VALUE_TOO_LARGE = "environment_value_too_large";
export const ENVIRONMENT_TOO_LARGE = "environment_too_large";

/** A value's size as the limits count it. */
export const environmentValueBytes = (value: string): number => new TextEncoder().encode(value).byteLength;

/** A size in words, 1,000 bytes to the KB. Rounded up, so that one over a limit never reads as the limit itself. */
export const environmentSize = (bytes: number): string => `${Math.ceil(bytes / 1_000).toLocaleString("en-US")} KB`;

/** What is wrong with a value of `bytes`, or null. `what` names it: "KUBECONFIG", "This file". */
export const environmentSizeProblem = (bytes: number, what: string): string | null =>
  bytes > ENVIRONMENT_VALUE_MAX_BYTES ? `${what} is ${environmentSize(bytes)}. The limit is ${environmentSize(ENVIRONMENT_VALUE_MAX_BYTES)}.` : null;

/** The same for the value itself. */
export const environmentValueProblem = (value: string, what: string): string | null => environmentSizeProblem(environmentValueBytes(value), what);
