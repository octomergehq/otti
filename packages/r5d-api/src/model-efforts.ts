import { z } from "zod";

/**
 * Reasoning efforts, the one vocabulary the app, the server and r5dctl
 * use, lowest first. A model accepts some of them, in this order, and r5d
 * sends the chosen one with every request in its connection kind's own
 * parameter; a model without efforts (a pinned ID such as
 * `claude-opus-5-6-max`) takes none. The names follow the providers' own
 * parameters: OpenAI `none`…`xhigh`, Anthropic and Bedrock `low`…`max`.
 */
export const MODEL_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ModelEffort = (typeof MODEL_EFFORTS)[number];
export const modelEffortSchema = z.enum(MODEL_EFFORTS);
/** How efforts read in menus and sentences; machine contexts (IDs, CLI, API) use the values. */
export const MODEL_EFFORT_LABELS: Record<ModelEffort, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function isModelEffort(value: unknown): value is ModelEffort {
  return typeof value === "string" && (MODEL_EFFORTS as readonly string[]).includes(value);
}
