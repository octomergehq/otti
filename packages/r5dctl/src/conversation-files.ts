/**
 * `conversation files` and `conversation file`: the files a
 * conversation recorded (those its messages linked, attached or saved with a
 * browser download or a page export, each with its size and SHA-256 as it was
 * then), and one of them fetched as exactly those bytes.
 *
 * The server serves only recorded bytes: its content routes pin every read to
 * the record's SHA-256 (`x-r5d-file-version: sha256:<hex>`). Here the bytes
 * are hashed while they are written to a temporary file beside the
 * destination, and the file is moved into place only when its size and
 * SHA-256 are the recorded file's; anything else deletes it, and nothing is
 * saved. A default destination never replaces a different file. The command
 * itself (cli.ts) finds a teammate's session through its team, and a
 * conversation published to the web on its public routes, as the other
 * conversation reads do.
 */
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";
import { stdoutReader } from "@ricsam/r5d-api/unread-output";
import {
  R5dctlApiError,
  r5dctlErrorCode,
  sessionLinkTarget,
  type R5dctlConversationFile,
  type R5dctlConversationFileContent,
  type R5dctlConversationFilesPage,
  type R5dctlConversationFileTarget,
} from "@ricsam/r5d-api";

export type R5dctlConversationFilesCommand =
  | { kind: "list"; sessionId: string; all: boolean }
  | { kind: "get"; sessionId: string; target: R5dctlConversationFileTarget; output?: string };

/** A record's ID, as `conversation files` lists it: `f` and 40 hex digits. Anything else names a file by its path. */
export const CONVERSATION_FILE_ID = /^f[0-9a-f]{40}$/;
/** A node ID, as the server takes one (its RuntimeId). */
const NODE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/;
/** The longest path the server takes. */
const PATH_MAX = 4096;
/** The first page `conversation files` prints; --all and lookups read pages of the server's most. */
export const FIRST_PAGE_FILES = 100;
export const PAGE_FILES = 200;
/** How many pages a lookup of a downloaded file's record reads at most (40,000 records). */
const LOOKUP_PAGES = 200;
/** How long a download goes without a byte before it stops: well past the 90 s the server gives a worker's slowest read. */
export const DOWNLOAD_IDLE_MS = 5 * 60_000;
/** How many numbered names (`<stem>-<n><ext>`) a default destination tries before it asks for --output. */
const NUMBERED_NAMES = 999;

type Env = Readonly<Record<string, string | undefined>>;

type Operands = { positionals: string[]; values: Map<string, string>; flags: Set<string> };

function parseOperands(args: readonly string[], valueFlags: readonly string[], booleanFlags: readonly string[], family: string): Operands {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  let options = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && booleanFlags.includes(arg)) {
      if (flags.has(arg)) throw new CliValidationError(`${arg} may only be provided once`);
      flags.add(arg);
      continue;
    }
    const inline = options ? valueFlags.find((flag) => arg.startsWith(`${flag}=`)) : undefined;
    const flag = inline ?? (options && valueFlags.includes(arg) ? arg : undefined);
    if (flag) {
      if (values.has(flag)) throw new CliValidationError(`${flag} may only be provided once`);
      const value = inline ? arg.slice(flag.length + 1) : args[++index];
      if (value === undefined || value === "" || (!inline && (value === "--" || valueFlags.includes(value)))) throw new CliValidationError(`Missing value for ${flag}`);
      values.set(flag, value);
      continue;
    }
    // A lone `-` is an operand, never a flag.
    if (options && arg.startsWith("-") && arg !== "-") throw new CliValidationError(`Unknown ${family} flag: ${arg}`);
    positionals.push(arg);
  }
  return { positionals, values, flags };
}

/** The session the command reads, -s or its first operand (-s and the same session again, by its ID or its link, is
 * fine), and the operands after it. */
function sessionOperand(positionals: readonly string[], session: string | undefined): [string | undefined, string[]] {
  if (!session) return [positionals[0], positionals.slice(1)];
  const first = positionals[0];
  const same = first !== undefined && (first === session || (sessionLinkTarget(first)?.sessionId ?? first) === (sessionLinkTarget(session)?.sessionId ?? session));
  return [session, same ? positionals.slice(1) : [...positionals]];
}

