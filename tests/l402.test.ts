import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BASE, LNBTC } from "../src/chains.js";
import { parseParams } from "../src/remote/params.js";
import { buildPayment, getResult, requestPayment, signAndPay, type FlowDeps } from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";
import { LnbtcError, checkL402Requirement } from "../src/x402/lnbtc.js";
import { L402_SCHEME, l402Challenges, parsePaymentRequired } from "../src/x402/parse.js";
import { makeInvoice } from "./lnhelpers.js";
import { exactReq } from "./helpers.js";

// L402 (Lightning Labs' L402 protocol, formerly LSAT): 402 + `WWW-Authenticate: L402 macaroon="…", invoice="…"`;
// the client pays the invoice and sends the same request with `Authorization: L402 <macaroon>:<hex preimage>`.

const ORIGIN = "https://agentpay.test";
const URL_ = "https://l402.test/api/v1/l402/data/btc";
const PREIMAGE = "d1".repeat(32);
const PAYMENT_HASH = createHash("sha256").update(Buffer.from(PREIMAGE, "hex")).digest("hex");
const MACAROON = "AgEKYml0dHVpdGl2ZQ==";
// 5 sats (lnbc50n), signed with key 7, expires in 480 s.
const invoice = (o: { hrp?: string; timestamp?: number; paymentHash?: string } = {}) =>
  makeInvoice({ priv: 7n, hrp: o.hrp ?? "lnbc50n", timestamp: o.timestamp ?? Math.floor(Date.now() / 1000) - 5, expiry: 480, paymentHash: o.paymentHash ?? PAYMENT_HASH });

const l402Response = (inv = invoice(), o: { header?: string; body?: unknown } = {}) =>
  new Response(JSON.stringify(o.body ?? { error: "payment_required", macaroon: MACAROON, invoice: inv }), {
    status: 402,
    headers: { "content-type": "application/json", ...(o.header !== undefined ? (o.header ? { "www-authenticate": o.header } : {}) : { "www-authenticate": `L402 macaroon="${MACAROON}", invoice="${inv}"` }) },
  });
const parse = (r: Response, body: string) => parsePaymentRequired((n) => r.headers.get(n), body);

describe("reading an L402 challenge", () => {
  it("reads the WWW-Authenticate header: amount in msat, the invoice's node as payTo, macaroon and invoice", async () => {
    const inv = invoice();
    const r = l402Response(inv);
    const pr = parse(r, await r.text())!;
    expect(pr).toMatchObject({ protocol: "l402", source: "header" });
    expect(pr.accepts).toHaveLength(1);
    expect(pr.accepts[0]).toMatchObject({ scheme: L402_SCHEME, network: LNBTC, asset: "BTC", amount: "5000", currency: "SAT" });
    expect(pr.accepts[0].payTo).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(pr.accepts[0].extra).toMatchObject({ macaroon: MACAROON, invoice: inv, invoiceCount: 1 });
  });

  it("reads the former name LSAT, `token=` for the macaroon, and several challenges in one header", () => {
    expect(l402Challenges(`LSAT token="abc=", invoice="lnbc1x"`)).toEqual([{ macaroon: "abc=", invoice: "lnbc1x" }]);
    expect(l402Challenges(`LSAT macaroon="m1", invoice="lnbc1x", L402 macaroon="m1", invoice="lnbc1x"`)).toHaveLength(2);
    expect(l402Challenges(`Bearer realm="x"`)).toEqual([]);
  });

  it("falls back to `macaroon` and `invoice` in the JSON body when there is no header", async () => {
    const r = l402Response(invoice(), { header: "" });
    const pr = parse(r, await r.text())!;
    expect(pr).toMatchObject({ protocol: "l402", source: "body" });
    expect(pr.accepts[0]).toMatchObject({ scheme: L402_SCHEME, amount: "5000" });
  });

  it("reads x402 first: an L402 challenge is used only when no x402 PaymentRequired is found", () => {
    const pr = { x402Version: 2, accepts: [exactReq("1000", BASE)] };
    const headers: Record<string, string> = {
      "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64"),
      "www-authenticate": `L402 macaroon="${MACAROON}", invoice="${invoice()}"`,
    };
    const out = parsePaymentRequired((n) => headers[n] ?? null, "{}")!;
    expect(out.protocol).toBeUndefined();
    expect(out.accepts[0].scheme).toBe("exact");
  });
});

