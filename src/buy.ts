/**
 * buy_data: from a short description of the data ("nansen smart money netflow") to an approval link in
 * one call. Searches the Bazaar (and our products' published catalogs, catalog.ts), picks the best-matching endpoint this wallet can pay, then runs the normal
 * pre-payment checks. Input the endpoint requires is never filled silently: when the user's request does not
 * give it, nothing is prepared and the fields are returned for Claude to fill from the user's words (or the
 * Bazaar's example, only if the user accepts it). When the best match is not clear, the top candidates are
 * returned for Claude to choose.
 */
import { bazaarAccepts, searchBazaar, type BazaarItem } from "./bazaar.js";
import { formatAssetAmount, formatMicros, type Currency } from "./chains.js";
import { ownCatalog } from "./catalog.js";
import { L402_RESOURCES, OWN_RESOURCES } from "./own.js";
import type { ProbeLookup } from "./safe/probe.js";
import type { Requirement } from "./x402/parse.js";

export interface BuyDataArgs {
  query: string;
  method?: string;
  body?: unknown;
  query_params?: Record<string, string>;
  max_price_usd?: string;
  /** Fill required input the user did not give with the Bazaar's example values. Only when the user agreed to them. */
  use_example?: boolean;
  /** Pay on this network only. */
  network?: "base" | "solana" | "polygon" | "kaia" | "avalanche" | "lightning";
  /** Pay in this asset only (USDC, USDT, JPYC or BTC over Lightning). Without it USDC is chosen first. */
  asset?: "USDC" | "USDT" | "JPYC" | "BTC";
  /** Values for the endpoint's path parameters, e.g. {"ticker": "6339"} for /osd/catalyst/{ticker}. */
  path_params?: Record<string, string>;
}

const STOP = new Set(["the", "a", "an", "of", "for", "to", "and", "or", "in", "on", "with", "data", "api", "get", "buy", "x402", "me", "my", "latest", "please", "lightning", "sat", "sats", "satoshi"]);
const ALIASES: Record<string, string[]> = { btc: ["bitcoin"], bitcoin: ["btc"], eth: ["ethereum"], ethereum: ["eth"], sol: ["solana"], solana: ["sol"], sec: ["edgar"], disclosure: ["filing"], disclosures: ["filing"] };

/** Common Japanese words for kinds of data, read as English keywords (the Bazaar's descriptions are in English). */
const JA: [string, string[]][] = [
  ["株価", ["stock", "price"]],
  ["価格", ["price"]],
  ["値段", ["price"]],
  ["相場", ["price"]],
  ["提出書類", ["filing", "filings"]],
  ["開示", ["filing"]],
  ["決算", ["earnings", "financial"]],
  ["財務諸表", ["financial", "statements"]],
  ["有価証券報告書", ["annual", "report"]],
  ["臨時報告書", ["extraordinary", "report"]],
  ["大量保有", ["large", "shareholding"]],
  ["大株主", ["large", "shareholders"]],
  ["公開買付", ["tender", "offer"]],
  ["自社株買い", ["buyback"]],
  ["天気", ["weather"]],
  ["天候", ["weather"]],
  ["ニュース", ["news"]],
  ["為替", ["fx", "exchange", "rate"]],
  ["保有者", ["holders"]],
  ["ホルダー", ["holders"]],
  ["残高", ["balance"]],
  ["検索", ["search"]],
  ["ウェブ検索", ["web", "search"]],
  ["最安", ["cheapest"]],
  ["時間単価", ["hour", "price"]],
  ["単価", ["price"]],
  ["ビットコイン", ["bitcoin"]],
  ["物価指数", ["index", "inflation", "price"]],
  ["物価", ["inflation", "price", "index"]],
  ["インフレ", ["inflation"]],
  ["食料", ["food"]],
  ["食品", ["food"]],
  ["全履歴", ["series"]],
  ["履歴", ["series", "history"]],
  ["推移", ["series"]],
  ["値動き", ["movers"]],
  ["値上がり", ["movers"]],
  ["カタリスト", ["catalyst"]],
  ["銘柄", ["stock", "company"]],
  ["上場", ["listed", "company"]],
  ["日本", ["japan", "japanese"]],
  ["円周率", ["pi", "digits"]],
  ["桁", ["digits"]],
];

export function queryTokens(q: string): string[] {
  const words = q.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOP.has(t));
  for (const [ja, en] of JA) if (q.includes(ja)) words.push(...en);
  return [...new Set(words)];
}

