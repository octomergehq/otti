import path from "node:path";
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { syncDirectory } from "@ricsam/r5d-api/private-access";
import { RUN_UNREADABLE_CODE } from "@ricsam/r5d-api/worker-execution";
import type { OperationEnvelope } from "@ricsam/r5d-api/runtime-protocol";
import type { ExecutorStreamHandlers, HostExecutorClient } from "../runtime/client";
import { EXECUTOR_DISCARD_CAPABILITY, EXECUTOR_END_TIME_CAPABILITY, EXECUTOR_LAST_KNOWN_END_CAPABILITY, EXECUTOR_OUTPUT_BATCHED_CAPABILITY, EXECUTOR_START_CREDENTIALS_CAPABILITY, EXECUTOR_STORE_RECOVERY_CAPABILITY, ExecutorError, isDefiniteStartRejection, type DiscardResult, type RunIdentity, type RunReceipt, type StopReason } from "../runtime/protocol";
import { readPrivateJson, renamePatiently } from "../runtime/storage";
import { WorkspaceError } from "../runtime/workspace/contracts";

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
 * A keeper that can't record what it runs, since its store fails and stays
 * so, starts nothing new. It gets a successor the same way, at a start of the
 * worker or while it runs, and keeps the processes it has (executor-host.ts,
 * `replaceFailingKeeper`).
 *
 * `<root>/executor` is the first generation and a successor is
 * `<root>/executor-<n>`. `<root>/executor-generations.json` names the current
 * one and the earlier ones the worker still keeps, newest first; without it,
 * `executor` is the only one. Each generation's keeper listens on a socket of
 * its own (keeper-socket.ts). An earlier generation whose keeper of this
 * release holds no run any more (every run's output went to the server and
 * was forgotten, `discard`) is retired: its keeper stops, the file no longer
 * names it, and its directory is deleted (executor-host.ts).
 */

/** What this release requires of the keeper it gives new runs: an adopted
 * keeper without one of these, which still has live runs, gets a successor.
 * Output that never holds up the keeper (`host-output-batched-v1`); output
 * the worker can delete once its server keeps it (`host-output-discard-v1`): a
 * keeper without it would keep every new run's output for as long as it is
 * never idle; a store that may fail (`host-store-recovery-v1`): on a full
 * disk, a keeper without it ends what prints and starts nothing again; when
 * a run ended (`host-end-time-v1`): a run that ends under a keeper without it
 * while no worker process runs, as during an update, would end when the
 * worker is back; when a run was last known to run
 * (`host-last-known-end-v1`): so would one that goes down with a keeper
 * without it, however long the machine was off; and credentials inside the
 * start (`host-start-credentials-v1`): a keeper without it reads each
 * command's secrets from a file. */
export const REQUIRED_KEEPER_CAPABILITIES: readonly string[] = [
  EXECUTOR_OUTPUT_BATCHED_CAPABILITY,
  EXECUTOR_DISCARD_CAPABILITY,
  EXECUTOR_STORE_RECOVERY_CAPABILITY,
  EXECUTOR_END_TIME_CAPABILITY,
  EXECUTOR_LAST_KNOWN_END_CAPABILITY,
  EXECUTOR_START_CREDENTIALS_CAPABILITY,
];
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

/** Every generation with a directory under `root`, the ones recorded above and
 * one whose start did not finish; none where nothing was started yet. */
