import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type { ElementHandle, Page } from "playwright-core";
import { BrowserActionTimeout, unfencedBrowserObject } from "./browser-action-deadline";
import { BrowserDispatchRefusal } from "./browser-refusal";
import { parseSecretOrigin, SECRET_FILL_INPUT_TYPES } from "@ricsam/r5d-api/browser-secret-input";
import { BROWSER_COMMAND } from "./log-prefix";

/**
 * browser_fill_secret: fill one field with a configured secret that
 * the server releases to this client for this one admitted action. The value
 * never travels in the action, its receipt or its result.
 *
 * 1. The ref is resolved once to its element, which stays pinned: a stale or
 *    re-rendered ref is refused, never re-resolved.
 * 2. Every document from the tab's top to the field's frame must be an
 *    http(s) document at exactly the expected origin. Playwright reports each
 *    frame's address from the browser, which a page cannot change; the field's
 *    effective origin and the top document's are read in Playwright's utility
 *    world, which page scripts cannot reach (a page can redefine
 *    `window.origin` in its own world). Cross-origin frames, sandboxed frames
 *    (an opaque origin) and frames that inherit an origin (about:blank,
 *    about:srcdoc, data:, blob:) are refused.
 * 3. The field must be a visible, enabled, editable text-like input.
 * 4. Only then is the value requested from the server.
 * 5. The value is sent once, to the utility world of the same document the
 *    checks ran in: its execution context is pinned, so after a navigation the
 *    call fails instead of running in the new document. That one synchronous
 *    function checks everything again, focuses and selects the field, and
 *    inserts the value with the editing command `insertText`, which fires
 *    trusted input events like typing. Nothing submits the form.
 *
 * The result reports the outcome, never the value or its length. Errors are
 * replaced by fixed messages: a Playwright or Chrome message never leaves this
 * function. Later reads are not masked: a filled password field reads like
 * any password field, and a filled text field, or a page that repeats the
 * value, shows it like any other text. The agent chooses where to fill and
 * what to read afterwards. Only Playwright 1.62.1 is supported; its private
 * server objects are checked first, and any other version refuses the fill.
 */

const requirePlaywright = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
const SUPPORTED_PLAYWRIGHT_VERSION = "1.62.1";
const REF_TIMEOUT_MS = 5_000;

export type SecretRelease = { value: string } | { refused: { code: string; detail?: string } };
/** Asks the server for the secret of the action being executed. The server
 * releases it once, to this browser, for an admitted fill at this origin. */
export type SecretReveal = (request: { expectedOrigin: string }) => Promise<SecretRelease>;

type ServerHandle = { _frame: ServerFrame; dispose(): unknown };
type ServerFrame = { url(): string; parentFrame(): ServerFrame | null; utilityContext(): Promise<ServerContext> };
type ServerContext = {
  evaluate(fn: Function, arg: unknown): Promise<any>;
  injectedScript(): Promise<object>;
  adoptIfNeeded(handle: ServerHandle): Promise<ServerHandle> | null;
};

/** Where an element's frame stands: a refusal names its problem, never its URL. */
type Inspection = {
  origin: string;
  href: string;
  topOrigin: string | null;
  topHref: string | null;
  connected: boolean;
  ownDocument: boolean;
  tag: string;
  field: string | null;
  visible: boolean;
  enabled: boolean;
  editable: boolean;
};

/** Runs in Playwright's utility world of the field's frame. Self-contained: Playwright serializes it. */
function inspectField([injected, node, { pinKey, nonce }]: [any, any, { pinKey: string; nonce: string }]): Inspection {
  const state = (name: string) => {
    try {
      return !!injected.elementState(node, name).matches;
    } catch {
      return false;
    }
  };
  let topOrigin: string | null = null,
    topHref: string | null = null;
  try {
    topOrigin = String(window.top!.origin);
    topHref = String(window.top!.location.href);
  } catch {}
  // The pin identifies this document's utility world for the insertion.
  (globalThis as any)[pinKey] = nonce;
  return {
    origin: String(self.origin),
    href: String(location.href),
    topOrigin,
    topHref,
    connected: !!node.isConnected,
    ownDocument: node.ownerDocument === document,
    tag: String(node.localName ?? node.nodeName ?? "").toLowerCase().slice(0, 40),
    field: node instanceof HTMLInputElement ? String(node.type || "text").toLowerCase().slice(0, 40) : null,
    visible: state("visible"),
    enabled: state("enabled"),
    editable: state("editable"),
  };
}

