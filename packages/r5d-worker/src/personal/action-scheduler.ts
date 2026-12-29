import { isPersonalStart, personalActionClass, type PersonalActionClass } from "./action-class";

export type PersonalQueuedAction = { id: string; requestHash: string; transient?: boolean; schedulingPriority?: "background" | "interactive"; queuedAt?: number; request: { kind?: string; sessionId?: string; workbench?: { id?: string }; command?: { id?: string; method?: string; streamId?: string; operationId?: string; runId?: string; sha256?: string; run?: { operationId?: string } } } };

/**
 * The places that actions take while they execute, by what they wait for, so that slow ones never keep quick ones
 * from starting:
 *
 * - `runs`: output, input and stops of runs, and what a call asks before its command. Answered within moments.
 * - `starts`: commands, terminals and file tools' writes. They may wait for their checkout, while a reset or a pull
 *   has it.
 * - `forwards`: forwarded connections, whose reads wait for bytes.
 * - `work`: everything else, such as a search, an installation or a synchronization. Seconds, or minutes. What
 *   somebody waits for has a few places of it to itself.
 */
const PLACES = { runs: 16, starts: 8, forwards: 12, work: 8 };
type Places = keyof typeof PLACES;
const RESPONSIVE_WORK_PLACES = 4;
/** Commands that start at once in one checkout, and files that one conversation reads or searches at once. */
const AT_ONCE = 4;

const RUN_KINDS = new Set(["terminal", "agent", "remote", "run"]);
const RUN_POLLS = new Set(["poll", "processPoll"]);
const FILE_READS = new Set(["read", "list", "walk", "search", "file", "directory", "raw"]);

/** Native receipts own effects. This only admits bounded independent transport
 * lanes. Workspace authority owns filesystem serialization; this transport keeps
 * actions ordered only within their actual workbench, process, or TCP stream. */
export class PersonalActionScheduler {
  private readonly active = new Map<string, { hash: string; places: Places; lane: string; crowd: string | null; actionClass: PersonalActionClass; task: Promise<void> }>();
  private readonly waiting = new Map<string, number>();
  private readonly lastServed = new Map<string, number>();
  private admitted = 0;
  private completed = 0;
  private maxQueueDelayMs = 0;
  private maxExecutionMs = 0;
  private readonly samples: Array<{ method: string; queueDelayMs: number; executionMs: number; queueDepth: number }> = [];
  diagnostics() { return { active: this.active.size, pending: this.waiting.size, admitted: this.admitted, completed: this.completed, maxQueueDelayMs: this.maxQueueDelayMs, maxExecutionMs: this.maxExecutionMs, samples: [...this.samples] }; }
  get idle() { return this.active.size === 0; }
  /** Whether an admitted action of this class is still executing (a switch
   * waits for mutations only; reads, controls and streams never hold it). */
  running(actionClass: PersonalActionClass) { return [...this.active.values()].some(value => value.actionClass === actionClass); }
  constructor(
    private readonly execute: (action: PersonalQueuedAction) => Promise<void>,
    private readonly failed: (error: unknown) => void,
  ) {}
  accept(actions: PersonalQueuedAction[]) {
    const now = Date.now();
    const present = new Set(actions.map(action => action.id));
    for (const id of this.waiting.keys()) if (!present.has(id)) this.waiting.delete(id);
    for (const action of actions) if (!this.active.has(action.id) && !this.waiting.has(action.id)) {
      const queued = action.queuedAt ?? NaN;
      this.waiting.set(action.id, Number.isFinite(queued) ? Math.min(now, queued) : now);
    }
    while (this.waiting.size > 2048) this.waiting.delete(this.waiting.keys().next().value!);
    // Least recently served workbenches get the next free slots. Stable sort
    // preserves order inside each workbench/lane, including mutation order.
    const ordered = [...actions].sort((a, b) => (this.lastServed.get(workbenchOf(a)) ?? 0) - (this.lastServed.get(workbenchOf(b)) ?? 0));
    for (const action of ordered) {
      const previous = this.active.get(action.id);
      if (previous) {
        if (previous.hash !== action.requestHash) throw new Error("Personal action identity changed while active");
        continue;
      }
      const { places, lane, crowd, responsive } = placeOf(action), workbenchId = workbenchOf(action);
      const active = [...this.active.values()];
      if (active.filter(value => value.places === places).length >= PLACES[places] + (places === "work" && responsive ? RESPONSIVE_WORK_PLACES : 0)) continue;
      if (active.some(value => value.lane === lane) || (crowd !== null && active.filter(value => value.crowd === crowd).length >= AT_ONCE)) continue;
      const method = action.request.command?.method ?? "unknown";
      const admittedAt = Date.now(), queueDelayMs = admittedAt - (this.waiting.get(action.id) ?? admittedAt), queueDepth = this.waiting.size;
      this.waiting.delete(action.id);
      this.lastServed.delete(workbenchId);
      this.lastServed.set(workbenchId, ++this.admitted);
      if (this.lastServed.size > 1024) this.lastServed.delete(this.lastServed.keys().next().value!);
      this.maxQueueDelayMs = Math.max(this.maxQueueDelayMs, queueDelayMs);
      const task = Promise.resolve().then(() => this.execute(action)).catch(this.failed).finally(() => {
        this.active.delete(action.id);
        const executionMs = Date.now() - admittedAt;
        this.completed++;
        this.maxExecutionMs = Math.max(this.maxExecutionMs, executionMs);
        this.samples.push({ method, queueDelayMs, executionMs, queueDepth });
        if (this.samples.length > 128) this.samples.shift();
      });
      this.active.set(action.id, { hash: action.requestHash, places, lane, crowd, actionClass: personalActionClass(action.request), task });
    }
  }
  async drain() { await Promise.all([...this.active.values()].map(value => value.task)); }
  /** Waits up to `timeoutMs` for everything admitted to settle; returns whether it did. */
  async settle(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      this.drain().then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timer);
    return settled;
  }
}

