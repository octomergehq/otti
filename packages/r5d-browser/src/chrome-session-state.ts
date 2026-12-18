import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { syncDirectory } from "@ricsam/r5d-api/private-access";
import { assertPrivatePath, readPrivateFile } from "./runtime/private-paths";

/** An absolute path of this machine's: `/…`, or on Windows `C:\…`. */
const AbsolutePath = z.string().refine((value) => path.isAbsolute(value), "Absolute path required");

const ChromeSession = z
  .object({
    version: z.literal(1),
    sessionId: z.string().uuid(),
    chromePid: z.number().int().positive(),
    chromePath: AbsolutePath,
    profilePath: AbsolutePath,
    debuggingPort: z.number().int().min(1).max(65535),
    webSocketDebuggerUrl: z.string(),
  })
  .strict();
export type ChromeSessionRecord = z.infer<typeof ChromeSession>;

export function writePrivateJson(filename: string, value: unknown): void {
  assertPrivatePath(path.dirname(filename), "directory");
  const temporary = `${filename}.${crypto.randomUUID()}.next`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filename);
    syncDirectory(path.dirname(filename));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function readChromeSession(filename: string): ChromeSessionRecord | undefined {
  try {
    return ChromeSession.parse(JSON.parse(readPrivateFile(filename, 16_384).toString()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // Name the file and why; a schema error's own text is a JSON dump.
    const reason = error instanceof z.ZodError ? "it does not hold a Chrome session record" : error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot safely read the saved Chrome session ${filename} (${reason}). Keep its private state intact and close its Chrome windows before recovery.`,
      { cause: error },
    );
  }
}
