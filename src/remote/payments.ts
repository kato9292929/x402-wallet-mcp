import { crossmintFor } from "./crossmint.js";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import {
  address as solAddress,
  getAddressEncoder,
  getProgramDerivedAddress,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getBase64Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
} from "@solana/kit";
import { getAddress, getTypesForEIP712Domain, recoverTypedDataAddress, serializeTypedData } from "viem";
import { ARBITRUM, CHAINS, NETWORK_NAMES, atomicToMicros, formatAssetAmount, formatMicros, parseUsdToMicros, supportedAssetsText, type Currency } from "../chains.js";
import { preimageMatches } from "../x402/lnbtc.js";
import { rpcCall } from "../safe/rpc.js";
import { decide, describeCandidate, exampleConditions, findCandidates, rankByRecord, requestFor, unmatchedWords, type BuyDataArgs } from "../buy.js";
import { lookupProbe } from "../safe/probe.js";
import { companyLine, companyNames, isTseCodeField, searchCompanies, type Company } from "../company.js";
import { SUCCESS_TTL_MS, verifiedFamily, type SuccessRecord } from "../safe/known.js";
import { SpendGuard } from "../limits.js";
import { authorizationUsed, findPayment as defaultFindPayment, payerKeyOf, type ChainResult, type PayerKey } from "../safe/chain.js";
import {
  activeFeePayerRefusals,
  activeRefusals,
  FEE_PAYER_REFUSAL_TTL_MS,
  NET_REFUSAL_TTL_MS,
  type FeePayerRefusal,
  type NetRefusal,
} from "../safe/netfail.js";
import { offerChangedDetail } from "../x402/explain.js";
import { APPROVAL_NEXT_STEP, RESULT_KEPT_MINUTES, RESULT_NEXT_STEP, agentName, approvalMessages } from "../notice.js";
import {
  MIN_DEPOSIT_WINDOW_MS,
  depositCall,
  depositState,
  destinationText,
  findDeposit,
  isNearIntents,
  quoteHeaders,
  quoteProblem,
  quotedEntry,
  sameTerms,
  tokenExpiry,
  transferHeaders,
  type Destination,
  type EvmRead,
  type RawEntry,
} from "../x402/near-intents.js";
import { L402_SCHEME, describeRequirement } from "../x402/parse.js";
import { chainReader, checkSmartWalletSignature, type ChainReader } from "./smart-signature.js";
import { lightningPaymentHeaders } from "../x402/lightning-headers.js";
import { PaymentError, X402Requester, type ExactPayment, type HttpRequestInput, type Prepared } from "../x402/request.js";
import { configFor, type RemoteParams } from "./params.js";
import { counts, type SpendEntry, type Store } from "./store.js";
import { MAX_PENDING_TOTAL, pendingBuckets, type Client } from "./limits.js";
import { AddressWallet } from "./wallet.js";

/**
 * Remote approval flow (the same shape as Coinbase Wallet MCP's approval mode):
 *   request_x402_payment  runs every pre-payment check and returns an approval link + request id.
 *   approval page          the owner presses approve: the payment is checked again and built *now*
 *                          (fresh Solana blockhash / EIP-3009 window), then signed in their wallet.
 *   get_x402_result        returns the outcome. A request id is paid at most once.
 */

export const PENDING_TTL_S = 300;
const BUILD_TTL_S = 120;
const RESULT_TTL_S = RESULT_KEPT_MINUTES * 60;
const LOCK_TTL_S = 900;
const DAY_S = 24 * 3600;
/**
 * Approval links one wallet can have waiting at once. Each expires in 5 minutes and nothing is paid
 * without a signature, and the per-payment / 24-hour limits are checked again when the user signs, so
 * this only caps how many links are open (enough to test a batch of APIs in one go).
 */
export const MAX_PENDING_PER_ADDRESS = 20;
/** How long to wait for the seller's answer to a paid request before settling the outcome from the chain. */
export const SELLER_TIMEOUT_MS = 45_000;
/** After this, a Solana payment can no longer land: its blockhash (fetched when it was built) has expired. */
const SOLANA_LAND_WINDOW_MS = 180_000;
const SENT_TTL_S = 24 * 3600;
/** Key of the server-wide count of waiting links. */
const TOTAL_KEY = "__all__";

export interface PendingRecord {
  id: string;
  token: string;
  params: RemoteParams;
  input: HttpRequestInput;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  /** The paying wallet: from the connection URL, or chosen on the approval page ("" until then). */
  payer: string;
  /** Pending-count bucket this request was counted in (the first of countKeys). */
  countKey: string;
  /** All pending-count buckets this request was counted in (besides the server total). */
  countKeys?: string[];
  /** USD price for USD assets; for others the same number in the asset's own currency (see price / symbol). */
  priceUsd: string;
  /** "2.00 JPYC", "0.01 USDC": the price with the asset (absent on records from before other assets were paid). */
  price?: string;
  /** The asset's symbol (USDC, USDT, JPYC). */
  symbol?: string;
  createdAt: number;
  expiresAt: number;
  state: "pending" | "signing";
  /** NEAR Intents: what the seller receives (the amount above is the seller's estimate until the quote). */
  destination?: Destination;
  /** clientInfo.name of the app that asked (from the MCP session), for naming it on the page. */
  clientName?: string | null;
}

interface BuildRecord {
  family: "evm" | "solana" | "lightning";
  /** Lightning: the invoice the page pays (saved with the accepted terms before paying). */
  lightning?: { invoice: string; paymentHash: string; amountMsat: string; expiresAt: number };
  /** Lightning: invoices issued earlier for this link (still accepted if one of them was paid). */
  issued?: { prep: string; lightning: { invoice: string; paymentHash: string; amountMsat: string; expiresAt: number } }[];
  /** Permit2: the token approval the wallet sends before signing (first payment with this token only). */
  approval?: { to: string; data: string; amount: string };
  prep: string;
  payload: string;
  /** Solana: the message the wallet must sign (base64). */
  messageBytes?: string;
  /** EVM: the EIP-712 data (bigint-safe JSON). */
  typedData?: string;
  /** When the payment was built (ms since epoch). */
  builtAt?: number;
}

const K = {
  pending: (id: string) => `ap:p:${id}`,
  build: (id: string) => `ap:b:${id}`,
  result: (id: string) => `ap:r:${id}`,
  lock: (id: string) => `ap:l:${id}`,
  count: (addr: string) => `ap:c:${addr}`,
  sent: (id: string) => `ap:t:${id}`,
  spent: (addr: string) => `ap:s:${addr}`,
  refusals: (host: string) => `ap:n:${host}`,
  feePayerRefusals: () => "ap:f",
  successes: () => "ap:ok",
  /** What became of a request (issued, then paid / not), kept after the full result is gone. */
  done: (id: string) => `ap:d:${id}`,
  /** NEAR Intents: the quote of a request and, once sent, its deposit. Kept until the quote's token expires. */
  near: (id: string) => `ap:ni:${id}`,
  /** Lightning: the invoices shown for a request, kept after its link ends, for a proof of payment that comes late. */
  invoices: (id: string) => `ap:li:${id}`,
};
const DONE_TTL_S = 7 * 24 * 3600;

// bigint-safe JSON (a selected requirement carries priceMicros as bigint)
const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? { $big: x.toString() } : x));
const fromJson = <T>(s: string): T =>
  JSON.parse(s, (_k, x) => (x && typeof x === "object" && typeof x.$big === "string" && Object.keys(x).length === 1 ? BigInt(x.$big) : x));

const hex = (n: number) => randomBytes(n).toString("hex");

export class FlowError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ shared pieces

/** What `addr` paid in the last 24 hours in `currency` (micro-units). Entries without a currency are USD. */
async function spent24h(store: Store, addr: string, currency: Currency = "USD", now = Date.now()): Promise<bigint> {
  const list = (await store.get<SpendEntry[]>(K.spent(addr))) ?? [];
  return list.filter((e) => counts(e, now, DAY_S * 1000) && (e.c ?? "USD") === currency).reduce((a, e) => a + BigInt(e.m), 0n);
}

/** The addresses in the connection URL, each once: one address can pay on several chains (Base and Polygon). */
async function addressesOf(params: RemoteParams): Promise<string[]> {
  const wallet = new AddressWallet(params);
  const out = new Set<string>();
  for (const c of wallet.chains()) if (wallet.knows(c)) out.add(await wallet.address(c));
  return [...out];
}

/**
 * Counts a payment against the 24-hour total before it is sent, checking the limit in the same step. Returns false when
 * it would go over. The total covers the same addresses as requesterFor (Lightning: the connection). `until` / `askFrom`:
 * for a payment the user makes outside this server (SpendEntry's x / w).
 */
async function reserveSpend(
  deps: FlowDeps,
  rec: PendingRecord,
  micros: bigint,
  currency: Currency,
  limit: bigint | null,
  o: { at?: number; until?: number; askFrom?: number } = {},
): Promise<boolean> {
  const now = Date.now();
  const sumKeys = currency === "SAT" || limit === null ? [] : (await addressesOf(rec.params)).map(K.spent);
  return deps.store.reserve({
    key: K.spent(rec.payer),
    sumKeys,
    entry: {
      t: o.at ?? now,
      m: micros.toString(),
      ...(currency === "USD" ? {} : { c: currency }),
      id: rec.id,
      ...(o.until === undefined ? {} : { x: o.until }),
      ...(o.askFrom === undefined ? {} : { w: o.askFrom }),
    },
    limit,
    now,
    windowMs: DAY_S * 1000,
  });
}

/**
 * NEAR Intents deposits that were offered but never seen: past the time to send, the chain says whether the transfer was
 * made. Found: it stays counted. None: it is taken off. Not readable: it stays counted and is asked again next time.
 */
async function settleOverdueDeposits(params: RemoteParams, deps: FlowDeps): Promise<void> {
  const now = Date.now();
  for (const addr of await addressesOf(params)) {
    const due = ((await deps.store.get<SpendEntry[]>(K.spent(addr))) ?? []).filter((e) => e.id && e.w !== undefined && e.w < now && counts(e, now, DAY_S * 1000));
    await Promise.all(
      due.map(async (e) => {
        const n = await deps.store.get<NearRecord>(K.near(e.id!));
        if (!n) return deps.store.release(K.spent(addr), e.id!);
        if (n.tx || n.fromBlock === null) return;
        const found = await findDeposit(readEvm(deps), n.quoted, n.fromBlock).catch(() => undefined);
        if (found) await keepDeposit(n, found, deps);
        else if (found === null) await deps.store.release(K.spent(addr), e.id!);
      }),
    );
  }
}

function netFailuresIn(store: Store) {
  return {
    read: async (host: string) => (await store.get<NetRefusal[]>(K.refusals(host))) ?? [],
    record: async (h: string, network: string, reason: string) => {
      const list = activeRefusals((await store.get<NetRefusal[]>(K.refusals(h))) ?? [], h);
      list.push({ ts: new Date().toISOString(), host: h, network, reason });
      await store.set(K.refusals(h), list, NET_REFUSAL_TTL_MS / 1000);
    },
  };
}

const log = async (entry: Record<string, unknown>) => {
  console.log(`[agentpay402] payment ${JSON.stringify(entry)}`);
};

export interface FlowDeps {
  store: Store;
  fetch?: typeof fetch;
  /** Who is calling (MCP session or IP hash): links without a wallet address are counted per connection. */
  client?: Client;
  /** Overrides on-chain lookups / probe / bazaar (tests). */
  requesterOverrides?: Partial<ConstructorParameters<typeof X402Requester>[0]>;
  /** Reads a chain for a smart wallet's signature check (tests); default: the network's RPCs. */
  chainReader?: (network: string) => ChainReader;
  /** Reads the chain a NEAR Intents deposit is sent on (tests); default: the network's RPCs. */
  evmRead?: EvmRead;
}

/** A requester with the shared checks, set up for this owner (limits from the URL, 24-hour total from the store). */
export async function requesterFor(params: RemoteParams, deps: FlowDeps): Promise<X402Requester> {
  const wallet = new AddressWallet(params);
  let usd = 0n;
  let jpy = 0n;
  for (const a of await addressesOf(params)) {
    usd += await spent24h(deps.store, a, "USD");
    jpy += await spent24h(deps.store, a, "JPY");
  }
  const sat = await spent24h(deps.store, lightningPayer(deps.client?.conn), "SAT");
  return new X402Requester({
    provider: wallet,
    guard: new SpendGuard(usd, jpy, sat),
    fetch: deps.fetch,
    loadConfig: async () => configFor(params),
    log,
    netFailures: netFailuresIn(deps.store),
    feePayerRefusals: {
      read: async () => (await deps.store.get<FeePayerRefusal[]>(K.feePayerRefusals())) ?? [],
      record: async (feePayer: string, reason: string, host: string) => {
        const list = activeFeePayerRefusals((await deps.store.get<FeePayerRefusal[]>(K.feePayerRefusals())) ?? []).filter((r) => r.feePayer !== feePayer);
        list.push({ ts: new Date().toISOString(), feePayer, reason, host });
        await deps.store.set(K.feePayerRefusals(), list, FEE_PAYER_REFUSAL_TTL_MS / 1000);
      },
    },
    successRecords: {
      read: async () => (await deps.store.get<SuccessRecord[]>(K.successes())) ?? [],
      record: async (r: SuccessRecord) => {
        const now = Date.now();
        const list = ((await deps.store.get<SuccessRecord[]>(K.successes())) ?? [])
          .filter((s) => now - Date.parse(s.ts) < SUCCESS_TTL_MS && !(s.host === r.host && s.network === r.network))
          .slice(-500);
        list.push(r);
        await deps.store.set(K.successes(), list, SUCCESS_TTL_MS / 1000);
      },
    },
    sellerTimeoutMs: SELLER_TIMEOUT_MS,
    // Kept short so the seller's answer plus this search fit in one request; get_x402_result checks again later.
    findOptions: { attempts: 6, intervalMs: 5000 },
    ...deps.requesterOverrides,
  });
}

