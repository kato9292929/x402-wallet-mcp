import { LNBTC, atomicToMicros, chainInfo, formatAssetAmount, formatMicros, knownAsset, normalizeNetwork, type AssetInfo, type Currency } from "../chains.js";
import { LNBTC_TESTNET, decodeBolt11 } from "./lnbtc.js";

/** The scheme name given to an L402 challenge read as a payment option (it is not an x402 scheme). */
export const L402_SCHEME = "l402";

/** A single entry of `accepts`, normalized across x402 v1 / v2 / Nevermined. */
export interface Requirement {
  index: number;
  scheme: string;
  network: string;
  amount?: string;
  asset?: string;
  payTo?: string;
  maxTimeoutSeconds?: number;
  extra: Record<string, unknown>;
  /** Present for Nevermined schemes. */
  planId?: string;
  agentId?: string;
  /**
   * Price in micro-units of the asset's currency (micro-USD for USDC / USDT, micro-JPY for JPYC) when the asset
   * is listed in CHAINS. Compare it only with limits of the same `currency`.
   */
  priceMicros?: bigint;
  /** Currency of priceMicros. */
  currency?: Currency;
  /** The listed asset this requirement pays in. */
  assetInfo?: AssetInfo;
  /** The untouched entry from the seller, passed back when paying. */
  raw: Record<string, unknown>;
}

export interface ParsedPaymentRequired {
  x402Version: number;
  error?: string;
  resource?: { url?: string; description?: string; mimeType?: string; [k: string]: unknown };
  accepts: Requirement[];
  /** The untouched PaymentRequired object (needed to build the payment payload). */
  raw: Record<string, unknown>;
  source: "header" | "body";
  /** "l402" when the 402 is an L402 challenge (no x402 PaymentRequired) read as a Lightning payment option. */
  protocol?: "x402" | "l402";
}

function decodeBase64Json(value: string): unknown {
  return JSON.parse(Buffer.from(value.trim(), "base64").toString("utf8"));
}

function normalizeRequirement(raw: Record<string, unknown>, index: number, version: number): Requirement {
  const extra = (raw.extra && typeof raw.extra === "object" ? raw.extra : {}) as Record<string, unknown>;
  const network = normalizeNetwork(String(raw.network ?? ""));
  // v1 used maxAmountRequired, v2 uses amount
  const amountRaw = version === 1 ? (raw.maxAmountRequired ?? raw.amount) : (raw.amount ?? raw.maxAmountRequired);
  const amount = amountRaw === undefined || amountRaw === null ? undefined : String(amountRaw);
  const asset = raw.asset === undefined ? undefined : String(raw.asset);
  const req: Requirement = {
    index,
    scheme: String(raw.scheme ?? ""),
    network,
    amount,
    asset,
    payTo: raw.payTo === undefined ? undefined : String(raw.payTo),
    maxTimeoutSeconds: typeof raw.maxTimeoutSeconds === "number" ? raw.maxTimeoutSeconds : undefined,
    extra,
    raw,
  };
  const planId = raw.planId ?? extra.planId;
  const agentId = extra.agentId ?? raw.agentId;
  if (planId !== undefined) req.planId = String(planId);
  if (agentId !== undefined) req.agentId = String(agentId);

  if (amount && asset && /^\d+$/.test(amount)) {
    const known = knownAsset(network, asset);
    if (known) {
      req.priceMicros = atomicToMicros(BigInt(amount), known.decimals);
      req.currency = known.currency;
      req.assetInfo = known;
    }
  }
  return req;
}

function fromObject(obj: unknown, source: "header" | "body"): ParsedPaymentRequired | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const o = obj as Record<string, unknown>;
  if (!Array.isArray(o.accepts)) return undefined;
  const version = typeof o.x402Version === "number" ? o.x402Version : source === "header" ? 2 : 1;
  return {
    x402Version: version,
    error: typeof o.error === "string" ? o.error : undefined,
    resource: (o.resource && typeof o.resource === "object" ? o.resource : undefined) as ParsedPaymentRequired["resource"],
    accepts: (o.accepts as Record<string, unknown>[]).map((a, i) => normalizeRequirement(a, i, version)),
    raw: o,
    source,
  };
}

/**
 * Parses a 402 response. x402 v2 puts the PaymentRequired object in the
 * base64 `PAYMENT-REQUIRED` header; v1 (and some servers) put it in the JSON
 * body. Returns undefined if neither is present.
 */
export function parsePaymentRequired(
  getHeader: (name: string) => string | null | undefined,
  bodyText: string | undefined,
): ParsedPaymentRequired | undefined {
  let x402: ParsedPaymentRequired | undefined;
  const header = getHeader("payment-required");
  if (header) {
    try {
      x402 = fromObject(decodeBase64Json(header), "header");
    } catch {
      // fall through to the body
    }
  }
  if (!x402 && bodyText) {
    try {
      x402 = fromObject(JSON.parse(bodyText), "body");
    } catch {
      // not JSON: try L402
    }
  }
  const l402 = parseL402(getHeader, bodyText);
  if (!x402) return l402;
  // Both in one 402 (x402 terms and an L402 challenge): the L402 challenge is one more option, after the x402 ones.
  if (l402) {
    const extra = { ...l402.accepts[0], index: x402.accepts.length };
    return { ...x402, accepts: [...x402.accepts, extra] };
  }
  return x402;
}

