/** Local receipt retirement is serialized with admission and execution for the
 * same ID. A stale fetched delivery must ask the server again after a previous
 * receipt was consumed; removing its local proof alone never permits replay. */
export class PersonalActionLifecycle {
  private readonly active = new Map<string, { hash: string; done: Promise<void> }>();
  private reconciliation: Promise<void> | undefined;
  constructor(private readonly options: {
    admit(action: { id: string; requestHash: string }): Promise<{ execute: boolean; retired: boolean }>;
    candidates(): string[];
    retired(ids: string[]): Promise<string[]>;
    remove(id: string): void;
  }) {}

  run(action: { id: string; requestHash: string }, executeAndAcknowledge: () => Promise<boolean>): Promise<void> {
    const previous = this.active.get(action.id);
    if (previous) {
      if (previous.hash !== action.requestHash) return Promise.reject(new Error("Personal action identity changed while active"));
      return previous.done;
    }
    // Register synchronously before the first admission await. Reconciliation
    // cannot delete a receipt while this delivery is between preflight and use.
    const done = Promise.resolve().then(async () => {
      const admission = await this.options.admit({ id: action.id, requestHash: action.requestHash });
      if (!admission.execute) {
        if (admission.retired) this.options.remove(action.id);
        return;
      }
      if (await executeAndAcknowledge()) this.options.remove(action.id);
    }).finally(() => { this.active.delete(action.id); });
    this.active.set(action.id, { hash: action.requestHash, done });
    return done;
  }

  reconcile(): Promise<void> {
    if (this.reconciliation) return this.reconciliation;
    this.reconciliation = Promise.resolve().then(async () => {
      const ids = this.options.candidates().filter(id => !this.active.has(id)).slice(0, 256);
      if (!ids.length) return;
      const allowed = new Set(ids);
      for (const id of await this.options.retired(ids)) {
        if (allowed.has(id) && !this.active.has(id)) this.options.remove(id);
      }
    }).finally(() => { this.reconciliation = undefined; });
    return this.reconciliation;
  }
}