/**
 * Lightning has no payer address: its 24-hour total is kept per connection (MCP session, or IP without one), under
 * this key.
 */
export const lightningPayer = (conn: string | undefined) => `lightning:conn:${conn ?? "unknown"}`;

export function phantomBrowseLink(pageUrl: string, origin: string): string {
  return `https://phantom.app/ul/browse/${encodeURIComponent(pageUrl)}?ref=${encodeURIComponent(origin)}`;
}

// ------------------------------------------------------------------ request_x402_payment

export async function requestPayment(
  params: RemoteParams,
  input: HttpRequestInput,
  origin: string,
  deps: FlowDeps,
  opts: { conditions?: { en: string; ja: string }; company?: { en: string; ja: string } } = {},
) {
  await settleOverdueDeposits(params, deps);
  const requester = await requesterFor(params, deps);
  const prep = await requester.prepare(input);
  if (prep.kind === "result") return prep.result;
  const sel = prep.selected;
  if ((sel.scheme !== "exact" && sel.scheme !== L402_SCHEME) || !sel.amount || !sel.payTo || !sel.asset || sel.priceMicros === undefined || !sel.assetInfo) {
    const chain = CHAINS[sel.network];
    throw new PaymentError(
      `This seller's payment option (${sel.scheme} ${sel.asset ?? "?"} on ${chain?.name ?? sel.network}) cannot be paid with an approval link: ` +
        `only the \`exact\` scheme in a listed asset is paid (${supportedAssetsText()}).`,
    );
  }
  const symbol = sel.assetInfo.symbol;
  const price = formatAssetAmount(sel.priceMicros, sel.assetInfo);
  const wallet = new AddressWallet(params);
  const payer = wallet.knows(sel.network) ? await wallet.address(sel.network) : "";
  // Links are counted per wallet address (when the URL has one), per connection (MCP session or IP), per IP
  // outside Anthropic's ranges, and for the whole server.
  const buckets = pendingBuckets(deps.client, payer);
  const countKey = buckets[0].key;

  const now = Date.now();
  // Only links that are still open count: an expired or finished one frees its place at once.
  const openOf = async (key: string) => ((await deps.store.get<{ id: string; exp: number }[]>(K.count(key))) ?? []).filter((e) => e.exp > now);
  const opens = await Promise.all(buckets.map((b) => openOf(b.key)));
  const all = await openOf(TOTAL_KEY);
  const full = buckets.findIndex((b, i) => opens[i].length >= b.max);
  if (full >= 0 || all.length >= MAX_PENDING_TOTAL) {
    return {
      url: input.url,
      status: "blocked",
      blocked_reason: "too_many_pending",
      message:
        full >= 0
          ? `There are already ${buckets[full].max} payments waiting for approval for this ${buckets[full].what}. Approve or reject them, or wait ${PENDING_TTL_S / 60} minutes.`
          : `The server has ${MAX_PENDING_TOTAL} payments waiting for approval. Try again in a few minutes.`,
      paid: false,
    };
  }

  const rec: PendingRecord = {
    id: hex(16),
    token: hex(16),
    params,
    input,
    network: sel.network,
    amount: sel.amount,
    asset: sel.asset,
    payTo: sel.payTo,
    payer,
    countKey,
    countKeys: buckets.map((b) => b.key),
    priceUsd: formatMicros(sel.priceMicros),
    price,
    symbol,
    createdAt: now,
    expiresAt: now + PENDING_TTL_S * 1000,
    ...(isNearIntents(sel) ? { destination: sel.extra.destination as Destination } : {}),
    clientName: deps.client?.clientName ?? null,
    state: "pending",
  };
  await deps.store.set(K.pending(rec.id), rec, PENDING_TTL_S);
  await deps.store.set(K.done(rec.id), { issued: true }, DONE_TTL_S);
  for (const [i, b] of buckets.entries()) {
    await deps.store.set(K.count(b.key), [...opens[i], { id: rec.id, exp: rec.expiresAt }], PENDING_TTL_S);
  }
  await deps.store.set(K.count(TOTAL_KEY), [...all, { id: rec.id, exp: rec.expiresAt }].slice(-MAX_PENDING_TOTAL), PENDING_TTL_S);
  const approveUrl = `${origin}/approve/${rec.id}?t=${rec.token}`;
  const solana = CHAINS[sel.network]?.family === "solana";
  const lightning = CHAINS[sel.network]?.family === "lightning";
  // Crossmint is offered on the page on Base Sepolia (staging) and Base (production), when its keys are set.
  const cm = crossmintFor(sel.network);
  const crossmint = cm ? (cm.auth === "passkey" ? "passkey" : "email") : undefined;
  const signWith = lightning ? "a Lightning wallet app (e.g. Wallet of Satoshi, Phoenix)" : solana ? "Phantom" : cm ? `Rabby / MetaMask, or Crossmint (${cm.auth === "passkey" ? "passkey" : "email / passkey"})` : "Rabby / MetaMask";
  return JSON.parse(
    toJson({
      url: input.url,
      status: "awaiting_approval",
      request_id: rec.id,
      approve_url: approveUrl,
      phantom_app_url: solana ? phantomBrowseLink(approveUrl, origin) : undefined,
      expires_at: new Date(rec.expiresAt).toISOString(),
      payment: {
        network: sel.network,
        chain: CHAINS[sel.network]?.name,
        sign_with: signWith,
        asset: symbol,
        price,
        priceUsd: sel.currency === "USD" ? rec.priceUsd : undefined,
        payTo: sel.payTo,
        payer: lightning ? "the Lightning wallet the user pays from on the approval page" : payer || `the ${signWith} wallet the user connects on the approval page`,
        ...(rec.destination
          ? {
              through: "NEAR Intents (1Click)",
              seller_receives: destinationText(rec.destination),
              note: "The price is the seller's estimate. The exact amount and the one-time deposit address are shown on the approval page before the user sends.",
            }
          : {}),
        ...(lightning
          ? {
              routing_fee: `added by the wallet on top of the price; up to ${configFor(params).perCallMaxFeeSats} sats are counted against the daily limit`,
              daily_limit: `Lightning has no payer address, so its 24-hour limit is counted per connection to ${agentName(rec.clientName).en}, not per wallet`,
            }
          : {}),
      },
      probe: prep.probeOut,
      price_check: prep.priceCheck,
      warnings: prep.warnings.length ? prep.warnings : undefined,
      // The text the user sees, written by the server (English and Japanese) with the link in step 1.
      ...(() => {
        const msgs = approvalMessages({
          family: lightning ? "lightning" : solana ? "solana" : "evm",
          price,
          chain: CHAINS[sel.network]?.name ?? sel.network,
          asset: symbol,
          approveUrl,
          phantomUrl: solana ? phantomBrowseLink(approveUrl, origin) : undefined,
          jpy: sel.currency === "JPY",
          sellerReceives: rec.destination ? destinationText(rec.destination) : undefined,
          permit2: sel.assetInfo.transfer === "permit2",
          crossmint,
          conditions: opts.conditions,
          company: opts.company,
          agent: agentName(rec.clientName),
        });
        return { show_user: msgs.en, show_user_ja: msgs.ja };
      })(),
      next_step: APPROVAL_NEXT_STEP + (lightning ? " If the user gives you the payment's preimage instead of pasting it on the page, call submit_lightning_preimage." : ""),
    }),
  );
}

// ------------------------------------------------------------------ buy_data

/**
 * From a short description of the data to an approval link: picks the best Bazaar match this wallet can pay
 * within the per-payment limit (and max_price_usd), fills required input from the Bazaar example when none is
 * given, then runs request_x402_payment. When the match is not clear, nothing is prepared and the top three
 * candidates are returned. Money moves only when the user signs the approval link, as with request_x402_payment.
 */
