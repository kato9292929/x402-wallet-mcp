import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1";
import { LNBTC, parseUsdToMicros } from "../src/chains.js";
import { SpendGuard } from "../src/limits.js";
import { configFor, parseParams } from "../src/remote/params.js";
import { buildPayment, buyData, getResult, requestPayment, signAndPay, submitPreimage, type FlowDeps } from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";
import { httpRequestHash } from "../src/x402/lnbtc.js";
import { makeInvoice } from "./lnhelpers.js";

const ORIGIN = "https://agentpay.test";
const URL_ = "https://pi.test/digits-of-pi?digits=3";
const PRIV = 7n;
const PAY_TO = secp256k1.getPublicKey(PRIV.toString(16).padStart(64, "0"), true);
const PAY_TO_HEX = Buffer.from(PAY_TO).toString("hex");
const PREIMAGE = "c0".repeat(32);
const PAYMENT_HASH = createHash("sha256").update(Buffer.from(PREIMAGE, "hex")).digest("hex");
const REQ_HASH = httpRequestHash({ method: "GET", url: URL_, body: new Uint8Array(), headers: {} }, []);

const lnAccept = (o: { amount?: string; priv?: bigint; descriptionHash?: string } = {}) => ({
  scheme: "exact",
  network: LNBTC,
  asset: "BTC",
  amount: o.amount ?? "100000",
  payTo: PAY_TO_HEX,
  maxTimeoutSeconds: 300,
  extra: {
    assetTransferMethod: "bolt11",
    paymentFlow: "upfront",
    requestHash: REQ_HASH,
    requestBindingProfile: "http:1",
    requestBindingParams: { headers: [] },
    invoice: makeInvoice({
      priv: o.priv ?? PRIV,
      hrp: "lnbc1u",
      timestamp: Math.floor(Date.now() / 1000) - 5,
      descriptionHash: o.descriptionHash ?? REQ_HASH,
      paymentHash: PAYMENT_HASH,
    }),
  },
});
const res402 = (accepts: unknown[]) => {
  const pr = { x402Version: 2, resource: { url: URL_ }, accepts };
  return new Response(JSON.stringify(pr), { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") } });
};

function deps(accepts: () => unknown[], paid: (headers: Headers) => Response = () => new Response(JSON.stringify({ pi: "3.142" }), { status: 200 })) {
  const sent: Headers[] = [];
  const d: FlowDeps = {
    store: memoryStore(),
    client: { conn: "s:test", bySession: true, ip: "ip:x", anthropic: true },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
      const h = new Headers(init?.headers);
      if (h.get("payment-signature")) {
        sent.push(h);
        return paid(h);
      }
      return res402(accepts());
    }) as typeof fetch,
    requesterOverrides: { probe: async () => ({ status: "unscored", host: "pi.test" }) as any, bazaarPrice: async () => null },
  };
  return { d, sent };
}
// Lightning is paused for everyone; a connection with ?lightning=test turns it on to test.
const params = parseParams(new URL(`${ORIGIN}/mcp?lightning=test`));