/** The text to search the Bazaar with: the query's keywords (with Japanese words read as English), or the query itself. */
export function searchText(q: string): string {
  const t = queryTokens(q);
  return t.length ? t.join(" ") : q;
}

/** Japanese terms in descriptions, read as English too (EDINET's report names are often left in Japanese). */
const ITEM_JA: [string, string][] = [
  ["大量保有報告書", "large shareholding report"],
  ["有価証券報告書", "annual securities report"],
];

const itemText = (item: BazaarItem) => {
  const d = String(item.description ?? "").slice(0, 400);
  const readings = ITEM_JA.filter(([ja]) => d.includes(ja)).map(([, en]) => en);
  return `${item.resource} ${item.serviceName ?? ""} ${d} ${readings.join(" ")}`.toLowerCase();
};
const mentions = (text: string, t: string) => text.includes(t) || (ALIASES[t] ?? []).some((a) => text.includes(a));

/** How many of the query's words (or their aliases) the endpoint's URL, name or description contains. */
export function matchScore(tokens: string[], item: BazaarItem): number {
  const text = itemText(item);
  return tokens.filter((t) => mentions(text, t)).length;
}

/**
 * Words the user typed (not the Japanese readings) that the chosen endpoint does not mention, e.g. "msft" for a
 * generic SEC filings API: a specific value the request is about, which has to go into the input.
 */
export function unmatchedWords(query: string, item: BazaarItem): string[] {
  const text = itemText(item);
  const typed = query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOP.has(t));
  return [...new Set(typed.filter((t) => !mentions(text, t)))];
}

interface Input {
  method?: string;
  body?: unknown;
  queryParams?: Record<string, unknown>;
}

interface InputSpec {
  example: Input & { pathParams?: Record<string, unknown> };
  /** Path parameters ({name} in the resource), all required. */
  pathProps: Record<string, { description?: string }>;
  requiredQuery: string[];
  /** Required body fields from the schema; null when the schema does not list them. */
  requiredBody: string[] | null;
  bodyProps: Record<string, { description?: string }>;
  queryProps: Record<string, { description?: string }>;
}

function bazaarInput(item: BazaarItem): InputSpec {
  const ext = (item.extensions ?? {}) as any;
  const example: Input = ext?.bazaar?.info?.input ?? {};
  const props = ext?.bazaar?.schema?.properties?.input?.properties ?? {};
  const rq = props?.queryParams?.required;
  const rb = props?.body?.required;
  return {
    example,
    pathProps: props?.pathParams?.properties ?? {},
    requiredQuery: Array.isArray(rq) ? rq : [],
    requiredBody: Array.isArray(rb) ? rb : null,
    bodyProps: props?.body?.properties ?? {},
    queryProps: props?.queryParams?.properties ?? {},
  };
}

export interface Candidate {
  item: BazaarItem;
  score: number;
  rank: number;
  cheapest: Requirement;
  /** Calls in the last 30 days, from the Bazaar's quality data (0 when not given). */
  calls30d: number;
  /** Seller Probe's latest paid measurement for the host, when looked up. */
  probe?: string;
  /** Seller Probe's score for the host, when looked up. */
  probeScore?: number;
  /** A payment to this seller went through before (through AgentPay402). */
  succeeded?: boolean;
  /** Where the endpoint was found: the Bazaar, our own products' published catalogs (x402jp), the list in own.ts, or its L402 sellers (l402). */
  source: "bazaar" | "x402jp" | "agentpay402" | "l402";
  /** The endpoint takes as many path parameters as the request gave (path_params), when it gave any. */
  fitsInput?: boolean;
}

export interface NeededInput {
  /** "query_params.<name>", "body.<name>" or "body" (a body with no listed fields). */
  field: string;
  description?: string;
  /** The Bazaar's example value, offered as a suggestion only. */
  example?: unknown;
}

export interface Choice {
  url: string;
  method: string;
  body?: unknown;
  input_used: { query_params?: Record<string, string>; body?: unknown; from_bazaar_example: string[] };
  /** Required input the user's request did not give (left empty unless use_example). */
  needs: NeededInput[];
  /** Optional input the endpoint declares that the user did not set. */
  optional: NeededInput[];
}

/**
 * Bazaar results this wallet can pay (an exact option on one of `networks` within the price cap), best match first.
 * `networks` is in the wallet's order of preference, used when a seller asks the same price on several.
 */
