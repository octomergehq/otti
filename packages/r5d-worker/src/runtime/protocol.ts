import { z } from "zod";
import { KEEPER_LIFETIME_CAPABILITY, KEEPER_OUTPUT_CAPABILITY } from "@ricsam/r5d-api/client-identity";
import { isWindowsAbsolutePath } from "@ricsam/r5d-api/host-paths";
import { OperationEnvelope, OwnershipFence, RUNTIME_PROTOCOL, RuntimeHello, RuntimeId } from "@ricsam/r5d-api/runtime-protocol";

export const EXECUTOR_CAPABILITY = "host-executor-v1";
/** Live terminal channel: a kept-open subscription socket plus fenced,
 * receipt-free input. Advertised by executors that stream. */
export const EXECUTOR_STREAM_CAPABILITY = "host-stream-v1";
/** Terminal lifetime: the executor hangs up a terminal that no client
 * has been attached to for `terminalHangupMs`, accepts `attach` on `poll`
 * and a stop `reason` on `cancel`. Callers send those fields only to an
 * executor that advertises this; an older one refuses unknown fields. */
export const EXECUTOR_TERMINAL_CAPABILITY = "host-terminal-v1";
/** Terminals: the executor loaded node-pty and admits PTY starts. Without it
 * (no binary for the machine) a terminal is refused before admission. */
export const EXECUTOR_PTY_CAPABILITY = "host-pty-v1";
/** Terminals without a PTY: a run started with `terminal` (`r5dctl
 * shell -c` outside a terminal) is hung up like a PTY once no client has been
 * attached for `terminalHangupMs`. Callers send `terminal` only to an
 * executor that advertises this; an older one refuses unknown fields. */
export const EXECUTOR_PIPE_TERMINAL_CAPABILITY = "host-pipe-terminal-v1";
/** Lane slots that change while the executor runs: the controller's
 * `capacity` command. A worker sends it only to an executor that advertises
 * this; an older one keeps the slots it started with. */
export const EXECUTOR_CAPACITY_CAPABILITY = "host-capacity-v1";
/** Input with NUL: `write` and live `input` take any text, NUL
 * included (Ctrl-Space or Ctrl-@ typed into a terminal, a NUL byte in piped
 * input). An older keeper refuses such a request while it parses it, as
 * `invalid_request`, so a client sends NUL only to an executor that
 * advertises this (`HostExecutorClient` refuses it as `nul_input_unsupported`
 * otherwise, before sending anything). */
export const EXECUTOR_NUL_INPUT_CAPABILITY = "host-nul-input-v1";
/** Unresolved runs: a run whose processes could not be confirmed
 * stopped holds its own slot instead of making the keeper refuse every start,
 * a stop of it tries again, and `release` lets its user release it. A client
 * sends `release` only to an executor that advertises this; an older one
 * refuses unknown commands. */
export const EXECUTOR_RELEASE_CAPABILITY = "host-release-v1";
/** Output in the order it was written: the keeper records in what order a
 * pipe run's stdout and stderr arrived (`output_order` in the store), and a
 * `poll` with `ordered` reads both streams in that order within one
 * `maxBytes` budget and answers it as `order`; with `tail` too, the last
 * `maxBytes` of it. Callers send `ordered` and `tail` only to an executor
 * that advertises this; an older one refuses unknown fields. */
export const EXECUTOR_OUTPUT_ORDER_CAPABILITY = "host-output-order-v1";
/** Discarding settled runs' output: `discard` deletes each settled run's
 * output files, order, rotation and host rows, and with `forget` its receipt
 * too, once the worker's server keeps the output (`personal/command-output.ts`).
 * `status.runs` counts the receipts the store holds. A client sends `discard`
 * only to an executor that advertises this; an older one refuses unknown
 * commands. */
export const EXECUTOR_DISCARD_CAPABILITY = "host-output-discard-v1";
/** Why a discard was refused for a keeper without
 * `EXECUTOR_DISCARD_CAPABILITY` (`discard_unsupported`): an adopted keeper of
 * an earlier release, which a start replaces once it is idle. */
export const DISCARD_UNSUPPORTED_MESSAGE =
  "This worker's keeper predates discarding a command's output, so nothing was deleted. It is replaced the next time the worker starts with no process running.";
