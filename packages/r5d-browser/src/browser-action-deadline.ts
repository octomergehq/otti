import { AsyncLocalStorage } from "node:async_hooks";
import { BROWSER_ACTION_DEADLINE_MS, isReadOnlyBrowserAction } from "@ricsam/r5d-api/browser-action-policy";

export class BrowserActionTimeout extends Error {
  readonly code = "browser_timeout";
  constructor() { super("Browser action deadline exceeded"); this.name = "TimeoutError"; }
}
const scopes = new AsyncLocalStorage<{ readonly expired: boolean }>();
export function assertBrowserActionLive() {
  if (scopes.getStore()?.expired) throw new BrowserActionTimeout();
}

/** Run part of an action in its own fence. `fence()` stops every later
 * Playwright call that part makes, including calls in its caught/finally
 * continuations, while the rest of the action keeps running. The action's own
 * deadline still fences the part. */
export function fencedBrowserWork<T>(work: () => Promise<T>): { result: Promise<T>; fence: () => void } {
  const parent = scopes.getStore();
  let fenced = false;
  const scope = { get expired() { return fenced || !!parent?.expired; } };
  return { result: scopes.run(scope, work), fence: () => { fenced = true; } };
}

/** Run outside any action's fence. Only for effect-free reads that serve every
 * action, such as a renderer liveness probe. */
export function outsideBrowserActions<T>(read: () => T): T {
  return scopes.exit(read);
}

/** Fence every subsequent Playwright call, including calls in caught/finally
 * continuations. Identity is stable and argument proxies are unwrapped. Never
 * wrap plain result data, buffers, or promises themselves. */
export function fencedBrowserObject<T extends object>(root: T, isLive: () => boolean = () => true): T {
  const proxies = new WeakMap<object, any>(), originals = new WeakMap<object, any>();
  const callbacks = new WeakMap<Function, Function>();
  const wrap = (value: any): any => {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(wrap);
    if (typeof value.then === "function") return value.then(wrap);
    if (Object.getPrototypeOf(value) === Object.prototype || Buffer.isBuffer(value)) return value;
    if (proxies.has(value)) return proxies.get(value);
    const proxy = new Proxy(value, {
      get(target, key) {
        const member = Reflect.get(target, key, target);
        if (typeof member !== "function") return wrap(member);
        return (...args: any[]) => {
          assertBrowserActionLive();
          if (!isLive()) throw new BrowserActionTimeout();
          return wrap(member.apply(target, args.map(arg => {
            if (typeof arg !== "function") return originals.get(arg) ?? arg;
            // Event callbacks receive Playwright objects too. Evaluation functions
            // are source-serialized by Playwright and must remain untouched.
            if (!["on", "once", "off", "addListener", "removeListener"].includes(String(key))) return arg;
            if (!callbacks.has(arg)) callbacks.set(arg, (...values: any[]) => {
              if (!isLive()) return;
              return arg(...values.map(wrap));
            });
            return callbacks.get(arg);
          })));
        };
      },
    });
    proxies.set(value, proxy); originals.set(proxy, value); fencedOriginals.set(proxy, { value, isLive });
    return proxy;
  };
  return wrap(root);
}

const fencedOriginals = new WeakMap<object, { value: object; isLive: () => boolean }>();
/** The Playwright object a fenced proxy stands for, for code that passes
 * Playwright objects into Playwright's own internals, which compare object
 * identities (browser-secret-fill.ts). Calls on it bypass the fence: call
 * `live()` before each one. Anything else returns itself, always live. */
export function unfencedBrowserObject<T extends object>(value: T): { value: T; live: () => void } {
  const entry = fencedOriginals.get(value);
  return {
    value: (entry?.value ?? value) as T,
    live: () => {
      assertBrowserActionLive();
      if (entry && !entry.isLive()) throw new BrowserActionTimeout();
    },
  };
}

export function browserTimeoutResult(action: string, input?: unknown) {
  return { status: "Error", code: "browser_timeout", error: "browser_timeout", outcomeVerified: false,
    retrySafe: isReadOnlyBrowserAction(action, input),
    recovery: "The browser action exceeded its deadline. Automation was disconnected without closing Chrome or tabs. A dispatched effect may still finish in Chrome; inspect current state and do not replay mutations." };
}

export class BrowserActionDeadlines {
  private active = new Map<string, { id: string; action: string; startedAt: string; time: number }>();
  private lastCompletedAt: string | null = null;
  constructor(private readonly recover: () => void, private readonly deadlineMs = BROWSER_ACTION_DEADLINE_MS) {}
  progress() {
    const oldest = [...this.active.values()].sort((a,b) => a.time-b.time)[0];
    return { oldestInFlight: oldest ? { id: oldest.id, action: oldest.action, startedAt: oldest.startedAt, ageMs: Math.max(0, Date.now()-oldest.time) } : null, lastCompletedAt: this.lastCompletedAt };
  }
  /** How many actions are under way, without the client's own look at the tabs (`catalog`). */
  get underWay(): number {
    return [...this.active.keys()].filter((id) => id !== "catalog").length;
  }
  /** `recover` overrides the constructor's recovery for this action: with one
   * Chrome per browser session, the Chrome the action addresses. */
  async run<T>(id: string, action: string, execute: () => Promise<T>, recover: () => void = this.recover): Promise<T> {
    assertBrowserActionLive();
    const scope = { expired: false }, time = Date.now();
    this.active.set(id, { id, action, time, startedAt: new Date(time).toISOString() });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        scopes.run(scope, execute),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          scope.expired = true;
          // Recovery must synchronously revoke the old connection/generation and
          // schedule bounded reconnection, not hold the receipt hostage to CDP.
          try { recover(); } catch {} finally { reject(new BrowserActionTimeout()); }
        }, this.deadlineMs); }),
      ]);
    } finally {
      clearTimeout(timer); this.active.delete(id); this.lastCompletedAt = new Date().toISOString();
    }
  }
}
