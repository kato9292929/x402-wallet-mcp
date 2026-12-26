import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired } from "@x402/core/types";
import { bazaarListedAmount } from "../bazaar.js";
import { LNBTC, NETWORK_NAMES, type Currency, type NetworkName, chainInfo, formatAssetAmount, formatMicros, networkName, parseUsdToMicros } from "../chains.js";
import { LnbtcError, checkL402Requirement, checkLnbtcRequirement, preimageMatches } from "./lnbtc.js";
import { lightningPaymentHeaders } from "./lightning-headers.js";
import { NwcRefusedError, redact, type NwcPayer } from "../lightning/nwc.js";
import { configDir, loadConfig, paymentLogPath, schemePriority, type SpendConfig } from "../config.js";
import { SpendGuard, SpendLimitError } from "../limits.js";
import { NeverminedPayer, neverminedConfigured, neverminedEnvironment } from "../nevermined.js";
import { buildX402Client, type WalletProvider } from "../providers/index.js";
import { findPayment as defaultFindPayment, payerKeyOf, type ChainResult, type FindOptions, type PayerKey } from "../safe/chain.js";
import { checkInput } from "../safe/input.js";
import {
  WALLET_INCOMPATIBLE_FEE_PAYERS,
  readSuccesses,
  recordSuccess,
  successesPath,
  activeFeePayerRefusals,
  activeRefusals,
  feePayerRefusalsPath,
  netFailuresPath,
  readFeePayerRefusals,
  readNetFailures,
  recordFeePayerRefusal,
  recordNetFailure,
  refusesWalletInstructions,
  type FeePayerRefusal,
  type NetRefusal,
} from "../safe/netfail.js";
import { checkPayToAccount, type PayToAccount, type PayToCheck } from "../safe/payto.js";
import {
  KNOWN_GOOD_FEE_PAYERS,
  SUCCESS_TTL_MS,
  sellerNetworkAvoid,
  verifiedFamily,
  type SuccessRecord,
} from "../safe/known.js";
import { rpcCall } from "../safe/rpc.js";
import {
  facilitatorIncompatibleDetail,
  networkAvoidedDetail,
  payToAccountMissingDetail,
  refusalDetail,
  walletDelegatedDetail,
} from "./explain.js";
import { lookupProbe, probeHost, probeSummary, reportToProbe, type ProbeLookup, type ProbeReport } from "../safe/probe.js";
import {
  RECEIPT_HEADER,
  WELL_KNOWN_PATH,
  parseWellKnown,
  refetch,
  verifyReceipt,
  type WellKnown,
} from "../safe/receipt-verify.js";
import {
  L402_SCHEME,
  describeRequirement,
  isMppChallenge,
  parsePaymentRequired,
  parseSettleResponse,
  type ParsedPaymentRequired,
  type Requirement,
} from "./parse.js";
import { isNearIntents } from "./near-intents.js";
import { NVM_SCHEME, evaluate, selectRequirement, type SelectionContext } from "./select.js";

export interface HttpRequestInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Record<string, unknown> | unknown[];
  /** Pay through a facilitator known to refuse browser-wallet (Phantom) transactions anyway (for testing). */
  allowIncompatibleFacilitator?: boolean;
  /** Pay on this network only; otherwise the network a payment is known to go through is chosen. */
  network?: NetworkName;
  /** Pay in this asset only (USDC, USDT, JPYC or BTC over Lightning); otherwise USDC is chosen first. */
  asset?: "USDC" | "USDT" | "JPYC" | "BTC";
}

/** A signed exact-scheme payment: the headers to send and the payload they encode. */
export interface ExactPayment {
  headers: Record<string, string>;
  payload: Record<string, any>;
}

export interface Deps {
  provider: WalletProvider | null;
  guard: SpendGuard;
  nevermined?: NeverminedPayer;
  fetch?: typeof fetch;
  loadConfig?: () => Promise<SpendConfig>;
  /** Overrides how the exact-scheme payment is signed (tests). */
  createExactPayment?: (paymentRequired: Record<string, unknown>) => Promise<ExactPayment>;
  log?: (entry: Record<string, unknown>) => Promise<void>;
  /** Overrides the Seller Probe lookup (tests). */
  probe?: (url: string) => Promise<ProbeLookup>;
  /** Overrides the Bazaar price lookup: atomic amount listed for (url, network), or null if not listed. */
  bazaarPrice?: (url: string, network: string) => Promise<string | null>;
  /** Overrides the on-chain search (tests). */
  findPayment?: (k: PayerKey, headerTx: string | null) => Promise<ChainResult>;
  /** Overrides the EIP-3009 authorizationState read used when a payment is checked again (tests). */
  authorizationUsed?: (k: PayerKey) => Promise<boolean>;
  /** Options for the default on-chain search. */
  findOptions?: FindOptions;
  /** Gives up waiting for the seller's answer to the paid request after this many ms (the payment may still land). */
  sellerTimeoutMs?: number;
  /** Overrides where facilitators that refused wallet-rewritten transactions are kept (the remote server keeps them in its store). */
  feePayerRefusals?: { read(): Promise<FeePayerRefusal[]>; record(feePayer: string, reason: string, host: string): Promise<void> };
  feePayerRefusalsFile?: string;
  /** Overrides the check that a Solana payTo has a receiving token account (tests). */
  checkPayTo?: PayToCheck;
  /** Overrides where successful payments are remembered (the remote server keeps them in its store). */
  successRecords?: { read(): Promise<SuccessRecord[]>; record(r: SuccessRecord): Promise<void> };
  successFile?: string;
  /** Overrides reading a wallet's contract code on an EVM chain (tests): the code, or null when the RPC could not tell. */
  walletCode?: (network: string, address: string) => Promise<string | null>;
  /** Where (host, network) refusals are remembered. */
  netFailuresFile?: string;
  /** Overrides where refusals are kept (the remote server keeps them in its store). */
  netFailures?: NetFailureStore;
  report?: (r: ProbeReport) => Promise<boolean>;
  /** The user's Lightning wallet over NWC (local server): pays L402 / x402 lnbtc invoices without an approval step. */
  nwc?: NwcPayer | null;
}

const MAX_BODY_CHARS = 100_000;
const SDK_LABEL = "x402-wallet-mcp";

export interface NetFailureStore {
  read(host: string): Promise<NetRefusal[]>;
  record(host: string, network: string, reason: string): Promise<void>;
}

/** Everything the pre-payment checks decided, ready to be signed and sent. */
export interface Prepared {
  kind: "ready";
  input: HttpRequestInput;
  cfg: SpendConfig;
  host: string;
  rawPaymentRequired: Record<string, unknown>;
  selected: Requirement;
  probeOut: unknown;
  warnings: string[];
  priceCheck?: Record<string, unknown>;
  /** Lightning: the invoice that passed every check, and when it expires (Unix seconds). */
  lightning?: { invoice: string; paymentHash: string; amountMsat: string; expiresAt: number };
}

export class PaymentError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "PaymentError";
  }
}

export type BuyStatus = "fulfilled" | "not_delivered" | "recovered_by_retry" | "blocked" | "rejected_by_seller" | "unconfirmed" | "unknown";
export type BlockedReason =
  | "lightning_invoice_invalid"
  | "lightning_needs_nwc"
  | "lightning_not_offered"
  | "lightning_invoice_expiring"
  | "lightning_wallet_refused"
  | "probe_not_delivered"
  | "missing_input"
  | "over_cap"
  | "price_mismatch"
  | "network_avoided"
  | "host_not_allowed"
  | "not_approved"
  | "facilitator_incompatible"
  | "payto_account_missing"
  | "offer_changed"
  | "wallet_delegated";

/** The user asked to pay with Lightning (asset BTC, or network lightning). */
export function wantsLightning(input: HttpRequestInput): boolean {
  return input.asset?.toUpperCase() === "BTC" || input.network === "lightning";
}

