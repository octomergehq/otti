/**
 * An environment entry's lifetime: a project's
 * environment variable, or an account's variable or secret file, has at most
 * one of
 * - `expiresAt`: from then the entry is listed as expired. Nothing else
 *   changes: commands still receive it and an agent can still fill it;
 * - `deleteAfter`: the entry is deleted then, with its name and description;
 * - `ttl`: the entry is deleted that long after each new value is saved, a
 *   number and s, m, h or d, such as `10m`. It doesn't count down while the
 *   entry has no value.
 *
 * Reads give all three, null when unset, with `expired`; with a ttl,
 * `deleteAfter` is when the current value goes, null while there is none.
 * A write that names none of them keeps the entry's lifetime (a new value
 * restarts a ttl); one that names any of them sets the lifetime to the one it
 * names, and null for all three removes it.
 */
export type EnvLifetimeFields = { expiresAt?: string | null; deleteAfter?: string | null; ttl?: string | null };
export type EnvLifetimeState = { expiresAt: string | null; deleteAfter: string | null; ttl: string | null; expired: boolean };
export type EnvLifetimeRule = { kind: "expires"; at: string } | { kind: "delete"; at: string } | { kind: "ttl"; seconds: number };

export const ENV_LIFETIME_KEYS = ["expiresAt", "deleteAfter", "ttl"] as const;
export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 366 * 86_400;
/** The latest date a lifetime may name: about ten years ahead. */
export const MAX_LIFETIME_AHEAD_MS = 3_660 * 86_400_000;
const UNITS = { s: 1, m: 60, h: 3_600, d: 86_400 } as const;
const DURATION = /^(\d{1,8})([smhd])$/;
/** An ISO 8601 date-time with its offset, as `Date.prototype.toISOString` writes one. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A duration's seconds (`90s`, `10m`, `12h`, `7d`), or null when it isn't one. */
export function parseDuration(text: string): number | null {
  const match = DURATION.exec(text.trim());
  if (!match) return null;
  const seconds = Number(match[1]) * UNITS[match[2] as keyof typeof UNITS];
  return Number.isSafeInteger(seconds) ? seconds : null;
}

/** A ttl as the API writes it: the largest whole unit, such as `10m` or `36h`. */
export function formatTtl(seconds: number): string {
  for (const [unit, size] of [["d", 86_400], ["h", 3_600], ["m", 60]] as const) if (seconds % size === 0) return `${seconds / size}${unit}`;
  return `${seconds}s`;
}

/** What is wrong with a ttl, or null. */
export function ttlProblem(text: string): string | null {
  const seconds = parseDuration(text);
  if (seconds === null) return "ttl must be a number and s, m, h or d, such as 10m";
  if (seconds < MIN_TTL_SECONDS || seconds > MAX_TTL_SECONDS) return "ttl must be from 1m to 366d";
  return null;
}

/** Whether a date-time is ISO 8601 with its offset. */
export const isLifetimeDateTime = (text: string) => ISO_DATE_TIME.test(text) && !Number.isNaN(Date.parse(text));

/** Whether a write names a lifetime (any of its three keys, null included). */
export const namesLifetime = (fields: EnvLifetimeFields): boolean => ENV_LIFETIME_KEYS.some((key) => fields[key] !== undefined);

/**
 * The lifetime a write names: undefined when it names none (the entry keeps
 * its own), null to remove it, the rule, or what is wrong with it.
 */
export function lifetimeRuleOf(fields: EnvLifetimeFields): EnvLifetimeRule | null | undefined | { problem: string } {
  if (!namesLifetime(fields)) return undefined;
  const named = ENV_LIFETIME_KEYS.filter((key) => fields[key] !== undefined && fields[key] !== null);
  if (named.length > 1) return { problem: `Give one of expiresAt, deleteAfter and ttl, not ${named.join(" and ")}` };
  if (fields.ttl != null) {
    const problem = ttlProblem(fields.ttl);
    return problem ? { problem } : { kind: "ttl", seconds: parseDuration(fields.ttl)! };
  }
  for (const [key, kind] of [["expiresAt", "expires"], ["deleteAfter", "delete"]] as const) {
    const at = fields[key];
    if (at == null) continue;
    if (!isLifetimeDateTime(at)) return { problem: `${key} must be an ISO 8601 date-time with its offset, such as 2026-12-01T18:00:00Z` };
    return { kind, at: new Date(at).toISOString() };
  }
  return null;
}

/** What is wrong with a rule at the time it is saved: a deletion date that has passed, or a date too far ahead. */
export function lifetimeTimeProblem(rule: EnvLifetimeRule | null | undefined, now = Date.now()): string | null {
  if (!rule || rule.kind === "ttl") return null;
  const at = Date.parse(rule.at);
  if (rule.kind === "delete" && at <= now) return `deleteAfter ${rule.at} has passed: choose a later time`;
  if (at > now + MAX_LIFETIME_AHEAD_MS) return `${rule.kind === "delete" ? "deleteAfter" : "expiresAt"} is more than ten years ahead`;
  return null;
}

/** The three keys of a write that sets `rule` (null for all three removes the lifetime). */
export function lifetimeFields(rule: EnvLifetimeRule | null): { expiresAt: string | null; deleteAfter: string | null; ttl: string | null } {
  return {
    expiresAt: rule?.kind === "expires" ? rule.at : null,
    deleteAfter: rule?.kind === "delete" ? rule.at : null,
    ttl: rule?.kind === "ttl" ? formatTtl(rule.seconds) : null,
  };
}

/** A time as the CLI and the agent read it: UTC, to the second. */
export const lifetimeTime = (iso: string) => new Date(iso).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * One line of a lifetime for lists (`otti account env list`, `get envs`): `-`,
 * `expires <time>`, `expired <time>`, `deletes <time>`, `deletes <time> (ttl 10m)`
 * or `ttl 10m` for a ttl that waits for a value. A server that predates
 * lifetimes answers none of the keys: `-`.
 */
export function lifetimeText(state: Partial<EnvLifetimeState>, now = Date.now()): string {
  if (state.ttl) return state.deleteAfter ? `deletes ${lifetimeTime(state.deleteAfter)} (ttl ${state.ttl})` : `ttl ${state.ttl}`;
  if (state.deleteAfter) return `deletes ${lifetimeTime(state.deleteAfter)}`;
  if (state.expiresAt) {
    const expired = state.expired ?? Date.parse(state.expiresAt) <= now;
    return `${expired ? "expired" : "expires"} ${lifetimeTime(state.expiresAt)}`;
  }
  return "-";
}

/**
 * A time the CLI takes for `--expires-at` and `--delete-after`: a duration
 * from now (`7d`, `2h`), a date (its start, in local time), a local date and
 * time, or a date-time with its offset. The ISO date-time it names, or null.
 */
export function parseLifetimeTime(text: string, now = Date.now()): string | null {
  const value = text.trim();
  const seconds = parseDuration(value);
  if (seconds !== null) return new Date(now + seconds * 1000).toISOString();
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) {
    const local = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
    return local.getDate() === Number(date[3]) ? local.toISOString() : null;
  }
  // A date and time without an offset is local time, as Date reads it.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}
