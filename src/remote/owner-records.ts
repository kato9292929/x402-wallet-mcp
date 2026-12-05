/**
 * Records of the owner's own wallet payments, kept for Seller Probe (7 days).
 *
 * Only payments from the owner's wallets (AGENTPAY_OWNER_WALLETS, comma-separated) are kept; nobody
 * else's payment is recorded. Failed payments are kept the same way as successful ones.
 *
 * Kept: the URL up to its path, the seller (host), chain, amount, tx, the outcome (and where it
 * stopped), times, the body's SHA-256, a shape of the body (field names and types only, never values)
 * and the result of checking that shape against Seller Probe's published output shapes, and the
 * SHA-256 of the request id (the key that removes duplicates).
 * Never kept: the data bought (values), the payer's address, the approval link, the request id itself,
 * the signed transaction.
 *
 * The shapes are read once per commit from seller-probe's targets/output-shapes.json at the commit in
 * PROBE_SHAPES_COMMIT, and kept by the server; without a readable definition nothing is checked and
 * the record says why (an older definition is never used instead).
 *
 * Read with GET /api/owner-records and the bearer token in AGENTPAY_RECORDS_TOKEN (Seller Probe's
 * GitHub Actions secret). Without that variable the endpoint answers nothing.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { CHAINS, atomicToMicros, formatMicros, knownUsdAsset, networkName } from "../chains.js";
import type { Store } from "./store.js";

export const OWNER_RECORD_TTL_S = 7 * 24 * 3600;
const SHAPES_TTL_S = 30 * 24 * 3600;
const INDEX_KEY = "ap:oi";
const recordKey = (h: string) => `ap:o:${h}`;
const shapesKey = (commit: string) => `ap:shapes:${commit}`;
export const SHAPES_REPO_RAW = "https://raw.githubusercontent.com/kato9292929/seller-probe";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The owner's wallets from the environment (addresses are never written in code). */
export function ownerWallets(env: Record<string, string | undefined> = process.env): string[] {
  return (env.AGENTPAY_OWNER_WALLETS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isOwnerPayer(payer: string | null | undefined, owners: string[] = ownerWallets()): boolean {
  if (!payer) return false;
  return owners.some((o) => (o.startsWith("0x") ? o.toLowerCase() === payer.toLowerCase() : o === payer));
}

/** The URL up to its path: no query (it may carry the user's inputs), no fragment. */
export function urlToPath(u: string): string {
  try {
    const p = new URL(u);
    return `${p.protocol}//${p.host.toLowerCase()}${p.pathname}`;
  } catch {
    return u.split(/[?#]/)[0];
  }
}

// ---------------------------------------------------------------- shapes (no values)

type JType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null" | "dict";
export type Shape = {
  content_type: string | null;
  /** The body's top-level type; "dict" for an object whose keys are addresses or token names. */
  type: JType | "unparsed";
  /** Top-level fields with their types (objects only). */
  fields?: Record<string, { type: JType; items?: JType | "empty" }>;
  /** For an array body, or a dict body: the type of its elements / values. */
  items?: JType | "empty";
  /** Why no shape was taken from the body. */
  reason?: string;
};

const jtype = (v: unknown): JType =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : (typeof v as JType);

const ADDRESS_KEY = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;
const TICKER_KEY = /^[A-Z0-9$._-]{2,15}$/;
/** Keys that change with the data (addresses, token names) rather than naming fields. */
export function isDict(o: Record<string, unknown>): boolean {
  const keys = Object.keys(o);
  if (keys.length < 2) return false;
  if (keys.every((k) => ADDRESS_KEY.test(k))) return true;
  return keys.length >= 3 && keys.every((k) => TICKER_KEY.test(k)) && new Set(keys.map((k) => jtype(o[k]))).size === 1;
}

const itemsOf = (a: unknown[]): JType | "empty" => (a.length ? jtype(a[0]) : "empty");
const valueType = (v: unknown): { type: JType; items?: JType | "empty" } => {
  if (Array.isArray(v)) return { type: "array", items: itemsOf(v) };
  if (v && typeof v === "object" && isDict(v as Record<string, unknown>)) return { type: "dict" };
  return { type: jtype(v) };
};

/** Field names and types of a body, as deep as output-shapes.json checks (the top level). Never values. */
export function shapeOf(body: string | undefined, contentType: string | null | undefined, opts: { truncated?: boolean; encoding?: string } = {}): Shape {
  const ct = contentType ?? null;
  if (opts.encoding === "base64") return { content_type: ct, type: "unparsed", reason: "binary body" };
  if (opts.truncated) return { content_type: ct, type: "unparsed", reason: "body too long to keep whole" };
  if (body === undefined || body === "") return { content_type: ct, type: "unparsed", reason: "empty body" };
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return { content_type: ct, type: "unparsed", reason: "not JSON" };
  }
  if (Array.isArray(v)) return { content_type: ct, type: "array", items: itemsOf(v) };
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (isDict(o)) {
      const vs = Object.values(o);
      return { content_type: ct, type: "dict", items: vs.length ? jtype(vs[0]) : "empty" };
    }
    return { content_type: ct, type: "object", fields: Object.fromEntries(Object.entries(o).slice(0, 100).map(([k, x]) => [k, valueType(x)])) };
  }
  return { content_type: ct, type: jtype(v) };
}

// ---------------------------------------------------------------- the published shapes

type Published = { type: string | null; required: string[]; required_types: Record<string, string | string[]> };
export type ShapeDefs = { commit: string; by_url: Record<string, Published> };

const memo = new Map<string, ShapeDefs>();

/** seller-probe's output shapes at the pinned commit: memory, then the store, then GitHub once. */
export async function loadShapes(
  store: Store,
  fetchImpl: typeof fetch = fetch,
  commit: string | undefined = process.env.PROBE_SHAPES_COMMIT,
): Promise<{ defs: ShapeDefs | null; reason: string | null }> {
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) return { defs: null, reason: "no pinned commit of the output shapes (PROBE_SHAPES_COMMIT)" };
  const hit = memo.get(commit);
  if (hit) return { defs: hit, reason: null };
  const kept = await store.get<ShapeDefs>(shapesKey(commit));
  if (kept) {
    memo.set(commit, kept);
    return { defs: kept, reason: null };
  }
  try {
    const r = await fetchImpl(`${SHAPES_REPO_RAW}/${commit}/targets/output-shapes.json`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return { defs: null, reason: `output shapes unreadable (HTTP ${r.status})` };
    const doc = (await r.json()) as { by_url?: Record<string, Published> };
    if (!doc.by_url) return { defs: null, reason: "output shapes unreadable (no by_url in that commit)" };
    const defs = { commit, by_url: doc.by_url };
    memo.set(commit, defs);
    await store.set(shapesKey(commit), defs, SHAPES_TTL_S);
    return { defs, reason: null };
  } catch (e) {
    return { defs: null, reason: `output shapes unreadable (${(e as Error).message.slice(0, 80)})` };
  }
}

export type ShapeCheck = {
  checked: boolean;
  required_ok: boolean | null;
  types_ok: boolean | null;
  content_type_ok: boolean | null;
  problems: string[];
  /** The commit of output-shapes.json used (or that could not be read). */
  shapes_commit: string | null;
  /** Why nothing was checked. */
  reason: string | null;
};

const typeMatches = (want: string | string[], got: string) => {
  const ws = Array.isArray(want) ? want : [want];
  return ws.some((w) => w === got || (w === "number" && got === "integer") || (w === "object" && got === "dict"));
};

/** The shape against the published one: required fields, their types, and the content type. */
export function checkShape(url: string, shape: Shape, defs: ShapeDefs | null, unreadable: string | null): ShapeCheck {
  const none = (reason: string): ShapeCheck => ({ checked: false, required_ok: null, types_ok: null, content_type_ok: null, problems: [], shapes_commit: defs?.commit ?? null, reason });
  if (!defs) return none(unreadable ?? "output shapes unreadable");
  const pub = defs.by_url[url];
  if (!pub) return none("no published shape for this URL");
  if (!pub.required.length && !pub.type) return none("the published shape names no fields and no type");
  const problems: string[] = [];
  let content_type_ok: boolean | null = null;
  if (pub.type === "json") {
    content_type_ok = shape.type !== "unparsed" || shape.reason === "body too long to keep whole";
    if (!content_type_ok) problems.push(`content_type: JSON published; got ${shape.content_type ?? "none"} (${shape.reason ?? "not JSON"})`);
  }
  let required_ok: boolean | null = null;
  let types_ok: boolean | null = null;
  if (pub.required.length) {
    if (shape.type === "unparsed") return { ...none(`fields not checked: ${shape.reason}`), content_type_ok, problems };
    if (shape.type !== "object") {
      required_ok = false;
      problems.push(`required: the body is ${shape.type}; fields ${pub.required.join(", ")} published`);
    } else {
      const missing = pub.required.filter((k) => !(k in (shape.fields ?? {})));
      required_ok = missing.length === 0;
      for (const k of missing) problems.push(`required: $.${k} missing`);
      const wrong = Object.entries(pub.required_types).filter(([k, t]) => shape.fields?.[k] && !typeMatches(t, shape.fields[k].type));
      types_ok = wrong.length === 0;
      for (const [k, t] of wrong) problems.push(`type: $.${k} is ${shape.fields![k].type}, published ${JSON.stringify(t)}`);
    }
  }
  return { checked: true, required_ok, types_ok, content_type_ok, problems: problems.slice(0, 5), shapes_commit: defs.commit, reason: null };
}

// ---------------------------------------------------------------- keeping and reading

export type OwnerRecord = {
  request_id_sha256: string;
  method: string;
  url: string;
  seller: string;
  network: string;
  amount: string | null;
  price: string | null;
  tx: string | null;
  /** Lightning: the payment hash (in place of a tx), the amount in sats, the USD price the 402 showed (null when it
   *  showed none), and whether the preimage matched the payment hash. Never the preimage or the invoice. */
  payment_hash?: string | null;
  amount_sats?: string | null;
  usd_offered?: string | null;
  preimage_matches?: boolean | null;
  status: string;
  stopped_at: string | null;
  paid: boolean | null;
  settlement: string | null;
  http_status: number | null;
  content_type: string | null;
  body_sha256: string | null;
  shape: Shape | null;
  shape_check: ShapeCheck | null;
  attempted_at: string;
  finished_at: string;
};

type Rec = {
  id: string; payer: string; network: string; amount: string; price?: string; priceUsd?: string; createdAt: number;
  input: { url: string; method?: string }; params?: { ownerLightning?: boolean };
};

const isLightning = (network: string) => CHAINS[network]?.family === "lightning";

/** The owner's: an address payment from one of their wallets, or a Lightning payment through their connection. */
export function isOwnerRecord(rec: Pick<Rec, "payer" | "network" | "params">): boolean {
  return isLightning(rec.network) ? rec.params?.ownerLightning === true : isOwnerPayer(rec.payer);
}

/** The USD price the 402 showed next to the Lightning one (an accept in a USD asset), or null. */
export function usdOffered(raw: unknown): string | null {
  const accepts = (raw as { accepts?: unknown[] } | null)?.accepts;
  if (!Array.isArray(accepts)) return null;
  for (const a of accepts as Record<string, unknown>[]) {
    const network = typeof a.network === "string" ? a.network : "";
    const asset = typeof a.asset === "string" ? a.asset : "";
    const amount = typeof a.amount === "string" ? a.amount : typeof a.maxAmountRequired === "string" ? a.maxAmountRequired : "";
    const known = network && asset ? knownUsdAsset(network, asset) : undefined;
    if (known && /^\d+$/.test(amount)) return formatMicros(atomicToMicros(BigInt(amount), known.decimals));
  }
  return null;
}

/** The record kept for one of the owner's payments (pure). */
export function ownerRecord(
  rec: Rec, result: Record<string, any>, defs: ShapeDefs | null, unreadable: string | null, now = Date.now(), extra: { usdOffered?: string | null } = {},
): OwnerRecord {
  const url = urlToPath(rec.input.url);
  const lightning = isLightning(rec.network);
  const ln = result.lightning as { payment_hash?: string } | undefined;
  const delivered = typeof result.http_status === "number" && result.http_status >= 200 && result.http_status < 300 && "body" in result;
  const shape = delivered ? shapeOf(result.body, result.content_type, { truncated: result.truncated, encoding: result.encoding }) : null;
  const txv = result.tx as { tx?: string } | null | undefined;
  const why = [result.blocked_reason, result.refusal_reason].find((x) => typeof x === "string" && x) as string | undefined;
  return {
    request_id_sha256: sha256(rec.id),
    method: (rec.input.method ?? "GET").toUpperCase(),
    url,
    seller: (() => {
      try {
        return new URL(url).host;
      } catch {
        return "";
      }
    })(),
    network: lightning ? "lightning" : (networkName(rec.network) ?? rec.network),
    amount: rec.amount ?? null,
    price: rec.price ?? (rec.priceUsd ? `${rec.priceUsd} USD` : null),
    tx: lightning ? null : typeof txv?.tx === "string" ? txv.tx : null,
    ...(lightning
      ? {
          payment_hash: typeof ln?.payment_hash === "string" ? ln.payment_hash : null,
          amount_sats: /^\d+$/.test(rec.amount ?? "") ? String(BigInt(rec.amount) / 1000n) : null,
          usd_offered: extra.usdOffered ?? null,
          // A Lightning payment is sent to the seller only after its preimage matched the payment hash.
          preimage_matches: ln ? true : null,
        }
      : {}),
    status: String(result.status ?? "unknown"),
    stopped_at: why ? why.slice(0, 200) : null,
    paid: typeof result.paid === "boolean" ? result.paid : null,
    settlement: typeof result.settlement === "string" ? result.settlement : null,
    http_status: typeof result.http_status === "number" ? result.http_status : null,
    content_type: typeof result.content_type === "string" ? result.content_type : null,
    body_sha256: typeof result.body_sha256 === "string" ? result.body_sha256 : null,
    shape,
    shape_check: shape ? checkShape(url, shape, defs, unreadable) : null,
    attempted_at: new Date(rec.createdAt).toISOString(),
    finished_at: new Date(now).toISOString(),
  };
}

/** Keeps the record when the payer is the owner. Never throws: a failure here must not touch the payment. */
export async function keepOwnerRecord(
  rec: Rec, result: Record<string, any>, store: Store, fetchImpl?: typeof fetch, extra: { usdOffered?: string | null } = {},
): Promise<OwnerRecord | null> {
  try {
    if (!isOwnerRecord(rec)) return null;
    const delivered = typeof result.http_status === "number" && result.http_status >= 200 && result.http_status < 300;
    const { defs, reason } = delivered ? await loadShapes(store, fetchImpl) : { defs: null, reason: null };
    const r = ownerRecord(rec, result, defs, reason, Date.now(), extra);
    await store.set(recordKey(r.request_id_sha256), r, OWNER_RECORD_TTL_S);
    const cutoff = Date.now() - OWNER_RECORD_TTL_S * 1000;
    const idx = ((await store.get<{ k: string; t: number }[]>(INDEX_KEY)) ?? []).filter((e) => e.t > cutoff && e.k !== r.request_id_sha256);
    await store.set(INDEX_KEY, [...idx, { k: r.request_id_sha256, t: Date.now() }], OWNER_RECORD_TTL_S);
    return r;
  } catch (e) {
    console.log(`[agentpay402] owner record not kept: ${(e as Error).message}`);
    return null;
  }
}

export async function listOwnerRecords(store: Store): Promise<OwnerRecord[]> {
  const cutoff = Date.now() - OWNER_RECORD_TTL_S * 1000;
  const idx = ((await store.get<{ k: string; t: number }[]>(INDEX_KEY)) ?? []).filter((e) => e.t > cutoff);
  const out: OwnerRecord[] = [];
  for (const e of idx) {
    const r = await store.get<OwnerRecord>(recordKey(e.k));
    if (r) out.push(r);
  }
  return out.sort((a, b) => a.attempted_at.localeCompare(b.attempted_at));
}

/** Bearer token check (constant time). No configured token: nobody can read. */
export function authorized(header: string | null, token: string | undefined = process.env.AGENTPAY_RECORDS_TOKEN): boolean {
  if (!token || token.length < 32) return false;
  const m = /^Bearer\s+(.+)$/.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(sha256(m[1].trim()));
  const b = Buffer.from(sha256(token));
  return timingSafeEqual(a, b);
}