/** `conversation files <session-id> [--all]` and `conversation file <session-id> <path-or-file-id> [--node <node-id>] [--output <path>|-]`. */
export function parseConversationFilesCommand(subcommand: "files" | "file", args: readonly string[], session: string | undefined): R5dctlConversationFilesCommand {
  if (subcommand === "files") {
    const { positionals, flags } = parseOperands(args, [], ["--all"], "conversation files");
    const [sessionId, rest] = sessionOperand(positionals, session);
    if (!sessionId) throw new CliValidationError("Session id is required for `conversation files`");
    if (rest.length) throw new CliValidationError(`Unexpected conversation files argument: ${rest[0]}`);
    return { kind: "list", sessionId, all: flags.has("--all") };
  }
  const { positionals, values } = parseOperands(args, ["--node", "--output"], [], "conversation file");
  const [sessionId, rest] = sessionOperand(positionals, session);
  if (!sessionId) throw new CliValidationError("Session id is required for `conversation file`");
  const [given, extra] = rest;
  if (given === undefined)
    throw new CliValidationError("A file's ID or path is required for `conversation file`: `conversation files <session-id>` lists the conversation's recorded files with both");
  if (extra !== undefined) throw new CliValidationError(`Unexpected conversation file argument: ${extra}`);
  const output = values.get("--output");
  return { kind: "get", sessionId, target: conversationFileTargetOf(given, values.get("--node")), ...(output !== undefined ? { output } : {}) };
}

