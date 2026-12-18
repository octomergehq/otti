import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import {
  formatTtl,
  lifetimeText,
  lifetimeTime,
  lifetimeTimeProblem,
  parseDuration,
  parseLifetimeTime,
  ttlProblem,
  type EnvLifetimeRule,
  type EnvLifetimeState,
} from "@ricsam/r5d-api/env-lifetime";

/**
 * An environment entry's lifetime on the command line:
 * one of `--expires-at <time>` (listed as expired from then; nothing is
 * removed), `--delete-after <time>` (deleted then), `--ttl <duration>`
 * (deleted that long after each new value) or `--no-lifetime`.
 */
export const LIFETIME_VALUE_FLAGS = new Set(["--expires-at", "--delete-after", "--ttl"]);
export const NO_LIFETIME_FLAG = "--no-lifetime";
export const LIFETIME_USAGE = "[--expires-at <time>|--delete-after <time>|--ttl <duration>|--no-lifetime]";
export const LIFETIME_HELP =
  "A lifetime: --expires-at <time> lists the entry as expired from then and removes nothing (commands still get it); --delete-after <time> deletes it then; --ttl <duration> deletes it that long after each new value is saved; --no-lifetime removes the lifetime. A time is a duration from now (7d, 2h, 30m), a date (2027-01-31, its start in local time), a local date and time (2027-01-31T09:00) or one with its offset (2027-01-31T09:00:00Z); a duration is a number and s, m, h or d, from 1m to 366d. Without one of these flags an entry keeps its lifetime, and a new value restarts a ttl.";

/** The lifetime one flag names: the rule, or null for --no-lifetime. */
export function lifetimeFlag(flag: string, value: string | undefined, now = Date.now()): EnvLifetimeRule | null {
  if (flag === NO_LIFETIME_FLAG) return null;
  if (!value?.trim()) throw new CliValidationError(`Missing value for ${flag}`);
  if (flag === "--ttl") {
    const problem = ttlProblem(value);
    if (problem) throw new CliValidationError(`--ttl: ${problem}`);
    return { kind: "ttl", seconds: parseDuration(value)! };
  }
  const at = parseLifetimeTime(value, now);
  if (!at) throw new CliValidationError(`${flag} takes a duration from now (7d), a date (2027-01-31) or a date and time (2027-01-31T09:00)`);
  const rule: EnvLifetimeRule = { kind: flag === "--expires-at" ? "expires" : "delete", at };
  const problem = lifetimeTimeProblem(rule, now);
  if (problem) throw new CliValidationError(`${flag}: ${problem.replace(/^(?:deleteAfter|expiresAt) /, "")}`);
  return rule;
}

/** Whether a server's answer stored the lifetime a command set: a server that predates lifetimes answers none of its keys. */
export function storedLifetimeProblem(name: string, rule: EnvLifetimeRule | null, entry: Partial<EnvLifetimeState> | undefined): string | null {
  if (!entry) return null;
  if (!("ttl" in entry) || !("deleteAfter" in entry) || !("expiresAt" in entry))
    return `The server saved ${name} without a lifetime: it doesn't support lifetimes yet. Delete or revoke it yourself when it is no longer needed.`;
  const same = !rule
    ? !entry.ttl && !entry.deleteAfter && !entry.expiresAt
    : rule.kind === "ttl"
      ? entry.ttl === formatTtl(rule.seconds)
      : rule.kind === "delete"
        ? !!entry.deleteAfter && lifetimeTime(entry.deleteAfter) === lifetimeTime(rule.at) && !entry.ttl
        : !!entry.expiresAt && lifetimeTime(entry.expiresAt) === lifetimeTime(rule.at);
  const text = lifetimeText(entry);
  return same ? null : `The server saved ${name} with another lifetime than asked: ${text === "-" ? "none" : text}.`;
}
