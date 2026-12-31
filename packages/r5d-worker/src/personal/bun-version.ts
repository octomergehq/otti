/**
 * The Bun a worker runs on, and the oldest one it starts on (r5d-api's
 * WORKER_MINIMUM_BUN: Bun 1.4).
 *
 * A worker runs on the Bun its launcher found (`findBun`: the first `bun` on
 * PATH, else `~/.bun/bin`), and so do its helpers, each started with this
 * process's `process.execPath`: the Git proxy (`git-proxy-main.ts`) among
 * them. Workers are built and tested on Bun 1.4. On Bun 1.3, `end()` on a Unix
 * socket closed its reading side too, so the proxy of that time, which ended
 * its side of the connection once it had sent a request, never got storage's
 * answer: every history fetch failed with "the worker's response ended early",
 * and nothing said why.
 *
 * A worker on an older Bun therefore does not start: its start fails with
 * `bun_too_old` (personal/client.ts) after it registered, so the failure is
 * reported like any failed start. Settings → Workers and every request the
 * server refuses it name its Bun and what to do, as its terminal or its
 * service's log does. The worker then exits with BUN_TOO_OLD_EXIT_CODE
 * (life-vest/link.ts), and its life vest stops too, with 78 like a refused
 * sign-in, so a service manager leaves it stopped until someone upgrades
 * that Bun and starts it again. Its life vest used to start it again every
 * few seconds to 5 minutes, for a Bun upgraded in place, and a terminal
 * scrolled on with failed starts instead of ending with the reason. On
 * Windows, where nothing works on such a Bun, the start ends before it reads or
 * registers anything (main.ts).
 *
 * The worker reports the Bun it runs on in its identity (`runtime`), so that
 * Settings → Workers shows it apart from the Bun agents' commands find
 * (`tools.bun`, tools.ts), which can be another: the first on the search path
 * of the person's own shell when the worker started.
 */
import { olderBun } from "@ricsam/r5d-api/bun-version";
import { WORKER_MINIMUM_BUN } from "@ricsam/r5d-api/worker-state";
import { WorkerRuntime } from "@ricsam/r5d-api/client-identity";
import { WorkspaceError } from "../runtime/workspace/contracts";
import { WORKER_COMMAND } from "../log-prefix";

/** A failed start's code when the worker runs on a Bun older than WORKER_MINIMUM_BUN. */
export const BUN_TOO_OLD_CODE = "bun_too_old";

/** The Bun this process runs on, as the worker's identity reports it
 * (`runtime`); undefined when the runtime names no Bun version or the
 * identity's schema would not take it, so that the rest of the identity is
 * reported without it. */
export function runningBun(version: string | undefined = process.versions.bun, executable: string = process.execPath): WorkerRuntime | undefined {
  return WorkerRuntime.safeParse({ bun: version, path: executable }).data;
}

/** Why this worker does not start on the Bun it runs on; null when that Bun
 * will do. A runtime that names no Bun version is not refused here: the
 * worker needs Bun's own modules and fails at once without them. */
export function bunStartupRefusal(version: string | undefined = process.versions.bun, executable: string = process.execPath): WorkspaceError | null {
  const problem = olderBun(WORKER_COMMAND, WORKER_MINIMUM_BUN, version, executable);
  return problem === null ? null : new WorkspaceError(BUN_TOO_OLD_CODE, problem);
}