/** The most runs one `discard` names. */
export const DISCARD_MAX_RUNS = 256;
/** Getting over a store failure: what the keeper could not save of a run (its
 * output, how it ended) waits in its memory, is answered from there and is
 * saved once the store takes it, and the keeper then starts commands again
 * by itself; `status.storeFailure` says why the store fails and since when. A
 * keeper without this refuses every start once its store failed, until it is
 * replaced. */
export const EXECUTOR_STORE_RECOVERY_CAPABILITY = "host-store-recovery-v1";
/** When runs end: the keeper notes when a command's own process exited, keeps
 * it beside the run's final receipt and answers it as `endedAt` with every
 * settled run (`PollResult`, the exit frame, `ReleaseResult`). So a command
 * that ends while no worker process runs still ends when it did, not when a
 * worker comes back and learns of it. `endedAt` is never part of the receipt,
 * nor of the receipts a store keeps: an earlier worker or keeper that meets it
 * there refuses to record the run. A keeper without this says no end, and the
 * worker then records when it learned of it. */
export const EXECUTOR_END_TIME_CAPABILITY = "host-end-time-v1";
/** When a run that no keeper saw end was last known to run: the keeper notes
 * that as each starts and every 10 s while it runs, and answers it as the end
 * (`endedAt`) of one that went down with its keeper or its machine. A keeper
 * without this says no end then, and such a run ends when the worker learns
 * of it, however long the machine was off. */
export const EXECUTOR_LAST_KNOWN_END_CAPABILITY = "host-last-known-end-v1";
/** Credentials inside the start: `start` carries the snapshots its payload
 * references (`credentials`), so that the worker keeps them in memory and
 * writes none to a file. A worker sends them only to an executor that
 * advertises this; an older one refuses unknown fields and reads each from
 * the file its worker staged for the start (`productCredentialDirectory`,
 * `personal/start-credentials.ts`). */
export const EXECUTOR_START_CREDENTIALS_CAPABILITY = "host-start-credentials-v1";
/** Memory that runs out: the keeper ends the agent's command that uses the
 * most, before the machine freezes (`memory-guard.ts`, reason
 * `OUT_OF_MEMORY_REASON`), and a poll says when memory is short
 * (`PollResult.memory`). */
export const EXECUTOR_MEMORY_GUARD_CAPABILITY = "host-memory-guard-v1";
/** How long a start waits for the disk to have its record (`WaitingStart`), in
 * the worker and again in its keeper. */
export const START_DISK_WAIT_MS = 45_000;
/** How long a request that is answered once the disk has it (a start, a
 * discard) may take, so that a start's refusal arrives; any other request has
 * ten seconds. */
export const DISK_ANSWER_MS = 60_000;
export const answeredByDisk = (method: unknown) => method === "start" || method === "discard";
/** The refusal of a start whose record the disk did not have in time, and why a
 * run ended that way after somebody was told that it was accepted. */
export const DISK_BUSY_CODE = "disk_busy";
export const DISK_BUSY_MESSAGE = `This worker's disk is so busy that a start could not be recorded within ${START_DISK_WAIT_MS / 1000} seconds, so nothing ran. Another program fills it, such as a download or a build. Try again in a moment.`;
/** A store that doesn't hold up the keeper: a start waits until the disk has
 * the run's first record, beside the keeper's one thread, and the later records
 * reach the disk by themselves (`store-log.ts`). A keeper without it waits in
 * its thread at least four times for each command. While another program fills
 * the disk, each wait can take many seconds, and meanwhile the keeper starts,
 * reads and stops nothing. */
export const EXECUTOR_UNWAITED_STORE_CAPABILITY = "host-store-unwaited-v1";
/** A native Windows keeper that runs PowerShell 7, Windows PowerShell and cmd
 * commands by their own rules (`shell-command.ts`).
 * A keeper without it would start `pwsh.exe -c …` as an ordinary program,
 * so a remote refuses such a run for it before anything starts. */
export const EXECUTOR_WINDOWS_SHELLS_CAPABILITY = "host-windows-shells-v1";
/** Why a remote refused a PowerShell or cmd command under a keeper without
 * `EXECUTOR_WINDOWS_SHELLS_CAPABILITY`: an adopted keeper of an earlier
 * release. */
export const WINDOWS_SHELLS_UNSUPPORTED_MESSAGE =
  "This remote's keeper predates PowerShell and cmd commands, so nothing ran. It is replaced the next time the remote starts with no command running; until then its commands run only in Git Bash, where it has one.";
/** Why a release was refused for a keeper without
 * `EXECUTOR_RELEASE_CAPABILITY` (`release_unsupported`): an adopted keeper of
 * an earlier release, which a start replaces once it is idle. */