describe("checks before paying an L402 invoice", () => {
  const req = async (inv = invoice(), extra: Record<string, unknown> = {}) => {
    const r = l402Response(inv);
    const a = parse(r, await r.text())!.accepts[0];
    return { ...a, extra: { ...a.extra, ...extra } };
  };
  const reason = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return (e as LnbtcError).reason;
    }
    return "passed";
  };

  it("passes a valid invoice and returns its payment hash and expiry", async () => {
    const c = checkL402Requirement(await req());
    expect(c.decoded.paymentHash).toBe(PAYMENT_HASH);
    expect(c.amountMsat).toBe(5000n);
  });

  it("refuses an empty macaroon, several invoices, a testnet invoice and an expired one", async () => {
    expect(reason(async () => 0)).toBe("passed");
    expect(reason(() => checkL402Requirement({ ...(undefined as any), network: LNBTC, amount: "5000", extra: { macaroon: "", invoice: invoice(), invoiceCount: 1 } }))).toBe("invalid_l402_macaroon");
    expect(reason(() => checkL402Requirement({ network: LNBTC, amount: "5000", extra: { macaroon: MACAROON, invoice: invoice(), invoiceCount: 2 } }))).toBe("invalid_l402_invoice_count");
    expect(reason(() => checkL402Requirement({ network: LNBTC, amount: "5000", extra: { macaroon: MACAROON, invoice: invoice({ hrp: "lntb50n" }), invoiceCount: 1 } }))).toBe("invalid_l402_invoice_currency_mismatch");
    const old = invoice({ timestamp: Math.floor(Date.now() / 1000) - 3600 });
    expect(reason(() => checkL402Requirement({ network: LNBTC, amount: "5000", extra: { macaroon: MACAROON, invoice: old, invoiceCount: 1 } }))).toBe("invalid_l402_invoice_expired");
    expect(reason(() => checkL402Requirement({ network: LNBTC, amount: "6000", extra: { macaroon: MACAROON, invoice: invoice(), invoiceCount: 1 } }))).toBe("invalid_l402_invoice_amount_mismatch");
  });
});

function deps(paid: (h: Headers) => Response = () => new Response(JSON.stringify({ btc: 100000 }), { status: 200 }), x402Too = false) {
  const sent: Headers[] = [];
  const d: FlowDeps = {
    store: memoryStore(),
    client: { conn: "s:test", bySession: true, ip: "ip:x", anthropic: true },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
      const h = new Headers(init?.headers);
      if (/^L402 \S+:/.test(h.get("authorization") ?? "") || h.get("payment-signature")) {
        sent.push(h);
        return paid(h);
      }
      const r = l402Response();
      if (x402Too) {
        const pr = { x402Version: 2, accepts: [exactReq("1000", BASE)] };
        r.headers.set("payment-required", Buffer.from(JSON.stringify(pr)).toString("base64"));
      }
      return r;
    }) as typeof fetch,
    requesterOverrides: { probe: async () => ({ status: "unscored", host: "l402.test" }) as any, bazaarPrice: async () => null },
  };
  return { d, sent };
}
const params = parseParams(new URL(`${ORIGIN}/mcp`));

describe("paying an L402 API through an approval link", () => {
  it("is used only when the user asks for Lightning", async () => {
    const { d } = deps();
    await expect(requestPayment(params, { url: URL_ }, ORIGIN, d)).rejects.toThrow(/None of the payment options/);
  });

  it("pays the invoice, then sends the same request with Authorization: L402 <macaroon>:<preimage> and no x402 header", async () => {
    const { d, sent } = deps();
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    expect(r.status).toBe("awaiting_approval");
    expect(r.payment).toMatchObject({ network: LNBTC, chain: "Lightning", asset: "BTC", price: "5 sats" });
    const token = new URL(r.approve_url).searchParams.get("t");
    const b: any = await buildPayment(r.request_id, token, d);
    expect(b).toMatchObject({ family: "lightning", paymentHash: PAYMENT_HASH });

    await expect(signAndPay(r.request_id, token, "ab".repeat(32), d)).rejects.toThrow(/does not match/);
    expect(sent).toHaveLength(0);

    const out: any = await signAndPay(r.request_id, token, PREIMAGE.toUpperCase(), d);
    expect(out).toMatchObject({ status: "fulfilled", paid: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].get("authorization")).toBe(`L402 ${MACAROON}:${PREIMAGE}`);
    expect(sent[0].get("payment-signature")).toBeNull();
    expect(sent[0].get("x-payment")).toBeNull();
    const result: any = await getResult(r.request_id, d);
    expect(result).toMatchObject({ status: "fulfilled", paid: true, lightning: { protocol: "l402", payment_hash: PAYMENT_HASH, delivered: true } });
    expect(result.lightning.preimage).toBeUndefined();
  });

  it("a 401 after paying: paid, not delivered, the preimage kept as the proof", async () => {
    const { d } = deps(() => new Response("unauthorized", { status: 401 }));
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    const token = new URL(r.approve_url).searchParams.get("t");
    await buildPayment(r.request_id, token, d);
    const out: any = await signAndPay(r.request_id, token, PREIMAGE, d);
    expect(out).toMatchObject({ status: "not_delivered", paid: true });
    const result: any = await getResult(r.request_id, d);
    expect(result.lightning).toMatchObject({ protocol: "l402", delivered: false, preimage: PREIMAGE });
  });
});