function buildInit(input: HttpRequestInput, extraHeaders: Record<string, string> = {}): RequestInit {
  const method = (input.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = { ...(input.headers ?? {}), ...extraHeaders };
  let body: string | undefined;
  if (input.body !== undefined && input.body !== null && method !== "GET" && method !== "HEAD") {
    if (typeof input.body === "string") {
      body = input.body;
    } else {
      body = JSON.stringify(input.body);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
  }
  return { method, headers, body, redirect: "follow" };
}

interface BodyOut {
  contentType: string;
  body: string;
  truncated: boolean;
  encoding: "text" | "base64";
  body_sha256: string;
  bytes: Uint8Array;
}

function bodyFrom(bytes: Uint8Array, contentType: string): BodyOut {
  const textual = contentType === "" || /json|text|xml|javascript|html|csv|yaml|x-www-form-urlencoded/i.test(contentType);
  const s = textual ? Buffer.from(bytes).toString("utf8") : Buffer.from(bytes).toString("base64");
  return {
    contentType,
    body: s.length > MAX_BODY_CHARS ? s.slice(0, MAX_BODY_CHARS) : s,
    truncated: s.length > MAX_BODY_CHARS,
    encoding: textual ? "text" : "base64",
    body_sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes,
  };
}

/** The seller's stated reason for refusing a payment: the PAYMENT-REQUIRED error, or the JSON body's error / invalidReason / reason. */
export function refusalReason(getHeader: (name: string) => string | null | undefined, bodyText: string): string {
  const fromPr = parsePaymentRequired(getHeader, bodyText)?.error;
  if (typeof fromPr === "string" && fromPr) return fromPr.slice(0, 300);
  try {
    const j = JSON.parse(bodyText);
    for (const k of ["error", "invalidReason", "reason", "message"]) {
      if (typeof j?.[k] === "string" && j[k]) return j[k].slice(0, 300);
    }
  } catch {
    // not JSON
  }
  return "";
}

/**
 * Whether a refusal says the network itself is not accepted, e.g. "unsupported_network" or
 * "invalid_exact_evm_network_mismatch". Only these make a network avoided for 24 hours; a bad,
 * expired or unexplained payment (BlockhashNotFound, signature checks, no reason) does not.
 */
export function refusesNetwork(reason: string): boolean {
  return /unsupported[_ -]?network|network[_ -]?mismatch|invalid[_ -]?network|network[_ -]?not[_ -]?(supported|accepted|allowed)/i.test(reason);
}

/** Whether a refusal says settlement was attempted (it may have reached the chain), so the chain is still checked. */
export function refusedAtSettlement(reason: string): boolean {
  return /settle|transaction[_ -]?failed|time[d]?[_ -]?out|confirm/i.test(reason);
}

async function readBody(res: Response): Promise<BodyOut> {
  return bodyFrom(new Uint8Array(await res.arrayBuffer()), res.headers.get("content-type") ?? "");
}

const publicBody = ({ bytes: _b, ...rest }: BodyOut) => rest;

async function defaultLog(entry: Record<string, unknown>): Promise<void> {
  try {
    await fs.mkdir(configDir(), { recursive: true, mode: 0o700 });
    await fs.appendFile(paymentLogPath(), JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch {
    // logging must never break a payment response
  }
  process.stderr.write(`[x402-wallet-mcp] payment ${JSON.stringify(entry)}\n`);
}

/** Only real chain hashes get an explorer link (Nevermined credit burns return ids like "tid-..."). */
function isOnchainTx(network: string, tx: string): boolean {
  const family = chainInfo(network)?.family;
  if (family === "evm") return /^0x[0-9a-fA-F]{64}$/.test(tx);
  if (family === "solana") return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(tx);
  return false;
}

function headerTxOf(settle: Record<string, unknown> | undefined): string | null {
  const t = settle?.transaction ?? settle?.transactionHash;
  return typeof t === "string" && t ? t : null;
}

const bigintSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

export class X402Requester {
  private exactClient?: Promise<x402Client>;
  private readonly fetchImpl: typeof fetch;
  private readonly loadCfg: () => Promise<SpendConfig>;
  private readonly log: (entry: Record<string, unknown>) => Promise<void>;
  private readonly wellKnownCache = new Map<string, Promise<WellKnown | null>>();

  constructor(private readonly deps: Deps) {
    this.fetchImpl = deps.fetch ?? fetch;
    this.loadCfg = deps.loadConfig ?? loadConfig;
    this.log = deps.log ?? defaultLog;
  }

  selectionContext(
    cfg: SpendConfig,
    avoidNetworks: string[] = [],
    avoidFeePayers: Record<string, string> = {},
    policy?: { networkRank?: (r: Requirement) => number; networks?: string[]; asset?: string; nearIntents?: boolean },
  ): SelectionContext {
    // With NWC, the local server pays Lightning itself.
    const chains = [...(this.deps.provider?.chains() ?? []), ...(this.deps.nwc ? [LNBTC] : [])];
    return {
      lightningAuto: !!this.deps.nwc,
      nearIntents: policy?.nearIntents,
      networkRank: policy?.networkRank,
      avoidFeePayers,
      asset: policy?.asset,
      priority: schemePriority(),
      walletChains: policy?.networks ? chains.filter((c) => policy.networks!.includes(c)) : chains,
      preferNetworks: this.deps.provider?.preferredChains?.() ?? [],
      mode: cfg.network,
      nevermined: neverminedConfigured(),
      neverminedEnv: neverminedEnvironment(),
      avoidNetworks,
    };
  }

  /**
   * How a browser-wallet payment picks among a seller's networks (the user's explicit `network` wins):
   *   0  a network this seller was paid on successfully (built-in list or remembered), or a Solana facilitator
   *      that settled a remembered payment
   *   1  Solana through a facilitator known to settle Phantom-signed payments (PayAI, ...)
   *   2  Base (a plain wallet's EIP-3009 authorization has gone through for every seller so far)
   *   3  Solana through a facilitator not seen yet
   * A seller's network that keeps failing (SELLER_NETWORK_AVOID) is not used. Key-holding wallets keep the price order.
   */
  async networkPolicy(host: string, input?: HttpRequestInput) {
    const networks = input?.network ? NETWORK_NAMES[input.network] : undefined;
    const asset = input?.asset ?? (input?.network === "lightning" ? "BTC" : undefined);
    const avoid = sellerNetworkAvoid(host);
    if (this.deps.provider?.id !== "browser") return { networks, asset, avoidFamily: undefined, networkRank: undefined };
    const learned = await this.successes();
    const h = host.toLowerCase().replace(/^www\./, "");
    const sameHost = (x: string) => {
      const l = x.toLowerCase().replace(/^www\./, "");
      return h === l || h.endsWith("." + l) || l.endsWith("." + h);
    };
    const verified = verifiedFamily(host);
    const networkRank = (r: Requirement): number => {
      const fam = chainInfo(r.network)?.family;
      const feePayer = typeof r.extra?.feePayer === "string" ? r.extra.feePayer : undefined;
      if (learned.some((s) => sameHost(s.host) && s.network === r.network)) return 0;
      const nn = networkName(r.network);
      if (nn && nn !== "lightning" && nn !== "arbitrum" && verified.has(nn)) return 0;
      if (fam === "solana" && feePayer && learned.some((s) => s.feePayer === feePayer)) return 0;
      if (fam === "solana" && feePayer && KNOWN_GOOD_FEE_PAYERS[feePayer]) return 1;
      if (fam === "evm") return 2;
      return 3;
    };
    return { networks, asset, avoidFamily: avoid?.family, networkRank, nearIntents: input?.network === "arbitrum" };
  }

  /** Successful payments remembered in the last 30 days. */
  private async successes(): Promise<SuccessRecord[]> {
    const all = this.deps.successRecords ? await this.deps.successRecords.read() : await readSuccesses(this.deps.successFile ?? successesPath());
    const now = Date.now();
    return all.filter((s) => now - Date.parse(s.ts) < SUCCESS_TTL_MS);
  }

  /** Networks of `accepts` to leave out for this seller (a network that keeps failing for it). */
  private sellerAvoided(accepts: Requirement[], avoidFamily?: "evm" | "solana"): string[] {
    return avoidFamily ? accepts.filter((r) => chainInfo(r.network)?.family === avoidFamily).map((r) => r.network) : [];
  }

  /**
   * Solana facilitators to avoid (fee payer → why): only when a browser wallet signs (it rewrites the
   * transaction), and not when the caller asked to pay through them anyway. The built-in list plus
   * facilitators that refused a wallet-rewritten payment in the last 7 days.
   */
  async feePayersToAvoid(input?: HttpRequestInput): Promise<Record<string, string>> {
    if (this.deps.provider?.id !== "browser" || input?.allowIncompatibleFacilitator) return {};
    const learned = this.deps.feePayerRefusals
      ? await this.deps.feePayerRefusals.read()
      : await readFeePayerRefusals(this.deps.feePayerRefusalsFile ?? feePayerRefusalsPath());
    const out: Record<string, string> = { ...WALLET_INCOMPATIBLE_FEE_PAYERS };
    for (const r of activeFeePayerRefusals(learned)) {
      out[r.feePayer] ??= `refused a wallet-signed payment with ${r.reason} (${r.ts.slice(0, 10)}${r.host ? `, ${r.host}` : ""})`;
    }
    return out;
  }

  /** For a Solana option: whether payTo has the account that receives the token. Other networks: null. */
  async payToAccount(r: Requirement): Promise<PayToAccount | null> {
    if (r.scheme !== "exact" || chainInfo(r.network)?.family !== "solana" || !r.payTo || !r.asset) return null;
    return (this.deps.checkPayTo ?? ((n, p, m) => checkPayToAccount(n, p, m)))(r.network, r.payTo, r.asset);
  }

  /**
   * Picks the option to pay like selectRequirement, but skips a Solana option whose payTo cannot receive
   * the token: another option the seller offers (such as Base) is chosen instead. `skipped` is the first
   * option skipped that way, with its account check.
   */
  async choose(accepts: Requirement[], ctx: SelectionContext) {
    const evaluated = evaluate(accepts, ctx);
    const excluded = new Set<Requirement>();
    let skipped: { requirement: Requirement; account: PayToAccount } | undefined;
    for (;;) {
      const selected = selectRequirement(accepts.filter((a) => !excluded.has(a)), ctx);
      if (!selected) return { selected: undefined, evaluated, account: null, skipped };
      const account = await this.payToAccount(selected);
      if (account?.exists !== false) return { selected, evaluated, account, skipped };
      skipped ??= { requirement: selected, account };
      excluded.add(selected);
    }
  }

  /**
   * An EVM wallet with an EIP-7702 delegation (code 0xef0100 + delegate) has every EIP-3009 signature checked
   * through the delegate's isValidSignature, which refuses the wallet's plain signature: USDC and the
   * facilitators then reject the payment. Returns the delegate when the wallet that will sign is delegated.
   */
  async delegationOf(selected: Requirement): Promise<{ delegate?: string; payer?: string; unknown?: string } | null> {
    // A NEAR Intents payment is a plain transaction, not a signature checked by USDC.
    if (this.deps.provider?.id !== "browser" || chainInfo(selected.network)?.family !== "evm" || isNearIntents(selected)) return null;
    let payer: string;
    try {
      payer = await this.deps.provider.address(selected.network);
    } catch {
      return null; // chosen on the approval page; checked again there
    }
    const read = this.deps.walletCode ?? (async (network: string, address: string) => {
      try {
        return (await rpcCall<string>(network, "eth_getCode", [address, "latest"], { attempts: 1, timeoutMs: 8000 })).result;
      } catch {
        return null;
      }
    });
    const code = await read(selected.network, payer);
    if (code === null) return { payer, unknown: "could not read the wallet's code (RPC unavailable)" };
    if (/^0xef0100[0-9a-f]{40}$/i.test(code)) return { payer, delegate: "0x" + code.slice(8) };
    if (code !== "0x" && code !== "") return { payer, unknown: "the wallet has contract code; whether it can sign this payment is not known" };
    return null;
  }

  /** Whether an amount fits the per-payment and 24-hour limits; throws SpendLimitError when not. */
  checkAmount(cfg: SpendConfig, micros: bigint, currency: Currency): void {
    this.deps.guard.checkAmount(cfg, micros, currency);
  }

  /** Sends the request once with payment headers and returns the answer as it came (NEAR Intents' quote and transfer). */
  async exchange(input: HttpRequestInput, headers: Record<string, string>, timeoutMs: number) {
    const res = await this.fetchImpl(input.url, { ...buildInit(input, headers), signal: AbortSignal.timeout(timeoutMs) });
    const getHeader = (n: string) => res.headers.get(n);
    const body = await readBody(res);
    const text = body.encoding === "text" ? body.body : undefined;
    return { status: res.status, body: publicBody(body), paymentRequired: parsePaymentRequired(getHeader, text), receipt: parseSettleResponse(getHeader) };
  }

  /** Fetches the URL without paying and returns the parsed 402 (if any). */
  async probe(input: HttpRequestInput): Promise<{
    status: number;
    paymentRequired?: ParsedPaymentRequired;
    mpp: boolean;
    response: Response;
    bodyText?: string;
  }> {
    const once = async (extra: Record<string, string> = {}) => {
      const res = await this.fetchImpl(input.url, buildInit(input, extra));
      if (res.status !== 402) return { status: res.status, mpp: false, response: res };
      const bodyText = await res.text();
      const getHeader = (n: string) => res.headers.get(n);
      return { status: 402, paymentRequired: parsePaymentRequired(getHeader, bodyText), mpp: isMppChallenge(getHeader), response: res, bodyText };
    };
    const first = await once();
    // Some sellers (BitTuitive) return the L402 challenge only to a client that says it speaks L402
    // (`Authorization: L402`, per their docs); a plain request gets their x402 (USDC) 402. Others answer a bare
    // `Authorization: L402` with 401, as the L402 specification asks, so it is sent only on a second request: when the
    // user asked to pay with Lightning, the first 402 offered no Lightning option, and the request has no
    // Authorization header of its own.
    const hasLightning = (p?: ParsedPaymentRequired) => !!p?.accepts.some((a) => chainInfo(a.network)?.family === "lightning");
    if (
      first.status === 402 &&
      wantsLightning(input) &&
      !hasLightning(first.paymentRequired) &&
      !Object.keys(input.headers ?? {}).some((h) => h.toLowerCase() === "authorization")
    ) {
      const second = await once({ authorization: "L402" });
      if (second.status === 402 && hasLightning(second.paymentRequired)) return second;
    }
    return first;
  }

  // ------------------------------------------------------------------ shared checks (steps 2, 4, 5, 6)

  private async probeLookup(cfg: SpendConfig, url: string): Promise<ProbeLookup | null> {
    if (cfg.probeMode === "off") return null;
    return this.deps.probe ? this.deps.probe(url) : lookupProbe(url, this.fetchImpl);
  }

  private async bazaarPrice(url: string, network: string): Promise<string | null> {
    if (this.deps.bazaarPrice) return this.deps.bazaarPrice(url, network);
    try {
      return await bazaarListedAmount(url, network, this.fetchImpl);
    } catch {
      return null;
    }
  }

  /** The seller's Delivery Receipt keys, or null if it does not publish them. Cached per origin. */
  private wellKnown(url: string): Promise<WellKnown | null> {
    const origin = new URL(url).origin;
    let p = this.wellKnownCache.get(origin);
    if (!p) {
      p = (async () => {
        try {
          const r = await this.fetchImpl(origin + WELL_KNOWN_PATH, { signal: AbortSignal.timeout(5000) });
          if (!r.ok) return null;
          return parseWellKnown(await r.json());
        } catch {
          return null;
        }
      })();
      this.wellKnownCache.set(origin, p);
    }
    return p;
  }

  private async refusalsFor(host: string, probe: ProbeLookup | null) {
    const all = this.deps.netFailures ? await this.deps.netFailures.read(host) : await readNetFailures(this.deps.netFailuresFile ?? netFailuresPath());
    const lastPaid = probe?.status === "scored" ? (probe.last_paid?.ts ?? null) : null;
    return activeRefusals(all, host, lastPaid);
  }

  private priceCheck(listed: string | null, selected: Requirement) {
    if (selected.scheme !== "exact") return { listed: null, offered: selected.amount ?? null, matches: null, note: "not an exact-scheme price" };
    if (listed === null) return { listed: null, offered: selected.amount ?? null, matches: null, note: "not listed in the Bazaar" };
    return { listed, offered: selected.amount ?? null, matches: listed === selected.amount };
  }

  // ------------------------------------------------------------------ check_payment_requirements

  /** check_payment_requirements: price list + which option would be paid. Never pays. */
  async checkRequirements(input: HttpRequestInput) {
    const cfg = await this.loadCfg();
    const probe = await this.probe(input);
    if (probe.status !== 402) {
      return { url: input.url, status: probe.status, paymentRequired: false, note: "The endpoint did not ask for payment (no HTTP 402)." };
    }
    if (!probe.paymentRequired) {
      return {
        url: input.url,
        status: 402,
        paymentRequired: true,
        parseable: false,
        note: probe.mpp
          ? "The endpoint uses MPP (WWW-Authenticate: Payment), which this server does not pay."
          : "Got HTTP 402 but no x402 PaymentRequired (header or JSON body) could be parsed.",
        body: probe.bodyText?.slice(0, 2000),
      };
    }
    const pr = probe.paymentRequired;
    const policy = await this.networkPolicy(probeHost(input.url) ?? new URL(input.url).hostname, input);
    const ctx = this.selectionContext(cfg, this.sellerAvoided(pr.accepts, policy.avoidFamily), await this.feePayersToAvoid(input), policy);
    const evaluated = evaluate(pr.accepts, ctx);
    let selected = selectRequirement(pr.accepts, ctx);
    // Lightning (L402 or x402 lnbtc) is paid only when the user asks for it: when it is the only payable option, show
    // what would be paid then, and say so.
    let lightningNote: string | undefined;
    if (!selected && !ctx.asset && pr.accepts.some((a) => chainInfo(a.network)?.family === "lightning")) {
      selected = selectRequirement(pr.accepts, { ...ctx, asset: "BTC" });
      if (selected) lightningNote = "Paid only when the user asks to pay with Lightning (asset BTC); otherwise this seller is not paid.";
    }
    let withinLimits: boolean | undefined;
    let limitReason: string | undefined;
    if (selected?.priceMicros !== undefined) {
      try {
        this.deps.guard.checkHost(cfg, input.url);
        this.deps.guard.checkAmount(cfg, selected.priceMicros, selected.currency);
        withinLimits = true;
      } catch (err) {
        withinLimits = false;
        limitReason = (err as Error).message;
      }
    }
    return {
      url: input.url,
      status: 402,
      paymentRequired: true,
      protocol: pr.protocol ?? "x402",
      ...(pr.protocol === "l402" ? {} : { x402Version: pr.x402Version }),
      resource: pr.resource,
      error: pr.error,
      accepts: evaluated.map((c) => ({ ...describeRequirement(c.requirement), payable: c.usable, reason: c.reason })),
      wouldPay: selected ? describeRequirement(selected) : null,
      ...(lightningNote ? { wouldPayNote: lightningNote } : {}),
      withinLimits,
      limitReason,
      walletProvider: this.deps.provider?.id ?? "none",
      limits: this.deps.guard.summary(cfg),
    };
  }

  // ------------------------------------------------------------------ check_seller (steps 2-6, never pays)

  async checkSeller(input: HttpRequestInput) {
    const cfg = await this.loadCfg();
    const host = probeHost(input.url) ?? new URL(input.url).hostname;
    const probe = await this.probeLookup(cfg, input.url);
    const [first, wk] = await Promise.all([this.probe(input), this.wellKnown(input.url)]);
    const refusals = await this.refusalsFor(host, probe);
    const out: Record<string, unknown> = {
      url: input.url,
      host,
      probe: probe ? (probe.status === "scored" ? probe : probeSummary(probe)) : "off",
      probe_would_block: cfg.probeMode === "block" && probe?.status === "scored" && probe.verdict === "not_delivered",
      delivery_receipt: wk ? { supported: true, keys: wk.keys.length, refetch_window_s: wk.refetch_window_s } : { supported: false },
      refusals: refusals.map((r) => ({ network: r.network, at: r.ts, reason: r.reason })),
      http_status: first.status,
    };
    if (first.status !== 402) return { ...out, payment_required: false };
    if (!first.paymentRequired) {
      return { ...out, payment_required: true, parseable: false, mpp: first.mpp, body: first.bodyText?.slice(0, 2000) };
    }
    const pr = first.paymentRequired;
    const input_check = checkInput(pr.raw, input);
    const avoidFeePayers = await this.feePayersToAvoid(input);
    const policy = await this.networkPolicy(host, input);
    const ctx = this.selectionContext(cfg, [...refusals.map((r) => r.network), ...this.sellerAvoided(pr.accepts, policy.avoidFamily)], avoidFeePayers, policy);
    // The same checks request_x402_payment makes before a link: facilitator compatibility, payTo's receiving
    // account (a Solana option that cannot receive is skipped for another one) and the paying wallet's delegation.
    const { selected, evaluated, account: payto_account, skipped } = await this.choose(pr.accepts, ctx);
    const byFacilitator = evaluated.filter((c) => c.avoidedBy === "facilitator");
    let would_block: Record<string, unknown> | null = null;
    if (!selected && skipped) {
      const s = skipped.requirement;
      would_block = {
        blocked_reason: "payto_account_missing",
        detail: payToAccountMissingDetail({ payTo: s.payTo!, ata: skipped.account.ata, asset: s.asset, network: s.network }),
      };
    } else if (!selected && byFacilitator.length) {
      const avoided = byFacilitator.map((c) => ({ feePayer: c.feePayer!, network: c.requirement.network, why: avoidFeePayers[c.feePayer!] }));
      would_block = { blocked_reason: "facilitator_incompatible", facilitators: avoided, detail: facilitatorIncompatibleDetail(avoided) };
    }
    const delegation = selected ? await this.delegationOf(selected) : null;
    if (!would_block && delegation?.delegate) {
      would_block = {
        blocked_reason: "wallet_delegated",
        detail: walletDelegatedDetail({ payer: delegation.payer!, delegate: delegation.delegate, network: selected!.network }),
      };
    }
    const prices = await Promise.all(
      pr.accepts.filter((a) => a.scheme === "exact").map(async (a) => ({
        network: a.network,
        ...this.priceCheck(await this.bazaarPrice(input.url, a.network), a),
      })),
    );
    let within_limits: boolean | null = null;
    let limit_reason: string | null = null;
    if (selected?.priceMicros !== undefined) {
      try {
        this.deps.guard.checkHost(cfg, input.url);
        this.deps.guard.checkAmount(cfg, selected.priceMicros, selected.currency);
        within_limits = true;
      } catch (err) {
        within_limits = false;
        limit_reason = (err as Error).message;
      }
    }
    return {
      ...out,
      payment_required: true,
      accepts: evaluated.map((c) => ({ ...describeRequirement(c.requirement), payable: c.usable, reason: c.reason })),
      input: { ok: input_check.ok, missing: input_check.missing, unset_examples: input_check.unsetExamples, declared_in: input_check.declared.source },
      bazaar_price: prices,
      would_pay: selected ? describeRequirement(selected) : null,
      facilitators_avoided: byFacilitator.map((c) => ({ network: c.requirement.network, feePayer: c.feePayer, reason: c.reason })),
      payto_account,
      payto_account_skipped: skipped ? { network: skipped.requirement.network, payTo: skipped.requirement.payTo, ...skipped.account } : null,
      would_block,
      within_limits,
      limit_reason,
    };
  }

  // ------------------------------------------------------------------ signing

  private async exactPayment(paymentRequired: Record<string, unknown>): Promise<ExactPayment> {
    if (this.deps.createExactPayment) return this.deps.createExactPayment(paymentRequired);
    if (!this.deps.provider) throw new PaymentError("No wallet configured (WALLET_PROVIDER=none).");
    this.exactClient ??= buildX402Client(this.deps.provider);
    this.exactClient.catch(() => (this.exactClient = undefined));
    const client = await this.exactClient;
    const payload = await client.createPaymentPayload(paymentRequired as unknown as PaymentRequired);
    return { headers: new x402HTTPClient(client).encodePaymentSignatureHeader(payload), payload: payload as Record<string, any> };
  }

  private blocked(input: HttpRequestInput, reason: BlockedReason, message: string, extra: Record<string, unknown> = {}) {
    return {
      url: input.url,
      status: "blocked" as BuyStatus,
      blocked_reason: reason,
      message,
      paid: false,
      body: null,
      tx: null,
      settlement: null,
      header_tx_matched: null,
      body_sha256: null,
      receipt: null,
      ...extra,
    };
  }

  // ------------------------------------------------------------------ make_x402_request

  /**
   * make_x402_request. Stops before signing on any blocking condition; after paying, decides
   * whether money moved from the chain (the seller's settlement header is only a hint).
   */
  /**
   * make_x402_request: prepare (checks), sign, pay. Stops before signing on any blocking
   * condition; after paying, decides whether money moved from the chain.
   */
  async request(input: HttpRequestInput) {
    const prep = await this.prepare(input);
    if (prep.kind === "result") return prep.result;
    const { cfg, selected, probeOut, warnings } = prep;
    if (selected.scheme === NVM_SCHEME) return this.payNevermined(input, cfg, selected, probeOut, warnings);
    if (chainInfo(selected.network)?.family === "lightning") return this.payLightningNwc(prep);
    let payment: ExactPayment;
    try {
      await this.deps.provider?.beforeSign?.({ url: input.url, network: selected.network, amount: selected.amount, payTo: selected.payTo });
      payment = await this.exactPayment({ ...prep.rawPaymentRequired, accepts: [selected.raw] });
    } catch (err) {
      if ((err as Error).name === "ApprovalError") return this.blocked(input, "not_approved", (err as Error).message, { probe: probeOut });
      throw err;
    }
    return this.payPrepared(prep, payment);
  }

  /**
   * Steps 1-6: every check before signing. Returns either a final result (blocked, or the
   * endpoint did not ask for payment) or the selected payment option, ready to sign.
   */
  async prepare(input: HttpRequestInput): Promise<{ kind: "result"; result: any } | Prepared> {
    const done = (result: any) => ({ kind: "result" as const, result });
    // 1. config, allowed hosts
    const cfg = await this.loadCfg();
    const host = probeHost(input.url) ?? new URL(input.url).hostname;
    try {
      this.deps.guard.checkHost(cfg, input.url);
    } catch (err) {
      return done(this.blocked(input, "host_not_allowed", (err as Error).message));
    }

    // 2. Seller Probe
    const probe = await this.probeLookup(cfg, input.url);
    const probeOut = probe ? probeSummary(probe) : "off";
    const warnings: string[] = [];
    if (probe?.status === "scored" && probe.verdict === "not_delivered") {
      const msg = `Seller Probe's latest paid purchase from ${host} was paid but not delivered (${probe.last_paid?.ts ?? "date unknown"}).`;
      if (cfg.probeMode === "block") return done(this.blocked(input, "probe_not_delivered", `${msg} Payment was not made.`, { probe: probeOut }));
      warnings.push(msg);
    }

    // 3. request, expect 402
    const first = await this.probe(input);
    if (first.status !== 402) {
      const body = await readBody(first.response);
      return done({
        url: input.url,
        status: (first.response.ok ? "fulfilled" : "rejected_by_seller") as BuyStatus,
        http_status: first.status,
        paid: false,
        body: body.body,
        content_type: body.contentType,
        encoding: body.encoding,
        truncated: body.truncated,
        tx: null,
        settlement: null,
        header_tx_matched: null,
        body_sha256: body.body_sha256,
        receipt: null,
        probe: probeOut,
        warnings: warnings.length ? warnings : undefined,
        note: "The endpoint did not ask for payment (no HTTP 402); nothing was paid.",
      });
    }
    if (!first.paymentRequired) {
      throw new PaymentError(
        first.mpp
          ? "The endpoint uses MPP (WWW-Authenticate: Payment), which this server does not pay."
          : "Got HTTP 402 but could not parse x402 payment requirements.",
        { body: first.bodyText?.slice(0, 2000) },
      );
    }
    const pr = first.paymentRequired;

    // 4. required input
    const inputCheck = checkInput(pr.raw, input);
    if (inputCheck.unsetExamples.length) {
      warnings.push(
        `The 402 shows example input this request does not set (${inputCheck.unsetExamples.join(", ")}); it is not marked required, so the payment was not stopped.`,
      );
    }
    if (!inputCheck.ok) {
      return done(this.blocked(input, "missing_input", `The 402 declares input this request does not carry: ${inputCheck.missing.join("; ")}. Payment was not made.`, {
        missing: inputCheck.missing,
        probe: probeOut,
      }));
    }

    // 6 (selection). (host, network) refusals: never pick a network refused recently.
    const refusals = await this.refusalsFor(host, probe);
    const avoidFeePayers = await this.feePayersToAvoid(input);
    const policy = await this.networkPolicy(host, input);
    const ctx = this.selectionContext(cfg, [...refusals.map((r) => r.network), ...this.sellerAvoided(pr.accepts, policy.avoidFamily)], avoidFeePayers, policy);
    const { selected, evaluated, account, skipped } = await this.choose(pr.accepts, ctx);
    if (!selected) {
      const byFacilitator = evaluated.filter((c) => c.avoidedBy === "facilitator");
      if (skipped) {
        const s = skipped.requirement;
        return done(this.blocked(input, "payto_account_missing", `The seller's address ${s.payTo} has no account to receive this token on ${s.network}. Payment was not made.`, {
          payto_account: skipped.account,
          detail: payToAccountMissingDetail({ payTo: s.payTo!, ata: skipped.account.ata, asset: s.asset, network: s.network }),
          probe: probeOut,
        }));
      }
      if (byFacilitator.length) {
        const avoided = byFacilitator.map((c) => ({ feePayer: c.feePayer!, network: c.requirement.network, why: avoidFeePayers[c.feePayer!] }));
        return done(this.blocked(input, "facilitator_incompatible", "Every option this seller offers settles through a facilitator that refuses transactions signed in Phantom. Payment was not made.", {
          facilitators: avoided,
          detail: facilitatorIncompatibleDetail(avoided),
          probe: probeOut,
        }));
      }
      if (evaluated.some((c) => c.avoided)) {
        return done(this.blocked(input, "network_avoided", "Every payable network for this seller refused a payment recently. Payment was not made.", {
          refusals: refusals.map((r) => ({ network: r.network, at: r.ts })),
          detail: networkAvoidedDetail(refusals.map((r) => r.network)),
          probe: probeOut,
        }));
      }
      // A Lightning seller, asked to pay in BTC, on a server with no way to pay Lightning (the local server without NWC).
      const lightningOffered = evaluated.some((c) => chainInfo(c.requirement.network)?.family === "lightning");
      // Asked to pay with Lightning, and the URL returned no Lightning invoice (even to `Authorization: L402`).
      if (!lightningOffered && wantsLightning(input)) {
        const offered = [...new Set(pr.accepts.map((a) => `${a.assetInfo?.symbol ?? a.asset ?? "?"} on ${chainInfo(a.network)?.name ?? a.network}`))].join(", ");
        return done(
          this.blocked(input, "lightning_not_offered", `This URL did not return a Lightning invoice (it returned: ${offered || "nothing payable"}). Payment was not made.`, {
            offered,
            detail: `This URL did not return a Lightning invoice; it returned ${offered || "nothing payable"}. Nothing was paid. Pay in another asset it takes, or use the seller's Lightning URL if it has one.`,
            detail_ja: `このURLはLightningの請求を返しませんでした（返したのは ${offered || "払える選択肢なし"}）。何も決済していません。ほかの資産で払うか、sellerにLightning用のURLがあればそちらを使ってください。`,
            probe: probeOut,
          }),
        );
      }
      const canPayLightning = this.deps.provider?.chains().includes(LNBTC) || !!this.deps.nwc;
      if (lightningOffered && !canPayLightning && ctx.asset?.toUpperCase() === "BTC") {
        return done(this.blocked(input, "lightning_needs_nwc", "Paying with Lightning needs NWC_CONNECTION_STRING (a Nostr Wallet Connect connection to your Lightning wallet). Payment was not made.", { probe: probeOut }));
      }
      throw new PaymentError("None of the payment options offered by the endpoint can be paid by this wallet.", {
        accepts: evaluated.map((c) => ({ ...describeRequirement(c.requirement), reason: c.reason })),
      });
    }

    // 5. amount: limits and the Bazaar listing
    let priceCheck: Record<string, unknown> | undefined;
    if (selected.scheme !== NVM_SCHEME) {
      if (selected.priceMicros === undefined) {
        return done(this.blocked(input, "over_cap", "The price is not in an asset this server pays; refusing to pay.", { probe: probeOut }));
      }
      try {
        this.deps.guard.checkAmount(cfg, selected.priceMicros, selected.currency);
      } catch (err) {
        return done(this.blocked(input, "over_cap", (err as Error).message, { code: (err as SpendLimitError).code, probe: probeOut }));
      }
      if (cfg.priceMismatch !== "off") {
        priceCheck = this.priceCheck(await this.bazaarPrice(input.url, selected.network), selected);
        if (priceCheck.matches === false) {
          const msg = `The 402 asks ${selected.amount} but the Bazaar lists ${priceCheck.listed} (atomic ${selected.assetInfo?.symbol ?? "units"} on ${selected.network}).`;
          if (cfg.priceMismatch === "block") return done(this.blocked(input, "price_mismatch", `${msg} Payment was not made.`, { price_check: priceCheck, probe: probeOut }));
          warnings.push(msg);
        }
      }
    }

    // Solana: the seller's receiving token account must exist, or the transfer fails (choose() skipped such options).
    if (skipped) {
      warnings.push(`The seller's ${skipped.requirement.network} address cannot receive the token (no receiving account), so this is paid on ${selected.network} instead.`);
    }
    if (account?.exists === null) warnings.push(`Could not confirm that the seller's address has an account to receive the token (${account.error ?? "RPC unavailable"}).`);

    // Lightning: every check the lnbtc specification asks of a client before paying (invoice signature and signer,
    // currency, amount, expiry, and the request binding recomputed from this exact request).
    let lightning: Prepared["lightning"];
    if (chainInfo(selected.network)?.family === "lightning") {
      try {
        const init = buildInit(input);
        const c = selected.scheme === L402_SCHEME ? checkL402Requirement(selected) : checkLnbtcRequirement(
          { ...(selected.raw as any), extra: selected.extra },
          {
            method: String(init.method),
            url: input.url,
            body: init.body ? Buffer.from(String(init.body), "utf8") : new Uint8Array(),
            headers: (init.headers ?? {}) as Record<string, string>,
          },
          { resourceUrl: typeof (pr.resource as { url?: unknown } | undefined)?.url === "string" ? String(pr.resource!.url) : undefined },
        );
        lightning = { invoice: c.invoice, paymentHash: c.decoded.paymentHash, amountMsat: c.amountMsat.toString(), expiresAt: c.expiresAt };
      } catch (err) {
        if (!(err instanceof LnbtcError)) throw err;
        return done(
          this.blocked(input, "lightning_invoice_invalid", `The seller's Lightning invoice failed a check before paying (${err.reason}): ${err.message}. Payment was not made.`, {
            check: err.reason,
            probe: probeOut,
          }),
        );
      }
    }

    // EVM: a wallet with an EIP-7702 delegation cannot sign this payment.
    const delegation = await this.delegationOf(selected);
    if (delegation?.delegate) {
      return done(this.blocked(input, "wallet_delegated", `The paying wallet ${delegation.payer} has an EIP-7702 delegation, so its signature for this payment would be rejected. Payment was not made.`, {
        delegate: delegation.delegate,
        detail: walletDelegatedDetail({ payer: delegation.payer!, delegate: delegation.delegate, network: selected.network }),
        probe: probeOut,
      }));
    }
    if (delegation?.unknown) warnings.push(`Could not confirm the paying wallet can sign this payment: ${delegation.unknown}.`);

    // A 402 that leaves out x402Version (paylog.dev's PAYMENT-REQUIRED header) keeps the version it was read as
    // (header: v2, body: v1): the payment client needs it stated.
    const rawPaymentRequired = { ...pr.raw, x402Version: pr.x402Version };
    return { kind: "ready", input, cfg, host, rawPaymentRequired, selected, probeOut, warnings, priceCheck, ...(lightning ? { lightning } : {}) };
  }

  /** Steps 7-10 for a signed exact-scheme payment: send it, then let the chain decide whether money moved. */
  /**
   * Lightning on the local server: the invoice that passed every check in prepare() is paid through the user's NWC
   * wallet, its preimage is checked against the payment hash, then the request is sent again with the proof (L402 or
   * x402 lnbtc). The spend is reserved before paying, released only when the wallet says it did not pay.
   */
  private async payLightningNwc(prep: Prepared) {
    const { input, cfg, selected, probeOut } = prep;
    const nwc = this.deps.nwc;
    if (!nwc) {
      return this.blocked(input, "lightning_needs_nwc", "Paying with Lightning needs NWC_CONNECTION_STRING (a Nostr Wallet Connect connection to your Lightning wallet). Payment was not made.", { probe: probeOut });
    }
    const ln = prep.lightning;
    if (!ln || !(BigInt(ln.amountMsat) > 0n)) {
      return this.blocked(input, "lightning_invoice_invalid", "The seller's Lightning invoice has no amount. Payment was not made.", { probe: probeOut });
    }
    if (ln.expiresAt - Math.floor(Date.now() / 1000) < 60) {
      return this.blocked(input, "lightning_invoice_expiring", "The seller's Lightning invoice expires within 60 seconds. Payment was not made; try again for a fresh invoice.", { probe: probeOut });
    }
    const protocol = selected.scheme === L402_SCHEME ? "l402" : "lnbtc";
    const reserved = SpendGuard.charge(cfg, selected.priceMicros!, "SAT");
    this.deps.guard.record(reserved, "SAT");
    const lightningOut = (extra: Record<string, unknown> = {}) => ({ protocol, payment_hash: ln.paymentHash, ...extra });
    let preimage: string | null = null;
    let feesPaidMsat: bigint | undefined;
    let unknownReason: string | null = null;
    try {
      const paid = await nwc.payInvoice(ln.invoice);
      preimage = paid.preimage;
      feesPaidMsat = paid.feesPaidMsat;
    } catch (e) {
      if (e instanceof NwcRefusedError) {
        this.deps.guard.release(reserved, "SAT");
        return this.blocked(input, "lightning_wallet_refused", `The Lightning wallet refused the payment (${e.code}): ${e.message}. Nothing was paid.`, {
          probe: probeOut,
          nwc_error: e.code,
          lightning: lightningOut(),
        });
      }
      // Timed out or the connection dropped: it may have been paid. Never paid again; the wallet is asked once.
      unknownReason = `the wallet did not confirm the payment (${redact((e as Error).message ?? String(e))})`;
      preimage = await nwc.lookupPaid(ln.paymentHash);
    }
    const unknown = (message: string, extra: Record<string, unknown> = {}) => ({
      url: input.url,
      status: "unknown" as BuyStatus,
      paid: null,
      message,
      body: null,
      tx: null,
      settlement: "unknown",
      probe: probeOut,
      lightning: lightningOut(extra),
      warnings: ["The payment is counted against the limits until it is known. Lightning payments cannot be refunded; the payment hash identifies it in your wallet."],
    });
    if (!preimage) {
      return unknown(`Whether the Lightning invoice was paid is not known: ${unknownReason ?? "the wallet returned no preimage"}. It was not paid again and nothing was sent to the seller. Check payment_hash in your wallet.`);
    }
    if (!preimageMatches(preimage, ln.paymentHash)) {
      return unknown("The wallet says it paid, but its preimage does not match the invoice's payment hash, so nothing was sent to the seller. Check payment_hash in your wallet.", { problem: "preimage_mismatch" });
    }
    const payment = lightningPaymentHeaders(prep, preimage, ln.paymentHash);
    const result = await this.payPrepared(prep, payment, { reserved });
    const feeSats = feesPaidMsat === undefined ? null : Number(feesPaidMsat) / 1000;
    const out: Record<string, any> = { ...result, lightning: lightningOut({ fees_paid_sats: feeSats, ...(unknownReason ? { confirmed_by: "lookup_invoice" } : {}) }) };
    if (feeSats !== null && parseUsdToMicros(String(feeSats)) > parseUsdToMicros(cfg.perCallMaxFeeSats)) {
      out.warnings = [...(out.warnings ?? []), `The routing fee (${feeSats} sats) was above the fee allowance counted per payment (${cfg.perCallMaxFeeSats} sats).`];
    }
    return out;
  }

  async payPrepared(prep: Prepared, payment: ExactPayment, opts: { reserved?: bigint } = {}) {
    const { input, cfg, host, selected, probeOut, priceCheck } = prep;
    const warnings = [...prep.warnings];
    const started = Date.now();
    let payerKey: PayerKey | null = null;
    try {
      // Lightning has no payer address: the proof is the preimage, checked before the payment was sent.
      const payerAddress =
        this.deps.provider && chainInfo(selected.network)?.family !== "lightning" ? await this.deps.provider.address(selected.network) : "";
      payerKey = payerKeyOf(payment.payload, selected, payerAddress);
    } catch (err) {
      warnings.push(`Could not read the payer key from the signed payment (${(err as Error).message}); the chain cannot be checked.`);
    }
    const currency = selected.currency ?? "USD";
    // Lightning counts the routing fee allowance too (the wallet's actual fee is not known here).
    // Already reserved when the payment was made before this call (Lightning over NWC).
    const reserved = opts.reserved ?? SpendGuard.charge(cfg, selected.priceMicros!, currency);
    if (opts.reserved === undefined) this.deps.guard.record(reserved, currency);
    await this.log({
      time: new Date().toISOString(),
      kind: "attempt",
      url: input.url,
      provider: this.deps.provider?.id,
      network: selected.network,
      price: formatAssetAmount(selected.priceMicros!, selected.assetInfo ?? { symbol: "USDC" }),
      payTo: selected.payTo,
      payer_key: payerKey ? { type: payerKey.family === "evm" ? "authorization_nonce" : "payer_signature", value: payerKey.key } : null,
    });

    let res: Response;
    try {
      const init = buildInit(input, payment.headers);
      if (this.deps.sellerTimeoutMs) init.signal = AbortSignal.timeout(this.deps.sellerTimeoutMs);
      res = await this.fetchImpl(input.url, init);
    } catch (err) {
      // The signed payment may or may not have reached the seller; keep it counted, never re-send.
      throw new PaymentError(`Request failed after signing the payment: ${(err as Error).message}. It was not re-sent.`, {
        payer_key: payerKey?.key,
      });
    }

    // 8. response, then the chain decides whether money moved
    const getHeader = (n: string) => res.headers.get(n);
    const settle = parseSettleResponse(getHeader);
    const headerTx = headerTxOf(settle);
    const body = await readBody(res);
    const latency = Date.now() - started;
    // A 4xx with no transaction in the settlement header: the seller refused the payment before
    // settling it, so the result is returned at once instead of searching the chain. When the reason
    // says settlement was attempted (it may have landed), the chain is still checked.
    const reason = res.status === 200 ? "" : refusalReason(getHeader, body.encoding === "text" ? body.body : "");
    // Lightning is paid before the seller answers (the preimage proves it), so a 4xx is never "refused, nothing paid".
    const refusedOutright =
      chainInfo(selected.network)?.family !== "lightning" && res.status >= 400 && res.status < 500 && !headerTx && !refusedAtSettlement(reason);
    let chain: ChainResult;
    if (refusedOutright) {
      chain = { settlement: "not_found", tx: null, transferred: null, headerTxMatched: null };
      warnings.push(`The seller refused the payment (HTTP ${res.status}${reason ? `: ${reason}` : ""}) and returned no transaction, so it was not looked up on chain.`);
    } else if (payerKey) {
      chain = this.deps.findPayment
        ? await this.deps.findPayment(payerKey, headerTx)
        : await defaultFindPayment(payerKey, headerTx, this.deps.findOptions);
    } else {
      chain = { settlement: "unknown", tx: null, transferred: null, headerTxMatched: null };
    }

    // 9. classify; refetch once from Delivery Receipt sellers
    let status: BuyStatus;
    let finalBody = body;
    let finalHttp = res.status;
    let receiptHeader = getHeader(RECEIPT_HEADER);
    let refetched = false;
    let refetchResult: Record<string, unknown> | undefined;
    let detail: string | undefined;
    const wk = await this.wellKnown(input.url);
    const paymentId = payerKey ? (payerKey.family === "evm" ? payerKey.key : chain.tx) : null;

    if (res.status === 200) {
      status = "fulfilled";
      if (chain.settlement === "unknown") warnings.push("The seller delivered; whether the payment landed could not be confirmed on chain yet (every RPC failed).");
      if (chain.settlement === "not_found") {
        this.deps.guard.release(reserved, currency);
        warnings.push("The seller delivered but no transfer was found on chain (delivered without settlement); nothing was counted as spent.");
      }
    } else if (chain.settlement === "verified") {
      status = "not_delivered";
      const signMessage = this.deps.provider?.signMessage?.bind(this.deps.provider);
      if (cfg.retryWithReceipt && wk && paymentId && !signMessage) {
        warnings.push(
          "This wallet cannot sign the re-fetch proof the seller requires (Delivery Receipt 0.2.0), so the same payment was not re-sent.",
        );
      } else if (cfg.retryWithReceipt && wk && paymentId && signMessage) {
        refetched = true;
        // The seller binds the proof to the resource it advertised in the 402 (not the query string we sent).
        const advertised = (prep.rawPaymentRequired.resource as { url?: unknown } | undefined)?.url;
        const rr = await refetch({
          url: input.url,
          paymentHeaders: payment.headers,
          paymentId,
          wellKnown: wk,
          fetch: this.fetchImpl as any,
          resource: typeof advertised === "string" ? advertised : input.url,
          signProof: (message) => signMessage(selected.network, message, { url: input.url }),
        });
        if (rr.ok) {
          status = "recovered_by_retry";
          finalBody = bodyFrom(rr.body, "application/json");
          finalHttp = rr.status;
          receiptHeader = null;
          refetchResult = { ok: true, receipt: rr.receipt, verified: true };
        } else {
          refetchResult = { ok: false, reason: rr.reason, status: rr.status, detail: rr.detail };
        }
      } else if (!wk) {
        warnings.push("The seller does not publish Delivery Receipt keys, so the same payment was not re-sent.");
      if (chainInfo(selected.network)?.family === "lightning") {
        warnings.push("Lightning payments have no refund: the preimage is the proof of payment, to take up with the seller.");
      }
      }
    } else if (chain.settlement === "not_found") {
      status = "rejected_by_seller";
      this.deps.guard.release(reserved, currency);
      if (refusesNetwork(reason)) {
        const note = `HTTP ${res.status} after payment, no transfer: ${reason}`;
        if (this.deps.netFailures) await this.deps.netFailures.record(host, selected.network, note);
        else await recordNetFailure(host, selected.network, note, this.deps.netFailuresFile ?? netFailuresPath());
      }
      // A facilitator that refused the instructions a browser wallet added is avoided for 7 days.
      const feePayer = typeof selected.extra?.feePayer === "string" ? selected.extra.feePayer : undefined;
      let learned = false;
      if (feePayer && this.deps.provider?.id === "browser" && chainInfo(selected.network)?.family === "solana" && refusesWalletInstructions(reason)) {
        if (this.deps.feePayerRefusals) await this.deps.feePayerRefusals.record(feePayer, reason, host);
        else await recordFeePayerRefusal(feePayer, reason, host, this.deps.feePayerRefusalsFile ?? feePayerRefusalsPath());
        learned = true;
      }
      detail = refusalDetail({
        reason,
        httpStatus: res.status,
        settlement: refusedOutright ? "not_checked" : chain.settlement,
        network: selected.network,
        feePayer,
        learned,
      });
    } else {
      // Could not tell whether money moved (every RPC failed): never shown as paid. Not re-sent; counted against
      // the limits until the chain says otherwise, and checked again later.
      status = "unconfirmed";
      warnings.push(
        "The seller did not deliver, and whether the payment landed could not be confirmed on chain (every RPC failed). It is shown as " +
          "unconfirmed, not as paid; it was not re-sent, and it is checked again when the result is asked for.",
      );
    }

    // A browser-wallet payment that went through: this seller's network (and its Solana facilitator) is preferred next time.
    if ((status === "fulfilled" || status === "recovered_by_retry") && chain.settlement !== "not_found" && this.deps.provider?.id === "browser") {
      const rec: SuccessRecord = {
        ts: new Date().toISOString(),
        host,
        network: selected.network,
        ...(selected.assetInfo ? { asset: selected.assetInfo.symbol } : {}),
        ...(typeof selected.extra?.feePayer === "string" ? { feePayer: selected.extra.feePayer } : {}),
      };
      if (this.deps.successRecords) await this.deps.successRecords.record(rec);
      else await recordSuccess(rec, this.deps.successFile ?? successesPath());
    }

    // Receipt on a 200 first delivery
    let receipt: Record<string, unknown> | null = refetchResult?.receipt ? { ...refetchResult } : null;
    if (!receipt && finalHttp === 200 && wk) {
      const v = verifyReceipt({
        header: receiptHeader,
        body: finalBody.bytes,
        wellKnown: wk,
        expect: paymentId ? { payment_id: paymentId } : undefined,
      });
      receipt = v.ok ? { ok: true, receipt: v.receipt } : { ok: false, reason: v.reason, detail: v.detail };
    }
    if (refetchResult && !refetchResult.ok) receipt = { refetch: refetchResult };

    const txOut = chain.tx ? { network: selected.network, tx: chain.tx, explorer: isOnchainTx(selected.network, chain.tx) ? chainInfo(selected.network)?.explorerTx(chain.tx) : undefined } : null;
    await this.log({
      time: new Date().toISOString(),
      kind: "result",
      url: input.url,
      provider: this.deps.provider?.id,
      network: selected.network,
      priceUsd: formatMicros(reserved),
      http_status: res.status,
      status,
      settlement: refusedOutright ? "not_checked" : chain.settlement,
      refusal_reason: reason || undefined,
      transaction: chain.tx,
      header_tx: headerTx,
      header_tx_matched: chain.headerTxMatched,
      body_sha256: finalBody.body_sha256,
      refetched,
    });

    if (cfg.reportToProbe && (status === "not_delivered" || status === "recovered_by_retry")) {
      const rep: ProbeReport = {
        host,
        url: input.url,
        network: selected.network,
        amount: selected.amount ?? "",
        outcome: "not_delivered",
        http_status: res.status,
        latency_ms: latency,
        settled_header: !!settle,
        onchain_found: chain.settlement === "verified",
        receipt_ok: receipt ? receipt.ok === true : null,
        refetched,
        sdk: SDK_LABEL,
        ts: new Date().toISOString(),
      };
      await (this.deps.report ?? ((r) => reportToProbe(r, this.fetchImpl)))(rep);
    }

    // 10. result
    return JSON.parse(
      JSON.stringify(
        {
          url: input.url,
          status,
          http_status: finalHttp,
          // true only when the transfer was found on chain; null when it could not be checked.
          paid: chain.settlement === "verified" ? true : chain.settlement === "not_found" ? false : null,
          body: finalBody.body,
          content_type: finalBody.contentType,
          encoding: finalBody.encoding,
          truncated: finalBody.truncated,
          tx: txOut,
          settlement: refusedOutright ? "not_checked" : chain.settlement,
          refusal_reason: reason || undefined,
          detail,
          header_tx_matched: chain.headerTxMatched,
          body_sha256: finalBody.body_sha256,
          receipt,
          probe: probeOut,
          payment: {
            ...describeRequirement(selected),
            provider: this.deps.provider?.id,
            transferred: chain.transferred,
            transfer_mismatch: chain.mismatch,
            settlement_header: settle ?? null,
          },
          price_check: priceCheck,
          refetched,
          warnings: warnings.length ? warnings : undefined,
        },
        bigintSafe,
      ),
    );
  }

  /** nvm:erc4337 credits: paid through Nevermined; there is no USDC transfer of ours to look for. */
  private async payNevermined(input: HttpRequestInput, cfg: SpendConfig, selected: Requirement, probeOut: unknown, warnings: string[]) {
    if (!this.deps.nevermined) throw new PaymentError("Nevermined is not configured.");
    const headers = await this.deps.nevermined.paymentHeaders(selected, cfg);
    const res = await this.fetchImpl(input.url, buildInit(input, headers));
    const settle = parseSettleResponse((n) => res.headers.get(n));
    const body = await readBody(res);
    const status: BuyStatus = res.status === 200 ? "fulfilled" : res.status === 402 ? "rejected_by_seller" : "not_delivered";
    const tx = headerTxOf(settle);
    await this.log({
      time: new Date().toISOString(),
      kind: "result",
      url: input.url,
      provider: "nevermined",
      scheme: selected.scheme,
      network: selected.network,
      planId: selected.planId,
      http_status: res.status,
      status,
      transaction: tx,
    });
    return {
      url: input.url,
      status,
      http_status: res.status,
      paid: status !== "rejected_by_seller",
      body: body.body,
      content_type: body.contentType,
      encoding: body.encoding,
      truncated: body.truncated,
      tx: tx ? { network: selected.network, tx } : null,
      settlement: "unknown",
      header_tx_matched: null,
      body_sha256: body.body_sha256,
      receipt: settle ?? null,
      probe: probeOut,
      payment: { ...describeRequirement(selected), provider: "nevermined" },
      note: "Nevermined credits: the settlement is Nevermined's credit burn, not a USDC transfer of this wallet, so it is not looked up on chain.",
      warnings: warnings.length ? warnings : undefined,
    };
  }
}

export type { Requirement };