export const RELEASE_UNSUPPORTED_MESSAGE =
  "This worker's keeper predates releasing a run, so nothing was released. It is replaced the next time the worker starts with no process running; until then the run is released only when its processes end or a stop succeeds.";
/** Why a keeper whose store fails refuses every start
 * (`reconciliation_required`): it could not record it. A keeper with
 * `EXECUTOR_RELEASE_CAPABILITY` refuses every start for no other reason, and
 * its reply over the socket carries only the code, so the worker says why
 * (`storeProblemMessage`). */
export const KEEPER_STORE_FAILED_MESSAGE = "The keeper can't save what commands print or how they end, so it starts no new command until it can.";
/** Run lifetimes: a run lasts as long as its command. A command
 * has no runtime limit of its own (only an explicit `timeoutMs`); a lapsed
 * authority ends no run; runs end once no worker process has contacted the
 * executor for `workerGoneMs`; ending a command ends every process of its
 * session, and a receipt names what a command left running
 * (`leftoverProcesses`); output beyond the log budget drops its oldest bytes
 * (`stdoutDroppedBytes`) instead of ending the run. An executor without it
 * ends a command after an hour, ends every run when its authority lapses,
 * stops only the process group, and cancels at the budget. */
export const EXECUTOR_LIFETIME_CAPABILITY = KEEPER_LIFETIME_CAPABILITY;
/** Output that never holds up the keeper: it is written in batches, without
 * waiting for the disk, made durable in the background, and a command whose
 * output the keeper cannot keep up with waits for it instead (its pipes
 * stop being read for a moment). A keeper without it fsyncs every write of
 * every command on its one thread: a command that prints without pause
 * keeps it from answering its worker, which then takes no work. A worker
 * starts a successor beside an adopted keeper without it (personal/keeper.ts). */
export const EXECUTOR_OUTPUT_BATCHED_CAPABILITY = KEEPER_OUTPUT_CAPABILITY;
/** Why a caller stops a run, recorded as the receipt's `reason` and shown
 * where a terminal reports its end. `requested` is a person's or an agent's
 * stop; the others are the worker's own maintenance. */
export const StopReason = z.enum(["requested", "checkout_deleted", "checkout_moved", "checkout_retired", "worker_stopped"]);
export type StopReason = z.infer<typeof StopReason>;
/** Longest single output frame on a subscription socket. */
export const STREAM_CHUNK_BYTES = 64 * 1024;
export const MAX_FRAME_BYTES = 1024 * 1024;
/** The longest socket path AF_UNIX takes on Windows, in bytes: Bun binds
 * longer ones on Linux, but not on Windows (measured: 107 bytes bind, 108 fail). */
export const WINDOWS_SOCKET_PATH_MAX = 107;
/** How long a run's processes have to shut down after their stop signal
 * (SIGTERM, or SIGHUP for a terminal) before SIGKILL: enough for a
 * service to release its locks and state. Applies to every way a run ends
 * early (a cancellation, a limit, an executor shutdown) and to processes a
 * finished command left behind. */
export const PROCESS_STOP_GRACE_MS = 10_000;
/** The receipt's `reason` of a command its keeper ended because the machine's
 * memory was running out. */
export const OUT_OF_MEMORY_REASON = "out_of_memory";
const text = z
  .string()
  .max(256 * 1024)
  .refine((s) => !s.includes("\0"), "NUL is not allowed");
/** What a run's input takes: any text. The NUL rule of `text` protects argv,
 * environment values and paths, which the OS ends at a NUL; input is bytes
 * for a terminal or a pipe, where NUL is a byte like any other. */
const inputText = z.string().max(256 * 1024);
/** Whether `data` holds a NUL, which only an executor with
 * `EXECUTOR_NUL_INPUT_CAPABILITY` takes as input. */
export const hasNul = (data: string | undefined) => data !== undefined && data.includes("\0");
/** Why input with NUL was refused for a keeper without
 * `EXECUTOR_NUL_INPUT_CAPABILITY` (`nul_input_unsupported`): an adopted keeper
 * of an earlier release, which a start replaces once it is idle. */
export const NUL_INPUT_UNSUPPORTED_MESSAGE =
  "This worker's keeper predates input with NUL (Ctrl-Space, Ctrl-@ or a NUL byte), so nothing of this input was sent and the process is unaffected. Input without NUL still reaches it. The keeper takes NUL once it is replaced: the worker replaces it the next time it starts with no process running.";
