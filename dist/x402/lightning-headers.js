/**
 * The paid retry of a Lightning purchase, from the preimage that proves the invoice was paid (shared by the local
 * server's NWC payments and the remote approval page). The caller has already checked the preimage against the
 * invoice's payment hash.
 *  - L402: `Authorization: L402 <macaroon>:<preimage>` (hex, lowercase), no x402 header.
 *  - x402 lnbtc: PAYMENT-SIGNATURE with { x402Version, resource, accepted (the exact terms, original invoice), payload: { preimage } }.
 */
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { L402_SCHEME } from "./parse.js";
export function lightningPaymentHeaders(prep, preimage, paymentHash) {
    if (prep.selected.scheme === L402_SCHEME) {
        const macaroon = String(prep.selected.extra.macaroon ?? "");
        return { headers: { authorization: `L402 ${macaroon}:${preimage.toLowerCase()}` }, payload: { paymentHash } };
    }
    const resource = prep.rawPaymentRequired.resource;
    const accepted = { ...prep.selected.raw };
    const x402Version = Number(prep.rawPaymentRequired.x402Version ?? 2) || 2;
    const sent = { x402Version, ...(resource ? { resource } : {}), accepted, payload: { preimage } };
    // payerKeyOf reads the payment hash; the preimage is not kept in the payload record.
    return { headers: new x402HTTPClient(new x402Client()).encodePaymentSignatureHeader(sent), payload: { paymentHash } };
}
