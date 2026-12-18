#!/usr/bin/env node
// otti-macos-vm, Octomerge's macOS VM host CLI (@octomerge/otti-macos-vm). It
// runs its working package, @ricsam/r5d-macos-vm, which this package depends
// on at exactly its own version, and answers --version itself, with its own
// name.
"use strict";
const { runMacosVm, versionRequested } = require("@ricsam/r5d-macos-vm/front-door");

const argv = process.argv.slice(2);
versionRequested(argv).then((version) => {
  if (version) process.stdout.write(`otti-macos-vm ${require("../package.json").version}\n`);
  else return runMacosVm("otti-macos-vm", argv);
});
