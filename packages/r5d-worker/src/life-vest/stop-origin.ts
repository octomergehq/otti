import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { parseProcStat } from "./processes";

const run = promisify(execFile);

/**
 * Who or what asked for a stop. A signal arrives without its sender,
 * so the life vest and the worker log what they can establish when one comes:
 *
 * - **systemd.** A process of a systemd service (its cgroup names the unit)
 *   asks systemd for the unit's job: with a `restart` or `stop` job (or the
 *   unit deactivating), systemd sends the signal. The `systemctl` command
 *   that asked for the job, which waits for it by default, is named with the
 *   two processes it runs under, such as needrestart and the package upgrade
 *   that ran it; a machine shutting down is named too.
 * - **A terminal.** SIGINT or SIGHUP of a process with a terminal: Ctrl+C,
 *   or the terminal closing. On Windows both come from the console alone.
 * - Otherwise its sender is unknown: a person, a script or an agent's command
 *   (kill, pkill, killall), or in a container its runtime's stop.
 *
 * It takes at most a few seconds (`systemctl`'s timeout) and never throws: a
 * question it cannot ask is left out.
 */
export async function stopSignalOrigin(signal: NodeJS.Signals, options: { environment?: NodeJS.ProcessEnv; terminal?: boolean } = {}): Promise<string> {
  const environment = options.environment ?? process.env;
  const terminal = options.terminal ?? !!(process.stdin?.isTTY || process.stdout?.isTTY || process.stderr?.isTTY);
  if (process.platform === "win32") return signal === "SIGHUP" ? "its window closed, or its user signed out" : "Ctrl+C in its window, or from a program that shares it";
  let systemd: { sent: boolean; text: string } | null = null;
  if (process.platform === "linux") {
    try {
      systemd = await systemdOrigin(fs.readFileSync("/proc/self/cgroup", "utf8"), environment);
    } catch {
      // No cgroup to read: not a service, as far as anyone can tell.
    }
  }
  if (systemd?.sent) return systemd.text;
  if (terminal && signal === "SIGINT") return "Ctrl+C in its terminal (or kill -INT)";
  if (terminal && signal === "SIGHUP") return "its terminal closed (or kill -HUP)";
  if (systemd) return systemd.text;
  const container = fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv") || !!environment.KUBERNETES_SERVICE_HOST;
  return `${UNKNOWN_SENDER}${container ? "; in a container, its stop (docker stop, the deletion of its Pod) sends it too" : ""}`;
}

const UNKNOWN_SENDER = "its sender is unknown (a person, a script or an agent's command: kill, pkill, killall)";

/** The systemd service a process runs in, from its `/proc/self/cgroup`: the
 * innermost `.service` of its cgroup (cgroup v2's `0::` line, or v1's
 * `name=systemd` hierarchy), and whether a user's manager runs it (it is
 * below `user@<uid>.service`). Null outside a service, such as in a login
 * session's scope. */
export function systemdServiceOf(cgroup: string): { unit: string; user: boolean } | null {
  for (const line of cgroup.split("\n")) {
    const match = /^\d+:([^:]*):(\/.*)$/.exec(line.trim());
    if (!match || (match[1] !== "" && match[1] !== "name=systemd")) continue;
    const parts = match[2]!.split("/").filter(Boolean);
    const index = parts.findLastIndex((part) => part.endsWith(".service"));
    if (index < 0) continue;
    return { unit: parts[index]!, user: parts.slice(0, index).some((part) => /^user@\d+\.service$/.test(part)) };
  }
  return null;
}

/** A job as `systemctl list-jobs --no-legend` lists it: `ID UNIT TYPE STATE`. */
export function parseSystemdJobs(text: string): Array<{ id: string; unit: string; type: string }> {
  const jobs: Array<{ id: string; unit: string; type: string }> = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+\S+\s*$/.exec(line);
    if (match) jobs.push({ id: match[1]!, unit: match[2]!, type: match[3]! });
  }
  return jobs;
}

const SHUTDOWN_TARGETS = new Set(["shutdown.target", "reboot.target", "poweroff.target", "halt.target", "kexec.target", "soft-reboot.target"]);
/** The `systemctl` verbs that end a unit's processes. */
const ENDING_VERBS = new Set(["restart", "stop", "try-restart", "reload-or-restart", "try-reload-or-restart", "condrestart", "force-reload", "kill", "isolate"]);

/** What systemd tells of a stop of the service this process runs in, and
 * whether systemd sent it (`sent`: a job or a deactivating unit, or a
 * `systemctl kill` of it that still runs); null outside a service. */
