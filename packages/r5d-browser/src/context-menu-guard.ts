import type { Frame, Page } from "playwright-core";

/** Agents' input never opens Chrome's own context menu. Chrome shows that
 * menu for a `contextmenu` event
 * the page did not prevent, outside the page, where agents can neither see nor
 * use it; on macOS it also holds every tab close of that Chrome until someone
 * dismisses it at the Mac. While an agent's right-click, ContextMenu key or
 * Shift+F10 runs, every frame gets a listener on its window, which sees the
 * event last as it bubbles: it prevents the event's default unless the page
 * did. The page's own handlers have run by then and open its menus as before.
 * Best effort: a frame that does not answer in time, or a page that stops the
 * event's propagation without preventing its default, still gets Chrome's. */

/** What a result says when only Chrome's own menu would have opened. */
export const CONTEXT_MENU_SUPPRESSED =
  "The page opened no menu of its own here, so nothing opened: Chrome's own context menu is not opened for agents, who cannot see or use it, and on a Mac no tab closes while it is open.";

/** How long a frame may take to arm or disarm its listener. */
const GUARD_CALL_MS = 2_000;
/** A listener left armed (its frame did not answer the disarm) lets go after this. */
const GUARD_LIFETIME_MS = 30_000;

/** Whether keys open a context menu: the ContextMenu key, or Shift+F10. */
export function opensContextMenu(keys: unknown[], modifiers: string[]): boolean {
  return keys.some((key) => {
    if (typeof key !== "string") return false;
    const parts = key.split("+");
    const last = parts.at(-1);
    return last === "ContextMenu" || (last === "F10" && (parts.includes("Shift") || modifiers.includes("Shift")));
  });
}

/** Runs in a frame: the listener, kept under a key only the client knows. */
function arm({ key, lifetimeMs }: { key: string; lifetimeMs: number }) {
  const until = Date.now() + lifetimeMs;
  const state = { suppressed: false, remove: () => window.removeEventListener("contextmenu", guard) };
  function guard(event: Event) {
    if (Date.now() > until) return state.remove();
    if (event.defaultPrevented) return;
    event.preventDefault();
    state.suppressed = true;
  }
  window.addEventListener("contextmenu", guard);
  Object.defineProperty(window, Symbol.for(key), { value: state, configurable: true });
}

/** Runs in a frame: removes the listener, and says whether it prevented Chrome's menu. */
function disarm(key: string): boolean {
  const state = (window as unknown as Record<symbol, { suppressed: boolean; remove: () => void } | undefined>)[Symbol.for(key)];
  if (!state) return false;
  state.remove();
  delete (window as unknown as Record<symbol, unknown>)[Symbol.for(key)];
  return state.suppressed;
}

function bounded<T>(operation: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([operation.catch(() => fallback), new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), GUARD_CALL_MS)))]).finally(() =>
    clearTimeout(timer),
  );
}

/** Runs `work`, an agent's input that can open a context menu, without Chrome's
 * own menu. A result whose event only Chrome would have answered says so. */
export async function withoutChromeContextMenu<T extends Record<string, unknown>>(page: Page, work: () => Promise<T>): Promise<T> {
  const key = `r5d-context-menu-guard:${crypto.randomUUID()}`;
  const armed = (
    await Promise.all(
      page.frames().map((frame) => bounded(frame.evaluate(arm, { key, lifetimeMs: GUARD_LIFETIME_MS }).then((): Frame | undefined => frame), undefined)),
    )
  ).filter((frame): frame is Frame => !!frame);
  // A frame the input navigated or removed took its listener with it.
  const disarmAll = async () => (await Promise.all(armed.map((frame) => bounded(frame.evaluate(disarm, key), false)))).some(Boolean);
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await disarmAll();
    throw error;
  }
  return (await disarmAll()) ? { ...result, contextMenu: CONTEXT_MENU_SUPPRESSED } : result;
}
