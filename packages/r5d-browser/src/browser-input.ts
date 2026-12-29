import type { BrowserAction } from "./browser-runtime";
import { parseUploadTarget } from "@ricsam/r5d-api/browser-upload";
import { parseSnapshotInput } from "./snapshot-input";
import { parseNavigationExpectation, parseWaitInput } from "./browser-wait-input";
import { observedActions, validateControlInput } from "./browser-control-input";
import { validateFillSecretInput } from "@ricsam/r5d-api/browser-secret-input";
import { validateHttpAuthCredentials } from "@ricsam/r5d-api/browser-http-auth-input";
import { validateBrowserSessionInput } from "./browser-session-input";
import { parseDownloadListInput, validateDownloadDeleteInput } from "./browser-download-input";
import { assertWholeAddress } from "./page-address";

type InputFields = { required: readonly string[]; optional: readonly string[] };

const browserInputFields = {
  list_tabs: { required: [], optional: [] },
  list_downloads: { required: [], optional: ["limit", "filename", "cursor"] },
  get_download: { required: ["downloadId"], optional: ["offset", "maxBytes", "metadataOnly"] },
  delete_download: { required: ["downloadId"], optional: [] },
  open_tab: { required: [], optional: ["url", "disposition", "retention", "session"] },
  create_session: { required: ["name"], optional: [] },
  list_sessions: { required: [], optional: [] },
  end_session: { required: ["session"], optional: [] },
  close_tab: { required: ["tabId"], optional: [] },
  navigate: { required: ["tabId", "url"], optional: [] },
  set_viewport: { required: ["tabId"], optional: ["width", "height", "reset"] },
  emulate_media: { required: ["tabId"], optional: ["colorScheme", "reducedMotion", "contrast", "forcedColors", "reset"] },
  read_page: { required: ["tabId"], optional: ["depth", "maxChars", "scope", "query", "frames", "offset", "limit", "snapshotId"] },
  screenshot: { required: ["tabId"], optional: ["fullPage", "crop"] },
  move_mouse: { required: ["tabId", "x", "y"], optional: [] },
  mouse_click: { required: ["tabId"], optional: ["ref", "x", "y", "button", "clickCount", "expectNavigation"] },
  scroll: { required: ["tabId"], optional: ["ref", "direction", "amount", "x", "y"] },
  wait_for: { required: ["tabId"], optional: ["target", "scope", "frames", "match", "url", "loadState", "state", "timeoutMs"] },
  form_input: { required: ["tabId", "ref"], optional: ["value", "values", "checked"] },
  fill_secret: { required: ["tabId", "ref", "envName", "expectedOrigin"], optional: [] },
  keyboard: { required: ["tabId", "keys"], optional: ["modifiers", "expectNavigation"] },
  keyboard_type: { required: ["tabId", "text"], optional: ["mode", "delayMs"] },
  run_js: { required: ["tabId", "code", "intent", "reason"], optional: [] },
  upload_files: { required: ["tabId", "files"], optional: ["ref", "selector", "chooserId"] },
  upload_begin: { required: ["tabId", "uploadId", "files"], optional: ["ref", "selector", "chooserId"] },
  upload_chunk: { required: ["tabId", "uploadId", "index", "offset", "base64"], optional: [] },
  upload_attach: { required: ["tabId", "uploadId", "hashes"], optional: [] },
  upload_status: { required: ["tabId", "uploadId"], optional: [] },
  upload_abort: { required: ["tabId", "uploadId"], optional: [] },
  capabilities: { required: ["tabId"], optional: [] },
  batch: { required: ["tabId", "steps"], optional: ["budgetMs"] },
  inspect: { required: ["tabId"], optional: ["ref", "selector", "maxChars"] },
  hover: { required: ["tabId", "ref"], optional: ["modifiers"] },
  drag: { required: ["tabId"], optional: ["sourceRef", "targetRef", "from", "to", "steps", "modifiers"] },
  select_text: { required: ["tabId", "ref"], optional: ["start", "end", "text", "occurrence"] },
  edit_text: { required: ["tabId", "ref", "mode", "text"], optional: [] },
  events: { required: ["tabId"], optional: ["kind", "after", "limit", "timeoutMs"] },
  handle_dialog: { required: ["tabId", "dialogId", "decision"], optional: ["promptText", "usernameEnvName", "passwordEnvName", "expectedOrigin"] },
  diagnostics: { required: ["tabId"], optional: ["kind", "after", "limit", "level", "since", "failedOnly"] },
  history: { required: ["tabId", "direction"], optional: [] },
  present: { required: ["tabId", "mode"], optional: [] },
  tab_lifecycle: { required: ["tabId", "mode"], optional: ["preserveViewport", "preserveMedia"] },
  clipboard: { required: ["tabId", "mode", "scope", "intent"], optional: ["text"] },
  cancel_transfer: { required: ["tabId", "eventId"], optional: [] },
  export_page: { required: ["tabId", "format"], optional: ["assetIds"] },
  webmcp_list: { required: ["tabId"], optional: [] },
  webmcp_call: { required: ["tabId", "toolId", "arguments", "intent"], optional: ["timeoutMs"] },
  profile: { required: ["tabId", "mode"], optional: ["type", "recordingId", "samplingIntervalUs", "maxDurationMs", "worker"] },
  port_forward: { required: ["workerPort"], optional: ["browserPort"] },
  list_port_forwards: { required: [], optional: [] },
  stop_port_forward: { required: ["forwardId"], optional: [] },
} satisfies Record<BrowserAction | "upload_files" | "port_forward" | "list_port_forwards" | "stop_port_forward", InputFields>;

