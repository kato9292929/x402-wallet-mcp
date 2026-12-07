/**
 * Our own paid endpoints (x402jp.com), read from what each product already publishes, so that buy_data finds
 * them next to the Bazaar's results without a copy kept here: prices, descriptions and input follow the product.
 *   Onchain Stock Data   https://osd.x402jp.com/.well-known/x402.json (endpoints[] with accepts[])
 *   JIN                  https://jin.x402jp.com/openapi.json (paths with x-x402: price, network, asset, payTo)
 * Each is turned into the Bazaar's item format. A source that does not answer is left out of that search (nothing
 * else changes); answers are kept for 10 minutes. Prices and terms are always read again from the endpoint's own
 * 402 before a link is made.
 */
import type { BazaarItem } from "./bazaar.js";
import { knownAsset, parseUsdToMicros } from "./chains.js";

export type CatalogKind = "x402-json" | "openapi";
export const OWN_CATALOGS: { url: string; kind: CatalogKind }[] = [
  { url: "https://osd.x402jp.com/.well-known/x402.json", kind: "x402-json" },
  { url: "https://jin.x402jp.com/openapi.json", kind: "openapi" },
];

type Params = Record<string, { type: string; description?: string }>;

function bazaarExtension(method: string, pathParams: Params, queryParams: Params, requiredQuery: string[]) {
  const input: Record<string, unknown> = {};
  if (Object.keys(pathParams).length) input.pathParams = { properties: pathParams, required: Object.keys(pathParams) };
  if (Object.keys(queryParams).length) input.queryParams = { properties: queryParams, ...(requiredQuery.length ? { required: requiredQuery } : {}) };
  return {
    bazaar: {
      info: { input: { type: "http", method, queryParams: {} } },
      ...(Object.keys(input).length ? { schema: { properties: { input: { properties: input } } } } : {}),
    },
  };
}

/**
 * One endpoint of an x402.json `endpoints` list. Its path is written as `/api/edinet/:code` or
 * `/api/edinet/signals?date=YYYY-MM-DD`: `:name` is a path parameter, a query value in capitals (YYYY-MM-DD) is
 * input the caller gives, and any other query value (view=full) is part of the paid URL.
 */
export function fromX402Json(doc: any): BazaarItem[] {
  const base = String(doc?.base_url ?? "").replace(/\/$/, "");
  if (!/^https:\/\//.test(base) || !Array.isArray(doc?.endpoints)) return [];
  const out: BazaarItem[] = [];
  for (const e of doc.endpoints) {
    if (typeof e?.path !== "string" || !Array.isArray(e.accepts) || !e.accepts.length) continue;
    const [path, qs = ""] = e.path.split("?");
    const pathParams: Params = {};
    const resourcePath = path.replace(/:([a-z0-9_]+)/gi, (_m: string, k: string) => {
      pathParams[k] = { type: "string" };
      return `{${k}}`;
    });
    const queryParams: Params = {};
    const fixed = new URLSearchParams();
    for (const [k, v] of new URLSearchParams(qs)) {
      if (/^[A-Z][A-Z-]*$/.test(v)) queryParams[k] = { type: "string", description: v };
      else fixed.set(k, v);
    }
    const method = String(e.method ?? "GET").toUpperCase();
    out.push({
      resource: `${base}${resourcePath}${fixed.size ? `?${fixed}` : ""}`,
      serviceName: typeof doc.name === "string" ? doc.name : undefined,
      description: typeof e.description === "string" ? e.description : undefined,
      x402Version: 2,
      accepts: e.accepts.map(({ resource: _r, ...a }: Record<string, unknown>) => ({ maxTimeoutSeconds: 300, ...a })),
      extensions: bazaarExtension(method, pathParams, queryParams, Object.keys(queryParams)),
    });
  }
  return out;
}

/** The paid operations of an OpenAPI document: those with `x-x402` (price in USD, network, asset, payTo). */
export function fromOpenApi(doc: any): BazaarItem[] {
  const base = String(doc?.servers?.[0]?.url ?? "").replace(/\/$/, "");
  if (!/^https:\/\//.test(base) || !doc?.paths || typeof doc.paths !== "object") return [];
  const out: BazaarItem[] = [];
  for (const [path, ops] of Object.entries<any>(doc.paths)) {
    for (const [m, op] of Object.entries<any>(ops ?? {})) {
      const x = op?.["x-x402"];
      if (!x || typeof x.price !== "string" || typeof x.network !== "string" || typeof x.asset !== "string") continue;
      const asset = knownAsset(x.network, x.asset);
      if (!asset || asset.currency !== "USD") continue;
      let amount: string;
      try {
        // USD micros are the atomic amount of a 6-decimal stablecoin.
        if (asset.decimals !== 6) continue;
        amount = parseUsdToMicros(x.price).toString();
      } catch {
        continue;
      }
      const pathParams: Params = {};
      const queryParams: Params = {};
      const requiredQuery: string[] = [];
      for (const p of op.parameters ?? []) {
        if (typeof p?.name !== "string") continue;
        const spec = { type: "string", description: p.description ?? p.schema?.format };
        if (p.in === "path") pathParams[p.name] = spec;
        if (p.in === "query") {
          queryParams[p.name] = spec;
          if (p.required) requiredQuery.push(p.name);
        }
      }
      out.push({
        resource: `${base}${path}`,
        serviceName: typeof doc.info?.title === "string" ? doc.info.title : undefined,
        description: [op.summary, op.description].filter((s) => typeof s === "string").join(". ") || undefined,
        x402Version: 2,
        accepts: [{ scheme: "exact", network: x.network, asset: x.asset, payTo: x.payTo, amount, maxTimeoutSeconds: 300 }],
        extensions: bazaarExtension(m.toUpperCase(), pathParams, queryParams, requiredQuery),
      });
    }
  }
  return out;
}

const TTL_MS = 10 * 60_000;
const cache = new Map<string, { at: number; items: BazaarItem[] }>();

/** For tests: forget the documents read so far. */
export function clearCatalogCache() {
  cache.clear();
}

async function readOne(src: { url: string; kind: CatalogKind }, fetchImpl: typeof fetch, timeoutMs: number): Promise<BazaarItem[]> {
  const hit = cache.get(src.url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.items;
  try {
    const r = await fetchImpl(src.url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return [];
    const doc = await r.json();
    const items = src.kind === "openapi" ? fromOpenApi(doc) : fromX402Json(doc);
    // Only from the product's own host.
    const host = new URL(src.url).hostname;
    const own = items.filter((i) => {
      try {
        return new URL(i.resource).hostname === host;
      } catch {
        return false;
      }
    });
    cache.set(src.url, { at: Date.now(), items: own });
    return own;
  } catch {
    return [];
  }
}

/** Every paid endpoint our products publish now (a product that does not answer is left out). */
export async function ownCatalog(fetchImpl: typeof fetch = fetch, timeoutMs = 3000): Promise<BazaarItem[]> {
  return (await Promise.all(OWN_CATALOGS.map((s) => readOne(s, fetchImpl, timeoutMs)))).flat();
}
