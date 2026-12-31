import { LAUNCHER_VARIABLE_NAMES } from "@ricsam/r5d-api/client-launch";

/** How many threads Bun does its file system calls and name lookups on, as the
 * environment a process starts with says it. By itself Bun has one for each
 * processor. */
const THREADS_VARIABLE = "UV_THREADPOOL_SIZE";
/** As many the worker and its keeper have. An fsync holds one for as long as the
 * disk takes, and while another program fills the disk several wait at once:
 * the stores' (`store-log.ts`) and up to 32 of the workspace's synchronization
 * (`sync/durable.ts`). With no thread left, nothing else is read and no server
 * is found by its name meanwhile. The number is one that nobody else chooses, so
 * that the worker's commands don't get it (`hostEnvironment`). */
const WORKER_THREADS = "47";
/** The environment to start the worker or its keeper with: this process's, with
 * its threads, unless the person set their number. */
export const workerProcessEnvironment = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({ [THREADS_VARIABLE]: WORKER_THREADS, ...env });

/** The environment every process the worker spawns for the user runs with.
 *
 * It is the host account's own environment, as the worker itself was started
 * with — HOME, PATH, agent sockets, configs — with only a UTF-8 locale added
 * when the host set none. The worker is a machine boundary, not a sandbox:
 * shells and agents behave exactly like the host user, and isolation is a
 * dedicated account or machine, never an environment variable. Re-pointing
 * HOME at the checkout was tried and abandoned: tools that ignore HOME
 * confused more than it isolated, and the caches that honoured it landed
 * inside checkouts, where the publication guard measured them and two workers
 * conflicted on them.
 *
 * Agents' commands and terminals get another PATH over it: the one of the
 * person's own terminal (`personal/search-path.ts`).
 *
 * A worker npx started has the environment of the person who ran npx: its
 * launcher already removed what npm's exec added (`npm_*` and its PATH
 * prefix). The variables the worker's own launcher and updater pass to
 * the worker process are not given on either, by either of their names
 * (`LaunchVariable`): the launch record (`OTTI_CLIENT_LAUNCH`,
 * `R5D_CLIENT_LAUNCH`), the update store (`OTTI_CLIENT_UPDATE_CHILD`,
 * `R5D_CLIENT_UPDATE_CHILD`), and `R5D_CLIENT_UPDATE_RESTARTED`, which
 * launchers installed from an older release set on a client they start again
 * after an update's restart (no client reads it any more, but those launchers
 * keep running until their install is replaced); nor the life vest's
 * (`OTTI_LIFE_VEST`, `R5D_LIFE_VEST`), which names where the worker writes its
 * heartbeat; nor the worker's own number of threads (`WORKER_THREADS`).
 *
 * On Windows the search path is `Path` and every variable
 * name compares without regard to case, so no POSIX PATH is added beside it,
 * and `SystemRoot`, `windir`, `ComSpec`, `PATHEXT`, `TEMP` and `TMP` stay as
 * the host has them: a program started without `SystemRoot` loses Winsock and
 * its crypto. */
const LAUNCHER_VARIABLES = new Set(LAUNCHER_VARIABLE_NAMES);
export function hostEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (typeof value === "string" && !LAUNCHER_VARIABLES.has(name)) env[name] = value;
  if (env[THREADS_VARIABLE] === WORKER_THREADS) delete env[THREADS_VARIABLE];
  if (process.platform !== "win32" && !env.PATH) env.PATH = "/usr/local/bin:/usr/bin:/bin";
  if (!environmentValue(env, "LANG") && !environmentValue(env, "LC_ALL")) env.LANG = "C.UTF-8";
  return env;
}

/** The name `env` holds `name` under: itself, or on Windows, where names
 * compare without regard to case, the spelling `env` uses (`Path` for PATH). */
export function environmentName(env: Record<string, string>, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (name in env) return name;
  if (platform !== "win32") return undefined;
  const folded = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === folded);
}

export function environmentValue(env: Record<string, string>, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const key = environmentName(env, name, platform);
  return key === undefined ? undefined : env[key];
}

/** Sets every variable of `values` in `env`. On Windows a variable replaces
 * the one `env` holds under another spelling (PATH replaces `Path`) instead
 * of standing beside it: Windows would pass a child both, and which of the
 * two it reads is not defined. */
export function mergeEnvironment(env: Record<string, string>, values: Record<string, string>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  for (const [name, value] of Object.entries(values)) {
    const existing = environmentName(env, name, platform);
    if (existing !== undefined && existing !== name) delete env[existing];
    env[name] = value;
  }
  return env;
}
