import { personalActionClass, type PersonalActionClass } from "./action-class";

export type PersonalQueuedAction = { id: string; requestHash: string; transient?: boolean; schedulingPriority?: "background" | "interactive"; queuedAt?: number; request: { kind?: string; sessionId?: string; workbench?: { id?: string }; command?: { id?: string; method?: string; streamId?: string; operationId?: string; runId?: string; sha256?: string; run?: { operationId?: string } } } };

/** Native receipts own effects. This only admits bounded independent transport
 * lanes. Workspace authority owns filesystem serialization; this transport keeps
 * actions ordered only within their actual workbench, process, or TCP stream.
 * Terminal, agent, TCP and explicitly interactive traffic has a small bounded
 * reserve so background workbench inspections cannot consume every connection
 * needed to control it. */
export class PersonalActionScheduler {
  private readonly active = new Map<string, { hash: string; lane: string; actionClass: PersonalActionClass; task: Promise<void> }>();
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
    private readonly limit = 8,
    private readonly responsiveReserve = 4,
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
    const workbench = (action: PersonalQueuedAction) => action.request.workbench?.id ?? action.request.sessionId ?? "unknown";
    const ordered = [...actions].sort((a, b) => (this.lastServed.get(workbench(a)) ?? 0) - (this.lastServed.get(workbench(b)) ?? 0));
    for (const action of ordered) {
      const previous = this.active.get(action.id);
      if (previous) {
        if (previous.hash !== action.requestHash) throw new Error("Personal action identity changed while active");
        continue;
      }
      const request = action.request;
      const command = request.command;
      const executionId = command?.operationId ?? command?.runId ?? command?.run?.operationId ?? command?.id ?? "unknown";
      const workbenchId = request.workbench?.id ?? request.sessionId ?? "unknown";
      // A shell's artifact check stands between the agent and its command, so
      // it is answered from the responsive reserve like path metadata.
      const responsive = action.schedulingPriority === "interactive" || ["terminal", "agent", "tcp", "remote", "computer"].includes(request.kind ?? "") || (request.kind === "inspect" && ["metadata", "artifacts"].includes(command?.method ?? ""));
      const runKind = ["terminal", "agent", "remote"].includes(request.kind ?? "");
      const lane = request.kind === "tcp" && typeof request.command?.streamId === "string"
        ? `tcp:${request.sessionId}:${request.command.streamId}`
        // Chunks of one content object stay ordered; different objects of the
        // same session transfer side by side instead of behind the workbench's
        // synchronization lane, which artifact bytes never touch.
        : request.kind === "product" && command?.method === "materializeArtifact" && typeof command.sha256 === "string"
          ? `artifact:${request.sessionId}:${command.sha256}`
        : runKind && ["poll", "processPoll"].includes(command?.method ?? "")
          ? `execution-poll:${request.sessionId}:${executionId}`
        : runKind && ["write", "resize", "cancel", "processCancel", "processRelease"].includes(command?.method ?? "")
          ? `execution-action:${request.sessionId}:${executionId}`
        : request.kind === "inspect"
          ? `inspect:${command?.method}:${workbenchId}`
        // Steps on a screen never wait for the conversation's commands, nor a cancellation for the steps it is for.
        : request.kind === "computer"
          ? `computer:${command?.method}`
        // A remote's file reads run side by side with its commands.
        : request.kind === "remote" && !["start", "open", "fileWrite"].includes(command?.method ?? "")
          ? `remote-read:${command?.method}:${workbenchId}`
          : `mutation:${workbenchId}`;
      const capacity = this.limit + (responsive ? this.responsiveReserve : 0);
      if (this.active.size >= capacity || [...this.active.values()].some(value => value.lane === lane)) continue;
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
        this.samples.push({ method: command?.method ?? "unknown", queueDelayMs, executionMs, queueDepth });
        if (this.samples.length > 128) this.samples.shift();
      });
      this.active.set(action.id, { hash: action.requestHash, lane, actionClass: personalActionClass(request), task });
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
