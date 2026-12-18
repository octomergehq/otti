#!/usr/bin/env bun
/**
 * Type-checks this repository's scripts and every working package with its
 * own tsconfig.json, which resolves `@ricsam/r5d-api` to its sources.
 *
 *   bun scripts/typecheck.ts
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGES = ["r5d-api", "r5dctl", "r5d-worker", "r5d-browser", "r5d-macos-vm"];

const projects = ["tsconfig.json", ...PACKAGES.map((id) => path.join("packages", id, "tsconfig.json"))]
  .filter((project) => fs.existsSync(path.join(ROOT, project)));
const failed: string[] = [];
for (const project of projects) {
  process.stdout.write(`tsc --project ${project}\n`);
  const result = Bun.spawnSync([process.execPath, "x", "tsc", "--project", project, "--noEmit", "--pretty", "false"], {
    cwd: ROOT, stdio: ["inherit", "inherit", "inherit"],
  });
  if (result.exitCode !== 0) failed.push(project);
}
if (failed.length) {
  process.stderr.write(`typecheck: ${failed.join(", ")} failed\n`);
  process.exit(1);
}
process.stdout.write(`typecheck: ${projects.length} projects passed\n`);