export async function findCandidates(
  args: BuyDataArgs,
  networks: string[],
  caps: Record<Currency, bigint>,
  fetchImpl?: typeof fetch,
  /** Words the request means without saying them (e.g. "japan" when it names a company listed in Japan). */
  hints: string[] = [],
): Promise<Candidate[]> {
  const text = [searchText(args.query), ...hints.filter((h) => !queryTokens(args.query).includes(h))].join(" ");
  const [searched, catalog] = await Promise.all([searchBazaar(text, fetchImpl), ownCatalog(fetchImpl)]);
  const tokens = [...new Set([...queryTokens(args.query), ...hints])];
  const jpycNamed = tokens.includes("jpyc") || args.asset?.toUpperCase() === "JPYC";
  // The JPYC gateway's JIN endpoints sell the same data as jin.x402jp.com (USDC): offered only when JPYC is named,
  // as a seller's USDC option goes before its JPYC one.
  const mirror = (i: BazaarItem) => !jpycNamed && /^https:\/\/jpyc\.x402jp\.com\//.test(i.resource) && JPYC_MIRRORS.some((m) => new URL(i.resource).pathname === m);
  const found = searched.filter((f) => !mirror(f));
  const source = new Map<BazaarItem, Candidate["source"]>(found.map((f) => [f, "bazaar"]));
  // Endpoints the Bazaar does not list (our products' catalogs, then the list in own.ts, then its L402 sellers, only
  // when the user asked to pay with Lightning) are matched with the same
  // words, after the Bazaar's results. The Bazaar only returns results for the query; these are all of them, so they
  // are offered only when the request is clearly about them: it matches at least two of their words (or, for the
  // JPYC gateway, names JPYC).
  const listed = new Set(found.map((f) => f.resource));
  const others: BazaarItem[] = [];
  for (const [o, from] of [...catalog.map((c) => [c, "x402jp"] as const), ...OWN_RESOURCES.map((o) => [o, ownSource(o)] as const), ...(args.asset?.toUpperCase() === "BTC" ? L402_RESOURCES : []).map((o) => [o, "l402"] as const)]) {
    if (listed.has(o.resource)) continue;
    const gateway = new URL(o.resource).hostname === "jpyc.x402jp.com";
    if (mirror(o)) continue;
    if (!((gateway && jpycNamed) || matchScore(tokens, o) >= 2)) continue;
    listed.add(o.resource);
    source.set(o, from);
    others.push(o);
  }
  const items = [...found, ...others];
  const given = Object.keys(args.path_params ?? {}).length;
  const asset = args.asset?.toUpperCase();
  const out: Candidate[] = [];
  items.forEach((item, rank) => {
    // A path template can be called only when its parameters are declared (they are then asked for like other input).
    const names = [...item.resource.matchAll(/\{([a-z0-9_]+)\}/gi)].map((m) => m[1]);
    if (/\/:[a-z]/i.test(item.resource) || (names.length && names.some((n) => !(n in bazaarInput(item).pathProps)))) return;
    const payable = bazaarAccepts(item)
      .filter(
        (r) =>
          r.scheme === "exact" &&
          networks.includes(r.network) &&
          r.priceMicros !== undefined &&
          !!r.currency &&
          r.priceMicros <= caps[r.currency] &&
          (!asset || r.assetInfo?.symbol === asset),
      )
      .sort(
        (a, b) =>
          // USDC first unless the user named the asset; prices compared only within one currency.
          Number(a.assetInfo?.symbol !== "USDC") - Number(b.assetInfo?.symbol !== "USDC") ||
          (a.currency === b.currency && a.priceMicros !== b.priceMicros ? (a.priceMicros! < b.priceMicros! ? -1 : 1) : 0) ||
          networks.indexOf(a.network) - networks.indexOf(b.network),
      );
    if (!payable.length) return;
    const calls30d = Number((item.quality as { l30DaysTotalCalls?: number } | undefined)?.l30DaysTotalCalls ?? 0) || 0;
    const fitsInput = given ? names.length === given : undefined;
    out.push({ item, score: matchScore(tokens, item), rank, cheapest: payable[0], calls30d, source: source.get(item) ?? "bazaar", fitsInput });
  });
  return out.sort((a, b) => b.score - a.score || byInput(a, b) || a.rank - b.rank);
}

/** JPYC gateway paths whose data jin.x402jp.com also sells in USDC. */
const JPYC_MIRRORS = ["/jin/series", "/jin/movers"];

const ownSource = (o: BazaarItem): Candidate["source"] => (new URL(o.resource).hostname.endsWith(".x402jp.com") ? "x402jp" : "agentpay402");

