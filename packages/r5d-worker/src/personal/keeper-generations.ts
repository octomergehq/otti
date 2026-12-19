import path from "node:path";
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { syncDirectory } from "@ricsam/r5d-api/private-access";
import type { OperationEnvelope } from "@ricsam/r5d-api/runtime-protocol";
import type { ExecutorStreamHandlers, HostExecutorClient } from "../runtime/client";
import { EXECUTOR_OUTPUT_BATCHED_CAPABILITY, ExecutorError, WINDOWS_SOCKET_PATH_MAX, type RunIdentity, type StopReason } from "../runtime/protocol";
import { readPrivateJson, renamePatiently } from "../runtime/storage";

/**
 * Keeper generations (runtime/README.md, "Keeper generations").
 *
 * A start adopts a keeper that has live runs whatever its release, and
 * replaces a keeper of another release only once it is idle (keeper.ts). A
 * keeper that always has a run (a monitor, a dev server, a long `sleep`)
 * would never be replaced, however old its release. So when the keeper a
 * start adopts with live runs lacks what this release requires of a keeper
 * (`REQUIRED_KEEPER_CAPABILITIES`), the worker starts a successor beside it,
 * in a state directory of its own: every new run starts there, while the
 * earlier keeper keeps the processes it has, which are never interrupted.
 * Once they have ended, the worker replaces it with a keeper of its own
 * release in that same directory, which answers for its finished runs (their
 * receipts and output) for as long as the worker runs.
 *
 * `<root>/executor` is the first generation and a successor is
 * `<root>/executor-<n>`. `<root>/executor-generations.json` names the current
 * one and the earlier ones the worker still keeps, newest first; without it,
 * `executor` is the only one.
 */

/** What this release requires of the keeper it gives new runs: an adopted
 * keeper without one of these, which still has live runs, gets a successor. */
export const REQUIRED_KEEPER_CAPABILITIES: readonly string[] = [EXECUTOR_OUTPUT_BATCHED_CAPABILITY];
/** The capabilities a keeper lacks of those, by its executor hello. */
export const missingKeeperCapabilities = (capabilities: readonly string[]) =>
  REQUIRED_KEEPER_CAPABILITIES.filter((capability) => !capabilities.includes(capability));

export const FIRST_KEEPER_GENERATION = "executor";
const GENERATIONS_FILE = "executor-generations.json";
const GenerationName = z.string().regex(/^executor(?:-[1-9][0-9]{0,5})?$/);
export const KeeperGenerations = z
  .object({
    version: z.literal(1),
    current: GenerationName,
    /** Earlier generations whose keeper still runs processes or answers for
     * finished ones, newest first. */
    previous: z.array(GenerationName).max(64),
  })
  .strict()
  .refine((value) => new Set([value.current, ...value.previous]).size === value.previous.length + 1, "Each generation once");
export type KeeperGenerations = z.infer<typeof KeeperGenerations>;

