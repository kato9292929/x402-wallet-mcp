/**
 * x402 `exact` on Bitcoin Lightning (`lnbtc`), buyer side, per specs/schemes/exact/scheme_exact_lnbtc.md
 * (x402-foundation/x402 6fe0d4bf). The x402 repository has no buyer reference implementation for this
 * scheme, so it is implemented here from the specification:
 *
 * - strict BOLT11 decoding, the signing key recovered from the invoice signature (and the `n` field checked);
 * - the HTTP request binding (`http:1`): SHA-256 of the JCS (RFC 8785) encoding of
 *   {domain, method, url, bodyHash, headers};
 * - every check the specification asks of a client before paying (Client Payment Construction 1-9);
 * - the preimage check: SHA-256(preimage) == payment hash.
 *
 * The preimage is bearer proof of payment: it is never logged.
 */
import { createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { bech32 } from "@scure/base";

export const LNBTC_MAINNET = "lnbtc:000000000019d6689c085ae165831e93";
export const LNBTC_TESTNET = "lnbtc:000000000933ea01ad0ee984209779ba";
/** BOLT11 currency prefix for each network. */
const CURRENCY: Record<string, string> = { [LNBTC_MAINNET]: "bc", [LNBTC_TESTNET]: "tb" };
/** The clock-skew allowance the specification sets as the default. */
export const CLOCK_SKEW_S = 60;

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

// ------------------------------------------------------------------ BOLT11

export interface Bolt11 {
  /** "bc" (mainnet) or "tb" (testnet), from the human-readable part. */
  currency: string;
  /** Amount in millisatoshis, or null when the invoice has none. */
  amountMsat: bigint | null;
  /** Creation time (Unix seconds). */
  timestamp: number;
  /** Expiry in seconds (3600 when the invoice does not say). */
  expiry: number;
  paymentHash: string;
  /** Description hashes (hex) and inline descriptions found: the scheme requires exactly one hash and no description. */
  descriptionHashes: string[];
  descriptions: string[];
  /** The `n` field (payee node key), when present. */
  payeeField?: string;
  /** The key that signed the invoice (compressed, hex). */
  signingKey: string;
}

export class LnbtcError extends Error {
  constructor(
    /** A stable reason from the specification's error vocabulary. */
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "LnbtcError";
  }
}

/** 5-bit words to bytes; `pad` keeps the trailing bits (the signed message), otherwise they must be zero. */
function wordsToBytes(words: number[], pad: boolean): Uint8Array {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
    acc &= (1 << bits) - 1;
  }
  if (pad && bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return Uint8Array.from(out);
}

const wordsToInt = (words: number[]) => words.reduce((a, w) => a * 32 + w, 0);

const MULTIPLIER_MSAT: Record<string, bigint> = { m: 100_000_000n, u: 100_000n, n: 100n };

function amountFromHrp(amount: string): bigint | null {
  if (amount === "") return null;
  const m = /^([1-9][0-9]*|0)([munp]?)$/.exec(amount);
  if (!m) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", `invalid BOLT11 amount "${amount}"`);
  const n = BigInt(m[1]);
  if (!m[2]) return n * 100_000_000_000n; // whole bitcoins
  if (m[2] === "p") {
    // pico-bitcoin: 10 p = 1 msat; anything else is sub-millisatoshi
    if (n % 10n !== 0n) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "the BOLT11 amount is not an integral number of millisatoshis");
    return n / 10n;
  }
  return n * MULTIPLIER_MSAT[m[2]];
}