export type BrowserInputAction = keyof typeof browserInputFields;

export const MAX_VIEWPORT_DIMENSION = 4_096;
export type BrowserViewport = { width: number; height: number };

// Call after normalizeBrowserInput so nullable optional model arguments are omitted.
export function parseViewportInput(input: Readonly<Record<string, unknown>>): BrowserViewport | null {
  if (input.reset !== undefined && typeof input.reset !== "boolean") throw new Error("set_viewport reset must be a boolean.");
  if (input.reset === true) {
    if (input.width !== undefined || input.height !== undefined)
      throw new Error("set_viewport accepts width/height or reset: true, not both.");
    return null;
  }
  const { width, height } = input;
  for (const [name, value] of Object.entries({ width, height })) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_VIEWPORT_DIMENSION) {
      throw new Error(
        `set_viewport requires ${name} to be an integer from 1 to ${MAX_VIEWPORT_DIMENSION} CSS pixels, or reset: true without dimensions.`,
      );
    }
  }
  return { width: width as number, height: height as number };
}

// Strict model tool schemas represent omitted optional fields as null. Normalize
// these before defaults, mutually exclusive alternatives, or Number() coercions.
// Required and unknown fields are never silently discarded.
export function normalizeBrowserInput(action: BrowserInputAction, input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const fields: InputFields = browserInputFields[action];
  for (const key of fields.required) {
    if (input[key] === null || input[key] === undefined) throw new Error(`${action} requires ${key}.`);
  }
  const normalized = { ...input };
  for (const key of [...fields.optional, "screenshotId", "screenshot", ...(observedActions.has(action) ? ["observe", "expect"] : [])]) {
    if (normalized[key] === null) delete normalized[key];
  }
  return normalized;
}

/** Only checks arguments whose validity is independent of browser state. Run
 * before durable dispatch: a model may correct these errors without an effect
 * having been admitted. Click/navigation failures after dispatch stay unknown. */