/** Runs in the pinned utility world. One synchronous task: no navigation can
 * commit between its checks and the insertion. Returns no value. */
function insertSecret([injected, node, request]: [any, any, { pinKey: string; nonce: string; value: string; expectedOrigin: string; field: string }]) {
  const pinned = (globalThis as any)[request.pinKey] === request.nonce;
  const fail = (code: string) => ({ inserted: false, code });
  if (!pinned) return fail("document_changed");
  delete (globalThis as any)[request.pinKey];
  const at = (href: string) => {
    try {
      const url = new URL(href);
      return (url.protocol === "https:" || url.protocol === "http:") && url.origin === request.expectedOrigin;
    } catch {
      return false;
    }
  };
  let top = false;
  try {
    top = window.top!.origin === request.expectedOrigin && at(window.top!.location.href);
  } catch {}
  if (self.origin !== request.expectedOrigin || !at(location.href) || !top) return fail("origin_changed");
  const usable = () => {
    if (!node.isConnected || node.ownerDocument !== document) return "target_changed";
    if (!(node instanceof HTMLInputElement) || String(node.type || "text").toLowerCase() !== request.field) return "field_changed";
    for (const name of ["visible", "enabled", "editable"])
      try {
        if (!injected.elementState(node, name).matches) return "field_unavailable";
      } catch {
        return "field_unavailable";
      }
    return null;
  };
  const before = usable();
  if (before) return fail(before);
  node.focus();
  let active: any = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (active !== node) return fail("focus_refused");
  // A focus handler runs synchronously and may change the field.
  const after = usable();
  if (after) return fail(after);
  node.select();
  const inserted = document.execCommand("insertText", false, request.value);
  return { inserted, valueMatches: node.value === request.value };
}

function refusal(code: string, message: string, details: Record<string, unknown> = {}): BrowserDispatchRefusal {
  return new BrowserDispatchRefusal(code, `${message} Nothing was filled.`, details);
}

/** Playwright's server-side element, or null when this Playwright differs from the pinned version. */
function serverElement(page: Page, handle: ElementHandle): ServerHandle | null {
  try {
    if (requirePlaywright("playwright-core/package.json").version !== SUPPORTED_PLAYWRIGHT_VERSION) return null;
    const connection = (page as unknown as { _connection?: { toImpl?: (value: unknown) => unknown } })._connection;
    if (typeof connection?.toImpl !== "function") return null;
    const server = connection.toImpl(handle) as ServerHandle | undefined;
    const frame = server?._frame;
    if (!server || typeof server.dispose !== "function" || !frame || typeof frame.url !== "function" || typeof frame.parentFrame !== "function" || typeof frame.utilityContext !== "function")
      return null;
    return server;
  } catch {
    return null;
  }
}

/** Where a document is, for a refusal: an http(s) origin, or what kind of
 * address it has instead. Never a whole URL: it can carry tokens. */
function placeOf(href: string | null): string {
  if (!href) return "an unreadable document";
  try {
    const url = new URL(href);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    if (url.href === "about:srcdoc") return "an inline (srcdoc) document";
    if (url.protocol === "about:") return `${url.href.slice(0, 20)}, which inherits its origin`;
    return `a ${url.protocol} document`;
  } catch {
    return "an unknown address";
  }
}

const at = (href: string | null, origin: string) => {
  if (!href) return false;
  try {
    const url = new URL(href);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === origin;
  } catch {
    return false;
  }
};

const FIELD_NAMES: Record<string, string> = { text: "text", password: "password", email: "email", tel: "telephone", url: "URL", search: "search" };

