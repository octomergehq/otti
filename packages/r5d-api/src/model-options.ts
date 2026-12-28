import { z } from "zod";
import { isModelEffort, modelEffortSchema, type ModelEffort } from "./model-efforts";

/**
 * What a message chooses for its model beside the model itself, the one
 * vocabulary the app, the server and the CLI use:
 *
 * - `effort`: one of the model's reasoning efforts (model-efforts.ts);
 * - `speed`: `fast` for a model that offers it, such as Codex's Fast mode:
 *   the same model answers faster and costs more. Every model runs at
 *   `standard`, which is what a selection without a speed means;
 * - `daybreak`: OpenAI's Daybreak, fewer refusals in authorized security work,
 *   for the accounts OpenAI approved for it. Off when a selection doesn't say.
 *
 * A complete selection names the speed and Daybreak only when they aren't the
 * default. An input that names only part of a selection may say `standard` or
 * `false`: that turns off what the conversation ran with.
 */
export const MODEL_SPEEDS = ["standard", "fast"] as const;
export type ModelSpeed = (typeof MODEL_SPEEDS)[number];
export const modelSpeedSchema = z.enum(MODEL_SPEEDS);
/** How speeds read in menus and sentences; machine contexts (the CLI, the API) use the values. */
export const MODEL_SPEED_LABELS: Record<ModelSpeed, string> = { standard: "Standard", fast: "Fast" };

export function isModelSpeed(value: unknown): value is ModelSpeed {
  return typeof value === "string" && (MODEL_SPEEDS as readonly string[]).includes(value);
}

export type ModelRunOptions = { effort?: ModelEffort; speed?: ModelSpeed; daybreak?: boolean };
/** The fields of `ModelRunOptions`, for the schemas of what names them. */
export const modelRunOptionFields = {
  effort: modelEffortSchema.optional(),
  speed: modelSpeedSchema.optional(),
  daybreak: z.boolean().optional(),
};

/** The options a value names, each only when it is well formed: from a selection, a request's body, a tool's arguments
 * (whose null names nothing) or a recorded context, which is display data. */
export function runOptionsOf(value: unknown): ModelRunOptions {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    ...(isModelEffort(record.effort) ? { effort: record.effort } : {}),
    ...(isModelSpeed(record.speed) ? { speed: record.speed } : {}),
    ...(typeof record.daybreak === "boolean" ? { daybreak: record.daybreak } : {}),
  };
}

/** Whether a value names any option. */
export function namesRunOption(value: unknown): boolean {
  return Object.keys(runOptionsOf(value)).length > 0;
}

/** Options as a complete selection holds them: without the ones that only say the default (Standard speed, Daybreak off). */
export function settledRunOptions({ effort, speed, daybreak }: ModelRunOptions): ModelRunOptions {
  return { ...(effort ? { effort } : {}), ...(speed && speed !== "standard" ? { speed } : {}), ...(daybreak ? { daybreak } : {}) };
}

/** The speed and Daybreak in words, for a line that names what a model runs at: `["Fast", "Daybreak"]`; empty at the defaults. */
export function runOptionLabels(options: Pick<ModelRunOptions, "speed" | "daybreak">): string[] {
  return [...(options.speed && options.speed !== "standard" ? [MODEL_SPEED_LABELS[options.speed]] : []), ...(options.daybreak ? ["Daybreak"] : [])];
}