export async function buyData(params: RemoteParams, args: BuyDataArgs, origin: string, deps: FlowDeps) {
  // "JPYCで…" / "pay in USDT": a request that names the asset pays in it, as if asset were set.
  if (!args.asset) {
    // "BTC" alone is often what the data is about ("btc price"), so only Lightning words or "pay in BTC" name it.
    const named = /jpyc/i.test(args.query)
      ? "JPYC"
      : /usdt/i.test(args.query)
        ? "USDT"
        : /lightning|ライトニング|\bsats?\b|satoshi|サトシ|(btc|ビットコイン)で(払|支払)|pay (in|with) (btc|bitcoin)/i.test(args.query)
          ? "BTC"
          : undefined;
    if (named) args = { ...args, asset: named };
  }
  const perCall = parseUsdToMicros(params.perCallMaxUsd);
  const asked = args.max_price_usd ? parseUsdToMicros(args.max_price_usd) : perCall;
  const cap = asked < perCall ? asked : perCall;
  // JPY assets have their own per-payment limit (max_price_usd does not apply to them: no exchange rate is used).
  const caps = { USD: cap, JPY: parseUsdToMicros(configFor(params).perCallMaxJpy), SAT: parseUsdToMicros(configFor(params).perCallMaxSats) };
  if (args.network === "lightning" && !args.asset) args = { ...args, asset: "BTC" };
  const named = args.network ? NETWORK_NAMES[args.network] : undefined;
  const networks = new AddressWallet(params).preferredChains().filter((c) => (named ? named.includes(c) : c !== ARBITRUM));
  // A request that names a company listed in Japan (and gives no securities code) is read as being about Japanese
  // stocks: "japan" counts as one of its words. How endpoints are scored is unchanged.
  const TSE = /^[0-9][0-9A-Z]{3}$/;
  const inputValues = [
    ...Object.values(args.path_params ?? {}),
    ...Object.values(args.query_params ?? {}),
    ...(args.body && typeof args.body === "object" && !Array.isArray(args.body) ? Object.values(args.body as Record<string, unknown>) : []),
  ].map((v) => String(v).toUpperCase());
  const codeGiven = inputValues.some((v) => TSE.test(v)) || /(?:^|[^0-9A-Za-z])[0-9]{3}[0-9A-Z](?:[^0-9A-Za-z]|$)/.test(args.query);
  // Japanese stocks are not sold for Lightning, so a Lightning request is never read as naming a company (e.g. "Oracle").
  const resolved = codeGiven || args.asset === "BTC" ? null : await companyForRequest(args.query, deps.fetch);
  const found = await findCandidates(args, networks, caps, deps.fetch, resolved?.companies.length ? ["japan"] : []);
  // Equally good matches are told apart by the sellers' records: paid through AgentPay402 before, then calls in the
  // last 30 days, then Seller Probe's score.
  const learned = (await deps.store.get<SuccessRecord[]>(K.successes())) ?? [];
  const succeeded = (host: string) => verifiedFamily(host).size > 0 || learned.some((s) => s.host === host);
  const candidates = await rankByRecord(
    found,
    deps.requesterOverrides?.probe ?? ((url: string) => lookupProbe(url, deps.fetch ?? fetch, 3000)),
    succeeded,
  );
  if (!candidates.length) {
    return {
      status: "no_match",
      paid: false,
      query: args.query,
      message:
        `No paid API in the Bazaar matched "${args.query}" within $${formatMicros(cap)} (or the JPYC limit) per request ` +
        `${args.asset ? `in ${args.asset} ` : ""}on a network this connection pays.`,
      next_step: "Nothing was prepared. Try list_bazaar_resources with other words (the provider's name or the kind of data), or ask the user.",
    };
  }
  let pick = decide(candidates);
  // Equal matches that are all our own EDINET endpoints: the one that holds everything (/api/edinet/company/{code}).
  // Against another seller's endpoint the user still chooses.
  if (!pick) {
    const tied = candidates.filter((c) => c.score === candidates[0].score);
    const all = tied.find((c) => /^https:\/\/osd\.x402jp\.com\/api\/edinet\/company\/\{code\}$/.test(c.item.resource));
    if (all && tied.every((c) => c.source === "x402jp")) pick = all;
  }
  if (!pick) {
    return {
      status: "choose",
      paid: false,
      query: args.query,
      candidates: candidates.slice(0, 3).map(describeCandidate),
      ...(resolved?.companies.length
        ? { companies: resolved.companies.map((c) => ({ code: c.code, name_ja: c.name_ja, name_en: c.name_en, market: c.market, market_ja: c.market_ja })) }
        : {}),
      next_step:
        "Nothing was prepared: several endpoints match equally well and have the same record. Pick the one that fits what the user asked for (ask the user if unclear), " +
        "then call request_x402_payment with its resource URL and input, or buy_data again with a more specific query." +
        (resolved?.companies.length
          ? ` The request names ${resolved.companies.length === 1 ? "this listed company" : "one of these listed companies"} (companies): use its code as the securities code${resolved.companies.length > 1 ? " after the user chooses which; do not choose for them" : ""}.`
          : ""),
    };
  }
  let choice = requestFor(pick, args);
  // A Japanese stock asked for by company name: the securities code comes from the company search, never from the
  // API's example. One company is used; several are returned for the user to choose; none is said as such.
  let company: Company | undefined;
  const codeNeed = choice.needs.find((n) => isTseCodeField(n, pick.item));
  if (codeNeed) {
    const found = resolved ?? (codeGiven ? null : await companyForRequest(args.query, deps.fetch));
    if (found && found.companies.length === 0) {
      return {
        status: "company_not_found",
        paid: false,
        query: args.query,
        searched: found.names,
        chosen: describeCandidate(pick),
        needs: [{ field: codeNeed.field, description: codeNeed.description }],
        next_step:
          `Nothing was prepared. No listed company in Japan was found for ${found.names.map((n) => `"${n}"`).join(", ")}. ` +
          "Ask the user for the company's official name or its securities code (4 characters, e.g. the code on the exchange), then call buy_data again.",
      };
    }
    if (found && found.companies.length > 1) {
      return {
        status: "choose",
        paid: false,
        query: args.query,
        searched: found.names,
        chosen: describeCandidate(pick),
        companies: found.companies.map((c) => ({ code: c.code, name_ja: c.name_ja, name_en: c.name_en, market: c.market, market_ja: c.market_ja })),
        next_step:
          `Nothing was prepared: "${found.name}" matches ${found.companies.length} listed companies. Show them to the user (code, name, market) and ask which one; ` +
          `do not choose for them. Then call buy_data again with the same query and the chosen code in ${codeNeed.field}.`,
      };
    }
    if (found?.companies.length === 1) {
      company = found.companies[0];
      args = withField(args, codeNeed.field, company.code);
      choice = requestFor(pick, args);
    }
  } else if (resolved?.companies.length && ![...choice.needs, ...choice.optional].some((n) => isTseCodeField(n, pick!.item))) {
    // The request names a company, but the best match takes no company (e.g. one day's feed): never buy it as if it
    // were that company's data.
    return {
      status: "choose",
      paid: false,
      query: args.query,
      candidates: candidates.slice(0, 3).map(describeCandidate),
      companies: resolved.companies.map((c) => ({ code: c.code, name_ja: c.name_ja, name_en: c.name_en, market: c.market, market_ja: c.market_ja })),
      next_step:
        `Nothing was prepared: the request names a listed company (companies), but the best match (${pick.item.resource}) takes no company. ` +
        "Pick an endpoint that takes the securities code (ask the user if unclear), then call request_x402_payment with the code in its URL or input" +
        (resolved.companies.length > 1 ? ", after the user chooses which company; do not choose for them." : "."),
    };
  } else {
    // The code was given: name the company too, so the user can check it before signing.
    const field = Object.entries(choice.input_used.query_params ?? {}).find(([k]) => isTseCodeField({ field: `query_params.${k}` }, pick.item));
    const given = args.path_params ? Object.values(args.path_params)[0] : field?.[1];
    if (given && /^[0-9][0-9A-Z]{3}$/.test(String(given).toUpperCase()) && Object.keys(args.path_params ?? {}).every((k) => isTseCodeField({ field: `path_params.${k}` }, pick.item))) {
      company = await searchCompanies(String(given).toUpperCase(), deps.fetch ?? fetch)
        .then((rows) => rows.find((c) => c.code === String(given).toUpperCase()))
        .catch(() => undefined);
    }
  }
  // Input is never filled silently. Nothing is prepared while required input is missing, or while the request names
  // something specific (e.g. "MSFT") that the endpoint does not cover and that no input carries yet.
  const gaveInput = args.body !== undefined || args.query_params !== undefined || args.path_params !== undefined;
  const specific = gaveInput ? [] : unmatchedWords(args.query, pick.item);
  if (choice.needs.length || (specific.length && choice.optional.length)) {
    const fields = [...choice.needs, ...(choice.needs.length ? [] : choice.optional)];
    return {
      status: "confirm_input",
      paid: false,
      query: args.query,
      chosen: { ...describeCandidate(pick), url: choice.url },
      needs: choice.needs,
      optional: choice.optional,
      request_mentions: specific.length ? specific : undefined,
      other_candidates: candidates.slice(1, 3).map(describeCandidate),
      next_step:
        "Nothing was prepared. " +
        (choice.needs.length
          ? `This API needs input the user's request did not give: ${choice.needs.map((n) => n.field).join(", ")}. `
          : `The request mentions ${specific.join(", ")}, which this API only covers through its input (${fields.map((n) => n.field).join(", ")}). `) +
        "Fill the input from the user's own words (for example the ticker, token, address or chain they named) and call buy_data again with " +
        "body / query_params (an empty query_params: {} means no optional input); if their request does not say, ask them. The example " +
        "values are only the API's sample: call buy_data with use_example: true only if the user agrees to them.",
    };
  }
  const r: Record<string, any> = await requestPayment(
    params,
    {
      url: choice.url,
      method: choice.method,
      body: choice.body as any,
      ...(args.network ? { network: args.network } : {}),
      ...(args.asset ? { asset: args.asset } : {}),
    },
    origin,
    deps,
    // Input the user did not give came from the API's example: the fixed text shows those conditions before the steps.
    { conditions: conditionsText(exampleConditions(choice)), company: company ? companyLine(company) : undefined },
  );
  return {
    ...r,
    // The network and price actually asked for (the 402 may choose another of the seller's options than the Bazaar's cheapest).
    chosen: {
      ...describeCandidate(pick),
      ...(r.payment ? { network: r.payment.network, price_usd: r.payment.priceUsd, price: r.payment.price } : {}),
      url: choice.url,
      input_used: choice.input_used,
      ...(company ? { company: { code: company.code, name_ja: company.name_ja, name_en: company.name_en, market: company.market } } : {}),
    },
    other_candidates: candidates.slice(1, 3).map(describeCandidate),
  };
}

// ------------------------------------------------------------------ get_x402_result

export async function getResult(id: string, deps: FlowDeps) {
  if (!/^[0-9a-f]{32}$/.test(id)) return { request_id: id, status: "unknown", message: "No such request." };
  let r = await deps.store.get<Record<string, unknown>>(K.result(id));
  if (r && r.settlement === "unknown" && r.paid === null) r = (await recheckUnconfirmed(id, r, deps)) ?? r;
  if (r) {
    const done = r.status === "fulfilled" || r.status === "recovered_by_retry";
    return { request_id: id, ...r, ...(done ? { next_step: RESULT_NEXT_STEP } : {}) };
  }
  const near = await nearResult(id, deps);
  if (near) return near;
  const unresolved = await resolveSent(id, deps);
  if (unresolved) return { request_id: id, ...unresolved };
  const p = await deps.store.get<PendingRecord>(K.pending(id));
  if (p) {
    return {
      request_id: id,
      status: p.state === "pending" ? "awaiting_approval" : "processing",
      message: p.state === "pending" ? "The user has not approved this payment yet." : "The user is signing; the payment is being sent.",
      expires_at: new Date(p.expiresAt).toISOString(),
    };
  }
  if (await deps.store.get(K.lock(id))) return { request_id: id, status: "processing", message: "The payment is being sent." };
  // The full result is kept 30 minutes; after that only what became of the request is known.
  const d = await deps.store.get<{ issued: boolean; status?: string; paid?: boolean | null; explorer?: string }>(K.done(id));
  if (d?.status) {
    return {
      request_id: id,
      status: "record_expired",
      outcome: d.status,
      paid: d.paid ?? null,
      ...(d.explorer ? { explorer: d.explorer } : {}),
      message:
        `The full result is no longer kept (30 minutes), so its details cannot be shown. The outcome was ${d.status}; ` +
        (d.paid === true ? "it was paid." : d.paid === false ? "nothing was paid." : "whether it was paid was not confirmed."),
    };
  }
  if (d?.issued) return { request_id: id, status: "expired", paid: false, message: "The approval link expired without being approved. Nothing was paid." };
  return {
    request_id: id,
    status: "unknown",
    paid: null,
    message: "No record of this request: it was never made, or its record is older than this server keeps (7 days).",
  };
}

// ------------------------------------------------------------------ approval page actions

async function pendingFor(id: string, token: string | null, deps: FlowDeps): Promise<PendingRecord> {
  if (!/^[0-9a-f]{32}$/.test(id) || !token) throw new FlowError("This approval link is not valid.", 404);
  const p = await deps.store.get<PendingRecord>(K.pending(id));
  if (!p || p.token !== token) {
    const r = await deps.store.get<Record<string, unknown>>(K.result(id));
    throw new FlowError(endedMessage(r), 410);
  }
  return p;
}

/** What the approval page says when its link has ended: what happened to it, or that its 5 minutes are over. */
function endedMessage(r: Record<string, unknown> | null | undefined): string {
  if (!r) return "This approval link has expired (5 minutes). Nothing was paid. Ask your AI agent again.";
  if (r.status === "fulfilled" || r.status === "recovered_by_retry") return "This payment was already made and the data was delivered. Go back to your AI agent.";
  if (r.blocked_reason === "not_approved") return "This payment was rejected. Nothing was paid. Ask your AI agent again.";
  if (r.paid === false) return `This request has ended without a payment (${String(r.status)}). Ask your AI agent again.`;
  return `This payment has already been handled (${String(r.status)}). Go back to your AI agent to see the result.`;
}

export async function pageRecord(id: string, token: string | null, deps: FlowDeps) {
  return pendingFor(id, token, deps);
}

async function finishWith(rec: PendingRecord, result: Record<string, unknown>, deps: FlowDeps) {
  // An outcome not confirmed on chain is kept for longer and checked again (the sent record stays for that).
  const unconfirmed = result.settlement === "unknown" && result.paid === null;
  await deps.store.set(K.result(rec.id), result, unconfirmed ? SENT_TTL_S : RESULT_TTL_S);
  const tx = (result.tx as { explorer?: string } | null | undefined)?.explorer;
  await deps.store.set(K.done(rec.id), { issued: true, status: result.status, paid: result.paid ?? null, ...(tx ? { explorer: tx } : {}) }, DONE_TTL_S);
  await deps.store.del(K.pending(rec.id));
  await deps.store.del(K.build(rec.id));
  if (!unconfirmed) await deps.store.del(K.sent(rec.id));
  for (const key of [...(rec.countKeys ?? [rec.countKey ?? rec.payer]).map(K.count), K.count(TOTAL_KEY)]) {
    const open = ((await deps.store.get<{ id: string; exp: number }[]>(key)) ?? []).filter((e) => e.id !== rec.id && e.exp > Date.now());
    await deps.store.set(key, open, PENDING_TTL_S);
  }
}

/**
 * Lightning: the preimage given in the chat instead of on the approval page (a phone wallet keeps it). Checked against
 * the invoices issued for this link like on the page, then sent to the seller once.
 */
export async function submitPreimage(id: string, preimage: string, deps: FlowDeps) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new FlowError("No such request.", 404);
  const p = await deps.store.get<PendingRecord>(K.pending(id));
  if (!p) {
    if (await latePreimage(id, null, preimage, deps)) return getResult(id, deps);
    const r = await deps.store.get<Record<string, unknown>>(K.result(id));
    if (r) return { request_id: id, ...r };
    throw new FlowError("This request has expired, or it is not waiting for a payment.", 410);
  }
  if (CHAINS[p.network]?.family !== "lightning") throw new FlowError("This request is not a Lightning payment.");
  if (!(await deps.store.get(K.build(id)))) throw new FlowError("No invoice has been made for this request yet: the user opens the approval link and presses Pay first.", 409);
  await signAndPay(id, p.token, preimage, deps);
  return getResult(id, deps);
}

interface InvoiceRecord {
  rec: PendingRecord;
  charge: string;
  issued: { paymentHash: string; scheme: string }[];
}

/**
 * Lightning: a proof of payment that comes after its link has ended. The money has moved, so it is always counted, whatever
 * the limit; the seller's time for it is over, so it is not sent. Returns null when this is not such a proof.
 */
