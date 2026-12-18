import { z } from "zod";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { safeTreePath } from "./storage-wire";
import path from "node:path";

export const WorkspaceFileWrite = z.object({
  method: z.literal("fileWrite"),
  id: RuntimeId,
  path: z.string().min(1).max(4096),
  hostPath: z.boolean().optional(),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  intentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  base64: z.string().max(1_048_576),
}).strict().superRefine((value, ctx) => {
  if (value.hostPath) {
    if ((!path.isAbsolute(value.path) && !value.path.startsWith("~/") && !value.path.startsWith("$OTTI_ROOT/")) || value.path.includes("\0"))
      ctx.addIssue({ code: "custom", path: ["path"], message: "Host paths must be absolute or home-relative" });
    return;
  }
  try { safeTreePath(value.path); }
  catch { ctx.addIssue({ code: "custom", path: ["path"], message: "Workspace paths must be safe and relative" }); }
});
export type WorkspaceFileWrite = z.infer<typeof WorkspaceFileWrite>;
export const WorkspaceFileWriteLookup = z.object({ method: z.literal("fileWriteResult"), id: RuntimeId }).strict();