/** A control character, as the server refuses one in a path (below U+0020, and U+007F). */
const hasControlCharacter = (value: string) => [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** A path as a conversation links a file, which the server looks records up by: rooted, without control characters. */
function isLinkedPath(value: string): boolean {
  if (!value || value.length > PATH_MAX || value.startsWith("//") || value.includes("\\") || hasControlCharacter(value)) return false;
  return value.startsWith("/") || value.startsWith("~/") || value.startsWith("$OTTI_ROOT/");
}

/** What `conversation file` names: a record by its ID, or the link that names one, its path and, with --node, its message. */
export function conversationFileTargetOf(given: string, node?: string): R5dctlConversationFileTarget {
  if (CONVERSATION_FILE_ID.test(given)) {
    if (node !== undefined) throw new CliValidationError("--node goes with a path: a file ID names its record already");
    return { id: given };
  }
  const linked = given.startsWith("file:///") ? given.slice("file://".length) : given;
  if (!isLinkedPath(linked))
    throw new CliValidationError(
      `${given} is neither a file ID (f and 40 hex digits) nor a path as a conversation links a file ($OTTI_ROOT/…, /… or ~/…): \`conversation files <session-id>\` lists the conversation's recorded files with both`,
    );
  if (node !== undefined && !NODE_ID.test(node)) throw new CliValidationError(`Invalid --node: ${node} (a node ID, as conversation overview and inspect-node print them)`);
  return { path: linked, ...(node !== undefined ? { nodeId: node } : {}) };
}

/**
 * The paths a conversation may have recorded for the one given, in the order
 * they are asked for: as given, then as the shell may have turned a recorded
 * path into it before otti ran. Unquoted, an agent's shell expands
 * `$OTTI_ROOT` (and `~`) into its own host path and `$OTTI_SESSION_ID` into
 * its own session, where a recorded link keeps them as its message wrote
 * them; and a link may name the conversation's artifacts folder by its
 * session ID or by `$OTTI_SESSION_ID`. Each is asked for only when the ones
 * before it name no record.
 */
export function recordedPathCandidates(given: string, context: { sessionId: string; env: Env }): string[] {
  const candidates = [given];
  const add = (value: string | null) => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  const root = context.env.OTTI_ROOT?.trim().replace(/\/+$/, "");
  const portable = root && path.isAbsolute(root) && given.startsWith(`${root}/`) ? `$OTTI_ROOT/${given.slice(root.length + 1)}` : null;
  add(portable);
  const own = context.env.OTTI_SESSION_ID?.trim();
  for (const value of [given, portable]) {
    const match = value ? /^\$OTTI_ROOT\/(artifacts|memory)\/([^/]+)\/(.+)$/.exec(value) : null;
    if (!match) continue;
    const [, folder, segment, rest] = match;
    if (segment === "$OTTI_SESSION_ID") add(`$OTTI_ROOT/${folder}/${context.sessionId}/${rest}`);
    else if (segment === context.sessionId || (own && segment === own)) add(`$OTTI_ROOT/${folder}/$OTTI_SESSION_ID/${rest}`);
  }
  const home = context.env.HOME?.trim().replace(/\/+$/, "");
  if (home && path.isAbsolute(home) && given.startsWith(`${home}/`)) add(`~/${given.slice(home.length + 1)}`);
  return candidates;
}

/** Whether a content route's refusal says that no record names the file. */
export function isNotRecorded(error: unknown): boolean {
  return error instanceof R5dctlApiError && error.status === 404 && r5dctlErrorCode(error) === "not_recorded";
}

/**
 * A recorded file's content by `target`, and the target that named it. A
 * path no record names is asked for again in the forms of `candidates`
 * (`recordedPathCandidates`); any other answer, a refusal too, ends it. When
 * none names a record, the refusal of the path as given.
 */
export async function readRecordedFile<T>(
  target: R5dctlConversationFileTarget,
  candidates: readonly string[],
  read: (target: R5dctlConversationFileTarget) => Promise<T>,
): Promise<{ content: T; target: R5dctlConversationFileTarget }> {
  if ("id" in target) return { content: await read(target), target };
  let refusal: unknown;
  for (const candidate of candidates.length ? candidates : [target.path]) {
    const named = { ...target, path: candidate };
    try {
      return { content: await read(named), target: named };
    } catch (error) {
      if (!isNotRecorded(error)) throw error;
      refusal ??= error;
    }
  }
  throw refusal;
}

/** The SHA-256 a content answer pins its bytes to (`x-r5d-file-version: sha256:<hex>`), or null. */
export function pinnedSha256(version: string | null): string | null {
  return /^sha256:([a-f0-9]{64})$/.exec(version ?? "")?.[1] ?? null;
}

/** Every page of a conversation's files after `first`, read through `next`. */
export async function allConversationFiles(
  first: R5dctlConversationFilesPage,
  next: (cursor: string) => Promise<R5dctlConversationFilesPage>,
): Promise<R5dctlConversationFile[]> {
  const files = [...first.files];
  const seen = new Set<string>();
  for (let cursor = first.nextCursor; cursor && !seen.has(cursor); ) {
    seen.add(cursor);
    const page = await next(cursor);
    files.push(...page.files);
    cursor = page.nextCursor;
  }
  return files;
}

/**
 * The listed record of a downloaded file: by its ID, or among the records of
 * its path with the downloaded SHA-256, the newest, that of `nodeId` first
 * (the server also takes the model request a node's results name, which the
 * list doesn't show). Null when the pages read hold none.
 */
export async function findListedFile(
  first: R5dctlConversationFilesPage,
  next: (cursor: string) => Promise<R5dctlConversationFilesPage>,
  target: R5dctlConversationFileTarget,
  sha256: string,
): Promise<R5dctlConversationFile | null> {
  let fallback: R5dctlConversationFile | null = null;
  const seen = new Set<string>();
  let page: R5dctlConversationFilesPage | null = first;
  for (let pages = 1; page; pages += 1) {
    for (const file of page.files) {
      if ("id" in target) {
        if (file.id === target.id) return file;
        continue;
      }
      if (file.path !== target.path || file.sha256 !== sha256) continue;
      if (!target.nodeId || file.nodeId === target.nodeId) return file;
      fallback ??= file;
    }
    const cursor: string | null = page.nextCursor;
    if (!cursor || seen.has(cursor) || pages >= LOOKUP_PAGES) break;
    seen.add(cursor);
    page = await next(cursor);
  }
  return fallback;
}

/**
 * Stops a download: on Ctrl-C or SIGTERM (`user`), or when `touch` wasn't
 * called for `idleMs` (`idle`), until `stopIdleTimer`. `signal` goes to the
 * request; `dispose` ends it all.
 */
export type DownloadAbort = { signal: AbortSignal; touch(): void; stopIdleTimer(): void; reason(): "user" | "idle" | null; dispose(): void };

export function downloadAbort(idleMs: number = DOWNLOAD_IDLE_MS): DownloadAbort {
  const controller = new AbortController();
  let reason: "user" | "idle" | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: "user" | "idle") => {
    if (reason) return;
    reason = why;
    controller.abort();
  };
  const interrupted = () => stop("user");
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  const touch = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => stop("idle"), idleMs);
  };
  touch();
  return {
    signal: controller.signal,
    touch,
    stopIdleTimer: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    reason: () => reason,
    dispose() {
      if (timer) clearTimeout(timer);
      // bun-types 1.4.0 shadows Process's inherited listener-removal overloads;
      // remove via the generic EventEmitter surface.
      const processEvents: NodeJS.EventEmitter = process;
      processEvents.removeListener("SIGINT", interrupted);
      processEvents.removeListener("SIGTERM", interrupted);
    },
  };
}