/** Strictly decodes a BOLT11 invoice and recovers its signing key from the signature. */
export function decodeBolt11(invoice: string): Bolt11 {
  if (invoice !== invoice.toLowerCase()) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "the invoice is not lowercase");
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32.decode(invoice as `${string}1${string}`, false);
  } catch (e) {
    throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", `the invoice is not valid bech32 (${(e as Error).message})`);
  }
  const hrp = /^ln(bc|tb|bcrt|tbs)([0-9]*[munp]?)$/.exec(decoded.prefix);
  if (!hrp) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", `unknown invoice prefix "${decoded.prefix}"`);
  const words = decoded.words;
  if (words.length < 7 + 104) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "the invoice is too short");
  const dataWords = words.slice(0, -104);
  const sigBytes = wordsToBytes(words.slice(-104), false);
  if (sigBytes.length !== 65) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "the invoice signature is malformed");

  const timestamp = wordsToInt(dataWords.slice(0, 7));
  let expiry = 3600;
  let paymentHash: string | undefined;
  let payeeField: string | undefined;
  const descriptionHashes: string[] = [];
  const descriptions: string[] = [];
  let i = 7;
  while (i < dataWords.length) {
    if (i + 3 > dataWords.length) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "a tagged field is truncated");
    const type = dataWords[i];
    const len = dataWords[i + 1] * 32 + dataWords[i + 2];
    const field = dataWords.slice(i + 3, i + 3 + len);
    if (field.length !== len) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "a tagged field is truncated");
    i += 3 + len;
    switch (type) {
      case 1: // p: payment hash (52 words); fields of another length are skipped, as BOLT11 says
        if (len === 52) {
          if (paymentHash) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "the invoice has two payment hashes");
          paymentHash = hex(wordsToBytes(field, false));
        }
        break;
      case 23: // h: description hash
        if (len === 52) descriptionHashes.push(hex(wordsToBytes(field, false)));
        break;
      case 13: // d: description
        descriptions.push(Buffer.from(wordsToBytes(field, false)).toString("utf8"));
        break;
      case 6: // x: expiry
        expiry = wordsToInt(field);
        break;
      case 19: // n: payee node key (53 words)
        if (len === 53) payeeField = hex(wordsToBytes(field, false));
        break;
      default:
        break;
    }
  }
  if (!paymentHash) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "the invoice has no payment hash");

  // The signature covers the human-readable part and the data part (without the signature), padded to bytes.
  const msg = sha256(Buffer.concat([Buffer.from(decoded.prefix, "utf8"), wordsToBytes(dataWords, true)]));
  const recovery = sigBytes[64];
  if (recovery > 3) throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", "the invoice signature has a bad recovery id");
  let signingKey: string;
  try {
    const sig = secp256k1.Signature.fromCompact(sigBytes.slice(0, 64)).addRecoveryBit(recovery);
    signingKey = sig.recoverPublicKey(msg).toHex(true);
    if (payeeField) {
      // With an `n` field, the signature must verify against that key (and the recovered key must be it).
      if (!secp256k1.verify(sigBytes.slice(0, 64), msg, Uint8Array.from(Buffer.from(payeeField, "hex")), { lowS: false }) || signingKey !== payeeField) {
        throw new Error("signature does not match the n field");
      }
    }
  } catch (e) {
    throw new LnbtcError("invalid_exact_lnbtc_invoice_decode_failed", `the invoice signature does not verify (${(e as Error).message})`);
  }

  return {
    currency: hrp[1],
    amountMsat: amountFromHrp(hrp[2]),
    timestamp,
    expiry,
    paymentHash,
    descriptionHashes,
    descriptions,
    payeeField,
    signingKey,
  };
}

// ------------------------------------------------------------------ request binding (http:1)

/** JCS (RFC 8785) for the binding object, which holds only strings, arrays and objects. */
export function jcs(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  if (v && typeof v === "object") {
    // RFC 8785 sorts members by their UTF-16 code units, which is JavaScript's default string order.
    const keys = Object.keys(v as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  throw new LnbtcError("invalid_exact_lnbtc_request_binding", "the request binding contains a value JCS does not cover here");
}

export interface BoundRequest {
  method: string;
  url: string;
  /** The exact body bytes sent (empty when there is no body). */
  body: Uint8Array;
  /** Request headers (any case); only the bound ones are read. */
  headers: Record<string, string>;
}

/** The `http:1` request hash of a request, for the bound header names. */
export function httpRequestHash(req: BoundRequest, boundHeaders: string[]): string {
  const url = new URL(req.url);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.hash) {
    throw new LnbtcError("invalid_exact_lnbtc_request_binding", "the URL must be an absolute http(s) URL without user information or a fragment");
  }
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) lower[k.toLowerCase()] = v;
  const binding = {
    domain: "x402:exact:lnbtc:bolt11:http:1",
    method: req.method,
    url: req.url,
    bodyHash: hex(sha256(req.body)),
    headers: boundHeaders.map((name) => ({
      name,
      valueHash: hex(
        lower[name] === undefined ? sha256(Uint8Array.of(0)) : sha256(Buffer.concat([Uint8Array.of(1), Buffer.from(lower[name].trim(), "ascii")])),
      ),
    })),
  };
  return hex(sha256(Buffer.from(jcs(binding), "utf8")));
}

// ------------------------------------------------------------------ the client's checks before paying

