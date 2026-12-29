#!/usr/bin/env node
// otti, Octomerge's CLI (@octomerge/otti). It runs @ricsam/r5dctl, which this
// package depends on at exactly its own version, and answers --version itself,
// with its own name. The working package keeps its name, so that installed
// clients, which update it by that name, keep updating.
"use strict";
const { dropUnreadOutput, runCli, versionRequested } = require("@ricsam/r5dctl/front-door");

dropUnreadOutput("otti");
const argv = process.argv.slice(2);
versionRequested(argv).then((version) => {
  if (version) process.stdout.write(`otti ${require("../package.json").version}\n`);
  else return runCli("otti", argv);
});
