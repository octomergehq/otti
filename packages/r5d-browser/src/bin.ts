#!/usr/bin/env node
// r5d-browser's bin: npx and npm start it with Node; the browser client
// runs on Bun. It starts main.mjs with Bun, or says how to install Bun.
// main.mjs stays the client's entry for its own restarts and its updater. The
// front door `otti-browser` starts it the same way (front-door.ts).
import { launchBrowser } from "./front-door";

await launchBrowser();