/** The parameters of every `L402` (or the former name `LSAT`) challenge in a WWW-Authenticate value. */
export function l402Challenges(value: string | null | undefined): { macaroon?: string; invoice?: string }[] {
  if (!value) return [];
  const out: { macaroon?: string; invoice?: string }[] = [];
  // One header may hold several challenges ("LSAT macaroon=…, invoice=…, L402 macaroon=…, invoice=…").
  const re = /(?:^|[\s,])(L402|LSAT)\s+((?:\s*,?\s*[A-Za-z0-9_-]+\s*=\s*(?:"[^"]*"|[^\s,]+))+)/gi;
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const params: Record<string, string> = {};
    for (const p of m[2].matchAll(/([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/g)) params[p[1].toLowerCase()] = p[2] ?? p[3];
    // Some implementations name the macaroon `token`.
    out.push({ macaroon: params.macaroon ?? params.token, invoice: params.invoice });
  }
  return out;
}

/**
 * An L402 challenge (Lightning Labs' L402 protocol, formerly LSAT) read as one Lightning payment option: first the
 * WWW-Authenticate header, then `macaroon` (or `token`) and `invoice` in a JSON body. The requirement carries the
 * invoice's amount (msat), its signing node as payTo, and the macaroon and invoice in `extra`; how many distinct
 * invoices the 402 offered is kept in `extra.invoiceCount` (only one is paid).
 */
export function parseL402(getHeader: (name: string) => string | null | undefined, bodyText: string | undefined): ParsedPaymentRequired | undefined {
  // The invoice may be only in X-Invoice (BitTuitive repeats it there).
  const xInvoice = getHeader("x-invoice")?.trim();
  let found = l402Challenges(getHeader("www-authenticate"))
    .map((c) => (c.invoice ? c : { ...c, invoice: xInvoice || undefined }))
    .filter((c) => c.invoice);
  let source: "header" | "body" = "header";
  if (!found.length && bodyText) {
    try {
      const o = JSON.parse(bodyText) as Record<string, unknown>;
      const mac = typeof o.macaroon === "string" ? o.macaroon : typeof o.token === "string" ? o.token : undefined;
      if (typeof o.invoice === "string" && o.invoice) found = [{ macaroon: mac, invoice: o.invoice }];
      source = "body";
    } catch {
      // not JSON
    }
  }
  if (!found.length) return undefined;
  const invoices = [...new Set(found.map((c) => c.invoice!.trim().toLowerCase()))];
  const first = found[0];
  let amount: string | undefined;
  let payTo: string | undefined;
  let network = LNBTC;
  try {
    const d = decodeBolt11(first.invoice!.trim().toLowerCase());
    amount = d.amountMsat === null ? undefined : d.amountMsat.toString();
    payTo = d.signingKey;
    if (d.currency === "tb") network = LNBTC_TESTNET;
  } catch {
    // an undecodable invoice is reported by the check before paying
  }
  const raw: Record<string, unknown> = {
    scheme: L402_SCHEME,
    network,
    amount,
    asset: "BTC",
    payTo,
    extra: { protocol: "l402", macaroon: first.macaroon ?? "", invoice: first.invoice!.trim(), invoiceCount: invoices.length },
  };
  return { x402Version: 0, accepts: [normalizeRequirement(raw, 0, 2)], raw: { l402: true, accepts: [raw] }, source, protocol: "l402" };
}

/** Settlement receipt from PAYMENT-RESPONSE (v2) or X-PAYMENT-RESPONSE (v1). */
export function parseSettleResponse(
  getHeader: (name: string) => string | null | undefined,
): Record<string, unknown> | undefined {
  const header = getHeader("payment-response") ?? getHeader("x-payment-response");
  if (!header) return undefined;
  try {
    const decoded = decodeBase64Json(header);
    return decoded && typeof decoded === "object" ? (decoded as Record<string, unknown>) : undefined;
  } catch {
    return { raw: header };
  }
}

/** Is the 402 an MPP challenge (`WWW-Authenticate: Payment ...`) rather than x402? */
export function isMppChallenge(getHeader: (name: string) => string | null | undefined): boolean {
  return /^\s*payment\b/i.test(getHeader("www-authenticate") ?? "");
}

/** Human/agent-friendly view of one requirement. */
export function describeRequirement(r: Requirement) {
  const chain = chainInfo(r.network);
  return {
    index: r.index,
    scheme: r.scheme,
    network: r.network,
    chain: chain?.name,
    testnet: chain?.testnet,
    priceUsd: r.priceMicros !== undefined && r.currency === "USD" ? formatMicros(r.priceMicros) : undefined,
    price: r.priceMicros !== undefined && r.assetInfo ? formatAssetAmount(r.priceMicros, r.assetInfo) : undefined,
    amount: r.amount,
    asset: r.asset,
    assetSymbol: r.assetInfo?.symbol,
    payTo: r.payTo,
    maxTimeoutSeconds: r.maxTimeoutSeconds,
    planId: r.planId,
    agentId: r.agentId,
    extra: Object.keys(r.extra).length ? r.extra : undefined,
  };
}