async function latePreimage(id: string, token: string | null, preimage: string, deps: FlowDeps): Promise<Record<string, any> | null> {
  const l = await deps.store.get<InvoiceRecord>(K.invoices(id));
  if (!l || (token !== null && token !== l.rec.token)) return null;
  const proof = preimage.trim().toLowerCase();
  const paid = l.issued.find((i) => preimageMatches(proof, i.paymentHash));
  if (!paid) return null;
  if (await deps.store.get(K.lock(id))) return null;
  const before = await deps.store.get<Record<string, any>>(K.result(id));
  if (before && before.paid !== false) return before;
  // Already sent to the seller, and its full result is no longer kept.
  const ended = await deps.store.get<{ status?: string; paid?: boolean | null }>(K.done(id));
  if (!before && ended?.status && ended.paid !== false) return null;
  await reserveSpend(deps, l.rec, BigInt(l.charge), "SAT", null);
  const result = {
    url: l.rec.input.url,
    status: "not_delivered",
    paid: true,
    settlement: "verified",
    message: "The invoice was paid, but the proof came after this link had ended, so it was not sent to the seller and no data was returned. It counts toward the 24-hour total.",
    lightning: {
      protocol: paid.scheme === L402_SCHEME ? "l402" : "lnbtc",
      payment_hash: paid.paymentHash,
      delivered: false,
      preimage: proof,
      proof: "SHA-256(preimage) equals the invoice's payment hash: paid.",
      note: "Lightning has no refund; the preimage and the original invoice are the proof of payment, to take up with the seller.",
    },
  };
  await finishWith(l.rec, result, deps);
  return result;
}

export async function rejectPayment(id: string, token: string | null, deps: FlowDeps) {
  const rec = await pendingFor(id, token, deps);
  if (await deps.store.get(K.lock(id))) throw new FlowError("This payment is being processed.", 409);
  const near = await deps.store.get<NearRecord>(K.near(id));
  if (near?.tx) throw new FlowError("The deposit was already sent, so this payment can no longer be rejected.", 409);
  // The deposit address was shown: a transfer to it is still looked for before its reservation is taken off.
  if (near) await deps.store.set(K.near(id), { ...near, rejected: true }, nearTtl(near));
  await finishWith(
    rec,
    { url: rec.input.url, status: "blocked", blocked_reason: "not_approved", paid: false, message: "The user rejected the payment. Nothing was signed or paid." },
    deps,
  );
  return { ok: true };
}

/** Builds the unsigned payment with the payer's address only: a placeholder signature stands in for the wallet's. */
async function buildUnsigned(prep: Prepared, payer: string) {
  const sel = prep.selected;
  const family = CHAINS[sel.network].family;
  const client = new x402Client();
  client.setSpendControls?.(false);
  let messageBytes: Uint8Array | undefined;
  let typedData: any;
  if (family === "solana") {
    client.register(
      "solana:*",
      new ExactSvmScheme({
        address: payer,
        signTransactions: async (txs: readonly { messageBytes: Uint8Array }[]) =>
          txs.map((tx) => {
            messageBytes = new Uint8Array(tx.messageBytes);
            return { [payer]: new Uint8Array(64) };
          }),
      } as any, { transactionVersions: [0] }),
    );
  } else {
    client.register(
      "eip155:*",
      new ExactEvmScheme({
        address: payer as `0x${string}`,
        signTypedData: async (td: any) => {
          typedData = td;
          return `0x${"00".repeat(65)}` as `0x${string}`;
        },
      }),
    );
  }
  // EIP-3009: a seller that leaves out the token's EIP-712 domain gets the one read on chain (CHAINS). A domain the
  // seller gives is kept as is: the payload echoes the seller's terms, which must match them.
  let raw = sel.raw;
  const extra = (raw.extra ?? {}) as Record<string, unknown>;
  if (family === "evm" && sel.assetInfo?.eip712 && (extra.name === undefined || extra.version === undefined)) {
    raw = { ...raw, extra: { ...sel.assetInfo.eip712, ...extra } };
  }
  // A 402 that leaves out maxTimeoutSeconds (paylog.dev's header) would give the authorization no end time: it is
  // valid for 5 minutes, the time the approval link is open.
  if (!(typeof raw.maxTimeoutSeconds === "number" && raw.maxTimeoutSeconds > 0)) raw = { ...raw, maxTimeoutSeconds: 300 };
  const payload = await client.createPaymentPayload({ ...prep.rawPaymentRequired, accepts: [raw] } as unknown as PaymentRequired);
  return { family, payload, messageBytes, typedData };
}

/**
 * The listed companies a request names: the first name in the request (longest first) that the company search finds,
 * with every company it finds. null when the request holds no name or the search does not answer (then nothing changes).
 */
async function companyForRequest(query: string, fetchImpl?: typeof fetch): Promise<{ name: string; names: string[]; companies: Company[] } | null> {
  const names = companyNames(query);
  if (!names.length) return null;
  try {
    for (const name of names) {
      const companies = await searchCompanies(name, fetchImpl ?? fetch);
      if (companies.length) return { name, names, companies };
    }
    return { name: names[0], names, companies: [] };
  } catch {
    return null;
  }
}

/** args with one input field set ("path_params.code", "body.code" or "query_params.code"). */
function withField(args: BuyDataArgs, field: string, value: string): BuyDataArgs {
  const [where, ...rest] = field.split(".");
  const k = rest.join(".");
  if (where === "path_params") return { ...args, path_params: { ...(args.path_params ?? {}), [k]: value } };
  if (where === "query_params") return { ...args, query_params: { ...(args.query_params ?? {}), [k]: value } };
  if (where === "body") {
    const b = args.body && typeof args.body === "object" && !Array.isArray(args.body) ? (args.body as Record<string, unknown>) : {};
    return { ...args, body: { ...b, [k]: value } };
  }
  return args;
}

/** The example-input line of buy_data in English and Japanese. */
function conditionsText(en: string | null): { en: string; ja: string } | undefined {
  if (!en) return undefined;
  return { en, ja: en.replace("Buying with these conditions (the API's example; you did not choose them): ", "この条件で買います（APIの例の値で、あなたが選んだものではありません）：") };
}

/** What the approval page needs to pay a Lightning invoice. */
function lightningForPage(prep: Prepared, ln: NonNullable<BuildRecord["lightning"]>) {
  return {
    family: "lightning",
    invoice: ln.invoice,
    paymentHash: ln.paymentHash,
    amount: formatAssetAmount(prep.selected.priceMicros!, prep.selected.assetInfo!),
    maxFeeSats: prep.cfg.perCallMaxFeeSats,
    invoiceExpiresAt: ln.expiresAt * 1000,
  };
}

/** The wallet that will pay: fixed by the connection URL, or the one the user connected on the page. */
function payerFor(rec: PendingRecord, fromPage: string | undefined): string {
  const family = CHAINS[rec.network].family;
  if (family === "lightning") return rec.payer || `lightning:${rec.countKey}`;
  const given = (fromPage ?? "").trim();
  if (rec.payer) {
    if (given && given.toLowerCase() !== rec.payer.toLowerCase()) {
      throw new FlowError(`This payment is set to be paid from ${rec.payer}. Select that account in your wallet.`);
    }
    return rec.payer;
  }
  if (!given) throw new FlowError("Could not read the wallet's address. Press again.");
  try {
    return family === "solana" ? solAddress(given) : getAddress(given);
  } catch {
    throw new FlowError("Could not read the wallet's address.");
  }
}

function paramsWithPayer(rec: PendingRecord, payer: string): RemoteParams {
  if (CHAINS[rec.network].family === "lightning") return rec.params;
  return CHAINS[rec.network].family === "solana" ? { ...rec.params, solana: payer } : { ...rec.params, base: payer as `0x${string}` };
}

export async function buildPayment(id: string, token: string | null, deps: FlowDeps, payerFromPage?: string) {
  let rec = await pendingFor(id, token, deps);
  if (await deps.store.get(K.lock(id))) throw new FlowError("This payment is being processed.", 409);
  const payer = payerFor(rec, payerFromPage);
  rec = { ...rec, payer, params: paramsWithPayer(rec, payer) };
  if (rec.destination) return buildDeposit(rec, deps);

  // Lightning: one invoice per link. Pressing Pay again, or opening the page on another device, shows the same
  // invoice while it can still be paid, so the invoice paid is the one the page waits for.
  if (CHAINS[rec.network].family === "lightning") {
    const prev = await deps.store.get<BuildRecord>(K.build(id));
    if (prev?.family === "lightning" && prev.lightning && prev.lightning.expiresAt * 1000 > Date.now() + 60_000) {
      return lightningForPage(fromJson<Prepared>(prev.prep), prev.lightning);
    }
  }

  // Check everything again now, against a fresh 402.
  await settleOverdueDeposits(rec.params, deps);
  const requester = await requesterFor(rec.params, deps);
  const prep = await requester.prepare(rec.input);
  if (prep.kind === "result") {
    await finishWith(rec, prep.result, deps);
    throw new FlowError("Stopped by a check before paying. Nothing was paid. Go back to your AI agent to see why.", 409);
  }
  const sel = prep.selected;
  const offer_changed = (["network", "amount", "payTo", "asset"] as const)
    .filter((k) => sel[k] !== rec[k])
    .map((k) => ({ field: k, before: String(rec[k] ?? ""), after: String(sel[k] ?? "") }));
  // Some sellers (e.g. Tavily) give a new pay-to address in every 402. When only the address changed (same
  // network, amount and asset), the payment is built with the new address and the page shows it before the
  // wallet signs, instead of stopping: asking again would get yet another address.
  let payToChanged: { before: string; after: string } | undefined;
  // Lightning never follows a changed payTo: it is the receiving node's key, so a new one is another receiver. Any
  // change in the amount or payee from what the page showed stops the payment there, before an invoice is shown.
  if (offer_changed.length === 1 && offer_changed[0].field === "payTo" && sel.payTo && CHAINS[sel.network].family !== "lightning") {
    payToChanged = { before: offer_changed[0].before, after: offer_changed[0].after };
    console.log(`[agentpay402] seller's pay-to address changed for ${id}: ${JSON.stringify(payToChanged)}`);
    rec = { ...rec, payTo: sel.payTo };
  } else if (offer_changed.length) {
    console.log(`[agentpay402] seller's terms changed for ${id}: ${JSON.stringify(offer_changed)}`);
    await finishWith(
      rec,
      {
        url: rec.input.url,
        status: "blocked",
        blocked_reason: "offer_changed",
        offer_changed,
        detail: offerChangedDetail(offer_changed),
        paid: false,
        message: "The seller's payment terms changed before the wallet signed. Nothing was paid.",
      },
      deps,
    );
    throw new FlowError("The seller's terms changed from what is shown. Nothing was paid.", 409);
  }

  if (CHAINS[sel.network].family === "lightning") {
    // The invoice from this fresh 402, which passed every check again just now; its accepted terms are saved
    // here before the user pays, and the paid retry uses exactly them.
    if (!prep.lightning) throw new FlowError("Could not prepare the Lightning payment.", 500);
    // Invoices issued earlier for this link stay acceptable: a payment of any of them is recognised by its preimage.
    const prev = await deps.store.get<BuildRecord>(K.build(id));
    const issued = [...(prev?.issued ?? []), ...(prev?.family === "lightning" && prev.lightning ? [{ prep: prev.prep, lightning: prev.lightning }] : [])].slice(-5);
    const record: BuildRecord = { family: "lightning", prep: toJson(prep), payload: "", builtAt: Date.now(), lightning: prep.lightning, issued };
    // The preimage is accepted until the invoice expires plus the specification's 60-second grace, even when that is
    // after the link's own 5 minutes: the invoice is made when Pay is pressed, and a proof of payment must not be
    // turned away while the seller would still take it.
    const until = Math.max(rec.expiresAt, (prep.lightning.expiresAt + 60) * 1000);
    const ttl = Math.max(BUILD_TTL_S, Math.ceil((until - Date.now()) / 1000));
    // The user pays in their wallet and the proof comes after, so the limit is checked here, before the invoice is
    // shown. Unpaid, it stops counting when the invoice can no longer be used.
    const charge = SpendGuard.charge(prep.cfg, sel.priceMicros!, "SAT");
    if (!(await reserveSpend(deps, rec, charge, "SAT", SpendGuard.total(prep.cfg, "SAT"), { until }))) {
      const message = `Price ${formatAssetAmount(sel.priceMicros!, sel.assetInfo!)} would exceed the 24-hour limit for Lightning. No invoice was shown and nothing was paid.`;
      await finishWith(rec, { url: rec.input.url, status: "blocked", blocked_reason: "over_cap", paid: false, message }, deps);
      throw new FlowError(message, 409);
    }
    const invoices: InvoiceRecord = {
      rec,
      charge: charge.toString(),
      issued: [...issued, { prep: record.prep, lightning: prep.lightning }].map((i) => ({ paymentHash: i.lightning.paymentHash, scheme: sel.scheme })),
    };
    await deps.store.set(K.invoices(id), invoices, ttl + DAY_S);
    await deps.store.set(K.build(id), record, ttl);
    await deps.store.set(K.pending(id), { ...rec, state: "signing", expiresAt: until }, ttl);
    return lightningForPage(prep, prep.lightning);
  }

  let approval: BuildRecord["approval"];
  if (sel.assetInfo?.transfer === "permit2") {
    const need = await permit2Approval(rec, sel.network, sel.asset!, BigInt(sel.amount!), sel.assetInfo.decimals, sel.currency ?? "USD");
    if (need.blocked) {
      await finishWith(rec, { url: rec.input.url, status: "blocked", blocked_reason: "permit2_approval_over_limit", paid: false, message: need.blocked }, deps);
      throw new FlowError(need.blocked, 409);
    }
    approval = need.approval;
  }

  const built = await buildUnsigned(prep, rec.payer);
  const record: BuildRecord = { family: built.family, prep: toJson(prep), payload: toJson(built.payload), builtAt: Date.now(), ...(approval ? { approval } : {}) };
  let forPage: Record<string, unknown>;
  if (built.family === "solana") {
    if (!built.messageBytes) throw new FlowError("Could not prepare the Solana payment.", 500);
    record.messageBytes = getBase64Decoder().decode(built.messageBytes);
    forPage = { family: "solana", wireTx: (built.payload.payload as { transaction: string }).transaction };
  } else {
    if (!built.typedData) throw new FlowError("Could not prepare the Base payment.", 500);
    record.typedData = toJson(built.typedData);
    forPage = {
      family: "evm",
      ...(approval ? { approval } : {}),
      typedData: serializeTypedData({
        ...built.typedData,
        types: { EIP712Domain: getTypesForEIP712Domain({ domain: built.typedData.domain }), ...built.typedData.types },
      }),
    };
  }
  await deps.store.set(K.build(id), record, BUILD_TTL_S);
  const remaining = Math.max(BUILD_TTL_S, Math.ceil((rec.expiresAt - Date.now()) / 1000));
  await deps.store.set(K.pending(id), { ...rec, state: "signing" }, remaining);
  return payToChanged ? { ...forPage, payTo: rec.payTo, payto_changed: payToChanged } : forPage;
}

