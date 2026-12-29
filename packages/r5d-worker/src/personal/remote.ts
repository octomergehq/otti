import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs, realpathSync } from "node:fs";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { ArtifactRequest } from "@ricsam/r5d-api/artifact-transfer";
import { OperationEnvelope, RuntimeId, canonicalJson } from "@ricsam/r5d-api/runtime-protocol";
import { selectWorkerShell, shellCommandProblem, shellName, ShellName, WINDOWS_SHELL_NAMES, type WorkerShell } from "@ricsam/r5d-api/client-identity";
import { currentLockProcess, lockProcessRunning, type LockProcess } from "@ricsam/r5d-api/client-update";
import { WorkerStateSnapshot } from "@ricsam/r5d-api/worker-state";
import type { WorkerRemovalProblem } from "@ricsam/r5d-api/worker-removal";
import { EXECUTOR_PTY_CAPABILITY, EXECUTOR_TERMINAL_CAPABILITY, EXECUTOR_WINDOWS_SHELLS_CAPABILITY, isDefiniteStartRejection, isStartDirectoryRefusal, recordedEnd, ShellPayload, WINDOWS_SHELLS_UNSUPPORTED_MESSAGE, type ReleaseResult, type RunAnswer, type RunReceipt } from "../runtime/protocol";
import { interactiveShellArgv } from "../runtime/shell-command";
import { terminalsUnavailableReason } from "../runtime/pty-support";
import { privateDirectory, renamePatiently } from "../runtime/storage";
import { recorded, refuseUnrecordedStart } from "../runtime/store-problem";
import { msysDrivePath } from "@ricsam/r5d-api/host-paths";
import type { ExecutorStreamHandlers, ExecutorSubscription } from "../runtime/client";
import { WorkspaceError } from "../runtime/workspace/contracts";
import { describeLockHolder, inspectWorkspaceLock } from "../runtime/workspace/lock";
import { OwnedArtifactStore, ArtifactError } from "../runtime/workspace/owned-artifacts";
import { readAgentFile, listAgentDirectory, agentFileError } from "../runtime/workspace/agent-files";
import { walkDirectoryTree } from "../runtime/workspace/walk";
import { searchDirectoryTree } from "../runtime/workspace/search";
import { durableJson, readHostRegular, readRegular } from "../runtime/workspace/files";
import { definiteControlRefusal, definiteReleaseRefusal, fileToolWriteRefusal, unansweredRun } from "../runtime/workspace/authority";
import { RESERVED_ARTIFACT_ENV } from "../runtime/workspace/artifacts";
import { isPortablePath, PORTABLE_ROOT, portablePath, refuseRetiredPortableRoot } from "../runtime/workspace/portable-paths";
import { commandLimitMessage, keeperRefusalMessage, openPersonalExecutorHost, PersonalWorkerGrant, startDirectoryRefusalMessage, TERMINAL_LANE, terminalLimitMessage, terminalOpenPayload } from "./executor-host";
import type { AgentSearchPath } from "./search-path";
import { resolveWorkerShell } from "./shell";
import { PersonalRemoteRequest, WORKER_WITHOUT_WORKSPACE } from "./remote-protocol";
import { WORKER_COMMAND } from "../log-prefix";
import { installationDirectory } from "./state-paths";
import { RUN_RECORD_COMPACTION, type CommandOutputSource, type EndedRun } from "./command-output";
import type { SessionFolders } from "./deleted-sessions";
import { compactSqliteStore } from "../runtime/sqlite-compaction";

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
/** The states of a run that ended. One its keeper can't confirm (`unknown`) is not among them: its keeper goes on
 * trying, so it is read again until it says how the run ended. */
const SETTLED_STATES = new Set(["completed", "cancelled"]);
/** Refuses, before anything starts, a command in PowerShell or cmd (on a
 * native Windows remote) that the keeper or cmd cannot run as written: one
 * under an adopted keeper that predates running them (an interactive shell
 * it opens as any program), and one with a line longer than cmd reads. The
 * server refuses both first; this covers a request it did not check. */
function refuseUnrunnableShellCommand(argv: readonly string[], capabilities: readonly string[]) {
  const name = argv[0] ? shellName(argv[0]) : null;
  if (!name || !WINDOWS_SHELL_NAMES.includes(name) || argv.length !== 3 || argv[1] !== "-c") return;
  if (!capabilities.includes(EXECUTOR_WINDOWS_SHELLS_CAPABILITY)) throw new WorkspaceError("worker_update_required", WINDOWS_SHELLS_UNSUPPORTED_MESSAGE, true);
  const problem = shellCommandProblem(name, argv[2]!);
  if (problem) throw new WorkspaceError("command_unsupported", `${problem} Nothing ran.`, true);
}
const FileWrite = z.object({
  method: z.literal("fileWrite"),
  id: RuntimeId,
  path: z.string().min(1).max(4096),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  intentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  base64: z.string().max(1_048_576),
}).strict();
const RunRef = z.object({ operationId: RuntimeId }).passthrough();

/** Where a remote's process lock lives. It names the remote's worker
 * process as the launcher's lock names the launcher: its PID and, on
 * Linux, its start time, boot and PID namespace. */
