import path from "node:path";
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { syncDirectory } from "@ricsam/r5d-api/private-access";
import { RUN_UNREADABLE_CODE } from "@ricsam/r5d-api/worker-execution";
import type { OperationEnvelope, OwnershipFence } from "@ricsam/r5d-api/runtime-protocol";
import type { ExecutorStreamHandlers, HostExecutorClient } from "../runtime/client";
import { EXECUTOR_DISCARD_CAPABILITY, EXECUTOR_END_TIME_CAPABILITY, EXECUTOR_LAST_KNOWN_END_CAPABILITY, EXECUTOR_MEMORY_GUARD_CAPABILITY, EXECUTOR_OUTPUT_BATCHED_CAPABILITY, EXECUTOR_START_CREDENTIALS_CAPABILITY, EXECUTOR_STORE_RECOVERY_CAPABILITY, EXECUTOR_UNWAITED_STORE_CAPABILITY, ExecutorError, isDefiniteStartRejection, type DiscardResult, type RunIdentity, type RunReceipt, type StopReason } from "../runtime/protocol";
import { readPrivateJson, renamePatiently } from "../runtime/storage";
import { runNotFound } from "../runtime/waiting-start";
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
 * without it, however long the machine was off; credentials inside the
 * start (`host-start-credentials-v1`): a keeper without it reads each
 * command's secrets from a file; an eye on the machine's memory
 * (`host-memory-guard-v1`): under a keeper without it, commands that use up
 * the memory freeze the machine; and records that rarely wait for the disk
 * (`host-store-unwaited-v1`): a keeper without it stands still at each of
 * them while another program fills the disk. */
