import { createRequire } from "node:module";
import type { Frame, Page } from "playwright-core";
import { isPdfViewerFrame } from "./browser-pdf";
import { snapshotLine } from "./snapshot-line";
import { BROWSER_COMMAND } from "./log-prefix";

const requirePlaywright = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
const SUPPORTED_PLAYWRIGHT_VERSION = "1.62.1";
const DEFAULT_TIMEOUT_MS = 10_000;
const UNAVAILABLE = `Password-safe browser snapshots are unavailable with this Playwright runtime. Update ${BROWSER_COMMAND} before retrying.`;

export type PasswordSafeSnapshotOptions = {
  mode?: "ai";
  boxes?: boolean;
  timeout?: number;
  scope?: string;
  scopeName?: string;
  query?: string;
  queryName?: string;
  exact?: boolean;
  scopeExact?: boolean;
  frames?: string[];
};
type RenderOptions = Omit<PasswordSafeSnapshotOptions, "timeout" | "frames">;
type FrameSnapshot = {
  text: string;
  iframeRefs: string[];
  iframeDepths: Record<string, number>;
  priorityRefs?: string[];
  matchRefs?: string[];
  matchCount?: number;
  scopeMatchCount?: number;
  /** The captured document's MIME type: application/pdf for a PDF, whose
   * own document holds Chrome's PDF viewer. */
  contentType?: string;
};
export type SnapshotDocument = {
  text: string;
  priorityRefs: string[];
  matchRefs: string[];
  matchCount: number;
  frames: { ref: string; path: string[] }[];
  unavailableFrames: string[];
  scopeMatchCount?: number;
  /** Chrome PDF viewers read into the outline, and the PDFs whose
   * viewer is still loading: one that has not appeared yet, or one that shows
   * a progress bar and few of its controls until its PDF has loaded. */
  pdfViewers: number;
  pdfViewersLoading: number;
};
/** The outline line under which a PDF viewer's own outline is read, and its
 * name in `unavailableFrames`. No element leads to the viewer's frame, so the
 * line has no ref; the viewer's refs name their frame themselves. */
const PDF_VIEWER_LINE = '- document "PDF viewer"';
const PDF_VIEWER_FRAME = "pdf-viewer";
type SnapshotIndex = { info: Map<string, { element: Element }>; refs: Map<Element, string> };
type InjectedSnapshotContext = {
  elements: Element[];
  injected: {
    ariaSnapshotWithRefs: (root: Element, options: RenderOptions) => FrameSnapshot;
    _lastAriaSnapshotForQuery?: SnapshotIndex;
    parseSelector: (selector: string) => unknown;
    querySelectorAll: (selector: unknown, root: Element | Document) => Element[];
    elementState: (element: Element, state: "visible") => { matches: boolean };
  };
};
type ServerFrame = {
  /** Playwright's sequence number of the frame, which `aria-ref=f<seq>e<n>` names. */
  seq: number;
  selectors: {
    callOnSelector: (
      selector: string,
      options: { strict: boolean },
      callback: (context: InjectedSnapshotContext, options: RenderOptions) => FrameSnapshot,
      optionsArgument: RenderOptions,
    ) => Promise<{ frame: ServerFrame; info: { world: string }; result: FrameSnapshot } | null>;
  };
};

function isServerFrame(value: unknown): value is ServerFrame {
  return !!value && typeof (value as ServerFrame).seq === "number" && typeof (value as ServerFrame).selectors?.callOnSelector === "function";
}

/**
 * This function is serialized by Playwright and runs synchronously in its isolated
 * utility world. Never move snapshot generation outside this callback or await
 * between installing and restoring the descriptors: that would introduce races.
 *
 * Only this world's reads are masked. The live form's values, setters, attributes,
 * main-world JavaScript, and input/change events are untouched. Masking at the
 * source also protects computed accessible names and nodes that have no aria ref.
 */