export function keeperGenerationsIn(root: string): string[] {
  try {
    return readdirSync(root).filter((name) => GenerationName.safeParse(name).success);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** The next generation's name: one past the highest in use. */
export function nextKeeperGeneration(generations: KeeperGenerations): string {
  const numbers = [generations.current, ...generations.previous].map((name) => (name === FIRST_KEEPER_GENERATION ? 0 : Number(name.slice("executor-".length))));
  return `executor-${Math.max(...numbers) + 1}`;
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
/** The earlier generations that are not open: `none`; ones that may answer
 * soon (`unanswered`: a keeper that listens and does not answer, or one that
 * is being replaced); or only ones whose keeper ended as it started, since it
 * can't open its store (`unreadable`). */
export type UnopenedGenerations = "none" | "unanswered" | "unreadable";
/** What a request about a run is refused with when its keeper can't open its
 * store: nothing of the request was done. */
const unreadableRun = () =>
  new WorkspaceError(
    RUN_UNREADABLE_CODE,
    "This worker can't read or stop this command now: the keeper that ran it can't open its files, which may be damaged. So it isn't known how the command ended. The worker tries to open them again by itself, at least every 30 minutes.",
    true,
  );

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
 * earlier generation cannot be asked (its keeper has not taken the worker's
 * current authority yet, as just after a start or the server's switch to
 * another release, or it is not open), the answer is `executor_unavailable`
 * instead: nothing was sent, try again. When
 * only generations whose keeper ends as it starts could not be asked, it is
 * `run_unreadable`, definitely: asking again soon changes nothing.
 */
export class RoutedExecutorClient {
  constructor(
    private readonly routes: () => { current: HostExecutorClient; previous: readonly EarlierKeeperRoute[]; unopened: UnopenedGenerations },
    /** The current keeper refused a start because its store fails, before it
     * admitted anything. Returns once a keeper takes new runs again (the same
     * one, or a successor), and throws the refusal to answer while none does,
     * or when the keeper that did (`refusals` before) refused it too. */
    private readonly recover: (refusal: ExecutorError, refusals: number) => Promise<void>,
    /** Hands a start to a keeper, with the credentials it references. */
    private readonly send: (client: HostExecutorClient, operation: OperationEnvelope) => Promise<RunReceipt>,
  ) {}
  private async route<T>(call: (client: HostExecutorClient) => Promise<T>): Promise<T> {
    const { current, previous, unopened } = this.routes();
    try {
      return await call(current);
    } catch (error) {
      if (!runNotFound(error) || (!previous.length && unopened === "none")) throw error;
      let unsure = unopened === "unanswered";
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
      throw unopened === "unreadable" ? unreadableRun() : error;
    }
  }
  async start(operation: OperationEnvelope): Promise<RunReceipt> {
    for (let refusals = 0; ; refusals++) {
      try {
        return await this.send(this.routes().current, operation);
      } catch (error) {
        // Nothing was admitted: the same start may go to another keeper.
        if (!isDefiniteStartRejection(error) || error.code !== "reconciliation_required") throw error;
        await this.recover(error, refusals);
      }
    }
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
  /**
   * Deletes settled runs' output, and with `forget` their receipts, in
   * whichever generation has them (`HostExecutorClient.discard`): the current
   * keeper first, then the runs it does not have to each earlier generation
   * in turn, newest first. A run is `missing` only once every generation was
   * asked and none had it. While one could not be asked (its keeper has not
   * taken this process's authority yet, is not open, or failed to answer),
   * the runs the others did not have stay `unanswered`; when one of them
   * lacks the command (an earlier release's keeper, until it is replaced),
   * they are refused `discard_unsupported`. Only the current keeper's own
   * failure fails the call.
   */
  async discard(runs: RunIdentity[], forget: boolean): Promise<DiscardResult> {
    const { current, previous, unopened } = this.routes();
    const result: Required<DiscardResult> = { discarded: [], missing: [], refused: [], unanswered: [] };
    let left = runs;
    // Why a generation was not asked, when one was not.
    const skipped: { reason: "unavailable" | "unsupported" | null } = { reason: unopened === "none" ? null : "unavailable" };
    const ask = async (client: HostExecutorClient, own: boolean) => {
      let answer: DiscardResult;
      try {
        answer = await client.discard(left, forget);
      } catch (error) {
        if (error instanceof ExecutorError && error.code === "discard_unsupported") skipped.reason = "unsupported";
        else if (own) throw error;
        else skipped.reason ??= "unavailable";
        return;
      }
      result.discarded.push(...answer.discarded);
      result.refused.push(...answer.refused);
      const missing = new Set(answer.missing);
      left = left.filter((run) => missing.has(run.operationId));
    };
    if (left.length) await ask(current, true);
    for (const route of previous) {
      if (!left.length) break;
      const client = route.client() ?? (await route.ready());
      if (client) await ask(client, false);
      else skipped.reason ??= "unavailable";
    }
    const ids = left.map((run) => run.operationId);
    if (!skipped.reason) result.missing.push(...ids);
    else if (skipped.reason === "unsupported") result.refused.push(...ids.map((operationId) => ({ operationId, code: "discard_unsupported" })));
    else result.unanswered.push(...ids);
    return result;
  }
}
