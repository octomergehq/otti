/**
 * Requests that wait for the account's owner. What gives lasting access (a new key, a new computer, a new person) the
 * server refuses to a credential with `approval_required`, and tells the owner, who approves that one request in the app.
 * The refusal's `approval` names it, and the same request sent again once it is approved goes through.
 */

/** The code of the refusal of a request that waits for the account's owner. */
export const APPROVAL_REQUIRED = "approval_required";

export type ApprovalStatus = "pending" | "approved" | "denied" | "used" | "expired";

/** A request that waits, as its refusal names it: where the owner decides, and when it ends. */
export type ApprovalReference = { id: string; status: ApprovalStatus; url: string; expiresAt: string };

/** The approval a refusal's body names, or null for any other answer. */
export function requiredApproval(status: number, body: unknown): ApprovalReference | null {
  if (status !== 403 || !body || typeof body !== "object") return null;
  const { code, approval } = body as { code?: unknown; approval?: unknown };
  if (code !== APPROVAL_REQUIRED || !approval || typeof approval !== "object") return null;
  const { id, url, status: state, expiresAt } = approval as Record<string, unknown>;
  return typeof id === "string" && typeof url === "string" && typeof expiresAt === "string"
    ? { id, url, expiresAt, status: typeof state === "string" ? (state as ApprovalStatus) : "pending" }
    : null;
}