describe("Lightning (x402 lnbtc) through an approval link", () => {
  it("checks the invoice before a link, pays with the preimage, and sends exactly the accepted terms", async () => {
    const { d, sent } = deps(() => [lnAccept()]);
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    expect(r.status).toBe("awaiting_approval");
    expect(r.payment).toMatchObject({ network: LNBTC, chain: "Lightning", asset: "BTC", price: "100 sats" });
    expect(r.payment.priceUsd).toBeUndefined();
    expect(r.show_user).toMatch(/phone's camera/);
    expect(r.show_user).not.toMatch(/NWC/);
    expect(r.show_user).toMatch(/cannot be refunded/);

    const token = new URL(r.approve_url).searchParams.get("t");
    const b: any = await buildPayment(r.request_id, token, d);
    expect(b).toMatchObject({ family: "lightning", paymentHash: PAYMENT_HASH, maxFeeSats: "10" });

    // A preimage that does not hash to the payment hash is refused, and nothing reaches the seller.
    await expect(signAndPay(r.request_id, token, "ab".repeat(32), d)).rejects.toThrow(/does not match/);
    expect(sent).toHaveLength(0);

    const out: any = await signAndPay(r.request_id, token, PREIMAGE, d);
    expect(out).toMatchObject({ status: "fulfilled", paid: true });
    expect(sent).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(sent[0].get("payment-signature")!, "base64").toString());
    expect(payload).toMatchObject({ x402Version: 2, accepted: { network: LNBTC, payTo: PAY_TO_HEX, amount: "100000" }, payload: { preimage: PREIMAGE } });
    expect(payload.accepted.extra.invoice).toBe(b.invoice);
    const result: any = await getResult(r.request_id, d);
    expect(result).toMatchObject({ status: "fulfilled", paid: true, settlement: "verified", lightning: { payment_hash: PAYMENT_HASH } });
    expect(result.lightning.preimage).toBeUndefined();
  });

  it("paid but not delivered: keeps the preimage as the proof and says there is no refund", async () => {
    const { d } = deps(() => [lnAccept()], () => new Response(JSON.stringify({ error: "settle failed" }), { status: 502 }));
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    const token = new URL(r.approve_url).searchParams.get("t");
    await buildPayment(r.request_id, token, d);
    const out: any = await signAndPay(r.request_id, token, PREIMAGE, d);
    expect(out).toMatchObject({ status: "not_delivered", paid: true });
    const result: any = await getResult(r.request_id, d);
    expect(result.lightning).toMatchObject({ payment_hash: PAYMENT_HASH, preimage: PREIMAGE });
    expect(result.lightning.note).toMatch(/no refund/);
  });

  it("makes no link when the invoice fails a check (another signer, another amount, another request)", async () => {
    for (const bad of [lnAccept({ priv: 8n }), lnAccept({ amount: "120000" }), lnAccept({ descriptionHash: "ff".repeat(32) })]) {
      const { d } = deps(() => [bad]);
      const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
      expect(r).toMatchObject({ status: "blocked", blocked_reason: "lightning_invoice_invalid" });
      expect(r.check).toMatch(/^invalid_exact_lnbtc_/);
    }
  });

  it("is chosen only when asked (or the only option): USDC first otherwise", async () => {
    const usdc = { scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
    const both = deps(() => [lnAccept(), usdc]);
    expect(((await requestPayment(params, { url: URL_ }, ORIGIN, both.d)) as any).payment.asset).toBe("USDC");
    expect(((await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, deps(() => [lnAccept(), usdc]).d)) as any).payment.asset).toBe("BTC");
  });
});

describe("sats limits", () => {
  it("are their own: max_sats per payment, daily_sats with the max_fee_sats allowance, lower-only", () => {
    const cfg = configFor(parseParams(new URL(`${ORIGIN}/mcp`)));
    expect(cfg).toMatchObject({ perCallMaxSats: "150", perCallMaxFeeSats: "10", perSessionMaxSats: "1500" });
    const g = new SpendGuard(parseUsdToMicros("0.99"), parseUsdToMicros("149"), 0n);
    expect(() => g.checkAmount(cfg, parseUsdToMicros("100"), "SAT")).not.toThrow();
    expect(() => g.checkAmount(cfg, parseUsdToMicros("151"), "SAT")).toThrow(/per-call limit for Lightning/);
    // 1,400 sats spent: 100 + the 10-sat fee allowance would pass 1,500.
    const full = new SpendGuard(0n, 0n, parseUsdToMicros("1400"));
    expect(() => full.checkAmount(cfg, parseUsdToMicros("95"), "SAT")).toThrow(/per-session limit for Lightning/);
    expect(() => full.checkAmount(cfg, parseUsdToMicros("90"), "SAT")).not.toThrow();
    const lower = configFor(parseParams(new URL(`${ORIGIN}/mcp?max_sats=50&max_fee_sats=3&daily_sats=200`)));
    expect(lower).toMatchObject({ perCallMaxSats: "50", perCallMaxFeeSats: "3", perSessionMaxSats: "200" });
    const higher = configFor(parseParams(new URL(`${ORIGIN}/mcp?max_sats=5000&max_fee_sats=100&daily_sats=99999`)));
    expect(higher).toMatchObject({ perCallMaxSats: "150", perCallMaxFeeSats: "10", perSessionMaxSats: "1500" });
  });
});

