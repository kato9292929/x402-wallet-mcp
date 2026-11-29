// Every x402 seller that takes JPYC, from every source we know, checked against its live 402 (nothing is paid).
//
//   node scripts/jpyc-scan-bazaar.mjs   # the whole CDP Bazaar -> docs/jpyc/bazaar-jpyc.json (slow: ~90k resources)
//   node scripts/jpyc-collect.mjs       # all sources + one unpaid request per endpoint -> docs/jpyc/sellers.json
//
// Sources: the CDP Bazaar (all of it), Polygon's x402 facilitator (no discovery list: recorded as none),
// endpoint.x402jp.com (its snapshot), and public GitHub code naming the JPYC contract with x402 (the URLs found
// there, including OpenPay's discovery list). JPYC is the same contract on Polygon, Avalanche, Kaia and Ethereum.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const JPYC = "0xe7c3d8c9a439fede00d2600032d5db0be71c3c29";
const CHAINS = { "eip155:137": "Polygon", "eip155:43114": "Avalanche", "eip155:8217": "Kaia", "eip155:1": "Ethereum" };
const V1 = { polygon: "eip155:137", avalanche: "eip155:43114", kaia: "eip155:8217", ethereum: "eip155:1" };
const doc = (p) => new URL(`../docs/jpyc/${p}`, import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @type {Map<string, {url:string, method:string, body?:unknown, sources:Set<string>, listed?:unknown}>} */
const candidates = new Map();
const add = (url, source, o = {}) => {
  const key = `${(o.method ?? "GET").toUpperCase()} ${url}`;
  const c = candidates.get(key) ?? { url, method: (o.method ?? "GET").toUpperCase(), body: o.body, sources: new Set() };
  c.sources.add(source);
  candidates.set(key, c);
};
const sources = {};

// 1. CDP Bazaar (scanned by jpyc-scan-bazaar.mjs)
if (existsSync(doc("bazaar-jpyc.json"))) {
  const b = JSON.parse(readFileSync(doc("bazaar-jpyc.json"), "utf8"));
  sources.cdp_bazaar = { scanned: b.scanned, total: b.total, scanned_at: b.scanned_at, jpyc_resources: b.jpyc.length };
  for (const it of b.jpyc) {
    let url = it.resource;
    const q = it.input?.queryParams;
    if (q && typeof q === "object" && Object.keys(q).length && !url.includes("?")) url += "?" + new URLSearchParams(Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])));
    const pp = it.input?.pathParams;
    if (pp) url = url.replace(/\{([^}]+)\}/g, (_m, k) => encodeURIComponent(String(pp[k] ?? k)));
    add(url, "cdp_bazaar", { method: it.input?.method ?? it.method ?? "GET", body: it.input?.body });
  }
} else sources.cdp_bazaar = { error: "docs/jpyc/bazaar-jpyc.json missing: run scripts/jpyc-scan-bazaar.mjs" };

// 2. Polygon's x402 facilitator: no discovery list (GET /discovery/resources answers 404)
try {
  const r = await fetch("https://x402.polygon.technology/discovery/resources", { signal: AbortSignal.timeout(20000) });
  sources.polygon_facilitator = { discovery: r.status === 200 ? "listed" : `none (HTTP ${r.status})` };
} catch (e) {
  sources.polygon_facilitator = { discovery: `unreachable (${e.message})` };
}

// 3. endpoint.x402jp.com: Polygon / Avalanche / Kaia / Ethereum endpoints, and any that mention JPYC
try {
  const e = await (await fetch("https://endpoint.x402jp.com/api/endpoints", { signal: AbortSignal.timeout(60000) })).json();
  const items = e.items ?? e.endpoints ?? [];
  const nets = new Set(["polygon", "avalanche", "kaia", "ethereum"]);
  const hits = items.filter((i) => (i.networks ?? []).some((n) => nets.has(String(n).toLowerCase())) || JSON.stringify(i).toLowerCase().includes("jpyc"));
  sources.endpoint_x402jp = {
    snapshot: e.generated_at,
    endpoints: items.length,
    on_jpyc_chains: items.filter((i) => (i.networks ?? []).some((n) => nets.has(String(n).toLowerCase()))).length,
    mentioning_jpyc: hits.length,
  };
  for (const i of hits) add(i.url, "endpoint_x402jp");
} catch (err) {
  sources.endpoint_x402jp = { error: err.message };
}

