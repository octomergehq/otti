type RelayAction = { id: string; requestHash: string };
export type PersonalBrowserAcknowledgement = {
  id: string;
  requestHash: string;
  state: "completed" | "unknown";
  result: unknown;
};

/** Shutdown cancels queue observation, never an admitted browser effect or its receipt. */
export class PersonalBrowserRelayShutdown {
  private readonly polls = new AbortController();
  get stopping() { return this.polls.signal.aborted; }
  get pollSignal() { return this.polls.signal; }
  stop() { this.polls.abort(); }

  async dispatch<T extends RelayAction>(
    actions: readonly T[],
    execute: (action: T) => Promise<unknown>,
    acknowledge: (receipt: PersonalBrowserAcknowledgement) => Promise<unknown>,
  ): Promise<void> {
    for (const action of actions) {
      if (this.stopping) break;
      let state: "completed" | "unknown" = "completed", result: unknown;
      try { result = await execute(action); }
      catch { state = "unknown"; result = { operationId: action.id, state: "unknown", reason: "browser_boundary_failed" }; }
      const receipt = { id: action.id, requestHash: action.requestHash, state, result };
      // Even if TERM arrived during execution, attempt its original final ACK.
      // ACKs have their own bounded network timeout; cancelling a poll must not
      // cancel this write or manufacture a different native outcome.
      for (;;) {
        try { await acknowledge(receipt); break; }
        catch {
          if (this.stopping) break;
          await new Promise<void>(resolve => {
            const done = () => { clearTimeout(timer); this.pollSignal.removeEventListener("abort", done); resolve(); };
            const timer = setTimeout(done, 1500);
            this.pollSignal.addEventListener("abort", done, { once: true });
          });
          if (this.stopping) break;
        }
      }
    }
  }
}