export interface LnbtcRequirement {
  scheme: string;
  network: string;
  amount?: string;
  asset?: string;
  payTo?: string;
  maxTimeoutSeconds?: number;
  extra: Record<string, unknown>;
}

export interface LnbtcChecked {
  invoice: string;
  decoded: Bolt11;
  amountMsat: bigint;
  /** When the invoice expires (Unix seconds). */
  expiresAt: number;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

/**
 * Every check the specification asks of a client before paying (Client Payment Construction 1-9). Throws an
 * LnbtcError with the specification's reason when one fails.
 */
export function checkLnbtcRequirement(
  r: LnbtcRequirement,
  request: BoundRequest,
  opts: { now?: number; resourceUrl?: string; allowTestnet?: boolean } = {},
): LnbtcChecked {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const fail = (reason: string, message: string): never => {
    throw new LnbtcError(reason, message);
  };
  // 1. scheme, network, asset, amount, maxTimeoutSeconds, payTo
  if (r.scheme !== "exact") fail("unsupported_scheme", `scheme is "${r.scheme}", not "exact"`);
  if (r.network !== LNBTC_MAINNET && !(opts.allowTestnet && r.network === LNBTC_TESTNET)) fail("unsupported_network", `network ${r.network} is not Lightning mainnet`);
  if (r.asset !== "BTC") fail("invalid_exact_lnbtc_asset", `asset is "${r.asset}", not "BTC"`);
  if (!r.amount || !/^[1-9][0-9]*$/.test(r.amount)) fail("invalid_exact_lnbtc_amount", "amount is not a positive integer number of millisatoshis");
  if (!Number.isInteger(r.maxTimeoutSeconds) || (r.maxTimeoutSeconds as number) <= 0) fail("invalid_exact_lnbtc_max_timeout", "maxTimeoutSeconds is not a positive integer");
  if (!r.payTo || !/^0[23][0-9a-f]{64}$/.test(r.payTo)) fail("invalid_exact_lnbtc_pay_to_malformed", "payTo is not a lowercase compressed secp256k1 public key");
  try {
    secp256k1.ProjectivePoint.fromHex(r.payTo!);
  } catch {
    fail("invalid_exact_lnbtc_pay_to_malformed", "payTo is not a valid secp256k1 public key");
  }
  // 2. flow, invoice, transfer method
  const x = r.extra ?? {};
  if (x.paymentFlow !== "upfront") fail("invalid_exact_lnbtc_payment_flow", `paymentFlow is "${String(x.paymentFlow)}", not "upfront"`);
  if (x.assetTransferMethod !== undefined && x.assetTransferMethod !== "bolt11") fail("invalid_exact_lnbtc_asset_transfer_method", "assetTransferMethod is not \"bolt11\"");
  if (typeof x.invoice !== "string" || !x.invoice) fail("invalid_exact_lnbtc_invoice_missing", "the invoice is missing");
  // 3. strict decoding and signature
  const decoded = decodeBolt11(x.invoice as string);
  // 4. request binding
  if (typeof x.requestHash !== "string" || !HEX64.test(x.requestHash)) fail("invalid_exact_lnbtc_request_binding", "requestHash is missing or not 64 lowercase hex characters");
  if (x.requestBindingProfile !== "http:1") fail("invalid_exact_lnbtc_request_binding", `request binding profile "${String(x.requestBindingProfile)}" is not supported (http:1 only)`);
  const params = x.requestBindingParams as { headers?: unknown } | undefined;
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length !== 1 || !Array.isArray(params.headers)) {
    fail("invalid_exact_lnbtc_request_binding", "requestBindingParams must hold exactly `headers`, an array");
  }
  const headers = params!.headers as unknown[];
  if (
    headers.some((h) => typeof h !== "string" || !HEADER_TOKEN.test(h) || h === "payment-signature") ||
    headers.some((h, i) => i > 0 && !((headers[i - 1] as string) < (h as string)))
  ) {
    fail("invalid_exact_lnbtc_request_binding", "bound header names must be lowercase tokens in ascending order without duplicates");
  }
  if (opts.resourceUrl !== undefined && opts.resourceUrl !== request.url) {
    fail("invalid_exact_lnbtc_request_binding", "the 402's resource URL is not the URL being bought");
  }
  const computed = httpRequestHash(request, headers as string[]);
  if (decoded.descriptions.length || decoded.descriptionHashes.length !== 1) fail("invalid_exact_lnbtc_invoice_description", "the invoice must carry exactly one description hash and no description");
  if (x.requestHash !== computed) fail("invalid_exact_lnbtc_request_mismatch", "the 402's requestHash is not the hash of this request");
  if (decoded.descriptionHashes[0] !== computed) fail("invalid_exact_lnbtc_invoice_request_mismatch", "the invoice's description hash is not the hash of this request");
  // 5. signer
  if (decoded.signingKey !== r.payTo || (decoded.payeeField && decoded.payeeField !== r.payTo)) fail("invalid_exact_lnbtc_invoice_payee_mismatch", "the invoice is not signed by payTo");
  // 6. currency
  if (decoded.currency !== CURRENCY[r.network]) fail("invalid_exact_lnbtc_invoice_currency_mismatch", `the invoice is for "${decoded.currency}", not this network`);
  // 7. amount
  if (decoded.amountMsat === null || decoded.amountMsat !== BigInt(r.amount!)) fail("invalid_exact_lnbtc_invoice_amount_mismatch", "the invoice amount is not the 402's amount");
  // 8. expiry and creation time
  if (decoded.expiry !== r.maxTimeoutSeconds) fail("invalid_exact_lnbtc_invoice_expiry_mismatch", "the invoice expiry is not maxTimeoutSeconds");
  if (decoded.timestamp > now + CLOCK_SKEW_S) fail("invalid_exact_lnbtc_invoice_created_in_future", "the invoice was created in the future");
  // 9. not expired
  const expiresAt = decoded.timestamp + decoded.expiry;
  if (now >= expiresAt) fail("invalid_exact_lnbtc_invoice_expired", "the invoice has expired");
  return { invoice: x.invoice as string, decoded, amountMsat: decoded.amountMsat!, expiresAt };
}

