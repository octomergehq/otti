/**
 * Who uses a checkout right now. Commands that start in it and file tools that write there do so side by side
 * (`beside`): they wait for nothing that Git does in the project's repository, for this branch or for others. A step
 * that changes the checkout as a whole has it alone (`alone`): its installation, a reset, a pull, its move or its
 * removal. It waits until those it met are done, and whoever comes later waits for it, in the order they came.
 *
 * Commands that run already count for nothing here: a step that can't do with them asks the keeper.
 */
export class CheckoutGate {
  private readonly checkouts = new Map<string, Checkout>();
  /** `free`: called whenever a checkout is free again. */
  constructor(private readonly free: () => void = () => undefined) {}

  /** Whether somebody uses the checkout, or waits to. */
  inUse(id: string): boolean {
    return this.checkouts.has(id);
  }
  beside<T>(id: string, use: () => Promise<T>): Promise<T> {
    return this.use(id, false, use);
  }
  alone<T>(id: string, use: () => Promise<T>): Promise<T> {
    return this.use(id, true, use);
  }
  /** Takes all of them alone, at once, or none of them: null where one is in use. The answer gives them back. */
  tryAlone(ids: Iterable<string>): (() => void) | null {
    const taken = [...new Set(ids)];
    if (taken.some((id) => this.checkouts.has(id))) return null;
    for (const id of taken) this.checkouts.set(id, { users: 1, alone: true, waiting: [] });
    let given = false;
    return () => {
      if (given) return;
      given = true;
      for (const id of taken) this.leave(id);
    };
  }

  private async use<T>(id: string, alone: boolean, use: () => Promise<T>): Promise<T> {
    const checkout = this.checkouts.get(id);
    if (!checkout) this.checkouts.set(id, { users: 1, alone, waiting: [] });
    else if (!alone && !checkout.alone && !checkout.waiting.length) checkout.users++;
    // Whoever lets it in counts it as a user (`leave`).
    else await new Promise<void>((enter) => checkout.waiting.push({ alone, enter }));
    try {
      return await use();
    } finally {
      this.leave(id);
    }
  }
  private leave(id: string) {
    const checkout = this.checkouts.get(id)!;
    if (--checkout.users) return;
    const next = checkout.waiting.shift();
    if (!next) {
      this.checkouts.delete(id);
      return this.free();
    }
    checkout.alone = next.alone;
    const entering = [next];
    while (!checkout.alone && checkout.waiting.length && !checkout.waiting[0]!.alone) entering.push(checkout.waiting.shift()!);
    checkout.users = entering.length;
    for (const { enter } of entering) enter();
  }
}
type Checkout = { users: number; alone: boolean; waiting: Array<{ alone: boolean; enter: () => void }> };
