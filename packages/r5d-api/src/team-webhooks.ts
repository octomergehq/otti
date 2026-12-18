import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Team webhooks: r5d POSTs each event of a team to the webhook's URL
 * and signs the raw JSON body with HMAC-SHA256 under the webhook's secret.
 * The signature is in this header as `sha256=<hex>`.
 */
export const R5D_TEAM_WEBHOOK_SIGNATURE_HEADER = "x-r5d-signature-256";

/** The signature r5d sends for a body: `sha256=<hex HMAC-SHA256>`. */
export function signTeamWebhookPayload(payload: string | Uint8Array, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
}

/**
 * Whether a delivery's signature header matches its raw body. Verify the
 * exact bytes received, before parsing them, with a constant-time compare.
 * Deliveries are at least once: also deduplicate by the event's `id`.
 */
export function verifyTeamWebhookSignature(payload: string | Uint8Array, signature: string | null | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = Buffer.from(signTeamWebhookPayload(payload, secret), "utf8");
  const actual = Buffer.from(signature.trim(), "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
