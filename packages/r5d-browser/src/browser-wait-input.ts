import { parseSnapshotInput, type SnapshotTarget } from "./snapshot-input";

export type WaitState = "visible" | "hidden" | "attached" | "detached" | "enabled" | "disabled";
export type WaitInput = {
  target?: SnapshotTarget;
  scope?: SnapshotTarget;
  frames: string[];
  state: WaitState;
  match: "unique" | "any" | "all";
  timeoutMs: number;
  url?: string;
  loadState?: "load" | "domcontentloaded" | "networkidle";
};
export type NavigationExpectation = { url?: string; waitUntil: "commit" | "domcontentloaded" | "load"; timeoutMs: number };

function timeout(value: unknown): number {
  const result = value ?? 10_000;
  if (typeof result !== "number" || !Number.isInteger(result) || result < 500 || result > 25_000)
    throw new Error("timeoutMs must be an integer from 500 to 25000.");
  return result;
}

export function parseWaitInput(input: Readonly<Record<string, unknown>>): WaitInput {
  const conditions = ["target", "url", "loadState"].filter((key) => input[key] != null);
  if (conditions.length !== 1) throw new Error("wait_for requires exactly one of target, url, or loadState.");
  if (input.selector != null || input.text != null || input.ref != null)
    throw new Error("Use target: {selector}, target: {text}, or target: {ref} for element waits.");
  const locator = parseSnapshotInput({ scope: input.scope, query: input.target, frames: input.frames });
  for (const target of [locator.scope, locator.query])
    if (target?.name && !target.role) throw new Error("Wait locators require role with name; use target.ref for a discovered element.");
  if (locator.query?.ref && locator.frames.length) throw new Error("A target ref already identifies its frame; omit frames.");
  const state = input.state ?? "visible",
    match = input.match ?? "unique";
  if (!["visible", "hidden", "attached", "detached", "enabled", "disabled"].includes(String(state))) throw new Error("Invalid wait state.");
  if (!["unique", "any", "all"].includes(String(match))) throw new Error("wait_for match must be unique, any or all.");
  if (!locator.query && [input.scope, input.frames, input.state, input.match].some((value) => value != null))
    throw new Error("scope, frames, state and match require an element target.");
  if (input.url != null && (typeof input.url !== "string" || !input.url.trim() || input.url.length > 4000))
    throw new Error("wait_for url must be a nonempty URL glob.");
  if (input.loadState != null && !["load", "domcontentloaded", "networkidle"].includes(String(input.loadState)))
    throw new Error('wait_for loadState must be "load", "domcontentloaded", or "networkidle".');
  return {
    target: locator.query,
    scope: locator.scope,
    frames: locator.frames,
    state: state as WaitState,
    match: match as WaitInput["match"],
    timeoutMs: timeout(input.timeoutMs),
    ...(input.url ? { url: input.url as string } : {}),
    ...(input.loadState ? { loadState: input.loadState as WaitInput["loadState"] } : {}),
  };
}

export function parseNavigationExpectation(value: unknown): NavigationExpectation | undefined {
  if (value == null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("expectNavigation must be an object.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["url", "waitUntil", "timeoutMs"].includes(key)))
    throw new Error("Unknown expectNavigation field.");
  if (input.url != null && (typeof input.url !== "string" || !input.url.trim() || input.url.length > 4000))
    throw new Error("expectNavigation url must be a nonempty URL glob.");
  const waitUntil = input.waitUntil ?? "domcontentloaded";
  if (!["commit", "domcontentloaded", "load"].includes(String(waitUntil))) throw new Error("Invalid navigation waitUntil.");
  return {
    waitUntil: waitUntil as NavigationExpectation["waitUntil"],
    timeoutMs: timeout(input.timeoutMs),
    ...(input.url ? { url: input.url as string } : {}),
  };
}
