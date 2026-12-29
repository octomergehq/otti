import fs from "node:fs";
import path from "node:path";

/** A JSON object, or undefined for anything else. */
export const jsonObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** A Chrome profile's Preferences file: empty where there is none yet, as in a profile Chrome never opened, and
 * undefined for one that cannot be read, which Chrome replaces. */
export function readPreferences(file: string): Record<string, unknown> | undefined {
  try {
    return jsonObject(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}

/** Writes a profile's Preferences whole: to a private temporary file, then
 * renamed over it. Only while no Chrome has the profile open, which writes
 * its own back. */
export function writePreferences(file: string, preferences: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.r5d-${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(preferences), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
