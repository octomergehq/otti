#!/usr/bin/env node
// otti-worker, Octomerge's worker command (@octomerge/otti-worker). It starts
// @ricsam/r5d-worker, which this package depends on at exactly its own
// version, and answers --version itself, with its own name. The working
// package keeps its name, so that installed workers, which update it by that
// name, keep updating.
import { readFileSync } from "node:fs";
import { dropUnreadOutput, launchWorker, versionRequested } from "@ricsam/r5d-worker/front-door";

if (await versionRequested(process.argv.slice(2))) {
  dropUnreadOutput("otti-worker");
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  process.stdout.write(`otti-worker ${version}\n`);
} else await launchWorker("otti-worker");
