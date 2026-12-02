/**
 * The paid retry of a Lightning purchase, from the preimage that proves the invoice was paid (shared by the local
 * server's NWC payments and the remote approval page). The caller has already checked the preimage against the
 * invoice's payment hash.
 *  - L402: `Authorization: L402 <macaroon>:<preimage>` (hex, lowercase), no x402 header.
 *  - x402 lnbtc: PAYMENT-SIGNATURE with { x402Version, resource, accepted (the exact terms, original invoice), payload: { preimage } }.
 */
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { L402_SCHEME, type Requirement } from "./parse.js";

export function lightningPaymentHeaders(
  prep: { selected: Requirement; rawPaymentRequired: Record<string, unknown> },
  preimage: string,
  paymentHash: string,
): { headers: Record<string, string>; payload: { paymentHash: string } } {
  if (prep.selected.scheme === L402_SCHEME) {
    const macaroon = String((prep.selected.extra as { macaroon?: unknown }).macaroon ?? "");
    return { headers: { authorization: `L402 ${macaroon}:${preimage.toLowerCase()}` }, payload: { paymentHash } };
  }
  const resource = (prep.rawPaymentRequired as { resource?: unknown }).resource;
  const accepted = { ...(prep.selected.raw as Record<string, unknown>) };
  const x402Version = Number((prep.rawPaymentRequired as { x402Version?: unknown }).x402Version ?? 2) || 2;
  const sent = { x402Version, ...(resource ? { resource } : {}), accepted, payload: { preimage } };
  // payerKeyOf reads the payment hash; the preimage is not kept in the payload record.
  return { headers: new x402HTTPClient(new x402Client()).encodePaymentSignatureHeader(sent as any), payload: { paymentHash } };
}