function captureInUtilityWorld({ elements, injected }: InjectedSnapshotContext, options: RenderOptions): FrameSnapshot {
  const root = elements[0];
  const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  const typeDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "type");
  const attributeDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "getAttribute");
  if (
    !root ||
    typeof injected.ariaSnapshotWithRefs !== "function" ||
    !valueDescriptor?.configurable ||
    typeof valueDescriptor.get !== "function" ||
    typeof typeDescriptor?.get !== "function" ||
    !attributeDescriptor?.configurable ||
    typeof attributeDescriptor.value !== "function"
  ) {
    throw new Error("Password-safe snapshot utility APIs are unavailable.");
  }

  const readValue = valueDescriptor.get;
  const readType = typeDescriptor.get;
  const readAttribute = attributeDescriptor.value as Element["getAttribute"];
  const isPassword = (element: Element): boolean => element instanceof HTMLInputElement && readType.call(element) === "password";
  try {
    Object.defineProperty(HTMLInputElement.prototype, "value", {
      ...valueDescriptor,
      get(this: HTMLInputElement): string {
        const value = readValue.call(this) as string;
        return value && isPassword(this) ? "[redacted]" : value;
      },
    });
    Object.defineProperty(Element.prototype, "getAttribute", {
      ...attributeDescriptor,
      value(this: Element, name: string): string | null {
        const value = readAttribute.call(this, name);
        // Accessible names of an input with an overridden spinbutton/slider role
        // can read its value attribute instead of its value property.
        return value && String(name).toLowerCase() === "value" && isPassword(this) ? "[redacted]" : value;
      },
    });
    const render = { mode: "ai" as const, boxes: options.boxes };
    const previousIndex = injected._lastAriaSnapshotForQuery;
    // No depth is passed to Playwright. Render and count omissions from this
    // one complete observation instead of mistaking a shallow tree for a page.
    let snapshot = injected.ariaSnapshotWithRefs(root, render);
    if (snapshot && typeof (snapshot as unknown as { then?: unknown }).then === "function") {
      throw new Error("Password-safe snapshot generation must be synchronous.");
    }
    const originalIndex = injected._lastAriaSnapshotForQuery;
    if (!originalIndex?.info || !originalIndex.refs) throw new Error("Password-safe snapshot index is unavailable.");
    const named = (element: Element, name: string | undefined, exact = true) => {
      if (name === undefined) return true;
      const value = (element as Element & { _ariaRef?: { name: string } })._ariaRef?.name ?? "";
      return exact ? value === name : value.toLowerCase().includes(name.toLowerCase());
    };
    let selectedRoot = root;
    if (options.scope) {
      const selected = injected
        .querySelectorAll(injected.parseSelector(options.scope), root.ownerDocument)
        .filter((element) => named(element, options.scopeName, options.scopeExact));
      if (selected.length !== 1) return { text: "", iframeRefs: [], iframeDepths: {}, scopeMatchCount: selected.length };
      selectedRoot = selected[0]!;
      snapshot = injected.ariaSnapshotWithRefs(selectedRoot, render);
    }
    const index = injected._lastAriaSnapshotForQuery!;
    let active = selectedRoot.ownerDocument?.activeElement;
    if (active === selectedRoot.ownerDocument?.body || active === selectedRoot.ownerDocument?.documentElement) active = null;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const priorityRefs: string[] = [];
    const inActiveBranch = (element: Element): boolean => {
      for (
        let ancestor: Element | null = element;
        ancestor;
        ancestor = ancestor.parentElement ?? (ancestor.getRootNode() as ShadowRoot).host ?? null
      ) {
        if (
          ancestor === active ||
          ancestor.matches('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], dialog[open], :popover-open')
        )
          return true;
      }
      return false;
    };
    for (const [ref, item] of index.info) {
      if (!injected.elementState(item.element, "visible").matches) continue;
      // Generic popovers/focusable containers may be flattened out of the ARIA
      // tree. Promote their rendered descendants, including across shadow roots.
      if (inActiveBranch(item.element)) priorityRefs.push(ref);
    }
    const matches = options.query
      ? injected
          .querySelectorAll(injected.parseSelector(options.query), selectedRoot)
          .filter(
            (element) =>
              (!options.query!.startsWith("aria-ref=") || index.refs.has(element)) &&
              injected.elementState(element, "visible").matches &&
              named(element, options.queryName, options.exact),
          )
      : [];
    // The renderer intersects these with the refs actually present in the
    // outline and discloses matches flattened out by Playwright's distiller.
    const matchRefs = matches.flatMap((element) => {
      const ref = index.refs.get(element);
      return ref ? [ref] : [];
    });
    // A scoped observation must not invalidate other refs generated in the
    // same document capture. All entries still refer to the original elements.
    for (const [ref, item] of originalIndex.info) if (!index.info.has(ref)) index.info.set(ref, item);
    for (const [ref, item] of previousIndex?.info ?? []) {
      if (
        !index.info.has(ref) &&
        item.element.isConnected &&
        (item.element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref === ref
      )
        index.info.set(ref, item);
    }
    return {
      ...snapshot,
      priorityRefs,
      matchRefs,
      matchCount: matches.length,
      contentType: root.ownerDocument.contentType,
      ...(options.scope ? { scopeMatchCount: 1 } : {}),
    };
  } finally {
    Object.defineProperty(Element.prototype, "getAttribute", attributeDescriptor);
    Object.defineProperty(HTMLInputElement.prototype, "value", valueDescriptor);
  }
}