/** Permit2's canonical address (the same on every EVM chain). */
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/**
 * Permit2 payments need the token approved to Permit2 once. When the payer's allowance is short, the approval
 * page first asks the wallet to send approve(Permit2, amount), paid in gas by the user: the amount is the payer's
 * 24-hour limit for the asset's currency, never unlimited. A seller's gas sponsoring (eip2612GasSponsoring) is not
 * used: USDT0 on Polygon, the only Permit2 asset listed, signs permits with a non-standard EIP-712 domain (salt
 * form), which the sponsoring flow does not build.
 */
export async function permit2Approval(
  rec: Pick<PendingRecord, "params" | "payer">,
  network: string,
  token: string,
  amount: bigint,
  decimals: number,
  currency: Currency,
  read: (network: string, data: { to: string; data: string }) => Promise<string> = async (n, call) =>
    (await rpcCall<string>(n, "eth_call", [call, "latest"], { attempts: 2, timeoutMs: 8000 })).result,
): Promise<{ approval?: { to: string; data: string; amount: string }; blocked?: string }> {
  const owner = rec.payer.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const spender = PERMIT2_ADDRESS.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  let allowance: bigint;
  try {
    allowance = BigInt(await read(network, { to: token, data: `0xdd62ed3e${owner}${spender}` }));
  } catch {
    throw new FlowError("Could not read the token's Permit2 allowance (RPC unavailable). Nothing was paid. Press again.", 503);
  }
  if (allowance >= amount) return {};
  const cfg = configFor(rec.params);
  const dailyMicros = parseUsdToMicros(currency === "JPY" ? cfg.perSessionMaxJpy : cfg.perSessionMaxUsd);
  const cap = decimals >= 6 ? dailyMicros * 10n ** BigInt(decimals - 6) : dailyMicros / 10n ** BigInt(6 - decimals);
  if (amount > cap) {
    return { blocked: "This payment needs a Permit2 approval larger than your 24-hour limit, so it was not prepared. Nothing was paid." };
  }
  const data = `0x095ea7b3${spender}${cap.toString(16).padStart(64, "0")}`;
  return { approval: { to: token, data, amount: cap.toString() } };
}

function ed25519Key(addr: string) {
  return createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(getBase58Encoder().encode(addr))]),
    format: "der",
    type: "spki",
  });
}

/** Puts the wallet's signature into the built payment after checking it is the owner's, over exactly this payment. */
export const LIGHTHOUSE_PROGRAM = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

export interface SolanaPaymentExpectation {
  payer: string;
  feePayer: string;
  payTo: string;
  asset: string;
  amount: string;
  memo?: string;
}

async function ataOf(owner: string, mint: string, tokenProgram: string): Promise<string> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: solAddress(ATA_PROGRAM),
    seeds: [enc.encode(solAddress(owner)), enc.encode(solAddress(tokenProgram)), enc.encode(solAddress(mint))],
  });
  return pda;
}

/**
 * Checks the transaction the wallet signed by its outcome, as the x402 exact SVM scheme does,
 * not by comparing it with the one we built (wallets such as Phantom add their own instructions):
 *  - no address lookup tables (every account must be visible; §2.1.2),
 *  - only the payer and the facilitator sign, and the facilitator is the fee payer (§2.1.4),
 *  - the facilitator appears in no instruction (§2.1.1),
 *  - exactly one TransferChecked, and it is the payment shown to the user: this mint, from the payer,
 *    to payTo's token account, for exactly this amount (§1.2, §1.4),
 *  - every other instruction is a compute-budget limit/price, a memo or Lighthouse (the programs the
 *    reference facilitator accepts for standard wallets, §2.2.1, §3.1), so nothing else can touch the
 *    payer's funds; with extra.memo, exactly one memo carrying it (§3.1).
 * Returns the reason when it fails.
 */
/**
 * What the wallet changed between the transaction we built and the one it signed: the transaction
 * version, the recent blockhash and the number of instructions, e.g.
 * "version 0 → 0 · blockhash replaced · instructions 4 → 8". Adding instructions (Lighthouse) and
 * replacing the blockhash are separate changes and are reported separately.
 */
function readSolanaMessage(bytes: Uint8Array) {
  try {
    const m: any = getCompiledTransactionMessageDecoder().decode(bytes);
    return { version: String(m.version), blockhash: String(m.lifetimeToken ?? ""), count: m.instructions?.length ?? m.numInstructions ?? "?" };
  } catch {
    return null;
  }
}

/** The recent blockhash of the transaction we built and of the one the wallet signed, to look up later. */
export function solanaBlockhashes(built: Uint8Array, signed: Uint8Array): { built: string | null; signed: string | null } {
  return { built: readSolanaMessage(built)?.blockhash || null, signed: readSolanaMessage(signed)?.blockhash || null };
}

export function solanaWalletChanges(built: Uint8Array, signed: Uint8Array): string {
  const a = readSolanaMessage(built);
  const b = readSolanaMessage(signed);
  if (!a || !b) return "unreadable";
  return [
    `version ${a.version} → ${b.version}`,
    a.blockhash === b.blockhash ? "blockhash kept" : "blockhash replaced",
    `instructions ${a.count} → ${b.count}`,
  ].join(" · ");
}

/** What a signed Solana transaction contains, for error messages: each instruction's program, first data byte and whether it reads the fee payer. */
export function describeSolanaMessage(message: Uint8Array, feePayer: string): string {
  try {
    const m: any = getCompiledTransactionMessageDecoder().decode(message);
    if (!Array.isArray(m.instructions)) return `version ${m.version}, ${m.numInstructions ?? "?"} instructions`;
    const keys: string[] = m.staticAccounts;
    return m.instructions
      .map((ix: any, i: number) => {
        const program = keys[ix.programAddressIndex];
        const name =
          { [COMPUTE_BUDGET_PROGRAM]: "budget", [MEMO_PROGRAM]: "memo", [LIGHTHOUSE_PROGRAM]: "lighthouse", [TOKEN_PROGRAM]: "token", [TOKEN_2022_PROGRAM]: "token2022" }[program] ??
          program.slice(0, 8);
        const reads = (ix.accountIndices ?? []).some((k: number) => keys[k] === feePayer) ? "+feePayer" : "";
        return `${i}:${name}(${ix.data?.[0] ?? "-"})${reads}`;
      })
      .join(" ");
  } catch {
    return "unreadable";
  }
}

/** Lighthouse instruction names by their first data byte (lighthouse-sdk 3.0.0, LighthouseInstruction). */
const LIGHTHOUSE_INSTRUCTIONS = [
  "MemoryWrite", "MemoryClose", "AssertAccountData", "AssertAccountDataMulti", "AssertAccountDelta", "AssertAccountInfo",
  "AssertAccountInfoMulti", "AssertMintAccount", "AssertMintAccountMulti", "AssertTokenAccount", "AssertTokenAccountMulti",
  "AssertStakeAccount", "AssertStakeAccountMulti", "AssertUpgradeableLoaderAccount", "AssertUpgradeableLoaderAccountMulti",
  "AssertSysvarClock", "AssertMerkleTreeAccount", "AssertBubblegumTreeConfigAccount",
];

/**
 * The signed transaction in full, to report what a wallet added: every instruction in order with its program, its
 * data and each account with its role (fee payer, payer, pay-to, their token accounts, the mint) and whether it signs
 * or is writable. The message itself (no signatures) is kept too, to decode it elsewhere.
 */
export async function describeSolanaDetail(message: Uint8Array, want: SolanaPaymentExpectation) {
  try {
    const m: any = getCompiledTransactionMessageDecoder().decode(message);
    if (!Array.isArray(m.instructions)) return { version: m.version, message_base64: getBase64Decoder().decode(message) };
    const keys: string[] = m.staticAccounts;
    const h = m.header;
    const signers = h.numSignerAccounts;
    const writable = (i: number) => (i < signers ? i < signers - h.numReadonlySignerAccounts : i < keys.length - h.numReadonlyNonSignerAccounts);
    const tokenProgram = keys.includes(TOKEN_2022_PROGRAM) ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
    const roles: Record<string, string> = {
      [want.feePayer]: "facilitator fee payer",
      [want.payer]: "payer (user)",
      [want.payTo]: "pay-to (seller)",
      [want.asset]: "token mint",
      [await ataOf(want.payer, want.asset, tokenProgram)]: "payer's token account",
      [await ataOf(want.payTo, want.asset, tokenProgram)]: "pay-to's token account",
    };
    const names: Record<string, string> = { [COMPUTE_BUDGET_PROGRAM]: "ComputeBudget", [MEMO_PROGRAM]: "Memo", [LIGHTHOUSE_PROGRAM]: "Lighthouse", [TOKEN_PROGRAM]: "Token", [TOKEN_2022_PROGRAM]: "Token-2022" };
    return {
      version: m.version,
      fee_payer: keys[0],
      message_base64: getBase64Decoder().decode(message),
      instructions: m.instructions.map((ix: any, i: number) => {
        const program = keys[ix.programAddressIndex];
        const data = Buffer.from(ix.data ?? []);
        return {
          index: i,
          program,
          program_name: names[program] ?? null,
          ...(program === LIGHTHOUSE_PROGRAM ? { lighthouse_instruction: LIGHTHOUSE_INSTRUCTIONS[data[0]] ?? `unknown (${data[0]})` } : {}),
          data_hex: data.toString("hex"),
          accounts: (ix.accountIndices ?? []).map((k: number) => ({ address: keys[k], role: roles[keys[k]] ?? names[keys[k]] ?? null, signer: k < signers, writable: writable(k) })),
        };
      }),
    };
  } catch (e) {
    return { error: `unreadable (${(e as Error).message})` };
  }
}

export async function solanaPaymentProblem(message: Uint8Array, want: SolanaPaymentExpectation): Promise<string | null> {
  let m: any;
  try {
    m = getCompiledTransactionMessageDecoder().decode(message);
  } catch {
    return "the transaction could not be read";
  }
  if (!Array.isArray(m.instructions)) return `the wallet returned a version ${m.version} transaction, which this check cannot read`;
  const keys: string[] = m.staticAccounts;
  if (m.addressTableLookups?.length) return "it uses address lookup tables";
  if (keys[0] !== want.feePayer) return "the fee payer is not the facilitator";
  const signers = keys.slice(0, m.header.numSignerAccounts);
  if (signers.length !== 2 || !signers.includes(want.payer)) return "it needs signers other than you and the facilitator";

  let transfers = 0;
  const memos: string[] = [];
  for (const ix of m.instructions) {
    const program = keys[ix.programAddressIndex];
    const accounts: string[] = (ix.accountIndices ?? []).map((i: number) => keys[i]);
    const data = Buffer.from(ix.data ?? []);
    if (program === want.feePayer) return "the facilitator is called as a program";
    if (program === LIGHTHOUSE_PROGRAM) {
      // Only Lighthouse assertions (first byte 2..17) may be added; MemoryWrite (0), MemoryClose (1),
      // empty and unknown variants can change state and are refused (x402 exact SVM spec, guard
      // instructions). Phantom's assertions may read the fee payer (to check it keeps its SOL). They
      // cannot move funds, so they are let through: whether the facilitator accepts them is its own
      // policy, and facilitators differ.
      if (data.length === 0 || data[0] < 2 || data[0] > 17) return "it has a Lighthouse instruction that is not an assertion";
      continue;
    }
    if (accounts.includes(want.feePayer)) return "the facilitator appears in an instruction";
    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (data[0] !== 2 && data[0] !== 3) return "it has a compute-budget instruction other than limit/price";
      continue;
    }
    if (program === MEMO_PROGRAM) {
      memos.push(data.toString("utf8"));
      continue;
    }
    if (program === TOKEN_PROGRAM || program === TOKEN_2022_PROGRAM) {
      if (data[0] !== 12 || data.length !== 10 || accounts.length < 4) return "it has a token instruction other than the payment";
      const [, mint, dest, authority] = accounts;
      const amount = data.readBigUInt64LE(1).toString();
      if (mint !== want.asset || authority !== want.payer || amount !== want.amount || dest !== (await ataOf(want.payTo, want.asset, program))) {
        return "it has a token transfer that is not the payment shown";
      }
      transfers++;
      continue;
    }
    return `it calls a program that is not allowed (${program})`;
  }
  if (transfers !== 1) return transfers ? "it pays more than once" : "it has no payment";
  if (want.memo !== undefined && (memos.length !== 1 || memos[0] !== want.memo)) return "the seller's memo is missing";
  return null;
}

