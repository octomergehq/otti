#!/usr/bin/env node
// otti-browser, Octomerge's browser client (@octomerge/otti-browser). It
// starts @ricsam/r5d-browser, which this package depends on at exactly its own
// version, and answers --version itself, with its own name. The working
// package keeps its name, so that installed browsers, which update it by that
// name, keep updating.
import { readFileSync } from "node:fs";
import { dropUnreadOutput, launchBrowser, versionRequested } from "@ricsam/r5d-browser/front-door";

if (await versionRequested(process.argv.slice(2))) {
  dropUnreadOutput("otti-browser");
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  process.stdout.write(`otti-browser ${version}\n`);
} else await launchBrowser("otti-browser");
