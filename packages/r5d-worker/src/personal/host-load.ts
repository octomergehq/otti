import { statfsSync } from "node:fs";
import os from "node:os";
import type { WorkerLoadReport } from "@ricsam/r5d-api/worker-capacity";
import { prepareHostMemory, readHostMemory } from "../host-memory";

/** Loads what `sampleHostLoad` needs, once per process (`prepareHostMemory`). */
export const prepareHostLoad = prepareHostMemory;

/** The load of the worker's host, measured when the worker reports
 * its metadata: load averages and the CPUs this process may use, memory (a
 * container's limit when one applies; what the system reports available
 * otherwise, `readHostMemory`) and the file system holding `root`. A
 * measurement that fails is null; none of them ever fails the report. Cheap:
 * a few small reads, a sysctl on macOS and one statfs. macOS's memory is
 * known from the first report after `prepareHostLoad` completes. */
export function sampleHostLoad(root: string): Pick<WorkerLoadReport, "cpu" | "memory" | "disk"> {
  void prepareHostLoad();
  let cpu: WorkerLoadReport["cpu"] = null, disk: WorkerLoadReport["disk"] = null;
  try {
    // Windows reports no load average (always zeros).
    if (process.platform !== "win32") {
      const [load1 = 0, load5 = 0, load15 = 0] = os.loadavg();
      const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
      if (cores > 0) cpu = { cores, load1: round(load1), load5: round(load5), load15: round(load15) };
    }
  } catch {}
  const memory = readHostMemory();
  try {
    const stat = statfsSync(root);
    disk = { totalBytes: Number(stat.blocks) * Number(stat.bsize), availableBytes: Number(stat.bavail) * Number(stat.bsize) };
    if (!Number.isFinite(disk.totalBytes) || !Number.isFinite(disk.availableBytes)) disk = null;
  } catch {}
  return { cpu, memory: memory && { totalBytes: memory.totalBytes, availableBytes: memory.availableBytes }, disk };
}

const round = (value: number) => Math.round(value * 100) / 100;