export const REQUIRED_KEEPER_CAPABILITIES: readonly string[] = [
  EXECUTOR_OUTPUT_BATCHED_CAPABILITY,
  EXECUTOR_DISCARD_CAPABILITY,
  EXECUTOR_STORE_RECOVERY_CAPABILITY,
  EXECUTOR_END_TIME_CAPABILITY,
  EXECUTOR_LAST_KNOWN_END_CAPABILITY,
  EXECUTOR_START_CREDENTIALS_CAPABILITY,
  EXECUTOR_MEMORY_GUARD_CAPABILITY,
  EXECUTOR_UNWAITED_STORE_CAPABILITY,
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

/** Whether a keeper refused a request for the authority it named: it has
 * another one by now, or that one lapsed. It checks this before anything else,
 * so nothing of the request was done. */
const authorityRefused = (error: unknown) => error instanceof ExecutorError && ["stale_fence", "forbidden"].includes(error.code);
/** Whether a request's outcome at a keeper is open: it was sent, and no answer came. */
export const unanswered = (error: unknown) => error instanceof ExecutorError && ["transport_outcome_unknown", "invalid_response"].includes(error.code);

/** How a keeper is asked: the client of the authority it took last from this
 * process, and that authority, which the request names. */
export type KeeperAccess = { client: HostExecutorClient; fence: OwnershipFence };
/** A keeper as the routed client reaches it: its access, null while an earlier
 * one has taken no authority of this process yet, is at its renewal or left
 * the last one unanswered, and the access it has once its renewal is over,
 * when that is another one than `than` (null when it isn't, or doesn't come
 * in time). */
export type KeeperRoute = { access(): KeeperAccess | null; renewed(than: KeeperAccess | null): Promise<KeeperAccess | null> };
/** The earlier keepers in the order they are asked: the newest first, and those
 * that can't be asked at once, whose renewal a request waits for, after the
 * others: one that hangs delays only what none of them has. */
const inTurn = (previous: readonly KeeperRoute[]) => {
  const ready = previous.filter((route) => route.access());
  return [...ready, ...previous.filter((route) => !ready.includes(route))];
};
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
 * and, when it has no such run, to the earlier generations (`inTurn`).
 * Operation IDs are unique, and a start the worker repeats is only ever a
 * receipt query (the authority and the remote record a run before they start
 * it), so a run is never started twice across generations.
 *
 * Each keeper is asked under the authority it took last from this process,
 * whatever the request named: at the server's switch to another release the
 * keepers take the new one a moment apart. When none of the others has the
 * run, a request waits for an earlier keeper that is at its renewal. One that
 * meets the change all the same is refused before anything was done, and asks
 * once more under the new authority.
 *
 * `run_not_found` is a definite answer (nothing was sent, the run is listed
 * as unknown), so it is given only when every generation said so. While an
 * earlier generation cannot be asked (its keeper has not taken an authority
 * of this process yet, as just after a start, hangs at its renewal, or is not
 * open), the answer is `executor_unavailable` instead: nothing was sent, try
 * again. One that was asked and gave no answer doesn't keep the others from
 * being asked: when none of them has the run, its outcome is open. When only
 * generations whose keeper ends as it starts could not be asked, it is
 * `run_unreadable`, definitely: asking again soon changes nothing.
 */
export class RoutedExecutorClient {
  constructor(
    private readonly routes: () => { current: KeeperRoute; previous: readonly KeeperRoute[]; unopened: UnopenedGenerations },
    /** The current keeper refused a start because its store fails, before it
     * admitted anything. Returns once a keeper takes new runs again (the same
     * one, or a successor), and throws the refusal to answer while none does,
     * or when the keeper that did (`refusals` before) refused it too. */
    private readonly recover: (refusal: ExecutorError, refusals: number) => Promise<void>,
    /** Hands a start to a keeper, with the credentials it references. */
    private readonly send: (client: HostExecutorClient, operation: OperationEnvelope) => Promise<RunReceipt>,
  ) {}
  /** Asks one keeper, once more when its authority changed meanwhile. */
  private async ask<T>(route: KeeperRoute, access: KeeperAccess, call: (access: KeeperAccess) => Promise<T>): Promise<T> {
    try {
      return await call(access);
    } catch (error) {
      const renewed = authorityRefused(error) ? await route.renewed(access) : null;
      if (!renewed) throw error;
      return call(renewed);
    }
  }
  private async route<T>(call: (access: KeeperAccess) => Promise<T>): Promise<T> {
    const { current, previous, unopened } = this.routes();
    try {
      return await this.ask(current, current.access()!, call);
    } catch (error) {
      if (!runNotFound(error) || (!previous.length && unopened === "none")) throw error;
      let unsure = unopened === "unanswered", open: unknown;
      for (const route of inTurn(previous)) {
        const access = route.access() ?? (await route.renewed(null));
        if (!access) {
          unsure = true;
          continue;
        }
        try {
          return await this.ask(route, access, call);
        } catch (earlier) {
          if (unanswered(earlier)) open ??= earlier;
          else if (!runNotFound(earlier)) throw earlier;
        }
      }
      if (open) throw open;
      if (unsure) throw new ExecutorError("executor_unavailable", "An earlier keeper of this worker, which may hold this run, does not answer yet; nothing was sent to it");
      throw unopened === "unreadable" ? unreadableRun() : error;
    }
  }
  async start(operation: OperationEnvelope): Promise<RunReceipt> {
    for (let refusals = 0; ; refusals++) {
      try {
        return await this.send(this.routes().current.access()!.client, operation);
      } catch (error) {
        // Nothing was admitted: the same start may go to another keeper.
        if (!isDefiniteStartRejection(error) || error.code !== "reconciliation_required") throw error;
        await this.recover(error, refusals);
      }
    }
  }
  poll(run: RunIdentity, stdoutOffset = 0, stderrOffset = 0, maxBytes = 32768, options: { attach?: boolean; ordered?: boolean; tail?: boolean } = {}) {
    return this.route(({ client, fence }) => client.poll({ ...run, fence }, stdoutOffset, stderrOffset, maxBytes, options));
  }
  write(run: RunIdentity, actionId: string, data: string, eof = false) {
    return this.route(({ client, fence }) => client.write({ ...run, fence }, actionId, data, eof));
  }
  resize(run: RunIdentity, actionId: string, cols: number, rows: number) {
    return this.route(({ client, fence }) => client.resize({ ...run, fence }, actionId, cols, rows));
  }
  cancel(run: RunIdentity, actionId: string, reason?: StopReason) {
    return this.route(({ client, fence }) => client.cancel({ ...run, fence }, actionId, reason));
  }
  release(run: RunIdentity) {
    return this.route(({ client, fence }) => client.release({ ...run, fence }));
  }
  input(run: RunIdentity, data?: string, resize?: { cols: number; rows: number }) {
    return this.route(({ client, fence }) => client.input({ ...run, fence }, data, resize));
  }
  subscribe(run: RunIdentity, offset: number, handlers: ExecutorStreamHandlers) {
    return this.route(({ client, fence }) => client.subscribe({ ...run, fence }, offset, handlers));
  }
  /**
   * Deletes settled runs' output, and with `forget` their receipts, in
   * whichever generation has them (`HostExecutorClient.discard`): the current
   * keeper first, then the runs it does not have to each earlier generation
   * in turn (`inTurn`). A run is `missing` only once every generation was
   * asked and none had it. While one could not be asked (its keeper has not
   * taken an authority of this process yet, hangs, or is not open),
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
    const ask = async (route: KeeperRoute, access: KeeperAccess, own: boolean) => {
      let answer: DiscardResult;
      try {
        answer = await this.ask(route, access, ({ client, fence }) => client.discard(left.map((run) => ({ ...run, fence })), forget));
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
    if (left.length) await ask(current, current.access()!, true);
    for (const route of inTurn(previous)) {
      if (!left.length) break;
      const access = route.access() ?? (await route.renewed(null));
      if (access) await ask(route, access, false);
      else skipped.reason ??= "unavailable";
    }
    const ids = left.map((run) => run.operationId);
    if (!skipped.reason) result.missing.push(...ids);
    else if (skipped.reason === "unsupported") result.refused.push(...ids.map((operationId) => ({ operationId, code: "discard_unsupported" })));
    else result.unanswered.push(...ids);
    return result;
  }
}
