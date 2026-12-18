/**
 * Passkey (WebAuthn) prompts. Chrome
 * draws a page's passkey prompt outside the page, so neither screenshots nor a
 * remote takeover's picture show it. While it is pending Chrome drops every
 * mouse, keyboard and wheel event sent to the tab (DevTools input still
 * reports success), also while the tab is in the background and the prompt is
 * not on the screen at all, and it never ends the request by itself. A reload
 * or navigation ends it, and so does aborting the request.
 *
 * This main-world script runs in every document of a tracked tab, before the
 * page's own scripts. It reports the requests that can open the prompt
 * (`navigator.credentials.get` or `create` with `publicKey`, except
 * conditional "autofill" requests, which show none) through a DevTools
 * binding, and adds an abort signal of its own to each, so that the client can
 * cancel the prompt: it dispatches `cancelEvent` on the window from an
 * isolated world. The binding is removed from the page's global object before
 * page scripts run, and the built-ins the script uses later are kept from
 * before them. The functions are wrapped in proxies, so they still look native
 * to the usual checks. A page can still bypass or imitate the report (the
 * script runs in its world), so it is advisory: it serves ordinary sign-in
 * pages and never grants anything.
 */
import { BROWSER_COMMAND } from "./log-prefix";

export type PasskeyRequest = "get" | "create";
export type PasskeyReport = { state: "open"; id: number; request: PasskeyRequest } | { state: "closed"; id: number };

/** Most requests one tab may report as pending at once; more are ignored. */
export const MAX_PASSKEY_REQUESTS = 16;

export function passkeyGuardSource(binding: string, cancelEvent: string): string {
  const name = JSON.stringify(binding),
    cancel = JSON.stringify(cancelEvent);
  return `(() => {
  const report = globalThis[${name}];
  try { delete globalThis[${name}]; } catch {}
  const C = globalThis.CredentialsContainer;
  if (typeof report !== "function" || !C || !C.prototype || typeof AbortController !== "function" || typeof Proxy !== "function") return;
  const { apply, get: read } = Reflect, { create: inherit, getOwnPropertyDescriptor: own, defineProperty: define } = Object;
  const stringify = JSON.stringify, then = Promise.prototype.then, Signal = AbortSignal, any = typeof Signal.any === "function" ? Signal.any : undefined;
  const Controller = AbortController, abort = Controller.prototype.abort, signalOf = own(Controller.prototype, "signal").get;
  const listen = EventTarget.prototype.addEventListener, Abort = DOMException, Guard = Proxy;
  const send = (message) => { try { apply(report, undefined, [apply(stringify, JSON, [message])]); } catch {} };
  const pending = new Map(), set = Map.prototype.set, remove = Map.prototype.delete, each = Map.prototype.forEach;
  let seq = 0;
  apply(listen, globalThis, [${cancel}, () => {
    apply(each, pending, [(controller) => { try { apply(abort, controller, [new Abort("The passkey prompt was cancelled.", "AbortError")]); } catch {} }]);
  }]);
  for (const request of ["get", "create"]) {
    const descriptor = own(C.prototype, request);
    const original = descriptor && descriptor.value;
    if (typeof original !== "function") continue;
    const guarded = new Guard(original, { apply(target, self, args) {
      const options = args[0];
      if (!options || typeof options !== "object" || !read(options, "publicKey") || read(options, "mediation") === "conditional") return apply(target, self, args);
      const id = ++seq, controller = new Controller();
      let fixed;
      try {
        let signal = apply(signalOf, controller, []);
        const page = read(options, "signal");
        if (page && any) signal = apply(any, Signal, [[page, signal]]);
        else if (page) {
          if (page.aborted) apply(abort, controller, [page.reason]);
          else apply(listen, page, ["abort", () => apply(abort, controller, [page.reason]), { once: true }]);
        }
        // The page's own options, with the combined signal in place of
        // theirs: members on their prototype chain included, and their getters
        // still run on them. A signal the page made non-configurable cannot be
        // replaced that way; it is shadowed instead.
        const field = own(options, "signal");
        fixed = field && !field.configurable
          ? inherit(options, { signal: { value: signal, enumerable: true } })
          : new Guard(options, { get: (object, key) => (key === "signal" ? signal : read(object, key, object)) });
      } catch {
        // Not an AbortSignal: Chrome rejects the request itself, as without this script.
        return apply(target, self, args);
      }
      const forwarded = [fixed];
      for (let index = 1; index < args.length; index++) forwarded[index] = args[index];
      const result = apply(target, self, forwarded);
      apply(set, pending, [id, controller]);
      send({ state: "open", id, request });
      const done = () => { if (apply(remove, pending, [id])) send({ state: "closed", id }); };
      try { apply(then, result, [done, done]); } catch { done(); }
      return result;
    } });
    define(C.prototype, request, { ...descriptor, value: guarded });
  }
})();`;
}