function validateSnapshot(value: unknown): asserts value is FrameSnapshot {
  const snapshot = value as FrameSnapshot | null;
  if (
    !snapshot ||
    typeof snapshot.text !== "string" ||
    !Array.isArray(snapshot.iframeRefs) ||
    !snapshot.iframeDepths ||
    typeof snapshot.iframeDepths !== "object" ||
    snapshot.iframeRefs.some((ref) => typeof ref !== "string" || !/^(f\d+)?e\d+$/.test(ref)) ||
    Object.entries(snapshot.iframeDepths).some(([ref, depth]) => !/^(f\d+)?e\d+$/.test(ref) || !Number.isInteger(depth) || depth < 0)
  ) {
    throw new Error(UNAVAILABLE);
  }
}

/**
 * Playwright 1.62.1 has no public snapshot redaction hook. This deliberately narrow
 * adapter uses its in-process server Frame and the same utility-world selector,
 * ref generation, and iframe stitching as ariaSnapshotForFrame in coreBundle.js.
 * The exact version and private API shapes are checked; failure never falls back
 * to page.ariaSnapshot(), which exposes password values in this pinned version.
 */
export async function passwordSafeAriaSnapshot(page: Page, options: PasswordSafeSnapshotOptions = {}): Promise<SnapshotDocument> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Password-safe snapshots require a finite positive timeout.");

  let frame: unknown;
  let serverFrame!: (frame: Frame) => ServerFrame;
  try {
    if (requirePlaywright("playwright-core/package.json").version !== SUPPORTED_PLAYWRIGHT_VERSION) throw new Error(UNAVAILABLE);
    const connection = (page as unknown as { _connection?: { toImpl?: (value: unknown) => unknown } })._connection;
    const toImpl = connection?.toImpl;
    if (typeof toImpl !== "function") throw new Error(UNAVAILABLE);
    serverFrame = (value) => {
      const impl = toImpl.call(connection, value);
      if (!isServerFrame(impl)) throw new Error(UNAVAILABLE);
      return impl;
    };
    frame = serverFrame(page.mainFrame());
  } catch {
    throw new Error(UNAVAILABLE);
  }
  if (!isServerFrame(frame)) throw new Error(UNAVAILABLE);

  const deadline = Date.now() + timeout;
  const renderOptions: RenderOptions = {
    mode: "ai",
    boxes: options.boxes,
    scope: options.scope,
    scopeName: options.scopeName,
    scopeExact: options.scopeExact,
    query: options.query,
    queryName: options.queryName,
    exact: options.exact,
  };
  const document: SnapshotDocument = {
    text: "",
    priorityRefs: [],
    matchRefs: [],
    matchCount: 0,
    frames: [],
    unavailableFrames: [],
    pdfViewers: 0,
    pdfViewersLoading: 0,
  };
  // Chrome's PDF viewers. The frame of each sits in a shadow root of
  // its PDF's document that the outline cannot enter, below that document's
  // frame or, for a PDF a page embeds with <embed> or <object>, one more
  // frame down, which no outline line leads to either. Each viewer is read
  // as part of the closest frame the outline did read, once that frame's own
  // iframes are read, so a viewer nested in one of them goes with it.
  const viewers = page.frames().filter(isPdfViewerFrame);
  const read = new Set<number>(),
    readViewers = new Set<Frame>();
  // A frame that detached since the list was taken has no server frame any more.
  const seqOf = (value: Frame): number | undefined => {
    try {
      return serverFrame(value).seq;
    } catch {
      return undefined;
    }
  };
  const closestReadFrame = (viewer: Frame): number | undefined => {
    for (let parent = viewer.parentFrame(); parent; parent = parent.parentFrame()) {
      const seq = seqOf(parent);
      if (seq !== undefined && read.has(seq)) return seq;
    }
    return undefined;
  };
  const timeoutError = () => new Error(`Timeout ${timeout}ms exceeded building a password-safe browser snapshot.`);
  const bounded = async <T>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const captureFrame = async (
    currentFrame: ServerFrame,
    selector: string,
    frameOptions: RenderOptions,
    isMainFrame = false,
    framePath: string[] = [],
  ): Promise<string[]> => {
    if (!isServerFrame(currentFrame)) throw new Error(UNAVAILABLE);
    if (Date.now() >= deadline) throw timeoutError();
    // Only an outline of a frame's whole document takes in its PDF viewers;
    // a scope's outline is its scope alone.
    const wholeDocument = selector.endsWith("body,frameset") && !frameOptions.scope;
    const captured = await bounded(currentFrame.selectors.callOnSelector(selector, { strict: true }, captureInUtilityWorld, frameOptions));
    if (!captured) {
      // The main document may not have a body yet. A child frame that disappeared
      // between its parent outline and capture contributes no stale content.
      if (!isMainFrame) {
        document.unavailableFrames.push(framePath.at(-1)!);
        return [];
      }
      if (options.scope?.startsWith("aria-ref=")) {
        document.scopeMatchCount = 0;
        return [];
      }
      if (options.frames?.length)
        throw new Error("Snapshot frame selection failed. Each frames selector must match exactly one iframe with a loaded document.");
      await bounded(new Promise<void>((resolve) => setTimeout(resolve, 50)));
      return captureFrame(currentFrame, selector, frameOptions, true);
    }
    if (captured.info?.world !== "utility" || !isServerFrame(captured.frame)) throw new Error(UNAVAILABLE);
    validateSnapshot(captured.result);
    const snapshot = captured.result;
    const capturedSeq = captured.frame.seq;
    read.add(capturedSeq);
    document.priorityRefs.push(...(snapshot.priorityRefs ?? []));
    document.matchRefs.push(...(snapshot.matchRefs ?? []));
    document.matchCount += snapshot.matchCount ?? 0;
    if (snapshot.scopeMatchCount !== undefined) document.scopeMatchCount = snapshot.scopeMatchCount;
    const renderedRefs = snapshot.iframeRefs.filter((ref) => Object.hasOwn(snapshot.iframeDepths, ref));
    const children = new Map<string, string[]>();
    await Promise.all(
      renderedRefs.map(async (ref) => {
        const childPath = [...framePath, ref];
        document.frames.push({ ref, path: childPath });
        children.set(
          ref,
          await captureFrame(
            captured.frame,
            `aria-ref=${ref} >> internal:control=enter-frame >> body,frameset`,
            {
              ...frameOptions,
              scope: undefined,
              scopeName: undefined,
            },
            false,
            childPath,
          ),
        );
      }),
    );
    const lines: string[] = [];
    // A frame without content renders no line at all, not an empty one.
    for (const line of snapshot.text ? snapshot.text.split("\n") : []) {
      const { role, ref } = snapshotLine(line);
      const child = role === "iframe" && ref ? children.get(ref) : undefined;
      lines.push(child?.length ? `${line}:` : line);
      if (child) {
        const indent = line.length - line.trimStart().length;
        lines.push(...child.map((childLine) => `${" ".repeat(indent + 2)}${childLine}`));
      }
    }
    if (wholeDocument) {
      const own = viewers.filter((viewer) => !readViewers.has(viewer) && closestReadFrame(viewer) === capturedSeq);
      for (const viewer of own) readViewers.add(viewer);
      const outlines = await Promise.all(
        own.map(async (viewer) => {
          let viewerFrame: ServerFrame;
          try {
            viewerFrame = serverFrame(viewer);
          } catch {
            document.unavailableFrames.push(PDF_VIEWER_FRAME);
            return [];
          }
          // An outline line already led to it, should Chrome ever put it where outlines reach.
          if (read.has(viewerFrame.seq)) return [];
          try {
            return await captureFrame(viewerFrame, "body,frameset", { ...frameOptions, scope: undefined, scopeName: undefined }, false, [
              ...framePath,
              PDF_VIEWER_FRAME,
            ]);
          } catch (error) {
            // A viewer that went away meanwhile, with its tab's navigation or its iframe.
            if (Date.now() >= deadline || (error instanceof Error && (error.name === "TimeoutError" || error.message === UNAVAILABLE))) throw error;
            document.unavailableFrames.push(PDF_VIEWER_FRAME);
            return [];
          }
        }),
      );
      let viewersRead = 0;
      for (const outline of outlines) {
        if (!outline.length) continue;
        viewersRead++;
        document.pdfViewers++;
        if (outline.some((line) => snapshotLine(line).role === "progressbar")) document.pdfViewersLoading++;
        lines.push(`${PDF_VIEWER_LINE}:`, ...outline.map((line) => `  ${line}`));
      }
      // A PDF's own document whose viewer has not appeared yet: it loads
      // after the document's navigation has finished.
      if (snapshot.contentType === "application/pdf" && !viewersRead) document.pdfViewersLoading++;
    }
    return lines;
  };

  const prefix = (options.frames ?? []).map((selector) => `${selector} >> internal:control=enter-frame >> `).join("");
  // Strict frame selection refuses multiple matching iframe elements. The
  // scoped selector itself is resolved and counted in the protected callback.
  const refScope = options.scope?.startsWith("aria-ref=") ? options.scope : undefined;
  document.text = (
    await captureFrame(frame, refScope ?? `${prefix}body,frameset`, refScope ? { ...renderOptions, scope: undefined } : renderOptions, true)
  ).join("\n");
  return document;
}