async function systemdOrigin(cgroup: string, environment: NodeJS.ProcessEnv): Promise<{ sent: boolean; text: string } | null> {
  const service = systemdServiceOf(cgroup);
  if (!service) return null;
  const { unit, user } = service;
  const scope = user ? ["--user"] : [];
  const ask = async (args: string[]) =>
    (await run("systemctl", [...scope, ...args, "--no-pager"], { timeout: 3_000, maxBuffer: 1024 * 1024, env: { ...environment, LC_ALL: "C", SYSTEMD_COLORS: "0", SYSTEMD_PAGER: "" } })).stdout;
  let jobs: Array<{ id: string; unit: string; type: string }>, state = "";
  try {
    [jobs, state] = await Promise.all([
      ask(["list-jobs", "--no-legend"]).then(parseSystemdJobs),
      ask(["show", unit, "--property=ActiveState", "--value"]).then((text) => text.trim()),
    ]);
  } catch {
    return { sent: false, text: `this process runs as systemd unit ${unit}, whose jobs could not be read; ${UNKNOWN_SENDER}` };
  }
  const job = jobs.find((entry) => entry.unit === unit);
  const requesters = systemctlRequesters(unit);
  const named = (chains: ProcessFacts[][]) => chains.slice(0, 2).map((chain) => chain.map(describeProcess).join(", run by ")).join("; and of ");
  if (!job && state !== "deactivating") {
    // `systemctl kill` signals a unit's processes without a job.
    if (requesters.length) return { sent: true, text: `systemd signals ${unit} at the request of ${named(requesters)}` };
    return { sent: false, text: `not from systemd, which is not stopping ${unit} (${state || "state unknown"}); ${UNKNOWN_SENDER}` };
  }
  const doing = job?.type === "restart" || job?.type === "try-restart" ? "restarting" : "stopping";
  const shutdown = jobs.find((entry) => SHUTDOWN_TARGETS.has(entry.unit));
  const asked = requesters.length
    ? `, at the request of ${named(requesters)}`
    : shutdown ? `: the machine is shutting down (${shutdown.unit})` : "; no systemctl command that asked for it still runs";
  return { sent: true, text: `systemd is ${doing} ${unit}${job ? ` (job ${job.id})` : ""}${asked}` };
}

type ProcessFacts = { pid: number; ppid: number; uid: number | null; command: string };

/** The running `systemctl` commands that name `unit` with a verb that ends
 * its processes, each with the two processes above it. Linux only (`/proc`),
 * any user's processes as far as this user may read them. */
function systemctlRequesters(unit: string): ProcessFacts[][] {
  const names = new Set([unit, unit.replace(/\.service$/, "")]);
  const chains: ProcessFacts[][] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return chains;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let argv: string[];
    try {
      argv = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
    } catch {
      continue;
    }
    if (path.basename(argv[0] ?? "") !== "systemctl" || !argv.some((arg) => ENDING_VERBS.has(arg)) || !argv.some((arg) => names.has(arg))) continue;
    const chain: ProcessFacts[] = [];
    for (let pid = Number(name); pid > 1 && chain.length < 3; ) {
      const facts = processFacts(pid);
      if (!facts) break;
      chain.push(facts);
      pid = facts.ppid;
    }
    if (chain.length) chains.push(chain);
    if (chains.length >= 4) break;
  }
  return chains;
}

function processFacts(pid: number): ProcessFacts | null {
  try {
    const stat = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (!stat) return null;
    const uid = /^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
    const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
    return { pid, ppid: stat.ppid, uid: uid === undefined ? null : Number(uid), command: command || `[${pid}]` };
  } catch {
    return null;
  }
}

let users: Map<number, string> | null = null;
function userName(uid: number | null): string {
  if (uid === null) return "user unknown";
  if (!users) {
    users = new Map();
    try {
      for (const line of fs.readFileSync("/etc/passwd", "utf8").split("\n")) {
        const [name, , id] = line.split(":");
        if (name && id && /^\d+$/.test(id)) users.set(Number(id), name);
      }
    } catch {
      // Named by number.
    }
  }
  return users.get(uid) ?? `uid ${uid}`;
}

const describeProcess = (facts: ProcessFacts) =>
  `PID ${facts.pid} (${userName(facts.uid)}: ${facts.command.replace(/\s+/g, " ").slice(0, 160)}${facts.command.length > 160 ? "…" : ""})`;
