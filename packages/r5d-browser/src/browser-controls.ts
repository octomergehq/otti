import type { CDPSession, Locator, Page } from "playwright-core";
import { allowToFront, becomesFrontmost } from "./foreground";
import { countElements, inputKind, probePointer, type InputKind, type PointerProbe } from "./browser-target";

/** What a person can do with an element: what kind of input it takes,
 * and what a pointer reaches at its position. */
function takesInput(info: InputKind, readOnly: boolean | undefined) {
  switch (info.kind) {
    case "text":
      return { kind: "text_field", readOnly: !!readOnly };
    case "contenteditable":
      return { kind: "contenteditable", readOnly: !!readOnly };
    case "editcontext":
    case "custom_textbox":
      // Typed into after a click, like a person would; it holds no value to set.
      return { kind: "typing", via: info.kind === "editcontext" ? "edit_context" : `role ${info.role}`, readOnly: !!readOnly };
    case "select":
      return { kind: "select", multiple: info.multiple };
    case "checkable":
      return { kind: "checkable" };
    case "other":
      return { kind: "none" };
  }
}

function pointerReach(probe: PointerProbe) {
  switch (probe.kind) {
    case "element":
      return { reaches: "element", at: probe.point, ...(probe.standIn ? { standIn: probe.standIn } : {}) };
    case "stand_in":
      return { reaches: "widget", at: probe.point, standIn: probe.standIn, widget: probe.widget };
    case "covered":
      return {
        reaches: probe.passThrough ? "below" : "cover",
        at: probe.point,
        ...(probe.standIn ? { standIn: probe.standIn } : {}),
        cover: probe.cover,
        ...(probe.layer ? { layer: probe.layer } : {}),
      };
    case "outside_viewport":
      return { reaches: "outside_viewport", ...(probe.standIn ? { standIn: probe.standIn } : {}) };
    case "hidden":
      return { reaches: "nothing", hidden: probe.why };
    case "disabled":
      return { reaches: "disabled" };
    case "detached":
      return { reaches: "nothing", detached: true };
  }
}

export async function inspectElement(page: Page, input: Record<string, unknown>) {
  const target = input.ref ? page.locator(`aria-ref=${input.ref}`) : page.locator(String(input.selector));
  const count = await countElements(target);
  if (count !== 1) return { inspected: false, code: count ? "ambiguous_target" : "target_missing", matchCount: count };
  const [details, info, probe] = await Promise.all([
    target.evaluate(
      (el, maxChars) => {
        const secret = el instanceof HTMLInputElement && el.type === "password";
        const attributes = Object.fromEntries(
          [
            "id",
            "role",
            "type",
            "aria-label",
            "aria-expanded",
            "aria-checked",
            "aria-selected",
            "aria-controls",
            "aria-owns",
            "aria-disabled",
            "aria-haspopup",
            "aria-readonly",
            "aria-roledescription",
            "placeholder",
            "contenteditable",
          ].flatMap((name) => (el.hasAttribute(name) ? [[name, el.getAttribute(name)!.slice(0, 1000)]] : [])),
        );
        const style = getComputedStyle(el),
          box = el.getBoundingClientRect();
        return {
          inspected: true,
          tag: el.tagName.toLowerCase(),
          attributes,
          text: secret ? "[password]" : (el.textContent ?? "").slice(0, maxChars),
          value: secret
            ? "[password]"
            : el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
              ? el.value.slice(0, maxChars)
              : undefined,
          readOnly: el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.readOnly : el.getAttribute("aria-readonly") === "true",
          focused: el.matches(":focus"),
          containsFocus: el.matches(":focus-within"),
          visible: box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none",
          box: { x: box.x, y: box.y, width: box.width, height: box.height },
          style: {
            display: style.display,
            visibility: style.visibility,
            opacity: style.opacity,
            zIndex: style.zIndex,
            overflowX: style.overflowX,
            overflowY: style.overflowY,
            pointerEvents: style.pointerEvents,
          },
          truncated: (el.textContent?.length ?? 0) > maxChars,
        };
      },
      Number(input.maxChars ?? 2000),
      { timeout: 5000 },
    ),
    inputKind(target),
    probePointer(target),
  ]);
  const { readOnly, ...rest } = details;
  return { ...rest, input: takesInput(info, readOnly), pointer: pointerReach(probe) };
}