/**
 * Some wallets return the recovery id v as 0/1; the USDC contract (ecrecover) and facilitators expect
 * 27/28. Other values are left as they are.
 */
export function normalizeEvmSignature(signature: string): string {
  const v = parseInt(signature.slice(-2), 16);
  return v === 0 || v === 1 ? signature.slice(0, -2) + (v + 27).toString(16) : signature;
}

/** What was signed and sent on Base: the typed data given to the wallet, the signature's v and the authorization sent to the seller. */
export function evmPaymentRecord(typedDataJson: string, payment: ExactPayment) {
  const p = (payment.payload as any)?.payload ?? {};
  const sig = typeof p.signature === "string" ? p.signature : "";
  return {
    typed_data: fromJson<any>(typedDataJson),
    signature_v: sig.length === 132 ? parseInt(sig.slice(-2), 16) : null,
    authorization: p.authorization ?? null,
  };
}

async function attachSignature(
  b: BuildRecord,
  payer: string,
  signature: string,
  signedTx?: string,
  want?: SolanaPaymentExpectation,
  reader: (network: string) => ChainReader = chainReader,
): Promise<ExactPayment> {
  if (b.family === "lightning") {
    // Lightning: the wallet already paid; the preimage proves it. Checked against the invoice's payment hash before
    // anything is sent, then sent with exactly the accepted terms (the original invoice) and the same URL.
    const preimage = signature.trim();
    if (!b.lightning || !preimageMatches(preimage, b.lightning.paymentHash)) {
      throw new FlowError("This preimage does not match the invoice's payment hash, so nothing was sent to the seller. Check that the payment completed, then paste its preimage again.");
    }
    return lightningPaymentHeaders(fromJson<Prepared>(b.prep), preimage, b.lightning.paymentHash);
  }
  const payload = fromJson<Record<string, any>>(b.payload);
  if (b.family === "solana") {
    let sig: Uint8Array;
    try {
      sig = new Uint8Array(getBase58Encoder().encode(signature));
    } catch {
      throw new FlowError("Could not read the wallet's signature. Nothing was paid.");
    }
    const built = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(payload.payload.transaction)));
    if (getBase64Decoder().decode(built.messageBytes) !== b.messageBytes) throw new FlowError("This does not match the prepared payment. Nothing was paid.", 500);
    // The transaction the wallet actually signed (wallets may add their own instructions), checked by its outcome.
    let tx = built;
    if (signedTx) {
      try {
        tx = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(signedTx)));
      } catch {
        throw new FlowError("Could not read the transaction the wallet returned. Nothing was paid.");
      }
    }
    const changes = solanaWalletChanges(new Uint8Array(built.messageBytes), new Uint8Array(tx.messageBytes));
    const problem = await solanaPaymentProblem(new Uint8Array(tx.messageBytes), want!);
    if (problem) {
      const shape = describeSolanaMessage(new Uint8Array(tx.messageBytes), want!.feePayer);
      const bh = solanaBlockhashes(new Uint8Array(built.messageBytes), new Uint8Array(tx.messageBytes));
      console.log(`[agentpay402] refused signed payment: ${problem} | ${changes} | blockhash ${bh.built} → ${bh.signed} | ${shape}`);
      console.log(`[agentpay402] refused signed payment detail ${JSON.stringify(await describeSolanaDetail(new Uint8Array(tx.messageBytes), want!))}`);
      throw new FlowError(`The signed transaction does not match the payment shown (${problem} | ${changes} | ${shape}). Nothing was paid.`);
    }
    if (sig.length !== 64 || !verify(null, new Uint8Array(tx.messageBytes), ed25519Key(payer), sig)) {
      throw new FlowError("This is not the chosen wallet's signature for this payment. Nothing was paid.");
    }
    const signers: Record<string, unknown> = {};
    for (const k of Object.keys(tx.signatures)) signers[k] = k === payer ? sig : null;
    payload.payload.transaction = getBase64Decoder().decode(getTransactionEncoder().encode({ ...tx, signatures: signers } as any));
  } else {
    if (!/^0x[0-9a-fA-F]+$/.test(signature) || signature.length < 132) throw new FlowError("Could not read the wallet's signature. Nothing was paid.");
    const td = fromJson<any>(b.typedData!);
    // A plain wallet (EOA): a 65-byte signature that recovers to the payer.
    let eoa = false;
    if (signature.length === 132) {
      const normalized = normalizeEvmSignature(signature);
      const recovered = await recoverTypedDataAddress({ ...td, signature: normalized as `0x${string}` }).catch(() => null);
      if (recovered && getAddress(recovered) === getAddress(payer)) {
        signature = normalized;
        eoa = true;
      }
    }
    if (!eoa) {
      // A smart-contract wallet (e.g. Crossmint): its own isValidSignature (ERC-1271) must accept the signature, as
      // USDC does on chain. An ERC-6492 wrapper is removed: the wallet is already deployed.
      const network = fromJson<Prepared>(b.prep).selected.network;
      const check = await checkSmartWalletSignature(getAddress(payer) as `0x${string}`, td, signature as `0x${string}`, reader(network));
      if (!check.ok) {
        // A 65-byte signature from a plain wallet (no code) that is not the payer's: the wrong account signed.
        throw new FlowError(check.reason !== "rpc_unavailable" && signature.length === 132 ? "This is not the chosen wallet's signature. Nothing was paid." : check.message);
      }
      signature = check.signature;
    }
    payload.payload.signature = signature;
  }
  return { headers: new x402HTTPClient(new x402Client()).encodePaymentSignatureHeader(payload as any), payload };
}