const remoteLockFile = (root: string, installationId: string) => path.join(root, "remote-state", installationDirectory(root, installationId), "process.lock");
/** The pid of a live remote process that holds this root, or null. A worker
 * with a workspace refuses to start beside it, as a remote refuses to start
 * beside a workspace's sync lock: both would adopt the same keeper. A lock
 * whose process no longer runs (`lockProcessRunning`), such as one a
 * restarted container left with a PID it reuses, holds nothing. */
export async function remoteProcessHolder(root: string, installationId: string): Promise<number | null> {
  try {
    const owner = JSON.parse((await readRegular(remoteLockFile(root, installationId), 4096)).toString()) as Partial<LockProcess> | null;
    return owner && Number.isSafeInteger(owner.pid) && owner.pid! > 0 && lockProcessRunning(owner as LockProcess) ? owner.pid! : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export type PersonalRemoteRuntime = Awaited<ReturnType<typeof openPersonalRemoteRuntime>>;

/** A remote (`r5d-worker start --remote`): the worker's keeper,
 * registration and terminal stream without a workspace. It runs commands and
 * PTYs in its working directory (`--cwd`, default the home directory) and
 * answers the agent's file tools with host paths. Its only own files are the
 * conversations' artifacts folders under its private root, which is the
 * `OTTI_ROOT` its shells see; nothing is synchronized. Every request that
 * needs a workspace is refused before admission with `worker_without_workspace`. */
export async function openPersonalRemoteRuntime(options: {
  root: string;
  grant: z.infer<typeof PersonalWorkerGrant>;
  /** The directory commands, terminals and relative file paths start in. */
  cwd: string;
  onStartupRenew?: (renew: (value: unknown) => Promise<void>) => void;
  cliEntrypoint?: string;
  version?: string;
  shell?: WorkerShell;
  searchPath: AgentSearchPath;
}) {
  const grant = PersonalWorkerGrant.parse(options.grant),
    root = path.resolve(options.root),
    shell = options.shell ?? resolveWorkerShell(),
    home = os.homedir();
  privateDirectory(root);
  // On Windows the working directory keeps its drive, as the root does
  // (`canonicalPath`) and as the keeper resolves where a command starts:
  // `fs.realpath` would name a folder on a `subst` drive by its target, and one
  // on a mapped drive by its UNC path, where cmd.exe can't start. Links are
  // followed either way.
  const realpath = process.platform === "win32" ? async (value: string) => realpathSync(value) : fs.realpath;
  const cwd = await realpath(options.cwd).catch(() => {
    throw new WorkspaceError("invalid_cwd", `The remote's working directory ${options.cwd} does not exist`);
  });
  if (!(await fs.stat(cwd)).isDirectory()) throw new WorkspaceError("invalid_cwd", `The remote's working directory ${cwd} is not a directory`);
  // Named like a worker's (`installationDirectory`): `prod-1a2b3c4d`, or the
  // installation ID where this state already has it.
  const installation = installationDirectory(root, grant.installationId);
  const remoteRoot = path.join(root, "remote", installation),
    stateRoot = path.join(root, "remote-state", installation),
    writes = path.join(stateRoot, "file-writes");
  privateDirectory(path.dirname(remoteRoot));
  privateDirectory(remoteRoot);
  privateDirectory(path.dirname(stateRoot));
  privateDirectory(stateRoot);
  privateDirectory(writes);
  // A worker with a workspace keeps its lock while it runs: it adopts the same
  // keeper, so the two never run on one root. A lock its worker provably left
  // (a crash, a reboot) holds nothing: that worker's next start archives it.
  const workspaceLock = await inspectWorkspaceLock(path.join(root, "workspace-authority", installation));
  if (workspaceLock.state === "held" || workspaceLock.state === "unverified")
    throw new WorkspaceError(
      "authority_busy",
      workspaceLock.state === "held"
        ? `A worker with a workspace runs on this root: ${describeLockHolder(workspaceLock.lock)} holds ${workspaceLock.lock.path}. Stop it, or start the remote with another --root.`
        : `A worker with a workspace may run on this root: its lock ${workspaceLock.lock.path} cannot tell (${workspaceLock.reason}). Stop that worker, or start the remote with another --root.`,
    );
  const lockFile = remoteLockFile(root, grant.installationId), lockId = randomUUID();
  const holder = await remoteProcessHolder(root, grant.installationId);
  if (holder !== null) throw new WorkspaceError("authority_busy", `Another ${WORKER_COMMAND} process (pid ${holder}) runs this remote; stop it first.`);
  await durableJson(lockFile, { ...currentLockProcess(), lockId, startedAt: new Date().toISOString() });
  const releaseLock = async () => {
    const owner = await readRegular(lockFile, 4096).then(bytes => JSON.parse(bytes.toString()) as { lockId?: unknown }, () => null);
    if (owner?.lockId === lockId) await fs.rm(lockFile, { force: true });
  };
  let host: Awaited<ReturnType<typeof openPersonalExecutorHost>>;
  try {
    host = await openPersonalExecutorHost({ root, grant, version: options.version, cliEntrypoint: options.cliEntrypoint, searchPath: options.searchPath, cwd });
  } catch (error) {
    await releaseLock();
    throw error;
  }
  const keeper = host.keeper;
  const runsFile = path.join(stateRoot, "runs.sqlite");
  let ledger: Database;
  try {
    ledger = new Database(runsFile);
    // Waits up to 5 s for a lock another connection holds for a moment (someone reading the records), as the
    // command output ledger's connection does, rather than failing a write with SQLITE_BUSY.
    ledger.exec(`PRAGMA busy_timeout = 5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runs(seq INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
      request_hash TEXT NOT NULL, argv TEXT NOT NULL, cwd TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT,
      started_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT);
    CREATE INDEX IF NOT EXISTS runs_ends_recorded ON runs(updated_at DESC, seq DESC) WHERE state IN ('completed','cancelled') AND receipt IS NOT NULL;
    DROP INDEX IF EXISTS runs_ended`);
  } catch (error) {
    await host.release();
    await releaseLock();
    throw error;
  }
  options.onStartupRenew?.(host.renew);
  type RunRow = { operation_id: string; session_id: string; request_hash: string; argv: string; cwd: string; state: string; receipt: string | null; started_at: string; updated_at: string; completed_at: string | null };
  const runRow = (operationId: string) => ledger.query("SELECT * FROM runs WHERE operation_id=?").get(operationId) as RunRow | null;
  /** Records what a run's keeper answered about it: a settled one with when it
   * ended (`completed_at`, `recordedEnd`) and when that was recorded
   * (`updated_at`), which is later for one that ended while no process of this
   * remote ran. A settled outcome is never replaced by a stale one. A disk that
   * takes nothing fails no read of a run: the next observation records it.
   * Answers the same with the end its record gives, which every list says too. */
  function recordAnswer<T extends RunAnswer>(answer: T): T {
    const { receipt } = answer, previous = runRow(receipt.operationId), settled = SETTLED_STATES.has(receipt.state);
    if (!previous) return answer;
    let completedAt = previous.completed_at, kept = true;
    if (!SETTLED_STATES.has(previous.state) || !previous.receipt) {
      const now = new Date().toISOString();
      completedAt = settled ? recordedEnd(answer.endedAt, previous.started_at, now) : null;
      kept = recorded(() =>
        ledger.query("UPDATE runs SET state=?,receipt=?,updated_at=?,completed_at=? WHERE operation_id=?")
          .run(receipt.state, canonicalJson(receipt), now, completedAt, receipt.operationId));
    }
    // One that was not recorded holds only where the keeper gave it: `now`
    // would be another one each time.
    return settled && completedAt && (kept || answer.endedAt) ? { ...answer, endedAt: completedAt } : answer;
  }
  /** Starts the keeper refused whose records are still here, since the disk
   * did not take their deletion: they are no runs, and go with the next
   * report. */
  const refusedStarts = new Set<string>();
  function forgetRefusedStarts() {
    for (const operationId of refusedStarts)
      if (recorded(() => ledger.query("DELETE FROM runs WHERE operation_id=?").run(operationId))) refusedStarts.delete(operationId);
  }
  const ownedArtifacts = new OwnedArtifactStore(remoteRoot);
  // `leaving`: the switch to the updated process began. Nothing new starts here
  // then, but what runs is read, typed into and stopped until the close, as on
  // a worker with a workspace; what the close cuts off, the updated process
  // answers.
  let closing = false, leaving = false, mutations = 0;
  const actions = new Set<Promise<unknown>>(), subscriptions = new Set<ExecutorSubscription>();
  function track<T>(task: () => Promise<T>, mutation = false): Promise<T> {
    if (closing) return Promise.reject(new WorkspaceError("authority_closed", "The remote is stopping", true));
    if (leaving && mutation) return Promise.reject(new WorkspaceError("personal_worker_updating", "The remote is updating", true));
    if (mutation) mutations++;
    const promise = Promise.resolve().then(task);
    actions.add(promise);
    void promise.finally(() => { actions.delete(promise); if (mutation) mutations--; }).catch(() => {});
    return promise;
  }
  const runIdentity = (sessionId: string, operationId: string) => ({ operationId: RuntimeId.parse(operationId), userId: grant.userId, sessionId, fence: host.current.workerFence });
  /** A run this remote never admitted for this conversation answers
   * not-found, definitely: a client probing a lost open may open another. */
  function ownedRun(sessionId: string, operationId: string) {
    const row = runRow(operationId);
    if (!row || row.session_id !== sessionId)
      throw new WorkspaceError("run_not_found", "No run with this operation id was started on this remote for this conversation", true);
    return row;
  }

  /** Paths as an agent writes them: `$OTTI_ROOT/…` (this remote's private
   * root), `~/…`, absolute, or relative to the working directory. One that
   * starts with `$R5D_ROOT` is refused (`portable-paths.ts`). On Windows
   * also `~\…`, `$OTTI_ROOT\…`, and Git Bash's form of a drive path,
   * `/c/…` for `C:\…`. */
  function resolvePath(value: unknown) {
    if (typeof value !== "string" || value.length > 4096 || value.includes("\0")) throw new WorkspaceError("unsafe_path", "Invalid path", true);
    refuseRetiredPortableRoot(value);
    const windows = process.platform === "win32";
    if (windows && /^(?:\$OTTI_ROOT|~)\\/.test(value)) value = value.replace(/\\/g, "/");
    const text = value as string;
    if (isPortablePath(text)) {
      if (text.split(/[\\/]/).includes("..")) throw new WorkspaceError("unsafe_path", "Portable path escapes OTTI_ROOT", true);
      return path.join(remoteRoot, text.slice(PORTABLE_ROOT.length));
    }
    if (text === "~" || text.startsWith("~/")) return path.join(home, text.slice(1));
    if (windows) {
      const drive = msysDrivePath(text);
      if (drive) return path.resolve(drive);
    }
    return path.resolve(cwd, text || ".");
  }
  function displayPath(target: string) {
    return portablePath(remoteRoot, target) ?? target;
  }

  async function startRun(sessionId: string, operation: z.infer<typeof OperationEnvelope>, requestHash: string, argv: string[]) {
    forgetRefusedStarts();
    const previous = refusedStarts.has(operation.operationId) ? null : runRow(operation.operationId);
    if (previous) {
      if (previous.session_id !== sessionId || previous.request_hash !== requestHash)
        throw new WorkspaceError("operation_payload_mismatch", "Run ID is already bound to another command", true);
      // A receipt query only: never a second start, even after a lost reply.
      return (await host.client.poll(runIdentity(sessionId, operation.operationId), 0, 0, 1)).receipt;
    }
    const now = new Date().toISOString();
    try {
      ledger.query("INSERT INTO runs(operation_id,session_id,request_hash,argv,cwd,state,started_at,updated_at) VALUES(?,?,?,?,?,'unknown',?,?)")
        .run(operation.operationId, sessionId, requestHash, JSON.stringify(argv.slice(0, 128).map(value => value.slice(0, 4096))), cwd, now, now);
    } catch (error) {
      // Nothing of it was sent to the keeper.
      throw refuseUnrecordedStart(error, root);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const receipt = await host.client.start({ ...operation, fence: host.current.workerFence });
        recordAnswer({ receipt });
        return receipt;
      } catch (error) {
        // Only the keeper can prove that nothing was admitted; then the record
        // goes, and the relay's own receipt keeps the refusal for a retry. A
        // start directory it refused admitted nothing either.
        if (!(isDefiniteStartRejection(error) || isStartDirectoryRefusal(error))) throw error;
        if (error.code !== "stale_fence" || attempt === 2) {
          refusedStarts.add(operation.operationId);
          forgetRefusedStarts();
          throw error;
        }
        await Bun.sleep(250);
      }
    }
  }
  async function shellPayload(sessionId: string, credentials: Array<{ id: string; generation: number }>, input: { argv: string[]; env?: Record<string, string>; interactive?: boolean; pty?: { cols: number; rows: number }; lane?: unknown; timeoutMs?: unknown; terminal?: true }) {
    if (input.env && RESERVED_ARTIFACT_ENV.some(name => name in input.env!))
      throw new WorkspaceError("reserved_environment", "OTTI_ROOT and OTTI_SESSION_ID are set by the remote", true);
    return ShellPayload.parse({
      ...input,
      cwd,
      // A Shell page terminal belongs to no conversation: no session id.
      // Credentials bring the search path with them.
      env: { ...input.env, ...(credentials.length ? {} : await host.searchPathEnvironment()), OTTI_ROOT: remoteRoot, ...(sessionId.startsWith("remote-terminal-") ? {} : { OTTI_SESSION_ID: sessionId }) },
      credentials,
    });
  }

  async function fileWrite(sessionId: string, raw: unknown) {
    const input = FileWrite.parse(raw), bytes = Buffer.from(input.base64, "base64");
    if (bytes.toString("base64") !== input.base64 || bytes.length > 768 * 1024)
      throw new WorkspaceError("invalid_input", "Expected canonical base64 for at most 768 KiB", true);
    const target = resolvePath(input.path), label = displayPath(target);
    const receiptFile = path.join(writes, `${sha256(input.id)}.json`);
    const fingerprint = { ...input, userId: grant.userId, sessionId }, hash = sha256(canonicalJson(fingerprint));
    const previous = await readRegular(receiptFile, 1024 * 1024).then(value => JSON.parse(value.toString()), (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (previous) {
      if (previous.hash !== hash) throw new WorkspaceError("operation_payload_mismatch", "Action ID already bound to different input", true);
      if (previous.state === "completed") return previous.result;
      throw new WorkspaceError("product_action_unknown", "Inspect the original file write; its outcome is not yet proven");
    }
    // The read-only preconditions, all before admission and all definite:
    // an existing parent must be a directory, the file a single-link regular
    // file of at most 8 MiB, its directory writable, its bytes the ones read.
    let mode = 0o644;
    try {
      let current = path.parse(target).root, writable = current;
      for (const part of target.slice(current.length).split(path.sep).filter(Boolean).slice(0, -1)) {
        current = path.join(current, part);
        const stat = await fs.stat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
        if (!stat) break;
        if (!stat.isDirectory()) throw new WorkspaceError("unsafe_path", `File parent ${current} is not a directory`);
        writable = current;
      }
      const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
      if (existing?.isSymbolicLink())
        throw new WorkspaceError("unsafe_path", `${label} is a symbolic link; file tools write only regular files, never through a link, so edit the file it points to instead`);
      if (existing && !existing.isFile()) throw new WorkspaceError("unsafe_file", `${label} is not a regular file`);
      if (existing && existing.nlink !== 1) throw new WorkspaceError("unsafe_file", `${label} has ${existing.nlink} hard links; file tools write only single-link files`);
      if (existing && existing.size > 8 * 1024 * 1024) throw new WorkspaceError("too_large", `${label} is over the 8 MiB file-tool write limit`);
      await fs.access(writable, constants.W_OK | constants.X_OK);
      const before = existing ? await readHostRegular(target, 8 * 1024 * 1024) : null;
      if ((before === null ? null : sha256(before)) !== input.expectedSha256)
        throw new WorkspaceError("file_changed", "File changed since it was read; read it again before editing");
      if (existing) mode = existing.mode & 0o777;
    } catch (error) {
      const refusal = fileToolWriteRefusal(error, label);
      throw refusal instanceof WorkspaceError ? new WorkspaceError(refusal.code, refusal.message, true) : refusal;
    }
    await durableJson(receiptFile, { id: input.id, hash, state: "pending" });
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    const temporary = path.join(path.dirname(target), `.r5d-file-${randomUUID()}`);
    const file = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    const current = await readHostRegular(target, 8 * 1024 * 1024).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if ((current === null ? null : sha256(current)) !== input.expectedSha256) {
      await fs.rm(temporary, { force: true });
      throw new WorkspaceError("product_action_unknown", "External file change raced an admitted write; preserve the original receipt");
    }
    // On Windows a file another program holds open (an editor, a scanner)
    // can't be replaced for that moment: tried again briefly.
    renamePatiently(temporary, target);
    // Windows opens no directory for an fsync, and NTFS journals its directories.
    if (process.platform !== "win32") {
      const directory = await fs.open(path.dirname(target), constants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
    }
    const result = { method: "fileWrite", id: input.id, userId: grant.userId, sessionId, path: input.path,
      sha256: sha256(bytes), gitBlobHash: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      size: bytes.length, modifiedAt: (await fs.stat(target)).mtime.toISOString(), requestHash: hash, ...(input.intentHash ? { intentHash: input.intentHash } : {}) };
    await durableJson(receiptFile, { id: input.id, hash, state: "completed", result });
    return result;
  }
  async function fileWriteResult(sessionId: string, id: unknown) {
    const receipt = await readRegular(path.join(writes, `${sha256(RuntimeId.parse(id))}.json`), 1024 * 1024)
      .then(value => JSON.parse(value.toString()), (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (!receipt) return { state: "absent" as const };
    if (receipt.state !== "completed") throw new WorkspaceError("product_action_unknown", "The original file mutation outcome is not proven");
    if (receipt.result?.userId !== grant.userId || receipt.result.sessionId !== sessionId)
      throw new WorkspaceError("operation_payload_mismatch", "This action belongs to another operation or conversation");
    return { state: "completed" as const, result: receipt.result };
  }

  function status() {
    return { workerLabel: grant.label ?? grant.resourceId, remote: true, workspace: false, cwd, home, r5dRoot: remoteRoot, workbench: { cwd } };
  }
  async function dispatch(raw: unknown) {
    if (raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "artifact") {
      const parsed = ArtifactRequest.safeParse(raw);
      if (!parsed.success) throw new ArtifactError("artifact_invalid_request", "Invalid artifact request");
      if (parsed.data.userId !== grant.userId) throw new ArtifactError("artifact_wrong_principal", "Wrong personal worker principal");
      return ownedArtifacts.dispatch({ userId: parsed.data.userId, sessionId: parsed.data.sessionId }, parsed.data.command);
    }
    const kind = raw && typeof raw === "object" ? (raw as { kind?: unknown }).kind : undefined;
    if (kind !== "remote")
      throw new WorkspaceError(WORKER_WITHOUT_WORKSPACE, `This worker is a remote: it runs commands and file tools but holds no workspace, so it does not take ${typeof kind === "string" ? `"${kind}" ` : ""}workspace requests. Run them on a worker with a workspace.`, true);
    const request = PersonalRemoteRequest.parse(raw);
    if (request.userId !== grant.userId) throw new WorkspaceError("forbidden", "Wrong personal worker principal", true);
    const sessionId = request.sessionId, command = request.command as Record<string, any>, method = String(command.method);
    const credentials = request.credentials ?? [];
    const references = credentials.map(({ id, generation }) => ({ id, generation }));
    switch (method) {
      case "status":
        return status();
      case "start":
        return track(async () => {
          const operation = OperationEnvelope.parse(command.operation);
          if (operation.userId !== grant.userId || operation.sessionId !== sessionId || operation.installationId !== grant.installationId || operation.kind !== "host.shell")
            throw new WorkspaceError("forbidden", "Command identity does not match this remote's conversation", true);
          const { fence: _fence, ...intent } = operation;
          const requestHash = sha256(canonicalJson({ intent, credentials: references }));
          const payload = await shellPayload(sessionId, references, z.object({ argv: z.array(z.string()).min(1) }).passthrough().parse(operation.payload) as any);
          refuseUnrunnableShellCommand(payload.argv, keeper.capabilities);
          try {
            return await host.withCredentials(credentials, () => startRun(sessionId, { ...operation, payload }, requestHash, payload.argv));
          } catch (error) {
            // Every command slot is in use: the refusal names the limit
            // and who can change it, and the slots unresolved runs keep;
            // nothing was admitted.
            if (isDefiniteStartRejection(error) && error.code === "capacity_busy")
              throw new WorkspaceError("capacity_busy", commandLimitMessage(keeper.lanes?.capacity.general, keeper.lanes?.unresolved?.general), true);
            // A keeper that refuses every start says why.
            if (isDefiniteStartRejection(error) && error.code === "reconciliation_required")
              throw new WorkspaceError("reconciliation_required", keeperRefusalMessage(error, keeper.capabilities), true);
            if (isStartDirectoryRefusal(error)) throw new WorkspaceError(error.code, startDirectoryRefusalMessage(cwd), true);
            throw error;
          }
        }, true);
      case "open":
        return track(async () => {
          const input = z.object({ method: z.literal("open"), id: RuntimeId, cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000),
            command: z.string().min(1).max(100_000).optional(), shell: ShellName.optional(),
            // A command without a PTY: `r5dctl shell -c` outside a terminal.
            pty: z.literal(false).optional(), stdin: z.literal("closed").optional() }).strict().parse(command);
          const selected = selectWorkerShell(shell, input.shell);
          // A shell of a family the remote lacks runs nowhere: PowerShell in
          // bash would run something other than what was written.
          if (!selected.ok) throw new WorkspaceError("shell_unavailable", selected.message, true);
          // Git Bash's terminal is a login shell, as Git for Windows opens it:
          // its profile sets the prompt, HOME and the search path of Git's
          // tools. PowerShell's and cmd's load the user's profile and AutoRun.
          const argv = input.command ? [selected.path, "-c", input.command] : interactiveShellArgv(selected.path);
          refuseUnrunnableShellCommand(argv, keeper.capabilities);
          // A terminal has slots of its own, apart from agent commands.
          const terminal = terminalOpenPayload(input, keeper.capabilities);
          // A machine node-pty has no binary for opens no terminal, and says why.
          if (terminal.pty && !keeper.capabilities.includes(EXECUTOR_PTY_CAPABILITY)) throw new WorkspaceError("pty_unavailable", terminalsUnavailableReason(), true);
          const payload = await shellPayload(sessionId, references, { argv, ...terminal });
          const operation = OperationEnvelope.parse({ protocol: 1, installationId: grant.installationId, operationId: `terminal:${input.id}`, userId: grant.userId, sessionId,
            kind: "host.shell", fence: host.current.workerFence, payload });
          const requestHash = sha256(canonicalJson({ input, credentials: references }));
          try {
            return { ...(await host.withCredentials(credentials, () => startRun(sessionId, operation, requestHash, argv))), workerLabel: grant.label ?? grant.resourceId };
          } catch (error) {
            if (isDefiniteStartRejection(error) && error.code === "capacity_busy")
              throw new WorkspaceError("capacity_busy", terminalLimitMessage(keeper.capabilities.includes(EXECUTOR_TERMINAL_CAPABILITY), keeper.lanes?.unresolved?.[TERMINAL_LANE]), true);
            if (isDefiniteStartRejection(error) && error.code === "reconciliation_required")
              throw new WorkspaceError("reconciliation_required", keeperRefusalMessage(error, keeper.capabilities), true);
            if (isStartDirectoryRefusal(error)) throw new WorkspaceError(error.code, startDirectoryRefusalMessage(cwd), true);
            throw error;
          }
        }, true);
      case "poll":
        return track(async () => {
          const run = RunRef.parse(command.run);
          ownedRun(sessionId, run.operationId);
          // `attach`: the Shell page reading a terminal's screen keeps it
          // attached; an agent's poll does not. `ordered`/`tail`: the
          // output in the order it was written, where the keeper records it.
          return recordAnswer(await host.client.poll(runIdentity(sessionId, run.operationId), command.stdoutOffset ?? 0, command.stderrOffset ?? 0, command.maxBytes ?? 32768, {
            attach: command.attach === true,
            ordered: command.ordered === true,
            tail: command.tail === true,
          }));
        });
      case "write":
      case "resize":
      case "cancel":
        return track(async () => {
          const run = RunRef.parse(command.run), actionId = RuntimeId.parse(command.actionId);
          ownedRun(sessionId, run.operationId);
          const identity = runIdentity(sessionId, run.operationId);
          try {
            const receipt = method === "write" ? await host.client.write(identity, actionId, z.string().max(100_000).parse(command.data), command.eof === true)
              : method === "resize" ? await host.client.resize(identity, actionId, command.cols, command.rows)
              : await host.client.cancel(identity, actionId);
            if (receipt.state !== "completed") throw new WorkspaceError("action_unknown", "Executor action receipt is unsettled");
            return receipt;
          } catch (error) {
            // Refused before anything was done, as on a worker with a
            // workspace: input after the command ended or after its stdin
            // closed, input with NUL for a keeper that predates
            // it, and the executor's other refusals before its action
            // journal boundary.
            throw definiteControlRefusal(error) ?? error;
          }
        });
      case "release":
        // A run whose processes could not be confirmed stopped, on its user's
        // explicit request (`otti ps release`): it frees its slot. A release
        // changes nothing a repeat would undo, and every refusal is definite.
        return track(async () => {
          const run = RunRef.parse(command.run);
          ownedRun(sessionId, run.operationId);
          let result: ReleaseResult;
          try {
            result = await host.client.release(runIdentity(sessionId, run.operationId));
          } catch (error) {
            throw definiteReleaseRefusal(error) ?? error;
          }
          return recordAnswer(result);
        });
      case "read": {
        const target = resolvePath(command.path), display = displayPath(target);
        return track(() => readAgentFile(target, display, { label: display, offset: command.offset, limit: command.limit }));
      }
      case "list": {
        const target = resolvePath(command.path), display = displayPath(target);
        return track(() => listAgentDirectory(target, display, name => displayPath(path.join(target, name)), { label: display }));
      }
      case "walk": {
        const target = resolvePath(command.path), display = displayPath(target);
        return track(async () => {
          const stat = await fs.stat(target).catch(error => { throw agentFileError(error, display); });
          if (!stat.isDirectory()) throw new WorkspaceError("not_found", `${display} is not a directory`);
          return { directory: display, ...(await walkDirectoryTree(target)) };
        });
      }
      case "search": {
        const target = resolvePath(command.path), display = displayPath(target);
        return track(async () => ({ directory: display, ...(await searchDirectoryTree(target, { pattern: String(command.pattern), caseSensitive: command.caseSensitive, glob: command.glob, limit: command.limit, label: display })) }));
      }
      case "fileWriteResult":
        return track(() => fileWriteResult(sessionId, command.id));
      case "fileWrite":
        return track(() => fileWrite(sessionId, command), true);
      case "artifactSource":
        return track(() => ownedArtifacts.source({ userId: grant.userId, sessionId }, command, { cwd, r5dRoot: remoteRoot }));
    }
    throw new WorkspaceError("invalid_request", `Unsupported remote operation ${method}`, true);
  }

  /** Live terminal channel: the stream client attaches to a PTY by its run. */
  async function subscribeTerminal(input: { sessionId: string; operationId: string; offset: number }, handlers: ExecutorStreamHandlers) {
    if (closing) throw new WorkspaceError("authority_closed", "The remote is stopping", true);
    const sessionId = RuntimeId.parse(input.sessionId);
    ownedRun(sessionId, input.operationId);
    const holder: { subscription?: ExecutorSubscription } = {};
    holder.subscription = await host.client.subscribe(runIdentity(sessionId, input.operationId), input.offset, {
      frame: frame => {
        if (frame.event === "exit") recordAnswer(frame);
        handlers.frame(frame);
      },
      close: error => {
        if (holder.subscription) subscriptions.delete(holder.subscription);
        handlers.close(error);
      },
    });
    if (closing) holder.subscription.close();
    else subscriptions.add(holder.subscription);
    return holder.subscription;
  }
  async function terminalInput(input: { sessionId: string; operationId: string; data?: string; resize?: { cols: number; rows: number } }) {
    return track(async () => {
      const sessionId = RuntimeId.parse(input.sessionId);
      ownedRun(sessionId, input.operationId);
      return host.client.input(runIdentity(sessionId, input.operationId), input.data, input.resize);
    });
  }
  /** The settled runs, in the index's own terms (`runs_ends_recorded`). */
  const ENDED = "state IN ('completed','cancelled') AND receipt IS NOT NULL";
  /** The processes it runs, and the 200 whose end was recorded last, for wakes:
   * a long command a stop ended is among them however many shorter ones were
   * started after it, and so is one that ended while the remote was away. */
  async function currentState() {
    forgetRefusedStarts();
    const rows = [
      ...(ledger.query("SELECT * FROM runs WHERE state NOT IN ('completed','cancelled') OR receipt IS NULL ORDER BY seq DESC LIMIT 1000").all() as RunRow[]),
      ...(ledger.query(`SELECT * FROM runs WHERE ${ENDED} ORDER BY updated_at DESC, seq DESC LIMIT 200`).all() as RunRow[]),
    ];
    const processes = [];
    for (let row of rows) {
      if (refusedStarts.has(row.operation_id)) continue;
      let receipt: RunReceipt | null = row.receipt ? JSON.parse(row.receipt) : null, endedAt: string | undefined;
      if (!receipt || !SETTLED_STATES.has(receipt.state)) {
        try {
          ({ receipt, endedAt } = recordAnswer(await host.client.poll(runIdentity(row.session_id, row.operation_id), 0, 0, 1)));
        } catch (error) {
          // Its admission was never confirmed and no keeper has it, or the
          // keeper that may have it is not open: as it was last recorded then.
          const missing = unansweredRun(error, { operationId: row.operation_id, userId: grant.userId, sessionId: row.session_id, payloadHash: row.request_hash, state: row.state });
          if (!missing) throw error;
          receipt = missing.reason === null && receipt ? receipt : missing;
        }
        // As it is recorded now, with its end when it just settled. Deleted
        // meanwhile (its output is with the server, command-output.ts), it is
        // no longer reported.
        const current = closing ? null : runRow(row.operation_id);
        if (!current) continue;
        row = current;
      }
      const argv = JSON.parse(row.argv) as string[], completedAt = row.completed_at ?? endedAt;
      processes.push({ operationId: row.operation_id, sessionId: row.session_id, workbenchId: "remote", state: receipt.state, argv, commandTruncated: false,
        cwd: row.cwd, startedAt: row.started_at, updatedAt: row.updated_at, ...(completedAt ? { completedAt } : {}),
        pid: receipt.pid, pty: receipt.pty, exitCode: receipt.exitCode,
        signal: receipt.signal?.slice(0, 32) ?? null, reason: receipt.reason?.slice(0, 100) ?? null, stdoutBytes: receipt.stdoutBytes, stderrBytes: receipt.stderrBytes });
    }
    return WorkerStateSnapshot.parse({ workbenches: [], processes });
  }
  /**
   * What the upload of agents' command output reads and deletes
   * (`command-output.ts`): this remote's run records and its keepers' output.
   * The settled runs in the order their ends were recorded are read with the
   * index of the state report's ended runs (`runs_ends_recorded`), whose terms
   * the queries repeat.
   */
  type EndedRow = RunRow & { seq: number };
  const endedRun = (row: EndedRow): EndedRun => {
    let argv: string[] | null = null;
    try {
      argv = JSON.parse(row.argv) as string[];
    } catch {
      // Unreadable: the upload names the command as unavailable.
    }
    return { runId: row.operation_id, seq: row.seq, sessionId: row.session_id, argv, cwd: row.cwd, startedAt: row.started_at, recordedAt: row.updated_at, completedAt: row.completed_at };
  };
  const refuseWhileClosing = () => {
    if (closing) throw new WorkspaceError("authority_closed", "The remote is stopping", true);
  };
  const commandOutput: CommandOutputSource = {
    endedRunsAfter(after, limit, through) {
      refuseWhileClosing();
      const rows = through
        ? ledger.query(`SELECT * FROM runs WHERE ${ENDED} AND (updated_at, seq) > (?1, ?2) AND (updated_at, seq) <= (?3, ?4) ORDER BY updated_at, seq LIMIT ?5`).all(after.at, after.seq, through.at, through.seq, limit)
        : ledger.query(`SELECT * FROM runs WHERE ${ENDED} AND (updated_at, seq) > (?1, ?2) ORDER BY updated_at, seq LIMIT ?3`).all(after.at, after.seq, limit);
      return (rows as EndedRow[]).map(endedRun);
    },
    endedRunsBefore(before, limit) {
      refuseWhileClosing();
      const rows = (before.at !== null
        ? ledger.query(`SELECT * FROM runs WHERE ${ENDED} AND (updated_at, seq) < (?1, ?2) ORDER BY updated_at DESC, seq DESC LIMIT ?3`).all(before.at, before.seq, limit)
        : []) as EndedRow[];
      // A remote's records all say when they changed last: none comes without it.
      return rows.map(endedRun);
    },
    endedRun(run) {
      refuseWhileClosing();
      const row = ledger.query("SELECT * FROM runs WHERE operation_id=?").get(run.runId) as EndedRow | null;
      return row ? endedRun(row) : null;
    },
    read: (run, stdoutOffset, stderrOffset, maxBytes, ordered) =>
      track(() => host.client.poll(runIdentity(run.sessionId, run.runId), stdoutOffset, stderrOffset, maxBytes, { ordered })),
    discard: (runs, forget) => track(() => host.client.discard(runs.map((run) => runIdentity(run.sessionId, run.runId)), forget)),
    forget: (runs) =>
      track(async () => {
        ledger.transaction(() => {
          for (const run of runs) ledger.query("DELETE FROM runs WHERE operation_id=? AND state IN ('completed','cancelled')").run(run.runId);
        })();
      }),
    compact: () => (closing ? null : { name: "runs.sqlite", result: compactSqliteStore(ledger, runsFile, RUN_RECORD_COMPACTION), limits: RUN_RECORD_COMPACTION }),
  };
  let closed: Promise<void> | undefined;
  return {
    grant,
    renew: host.renew,
    /** An earlier keeper generation needs a new epoch (`needsNewEpoch` of the executor host). */
    needsNewEpoch: () => host.needsNewEpoch(),
    dispatch,
    subscribeTerminal,
    terminalInput,
    currentState,
    /** A remote holds no workspace, so it publishes nothing. */
    publicationState: () => null,
    /** What the upload of agents' command output reads and deletes. */
    commandOutput,
    /** The conversations' artifacts folders, which go with a deleted conversation (`deleted-sessions.ts`). */
    sessionFolders: ownedArtifacts satisfies SessionFolders,
    /** Nor has it anything to publish before its removal. */
    async prepareRemoval(): Promise<WorkerRemovalProblem[]> {
      if (closing) throw new WorkspaceError("authority_closed", "The remote is stopping, so it was not removed", true);
      return [];
    },
    /** What the remote reports beside its identity: where it runs things. */
    remote: { cwd, home, root: remoteRoot },
    diagnostics() { return { remote: true, inFlight: actions.size, mutations, subscriptions: subscriptions.size }; },
    keeper: {
      get pid(): number | null { return keeper.pid; },
      get version(): string | null { return keeper.version; },
      get adopted(): boolean { return keeper.adopted; },
      get identity() { return keeper.identity; },
      /** Command and terminal slots in use, for the load report. */
      get slots() { return host.slots; },
      /** The agent commands that run now: they keep this computer awake. */
      get commands() { return host.commands; },
      /** Whether it opens terminals: node-pty loaded there. */
      get terminals(): boolean { return keeper.capabilities.includes(EXECUTOR_PTY_CAPABILITY); },
    },
    /** Full-idle gate, for an update target that cannot adopt the keeper. */
    async prepareForUpdate() {
      if (closing || actions.size || !(await keeper.idle())) return false;
      closing = true;
      return true;
    },
    /** Handover gate: only a command start or a file write holds it; running
     * shells and PTYs stay with the keeper for the next worker process. */
    async prepareForHandover() {
      if (closing || leaving || mutations) return false;
      leaving = true;
      return true;
    },
    close(closeOptions: { handover?: boolean } = {}): Promise<void> {
      return (closed ??= (async () => {
        closing = true;
        for (const subscription of subscriptions) subscription.close();
        while (actions.size) await Promise.allSettled([...actions]);
        try {
          await ownedArtifacts.close();
        } finally {
          ledger.close();
          await releaseLock();
          if (closeOptions.handover) keeper.detach();
          else await keeper.shutdown();
        }
      })());
    },
  };
}
