#!/usr/bin/env node
// r5d-macos-vm's bin. The front door `otti-macos-vm` runs the same entry as
// itself (front-door.ts).
import { runMacosVm } from "./front-door";

void runMacosVm();