/** An endpoint that takes the path parameters the request gave goes before one that does not. */
const byInput = (a: Candidate, b: Candidate) => Number(!!b.fitsInput) - Number(!!a.fitsInput);


/** Seller Probe outcomes that rule a seller out: its latest paid purchase failed or was refused. */
export const BAD_PROBE = new Set(["not_delivered", "request_rejected", "failed", "overcharged", "invalid_target"]);

/** Order among equally good matches: paid through AgentPay402 before, then calls in the last 30 days, then Probe score. */
const byRecord = (a: Candidate, b: Candidate) =>
  byInput(a, b) ||
  Number(!!b.succeeded) - Number(!!a.succeeded) || b.calls30d - a.calls30d || (b.probeScore ?? -1) - (a.probeScore ?? -1);

/**
 * Looks up Seller Probe for the five best matches and drops sellers whose latest paid purchase failed or was
 * refused (BAD_PROBE). Among equally good matches, puts first: a seller paid successfully before, then more calls
 * in the last 30 days, then a higher Probe score, then the Bazaar's order.
 */
export async function rankByRecord(
  candidates: Candidate[],
  probe: (url: string) => Promise<ProbeLookup>,
  succeeded: (host: string) => boolean = () => false,
): Promise<Candidate[]> {
  if ((candidates[0]?.score ?? 0) === 0) return candidates;
  const head = candidates.slice(0, 5);
  await Promise.all(
    head.map(async (c) => {
      c.succeeded = succeeded(new URL(c.item.resource).hostname);
      try {
        const p = await probe(c.item.resource);
        c.probe = p.status === "scored" ? (p.verdict ?? "scored") : p.status;
        if (p.status === "scored" && typeof p.score === "number") c.probeScore = p.score;
      } catch {
        c.probe = "unavailable";
      }
    }),
  );
  return [...head.filter((c) => !BAD_PROBE.has(c.probe ?? "")), ...candidates.slice(5)].sort(
    (a, b) => b.score - a.score || byRecord(a, b) || a.rank - b.rank,
  );
}

/**
 * The best candidate, or null when nothing matches or the top ones cannot be told apart: the same match,
 * no difference in payments through AgentPay402, calls in the last 30 days or Probe score.
 */
export function decide(candidates: Candidate[]): Candidate | null {
  const [top, next] = candidates;
  if (!top || top.score === 0) return null;
  if (!next || next.score < top.score) return top;
  return byRecord(top, next) < 0 ? top : null;
}

const desc = (p?: { description?: string }) => (p?.description ? String(p.description).slice(0, 200) : undefined);

/**
 * The request to send, from the user's input. Required input the user did not give is listed in `needs`
 * (with the Bazaar's example as a suggestion) and left empty, unless use_example: then only the required
 * fields are taken from the example (optional fields such as narrowing filters are not added).
 */