const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => (process.platform === "win32" ? isWindowsAbsolutePath(s) : s.startsWith("/")) && !s.includes("\0"), process.platform === "win32" ? "Absolute Windows path required" : "Absolute POSIX path required");
export const Lane = z.enum(["general", "utility"]);
/** Slots of one lane: runs of it the executor admits at once. */
const LaneSlots = { general: z.number().int().min(1).max(100), utility: z.number().int().min(0).max(100) };
/** The lanes a grant lists for a principal. Older releases granted a
 * third lane, `control`, to every principal, and their grants say so: the ones
 * they send, and the ones a keeper's store still holds (a retired grant is a
 * tombstone that is never rewritten). No command ever ran in that lane, so a
 * grant is read without it. */
const GrantedLanes = z
  .array(z.enum(["general", "utility", "control"]))
  .transform((lanes) => lanes.filter((lane): lane is z.infer<typeof Lane> => lane !== "control"));
export const ShellPayload = z
  .object({
    argv: z
      .array(text)
      .min(1)
      .max(256)
      .refine((argv) => !!argv[0]),
    cwd: absolutePath,
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), text).default({}),
    lane: Lane.default("general"),
    interactive: z.boolean().default(false),
    pty: z
      .object({ cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) })
      .strict()
      .optional(),
    credentials: z
      .array(z.object({ id: RuntimeId, generation: z.number().int().positive() }).strict())
      .max(32)
      .default([]),
    /** Explicit runtime budget, capped by maxRunMs. Without it a command has
     * no runtime limit, and a terminal (a PTY or a `terminal` run)
     * lives while a client is attached and is hung up `terminalHangupMs` after
     * the last one left. */
    timeoutMs: z.number().int().min(100).max(86400000).optional(),
    /** A terminal without a PTY: a command that a terminal client
     * started and reads, such as `r5dctl shell -c` outside a terminal. Its
     * stdout and stderr stay apart and its stdin is a pipe, but it lives like
     * a terminal. Only for an executor with `EXECUTOR_PIPE_TERMINAL_CAPABILITY`. */
    terminal: z.literal(true).optional(),
  })
  .strict();
export type ShellPayload = z.input<typeof ShellPayload>;

export const RunIdentity = z
  .object({ operationId: RuntimeId, userId: RuntimeId, sessionId: RuntimeId.optional(), fence: OwnershipFence })
  .strict();
export type RunIdentity = z.infer<typeof RunIdentity>;
export const Principal = z
  .object({
    id: RuntimeId,
    tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
    role: z.enum(["controller", "adapter"]),
    ownerId: RuntimeId,
    userIds: z.array(RuntimeId).min(1),
    cwdRoots: z.array(absolutePath),
    lanes: GrantedLanes,
    credentialIds: z.array(RuntimeId),
  })
  .strict();
/** A credential snapshot as a start uses it: environment variables, and files
 * the run gets in its private directory with a variable naming each. */
