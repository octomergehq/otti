import type { BrowserContext, CDPSession, Page } from "playwright-core";
type Tool = {
  name: string;
  description: string;
  frameId: string;
  inputSchema?: Record<string, string>;
  annotations?: { readOnly?: boolean; untrustedContent?: boolean; autosubmit?: boolean };
};
const frameTree = (cdp: CDPSession) => cdp.send("Page.getFrameTree");
type FrameTree = Awaited<ReturnType<typeof frameTree>>["frameTree"];
type Response = { invocationId: string; status: "Completed" | "Canceled" | "Error"; output?: unknown; errorText?: string };

type Registered = { id: string; tool: Tool; loaderId: string; origin: string };
/** Only Chrome's WebMCP protocol is used. Site tools, annotations and output are
 * untrusted data, never permission grants. No page polyfills or global shims. */
export class BrowserWebMCP {
  private connection?: Promise<boolean>;
  private cdp?: CDPSession;
  private tools = new Map<string, Registered>();
  private frames = new Map<string, { loaderId: string; origin: string }>();
  private responses = new Map<string, (value: Response) => void>();
  constructor(
    private context: BrowserContext,
    private page: Page,
  ) {}
  private async connect() {
    return (this.connection ??= (async () => {
      let cdp: CDPSession | undefined;
      try {
        cdp = await this.context.newCDPSession(this.page);
        this.cdp = cdp;
        const remember = (frame: FrameTree["frame"]) => {
          let origin = "null";
          try {
            origin = new URL(frame.url).origin;
          } catch {}
          this.frames.set(frame.id, { loaderId: frame.loaderId, origin });
        };
        cdp.on("Page.frameNavigated", ({ frame }) => {
          if (!frame.parentId) {
            this.tools.clear();
            this.frames.clear();
          } else for (const [id, entry] of this.tools) if (entry.tool.frameId === frame.id) this.tools.delete(id);
          remember(frame);
        });
        cdp.on("Page.frameDetached", ({ frameId }) => {
          this.frames.delete(frameId);
          for (const [id, entry] of this.tools) if (entry.tool.frameId === frameId) this.tools.delete(id);
        });
        await cdp.send("Page.enable");
        const tree = await cdp.send("Page.getFrameTree");
        const visit = (t: FrameTree) => {
          remember(t.frame);
          for (const child of t.childFrames ?? []) visit(child);
        };
        visit(tree.frameTree);
        cdp.on("WebMCP.toolsAdded", ({ tools }) => {
          for (const tool of tools) {
            for (const [id, entry] of this.tools)
              if (entry.tool.frameId === tool.frameId && entry.tool.name === tool.name) this.tools.delete(id);
            const frame = this.frames.get(tool.frameId);
            if (!frame || this.tools.size >= 100 || JSON.stringify(tool.inputSchema ?? {}).length > 50000) continue;
            const id = crypto.randomUUID();
            this.tools.set(id, { id, tool, ...frame });
          }
        });
        cdp.on("WebMCP.toolsRemoved", ({ tools }) => {
          for (const tool of tools)
            for (const [id, entry] of this.tools)
              if (entry.tool.frameId === tool.frameId && entry.tool.name === tool.name) this.tools.delete(id);
        });
        cdp.on("WebMCP.toolResponded", (value) => this.responses.get(value.invocationId)?.(value));
        this.page.once("close", () => {
          this.tools.clear();
          this.frames.clear();
          for (const [invocationId, callback] of this.responses) callback({ invocationId, status: "Canceled" });
          this.responses.clear();
        });
        await cdp.send("WebMCP.enable");
        return true;
      } catch {
        await cdp?.detach().catch(() => undefined);
        this.cdp = undefined;
        return false;
      }
    })());
  }
  async list() {
    const supported = await this.connect();
    let remaining = 60000;
    const tools = [...this.tools.values()].flatMap(({ id, tool, origin, loaderId }) => {
      const value = {
        toolId: id,
        name: tool.name,
        description: tool.description.slice(0, 5000),
        inputSchema: tool.inputSchema ?? {},
        annotations: tool.annotations,
        origin,
        documentId: loaderId,
        frameId: tool.frameId,
      };
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (bytes > remaining) return [];
      remaining -= bytes;
      return [value];
    });
    return {
      supported,
      siteSupported: this.tools.size > 0,
      untrusted: true,
      fallback: supported ? undefined : "Use ordinary browser observation and input tools.",
      tools,
      total: this.tools.size,
      truncated: tools.length !== this.tools.size,
    };
  }
  async invoke(input: Record<string, unknown>) {
    if (!(await this.connect())) return { invoked: false, code: "webmcp_unsupported" };
    const entry = this.tools.get(String(input.toolId));
    if (!entry) return { invoked: false, code: "stale_webmcp_tool", recovery: "Discover tools in the current document again." };
    if (typeof input.intent !== "string" || !input.intent.trim()) return { invoked: false, code: "user_intent_required" };
    // Revalidate the live frame/document immediately before dispatch; registration
    // removal/replacement invalidates opaque handles independently of navigation.
    const tree = await this.cdp!.send("Page.getFrameTree");
    const find = (node: FrameTree): FrameTree["frame"] | undefined =>
      node.frame.id === entry.tool.frameId ? node.frame : node.childFrames?.map(find).find(Boolean);
    if (find(tree.frameTree)?.loaderId !== entry.loaderId || this.tools.get(entry.id) !== entry)
      return { invoked: false, code: "stale_webmcp_tool" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { invocationId } = await this.cdp!.send("WebMCP.invokeTool", {
      frameId: entry.tool.frameId,
      toolName: entry.tool.name,
      input: input.arguments as Record<string, string>,
    });
    try {
      const outcome = await new Promise<Response | undefined>((resolve) => {
        this.responses.set(invocationId, resolve);
        timer = setTimeout(() => resolve(undefined), Number(input.timeoutMs ?? 10000));
      });
      if (!outcome) {
        await this.cdp!.send("WebMCP.cancelInvocation", { invocationId }).catch(() => undefined);
        return { invoked: true, invocationId, status: "unknown", code: "webmcp_timeout", retrySafe: false, untrusted: true };
      }
      const output = JSON.stringify(outcome.output ?? null);
      return {
        invoked: true,
        invocationId,
        status: outcome.status,
        untrusted: true,
        output: output.length <= 50000 ? outcome.output : undefined,
        truncated: output.length > 50000,
        error: outcome.errorText?.slice(0, 2000),
        outcomeVerified: false,
      };
    } finally {
      clearTimeout(timer);
      this.responses.delete(invocationId);
    }
  }
}
