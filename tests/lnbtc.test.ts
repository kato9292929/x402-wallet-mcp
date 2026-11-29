import { describe, expect, it } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1";
import { bech32 } from "@scure/base";
import { createHash } from "node:crypto";
import { makeInvoice } from "./lnhelpers.js";
import { LNBTC_MAINNET, checkLnbtcRequirement, decodeBolt11, httpRequestHash, preimageMatches, type LnbtcRequirement } from "../src/x402/lnbtc.js";

// The specification's test vector (scheme_exact_lnbtc.md): GET https://api.example.com/article/A, empty body,
// no bound headers, signed with the test-only private key 1, validation time 1700000000.
const SPEC_INVOICE =
  "lnbc250n1pj48ugqpp54y3u9s8ylemsv8l3ewyzzu0klhujvuvmkl6llchq23vy8rzjsf0qsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp5p4nz8am4uqj4q8a87z3sk4x6yk4dv2mvel34epw68qqkwy0xcqvqxqzfvcqpjr4rx6ls6j5rpwknuea64evlk7yfx56wmqcer5eerekdsn9tlv6v4ex9mlz5dtm9qapl3svwlqcf7837dmjkru9z9w4h2rvm0md52w2sqxrwu5f";
const KEY1_PUB = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const URL_A = "https://api.example.com/article/A";
const HASH_A = "0d6623f775e025501fa7f0a30b54da25aad62b6ccfe35c85da38016711e6c018";
const T0 = 1700000000;
const empty = new Uint8Array();

const specReq = (o: Partial<LnbtcRequirement> = {}, extra: Record<string, unknown> = {}): LnbtcRequirement => ({
  scheme: "exact",
  network: LNBTC_MAINNET,
  amount: "25000",
  asset: "BTC",
  payTo: KEY1_PUB,
  maxTimeoutSeconds: 300,
  ...o,
  extra: {
    assetTransferMethod: "bolt11",
    paymentFlow: "upfront",
    requestHash: HASH_A,
    requestBindingProfile: "http:1",
    requestBindingParams: { headers: [] },
    invoice: SPEC_INVOICE,
    ...extra,
  },
});
const reqA = { method: "GET", url: URL_A, body: empty, headers: {} };

describe("lnbtc: BOLT11 and request binding", () => {
  it("decodes the specification's invoice and recovers its signer", () => {
    const d = decodeBolt11(SPEC_INVOICE);
    expect(d).toMatchObject({ currency: "bc", amountMsat: 25000n, timestamp: T0, expiry: 300, signingKey: KEY1_PUB, descriptionHashes: [HASH_A] });
  });

  it("computes the specification's request hashes", () => {
    expect(httpRequestHash(reqA, [])).toBe(HASH_A);
    expect(httpRequestHash({ ...reqA, url: "https://api.example.com/article/B" }, [])).toBe("4a99860f75eed1ea8178a5db488e044173bc570c8a6210f2c8590cdf8622d509");
  });

  it("passes the specification's requirement at its validation time", () => {
    const c = checkLnbtcRequirement(specReq(), reqA, { now: T0, resourceUrl: URL_A });
    expect(c.amountMsat).toBe(25000n);
    expect(c.decoded.paymentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses each mismatch with the specification's reason", () => {
    const check = (r: LnbtcRequirement, req = reqA, now = T0) => {
      try {
        checkLnbtcRequirement(r, req, { now });
        return "ok";
      } catch (e: any) {
        return e.reason;
      }
    };
    // signer: an invoice for the same request signed by another key
    expect(check(specReq({}, { invoice: makeInvoice({ priv: 2n }) }))).toBe("invalid_exact_lnbtc_invoice_payee_mismatch");
    // amount: the 402 asks another amount than the invoice
    expect(check(specReq({ amount: "26000" }))).toBe("invalid_exact_lnbtc_invoice_amount_mismatch");
    // request hash: another request (article B) than the one the invoice and requestHash bind
    expect(check(specReq(), { ...reqA, url: "https://api.example.com/article/B" })).toBe("invalid_exact_lnbtc_request_mismatch");
    // the invoice binds another request while the 402 echoes this one's hash
    const otherHash = httpRequestHash({ ...reqA, url: "https://api.example.com/article/B" }, []);
    expect(check(specReq({}, { invoice: makeInvoice({ descriptionHash: otherHash }) }))).toBe("invalid_exact_lnbtc_invoice_request_mismatch");
    // expired, and created in the future
    expect(check(specReq(), reqA, T0 + 300)).toBe("invalid_exact_lnbtc_invoice_expired");
    expect(check(specReq(), reqA, T0 - 61)).toBe("invalid_exact_lnbtc_invoice_created_in_future");
    expect(check(specReq(), reqA, T0 - 60)).toBe("ok");
    // currency: a testnet invoice under the mainnet network
    expect(check(specReq({}, { invoice: makeInvoice({ hrp: "lntb250n" }) }))).toBe("invalid_exact_lnbtc_invoice_currency_mismatch");
    // expiry other than maxTimeoutSeconds
    expect(check(specReq({ maxTimeoutSeconds: 600 }))).toBe("invalid_exact_lnbtc_invoice_expiry_mismatch");
    // flow, asset, network, profile
    expect(check(specReq({}, { paymentFlow: "deferred" }))).toBe("invalid_exact_lnbtc_payment_flow");
    expect(check(specReq({ asset: "USDC" }))).toBe("invalid_exact_lnbtc_asset");
    expect(check(specReq({ network: "lnbtc:000000000933ea01ad0ee984209779ba" }))).toBe("unsupported_network");
    expect(check(specReq({}, { requestBindingProfile: "mcp:1" }))).toBe("invalid_exact_lnbtc_request_binding");
    // a tampered invoice does not decode (bech32 checksum)
    expect(check(specReq({}, { invoice: SPEC_INVOICE.slice(0, -1) + "q" }))).toBe("invalid_exact_lnbtc_invoice_decode_failed");
  });

  it("our own signed invoice for the same request passes (the helper above builds valid invoices)", () => {
    expect(() => checkLnbtcRequirement(specReq({}, { invoice: makeInvoice({}) }), reqA, { now: T0 })).not.toThrow();
  });

  it("checks a preimage against the payment hash", () => {
    const preimage = "ab".repeat(31) + "01";
    const hash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
    expect(preimageMatches(preimage, hash)).toBe(true);
    expect(preimageMatches("00".repeat(32), hash)).toBe(false);
    expect(preimageMatches(preimage.toUpperCase(), hash)).toBe(false);
    expect(preimageMatches("abc", hash)).toBe(false);
  });
});