export async function selectText(target: Locator, input: Record<string, unknown>) {
  await target.waitFor({ state: "visible", timeout: 5000 });
  const result = await target.evaluate(
    (element, request) => {
      const control = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
      // A code editor's input does not hold the editor's text: an
      // EditContext (Monaco), or a field its widget draws over or clips to
      // nothing (Monaco's textarea mode, CodeMirror 5, Ace).
      let proxy = !!(element as Element & { editContext?: unknown }).editContext;
      if (control && !proxy) {
        const box = element.getBoundingClientRect();
        proxy = Number.parseInt(getComputedStyle(element).zIndex, 10) < 0 || box.width < 2 || box.height < 2;
        for (let node = element.parentElement, level = 0; !proxy && node && level < 3; node = node.parentElement, level++) {
          const style = getComputedStyle(node);
          proxy = (style.overflowX !== "visible" || style.overflowY !== "visible") && (node.clientWidth < 2 || node.clientHeight < 2);
        }
      }
      if (proxy) return { selected: false, code: "selection_unsupported_editor" };
      if (element instanceof HTMLInputElement && element.type === "password")
        throw new Error("Password text selection is unsupported; use form_input.");
      const content = control ? element.value : (element.textContent ?? "");
      let start = Number(request.start ?? 0),
        end = Number(request.end ?? start);
      if (typeof request.text === "string") {
        const positions: number[] = [];
        let offset = 0;
        while (offset <= content.length) {
          const next = content.indexOf(request.text, offset);
          if (next < 0) break;
          positions.push(next);
          offset = next + Math.max(1, request.text.length);
        }
        if (!positions.length) return { selected: false, code: "selection_text_missing" };
        if (positions.length !== 1 && request.occurrence === undefined)
          return { selected: false, code: "ambiguous_selection", matchCount: positions.length };
        const match = positions[Number(request.occurrence ?? 1) - 1];
        if (match === undefined) return { selected: false, code: "selection_occurrence_missing" };
        start = match;
        end = start + request.text.length;
      }
      if (start < 0 || end < start || end > content.length)
        return { selected: false, code: "selection_out_of_bounds", length: content.length };
      if (control) {
        if (element.selectionStart === null) return { selected: false, code: "selection_unsupported_control" };
        element.focus();
        element.setSelectionRange(start, end);
      } else {
        if (element instanceof HTMLElement) element.focus();
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
        const locate = (offset: number): [Node, number] => {
          for (const node of nodes) {
            if (offset <= node.length) return [node, offset];
            offset -= node.length;
          }
          return [element, 0];
        };
        const range = document.createRange();
        range.setStart(...locate(start));
        range.setEnd(...locate(end));
        const selection = getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      return { selected: true, start, end, characters: end - start, caret: start === end };
    },
    input,
    { timeout: 5000 },
  );
  if ("code" in result && result.code === "selection_unsupported_editor")
    return {
      ...result,
      recovery:
        "This is a code editor's text input, which does not hold the editor's text, so nothing in it can be selected by offsets or text. Move the caret like a person would: click the position in a screenshot (browser_mouse_click with x/y and its screenshotId), then use browser_keyboard: Home, End and the arrow keys, with Shift held to select, or ControlOrMeta+A for everything.",
    };
  return result;
}

export async function drag(page: Page, input: Record<string, unknown>) {
  const modifiers = (input.modifiers ?? []) as ("Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift")[];
  for (const modifier of modifiers) await page.keyboard.down(modifier);
  try {
    if (input.sourceRef) {
      await page.locator(`aria-ref=${input.sourceRef}`).dragTo(page.locator(`aria-ref=${input.targetRef}`), { timeout: 5000 });
    } else {
      const from = input.from as { x: number; y: number },
        to = input.to as { x: number; y: number };
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      try {
        await page.mouse.move(to.x, to.y, { steps: Number(input.steps ?? 10) });
        await page.mouse.move(to.x, to.y);
      } finally {
        await page.mouse.up();
      }
    }
    return { dispatched: true, outcomeVerified: false };
  } finally {
    for (const modifier of modifiers.toReversed()) await page.keyboard.up(modifier);
  }
}

/** Whether this browser brings tabs to the front for the user's tab links:
 * on macOS and on Windows, where its windows are on the user's screen.
 * Not on Linux, where it usually runs on a server's display. */
export const BRINGS_TABS_TO_FRONT = process.platform === "darwin" || process.platform === "win32";

/** Window operations go through the browser-level session: they work while the
 * tab's renderer is stuck in a script, or before its page reached automation.
 * `front` is the user's tab link: it un-minimizes a minimized window
 * (any other window state stays), selects the tab, activates the window and
 * Chrome, and reports whether Chrome became the app in front: `foreground` is
 * null where that cannot be read. On Windows the client first lets Chrome come
 * to the front, which Windows otherwise refuses to a program the user's input
 * did not go to (`allowToFront`). On Linux it answers
 * unsupported: no one sits at a server's display, and remote takeover is the
 * way to the tab there. A display without a window
 * manager, such as the container's Xvfb, can't minimize windows either: `hide`
 * then says so. On Windows `hide` is refused: a minimized window's tabs stop
 * drawing there, so the user would not see them when they look, and agents'
 * windows stay on the screen. */
export async function present(browser: () => Promise<CDPSession>, page: Page | undefined, targetId: string, mode: string) {
  if (mode === "front" && !BRINGS_TABS_TO_FRONT)
    return {
      supported: false,
      mode,
      code: "browser_tab_front_unsupported",
      reason: "Bringing a tab to the front needs macOS or Windows; on Linux, take the tab over remotely instead.",
    };
  if (mode === "hide" && process.platform === "win32")
    return {
      supported: false,
      mode,
      code: "window_minimize_unsupported",
      reason: "On Windows this browser's windows stay on the screen, where the user sees them and its tabs keep drawing. The window stays as it was.",
    };
  try {
    const cdp = await browser();
    const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget", { targetId });
    if (mode === "front") {
      const restored = bounds.windowState === "minimized";
      if (restored) await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      const pid = await chromeProcessId(cdp);
      if (pid !== null) allowToFront(pid);
      // The browser process selects the tab and activates its window: a page
      // that hangs when it gets focus cannot hold this action.
      await cdp.send("Target.activateTarget", { targetId });
      return { supported: true, mode, windowId: String(windowId), restored, foreground: pid === null ? null : await becomesFrontmost(pid) };
    }
    if (mode === "focus") await (page ? page.bringToFront() : cdp.send("Target.activateTarget", { targetId }));
    else await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: mode === "hide" ? "minimized" : "normal" } });
    if (mode === "hide" && process.platform === "linux") {
      const after = await cdp.send("Browser.getWindowForTarget", { targetId });
      if (after.bounds.windowState !== "minimized")
        return {
          supported: false,
          mode,
          windowId: String(windowId),
          code: "window_minimize_unsupported",
          reason: "This browser's display has no window manager, as in its container, so its windows can't be minimized; the window stays as it was.",
        };
    }
    return { supported: true, mode, windowId: String(windowId), affectsSharedWindow: mode !== "focus" };
  } catch {
    return { supported: false, mode, code: "presentation_unsupported" };
  }
}