/** A report from the page: page-controlled JSON, validated. */
export function parsePasskeyReport(payload: string): PasskeyReport | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "number" || !Number.isSafeInteger(v.id) || v.id < 1) return null;
  if (v.state === "closed") return { state: "closed", id: v.id };
  if (v.state === "open" && (v.request === "get" || v.request === "create")) return { state: "open", id: v.id, request: v.request };
  return null;
}

/** What an agent is told while a passkey prompt is open. It names the
 * browser client by the command its install has. On Linux the browser
 * usually runs on a server, where no one can complete
 * the prompt: no security key, Bluetooth or screen of the user's is there. On
 * Windows the user completes it at the PC, where the tab's window is on the
 * screen. */
export const PASSKEY_PROMPT_RECOVERY =
  process.platform === "linux"
    ? `Chrome shows a passkey prompt for this tab, outside the page: screenshots and remote takeover don't show it, and Chrome ignores mouse, keyboard and scroll input to the tab until the prompt is completed or cancelled. This ${BROWSER_COMMAND} runs on Linux, typically on a server, where no one can complete a passkey prompt. Cancel it with browser_handle_dialog, the prompt's dialogId and decision "dismiss": the page's request fails as if the user had pressed Cancel. Then sign in another way within the user's request, or link the tab so that the user does in a remote takeover. Reloading or navigating the tab also ends it. Reading the page, screenshots and scripts keep working meanwhile.`
    : process.platform === "win32"
      ? `Chrome shows a passkey prompt for this tab, outside the page: screenshots and remote takeover don't show it, and Chrome ignores mouse, keyboard and scroll input to the tab until the prompt is completed or cancelled. Only the user can complete it, at the Windows PC that runs ${BROWSER_COMMAND} (Windows Hello, a security key, or a phone that scans its QR code), where the tab's window is on the screen, perhaps behind other windows: link the tab in your message, and its Bring to front puts the prompt in front of the user. When signing in another way is within the user's request, cancel it with browser_handle_dialog, the prompt's dialogId and decision "dismiss": the page's request fails as if the user had pressed Cancel. Reloading or navigating the tab also ends it. Reading the page, screenshots and scripts keep working meanwhile.`
      : `Chrome shows a passkey prompt for this tab, outside the page: screenshots and remote takeover don't show it, and Chrome ignores mouse, keyboard and scroll input to the tab until the prompt is completed or cancelled. Only the user can complete it, on the Mac that runs ${BROWSER_COMMAND} (Touch ID, a security key, or a phone that scans its QR code), and Chrome shows it there only while this tab is the active tab of a window that is not minimized: link the tab in your message, and its Bring to front puts the prompt in front of the user. When signing in another way is within the user's request, cancel it with browser_handle_dialog, the prompt's dialogId and decision "dismiss": the page's request fails as if the user had pressed Cancel. Reloading or navigating the tab also ends it. Reading the page, screenshots and scripts keep working meanwhile.`;
