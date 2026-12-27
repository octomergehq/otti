import fs from "node:fs";
import { assertBrowserActionLive } from "./browser-action-deadline";
import type { MediaEmulation } from "./browser-control-input";

export type TabState = {
  tabId: string;
  ownerSessionId?: string;
  retention: "user" | "temporary" | "retained";
  viewport?: { width: number; height: number };
  /** An agent's emulate_media, applied again after a reconnect. */
  media?: MediaEmulation;
};
/** CDP target identity survives client reconnects while Chrome remains alive.
 * Persist only ownership, layout and media emulation metadata, never cookies,
 * URLs or page contents.
 * Keyed by target ID, which the browser process reports without the page's
 * renderer, so a tab stuck in a script still has its identity. */
export class BrowserTabState {
  private stored: Record<string, TabState> = {};
  private suspended = false;
  constructor(private filename: string) {
    if (fs.existsSync(filename)) {
      const value = JSON.parse(fs.readFileSync(filename, "utf8"));
      if (value.version !== 1 || !value.targets || typeof value.targets !== "object") throw new Error("Invalid browser tab state.");
      this.stored = value.targets;
    }
  }
  private save() {
    assertBrowserActionLive();
    if (this.suspended) return;
    const tmp = `${this.filename}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, targets: this.stored }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, this.filename);
  }
  /** The target's state, created as a user tab the first time it is seen. */
  forTarget(targetId: string): TabState {
    let state = this.stored[targetId];
    if (!state) {
      state = { tabId: crypto.randomUUID(), retention: "user" };
      this.stored[targetId] = state;
      this.save();
    }
    return state;
  }
  peek(targetId: string): TabState | undefined {
    return this.stored[targetId];
  }
  targetOf(tabId: string): string | undefined {
    return Object.keys(this.stored).find((targetId) => this.stored[targetId]!.tabId === tabId);
  }
  /** Every tab ID this state knows, including tabs that closed while the client was away. */
  tabIds(): string[] {
    return Object.values(this.stored).map((state) => state.tabId);
  }
  update(targetId: string, patch: Partial<TabState>) {
    const state = this.forTarget(targetId);
    assertBrowserActionLive();
    if (this.suspended) throw new Error("Browser connection was superseded");
    Object.assign(state, patch);
    this.save();
    return state;
  }
  suspend() {
    this.suspended = true;
  }
  /** `browserConnected` is false when the client disconnected: that is not tab closure. */
  closed(targetId: string, browserConnected: boolean) {
    if (this.suspended || !browserConnected || !this.stored[targetId]) return;
    delete this.stored[targetId];
    this.save();
  }
}