/** Downloaded bytes in a temporary file, verified: their size and SHA-256 are the recorded file's. */
export type ReceivedFile = { temp: string; size: number; sha256: string };

async function writeAll(handle: fs.promises.FileHandle, bytes: Uint8Array): Promise<void> {
  for (let offset = 0; offset < bytes.byteLength; ) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (bytesWritten <= 0) throw new Error("Writing the downloaded file wrote nothing");
    offset += bytesWritten;
  }
}

/**
 * Streams a content answer's body into a new temporary file in `folder`
 * (created when missing), hashing it as it is written, and checks it against
 * the recorded `sha256` and `size` (null: the answer named none). A body
 * longer than the recorded size is cut off at once. Anything that fails,
 * the check too, deletes the temporary file and throws.
 */
export async function receiveConversationFile(
  content: Pick<R5dctlConversationFileContent, "body">,
  options: { folder: string; sha256: string; size: number | null; touch?: () => void },
): Promise<ReceivedFile> {
  fs.mkdirSync(options.folder, { recursive: true });
  const temp = path.join(options.folder, `.otti-${randomBytes(6).toString("hex")}.part`);
  const handle = await fs.promises.open(temp, "wx");
  const hash = createHash("sha256");
  const reader = content.body?.getReader();
  let size = 0;
  try {
    while (reader) {
      const chunk = await reader.read();
      if (chunk.done) break;
      options.touch?.();
      size += chunk.value.byteLength;
      if (options.size !== null && size > options.size)
        throw new CliValidationError(`The server sent more than the recorded file's ${options.size} bytes, so nothing was saved.`);
      hash.update(chunk.value);
      await writeAll(handle, chunk.value);
    }
    await handle.sync();
  } catch (error) {
    await reader?.cancel().catch(() => undefined);
    await handle.close().catch(() => undefined);
    fs.rmSync(temp, { force: true });
    throw error;
  }
  try {
    await handle.close();
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  const sha256 = hash.digest("hex");
  const problem =
    options.size !== null && size !== options.size ? `${size} bytes arrived, and the recorded file has ${options.size}`
      : sha256 !== options.sha256 ? `their SHA-256 is ${sha256}, the recorded file's is ${options.sha256}`
        : null;
  if (problem) {
    fs.rmSync(temp, { force: true });
    throw new CliValidationError(`The downloaded bytes are not the recorded file's: ${problem}. Nothing was saved.`);
  }
  return { temp, size, sha256 };
}

/** Deletes a received file that will not be placed. */
export function discardReceivedFile(received: ReceivedFile): void {
  fs.rmSync(received.temp, { force: true });
}

/**
 * Where `conversation file` saves: stdout (`--output -`, once verified), the
 * file --output names (replaced when it exists), or a free name in a folder:
 * one --output names, else an agent shell's own artifacts folder, else the
 * current directory.
 */
export type ConversationFileDestination = { kind: "stdout" } | { kind: "file"; path: string } | { kind: "folder"; path: string };

/** An agent shell's own artifacts folder, `$OTTI_ROOT/artifacts/$OTTI_SESSION_ID`; null outside one. */
export function agentArtifactsFolder(env: Env): string | null {
  const root = env.OTTI_ROOT?.trim();
  const session = env.OTTI_SESSION_ID?.trim();
  return root && path.isAbsolute(root) && session && NODE_ID.test(session) ? path.join(root, "artifacts", session) : null;
}

export function conversationFileDestination(output: string | undefined, env: Env, cwd: string): ConversationFileDestination {
  if (output === "-") return { kind: "stdout" };
  if (output === undefined) return { kind: "folder", path: agentArtifactsFolder(env) ?? cwd };
  const resolved = path.resolve(cwd, output);
  let folder = /[\\/]$/.test(output);
  if (!folder) {
    try {
      folder = fs.statSync(resolved).isDirectory();
    } catch {
      folder = false;
    }
  }
  return folder ? { kind: "folder", path: resolved } : { kind: "file", path: resolved };
}

/** The folder a download's temporary file goes in: beside its destination, so that moving it into place is a rename. */
export function temporaryFolder(destination: ConversationFileDestination): string {
  if (destination.kind === "stdout") return os.tmpdir();
  return destination.kind === "folder" ? destination.path : path.dirname(destination.path);
}

/** A path as an agent links it, `$OTTI_ROOT/…`, when it is in the shell's `OTTI_ROOT`; else null. */
export function agentPathOf(file: string, env: Env): string | null {
  const root = env.OTTI_ROOT?.trim();
  if (!root || !path.isAbsolute(root)) return null;
  const relative = path.relative(root, file);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? `$OTTI_ROOT/${relative.split(path.sep).join("/")}` : null;
}

function truncateUtf8(text: string, maxBytes: number): string {
  let result = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return result;
}

/**
 * A recorded file's name as a local file name: path separators and control
 * characters (and, on Windows, its reserved characters) become `-`, nothing
 * usable becomes `file`, and a long name keeps its extension within 240
 * bytes, which leaves room for `-<n>` within the 255 most filesystems hold.
 */
export function safeFileName(name: string): string {
  let value = name.replace(/[\p{Cc}/\\]/gu, "-");
  if (process.platform === "win32") value = value.replace(/[<>:"|?*]/g, "-").replace(/[. ]+$/, "");
  if (!value.trim() || value === "." || value === "..") return "file";
  if (Buffer.byteLength(value) <= 240) return value;
  const ext = path.extname(value);
  const keep = ext && Buffer.byteLength(ext) <= 32 ? ext : "";
  return `${truncateUtf8(keep ? value.slice(0, -keep.length) : value, 240 - Buffer.byteLength(keep))}${keep}`;
}

/** `<stem>-<n><ext>`: clip.mp4 → clip-1.mp4, .env → .env-1. */
export function numberedName(name: string, n: number): string {
  const ext = path.extname(name);
  return ext ? `${name.slice(0, -ext.length)}-${n}${ext}` : `${name}-${n}`;
}

/** Whether `file` is a regular file of exactly these bytes. */
async function holdsBytes(file: string, size: number, sha256: string): Promise<boolean> {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size !== size) return false;
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest("hex") === sha256;
  } catch {
    return false;
  }
}

/** Filesystems without hard links refuse `link` with these. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV"]);

/**
 * Moves a received file to the first free name of `name`, `<stem>-1<ext>`, …
 * in `folder`. A hard link claims a name only where nothing is (no other
 * writer can be overwritten); a name that holds these same bytes already is
 * the destination, and the received copy is dropped.
 */
async function placeInFolder(received: ReceivedFile, folder: string, name: string): Promise<{ path: string; reused: boolean }> {
  for (let n = 0; n <= NUMBERED_NAMES; n += 1) {
    const candidate = path.join(folder, n === 0 ? name : numberedName(name, n));
    try {
      fs.linkSync(received.temp, candidate);
      discardReceivedFile(received);
      return { path: candidate, reused: false };
    } catch (error) {
      const code = String((error as { code?: unknown } | null)?.code ?? "");
      const taken = code === "EEXIST" || (NO_HARD_LINKS.has(code) && fs.existsSync(candidate));
      if (taken) {
        if (await holdsBytes(candidate, received.size, received.sha256)) {
          discardReceivedFile(received);
          return { path: candidate, reused: true };
        }
        continue;
      }
      if (!NO_HARD_LINKS.has(code)) {
        discardReceivedFile(received);
        throw error;
      }
      // No hard links here: a rename, which another writer could race only in this instant.
      fs.renameSync(received.temp, candidate);
      return { path: candidate, reused: false };
    }
  }
  discardReceivedFile(received);
  throw new CliValidationError(`${name} and ${numberedName(name, 1)} to ${numberedName(name, NUMBERED_NAMES)} already hold other files in ${folder}: name the destination with --output <path>.`);
}

/** Writes `file` to stdout, or as much of it as somebody reads (`| head`). */
async function writeFileToStdout(file: string): Promise<void> {
  let failure: Error | null = null;
  const failed = (error: Error) => {
    failure = error;
  };
  process.stdout.on("error", failed);
  const handle = await fs.promises.open(file, "r");
  try {
    for (;;) {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      if (failure) throw failure;
      if (!process.stdout.write(buffer.subarray(0, bytesRead))) await once(process.stdout, "drain");
    }
    if (failure) throw failure;
  } catch (error) {
    if (!stdoutReader.aborted) throw error;
  } finally {
    await handle.close();
    const stdout: NodeJS.EventEmitter = process.stdout;
    stdout.removeListener("error", failed);
  }
}

/** Where a placed file is: its path (null on stdout), and whether an identical file there was kept instead. */
export type PlacedFile = { path: string | null; reused: boolean };

/** Puts a received file at its destination, under `name` in a folder; the temporary file never stays behind. */
export async function placeConversationFile(received: ReceivedFile, destination: ConversationFileDestination, name: string): Promise<PlacedFile> {
  if (destination.kind === "stdout") {
    try {
      await writeFileToStdout(received.temp);
    } finally {
      discardReceivedFile(received);
    }
    return { path: null, reused: false };
  }
  if (destination.kind === "file") {
    try {
      fs.renameSync(received.temp, destination.path);
    } catch (error) {
      discardReceivedFile(received);
      throw error;
    }
    return { path: destination.path, reused: false };
  }
  return await placeInFolder(received, destination.path, name);
}

/** Bytes as r5d states sizes (binary units): 512 bytes, 1.2 MiB. */
export function binaryBytes(bytes: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${bytes} bytes` : `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** A table cell: whitespace and controls escaped (`\x20`, `\t`, `\u0007`), as the session tables escape theirs. */
function tableCell(value: string): string {
  if (value === "") return '""';
  return value.replace(/[\\\s\p{Cc}]/gu, (char) => {
    if (char === "\\") return "\\\\";
    if (char === "\t") return "\\t";
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === " ") return "\\x20";
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

/** Whether a file's teammates may open it: yes (by the rule), by-hand (Share file), withdrawn (Stop sharing) or no. */
export function conversationFileSharedLabel(file: Pick<R5dctlConversationFile, "shared" | "sharing">): string {
  if (file.shared) return file.sharing === "shared" ? "by-hand" : "yes";
  return file.sharing === "withdrawn" ? "withdrawn" : "no";
}

/**
 * `conversation files`: one row per recorded file, newest first. The path
 * comes last and as it is (it may hold spaces), the other cells escaped.
 * `shared`: a teammate's session read through a team, `published`: a
 * conversation published to the web, read as anyone does; both list only the
 * files its owner shares.
 */
export function renderConversationFiles(files: readonly R5dctlConversationFile[], options: { shared: boolean; published?: boolean }): string {
  if (!files.length) {
    if (options.published) return "None of its recorded files is shared with its readers.\n";
    return options.shared ? "None of its recorded files is shared with you.\n" : "No recorded files.\n";
  }
  const headers = ["ID", "NAME", "KIND", "SIZE", "SHA256", "STATE", "SHARED", "RECORDED", "PATH"];
  const rows = files.map((file) => [
    ...[
      file.id,
      file.name,
      file.kind,
      file.size === null ? "-" : binaryBytes(file.size).replace(" bytes", "B").replace(" ", ""),
      file.sha256 ? file.sha256.slice(0, 12) : "-",
      file.state,
      conversationFileSharedLabel(file),
      Number.isNaN(Date.parse(file.recordedAt)) ? file.recordedAt : new Date(file.recordedAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ].map(tableCell),
    file.path.replace(/\p{Cc}/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
  ]);
  const records = [headers, ...rows];
  const widths = headers.map((_, index) => records.reduce((width, row) => Math.max(width, row[index]!.length), 0));
  return `${records.map((row) => row.map((cell, index) => (index === headers.length - 1 ? cell : cell.padEnd(widths[index]!))).join("  ")).join("\n")}\n`;
}

/** What `conversation files` adds on stderr: that more were recorded than the page shows, and how to fetch one. */
export function renderConversationFilesNote(page: { files: readonly unknown[]; nextCursor: string | null }, sessionId: string, cli: string): string {
  const lines: string[] = [];
  if (page.nextCursor) lines.push(`These are the newest ${page.files.length}; it recorded more: ${cli} conversation files ${sessionId} --all lists every one.`);
  if (page.files.length) lines.push(`Fetch one: ${cli} conversation file ${sessionId} <id>`);
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/** What `conversation file` prints when it saved the file (on stderr when the file went to stdout). */
export function renderConversationFileSaved(saved: { destination: string | null; agentPath: string | null; reused: boolean; size: number; sha256: string }): string {
  const size = `${saved.size} ${saved.size === 1 ? "byte" : "bytes"}${saved.size >= 1024 ? ` (${binaryBytes(saved.size)})` : ""}`;
  if (saved.destination === null) return `Wrote the file to stdout: ${size}, SHA-256 ${saved.sha256}, the recorded file's.\n`;
  return [
    `Saved: ${saved.agentPath ?? saved.destination}${saved.reused ? " (already there, the same bytes)" : ""}`,
    `Size: ${size}`,
    `SHA-256: ${saved.sha256} (the recorded file's)`,
  ].join("\n") + "\n";
}