// 4. Public GitHub code with the JPYC contract and x402 (gh search/code, 85 hits on 2026-11-29). Production URLs
//    found there: OpenPay's discovery list (cipherwebllc/openpay), paylog.dev (via the x402-jpyc facilitator;
//    microchipgnu/frames-monorepo catalog), k-agentpay on Kaia (k-agentpay/kaia-x402).
const github = [
  { repo: "cipherwebllc/openpay", discovery: "https://open-pay.jp/api/discovery" },
  { repo: "microchipgnu/frames-monorepo", urls: ["https://www.paylog.dev/api/v1/content/adding-jpyc-polygon-x402", "https://www.paylog.dev/api/v1/content/jpyc-ascii", "https://www.paylog.dev/api/v1/report"] },
  { repo: "k-agentpay/kaia-x402", urls: ["https://api.k-agentpay.com/v1/kpop/search?q=EVNNE", "https://api.k-agentpay.com/v1/seoul/trip-pack?id=1"] },
];
sources.github = { searched: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29 x402", repos: github.map((g) => g.repo) };
for (const g of github) {
  for (const u of g.urls ?? []) add(u, `github:${g.repo}`);
  if (g.discovery) {
    try {
      const d = await (await fetch(g.discovery, { signal: AbortSignal.timeout(30000) })).json();
      for (const i of d.items ?? []) add(i.resource, `github:${g.repo} (discovery)`);
    } catch (err) {
      sources.github[`${g.repo}_error`] = err.message;
    }
  }
}

// Probe every candidate once, unpaid.
const decode = (h) => {
  try {
    return JSON.parse(Buffer.from(h, "base64").toString("utf8"));
  } catch {
    return null;
  }
};
const results = [];
for (const c of candidates.values()) {
  const init = { method: c.method, headers: { accept: "application/json" }, signal: AbortSignal.timeout(30000), redirect: "follow" };
  if (c.body !== undefined && c.method !== "GET" && c.method !== "HEAD") {
    init.body = typeof c.body === "string" ? c.body : JSON.stringify(c.body);
    init.headers["content-type"] = "application/json";
  }
  let status = 0;
  let pr = null;
  let error;
  try {
    const r = await fetch(c.url, init);
    status = r.status;
    const h = r.headers.get("payment-required");
    pr = h ? decode(h) : null;
    if (!pr && status === 402) {
      try {
        pr = await r.json();
      } catch {
        pr = null;
      }
    }
  } catch (e) {
    error = e.message;
  }
  const accepts = (pr?.accepts ?? []).map((a) => ({ ...a, network: V1[a.network] ?? a.network }));
  const jpyc = accepts.filter((a) => String(a.asset ?? "").toLowerCase() === JPYC);
  results.push({
    url: c.url,
    host: new URL(c.url).host,
    method: c.method,
    sources: [...c.sources],
    status,
    error,
    x402Version: pr?.x402Version,
    jpyc: jpyc.map((a) => ({
      network: a.network,
      chain: CHAINS[a.network] ?? a.network,
      amount: String(a.amount ?? a.maxAmountRequired),
      price_jpyc: Number(BigInt(a.amount ?? a.maxAmountRequired ?? 0) / 10n ** 12n) / 1e6,
      payTo: a.payTo,
      extra: a.extra,
    })),
    others: accepts.filter((a) => !jpyc.includes(a)).map((a) => `${a.network}:${a.asset}`),
    takes_jpyc_now: jpyc.length > 0,
  });
  await sleep(300);
}

// Polygon facilitator signers (the addresses that send settlement transactions). Each /supported answer lists a
// subset, so it is asked several times.
const polygonSigners = new Set();
for (let i = 0; i < 12; i++) {
  try {
    const s = await (await fetch("https://x402.polygon.technology/supported", { signal: AbortSignal.timeout(20000) })).json();
    for (const a of s.signers?.["eip155:137"] ?? []) polygonSigners.add(a.toLowerCase());
  } catch {}
}
let cdpSupported;
try {
  const r = await fetch("https://api.cdp.coinbase.com/platform/v2/x402/supported", { signal: AbortSignal.timeout(20000) });
  cdpSupported = r.status === 200 ? await r.json() : `HTTP ${r.status} (needs a CDP API key)`;
} catch (e) {
  cdpSupported = e.message;
}

const taking = results.filter((r) => r.takes_jpyc_now);
const byChain = {};
for (const r of taking) for (const j of r.jpyc) byChain[j.chain] = { endpoints: (byChain[j.chain]?.endpoints ?? 0) + 1, hosts: new Set([...(byChain[j.chain]?.hosts ?? []), r.host]) };
const summary = {
  checked_at: new Date().toISOString(),
  candidates: results.length,
  taking_jpyc_now: { endpoints: taking.length, hosts: new Set(taking.map((r) => r.host)).size },
  by_chain: Object.fromEntries(Object.entries(byChain).map(([k, v]) => [k, { endpoints: v.endpoints, hosts: v.hosts.size }])),
  listed_but_not_taking: results.filter((r) => !r.takes_jpyc_now && r.sources.some((s) => s === "cdp_bazaar" || s.includes("discovery"))).length,
};
writeFileSync(
  doc("sellers.json"),
  JSON.stringify({ summary, sources, facilitators: { polygon: { supported: ["eip155:137 exact"], signers: [...polygonSigners] }, cdp: { supported: cdpSupported } }, results }, null, 2),
);
console.log(JSON.stringify(summary, null, 2));
