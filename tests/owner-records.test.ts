import { afterEach, describe, expect, it, vi } from "vitest";
import { handleOwnerRecords } from "../src/remote/http.js";
import {
  authorized,
  checkShape,
  isOwnerPayer,
  keepOwnerRecord,
  listOwnerRecords,
  loadShapes,
  ownerRecord,
  shapeOf,
  urlToPath,
  type ShapeDefs,
} from "../src/remote/owner-records.js";
import { memoryStore } from "../src/remote/store.js";

const OWNER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const COMMIT = "a".repeat(40);
const defs: ShapeDefs = {
  commit: COMMIT,
  by_url: {
    "https://api.example.com/v1/price": { type: "json", required: ["data", "pagination"], required_types: { data: "array", pagination: "object" } },
    "https://api.example.com/v1/nofields": { type: null, required: [], required_types: {} },
  },
};
const rec = (over: Partial<{ payer: string; url: string }> = {}) => ({
  id: "0123456789abcdef0123456789abcdef",
  payer: over.payer ?? OWNER,
  network: "eip155:8453",
  amount: "10000",
  price: "0.01 USDC",
  createdAt: Date.parse("2026-12-05T01:00:00Z"),
  input: { url: over.url ?? "https://api.example.com/v1/price?token=SECRET_INPUT" },
});
const delivered = (body: unknown) => ({
  status: "fulfilled",
  http_status: 200,
  paid: true,
  body: JSON.stringify(body),
  content_type: "application/json",
  encoding: "text",
  truncated: false,
  body_sha256: "f".repeat(64),
  tx: { network: "eip155:8453", tx: "0xabc", explorer: "https://basescan.org/tx/0xabc" },
  settlement: "verified",
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("owner records", () => {
  it("only the owner's wallets (from the environment) are recorded", async () => {
    vi.stubEnv("AGENTPAY_OWNER_WALLETS", `${OWNER.toUpperCase().replace("0X", "0x")}, SoLanaOwnerAddr111111111111111111111111111`);
    expect(isOwnerPayer(OWNER)).toBe(true);
    expect(isOwnerPayer(OTHER)).toBe(false);
    expect(isOwnerPayer("")).toBe(false);
    const store = memoryStore();
    expect(await keepOwnerRecord(rec({ payer: OTHER }), delivered({ data: [] }), store)).toBeNull();
    expect(await listOwnerRecords(store)).toEqual([]);
  });

  it("keeps the URL to its path, the shape (names and types only) and the check; never values, payer, or the request id", async () => {
    vi.stubEnv("AGENTPAY_OWNER_WALLETS", OWNER);
    const r = ownerRecord(rec(), delivered({ data: [{ price: 1.5 }], pagination: { page: 1 }, note: "SECRET_VALUE" }), defs, null);
    expect(r.url).toBe("https://api.example.com/v1/price");
    expect(r.seller).toBe("api.example.com");
    expect(r.network).toBe("base");
    expect(r.shape).toEqual({
      content_type: "application/json",
      type: "object",
      fields: { data: { type: "array", items: "object" }, pagination: { type: "object" }, note: { type: "string" } },
    });
    expect(r.shape_check).toMatchObject({ checked: true, required_ok: true, types_ok: true, content_type_ok: true, problems: [], shapes_commit: COMMIT });
    const s = JSON.stringify(r);
    for (const secret of ["SECRET_VALUE", "SECRET_INPUT", OWNER, "0123456789abcdef0123456789abcdef", "1.5"]) expect(s).not.toContain(secret);
    expect(r.request_id_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("checks required fields, their types and the content type; says why when it cannot", () => {
    const url = "https://api.example.com/v1/price";
    const miss = checkShape(url, shapeOf(JSON.stringify({ data: {} }), "application/json"), defs, null);
    expect(miss).toMatchObject({ checked: true, required_ok: false, types_ok: false });
    expect(miss.problems).toEqual(["required: $.pagination missing", 'type: $.data is object, published "array"']);
    expect(checkShape(url, shapeOf("<html>", "text/html"), defs, null)).toMatchObject({ checked: false, content_type_ok: false });
    expect(checkShape("https://other.example/x", shapeOf("{}", "application/json"), defs, null).reason).toBe("no published shape for this URL");
    expect(checkShape("https://api.example.com/v1/nofields", shapeOf("{}", "application/json"), defs, null).reason).toMatch(/names no fields/);
    expect(checkShape(url, shapeOf("{}", "application/json"), null, "output shapes unreadable (HTTP 404)")).toMatchObject({ checked: false, reason: "output shapes unreadable (HTTP 404)" });
  });

  it("a dictionary keyed by addresses or tokens is recorded as a dict, without its keys", () => {
    const byAddr = shapeOf(JSON.stringify({ "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913": { usd: 1 }, "0x4200000000000000000000000000000000000006": { usd: 3000 } }), "application/json");
    expect(byAddr).toEqual({ content_type: "application/json", type: "dict", items: "object" });
    const byTicker = shapeOf(JSON.stringify({ prices: { BTC: 1, ETH: 2, SOL: 3 } }), "application/json");
    expect(byTicker.fields).toEqual({ prices: { type: "dict" } });
    expect(JSON.stringify(byTicker)).not.toContain("BTC");
    expect(shapeOf("x".repeat(10), "text/plain", { truncated: true }).reason).toBe("body too long to keep whole");
  });

  it("failed payments are kept with the same fields", async () => {
    vi.stubEnv("AGENTPAY_OWNER_WALLETS", OWNER);
    const store = memoryStore();
    const r = await keepOwnerRecord(rec(), { status: "rejected_by_seller", paid: false, http_status: 402, refusal_reason: "fee_payer_transferring_funds", tx: null }, store);
    expect(r).toMatchObject({ status: "rejected_by_seller", stopped_at: "fee_payer_transferring_funds", paid: false, tx: null, shape: null, shape_check: null });
    expect((await listOwnerRecords(store)).map((x) => x.status)).toEqual(["rejected_by_seller"]);
  });

  it("the shapes are read once per pinned commit; unreadable means not checked (no older definition)", async () => {
    const store = memoryStore();
    const f = vi.fn(async () => new Response(JSON.stringify({ by_url: defs.by_url }), { status: 200 }));
    expect((await loadShapes(store, f as any, "b".repeat(40))).defs?.commit).toBe("b".repeat(40));
    await loadShapes(store, f as any, "b".repeat(40));
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe(`https://raw.githubusercontent.com/kato9292929/seller-probe/${"b".repeat(40)}/targets/output-shapes.json`);
    const bad = vi.fn(async () => new Response("no", { status: 404 }));
    expect(await loadShapes(store, bad as any, "c".repeat(40))).toEqual({ defs: null, reason: "output shapes unreadable (HTTP 404)" });
    expect((await loadShapes(store, bad as any, undefined)).reason).toMatch(/no pinned commit/);
  });

  it("the read endpoint answers only with the token; without a configured token nobody can read", async () => {
    const token = "t".repeat(40);
    expect(authorized(`Bearer ${token}`, undefined)).toBe(false);
    expect(authorized(`Bearer ${token}`, "short")).toBe(false);
    expect(authorized(null, token)).toBe(false);
    expect(authorized(`Bearer ${"x".repeat(40)}`, token)).toBe(false);
    expect(authorized(`Bearer ${token}`, token)).toBe(true);
    vi.stubEnv("AGENTPAY_RECORDS_TOKEN", token);
    expect((await handleOwnerRecords(new Request("https://agentpay.example/api/owner-records"))).status).toBe(401);
    expect((await handleOwnerRecords(new Request("https://agentpay.example/api/owner-records", { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
    const ok = await handleOwnerRecords(new Request("https://agentpay.example/api/owner-records", { headers: { authorization: `Bearer ${token}` } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ records: [] });
  });

  it("urlToPath drops the query and fragment", () => {
    expect(urlToPath("https://API.example.com/a/b?x=1#y")).toBe("https://api.example.com/a/b");
  });
});

describe("owner records: Lightning", () => {
  const SECRET = "s".repeat(40);
  const lnRec = (params: Record<string, unknown>) => ({
    id: "fedcba9876543210fedcba9876543210",
    payer: "lightning:conn-1",
    network: "lnbtc:000000000019d6689c085ae165831e93",
    amount: "21000",
    price: "21 sats",
    createdAt: Date.parse("2026-12-05T02:00:00Z"),
    input: { url: "https://ln.example.com/v1/data?q=1", method: "GET" },
    params,
  });
  const paid = {
    status: "fulfilled", http_status: 200, paid: true, body: JSON.stringify({ ok: true }), content_type: "application/json", encoding: "text", truncated: false,
    body_sha256: "e".repeat(64), tx: null, settlement: "unknown",
    lightning: { protocol: "lnbtc", payment_hash: "9".repeat(64), delivered: true, proof: "SHA-256(preimage) equals the invoice's payment hash: paid." },
  };

  it("the owner's secret in the connection URL marks the owner's connection; only the flag is kept", async () => {
    const { parseParams, isOwnerSecret } = await import("../src/remote/params.js");
    vi.stubEnv("AGENTPAY_OWNER_LIGHTNING", SECRET);
    expect(parseParams(new URL(`https://a.example/mcp?owner=${SECRET}`)).ownerLightning).toBe(true);
    expect(parseParams(new URL("https://a.example/mcp?owner=wrong")).ownerLightning).toBeUndefined();
    expect(parseParams(new URL("https://a.example/mcp")).ownerLightning).toBeUndefined();
    expect(JSON.stringify(parseParams(new URL(`https://a.example/mcp?owner=${SECRET}`)))).not.toContain(SECRET);
    vi.stubEnv("AGENTPAY_OWNER_LIGHTNING", "");
    expect(isOwnerSecret(SECRET)).toBe(false);
  });

  it("keeps the payment hash, sats, the 402's USD price and the preimage check; never the preimage or invoice", async () => {
    const store = memoryStore();
    expect(await keepOwnerRecord(lnRec({}), paid, store)).toBeNull();
    const r = await keepOwnerRecord(lnRec({ ownerLightning: true }), { ...paid, lightning: { ...paid.lightning, preimage: "PREIMAGE_SECRET" }, invoice: "lnbc210n1INVOICE" }, store, undefined, { usdOffered: "0.02" });
    expect(r).toMatchObject({ network: "lightning", tx: null, payment_hash: "9".repeat(64), amount_sats: "21", usd_offered: "0.02", preimage_matches: true, url: "https://ln.example.com/v1/data" });
    const s = JSON.stringify(await listOwnerRecords(store));
    for (const secret of ["PREIMAGE_SECRET", "lnbc210n1INVOICE", "conn-1"]) expect(s).not.toContain(secret);
  });

  it("the USD price is read from the 402's USD option, or null when it shows none", async () => {
    const { usdOffered } = await import("../src/remote/owner-records.js");
    expect(usdOffered({ accepts: [{ network: "lnbtc:000000000019d6689c085ae165831e93", asset: "BTC", amount: "21000" }, { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "20000" }] })).toBe("0.02");
    expect(usdOffered({ l402: true, accepts: [{ network: "lnbtc:000000000019d6689c085ae165831e93", asset: "BTC", amount: "21000" }] })).toBeNull();
  });
});
