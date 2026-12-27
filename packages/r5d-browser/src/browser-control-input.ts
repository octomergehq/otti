export const BROWSER_CONTROLS_CAPABILITY = "browser-controls.v2";
export const hasBrowserControls = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_CONTROLS_CAPABILITY);
/** CPU profiles and performance traces of a tab. */
export const BROWSER_PROFILING_CAPABILITY = "browser-profiling.v1";
export const hasBrowserProfiling = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_PROFILING_CAPABILITY);
export const PROFILE_INPUT_LIMITS = { minDurationMs: 1_000, maxDurationMs: 300_000, minSamplingIntervalUs: 100, maxSamplingIntervalUs: 10_000 } as const;
/** `present` mode `front`: the user's tab link un-minimizes the tab's
 * window, selects the tab, activates Chrome and reports whether Chrome came
 * to the front. */
export const BROWSER_TAB_FRONT_CAPABILITY = "browser-tab-front.v1";
export const hasBrowserTabFront = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_TAB_FRONT_CAPABILITY);
/** `emulate_media`: one tab's color scheme, reduced motion, contrast and
 * forced colors, whatever the user's own settings are. */
export const BROWSER_MEDIA_EMULATION_CAPABILITY = "browser-media-emulation.v1";
export const hasBrowserMediaEmulation = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_MEDIA_EMULATION_CAPABILITY);
/** The media features `emulate_media` emulates, and the values each takes:
 * the CSS media features prefers-color-scheme, prefers-reduced-motion,
 * prefers-contrast and forced-colors, as Playwright's `page.emulateMedia`
 * takes them. */
export const MEDIA_FEATURES = {
  colorScheme: ["light", "dark"],
  reducedMotion: ["reduce", "no-preference"],
  contrast: ["more", "no-preference"],
  forcedColors: ["active", "none"],
} as const;
export type MediaFeature = keyof typeof MEDIA_FEATURES;
/** A tab's emulation: the features it names; the others follow the user's settings. */
export type MediaEmulation = { [Feature in MediaFeature]?: (typeof MEDIA_FEATURES)[Feature][number] };

/** The emulation an `emulate_media` input asks for, or null for `reset: true`.
 * Call after normalizeBrowserInput, so that unused (null) features are gone. */
export function parseMediaEmulationInput(input: Readonly<Record<string, unknown>>): MediaEmulation | null {
  if (input.reset !== undefined && typeof input.reset !== "boolean") throw new Error("emulate_media reset must be a boolean.");
  const named = (Object.keys(MEDIA_FEATURES) as MediaFeature[]).filter((feature) => input[feature] !== undefined);
  if (input.reset === true) {
    if (named.length) throw new Error("emulate_media takes features or reset: true, not both.");
    return null;
  }
  if (!named.length) throw new Error("emulate_media requires at least one of colorScheme, reducedMotion, contrast and forcedColors, or reset: true.");
  const media: Record<string, string> = {};
  for (const feature of named) {
    const values: readonly string[] = MEDIA_FEATURES[feature];
    if (typeof input[feature] !== "string" || !values.includes(input[feature])) throw new Error(`${feature} must be ${values.join(" or ")}.`);
    media[feature] = input[feature];
  }
  return media as MediaEmulation;
}

// Shared by the server preflight and the local executor. No browser/Node imports.
export const observedActions = new Set([
  "navigate",
  "history",
  "mouse_click",
  "hover",
  "drag",
  "scroll",
  "form_input",
  "keyboard",
  "keyboard_type",
  "edit_text",
  "select_text",
  "handle_dialog",
  "webmcp_call",
]);
export const batchActions = new Set([
  "read_page",
  "inspect",
  "wait_for",
  "mouse_click",
  "hover",
  "scroll",
  "form_input",
  "keyboard",
  "keyboard_type",
  "select_text",
  "edit_text",
]);
export const BROWSER_RECOVERY =
  "Input dispatch is not task completion. Inspect expanded/focused state, wait for the expected condition, then use a scoped or full snapshot and a screenshot before another click. Depth/clipping can omit portals. Never repeat an uncertain mutation without checking its outcome. Use trusted input for controlled/custom editors; JavaScript mutation is an explicit escape hatch.";