export const ExecutorCredential = z.object({
  id: RuntimeId, installationId: RuntimeId, userId: RuntimeId,
  generation: z.number().int().positive(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), text),
  files: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), text),
}).strict().refine(value => !["OTTI_ROOT", "OTTI_SESSION_ID"].some(name => name in value.env || name in value.files), "Workspace identity environment is authority controlled");
export type ExecutorCredential = z.output<typeof ExecutorCredential>;
/** The ids of the snapshots a personal worker's server sends with a start. */
export const PRODUCT_CREDENTIAL_ID = /^product-[a-f0-9]{40}$/;
/** Only an authenticated controller may install this immutable generation grant. */
export const AdapterGrant = z
  .object({
    installationId: RuntimeId,
    workerId: RuntimeId,
    principal: Principal.extend({ role: z.literal("adapter") }),
    hello: RuntimeHello,
    artifactDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type AdapterGrant = z.infer<typeof AdapterGrant>;
export type AdapterRegistration = {
  principalId: string;
  ownerId: string;
  releaseId: string;
  artifactDigest: string;
  grantDigest: string;
  state: "registered" | "retired";
};
export const ExecutorCommand = z.discriminatedUnion("method", [
  z.object({ method: z.literal("adapter.register"), grant: AdapterGrant }).strict(),
  z.object({ method: z.literal("adapter.retire"), principalId: RuntimeId }).strict(),
  z.object({ method: z.literal("status") }).strict(),
  z.object({ method: z.literal("authority"), fence: OwnershipFence, validUntil: z.number().int().positive() }).strict(),
  // `credentials`: the snapshots the operation's payload references. They are
  // no part of the operation, whose hash tells a repeated start. Advertised
  // as `host-start-credentials-v1`.
  z.object({ method: z.literal("start"), operation: OperationEnvelope, credentials: z.array(ExecutorCredential).min(1).max(32).optional() }).strict(),
  z
    .object({
      method: z.literal("poll"),
      run: RunIdentity,
      stdoutOffset: z.number().int().nonnegative().default(0),
      stderrOffset: z.number().int().nonnegative().default(0),
      maxBytes: z.number().int().min(1).max(65536).default(32768),
      /** The poll is a terminal client reading its screen, which keeps the
       * terminal attached; inventories and agent tools never set it. */
      attach: z.literal(true).optional(),
      /** Both streams from their offsets in the order they were written, up
       * to `maxBytes` of them together (not each), with that order in the
       * answer (`PollResult.order`). A run whose order the keeper did not
       * record (a PTY, a run an older keeper started) answers as without it.
       * Only for an executor with `EXECUTOR_OUTPUT_ORDER_CAPABILITY`. */
      ordered: z.literal(true).optional(),
      /** With `ordered`: the last `maxBytes` written, from where the keeper
       * cuts it, instead of the offsets. A run without its order reads the
       * last `maxBytes` of each stream. */
      tail: z.literal(true).optional(),
    })
    .strict()
    .refine((value) => !value.tail || value.ordered, "tail requires ordered"),
  z.object({ method: z.literal("write"), run: RunIdentity, actionId: RuntimeId, data: inputText, eof: z.boolean().default(false) }).strict(),
  z
    .object({
      method: z.literal("resize"),
      run: RunIdentity,
      actionId: RuntimeId,
      cols: z.number().int().min(1).max(1000),
      rows: z.number().int().min(1).max(1000),
    })
    .strict(),
  z.object({ method: z.literal("cancel"), run: RunIdentity, actionId: RuntimeId, reason: StopReason.optional() }).strict(),
  // Releases a run whose processes could not be confirmed stopped:
  // `HostExecutor.release`. Advertised as `host-release-v1`.
  z.object({ method: z.literal("release"), run: RunIdentity }).strict(),
  // Deletes settled runs' output (and with `forget` their receipts):
  // `HostExecutor.discard`. An adapter's runs are authorized as its polls
  // are; the controller names runs of its users. Advertised as
  // `host-output-discard-v1`.
  z.object({ method: z.literal("discard"), runs: z.array(RunIdentity).min(1).max(DISCARD_MAX_RUNS), forget: z.boolean() }).strict(),
  // Controller only: sets the slots of the named lanes from now on.
  // Runs already admitted keep running; a lane with fewer slots than live
  // runs admits again once enough of them end. Advertised as
  // `host-capacity-v1`.
  z
    .object({ method: z.literal("capacity"), capacity: z.object(LaneSlots).partial().strict() })
    .strict(),
  // Live terminal channel. Neither command has a durable action identity: a
  // subscription is replayed from an offset, and live input is keystrokes the
  // person can simply type again, exactly as over ssh.
  z.object({ method: z.literal("subscribe"), run: RunIdentity, offset: z.number().int().nonnegative().default(0) }).strict(),
  z
    .object({
      method: z.literal("input"),
      run: RunIdentity,
      data: inputText.optional(),
      resize: z.object({ cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) }).strict().optional(),
    })
    .strict()
    .refine((value) => value.data !== undefined || value.resize !== undefined, "Input carries data or a size"),
  // Controller only. A keeper process that may be stopped over its socket
  // replies first, then closes the executor (remaining runs finish as
  // `executor_shutdown`) and exits; an executor without that owner refuses
  // with `unsupported_operation`.
  z.object({ method: z.literal("shutdown") }).strict(),
]);
export type ExecutorCommand = z.input<typeof ExecutorCommand>;
export const ExecutorRequest = z
  .object({
    protocol: z.literal(RUNTIME_PROTOCOL),
    requestId: RuntimeId,
    auth: z.object({ principalId: RuntimeId, token: z.string().min(32).max(512) }).strict(),
    hello: RuntimeHello,
    command: ExecutorCommand,
  })
  .strict();

export const ExecutorConfig = z
  .object({
    installationId: RuntimeId,
    workerId: RuntimeId,
    instanceId: RuntimeId,
    releaseId: RuntimeId,
    stateDir: absolutePath,
    /** Where the executor listens: `<stateDir>/executor.sock` when absent. A
     * native Windows remote names a shorter path (`keeperSocketPath` in
     * personal/keeper-socket.ts): AF_UNIX takes at most 107 bytes there, and
     * Bun has no way around that on Windows. Only a Windows worker sends it. */
    socketPath: absolutePath.optional(),
    /** That starts may use snapshots by a `PRODUCT_CREDENTIAL_ID`, and the
     * private directory where one is read when the start doesn't carry it: a
     * worker of a release before `host-start-credentials-v1` staged it there. */
    productCredentialDirectory: absolutePath.optional(),
    capacity: z.object(LaneSlots).strict(),
    maxLeaseMs: z.number().int().min(1000).max(300000).default(300000),
    /** The longest explicit `timeoutMs` a run gets. A run without one has no
     * runtime limit. */
    maxRunMs: z.number().int().min(100).max(86400000).default(86400000),
    /** Runs end (reason `worker_gone`) once no worker process has contacted
     * the executor for this long while the executor itself kept running. A
     * lapsed authority (the worker cannot reach its server) ends nothing.
     * Longer than the life vest takes to restart a hung worker (a 10 minute
     * stall, then up to 2 minutes to stop it), which then adopts the runs. */
    workerGoneMs: z.number().int().min(1000).max(86400000).default(1_800_000),
    /** A terminal no client has been attached to for this long is hung up
     * (SIGHUP, reason `unattached`), as a dropped ssh connection would be.
     * Attached: a live subscription, an `attach` poll or input. */
    terminalHangupMs: z.number().int().min(1000).max(86400000).default(600000),
    maxLogBytes: z
      .number()
      .int()
      .min(1024)
      .max(1024 * 1024 * 1024)
      .default(64 * 1024 * 1024),
    principals: z.array(Principal).min(1),
    credentials: z.array(ExecutorCredential).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const field of ["principals", "credentials"] as const) {
      if (new Set(value[field].map((item) => item.id)).size !== value[field].length)
        ctx.addIssue({ code: "custom", message: `Duplicate ${field}` });
    }
    if (value.credentials.some((credential) => credential.installationId !== value.installationId))
      ctx.addIssue({ code: "custom", message: "Cross-installation credential" });
  });