describe("Lightning terms changed between the link and Pay", () => {
  const OTHER = secp256k1.getPublicKey((9n).toString(16).padStart(64, "0"), true);
  const otherAccept = () => {
    const a: any = lnAccept({ priv: 9n });
    a.payTo = Buffer.from(OTHER).toString("hex");
    return a;
  };
  for (const [what, second] of [
    ["another payee (node key)", otherAccept],
    ["another amount", () => lnAccept({ amount: "120000" })],
  ] as const) {
    it(`stops before an invoice is shown: ${what}`, async () => {
      let n = 0;
      const { d, sent } = deps(() => (n++ === 0 ? [lnAccept()] : [second()]));
      const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
      expect(r.status).toBe("awaiting_approval");
      const token = new URL(r.approve_url).searchParams.get("t");
      // Either the re-check of the new invoice or the comparison with what the page showed stops it.
      await expect(buildPayment(r.request_id, token, d)).rejects.toThrow(/terms changed|Stopped by a check/);
      expect(sent).toHaveLength(0);
      expect(await getResult(r.request_id, d)).toMatchObject({ status: "blocked", paid: false });
    });
  }
});

describe("Lightning on two devices", () => {
  it("the page shows a QR code of itself, and the preimage is taken until the invoice expires plus 60 seconds", async () => {
    const { approvalPage } = await import("../src/remote/page.js");
    const { pageRecord } = await import("../src/remote/payments.js");
    const { d } = deps(() => [lnAccept()]);
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    const token = new URL(r.approve_url).searchParams.get("t");
    const html = approvalPage(await pageRecord(r.request_id, token, d), ORIGIN);
    expect(html).toMatch(/<svg[^>]*>/);
    expect(html).toMatch(/Paying with a phone wallet/);
    const b: any = await buildPayment(r.request_id, token, d);
    const rec = await pageRecord(r.request_id, token, d);
    expect(rec.expiresAt).toBeGreaterThanOrEqual(b.invoiceExpiresAt + 60_000);
  });
});

describe("Lightning only when asked, and the fixes for paying on a phone", () => {
  it("is used only when the user asks to pay with Lightning, never on its own, on any connection", async () => {
    const plain = parseParams(new URL(`${ORIGIN}/mcp`));
    // The seller takes only Lightning: without asking, nothing is payable.
    await expect(requestPayment(plain, { url: URL_ }, ORIGIN, deps(() => [lnAccept()]).d)).rejects.toThrow(/None of the payment options/);
    // Asked for (asset BTC, or network lightning): a link.
    expect(((await requestPayment(plain, { url: URL_, asset: "BTC" }, ORIGIN, deps(() => [lnAccept()]).d)) as any).status).toBe("awaiting_approval");
    expect(((await requestPayment(plain, { url: URL_, network: "lightning" }, ORIGIN, deps(() => [lnAccept()]).d)) as any).status).toBe("awaiting_approval");
    // The approval page offers only the confirmed way: a wallet app on this device, and the preimage pasted.
    const { approvalPage } = await import("../src/remote/page.js");
    const { pageRecord } = await import("../src/remote/payments.js");
    const { d } = deps(() => [lnAccept()]);
    const r: any = await requestPayment(plain, { url: URL_, asset: "BTC" }, ORIGIN, d);
    const html = approvalPage(await pageRecord(r.request_id, new URL(r.approve_url).searchParams.get("t"), d), ORIGIN);
    expect(html).toMatch(/Pay in a wallet app on this device/);
    expect(html).not.toMatch(/id="lnconnect"/);
  });

  it("shows the same invoice when Pay is pressed again, and takes a proof for any invoice issued for the link", async () => {
    let n = 0;
    const second = "d1".repeat(32);
    const secondHash = createHash("sha256").update(Buffer.from(second, "hex")).digest("hex");
    const { d, sent } = deps(() => {
      n++;
      const a: any = lnAccept();
      if (n >= 3) a.extra.invoice = makeInvoice({ priv: PRIV, hrp: "lnbc1u", timestamp: Math.floor(Date.now() / 1000) - 5, descriptionHash: REQ_HASH, paymentHash: secondHash });
      return [a];
    });
    const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
    const token = new URL(r.approve_url).searchParams.get("t");
    const b1: any = await buildPayment(r.request_id, token, d);
    const b2: any = await buildPayment(r.request_id, token, d);
    expect(b2.invoice).toBe(b1.invoice); // no new 402, the same invoice
    // The first invoice's proof is accepted from the chat, and sent once.
    const out: any = await submitPreimage(r.request_id, PREIMAGE, d);
    expect(out).toMatchObject({ status: "fulfilled", paid: true });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(Buffer.from(sent[0].get("payment-signature")!, "base64").toString()).accepted.extra.invoice).toBe(b1.invoice);
  });
});

