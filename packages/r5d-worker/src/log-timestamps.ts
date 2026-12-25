import { Console } from "node:console";
import fs from "node:fs";

/**
 * Times on the lines of the worker's log.
 *
 * The processes of `r5d-worker start` write its log to the stdout and stderr
 * the start was given: the Node launcher (`bin.ts`), the update launcher, the
 * life vest and the worker (`main.ts`), and the keeper
 * (`runtime/keeper-main.ts`). That output goes to a terminal, a file
 * (launchd's StandardOutPath, a redirect, nohup), the systemd journal or a
 * container's log, and only the last two record when each line was written.
 * So each of these processes starts every line it writes with the time: UTC,
 * ISO 8601 with milliseconds (`2026-11-07T17:00:00.123Z [r5d-worker] …`). A
 * stream whose log records the time itself gets none, so that no line carries
 * two:
 *
 * - **The journal.** systemd names the stream it connected to the journal in
 *   JOURNAL_STREAM (`<device>:<inode>`). Every process below the service
 *   inherits the variable, also one whose output goes elsewhere (an agent's
 *   command on a worker run as a systemd service has it, writing to the
 *   executor's sockets), so it counts only for the stream it names.
 * - **A container's log.** Container runtimes (containerd and so Kubernetes,
 *   Docker, Podman, CRI-O) collect a container's output through pipes. In a
 *   container (Kubernetes' KUBERNETES_SERVICE_HOST, which a pod has even
 *   without service links, Docker's /.dockerenv, Podman's /run/.containerenv),
 *   a stream that is a pipe is the container's log (`kubectl logs
 *   --timestamps`, `docker logs -t`). A file or a terminal there is not, nor a
 *   socket, such as an agent's command's output.
 *
 * OTTI_LOG_TIMESTAMPS=on stamps every line wherever it goes and off none; auto,
 * or nothing, decides as above. Each process decides by itself, from its
 * environment and the streams it inherited, so nothing is added to the
 * environment, which agents' commands inherit (`hostEnvironment`). What goes
 * through `process.stdout`, `process.stderr` and the console is stamped (Bun's
 * console writes to the descriptors itself, so its methods are routed through
 * the streams); a crash report Bun prints itself is not. A keeper an earlier
 * release started keeps its unstamped lines until it is replaced.
 *
 * A log that is a file also ends none of these processes when its disk is full
 * (`outliveFullDisk`).
 */
export const LOG_TIMESTAMPS_VARIABLE = "OTTI_LOG_TIMESTAMPS";

export type LogTimestampsSetting = "on" | "off" | "auto";

/** OTTI_LOG_TIMESTAMPS: on (or true, 1, yes), off (false, 0, no), or auto when
 * unset or empty; null for anything else. */
export function parseLogTimestamps(value: string | undefined): LogTimestampsSetting | null {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "" || normalized === "auto") return "auto";
  if (["on", "true", "1", "yes"].includes(normalized)) return "on";
  if (["off", "false", "0", "no"].includes(normalized)) return "off";
  return null;
}

/** A log that records the time of each line itself. */
export type TimedLog = "journal" | "container";

export type StreamProbe = { fstat(fd: number): fs.BigIntStats; exists(path: string): boolean };
const HOST: StreamProbe = { fstat: (fd) => fs.fstatSync(fd, { bigint: true }), exists: (path) => fs.existsSync(path) };

/** Which log that records the time of each line itself, if any, file
 * descriptor `fd` writes to. */
export function timedLog(fd: number, env: NodeJS.ProcessEnv = process.env, probe: StreamProbe = HOST): TimedLog | null {
  let stat: fs.BigIntStats;
  try {
    stat = probe.fstat(fd);
  } catch {
    // Closed or unknown: nothing tells that it records times.
    return null;
  }
  const journal = /^(\d+):(\d+)$/.exec(env.JOURNAL_STREAM?.trim() ?? "");
  if (journal && BigInt(journal[1]!) === stat.dev && BigInt(journal[2]!) === stat.ino) return "journal";
  if (stat.isFIFO() && (!!env.KUBERNETES_SERVICE_HOST || probe.exists("/.dockerenv") || probe.exists("/run/.containerenv"))) return "container";
  return null;
}

/** The start of a stamped line. */
export const logTimestamp = (date: Date) => `${date.toISOString()} `;

/** `text` with `prefix` at the start of each line it begins: at its start when
 * the stream is at the start of a line, and after each line end that more
 * text follows. */
export function stampText(text: string, prefix: string, atLineStart: boolean): string {
  if (!text) return text;
  let out = atLineStart ? prefix : "";
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1 && end < text.length - 1; end = text.indexOf("\n", start)) {
    out += text.slice(start, end + 1) + prefix;
    start = end + 1;
  }
  return out + text.slice(start);
}

