import path from "node:path";
import { promises as fs, rmdirSync } from "node:fs";
import { canonicalJson, type OperationEnvelope } from "@ricsam/r5d-api/runtime-protocol";
import type { HostExecutorClient } from "../runtime/client";
import { ExecutorError, ShellPayload, type ExecutorCredential, type RunReceipt } from "../runtime/protocol";
import { privateDirectory } from "../runtime/storage";
import { refuseUnrecordedStart } from "../runtime/store-problem";
import { durableJson } from "../runtime/workspace/files";
import { formatCount } from "../runtime/workspace/storage-refusals";
import { keeperAbsent } from "./keeper";

/**
 * The credentials of the commands and terminals this worker starts.
 *
 * The server sends each start with its conversation's credential snapshot:
 * the account's and the project's secrets, the git hosts' credentials and an
 * agent credential. The worker holds it in memory while it answers the
 * request, and hands it to the keeper inside the start
 * (`host-start-credentials-v1`). No file holds it. What a command itself gets
 * as a file (a secret file, a git credential store) is in the run's private
 * directory, which goes when the run ends.
 *
 * A keeper of an earlier release reads the snapshot from a file in
 * `<root>/credentials`. The worker starts new commands with such a keeper only
 * where no successor could start beside it (`keeper-generations.ts`): it
 * writes the file right before the start, and deletes it once the keeper
 * answered.
 *
 * Every earlier release wrote such a file for each command and deleted none.
 * What they left goes in the background after the worker started
 * (`clearLeftovers`).
 */

/** How long after the worker's start the leftovers wait. A start of this
 * process never needs one. One that the worker process before it sent just
 * before it ended, and that its keeper has yet to take, may. */
const LEFTOVERS_AFTER_MS = 2 * 60_000;
/** When a pass that could not delete everything is followed by another. */
const LEFTOVERS_RETRY_MS = 10 * 60_000;
/** Files deleted in one go. The pass then rests nine times as long as they
 * took, so that it uses at most a tenth of the disk's time: an earlier release
 * may have left hundreds of thousands. */
const LEFTOVERS_BATCH = 64;
const LEFTOVERS_REST = 9;
const LEFTOVERS_MIN_REST_MS = 10;
/** How long the file of a start stays that an older keeper gave no answer to:
 * it takes the start within that time, or never. */
const UNANSWERED_START_MS = 10 * 60_000;
/** A snapshot's file, or one that was being written when its worker ended
 * (`durableJson`). Nothing else in the directory is touched. */
const SNAPSHOT_FILE = /^product-[a-f0-9]{40}-[0-9]{1,16}\.json(?:\.[a-f0-9]{12}\.next)?$/;

const referenceKey = ({ id, generation }: { id: string; generation: number }) => `${id}-${generation}`;
/** Whether the keeper may still take a start that failed like this: it gave no
 * answer. Any other failure is its answer, or says that nothing was sent. */