describe("the name of the app and the Lightning notice", () => {
  it("names no app it has not seen: show_user, show_user_ja and the page say \"your AI agent\", and Lightning is not \"on chain\"", async () => {
    const { approvalPage } = await import("../src/remote/page.js");
    const { pageRecord } = await import("../src/remote/payments.js");
    for (const clientName of [undefined, null, "Meta-Muse", "claude-ai"]) {
      const { d } = deps(() => [lnAccept()]);
      d.client = { ...d.client!, clientName };
      const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
      const html = approvalPage(await pageRecord(r.request_id, new URL(r.approve_url).searchParams.get("t"), d), ORIGIN);
      for (const text of [r.show_user, r.show_user_ja, html, r.payment.daily_limit]) expect(text).not.toMatch(/Claude/);
      expect(html).toContain("Your AI agent wants to pay for this API");
      expect(r.show_user).toContain("Your AI agent then fetches the result");
      expect(r.show_user_ja).toContain("AIエージェントが結果を取ってきて");
      expect(r.show_user_ja).toContain("ウォレットごとではなくAIエージェントとの接続ごと");
      expect(r.show_user).toContain("directly from your wallet to the seller over the Lightning Network");
      expect(r.show_user_ja).toContain("あなたのウォレットからsellerへ、Lightning Networkで直接送られます");
      expect(r.show_user).not.toMatch(/on chain\./);
      expect(r.show_user_ja).not.toContain("チェーン上");
    }
  });

  it("uses the app's own name once it is listed, and keeps \"on chain\" for stablecoins", async () => {
    const { KNOWN_AGENTS, agentName, approvalMessages } = await import("../src/notice.js");
    KNOWN_AGENTS["test-app"] = { en: "TestApp", ja: "テストアプリ" };
    try {
      expect(agentName("test-app")).toEqual({ en: "TestApp", enStart: "TestApp", ja: "テストアプリ" });
      const { approvalPage } = await import("../src/remote/page.js");
      const { pageRecord } = await import("../src/remote/payments.js");
      const { d } = deps(() => [lnAccept()]);
      d.client = { ...d.client!, clientName: "test-app" };
      const r: any = await requestPayment(params, { url: URL_, asset: "BTC" }, ORIGIN, d);
      expect(r.show_user).toContain("TestApp then fetches the result");
      expect(r.show_user_ja).toContain("テストアプリが結果を取ってきて");
      expect(approvalPage(await pageRecord(r.request_id, new URL(r.approve_url).searchParams.get("t"), d), ORIGIN)).toContain("TestApp wants to pay for this API");
    } finally {
      delete KNOWN_AGENTS["test-app"];
    }
    const usdc = approvalMessages({ family: "evm", price: "0.01 USDC", chain: "Base", asset: "USDC", approveUrl: "https://a.test/x" });
    expect(usdc.en).toContain("directly from your wallet to the seller on chain.");
    expect(usdc.ja).toContain("あなたのウォレットからsellerへ、直接チェーン上で送られます。");
    expect(usdc.en).not.toContain("Lightning Network");
    expect(usdc.en + usdc.ja).not.toMatch(/Claude/);
  });
});

describe("the Lightning 24-hour limit", () => {
  it("counts each payment as its price plus max_fee_sats, per connection, and stops the payment that would go over", async () => {
    const p = parseParams(new URL(`${ORIGIN}/mcp?daily_sats=250`));
    const { d } = deps(() => [lnAccept()]);
    const pay = async () => {
      const r: any = await requestPayment(p, { url: URL_, asset: "BTC" }, ORIGIN, d);
      if (r.status !== "awaiting_approval") return r;
      const token = new URL(r.approve_url).searchParams.get("t");
      await buildPayment(r.request_id, token, d);
      return signAndPay(r.request_id, token, PREIMAGE, d);
    };
    // 100 sats + 10 (max_fee_sats) = 110 counted each time: 110, 220, then 330 > 250.
    expect(await pay()).toMatchObject({ status: "fulfilled", paid: true });
    expect(await pay()).toMatchObject({ status: "fulfilled", paid: true });
    expect(await pay()).toMatchObject({ status: "blocked", paid: false, message: expect.stringMatching(/per-session limit for Lightning/) });
    // Another connection has its own count.
    const other = { ...d, client: { ...d.client!, conn: "s:other" } };
    expect(((await requestPayment(p, { url: URL_, asset: "BTC" }, ORIGIN, other)) as any).status).toBe("awaiting_approval");
  });
});