export type ExecutorConfig = z.input<typeof ExecutorConfig>;
export type ResolvedConfig = z.output<typeof ExecutorConfig>;
export type Principal = ResolvedConfig["principals"][number];
/** Private configuration of a personal keeper process (`runtime/keeper-main`).
 * A worker writes it beside the executor state and starts its own release's
 * keeper with it; a keeper that is already running keeps the configuration it
 * started with. Optional fields are tuning knobs with production defaults. */
export const KeeperConfig = z
  .object({
    executor: ExecutorConfig,
    /** Worker package version that started the keeper. Reported in `status`, never negotiated. */
    version: z.string().min(1).max(256),
    /** An idle keeper exits after this long without any authenticated request. */
    orphanMs: z.number().int().min(100).max(86_400_000).optional(),
    /** A stop signal is deferred while a worker contacted the keeper this recently. */
    contactWindowMs: z.number().int().min(100).max(600_000).optional(),
    /** Longest a stop signal is deferred for an attached worker. */
    stopDeferralMs: z.number().int().min(100).max(600_000).optional(),
  })
  .strict();
export type KeeperConfig = z.input<typeof KeeperConfig>;
/** Exit status of a keeper that found the executor store held by another
 * keeper (for instance one that is still stopping); its starter may retry. */
export const KEEPER_EXIT_STORE_BUSY = 3;
/** Process facts a personal keeper adds to its executor `status`. Older
 * keepers report no `storeFormat`. */
export type KeeperFacts = { version: string; pid: number; startedAt: string; storeFormat?: number };
/** The executor `status` result. `adapters` is reported to the controller only;
 * `keeper` only by a personal keeper process. */