/** `stampText` for bytes: written chunks may split a character, never a line end. */
export function stampBytes(bytes: Uint8Array, prefix: string, atLineStart: boolean): Uint8Array {
  if (!bytes.length) return bytes;
  const stamp = Buffer.from(prefix);
  const parts: Uint8Array[] = atLineStart ? [stamp] : [];
  let start = 0;
  for (let end = bytes.indexOf(10); end !== -1 && end < bytes.length - 1; end = bytes.indexOf(10, start)) {
    parts.push(bytes.subarray(start, end + 1), stamp);
    start = end + 1;
  }
  parts.push(bytes.subarray(start));
  return Buffer.concat(parts);
}

type WriteCallback = (error?: Error | null) => void;

/** Stamps the lines of everything written to `stream` from now on. */
function stampWrites(stream: NodeJS.WriteStream, now: () => Date) {
  const write = stream.write;
  let atLineStart = true;
  const stamped = (chunk: unknown, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean => {
    if (typeof chunk === "string" && chunk) {
      // A string in another encoding (hex, base64) is bytes in disguise.
      if (typeof encoding === "string" && !/^utf-?8$/i.test(encoding)) return stamped(Buffer.from(chunk, encoding), callback);
      const out = stampText(chunk, logTimestamp(now()), atLineStart);
      atLineStart = chunk.endsWith("\n");
      return write.call(stream, out, encoding as BufferEncoding, callback);
    }
    if (chunk instanceof Uint8Array && chunk.length) {
      const out = stampBytes(chunk, logTimestamp(now()), atLineStart);
      atLineStart = chunk[chunk.length - 1] === 10;
      return write.call(stream, out, encoding as BufferEncoding, callback);
    }
    return write.call(stream, chunk as string, encoding as BufferEncoding, callback);
  };
  stream.write = stamped as NodeJS.WriteStream["write"];
}

/** A line that a log file does not take (its disk is full, say) is lost, and
 * the next ones are written once there is room. By default such a write ends
 * the process: a worker's keeper would end with everything it runs. */
function outliveFullDisk(stream: NodeJS.WriteStream, fd: number, probe: StreamProbe) {
  try {
    if (!probe.fstat(fd).isFile()) return;
  } catch {
    return;
  }
  stream.on("error", () => {});
}

/** The console methods that write: all of them but the profiler's. */
const CONSOLE_METHODS = [
  "log",
  "info",
  "debug",
  "warn",
  "error",
  "trace",
  "dir",
  "dirxml",
  "table",
  "assert",
  "count",
  "countReset",
  "group",
  "groupCollapsed",
  "groupEnd",
  "time",
  "timeEnd",
  "timeLog",
] as const;

/** Bun's console writes to file descriptors 1 and 2 itself, past the streams'
 * `write`; a node:console Console writes through it. */
function routeConsole() {
  const routed = new Console({ stdout: process.stdout, stderr: process.stderr }) as unknown as Record<string, unknown>;
  const target = console as unknown as Record<string, unknown>;
  for (const name of CONSOLE_METHODS) {
    const method = routed[name];
    if (typeof method === "function") target[name] = method.bind(routed);
  }
}

export type LogTimestamps = {
  setting: LogTimestampsSetting;
  /** OTTI_LOG_TIMESTAMPS when it is none of the values it takes (auto applies). */
  invalid: string | null;
  /** Whether this process's lines on stdout and stderr carry their time. */
  stdout: boolean;
  stderr: boolean;
};

const INSTALLED = Symbol.for("r5d.logTimestamps");

/** Starts each line this process writes to stdout and stderr with its time,
 * as OTTI_LOG_TIMESTAMPS and where each stream goes decide, and lets no line a
 * log file does not take end it. Once per process: a later call returns the
 * first one's outcome. */
export function stampLogLines(env: NodeJS.ProcessEnv = process.env, probe: StreamProbe = HOST, now: () => Date = () => new Date()): LogTimestamps {
  const holder = globalThis as unknown as Record<symbol, LogTimestamps | undefined>;
  const installed = holder[INSTALLED];
  if (installed) return installed;
  const value = env[LOG_TIMESTAMPS_VARIABLE];
  const parsed = parseLogTimestamps(value);
  const setting = parsed ?? "auto";
  const stamps = (fd: number) => setting === "on" || (setting === "auto" && timedLog(fd, env, probe) === null);
  const outcome: LogTimestamps = { setting, invalid: parsed === null ? (value ?? null) : null, stdout: stamps(1), stderr: stamps(2) };
  holder[INSTALLED] = outcome;
  outliveFullDisk(process.stdout, 1, probe);
  outliveFullDisk(process.stderr, 2, probe);
  if (outcome.stdout) stampWrites(process.stdout, now);
  if (outcome.stderr) stampWrites(process.stderr, now);
  if ((outcome.stdout || outcome.stderr) && process.versions.bun) routeConsole();
  return outcome;
}
