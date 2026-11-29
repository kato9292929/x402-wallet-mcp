// Pages the whole CDP Bazaar (discovery /resources, no query) and keeps every resource whose accepts name JPYC
// (0xE7C3…3c29, any chain). Writes docs/jpyc/bazaar-jpyc.json and a count of everything scanned.
import { writeFileSync, mkdirSync } from "node:fs";
const JPYC = "0xe7c3d8c9a439fede00d2600032d5db0be71c3c29";
const BASE = "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources";
const out = [];
const networks = {};
let total = null, scanned = 0, offset = 0, fails = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
while (true) {
  let j;
  try {
    const r = await fetch(`${BASE}?limit=100&offset=${offset}`, { signal: AbortSignal.timeout(30000) });
    if (r.status === 429 || r.status >= 500) throw new Error("HTTP " + r.status);
    j = await r.json();
  } catch (e) {
    if (++fails > 20) { console.error("giving up at", offset, e.message); break; }
    await sleep(2000 * fails);
    continue;
  }
  fails = 0;
  total ??= j.pagination?.total;
  const items = j.items ?? [];
  if (!items.length) break;
  for (const it of items) {
    for (const a of it.accepts ?? []) networks[a.network] = (networks[a.network] ?? 0) + 1;
    const jp = (it.accepts ?? []).filter((a) => String(a.asset ?? "").toLowerCase() === JPYC);
    if (jp.length) out.push({ resource: it.resource, method: it.extensions?.bazaar?.info?.input?.method, accepts: it.accepts, input: it.extensions?.bazaar?.info?.input ?? null, lastUpdated: it.lastUpdated });
  }
  scanned += items.length;
  offset += items.length;
  if (offset % 5000 === 0) console.error("scanned", scanned, "of", total, "jpyc", out.length);
  if (total && offset >= total) break;
}
mkdirSync(new URL("../docs/jpyc/", import.meta.url), { recursive: true });
writeFileSync(new URL("../docs/jpyc/bazaar-jpyc.json", import.meta.url), JSON.stringify({ scanned_at: new Date().toISOString(), total, scanned, networks, jpyc: out }, null, 2));
console.log("done", { total, scanned, jpyc: out.length });
