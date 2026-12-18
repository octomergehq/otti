import { BrowserKeeper } from "./runtime/keeper";
import { BrowserAction, BROWSER_USER_ACTIONS, type BrowserOperation, type BrowserReceipt, BROWSER_KEEPER_CAPABILITY } from "./runtime/protocol";
import { canonicalJson, type RuntimeHello } from "@ricsam/r5d-api/runtime-protocol";
import { createHash } from "node:crypto";
import { z } from "zod";

/** A relay action as a poll delivers it. An interactive one, such as the
 * user's tab link, names its scheduling priority. */
export const PersonalBrowserAction = z.object({ id: z.string(), requestHash: z.string().regex(/^[a-f0-9]{64}$/), schedulingPriority: z.enum(["background", "interactive"]).optional(), request: z.object({ sessionId: z.string().min(1).optional(), action: BrowserAction, input: z.record(z.string(), z.unknown()) }).strict() }).strict();
/** Network replacement never disposes this keeper. Its ledger decides whether an
 * action ran; polling the same server queue item cannot replay a browser effect. */
export class PersonalBrowserProcessor {
  private epoch = Date.now();
  constructor(private readonly keeper: BrowserKeeper, readonly identity: { installationId: string; userId: string; instanceId: string }, private readonly nextEpoch?: () => number) {}
  retirementCandidates(): string[] { return this.keeper.retirementCandidates(); }
  retire(id: string): void { this.keeper.retire(id); }
  async execute(raw: unknown, inspectOnly = false): Promise<BrowserReceipt> {
    const message = PersonalBrowserAction.parse(raw);
    const hash = createHash("sha256").update(canonicalJson(message.request)).digest("hex");
    if (hash !== message.requestHash) throw new Error("Browser request hash mismatch");
    const { installationId, userId, instanceId } = this.identity;
    const hello: RuntimeHello = { installationId, instanceId, releaseId: "personal-browser-client", role: "browser-adapter", protocol: { min: 1, max: 1 }, capabilities: [BROWSER_KEEPER_CAPABILITY] };
    const userAction = BROWSER_USER_ACTIONS.has(message.request.action);
    // A request without a session, such as the user's tab link, has no
    // sessionId key: the keeper's canonical JSON refuses an undefined value.
    const session = message.request.sessionId === undefined ? {} : { sessionId: message.request.sessionId };
    const operation: BrowserOperation = { protocol: 1, installationId, userId, operationId: message.id, kind: message.request.action, ...session, payload: message.request.input, fence: { installationId, resourceType: userAction ? "browser-user" : "browser-tab", resourceId: userAction ? userId : z.string().min(1).parse(message.request.input.tabId), ownerId: instanceId, epoch: this.nextEpoch ? this.nextEpoch() : this.epoch = Math.max(this.epoch + 1, Date.now()) } };
    const principal = { installationId, userId, ownerId: instanceId };
    await this.keeper.handle({ hello, request: { method: "claim", userId, fence: operation.fence, expiresAt: Date.now() + 120_000 } }, principal);
    if (inspectOnly) {
      const receipt = await this.keeper.handle({ hello, request: { method: "inspect", operation } }, principal) as BrowserReceipt | null;
      if (!receipt) throw new Error("Original transfer receipt is unavailable; legacy transfer will not be replayed");
      return receipt;
    }
    return await this.keeper.handle({ hello, request: { method: "execute", operation } }, principal) as BrowserReceipt;
  }
}
