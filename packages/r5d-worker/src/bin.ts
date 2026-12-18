#!/usr/bin/env node
// r5d-worker's bin: npx and npm start it with Node; the worker runs on
// Bun. It starts main.mjs with Bun, or says how to install Bun. main.mjs stays
// the worker's entry for its own restarts and its updater. The front door
// `otti-worker` starts it the same way (front-door.ts).
import { launchWorker } from "./front-door";

await launchWorker();