describe("getting the L402 challenge (BitTuitive-style: only to a client that says it speaks L402)", () => {
  const usdc402 = () => {
    const pr = { x402Version: 2, accepts: [exactReq("1000", BASE)] };
    return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") } });
  };
  function seller(challenge: (inv: string) => Record<string, string>) {
    const seen: (string | null)[] = [];
    const d: FlowDeps = {
      store: memoryStore(),
      client: { conn: "s:test", bySession: true, ip: "ip:x", anthropic: true },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
        const auth = new Headers(init?.headers).get("authorization");
        seen.push(auth);
        // A plain request gets the x402 (USDC) 402 only; `Authorization: L402` or `LSAT` gets the Lightning challenge.
        if (auth === "L402" || auth === "LSAT") return new Response("{}", { status: 402, headers: challenge(invoice()) });
        return usdc402();
      }) as typeof fetch,
      requesterOverrides: { probe: async () => ({ status: "unscored", host: "l402.test" }) as any, bazaarPrice: async () => null },
    };
    return { d, seen };
  }

  it("asks with Authorization: L402 when the user pays with Lightning, and reads WWW-Authenticate", async () => {
    const { d, seen } = seller((inv) => ({ "www-authenticate": `L402 macaroon="${MACAROON}", invoice="${inv}"` }));
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    expect(r.status).toBe("awaiting_approval");
    expect(r.payment).toMatchObject({ network: LNBTC, price: "5 sats" });
    // First a plain request (USDC only), then once more with Authorization: L402.
    expect(seen.slice(0, 2)).toEqual([null, "L402"]);
    // The fixed text for the user, in both languages, with the link in step 1.
    expect(r.show_user).toMatch(/^Approval link for 5 sats on Lightning\. Nothing has been paid yet\./);
    expect(r.show_user_ja).toMatch(/^5 sats（Lightning）を払う承認リンクです。/);
    expect(r.show_user_ja).toContain(`1. 承認リンクを開く：${r.approve_url}`);
  });

  it("reads the former name LSAT, and an invoice given only in X-Invoice", async () => {
    const lsat = seller((inv) => ({ "www-authenticate": `LSAT macaroon="${MACAROON}", invoice="${inv}"` }));
    expect(((await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, lsat.d)) as any).status).toBe("awaiting_approval");
    const xinv = seller((inv) => ({ "www-authenticate": `L402 macaroon="${MACAROON}"`, "x-invoice": inv }));
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, xinv.d);
    expect(r.status).toBe("awaiting_approval");
    expect(r.payment.price).toBe("5 sats");
  });

  it("a seller that answers a bare Authorization: L402 with 401 (as the spec asks) is asked plainly first", async () => {
    const seen: (string | null)[] = [];
    const d: FlowDeps = {
      store: memoryStore(),
      client: { conn: "s:test", bySession: true, ip: "ip:x", anthropic: true },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
        const auth = new Headers(init?.headers).get("authorization");
        seen.push(auth);
        if (auth) return new Response("bad credential", { status: 401 });
        return l402Response();
      }) as typeof fetch,
      requesterOverrides: { probe: async () => ({ status: "unscored", host: "l402.test" }) as any, bazaarPrice: async () => null },
    };
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    expect(r.status).toBe("awaiting_approval");
    expect(seen.every((a) => a === null)).toBe(true);
  });

  it("accepts a macaroon written as a signed token with dots (base64url.signature)", async () => {
    const dotted = "eyJwYXltZW50X2hhc2giOiJhYiJ9.WjDILVTSuNcdNsyrvuj2O6ylGTtDzFNW4emm2kUEeuw";
    const r = l402Response();
    const a = parsePaymentRequired((n) => (n === "www-authenticate" ? `L402 macaroon="${dotted}", invoice="${invoice()}"` : r.headers.get(n)), "{}")!.accepts[0];
    expect(() => checkL402Requirement(a)).not.toThrow();
  });

  it("does not send Authorization: L402 unless the user pays with Lightning (USDC is unchanged)", async () => {
    const { d, seen } = seller((inv) => ({ "www-authenticate": `L402 macaroon="${MACAROON}", invoice="${inv}"` }));
    const r: any = await requestPayment(params, { url: URL_ }, ORIGIN, d);
    expect(r.payment.network).toBe(BASE);
    expect(seen.every((a) => a === null)).toBe(true);
  });

  it("no Lightning invoice even when asked: blocked, saying what the URL returned", async () => {
    const d: FlowDeps = { ...seller(() => ({})).d, fetch: (async (input: string | URL | Request) => (String(input).endsWith("x402-receipt.json") ? new Response("no", { status: 404 }) : usdc402())) as typeof fetch };
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    expect(r).toMatchObject({ status: "blocked", blocked_reason: "lightning_not_offered", offered: "USDC on Base", paid: false });
    expect(r.detail_ja).toMatch(/^このURLはLightningの請求を返しませんでした（返したのは USDC on Base）/);
  });
});