/** The generations of the keeper under `root` (a worker's state directory). */
export function readKeeperGenerations(root: string): KeeperGenerations {
  try {
    return KeeperGenerations.parse(readPrivateJson(path.join(root, GENERATIONS_FILE)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, current: FIRST_KEEPER_GENERATION, previous: [] };
    throw new Error(`${path.join(root, GENERATIONS_FILE)} is unreadable (${error instanceof Error ? error.message : String(error)}); it names the keepers of this worker's processes, so the worker does not start without it`);
  }
}

/** Records the generations: a private file, replaced in one rename and made
 * durable before the worker relies on it. */
export function writeKeeperGenerations(root: string, generations: KeeperGenerations): void {
  const value = KeeperGenerations.parse(generations);
  const file = path.join(root, GENERATIONS_FILE);
  const temporary = `${file}.${randomBytes(6).toString("hex")}.next`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    renamePatiently(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncDirectory(root);
}

/** The next generation's name: one past the highest in use. */
export function nextKeeperGeneration(generations: KeeperGenerations): string {
  const numbers = [generations.current, ...generations.previous].map((name) => (name === FIRST_KEEPER_GENERATION ? 0 : Number(name.slice("executor-".length))));
  return `executor-${Math.max(...numbers) + 1}`;
}

/** Where a generation's keeper listens. On macOS and Linux, `<state>/<generation>/
 * executor.sock`. On Windows AF_UNIX takes at most 107 bytes of path, which
 * that layout exceeds for many roots (117 for a root in `%LOCALAPPDATA%\…`),
 * so the socket is `<root>\personal\<worker key>.sock` beside the worker's
 * state directory, in the root's private directory as well, and a later
 * generation's `<worker key>-<n>.sock`. */
export function keeperSocketPath(stateRoot: string, generation: string = FIRST_KEEPER_GENERATION): string {
  if (process.platform !== "win32") return path.join(stateRoot, generation, "executor.sock");
  const suffix = generation === FIRST_KEEPER_GENERATION ? "" : generation.slice("executor".length);
  const socketPath = path.join(path.dirname(stateRoot), `${path.basename(stateRoot)}${suffix}.sock`);
  if (Buffer.byteLength(socketPath) > WINDOWS_SOCKET_PATH_MAX)
    throw new Error(
      `The keeper's socket ${socketPath} is ${Buffer.byteLength(socketPath)} bytes long, and Windows takes at most ${WINDOWS_SOCKET_PATH_MAX}: start the remote with a shorter --root (at most ${WINDOWS_SOCKET_PATH_MAX - (Buffer.byteLength(socketPath) - Buffer.byteLength(path.dirname(path.dirname(stateRoot))))} bytes).`,
    );
  return socketPath;
}

/** A keeper's state directory, by its configuration file in a command line:
 * whether `command` runs keeper-main for one of the generations under
 * `stateRoot`. */
export function isKeeperCommand(command: string, stateRoot: string): boolean {
  if (!/keeper-main\.(?:mjs|ts)/.test(command)) return false;
  const prefix = path.join(stateRoot, FIRST_KEEPER_GENERATION);
  for (let at = command.indexOf(prefix); at >= 0; at = command.indexOf(prefix, at + 1)) {
    const rest = command.slice(at + prefix.length);
    if (new RegExp(`^(?:-[1-9][0-9]{0,5})?${escapeRegExp(path.sep)}keeper\\.json(?:\\s|$)`).test(rest)) return true;
  }
  return false;
}
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const runNotFound = (error: unknown) => error instanceof ExecutorError && error.code === "run_not_found";

/** An earlier generation as the routed client reaches it: its client once
 * its keeper took this process's authority, and a wait for that (null when
 * it does not come in time). */
export type EarlierKeeperRoute = { client(): HostExecutorClient | null; ready(): Promise<HostExecutorClient | null> };

/**
 * The executor client of a worker with more than one keeper generation, for
 * the workspace authority and a remote: a new run starts with the current
 * keeper; every other request about a run goes to the current keeper first
 * and, when it has no such run, to the earlier generations, newest first.
 * Operation IDs are unique, and a start the worker repeats is only ever a
 * receipt query (the authority and the remote record a run before they start
 * it), so a run is never started twice across generations.
 *
 * `run_not_found` is a definite answer (nothing was sent, the run is listed
 * as unknown), so it is given only when every generation said so. While an
 * earlier generation cannot be asked (its keeper has not taken this
 * process's authority yet, as just after a start, or it is not open), the
 * answer is `executor_unavailable` instead: nothing was sent, try again.
 */
export class RoutedExecutorClient {
  constructor(private readonly routes: () => { current: HostExecutorClient; previous: readonly EarlierKeeperRoute[]; complete: boolean }) {}
  private async route<T>(call: (client: HostExecutorClient) => Promise<T>): Promise<T> {
    const { current, previous, complete } = this.routes();
    try {
      return await call(current);
    } catch (error) {
      if (!runNotFound(error) || (!previous.length && complete)) throw error;
      let unsure = !complete;
      for (const route of previous) {
        const client = route.client() ?? (await route.ready());
        if (!client) {
          unsure = true;
          continue;
        }
        try {
          return await call(client);
        } catch (earlier) {
          if (!runNotFound(earlier)) throw earlier;
        }
      }
      if (unsure) throw new ExecutorError("executor_unavailable", "An earlier keeper of this worker, which may hold this run, does not answer yet; nothing was sent to it");
      throw error;
    }
  }
  start(operation: OperationEnvelope) {
    return this.routes().current.start(operation);
  }
  poll(run: RunIdentity, stdoutOffset = 0, stderrOffset = 0, maxBytes = 32768, options: { attach?: boolean; ordered?: boolean; tail?: boolean } = {}) {
    return this.route((client) => client.poll(run, stdoutOffset, stderrOffset, maxBytes, options));
  }
  write(run: RunIdentity, actionId: string, data: string, eof = false) {
    return this.route((client) => client.write(run, actionId, data, eof));
  }
  resize(run: RunIdentity, actionId: string, cols: number, rows: number) {
    return this.route((client) => client.resize(run, actionId, cols, rows));
  }
  cancel(run: RunIdentity, actionId: string, reason?: StopReason) {
    return this.route((client) => client.cancel(run, actionId, reason));
  }
  release(run: RunIdentity) {
    return this.route((client) => client.release(run));
  }
  input(run: RunIdentity, data?: string, resize?: { cols: number; rows: number }) {
    return this.route((client) => client.input(run, data, resize));
  }
  subscribe(run: RunIdentity, offset: number, handlers: ExecutorStreamHandlers) {
    return this.route((client) => client.subscribe(run, offset, handlers));
  }
}