export type ExecutorStatus = {
  hello: RuntimeHello;
  workerId: string;
  authority: { fence: OwnershipFence; validUntil: number } | null;
  capacity: ResolvedConfig["capacity"];
  /** Per lane, the runs this keeper holds a process handle for. */
  active: Record<z.infer<typeof Lane>, number>;
  /** Runs whose outcome is unknown (`unresolved`, all lanes). */
  unknown: number;
  /** The keeper refuses every new start (`reconciliation_required`): its
   * store failed, and it says so until its store works again or, without
   * `host-store-recovery-v1`, until it is replaced. An older keeper, one that
   * reports no `unresolved`, also refuses, and reports this, while any run is
   * unknown. */
  degraded: boolean;
  /** Why the store takes no writes (`storeFailureCode`), since when, and how
   * many ended runs wait to be saved. Absent while it works, and from keepers
   * without `host-store-recovery-v1`. */
  storeFailure?: { code: string; since: string; unsaved: number };
  /** Per lane, the runs whose processes could not be confirmed stopped or
   * whose keeper restarted (state `unknown`), with or without a process
   * handle. Each holds its slot. Absent from older keepers. */
  unresolved?: Record<z.infer<typeof Lane>, number>;
  /** Per lane, the slots in use: live runs and unresolved runs without a
   * handle. A start is refused (`capacity_busy`) once they reach `capacity`.
   * Absent from older keepers, which count `active` only. */
  held?: Record<z.infer<typeof Lane>, number>;
  /** The receipts the store holds, settled or not: zero once every run it
   * had was forgotten (`discard` with `forget`). At most a minute old.
   * Absent while the store can't be read, and from keepers without
   * `host-output-discard-v1`. */
  runs?: number;
  adapters?: AdapterRegistration[];
  keeper?: KeeperFacts;
};
export const AdapterConfig = z
  .object({
    socketPath: absolutePath,
    principalId: RuntimeId,
    token: z.string().min(32).max(512),
    hello: RuntimeHello,
    timeoutMs: z.number().int().min(100).max(60000).default(10000),
  })
  .strict();
export type AdapterConfig = z.input<typeof AdapterConfig>;

export type RunReceipt = {
  operationId: string;
  userId: string;
  sessionId: string | null;
  payloadHash: string;
  state: "accepted" | "running" | "completed" | "cancelled" | "unknown";
  pid: number | null;
  pty: boolean;
  lane: z.infer<typeof Lane>;
  stdoutBytes: number;
  stderrBytes: number;
  stdinClosed: boolean;
  exitCode: number | null;
  signal: string | null;
  reason: string | null;
  /** Output was sealed after the process group exited but an inherited pipe stayed open. */
  outputTruncated?: boolean;
  /** Last cleanup failure, retained even when later process evidence settles it. */
  cleanupError?: string;
  /** Attempts to stop the run's processes that could not confirm them
   * stopped: its first stop and every retry since. Absent while none
   * failed. */
  cleanupFailures?: number;
  /** Processes the command left running in its session when it exited by
   * itself; they were stopped with it. Their number, and the first few. */
  leftoverProcesses?: { count: number; processes: Array<{ pid: number; command: string }> };
  /** Output beyond the log budget drops its oldest bytes: reads start
   * at this offset at the earliest. Absent while nothing was dropped. */
  stdoutDroppedBytes?: number;
  stderrDroppedBytes?: number;
  /** The host could not list the run's session, so ending it stopped its
   * process group only. */
  cleanupScope?: "process_group";
  /** The command waits, since then: its keeper's store takes no writes
   * (`reason`: `ExecutorStatus.storeFailure`'s code), and the keeper holds as
   * much of its output as it may. It goes on by itself once the store takes
   * that. Only in answers, never recorded. */
  outputWaiting?: { since: string; reason: string };
};
export type ActionReceipt = {
  actionId: string;
  state: "accepted" | "completed" | "unknown";
  /** A stop of a run whose processes could not be confirmed stopped tries
   * again to stop them; `failures` is its `cleanupFailures` before
   * this attempt. The attempt's outcome is the run's receipt: settled, or
   * still `unknown` with more failures. */
  cleanupRetry?: { failures: number };
};
/** When a settled run ended (`EXECUTOR_END_TIME_CAPABILITY`), beside the
 * receipt its keeper answers: when the command's own process exited, whatever
 * it left running then. For one whose end no keeper saw, since its keeper or
 * its machine went down with it, when it was last known to run
 * (`EXECUTOR_LAST_KNOWN_END_CAPABILITY`). Absent while the run is live or
 * unresolved, and from a keeper without those capabilities. A worker answers
 * its server with the end it recorded (`recordedEnd`). */