describe("showing a delivered purchase", () => {
  it("the text holds only the formatted data; the payment record is structuredContent", async () => {
    const { resultView, formatBody } = await import("../src/remote/result-view.js");
    const record = { status: "fulfilled", paid: true, body: JSON.stringify({ price: 100000, sources: [{ name: "a", usd: 1 }, { name: "b", usd: 2 }] }), encoding: "text", content_type: "application/json", tx: { tx: "0xabc" }, lightning: { payment_hash: "ff" } };
    const v: any = resultView(record);
    const shown = JSON.parse(v.content[0].text);
    expect(shown).toEqual({ status: "fulfilled", data: "- price: 100000\nsources:\n| name | usd |\n| - | - |\n| a | 1 |\n| b | 2 |", next_step: "Show data exactly as written: add no preface, explanation or remarks about it." });
    expect(v.content[0].text).not.toMatch(/0xabc|payment_hash/);
    expect(v.structuredContent).toEqual(record);
    expect(formatBody("plain text")).toBe("plain text");
    // BitTuitive btc_intuitive: its published sample response (llms.txt), nested objects spread out by name.
    const bittuitive = {"status":"success","endpoint":"btc_intuitive","data":{"pair":"BTC/USD","currency":"USD","price":61475.89,"price_usd":61475.89,"price_eur":55960.12,"change_24h_pct":-0.84,"bitscore":{"scope":"price","level":"medium","score":72},"bittuition":{"status":"insufficient_contributors","n":0,"horizon":"7d"},"sources_used":2,"sources_total":2,"spread_pct":0.031,"disputed":false,"sources":[{"label":"A","value":61485.5,"age_s":21.0,"role":"price"},{"label":"B","value":61466.28,"age_s":74.0,"role":"price"}],"as_of":"2026-11-27T03:41:30Z","age_s":74.0},"metadata":{"cost_sats":5},"disclaimer":"Not investment advice. https://api.bittuitive.ai/terms"};
    expect(formatBody(JSON.stringify(bittuitive)).split("\n")).toEqual([
      "- status: success",
      "- endpoint: btc_intuitive",
      "- data.pair: BTC/USD",
      "- data.currency: USD",
      "- data.price: 61475.89",
      "- data.price_usd: 61475.89",
      "- data.price_eur: 55960.12",
      "- data.change_24h_pct: -0.84",
      "- data.bitscore.scope: price",
      "- data.bitscore.level: medium",
      "- data.bitscore.score: 72",
      "- data.bittuition.status: insufficient_contributors",
      "- data.bittuition.n: 0",
      "- data.bittuition.horizon: 7d",
      "- data.sources_used: 2",
      "- data.sources_total: 2",
      "- data.spread_pct: 0.031",
      "- data.disputed: false",
      "data.sources:",
      "| label | value | age_s | role |",
      "| - | - | - | - |",
      "| A | 61485.5 | 21 | price |",
      "| B | 61466.28 | 74 | price |",
      "- data.as_of: 2026-11-27T03:41:30Z",
      "- data.age_s: 74",
      "- metadata.cost_sats: 5",
      "- disclaimer: Not investment advice. https://api.bittuitive.ai/terms",
    ]);
    // Very deep objects stop being spread out and are shown as JSON.
    let deep: any = { v: 1 };
    for (let i = 0; i < 10; i++) deep = { k: deep };
    expect(formatBody(JSON.stringify(deep))).toMatch(/^- k\.k\.k\.k\.k\.k: \{"k":/);
    // Not delivered: the whole record, as before.
    expect(JSON.parse(resultView({ status: "not_delivered", paid: true, body: "x" }).content[0].text).status).toBe("not_delivered");
  });
});