export function requestFor(c: Candidate, args: BuyDataArgs): Choice {
  const spec = bazaarInput(c.item);
  const { example } = spec;
  const from: string[] = [];
  const needs: NeededInput[] = [];
  const method = (args.method ?? example.method ?? "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  let body = args.body;

  if (hasBody) {
    const ex = example.body && typeof example.body === "object" && !Array.isArray(example.body) ? (example.body as Record<string, unknown>) : null;
    if (spec.requiredBody) {
      const given = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : body === undefined ? {} : null;
      if (given) {
        const filled: Record<string, unknown> = { ...given };
        for (const k of spec.requiredBody) {
          if (filled[k] !== undefined) continue;
          needs.push({ field: `body.${k}`, description: desc(spec.bodyProps[k]), example: ex?.[k] });
          if (args.use_example && ex?.[k] !== undefined) {
            filled[k] = ex[k];
            from.push(`body.${k}`);
          }
        }
        body = Object.keys(filled).length || body !== undefined ? filled : undefined;
      }
    } else if (body === undefined && example.body !== undefined) {
      needs.push({ field: "body", example: example.body });
      if (args.use_example) {
        body = example.body;
        from.push("body");
      }
    }
  }

  const qp: Record<string, string> = { ...(args.query_params ?? {}) };
  // Path parameters: from path_params (or a query_params entry of the same name), else asked for like other input.
  const pathValues: Record<string, string> = {};
  const names = Object.keys(spec.pathProps);
  for (const k of Object.keys(spec.pathProps)) {
    // One path parameter and one value given under another name (e.g. {"ticker": "7203"} for {code}): that value.
    const only = names.length === 1 && Object.keys(args.path_params ?? {}).length === 1 ? Object.values(args.path_params!)[0] : undefined;
    const given =
      args.path_params?.[k] ??
      qp[k] ??
      only ??
      (k === "ticker" ? /(?:^|[^0-9])([0-9]{4})(?:[^0-9]|$)/.exec(args.query)?.[1] : undefined) ??
      // A TSE securities code: four characters, digits with an optional final letter (7203, 130A).
      (k === "code" ? /(?:^|[^0-9A-Za-z])([0-9]{3}[0-9A-Z])(?:[^0-9A-Za-z]|$)/.exec(args.query)?.[1] : undefined);
    delete qp[k];
    if (given !== undefined) {
      pathValues[k] = String(given);
      continue;
    }
    const ex = example.pathParams?.[k];
    needs.push({ field: `path_params.${k}`, description: desc(spec.pathProps[k]), example: ex });
    if (args.use_example && ex !== undefined) {
      pathValues[k] = String(ex);
      from.push(`path_params.${k}`);
    }
  }
  for (const k of spec.requiredQuery) {
    if (qp[k] !== undefined) continue;
    needs.push({ field: `query_params.${k}`, description: desc(spec.queryProps[k]), example: example.queryParams?.[k] });
    if (args.use_example && example.queryParams?.[k] !== undefined) {
      qp[k] = String(example.queryParams[k]);
      from.push(`query_params.${k}`);
    }
  }
  const optional: NeededInput[] = [];
  for (const [k, p] of Object.entries(spec.queryProps)) {
    if (qp[k] === undefined && !spec.requiredQuery.includes(k)) optional.push({ field: `query_params.${k}`, description: desc(p), example: example.queryParams?.[k] });
  }
  if (hasBody) {
    const given = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    for (const [k, p] of Object.entries(spec.bodyProps)) {
      if (given[k] === undefined && !(spec.requiredBody ?? []).includes(k)) optional.push({ field: `body.${k}`, description: desc(p) });
    }
  }
  const resource = c.item.resource.replace(/\{([a-z0-9_]+)\}/gi, (_m, k: string) => encodeURIComponent(pathValues[k] ?? `{${k}}`));
  const u = new URL(resource);
  for (const [k, v] of Object.entries(qp)) u.searchParams.set(k, v);
  return {
    url: u.toString(),
    method,
    body,
    input_used: { query_params: Object.keys(qp).length ? qp : undefined, body, from_bazaar_example: from },
    needs: args.use_example ? [] : needs,
    optional,
  };
}

/**
 * One line for the user when the input came from the Bazaar example, e.g.
 * 'Buying with these conditions (the API's example; you did not choose them): chains=["ethereum","solana"], filters={...}'.
 */
export function exampleConditions(choice: Choice): string | null {
  const from = choice.input_used.from_bazaar_example;
  if (!from.length) return null;
  const parts: string[] = [];
  const body = (choice.body && typeof choice.body === "object" && !Array.isArray(choice.body) ? choice.body : {}) as Record<string, unknown>;
  for (const f of from) {
    if (f === "body") parts.push(`body=${JSON.stringify(choice.body)}`);
    else if (f.startsWith("body.")) parts.push(`${f.slice(5)}=${JSON.stringify(body[f.slice(5)])}`);
    else if (f.startsWith("query_params.")) parts.push(`${f.slice(13)}=${choice.input_used.query_params?.[f.slice(13)]}`);
    else if (f.startsWith("path_params.")) parts.push(`${f.slice(12)}=${new URL(choice.url).pathname}`);
  }
  let line = parts.join(", ");
  if (line.length > 400) line = line.slice(0, 399) + "…";
  return `Buying with these conditions (the API's example; you did not choose them): ${line}`;
}

export function describeCandidate(c: Candidate) {
  return {
    resource: c.item.resource,
    service: c.item.serviceName,
    description: c.item.description ? String(c.item.description).slice(0, 200) : undefined,
    price_usd: c.cheapest.currency === "USD" ? formatMicros(c.cheapest.priceMicros!) : undefined,
    price: formatAssetAmount(c.cheapest.priceMicros!, c.cheapest.assetInfo ?? { symbol: "USDC" }),
    network: c.cheapest.network,
    method: (c.item.extensions as any)?.bazaar?.info?.input?.method,
    calls_30d: c.calls30d,
    seller_probe: c.probe,
    probe_score: c.probeScore,
    paid_before: c.succeeded || undefined,
    source: c.source,
  };
}