export type RunEnd = { endedAt?: string };
/** What a keeper answers about a run: its receipt and, once it settled, its end. */
export type RunAnswer = { receipt: RunReceipt } & RunEnd;
/** The end a worker records for a run that settled, once it learns of it: its
 * keeper's (`endedAt`), else `now`. Never before the start the worker recorded
 * nor after `now`: the machine's clock may have been set meanwhile. */
export function recordedEnd(endedAt: string | undefined, startedAt: string | null | undefined, now: string): string {
  const ended = Date.parse(endedAt ?? ""), started = Date.parse(startedAt ?? "");
  if (!Number.isFinite(ended)) return now;
  return new Date(Math.min(Math.max(ended, Number.isFinite(started) ? started : ended), Date.parse(now))).toISOString();
}
/** A `release`: the run's receipt afterwards, and whether this
 * request released it (false: it had settled already, by itself or by an
 * earlier release). */
export type ReleaseResult = RunAnswer & { released: boolean };
/** A `discard`, by operation ID: the runs whose output it deleted (and
 * with `forget` their receipts), the runs the store does not have (forgotten
 * already, or never its own), and the runs it refused with a code
 * (`run_not_settled`: live or unresolved). A worker's routed client
 * (`personal/keeper-generations.ts`) leaves runs it could not ask every
 * keeper about `unanswered`; a keeper never does. */
export type DiscardResult = {
  discarded: string[];
  missing: string[];
  refused: Array<{ operationId: string; code: string }>;
  unanswered?: string[];
};
/** Frames written after a subscription's admission reply, one per line. `offset`
 * is the durable stdout offset after the frame's bytes. */
export type StreamFrame = { event: "output"; offset: number; base64: string } | ({ event: "exit" } & RunAnswer);
export type SubscribeResult = { receipt: RunReceipt; offset: number };
export type InputResult = { ok: true };
/** Transport a subscription pushes into; the daemon binds it to one socket. */
export type StreamSink = {
  /** Resolves once the admission reply has been written; frames wait for it. */
  ready: Promise<void>;
  /** Resolves once the frame is flushed to the transport (backpressure). */
  send(frame: StreamFrame): Promise<void>;
  end(): void;
};
/** Bytes of one stream from `offset` (absent: the offset asked for) up to
 * `nextOffset`. A read from before the oldest byte still kept
 * (`stdoutDroppedBytes`) starts at that byte. */
export type StreamRead = { base64: string; nextOffset: number; offset?: number };
/** The order in which a poll's bytes were written: runs of one stream (0
 * stdout, 1 stderr) and their byte counts, consecutive runs of one stream
 * merged. It covers exactly the bytes returned, in their order, and they
 * always end at a consistent cut: every byte written before the last one
 * returned is returned too, or was before the offsets read from. */
export type OutputOrder = Array<[0 | 1, number]>;
export type PollResult = RunAnswer & {
  stdout: StreamRead;
  stderr: StreamRead;
  /** Only for an `ordered` poll of a run whose order the keeper recorded
   * (`EXECUTOR_OUTPUT_ORDER_CAPABILITY`). */
  order?: OutputOrder;
  /** The machine's memory, only while it is short (`memoryShort`), from a
   * keeper with `EXECUTOR_MEMORY_GUARD_CAPABILITY`. */
  memory?: { totalBytes: number; availableBytes: number };
};
export class ExecutorError extends Error {
  constructor(
    readonly code: string,
    message = code,
    /** Authenticated start rejection only; only stale_fence permits same-ID retry. */
    readonly rejectedBeforeAdmission = false,
  ) {
    super(message);
    this.name = "ExecutorError";
  }
}
export function isStartNonAdmissionCode(code: unknown): code is "stale_fence" | "capacity_busy" | "reconciliation_required" | typeof DISK_BUSY_CODE {
  return code === "stale_fence" || code === "capacity_busy" || code === "reconciliation_required" || code === DISK_BUSY_CODE;
}
export function isDefiniteStartRejection(error: unknown): error is ExecutorError {
  return error instanceof ExecutorError && error.rejectedBeforeAdmission === true && isStartNonAdmissionCode(error.code);
}
/** A start the executor refused for its directory (`forbidden_cwd`): the
 * directory is not under the principal's `cwdRoots`. Every executor release
 * refuses it before it admits anything, but none flags it on the wire as it
 * flags `isStartNonAdmissionCode`'s codes, so a caller relies on the code
 * itself: nothing was started. */
export function isStartDirectoryRefusal(error: unknown): error is ExecutorError {
  return error instanceof ExecutorError && error.code === "forbidden_cwd";
}