describe("Lightning and the 24-hour total", () => {
  const KEY = "ap:s:lightning:conn:s:test";
  /** The store follows the tests' clock. */
  const clocked = () => {
    const x = deps(() => [lnAccept()]);
    x.d.store = memoryStore(() => Date.now());
    return x;
  };
  /** The approval page runs in the user's browser, not in the agent's connection. */
  const onPage = (d: FlowDeps): FlowDeps => ({ ...d, client: undefined });
  const list = async (d: FlowDeps) => (await d.store.get<any[]>(KEY)) ?? [];
  const start = async (d: FlowDeps, p = params) => {
    const r: any = await requestPayment(p, { url: URL_, asset: "BTC" }, ORIGIN, d);
    return { r, id: r.request_id as string, t: r.approve_url ? new URL(r.approve_url).searchParams.get("t") : null };
  };
  const later = async (ms: number, run: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  };
  const tight = parseParams(new URL(`${ORIGIN}/mcp?lightning=test&daily_sats=200`));

  it("counts the invoice with the fee allowance when it is shown, once, and keeps it when paid", async () => {
    const { d } = clocked();
    const { id, t } = await start(d);
    expect(await list(d)).toEqual([]);
    await buildPayment(id, t, onPage(d));
    await buildPayment(id, t, onPage(d));
    expect(await list(d)).toMatchObject([{ m: "110000000", c: "SAT", id, x: expect.any(Number) }]);
    expect(await signAndPay(id, t, PREIMAGE, d)).toMatchObject({ paid: true });
    const kept = await list(d);
    expect(kept).toHaveLength(1);
    expect(kept[0].x).toBeUndefined();
    // Another currency's total is not touched.
    expect(kept.every((e) => e.c === "SAT")).toBe(true);
  });

  it("shows no second invoice that would go over, until the first one's time is over unpaid", async () => {
    const { d } = clocked();
    const [a, b] = [await start(d, tight), await start(d, tight)];
    await buildPayment(a.id, a.t, onPage(d));
    await expect(buildPayment(b.id, b.t, onPage(d))).rejects.toThrow(/24-hour limit for Lightning.*nothing was paid/);
    expect(await getResult(b.id, d)).toMatchObject({ status: "blocked", paid: false });
    const until = (await list(d))[0].x;
    await later(until - Date.now() + 1000, async () => {
      const c = await start(d, tight);
      expect(c.r.status).toBe("awaiting_approval");
      await buildPayment(c.id, c.t, onPage(d));
      expect((await list(d)).map((e) => e.id)).toEqual([c.id]);
    });
  });

  it("counts a proof that comes after the link ended, whatever the limit, and does not send it", async () => {
    for (const how of ["chat", "page"] as const) {
      const { d, sent } = clocked();
      const { id, t } = await start(d, tight);
      await buildPayment(id, t, onPage(d));
      const until = (await list(d))[0].x;
      await later(until - Date.now() + 1000, async () => {
        // The total has been used up meanwhile.
        await d.store.set(KEY, [{ t: Date.now(), m: "200000000", c: "SAT", id: "other" }], 86400);
        await expect(submitPreimage(id, "ab".repeat(32), d)).rejects.toThrow(/expired/);
        const out: any = how === "chat" ? await submitPreimage(id, PREIMAGE, d) : await signAndPay(id, t, PREIMAGE, d);
        expect(out).toMatchObject({ status: "not_delivered", paid: true });
        expect((await list(d)).map((e) => e.id)).toEqual(["other", id]);
        await submitPreimage(id, PREIMAGE, d);
        expect(await list(d)).toHaveLength(2);
        expect(await getResult(id, d)).toMatchObject({ paid: true, lightning: { payment_hash: PAYMENT_HASH, preimage: PREIMAGE } });
      });
      expect(sent).toHaveLength(0);
    }
  });
});