export async function fillSecret(
  page: Page,
  input: { ref: string; envName: string; expectedOrigin: string },
  tabId: string,
  reveal: SecretReveal | undefined,
): Promise<Record<string, unknown>> {
  const expectedOrigin = parseSecretOrigin(input.expectedOrigin);
  const { ref, envName } = input;
  const details = { tabId, ref, envName, expectedOrigin };
  if (!reveal)
    throw refusal("browser_secret_fill_unavailable", `This browser runtime has no connection that can release secrets; only \`${BROWSER_COMMAND} start\` fills them.`, details);
  // Playwright's protocol log prints every CDP message, the insertion's argument included.
  if (/\*|pw:protocol/.test(process.env.DEBUG ?? ""))
    throw refusal("browser_secret_fill_unavailable",
      `This ${BROWSER_COMMAND} runs with Playwright's protocol logging enabled (the DEBUG environment variable), which would print the value. Ask the user to restart it without DEBUG.`, details);
  const raw = unfencedBrowserObject(page);
  let handle: ElementHandle;
  try {
    handle = (await page.locator(`aria-ref=${ref}`).elementHandle({ timeout: REF_TIMEOUT_MS }))!;
    if (!handle) throw new Error("missing");
  } catch (error) {
    if (error instanceof BrowserActionTimeout) throw error;
    throw refusal("browser_secret_target_not_found",
      `Ref ${ref} matches no element in this tab's current page: the page changed or re-rendered since it was read, or the ref is from another tab.` +
      " Read the page again and pass the field's current ref.", details);
  }
  raw.live();
  const server = serverElement(raw.value, unfencedBrowserObject(handle).value);
  if (!server)
    throw refusal("browser_secret_fill_unavailable", `This ${BROWSER_COMMAND} cannot fill secrets with its Playwright version (it supports ${SUPPORTED_PLAYWRIGHT_VERSION}). Update ${BROWSER_COMMAND}.`, details);

  // Every frame from the field's up to the top, as the browser reports their addresses.
  const frames: ServerFrame[] = [];
  for (let frame: ServerFrame | null = server._frame; frame && frames.length < 32; frame = frame.parentFrame()) frames.push(frame);
  const topHref = frames.at(-1)!.url();
  if (!at(topHref, expectedOrigin))
    throw refusal("browser_secret_origin_mismatch",
      `The tab shows ${placeOf(topHref)}, not ${expectedOrigin}. A secret is filled only into a page at the exact origin the user authorized; ` +
      "if the site redirected, read the page and ask the user before filling at another origin.", { ...details, actualOrigin: placeOf(topHref) });
  const frameRefusal = (where: string) =>
    refusal("browser_secret_frame_refused",
      `Ref ${ref} is in an iframe showing ${where}. A secret is filled only into the top-level document or a same-origin iframe at ${expectedOrigin}: ` +
      "cross-origin, sandboxed and inline or inherited-origin (about:blank, srcdoc) frames are refused. Open the frame's own page in a tab instead, if the user authorized it.",
      { ...details, frameOrigin: where });
  for (const frame of frames.slice(0, -1)) if (!at(frame.url(), expectedOrigin)) throw frameRefusal(placeOf(frame.url()));

  let utility: ServerContext, adopted: ServerHandle | null = null;
  const pinKey = `__r5dSecretFill${randomUUID().replaceAll("-", "")}`, nonce = randomUUID();
  let inspection: Inspection;
  try {
    raw.live();
    utility = await server._frame.utilityContext();
    raw.live();
    adopted = (await utility.adoptIfNeeded(server)) ?? null;
    raw.live();
    inspection = await utility.evaluate(inspectField, [await utility.injectedScript(), adopted ?? server, { pinKey, nonce }]);
  } catch (error) {
    await disposeQuietly(adopted);
    if (error instanceof BrowserActionTimeout) throw error;
    throw refusal("browser_secret_target_not_found", `Ref ${ref} could not be inspected: its page navigated or the element was removed. Read the page again.`, details);
  }
  const fail = async (problem: BrowserDispatchRefusal) => {
    await disposeQuietly(adopted);
    throw problem;
  };
  const single = frames.length === 1;
  if (inspection.origin !== expectedOrigin || !at(inspection.href, expectedOrigin)) {
    const where = inspection.origin === "null" ? `${placeOf(inspection.href)} with an opaque (sandboxed) origin` : placeOf(inspection.origin);
    if (single)
      await fail(refusal("browser_secret_origin_mismatch", `The page's effective origin is ${where}, not ${expectedOrigin}. A sandboxed page is refused.`, { ...details, actualOrigin: where }));
    await fail(frameRefusal(where));
  }
  if (inspection.topOrigin !== expectedOrigin || !at(inspection.topHref, expectedOrigin))
    await fail(refusal("browser_secret_origin_mismatch", `The tab's top-level document is not at ${expectedOrigin} (its effective origin is ${inspection.topOrigin === "null" ? "opaque" : placeOf(inspection.topOrigin)}).`, { ...details, actualOrigin: placeOf(inspection.topHref) }));
  if (!inspection.connected || !inspection.ownDocument)
    await fail(refusal("browser_secret_target_not_found", `Ref ${ref} names an element that is no longer in the page. Read the page again.`, details));
  if (!inspection.field || !(SECRET_FILL_INPUT_TYPES as readonly string[]).includes(inspection.field))
    await fail(refusal("browser_secret_field_unsupported",
      `Ref ${ref} is ${inspection.field ? `an input of type ${inspection.field}` : `a <${inspection.tag}> element`}. A secret is filled only into a text, password, email, telephone, URL or search input: pass that input's own ref, not its label or a container.`,
      { ...details, field: inspection.field ?? inspection.tag }));
  const field = inspection.field!;
  if (!inspection.visible || !inspection.enabled || !inspection.editable)
    await fail(refusal("browser_secret_field_unavailable",
      `The ${FIELD_NAMES[field]} field ${ref} is ${!inspection.visible ? "not visible" : !inspection.enabled ? "disabled" : "read-only"}. Make it available (for example, open the form or step it shows it in) and read the page again.`,
      { ...details, field }));

  // Everything checked: ask the server for the value.
  let release: SecretRelease;
  try {
    release = await reveal({ expectedOrigin });
  } catch (error) {
    await disposeQuietly(adopted);
    if (error instanceof BrowserActionTimeout) throw error;
    throw refusal("browser_secret_release_failed", "The server could not be reached to release the secret.", details);
  }
  if ("refused" in release) {
    await disposeQuietly(adopted);
    throw refusal(release.refused.code, release.refused.detail ?? "The server refused to release the secret for this action.", details);
  }
  const value = release.value;
  const frame = single ? "top" : "iframe";
  // The value is still only here. If the checked document is gone (the page
  // navigated while the value was requested), the fill is refused, certainly
  // unfilled; only a failure of the insertion call itself is uncertain.
  let alive = false;
  try {
    raw.live();
    alive = (await utility!.evaluate((key: string) => (globalThis as Record<string, unknown>)[key] !== undefined, pinKey)) === true;
  } catch (error) {
    if (error instanceof BrowserActionTimeout) {
      await disposeQuietly(adopted);
      throw error;
    }
  }
  if (!alive)
    await fail(refusal("browser_secret_document_changed", "The page navigated or reloaded while the secret was being released. Read the page again before retrying.", { ...details, field }));
  let outcome: { inserted: boolean; code?: string; valueMatches?: boolean };
  try {
    raw.live();
    outcome = await utility!.evaluate(insertSecret, [await utility!.injectedScript(), adopted ?? server, { pinKey, nonce, value, expectedOrigin, field }]);
  } catch (error) {
    if (error instanceof BrowserActionTimeout) throw error;
    // A page that navigated before the call refuses it, but a failed call can
    // also follow an insertion whose reply was lost.
    return {
      status: "Error", code: "browser_secret_fill_uncertain", tabId, ref, envName, origin: expectedOrigin, field, frame,
      error: "The page changed while the value was being filled, so it may or may not have been inserted. Read the page before continuing; do not fill it again without checking.",
      outcomeVerified: false, retrySafe: false,
    };
  } finally {
    await disposeQuietly(adopted);
  }
  if (!outcome.inserted) {
    // execCommand dispatches no beforeinput event, so a page cannot cancel the
    // insertion: false means the command did not run, and no handler saw the value.
    const reasons: Record<string, string> = {
      document_changed: "the page navigated after it was checked",
      origin_changed: "the page is no longer at the expected origin",
      target_changed: "the field was removed or replaced after it was checked",
      field_changed: "the field changed its type after it was checked",
      field_unavailable: "the field became hidden, disabled or read-only",
      focus_refused: "the page moved the focus away from the field",
    };
    throw refusal(`browser_secret_${outcome.code ?? "insert_refused"}`,
      `The value was not inserted: ${reasons[outcome.code ?? ""] ?? "the browser refused the text insertion"}. Read the page again before retrying.`, { ...details, field });
  }
  return {
    tabId, ref, envName, origin: expectedOrigin, field, frame, filled: true, valueMatches: outcome.valueMatches === true, submitted: false,
    ...(outcome.valueMatches === true ? {} : { note: "The field now holds a different value than the secret: the page shortened or changed the input (its maximum length or its own input handling)." }),
  };
}

async function disposeQuietly(handle: ServerHandle | null) {
  try {
    await handle?.dispose();
  } catch {}
}