const workbenchOf = ({ request }: PersonalQueuedAction) => request.workbench?.id ?? request.sessionId ?? "unknown";

/** Where an action has its place, the lane it is alone in (what has to stay in order), and the crowd of which only
 * some execute at once. `responsive`: somebody waits for it. */
function placeOf(action: PersonalQueuedAction): { places: Places; lane: string; crowd: string | null; responsive: boolean } {
  const { request } = action, { kind = "", sessionId, command } = request, method = command?.method ?? "", workbenchId = workbenchOf(action);
  const responsive = action.schedulingPriority === "interactive" || ["terminal", "agent", "remote", "computer"].includes(kind);
  const place = (places: Places, lane: string, crowd: string | null = null) => ({ places, lane, crowd, responsive });
  if (kind === "tcp") return place("forwards", typeof command?.streamId === "string" ? `tcp:${sessionId}:${command.streamId}` : `mutation:${workbenchId}`);
  // One conversation's starts and writes stay in order. Another's wait for none of them.
  if (isPersonalStart(request) || ((kind === "product" || kind === "remote") && method === "fileWrite")) return place("starts", `start:${sessionId}:${workbenchId}`, `starts:${workbenchId}`);
  if (RUN_KINDS.has(kind)) {
    const run = command?.operationId ?? command?.runId ?? command?.run?.operationId ?? command?.id ?? "unknown";
    if (RUN_POLLS.has(method)) return place("runs", `execution-poll:${sessionId}:${run}`);
    if (personalActionClass(request) === "control") return place("runs", `execution-action:${sessionId}:${run}`);
    if (method === "status") return place("runs", `status:${sessionId}`);
  }
  // A shell's artifact check stands between the agent and its command.
  if (kind === "inspect" && (method === "metadata" || method === "artifacts")) return place("runs", `inspect:${method}:${workbenchId}`);
  // Files are read and searched side by side.
  if ((kind === "inspect" || kind === "remote") && FILE_READS.has(method)) return place("work", `read:${action.id}`, `reads:${sessionId}`);
  if (kind === "inspect" || kind === "remote") return place("work", `${kind}:${method}:${workbenchId}`);
  // Chunks of one content object stay ordered; different objects of the
  // same session transfer side by side instead of behind the workbench's
  // synchronization lane, which artifact bytes never touch.
  if (kind === "product" && method === "materializeArtifact" && typeof command?.sha256 === "string") return place("work", `artifact:${sessionId}:${command.sha256}`);
  // Steps on a screen never wait for the conversation's commands, nor a cancellation for the steps it is for.
  if (kind === "computer") return place("work", `computer:${method}`);
  return place("work", `mutation:${workbenchId}`);
}