/**
 * The checks before paying an L402 invoice: those of lnbtc that apply (the invoice decodes and its signature verifies,
 * mainnet, it has an amount equal to the option's, it was not created in the future, it has not expired), plus a
 * non-empty macaroon and a single invoice in the 402. L402 has no payTo or request hash to compare.
 */
export function checkL402Requirement(
  r: { network: string; amount?: string; extra: Record<string, unknown> },
  opts: { now?: number; allowTestnet?: boolean } = {},
): LnbtcChecked {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const fail = (reason: string, message: string): never => {
    throw new LnbtcError(reason, message);
  };
  const x = r.extra ?? {};
  if (r.network !== LNBTC_MAINNET && !(opts.allowTestnet && r.network === LNBTC_TESTNET)) fail("unsupported_network", `network ${r.network} is not Lightning mainnet`);
  if (typeof x.macaroon !== "string" || !/^[A-Za-z0-9+/=_.-]+(,[A-Za-z0-9+/=_.-]+)*$/.test(x.macaroon)) fail("invalid_l402_macaroon", "the L402 macaroon is missing or is not base64 (with dots for a signed token)");
  if (x.invoiceCount !== undefined && x.invoiceCount !== 1) fail("invalid_l402_invoice_count", `the 402 offers ${String(x.invoiceCount)} different invoices, not one`);
  if (typeof x.invoice !== "string" || !x.invoice) fail("invalid_l402_invoice_missing", "the invoice is missing");
  const invoice = (x.invoice as string).trim().toLowerCase();
  const decoded = decodeBolt11(invoice);
  if (decoded.currency !== CURRENCY[r.network]) fail("invalid_l402_invoice_currency_mismatch", `the invoice is for "${decoded.currency}", not this network`);
  if (decoded.amountMsat === null || decoded.amountMsat <= 0n) fail("invalid_l402_invoice_amount_missing", "the invoice has no amount");
  if (r.amount !== undefined && decoded.amountMsat !== BigInt(r.amount)) fail("invalid_l402_invoice_amount_mismatch", "the invoice amount is not the option's amount");
  if (decoded.timestamp > now + CLOCK_SKEW_S) fail("invalid_l402_invoice_created_in_future", "the invoice was created in the future");
  const expiresAt = decoded.timestamp + decoded.expiry;
  if (now >= expiresAt) fail("invalid_l402_invoice_expired", "the invoice has expired");
  return { invoice, decoded, amountMsat: decoded.amountMsat!, expiresAt };
}

/** Whether a preimage (64 lowercase hex) hashes to the payment hash. */
export function preimageMatches(preimage: string, paymentHash: string): boolean {
  if (!HEX64.test(preimage)) return false;
  return hex(sha256(Buffer.from(preimage, "hex"))) === paymentHash;
}