export function parseObservation(value: unknown): { mode: "summary" | "full"; maxChars: number } | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("observe must be false or {mode, maxChars}.");
  const v = value as Record<string, unknown>,
    mode = v.mode ?? "summary",
    maxChars = v.maxChars ?? 6000;
  if (!["summary", "full"].includes(String(mode)) || !Number.isInteger(maxChars) || Number(maxChars) < 1000 || Number(maxChars) > 30000)
    throw new Error("observe requires mode summary/full and maxChars from 1000 to 30000.");
  return { mode: mode as "summary" | "full", maxChars: Number(maxChars) };
}

export function validateControlInput(action: string, input: Record<string, unknown>): void {
  const integer = (name: string, min: number, max: number) => {
    if (input[name] !== undefined && (!Number.isInteger(input[name]) || Number(input[name]) < min || Number(input[name]) > max))
      throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  };
  const string = (name: string, max = 2000) => {
    if (typeof input[name] !== "string" || !String(input[name]).trim().length || String(input[name]).length > max)
      throw new Error(`Invalid ${name}.`);
  };
  const choice = (name: string, choices: string[]) => {
    if (!choices.includes(String(input[name]))) throw new Error(`${name} must be ${choices.join("/")}.`);
  };
  const ref = (name = "ref") => {
    string(name);
    if (!/^(f\d+)?e\d+$/.test(String(input[name]))) throw new Error(`Invalid ${name}; read the page for a current ref.`);
  };
  if (observedActions.has(action)) parseObservation(input.observe);
  if (action === "open_tab" && input.retention !== undefined) choice("retention", ["temporary", "retained"]);
  if (action === "hover" || action === "select_text" || action === "edit_text") ref();
  if (action === "inspect") {
    if ((input.ref === undefined) === (input.selector === undefined)) throw new Error("inspect requires exactly one ref or selector.");
    if (input.ref !== undefined) ref();
    else string("selector");
    integer("maxChars", 100, 10000);
  }
  if (action === "drag") {
    if (input.sourceRef !== undefined || input.targetRef !== undefined) {
      ref("sourceRef");
      ref("targetRef");
      if (input.from !== undefined || input.to !== undefined) throw new Error("drag takes refs or coordinates, not both.");
    } else
      for (const key of ["from", "to"]) {
        const p = input[key] as Record<string, unknown> | undefined;
        if (!p || typeof p.x !== "number" || typeof p.y !== "number" || !Number.isFinite(p.x) || !Number.isFinite(p.y))
          throw new Error("drag requires finite from/to x/y coordinates.");
      }
    integer("steps", 2, 100);
  }
  if (
    input.modifiers !== undefined &&
    (!Array.isArray(input.modifiers) ||
      input.modifiers.some((m) => !["Alt", "Control", "ControlOrMeta", "Meta", "Shift"].includes(String(m))))
  )
    throw new Error("Invalid keyboard modifiers.");
  if (action === "select_text") {
    if (input.text !== undefined) {
      string("text", 10000);
      if (input.start !== undefined || input.end !== undefined) throw new Error("Select text or offsets, not both.");
    } else {
      if (input.start === undefined) throw new Error("select_text requires text or start (UTF-16 offset).");
      integer("start", 0, 1000000);
      integer("end", 0, 1000000);
    }
    integer("occurrence", 1, 10000);
  }
  if (action === "edit_text") {
    choice("mode", ["replace", "type", "paste"]);
    if (typeof input.text !== "string" || input.text.length > (input.mode === "type" ? 500 : 100000))
      throw new Error("Invalid or oversized text.");
  }
  if (action === "history") choice("direction", ["back", "forward", "reload"]);
  if (action === "present") choice("mode", ["focus", "show", "hide", "front"]);
  if (action === "tab_lifecycle") {
    choice("mode", ["retain", "temporary", "handoff", "cleanup"]);
    for (const name of ["preserveViewport", "preserveMedia"])
      if (input[name] !== undefined && typeof input[name] !== "boolean") throw new Error(`${name} must be a boolean.`);
  }
  if (action === "emulate_media") parseMediaEmulationInput(input);
  if (action === "handle_dialog") {
    string("dialogId", 100);
    choice("decision", ["accept", "dismiss"]);
    if (input.promptText !== undefined && (typeof input.promptText !== "string" || input.promptText.length > 10000))
      throw new Error("Invalid promptText.");
  }
  if (action === "events" || action === "diagnostics") {
    integer("timeoutMs", 500, 25000);
    integer("after", 0, Number.MAX_SAFE_INTEGER);
    integer("limit", 1, 200);
    if (input.kind !== undefined)
      choice(
        "kind",
        action === "diagnostics" ? ["console", "page_error", "request"] : ["dialog", "chooser", "download", "navigation", "action"],
      );
    if (input.since !== undefined && (typeof input.since !== "string" || !Number.isFinite(Date.parse(input.since))))
      throw new Error("since must be a valid ISO timestamp.");
  }
  if (action === "cancel_transfer") {
    string("eventId", 100);
  }
  if (action === "clipboard") {
    choice("mode", ["read", "write"]);
    choice("scope", ["system"]);
    string("intent");
    if (input.mode === "write" && (typeof input.text !== "string" || input.text.length > 100000))
      throw new Error("Clipboard text is limited to 100000 characters.");
  }
  if (action === "export_page") {
    choice("format", ["text", "html", "pdf", "assets"]);
    if (
      input.assetIds !== undefined &&
      (input.format !== "assets" ||
        !Array.isArray(input.assetIds) ||
        input.assetIds.length < 1 ||
        input.assetIds.length > 20 ||
        input.assetIds.some((id) => typeof id !== "string" || id.length > 100))
    )
      throw new Error("assetIds requires assets format and 1–20 observed ids.");
  }
  if (action === "webmcp_call") {
    string("toolId", 100);
    string("intent");
    if (
      !input.arguments ||
      typeof input.arguments !== "object" ||
      Array.isArray(input.arguments) ||
      JSON.stringify(input.arguments).length > 50000
    )
      throw new Error("WebMCP arguments must be an object of at most 50000 characters.");
    integer("timeoutMs", 500, 25000);
  }
  if (action === "run_js") {
    choice("intent", ["mutate"]);
    string("reason");
  }
  if (action === "profile") {
    choice("mode", ["start", "stop", "status"]);
    if (input.mode === "start") {
      if (input.recordingId !== undefined) throw new Error("recordingId names an existing recording; omit it with mode start.");
      if (input.type !== undefined) choice("type", ["cpu", "trace"]);
      if (input.samplingIntervalUs !== undefined && input.type === "trace")
        throw new Error("samplingIntervalUs applies to type cpu; a trace samples JavaScript at Chrome's own interval.");
      integer("samplingIntervalUs", PROFILE_INPUT_LIMITS.minSamplingIntervalUs, PROFILE_INPUT_LIMITS.maxSamplingIntervalUs);
      integer("maxDurationMs", PROFILE_INPUT_LIMITS.minDurationMs, PROFILE_INPUT_LIMITS.maxDurationMs);
    } else {
      for (const name of ["type", "samplingIntervalUs", "maxDurationMs"])
        if (input[name] !== undefined) throw new Error(`${name} applies only to mode start.`);
      if (input.recordingId !== undefined) string("recordingId", 100);
    }
    if (input.worker !== undefined && (input.mode !== "stop" || typeof input.worker !== "string"))
      throw new Error("worker names where mode stop saves the file; it applies only to mode stop.");
  }
  if (action === "batch") {
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 8)
      throw new Error("batch requires 1–8 deterministic steps in one tab.");
    integer("budgetMs", 500, 30000);
    for (const step of input.steps as any[]) {
      if (
        !step ||
        !batchActions.has(step.action) ||
        !step.input ||
        typeof step.input !== "object" ||
        Array.isArray(step.input) ||
        "tabId" in step.input
      )
        throw new Error("Invalid batch step. Nested batches, tab switches, scripts and transfers are not supported.");
    }
  }
}