export function preflightBrowserInput(action: BrowserInputAction, raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const input = normalizeBrowserInput(action, raw);
  if (action === "webmcp_call" && input.observe === undefined) input.observe = { mode: "summary" };
  if (input.screenshot !== undefined || input.screenshotId !== undefined) {
    if (!["mouse_click", "move_mouse", "scroll", "drag"].includes(action) || input.ref !== undefined || input.sourceRef !== undefined || (input.x === undefined && input.from === undefined)) throw new Error("Screenshot coordinates require an explicit point or drag endpoints");
  }
  if (action === "screenshot" && input.crop !== undefined) {
    const crop = input.crop as Record<string, number>;
    if (!crop || !["x", "y", "width", "height"].every(key => Number.isInteger(crop[key]) && crop[key]! >= (key === "x" || key === "y" ? 0 : 1)) || input.fullPage === true) throw new Error("crop requires nonnegative x/y and positive width/height in viewport CSS pixels; omit fullPage");
  }
  validateControlInput(action, input);
  for (const at of [input, input.expect, input.expectNavigation]) assertWholeAddress((at as { url?: unknown } | undefined)?.url);
  if (input.expect !== undefined) {
    if (!observedActions.has(action) || !input.observe) throw new Error("expect requires observe on a supported action.");
    parseWaitInput(input.expect as Record<string, unknown>);
  }
  if (action === "batch")
    for (const step of input.steps as { action: BrowserInputAction; input: Record<string, unknown> }[])
      preflightBrowserInput(step.action, { ...step.input, tabId: input.tabId });
  const ref = () => {
    if (typeof input.ref !== "string" || !/^(f\d+)?e\d+$/.test(input.ref))
      throw new Error('ref must look like "e12" or "f1e3", exactly as printed by browser_read_page ([ref=e12]).');
  };
  const coordinates = (message: string) => {
    if (!Number.isFinite(Number(input.x)) || !Number.isFinite(Number(input.y))) throw new Error(message);
  };
  if (action === "port_forward") {
    for (const name of ["workerPort", "browserPort"])
      if (
        (name === "workerPort" || input[name] !== undefined) &&
        (!Number.isInteger(input[name]) || Number(input[name]) < 1 || Number(input[name]) > 65535)
      )
        throw new Error(`${name} must be an integer from 1 to 65535.`);
    if (Object.keys(input).some((name) => !["workerPort", "browserPort"].includes(name)))
      throw new Error("port_forward accepts only workerPort and browserPort.");
  }
  if (
    action === "stop_port_forward" &&
    (typeof input.forwardId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(input.forwardId))
  )
    throw new Error("stop_port_forward requires a valid forwardId.");
  if (action === "set_viewport") parseViewportInput(input);
  if (action === "list_downloads") parseDownloadListInput(input);
  if (action === "delete_download") validateDownloadDeleteInput(input);
  if (action === "read_page") parseSnapshotInput(input);
  if (action === "wait_for") parseWaitInput(input);
  if (action === "mouse_click" || action === "keyboard") parseNavigationExpectation(input.expectNavigation);
  if (action === "move_mouse") coordinates("move_mouse requires numeric x and y coordinates.");
  if (action === "mouse_click") {
    if (input.ref !== undefined) {
      if (input.x !== undefined || input.y !== undefined) throw new Error("mouse_click accepts ref or x/y, not both.");
      ref();
    } else if (input.x !== undefined || input.y !== undefined) coordinates("mouse_click by coordinates requires numeric x and y.");
  }
  if (action === "scroll") {
    if (input.ref !== undefined) {
      if (["direction", "amount", "x", "y"].some((key) => input[key] !== undefined))
        throw new Error("scroll accepts ref or wheel/pointer parameters, not both.");
      ref();
    } else {
      if (!["up", "down", "left", "right"].includes(String(input.direction)))
        throw new Error('scroll requires ref, or direction "up", "down", "left", or "right".');
      if (input.x !== undefined || input.y !== undefined) coordinates("scroll requires numeric x and y when provided.");
    }
  }
  if (action === "upload_files" || action === "upload_begin") parseUploadTarget(input);
  if (action === "fill_secret") validateFillSecretInput(input);
  // An HTTP sign-in names the secrets it uses, never their values.
  if (action === "handle_dialog") validateHttpAuthCredentials(input);
  if (action === "create_session" || action === "list_sessions" || action === "end_session" || action === "open_tab") validateBrowserSessionInput(action, input);
  if (action === "form_input") {
    ref();
    const provided = ["value", "values", "checked"].filter((key) => input[key] !== undefined);
    if (provided.length !== 1) throw new Error("form_input requires exactly one of value, values, or checked.");
    if (provided[0] === "values" && (!Array.isArray(input.values) || input.values.some((value) => typeof value !== "string")))
      throw new Error("form_input values must be an array of strings.");
  }
  return input;
}