/** The Chrome browser process this session controls: with one Chrome per
 * browser session, the one whose window must come forward. */
async function chromeProcessId(cdp: CDPSession): Promise<number | null> {
  try {
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    const id = processInfo.find((entry) => entry.type === "browser")?.id;
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

export async function clipboard(page: Page, input: Record<string, unknown>) {
  // Do not grant permission or bypass the user's browser settings. This is the
  // system clipboard, explicitly disclosed in the tool schema (not a private buffer).
  try {
    return await page.evaluate(async ({ mode, text }) => {
      if (!navigator.clipboard) return { supported: false, code: "clipboard_unavailable" };
      if (mode === "write") {
        await navigator.clipboard.writeText(String(text));
        return { supported: true, written: true, formats: ["text/plain"] };
      }
      const items = await navigator.clipboard.read();
      const formats = [...new Set(items.flatMap((item) => item.types))];
      const item = items.find((item) => item.types.includes("text/plain"));
      const blob = item ? await item.getType("text/plain") : undefined;
      if (blob && blob.size > 100000) return { supported: true, formats, code: "clipboard_too_large" };
      return { supported: true, formats, text: blob ? await blob.text() : undefined, untrusted: true };
    }, input);
  } catch {
    return {
      supported: false,
      code: "clipboard_permission_or_focus_required",
      recovery: "The browser must allow this origin to access the clipboard and may require foreground focus. No permissions were changed.",
    };
  }
}

export async function exportDocument(page: Page, format: string): Promise<{ bytes: Buffer; filename: string; mimeType: string }> {
  if (format === "pdf") {
    const cdp = await page.context().newCDPSession(page);
    let handle: string | undefined;
    try {
      handle = (await cdp.send("Page.printToPDF", { printBackground: true, transferMode: "ReturnAsStream" })).stream;
      if (!handle) throw new Error("Streaming PDF export is unavailable.");
      const chunks: Buffer[] = [];
      let size = 0;
      for (;;) {
        const part = await cdp.send("IO.read", { handle, size: 256 * 1024 });
        const bytes = Buffer.from(part.data, part.base64Encoded ? "base64" : "utf8");
        size += bytes.length;
        if (size > 20 * 1024 * 1024) throw new Error("PDF exceeds 20 MiB.");
        chunks.push(bytes);
        if (part.eof) break;
      }
      return { bytes: Buffer.concat(chunks), filename: "page.pdf", mimeType: "application/pdf" };
    } finally {
      if (handle) await cdp.send("IO.close", { handle }).catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
  }
  const text = await page.evaluate((format) => {
    const bounded = (text: string) => {
      if (text.length > 20 * 1024 * 1024 || new TextEncoder().encode(text).length > 20 * 1024 * 1024)
        throw new Error("Document export exceeds 20 MiB.");
      return text;
    };
    if (format === "text") return bounded(document.body.innerText);
    const clone = document.documentElement.cloneNode(true) as HTMLElement;
    for (const el of clone.querySelectorAll('input[type="password"]')) el.setAttribute("value", "[password]");
    for (const el of clone.querySelectorAll("script,iframe,object,embed,base,meta[http-equiv]")) el.remove();
    for (const el of [clone, ...clone.querySelectorAll("*")])
      for (const attr of [...el.attributes])
        if (/^on/i.test(attr.name) || attr.name === "srcdoc" || /^[\s\u0000-\u0020]*(javascript|vbscript):/i.test(attr.value))
          el.removeAttribute(attr.name);
    return bounded("<!doctype html>\n" + clone.outerHTML);
  }, format);
  return {
    bytes: Buffer.from(text),
    filename: `page.${format === "html" ? "html" : "txt"}`,
    mimeType: format === "html" ? "text/html" : "text/plain",
  };
}