const mayStillStart = (error: unknown) => error instanceof ExecutorError && ["transport_outcome_unknown", "invalid_response"].includes(error.code) && !keeperAbsent(error);
const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class StartCredentials {
  /** The snapshots of the requests in progress, by reference, and how many of
   * them carry each. */
  private readonly held = new Map<string, { credential: ExecutorCredential; requests: number }>();
  /** The files an older keeper needs now, and how many starts use each. */
  private readonly staged = new Map<string, number>();
  /** Deletions in progress: a start that needs the file again waits for its. */
  private readonly removals = new Map<string, Promise<void>>();
  /** The next pass over the leftovers, or the one in progress. */
  private pass: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly options: {
      /** The worker's state directory. */
      root: string;
      /** Where an older keeper reads the snapshots. */
      directory: string;
      /** Throws for a snapshot that isn't this worker's. */
      check: (sent: ExecutorCredential) => void;
      /** What every command gets besides, from this worker: its search path. */
      environment: () => Promise<Record<string, string>>;
      log: (line: string) => void;
    },
  ) {}

  /** Runs `task` with the snapshots its request carries: the starts it makes find them (`send`). */
  async during<T>(sent: readonly ExecutorCredential[], task: () => Promise<T>): Promise<T> {
    sent.forEach(this.options.check);
    // Right after the worker's start this may take a moment. It is waited for
    // here, before the start is recorded: until its keeper has it, a list
    // would show a command that nobody knows.
    if (sent.length) await this.options.environment();
    const keys: string[] = [];
    try {
      for (const credential of sent) {
        const key = referenceKey(credential), held = this.held.get(key);
        // A generation is a digest of its content: whoever names it means the same.
        if (held && canonicalJson(held.credential) !== canonicalJson(credential)) throw new Error("Another request holds a different credential snapshot under this generation");
        this.held.set(key, { credential, requests: (held?.requests ?? 0) + 1 });
        keys.push(key);
      }
      return await task();
    } finally {
      for (const key of keys) {
        const held = this.held.get(key);
        if (held && held.requests > 1) held.requests--;
        else this.held.delete(key);
      }
    }
  }

  /** Hands a start to a keeper, with the snapshots it references. */
  async send(client: HostExecutorClient, operation: OperationEnvelope): Promise<RunReceipt> {
    const sent = ShellPayload.parse(operation.payload).credentials.map((reference) => {
      const held = this.held.get(referenceKey(reference));
      if (!held) throw new Error("The start's credential snapshot is not at hand");
      return held.credential;
    });
    const environment = sent.length ? await this.options.environment() : {};
    const credentials = sent.map((credential) => ({ ...credential, env: { ...credential.env, ...environment } }));
    if (!credentials.length || client.takesStartCredentials) return client.start(operation, credentials);
    return this.sendStaged(client, operation, credentials);
  }
  /** For a keeper of an earlier release: each snapshot is a file while the keeper takes the start. */
  private async sendStaged(client: HostExecutorClient, operation: OperationEnvelope, credentials: readonly ExecutorCredential[]): Promise<RunReceipt> {
    const files = credentials.map((credential) => path.join(this.options.directory, `${referenceKey(credential)}.json`));
    for (const file of files) this.staged.set(file, (this.staged.get(file) ?? 0) + 1);
    const unstage = () => Promise.all(files.map((file) => this.unstage(file)));
    try {
      privateDirectory(this.options.directory);
      for (const [index, file] of files.entries()) {
        await this.removals.get(file);
        await durableJson(file, credentials[index]);
      }
    } catch (error) {
      await unstage();
      // Nothing was sent: on a disk that takes no file, the start is refused with that reason.
      throw refuseUnrecordedStart(error, this.options.root);
    }
    try {
      const receipt = await client.start(operation);
      await unstage();
      return receipt;
    } catch (error) {
      if (mayStillStart(error)) setTimeout(() => void unstage(), UNANSWERED_START_MS).unref?.();
      else await unstage();
      throw error;
    }
  }
  /** One start fewer needs the file: the last one deletes it. */
  private async unstage(file: string) {
    const starts = (this.staged.get(file) ?? 1) - 1;
    if (starts) this.staged.set(file, starts);
    else {
      this.staged.delete(file);
      await this.remove(file).catch(() => this.schedule(LEFTOVERS_RETRY_MS));
    }
  }
  private remove(file: string): Promise<void> {
    const removal = fs
      .unlink(file)
      .catch((error: unknown) => {
        if (!missing(error)) throw error;
      })
      .finally(() => this.removals.delete(file));
    this.removals.set(file, removal.catch(() => undefined));
    return removal;
  }

  /** Deletes what earlier releases left, in the background: soon after the
   * worker started, a few files at a time. Whatever stops it, the worker's
   * next start goes on. */
  clearLeftovers() {
    this.schedule(LEFTOVERS_AFTER_MS);
  }
  /** Stops before the next file. */
  close() {
    this.closed = true;
    clearTimeout(this.pass);
  }
  private schedule(afterMs: number) {
    if (this.closed || this.pass) return;
    this.pass = setTimeout(() => {
      void this.clear()
        .catch((error: unknown) => {
          this.options.log(`could not look for secrets of earlier commands in ${this.options.directory} (${reason(error)}); tried again in ${LEFTOVERS_RETRY_MS / 60_000} minutes`);
          return false;
        })
        .then((done) => {
          this.pass = undefined;
          if (!done) this.schedule(LEFTOVERS_RETRY_MS);
        });
    }, afterMs);
    this.pass.unref?.();
  }
  /** One pass; answers whether nothing is left. */
  private async clear(): Promise<boolean> {
    const { directory, log } = this.options;
    let names: string[];
    try {
      names = (await fs.readdir(directory)).filter((name) => SNAPSHOT_FILE.test(name));
    } catch (error) {
      if (missing(error)) return true;
      throw error;
    }
    const files = (count: number) => (count === 1 ? "1 file" : `${formatCount(count)} files`);
    if (names.length > LEFTOVERS_BATCH) log(`deleting ${files(names.length)} with secrets of earlier commands from ${directory}, in the background: commands no longer leave one`);
    let deleted = 0, left = 0, failure: unknown;
    for (let index = 0; index < names.length && !this.closed; index += LEFTOVERS_BATCH) {
      const started = performance.now();
      for (const name of names.slice(index, index + LEFTOVERS_BATCH)) {
        if (this.closed) break;
        const file = path.join(directory, name);
        // A start of this process needs it now: it deletes it itself.
        if (this.staged.has(file)) continue;
        try {
          await this.remove(file);
          deleted++;
        } catch (error) {
          // Another program holds it (Windows), say.
          left++;
          failure ??= error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(LEFTOVERS_MIN_REST_MS, (performance.now() - started) * LEFTOVERS_REST)));
    }
    if (deleted) log(`deleted ${files(deleted)} with secrets of earlier commands from ${directory}${this.closed ? "; the next start deletes the rest" : ""}`);
    if (left) log(`${files(left)} with secrets of earlier commands could not be deleted from ${directory} (${reason(failure)}); tried again in ${LEFTOVERS_RETRY_MS / 60_000} minutes`);
    // The empty directory goes too, at once: no start can make it again meanwhile.
    if (!left && !this.closed && !this.staged.size)
      try {
        rmdirSync(directory);
      } catch {
        // Something else is in it.
      }
    return !left;
  }
}