export async function signAndPay(id: string, token: string | null, signature: string, deps: FlowDeps, signedTx?: string, setupTx?: string) {
  const signedAt = Date.now();
  if (token && !(await deps.store.get(K.pending(id)))) {
    const late = await latePreimage(id, token, signature, deps);
    if (late) return { status: late.status, paid: late.paid, explorer: null, message: late.message };
  }
  const rec = await pendingFor(id, token, deps);
  if (rec.destination) return reportDeposit(rec, signature, deps);
  let b = await deps.store.get<BuildRecord>(K.build(id));
  if (!b) throw new FlowError("The payment is not prepared, or too much time has passed. Press again.", 409);
  if (b.family === "lightning") {
    // The proof may be for an invoice issued earlier for this link: use the one whose payment hash it matches.
    const preimage = signature.trim().toLowerCase();
    const match = [{ prep: b.prep, lightning: b.lightning! }, ...(b.issued ?? [])].find((e) => e.lightning && preimageMatches(preimage, e.lightning.paymentHash));
    if (match) b = { ...b, prep: match.prep, lightning: match.lightning };
    signature = preimage;
  }
  const prepForCheck = fromJson<Prepared>(b.prep);
  const extra = (prepForCheck.selected.raw as { extra?: { feePayer?: string; memo?: string } }).extra ?? {};
  const want: SolanaPaymentExpectation | undefined =
    b.family === "solana"
      ? { payer: rec.payer, feePayer: String(extra.feePayer ?? ""), payTo: rec.payTo, asset: rec.asset, amount: rec.amount, memo: extra.memo }
      : undefined;
  const payment = await attachSignature(b, rec.payer, signature, signedTx, want, deps.chainReader);

  // At most once per request id, from here on.
  if (!(await deps.store.setIfAbsent(K.lock(id), Date.now(), LOCK_TTL_S))) throw new FlowError("This payment is being processed.", 409);
  const prep = fromJson<Prepared>(b.prep);
  const requester = await requesterFor(rec.params, deps);
  let result: Record<string, any>;
  const sentAt = Date.now();
  // Kept until the outcome is known, so it can be settled from the chain if this request never finishes.
  let payerKey: PayerKey | null = null;
  try {
    payerKey = payerKeyOf(payment.payload, prep.selected, rec.payer);
  } catch {
    payerKey = null;
  }
  const sent: SentRecord = {
    rec,
    payerKey: payerKey ? toJson(payerKey) : null,
    priceMicros: String(SpendGuard.charge(prep.cfg, prep.selected.priceMicros ?? 0n, prep.selected.currency ?? "USD")),
    currency: prep.selected.currency ?? "USD",
    sentAt,
    landBy: landDeadline(b, payment),
  };
  await deps.store.set(K.sent(id), sent, SENT_TTL_S);
  // Counted before it is sent, in one step with the limit check: other payments may have been made since this one was
  // prepared. A Lightning payment is already made (the preimage proves it), so it is counted whatever the total is.
  const currency = prep.selected.currency ?? "USD";
  let within: boolean;
  try {
    within = await reserveSpend(deps, rec, BigInt(sent.priceMicros), currency, b.family === "lightning" ? null : SpendGuard.total(prep.cfg, currency));
  } catch (err) {
    console.error(`[agentpay402] could not reserve ${id}: ${(err as Error).message}`);
    await deps.store.del(K.sent(id));
    await deps.store.del(K.lock(id));
    throw new FlowError(
      b.family === "lightning"
        ? "The proof of payment could not be recorded, so it was not sent to the seller yet. Do not pay again: send the same preimage again."
        : "The payment was signed but not sent: the 24-hour limit could not be checked. Nothing was paid. Press again.",
      503,
    );
  }
  if (!within) {
    const message = "The payment was signed but not sent, because it would go over your 24-hour limit. Nothing was paid.";
    await finishWith(rec, { url: rec.input.url, status: "blocked", blocked_reason: "over_cap", paid: false, message }, deps);
    return { status: "blocked", paid: false, explorer: null, message };
  }
  let failed: Record<string, any> | null = null;
  try {
    result = await requester.payPrepared(prep, payment);
  } catch (err) {
    // Sent, but no answer (timeout or network error): never re-send; the chain decides below.
    failed = { message: `${(err as Error).message}`, ...(err instanceof PaymentError ? err.details : {}) };
    result = { url: rec.input.url, status: "processing", paid: null, settlement: "unknown", ...failed };
  }
  if (b.family === "evm" && b.typedData) {
    result.evm_payment = JSON.parse(JSON.stringify(evmPaymentRecord(b.typedData, payment), (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
    console.log(`[agentpay402] evm payment ${JSON.stringify({ id, status: result.status, refusal_reason: result.refusal_reason, ...result.evm_payment })}`);
  }
  const iso = (t?: number) => (t ? new Date(t).toISOString() : null);
  // When each step happened, to tell where a slow payment spent its time.
  result.timing = { built_at: iso(b.builtAt), signed_at: iso(signedAt), sent_at: iso(sentAt), result_at: iso(Date.now()) };
  // A smart wallet (Crossmint) put on chain on the page just before this payment: its setup transaction.
  if (setupTx && /^0x[0-9a-fA-F]{64}$/.test(setupTx)) {
    result.wallet_setup = { tx: setupTx, explorer: CHAINS[prep.selected.network]?.explorerTx(setupTx) ?? null, note: "The wallet was deployed on chain just before this payment (one time)." };
  }
  if (want) {
    const builtMsg = new Uint8Array(getBase64Encoder().encode(b.messageBytes!));
    result.signed_transaction_shape = describeSolanaMessage(signedMessageOf(payment), want.feePayer);
    result.signed_transaction_detail = await describeSolanaDetail(signedMessageOf(payment), want);
    result.wallet_changes = solanaWalletChanges(builtMsg, signedMessageOf(payment));
    result.blockhash = solanaBlockhashes(builtMsg, signedMessageOf(payment));
  }
  if (failed) {
    const { url: _u, status: _s, paid: _p, settlement: _st, ...diagnostics } = result;
    await deps.store.set(K.sent(id), { ...sent, diagnostics }, SENT_TTL_S);
    result = { ...diagnostics, ...(await resolveSent(id, deps, true)) };
    return {
      status: result.status,
      paid: result.paid,
      explorer: result.tx?.explorer ?? null,
      message: result.message,
      wallet_changes: result.wallet_changes,
      blockhash: result.blockhash,
      evm_payment: result.evm_payment,
      timing: result.timing,
    };
  }
  if (b.family === "lightning") {
    const delivered = result.status === "fulfilled" || result.status === "recovered_by_retry";
    result.lightning = {
      protocol: fromJson<Prepared>(b.prep).selected.scheme === L402_SCHEME ? "l402" : "lnbtc",
      payment_hash: b.lightning!.paymentHash,
      delivered,
      // The preimage is the bearer proof of payment: shown only when the data did not arrive, to take up with the seller.
      ...(delivered ? {} : { preimage: signature.trim() }),
      proof: "SHA-256(preimage) equals the invoice's payment hash: paid.",
      ...(delivered ? {} : { note: "Paid but not delivered. Lightning has no refund; the preimage and the original invoice are the proof of payment, to take up with the seller." }),
    };
  }
  // Nothing was paid: it no longer counts. Paid, or not known, it stays reserved.
  if (result.paid === false) await deps.store.release(K.spent(rec.payer), id);
  await finishWith(rec, result, deps);
  return {
    status: result.status,
    paid: result.paid,
    explorer: result.tx?.explorer ?? null,
    message: result.message,
    seller_error: result.status === "rejected_by_seller" ? sellerError(result.body) : undefined,
    signed_transaction_shape: result.signed_transaction_shape,
    wallet_changes: result.wallet_changes,
    blockhash: result.blockhash,
    evm_payment: result.evm_payment,
    refusal_reason: result.refusal_reason,
    timing: result.timing,
  };
}

// ------------------------------------------------------------------ NEAR Intents (USDC sent from Arbitrum)

interface NearRecord {
  rec: PendingRecord;
  /** The 402's resource, sent back with every payload. */
  resource: unknown;
  /** The quoted entry of the second 402: the deposit address, the amount and the token that redeems it. */
  quoted: RawEntry;
  quotedAt: number;
  /** Arbitrum's block when the quote was made: a deposit is looked up from here. */
  fromBlock: number | null;
  /** The deposit's transaction, and when it was reported. */
  tx?: string;
  sentAt?: number;
  /** The user rejected the payment after the deposit address was shown: kept only to look for a transfer. */
  rejected?: boolean;
}

/**
 * How long one try waits for the seller. Longer than a seller's function usually runs (60 seconds): the facilitator accepts
 * a deposit once, so an answer that comes after we stopped waiting would be lost.
 */
const DELIVERY_WAIT_MS = 65_000;
/** A deposit not seen on chain this long after the quote's deadline was never sent. */
const DEPOSIT_GONE_MS = 10 * 60_000;

const readEvm = (deps: FlowDeps): EvmRead =>
  deps.evmRead ?? (async (network, method, params) => (await rpcCall<any>(network, method, params, { attempts: 1, timeoutMs: 8000 })).result);

const nearPrice = (n: NearRecord) => {
  const asset = CHAINS[n.rec.network].assets.find((a) => a.address.toLowerCase() === String(n.quoted.asset).toLowerCase())!;
  return { micros: atomicToMicros(BigInt(n.quoted.amount), asset.decimals), text: formatAssetAmount(atomicToMicros(BigInt(n.quoted.amount), asset.decimals), asset) };
};

/** What the approval page shows and sends. */
const nearForPage = (n: NearRecord) => ({
  family: "near-intents",
  deposit: depositCall(n.quoted),
  amount: nearPrice(n).text,
  depositAddress: n.quoted.payTo,
  sellerReceives: destinationText(n.rec.destination!),
  recipient: n.rec.destination!.recipient,
  refundTo: n.rec.payer,
  deadline: Date.parse(n.quoted.extra.refundDeadline),
  ...(n.tx ? { sentTx: n.tx } : {}),
});

/** One quote per link: asks the seller for the deposit address, checks it against what was shown, and keeps it. */
async function buildDeposit(rec: PendingRecord, deps: FlowDeps) {
  const lock = `ap:nq:${rec.id}`;
  if (!(await deps.store.setIfAbsent(lock, 1, 60))) throw new FlowError("The payment is being prepared. Press again in a moment.", 409);
  try {
    let prev = await deps.store.get<NearRecord>(K.near(rec.id));
    if (prev) {
      // Sent already, but the page did not report it (reloaded, closed): never offer to send again.
      if (!prev.tx && prev.fromBlock !== null) {
        const found = await findDeposit(readEvm(deps), prev.quoted, prev.fromBlock).catch(() => null);
        if (found) prev = await keepDeposit(prev, found, deps);
      }
      if (!prev.tx && Date.parse(prev.quoted.extra.refundDeadline) - Date.now() < MIN_DEPOSIT_WINDOW_MS) {
        throw new FlowError("The time to send has passed. Do not send now. Ask your AI agent for a new link.", 409);
      }
      return nearForPage(prev);
    }

    const requester = await requesterFor(rec.params, deps);
    const prep = await requester.prepare(rec.input);
    if (prep.kind === "result") {
      await finishWith(rec, prep.result, deps);
      throw new FlowError("Stopped by a check before paying. Nothing was paid. Go back to your AI agent to see why.", 409);
    }
    const sel = prep.selected;
    const stop = async (reason: string, message: string, extra: Record<string, unknown> = {}) => {
      await finishWith(rec, { url: rec.input.url, status: "blocked", blocked_reason: reason, paid: false, message: `${message} Nothing was paid.`, ...extra }, deps);
      return new FlowError(`${message} Nothing was paid.`, 409);
    };
    // The estimate may move between two 402s; what the seller receives may not.
    if (sel.network !== rec.network || sel.asset?.toLowerCase() !== rec.asset.toLowerCase() || !sameTerms(sel.extra.destination, rec.destination)) {
      throw await stop("offer_changed", "The seller's terms changed from what is shown.");
    }

    // Before asking for a deposit address: enough USDC, and ETH for the gas of the transfer.
    const read = readEvm(deps);
    const owner = rec.payer.slice(2).toLowerCase().padStart(64, "0");
    const [usdc, eth, block] = await Promise.all([
      read(rec.network, "eth_call", [{ to: rec.asset, data: `0x70a08231${owner}` }, "latest"]).then(BigInt).catch(() => null),
      read(rec.network, "eth_getBalance", [rec.payer, "latest"]).then(BigInt).catch(() => null),
      read(rec.network, "eth_blockNumber", []).then(Number).catch(() => null),
    ]);
    const chain = CHAINS[rec.network].name;
    if (usdc !== null && usdc < BigInt(sel.amount!)) {
      throw new FlowError(`${rec.payer} has ${formatMicros(usdc)} USDC on ${chain}, and this payment needs about ${formatMicros(BigInt(sel.amount!))}. Nothing was paid. Add USDC, then press again.`, 409);
    }
    if (eth === 0n) throw new FlowError(`${rec.payer} has no ETH on ${chain} to pay the transaction's gas. Nothing was paid. Add a little ETH, then press again.`, 409);

    const first = sel.raw as RawEntry;
    const resource = prep.rawPaymentRequired.resource ?? { url: rec.input.url };
    let answer;
    try {
      answer = await requester.exchange(rec.input, quoteHeaders(resource, first, rec.payer), 30_000);
    } catch (err) {
      throw new FlowError(`The seller did not answer the request for a deposit address (${(err as Error).message}). Nothing was paid. Press again.`, 502);
    }
    const quoted = quotedEntry(answer.paymentRequired?.accepts ?? []);
    if (!quoted) {
      const why = answer.paymentRequired?.error ?? sellerError(answer.body.body);
      throw new FlowError(`The seller did not give a deposit address (HTTP ${answer.status}${why ? `: ${why}` : ""}). Nothing was paid. Press again later.`, 502);
    }
    const problem = quoteProblem(first, quoted, Date.now());
    if (problem) {
      console.log(`[agentpay402] refused quote for ${rec.id}: ${problem}`);
      throw await stop("offer_changed", `The seller's quote was refused: ${problem}.`);
    }
    const n: NearRecord = { rec, resource, quoted, quotedAt: Date.now(), fromBlock: block };
    const price = nearPrice(n);
    // The owner's limits apply to the quoted amount, not to the estimate.
    try {
      requester.checkAmount(prep.cfg, price.micros, "USD");
    } catch (err) {
      throw await stop("over_cap", (err as Error).message);
    }
    n.rec = { ...rec, amount: quoted.amount, price: price.text, priceUsd: formatMicros(price.micros), state: "signing", expiresAt: Date.parse(quoted.extra.refundDeadline) };
    // The user sends it from their own wallet, so the limit is checked and the amount counted before the deposit address
    // is shown. If no transfer is found after the time to send, it is taken off.
    const askFrom = Date.parse(quoted.extra.refundDeadline) + DEPOSIT_GONE_MS;
    if (!(await reserveSpend(deps, n.rec, price.micros, "USD", SpendGuard.total(prep.cfg, "USD"), { askFrom }))) {
      throw await stop("over_cap", `Price ${price.text} would exceed the 24-hour limit.`);
    }
    // Kept before the user sends: without the token in it, a delivered payment could not be redeemed.
    await deps.store.set(K.near(rec.id), n, nearTtl(n));
    await deps.store.set(K.pending(rec.id), n.rec, Math.ceil((n.rec.expiresAt - Date.now()) / 1000) + RESULT_TTL_S);
    return nearForPage(n);
  } finally {
    await deps.store.del(lock);
  }
}

const nearTtl = (n: NearRecord) => Math.max(3600, Math.ceil((tokenExpiry(n.quoted.extra.operationToken) - Date.now()) / 1000) + 3600);

/** Keeps the deposit's transaction before anything else, and counts it against the 24-hour limit once. */
async function keepDeposit(n: NearRecord, tx: string, deps: FlowDeps): Promise<NearRecord> {
  const next: NearRecord = { ...n, tx: tx.toLowerCase(), sentAt: n.sentAt ?? Date.now() };
  await deps.store.set(K.near(n.rec.id), next, nearTtl(n));
  // A payment made before reservations had ids was counted under this flag, without its id.
  if (!(await deps.store.get(`ap:ns:${n.rec.id}`))) await reserveSpend(deps, n.rec, nearPrice(n).micros, "USD", null);
  return next;
}

/** The page reports the transaction the wallet sent. Reporting it again only asks for the outcome again. */
async function reportDeposit(rec: PendingRecord, tx: string, deps: FlowDeps) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) throw new FlowError("Could not read the transaction the wallet returned.");
  const n = await deps.store.get<NearRecord>(K.near(rec.id));
  if (!n) throw new FlowError("The payment is not prepared, or too much time has passed.", 409);
  const r = await redeemDeposit(n.tx === tx.toLowerCase() ? n : await keepDeposit(n, tx, deps), deps);
  return { status: r.status, paid: r.paid, explorer: r.tx?.explorer ?? null, message: r.message };
}

/** get_x402_result for a NEAR Intents payment: null when this request has no quote. */
async function nearResult(id: string, deps: FlowDeps): Promise<Record<string, any> | null> {
  let n = await deps.store.get<NearRecord>(K.near(id));
  if (!n || n.rejected) return null;
  if (!n.tx) {
    // The page did not report a transaction (it was closed, or the user has not sent yet): the chain tells.
    let found: string | null | undefined;
    if (n.fromBlock !== null) found = await findDeposit(readEvm(deps), n.quoted, n.fromBlock).catch(() => undefined);
    if (found) n = await keepDeposit(n, found, deps);
    else {
      const over = Date.now() > Date.parse(n.quoted.extra.refundDeadline) + DEPOSIT_GONE_MS;
      if (over && found === null) {
        await deps.store.release(K.spent(n.rec.payer), id);
        await deps.store.del(K.near(id));
        return { request_id: id, status: "expired", paid: false, message: "The time to send passed and no transfer reached the deposit address. Nothing was paid." };
      }
      return {
        request_id: id,
        status: over ? "processing" : "awaiting_approval",
        paid: over ? null : undefined,
        message: over ? "Whether the user sent the deposit could not be read from the chain. Ask again in a minute." : "The user has not sent the payment yet.",
        expires_at: n.quoted.extra.refundDeadline,
      };
    }
  }
  const r = await redeemDeposit(n, deps);
  return { request_id: id, ...r, ...(r.status === "fulfilled" ? { next_step: RESULT_NEXT_STEP } : {}) };
}

/**
 * Presents the deposit to the seller: the same quote and transaction every time, never a new transfer. The data comes
 * once the seller's facilitator has seen the delivery; until then the payment stays "processing".
 */
async function redeemDeposit(n: NearRecord, deps: FlowDeps): Promise<Record<string, any>> {
  const id = n.rec.id;
  const url = n.rec.input.url;
  const seller = destinationText(n.rec.destination!);
  const network = n.rec.network;
  const details = {
    deposit_tx: n.tx!,
    deposit_address: n.quoted.payTo,
    sent: nearPrice(n).text,
    seller_receives: seller,
    refund_to: n.rec.payer,
    refund_deadline: n.quoted.extra.refundDeadline,
  };
  const tx = { network, tx: n.tx!, explorer: CHAINS[network].explorerTx(n.tx!) };
  const waiting = (message: string, status?: unknown) => ({
    url,
    status: "processing",
    paid: null,
    tx,
    near_intents: { ...details, ...(status ? { delivery_status: status } : {}) },
    message: `${message} Call get_x402_result again in about 20 seconds. Do not request or send another payment for this.`,
  });
  const lock = `ap:x:${id}`;
  if (!(await deps.store.setIfAbsent(lock, 1, 110))) return waiting("The deposit was sent and its delivery is being checked.");
  try {
    const done = await deps.store.get<Record<string, any>>(K.result(id));
    if (done) return done;
    const finish = async (result: Record<string, any>) => {
      const now = Date.now();
      const full: Record<string, any> = {
        url,
        tx,
        ...result,
        near_intents: { ...details, ...result.near_intents },
        timing: {
          quoted_at: new Date(n.quotedAt).toISOString(),
          sent_at: new Date(n.sentAt!).toISOString(),
          result_at: new Date(now).toISOString(),
          seconds_from_send: Math.round((now - n.sentAt!) / 1000),
        },
      };
      if (full.paid === false) await deps.store.release(K.spent(n.rec.payer), id, { m: nearPrice(n).micros.toString() });
      await finishWith(n.rec, full, deps);
      await deps.store.del(K.near(id));
      console.log(`[agentpay402] near-intents ${JSON.stringify({ id, status: full.status, paid: full.paid, reason: full.reason, near_intents: full.near_intents, timing: full.timing })}`);
      return full;
    };
    const read = readEvm(deps);
    const requester = await requesterFor(n.rec.params, deps);
    let a;
    try {
      a = await requester.exchange(n.rec.input, transferHeaders(n.resource, n.quoted, n.tx!), DELIVERY_WAIT_MS);
    } catch (err) {
      console.log(`[agentpay402] near-intents ${id}: no answer (${(err as Error).message})`);
      return Date.now() > tokenExpiry(n.quoted.extra.operationToken) ? finish(undelivered("The seller never answered")) : waiting("The deposit was sent; the seller has not answered yet.");
    }
    const receipt = a.receipt as Record<string, any> | undefined;
    const body = { http_status: a.status, body: a.body.body, content_type: a.body.contentType, encoding: a.body.encoding, truncated: a.body.truncated, body_sha256: a.body.body_sha256 };
    const payment = receipt ? { payment: { settlement_header: receipt } } : {};
    const reason = String(receipt?.errorReason ?? "");
    const settled = receipt?.success === true;
    if (settled || (a.status >= 200 && a.status < 300)) {
      const delivered = a.status >= 200 && a.status < 300;
      const out = receipt?.extra?.destinationTxHash;
      const seen = await depositState(read, n.quoted, n.tx!);
      return finish({
        status: delivered ? "fulfilled" : "not_delivered",
        ...body,
        paid: true,
        settlement: seen === "found" ? "verified" : "unknown",
        ...payment,
        near_intents: typeof out === "string" ? { delivery_tx: out, delivery_explorer: CHAINS[n.rec.destination!.network]?.explorerTx(out) } : {},
        ...(delivered ? {} : { message: `The seller was paid (${seller}) but did not return the data (HTTP ${a.status}).` }),
      });
    }
    function undelivered(what: string) {
      return { status: "not_delivered", paid: true, message: `${what}. The deposit was sent, and no data was returned.` };
    }
    if (reason === "invalid_exact_near_intents_payment_failed") {
      const status = String(receipt?.extra?.status ?? "");
      return finish({
        status: "not_delivered",
        reason,
        paid: status !== "REFUNDED",
        ...payment,
        near_intents: { delivery_status: status },
        message:
          status === "REFUNDED"
            ? `The delivery to the seller did not go through, and the deposit was returned to ${n.rec.payer} on ${CHAINS[network].name}, less 1Click's refund fee. The seller was not paid.`
            : `The delivery to the seller did not go through (${status || "unknown"}), and the deposit was not returned automatically. The deposit address and transaction are the proof to take up with NEAR Intents (1Click) support.`,
      });
    }
    const inDoubt = !reason || reason === "settlement_pending" || reason === "invalid_exact_transaction_proof_transaction_not_found";
    if (!inDoubt) return finish({ ...undelivered(reason === "duplicate_settlement" ? "The seller says this deposit was already used for a delivery" : `The seller refused the deposit (${reason})`), reason, ...body, ...payment });

    // Not final. A transaction that failed or was replaced in the wallet is found on chain.
    if (reason !== "settlement_pending") {
      const state = await depositState(read, n.quoted, n.tx!);
      if (state !== "found" && n.fromBlock !== null) {
        const other = await findDeposit(read, n.quoted, n.fromBlock).catch(() => undefined);
        if (other && other.toLowerCase() !== n.tx) {
          await keepDeposit(n, other, deps);
          return waiting("The wallet replaced the transaction; the new one is being checked.");
        }
        if (other === null && (state === "failed" || Date.now() > Date.parse(n.quoted.extra.refundDeadline) + DEPOSIT_GONE_MS)) {
          return finish({ status: "no_response", paid: false, settlement: "not_found", message: "The transfer did not go through on chain. Nothing was paid except the transaction's gas." });
        }
      }
    }
    if (Date.now() > tokenExpiry(n.quoted.extra.operationToken)) return finish(undelivered("The seller did not confirm the delivery in time"));
    return waiting("The deposit was sent; its delivery to the seller is not finished yet.", receipt?.extra?.status);
  } finally {
    await deps.store.del(lock);
  }
}

interface SentRecord {
  rec: PendingRecord;
  /** bigint-safe JSON of the PayerKey, or null if it could not be read. */
  payerKey: string | null;
  priceMicros: string;
  /** Currency of priceMicros (USD when absent). */
  currency?: Currency;
  sentAt: number;
  /** After this (ms), the payment can no longer land on chain. */
  landBy: number;
  diagnostics?: Record<string, unknown>;
}

/** When a sent payment stops being able to land: EIP-3009 validBefore, or the Solana blockhash's lifetime from when it was built. */
function landDeadline(b: BuildRecord, payment: ExactPayment): number {
  if (b.family === "evm") {
    const vb = Number((payment.payload as any)?.payload?.authorization?.validBefore);
    if (Number.isFinite(vb) && vb > 0) return vb * 1000;
  }
  return (b.builtAt ?? Date.now()) + SOLANA_LAND_WINDOW_MS;
}

/** The longest the sign request can run (app/api/approve route maxDuration); after it, nothing else will finish this payment. */
const SIGN_REQUEST_MAX_MS = 120_000;

/**
 * Settles a payment that was sent but has no result (the seller never answered, or the request that sent
 * it ended): a transfer on chain → not_delivered (paid); none and it can no longer land → no_response
 * (not paid); otherwise still processing. `now` is true when the sending request itself is asking.
 */
async function resolveSent(id: string, deps: FlowDeps, now = false): Promise<Record<string, any> | null> {
  const s = await deps.store.get<SentRecord>(K.sent(id));
  if (!s) return null;
  const t = Date.now();
  const waiting = (message: string) => ({ status: "processing", paid: null, message });
  // While the sending request may still be running, it finishes the payment itself.
  if (!now && t - s.sentAt < SIGN_REQUEST_MAX_MS) return waiting("The payment was sent; waiting for the seller's answer.");
  if (!(await deps.store.setIfAbsent(`ap:x:${id}`, t, 60))) return waiting("The payment's outcome is being checked.");
  // Reserved when it was sent, so this changes nothing; it only adds a payment sent before reservations were made.
  const countSent = () => reserveSpend(deps, s.rec, BigInt(s.priceMicros), s.currency ?? "USD", null, { at: s.sentAt });
  try {
    const base = { url: s.rec.input.url, ...s.diagnostics };
    if (!s.payerKey) {
      const result = { ...base, status: "not_delivered", paid: null, settlement: "unknown", message: "The seller did not answer and the payment could not be looked up on chain. It was not re-sent and is counted as spent." };
      await countSent();
      await finishWith(s.rec, result, deps);
      return result;
    }
    const key = fromJson<PayerKey>(s.payerKey);
    const find = deps.requesterOverrides?.findPayment ?? ((k: PayerKey, h: string | null) => defaultFindPayment(k, h, { attempts: 1 }));
    const chain: ChainResult = await find(key, null);
    if (chain.settlement === "verified") {
      const tx = chain.tx ? { network: s.rec.network, tx: chain.tx, explorer: CHAINS[s.rec.network]?.explorerTx(chain.tx) } : null;
      const result = { ...base, status: "not_delivered", paid: true, settlement: "verified", tx, message: "The seller did not answer, but the transfer is on chain: paid and not delivered." };
      await countSent();
      await finishWith(s.rec, result, deps);
      return result;
    }
    if (chain.settlement === "not_found" && t > s.landBy) {
      const result = { ...base, status: "no_response", paid: false, settlement: "not_found", message: "The seller did not answer and no transfer is on chain; the payment can no longer land. Nothing was paid." };
      await deps.store.release(K.spent(s.rec.payer), id);
      await finishWith(s.rec, result, deps);
      return result;
    }
    return waiting(`The seller did not answer. No transfer on chain yet; it can still land until ${new Date(s.landBy).toISOString()}. Ask again after that.`);
  } finally {
    await deps.store.del(`ap:x:${id}`);
  }
}

/**
 * Settles an outcome the chain could not confirm when it was paid (every RPC failed): the transfer found → paid;
 * none and the payment can no longer land → not paid (and taken off the 24-hour total). EIP-3009 payments are
 * read with authorizationState, which needs no log search. Until then the result stays unconfirmed.
 */
async function recheckUnconfirmed(id: string, r: Record<string, any>, deps: FlowDeps): Promise<Record<string, any> | null> {
  const s = await deps.store.get<SentRecord>(K.sent(id));
  if (!s?.payerKey) return null;
  if (!(await deps.store.setIfAbsent(`ap:x:${id}`, Date.now(), 60))) return null;
  try {
    const key = fromJson<PayerKey>(s.payerKey);
    const find = deps.requesterOverrides?.findPayment ?? ((k: PayerKey, h: string | null) => defaultFindPayment(k, h, { attempts: 1 }));
    const headerTx = typeof r.payment?.settlement_header?.transaction === "string" ? r.payment.settlement_header.transaction : null;
    const chain: ChainResult = await find(key, headerTx);
    let used: boolean | null = chain.settlement === "verified" ? true : null;
    if (used === null && key.family === "evm" && !key.key.startsWith("permit2:")) {
      try {
        used = await (deps.requesterOverrides?.authorizationUsed ?? authorizationUsed)(key);
      } catch {
        used = null;
      }
    }
    const delivered = r.http_status === 200;
    let next: Record<string, any> | null = null;
    if (used === true) {
      const tx = chain.tx ? { network: s.rec.network, tx: chain.tx, explorer: CHAINS[s.rec.network]?.explorerTx(chain.tx) } : r.tx ?? null;
      next = {
        ...r,
        status: delivered ? r.status : "not_delivered",
        paid: true,
        settlement: "verified",
        tx,
        message: delivered ? r.message : "Checked again on chain: the transfer happened, and the seller did not deliver. Paid and not delivered.",
      };
    } else if ((used === false || chain.settlement === "not_found") && Date.now() > s.landBy) {
      await deps.store.release(K.spent(s.rec.payer), id, { m: s.priceMicros, c: s.currency });
      next = {
        ...r,
        status: delivered ? r.status : "rejected_by_seller",
        paid: false,
        settlement: "not_found",
        message: delivered
          ? "Checked again on chain: no transfer happened (delivered without settlement). Nothing was paid."
          : "Checked again on chain: the payment was never used and can no longer land. Nothing was paid.",
      };
    }
    if (!next) return null;
    next.warnings = (Array.isArray(r.warnings) ? r.warnings : []).filter((w: string) => !/could not be confirmed on chain/.test(w));
    if (!next.warnings.length) delete next.warnings;
    await deps.store.set(K.result(id), next, RESULT_TTL_S);
    await deps.store.set(K.done(id), { issued: true, status: next.status, paid: next.paid, ...(next.tx?.explorer ? { explorer: next.tx.explorer } : {}) }, DONE_TTL_S);
    await deps.store.del(K.sent(id));
    return next;
  } finally {
    await deps.store.del(`ap:x:${id}`);
  }
}

function signedMessageOf(payment: ExactPayment): Uint8Array {
  const tx = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(payment.payload.payload.transaction)));
  return new Uint8Array(tx.messageBytes);
}

/** The seller's / facilitator's reason from a 402 body, if it gives one. */
function sellerError(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const j = JSON.parse(body);
    return typeof j.error === "string" ? j.error.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

export { describeRequirement };
