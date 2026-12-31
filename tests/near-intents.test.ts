import { describe, expect, it, vi } from "vitest";
import { ARBITRUM, SOLANA } from "../src/chains.js";
import { quoteProblem } from "../src/x402/near-intents.js";
import { parseParams } from "../src/remote/params.js";
import { buildPayment, getResult, rejectPayment, requestPayment, signAndPay, type FlowDeps } from "../src/remote/payments.js";
import { approvalPage } from "../src/remote/page.js";
import { memoryStore } from "../src/remote/store.js";
import { b64, exactReq, paymentRequired } from "./helpers.js";

const URL_ = "https://seller.test/api";
const ORIGIN = "https://agentpay.test";
const PAYER = "0x1111111111111111111111111111111111111111";
const DEPOSIT = "0x4D3fe0d490C302fdbeA63A87F99bA12F988EaD4f";
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const TX = "0x" + "ab".repeat(32);
const TX2 = "0x" + "cd".repeat(32);
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const pad = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const destination = { network: SOLANA, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: "10000", recipient: "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf" };

const entry = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  scheme: "exact",
  network: ARBITRUM,
  amount: "20203",
  asset: USDC_ARB,
  payTo: "x402:unresolved",
  maxTimeoutSeconds: 600,
  ...over,
  extra: { assetTransferMethod: "transaction-proof", bindingMode: "instrument", assetDeliveryMethod: "near-intents", paymentFlow: "upfront", destination, ...extra },
});
const token = () => `id.${Math.floor(Date.now() / 1000) + 90_000}.sig`;
const quotedOf = (e: any, over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  ...e,
  amount: "20062",
  payTo: DEPOSIT,
  ...over,
  extra: { ...e.extra, operationToken: token(), refundDeadline: new Date(Date.now() + 600_000).toISOString(), ...extra },
});

type Answer = { status: number; receipt?: unknown; body?: unknown };
const pending: Answer = { status: 402, receipt: { success: false, errorReason: "settlement_pending", extra: { status: "PROCESSING" } } };
const paid: Answer = { status: 200, receipt: { success: true, transaction: TX, network: ARBITRUM, extra: { destinationTxHash: "SoLtx" } }, body: { cpi: 1.5 } };

function setup(o: { quote?: (e: any) => any; answers?: Answer[]; usdc?: bigint; eth?: bigint; q?: string; accepts?: any[] } = {}) {
  const store = memoryStore();
  const sent: any[] = [];
  const answers = [...(o.answers ?? [paid])];
  /** What the chain holds: the deposit's transaction and its receipt status. */
  const chain: { logs: string[]; receipts: Record<string, string> } = { logs: [], receipts: {} };
  const deps: FlowDeps = {
    store,
    fetch: (async (input: any, init?: RequestInit) => {
      if (String(input).endsWith("x402-receipt.json")) return new Response("no", { status: 404 });
      const h = new Headers(init?.headers).get("payment-signature");
      if (!h) return new Response("{}", { status: 402, headers: { "payment-required": b64(paymentRequired(o.accepts ?? [exactReq("10000", SOLANA, { feePayer: destination.recipient }), entry()])) } });
      const p = JSON.parse(Buffer.from(h, "base64").toString());
      sent.push(p);
      if (p.payload.type === "quote") {
        const q = (o.quote ?? quotedOf)(p.accepted);
        return new Response('{"error":"requirements_unresolved"}', { status: q ? 402 : 429, headers: q ? { "payment-required": b64(paymentRequired([q])) } : {} });
      }
      const a = answers.length > 1 ? answers.shift()! : answers[0];
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: { "content-type": "application/json", ...(a.receipt ? { "payment-response": b64(a.receipt) } : {}) } });
    }) as typeof fetch,
    requesterOverrides: { probe: async () => ({ status: "unscored", host: "seller.test" }) as any, bazaarPrice: async () => null, checkPayTo: async () => ({ exists: true }), walletCode: async () => "0x" },
    evmRead: async (_n, method, params) => {
      if (method === "eth_call") return "0x" + (o.usdc ?? 5_000_000n).toString(16);
      if (method === "eth_getBalance") return "0x" + (o.eth ?? 10n ** 15n).toString(16);
      if (method === "eth_blockNumber") return "0x64";
      if (method === "eth_getLogs") return chain.logs.map((transactionHash) => ({ transactionHash, data: "0x4e5e" }));
      if (method === "eth_getTransactionReceipt") {
        const status = chain.receipts[params[0] as string];
        return status ? { status, logs: [{ address: USDC_ARB, topics: [TRANSFER, pad(PAYER), pad(DEPOSIT)], data: "0x4e5e" }] } : null;
      }
      throw new Error(method);
    },
  };
  const params = parseParams(new URL(`${ORIGIN}/mcp${o.q ?? ""}`));
  const start = async () => {
    const r: any = await requestPayment(params, { url: URL_, network: "arbitrum" }, ORIGIN, deps);
    return { r, id: r.request_id as string, t: r.approve_url ? new URL(r.approve_url).searchParams.get("t") : null };
  };
  const spent = async () => ((await store.get<{ m: string }[]>(`ap:s:${PAYER}`)) ?? []);
  return { deps, params, sent, chain, start, store, spent };
}
const transfers = (sent: any[]) => sent.filter((p) => p.payload.transactionId);

describe("NEAR Intents: only when the user asks for Arbitrum", () => {
  it("is not used for a plain request, also when the seller offers nothing else", async () => {
    const s = setup();
    const r: any = await requestPayment(s.params, { url: URL_ }, ORIGIN, s.deps);
    expect(r.payment.network).toBe(SOLANA);
    const only = setup({ accepts: [entry()] });
    const e: any = await requestPayment(only.params, { url: URL_ }, ORIGIN, only.deps).catch((x) => x);
    expect(e.message).toMatch(/None of the payment options/);
    expect(JSON.stringify(e.details)).toContain("only when the user asks");
  });

  it("shows what the seller receives with the link", async () => {
    const { r } = await setup().start();
    expect(r).toMatchObject({ status: "awaiting_approval", payment: { network: ARBITRUM, asset: "USDC", seller_receives: "0.01 USDC on Solana" } });
    expect(r.show_user_ja).toContain("sellerはSolanaの0.01 USDCを受け取ります");
    expect(r.show_user).toContain("one-time deposit address");
    expect(r.show_user).not.toContain("directly from your wallet to the seller");
  });

  it("is refused when its terms are not the implemented ones", async () => {
    for (const bad of [entry({}, { bindingMode: "signature" }), entry({ payTo: DEPOSIT }), entry({}, { destination: { ...destination, asset: "Unknown1111" } })]) {
      await expect(setup({ accepts: [bad] }).start()).rejects.toThrow(/None of the payment options/);
    }
  });
});

describe("NEAR Intents: the quote", () => {
  it("asks once, with the wallet as the refund address, and returns the transfer to send", async () => {
    const s = setup();
    const { id, t } = await s.start();
    const b: any = await buildPayment(id, t, s.deps, PAYER);
    expect(s.sent[0].payload).toEqual({ type: "quote", refundTo: PAYER });
    expect(s.sent[0].accepted).toEqual(entry());
    expect(b).toMatchObject({ family: "near-intents", depositAddress: DEPOSIT, sellerReceives: "0.01 USDC on Solana", recipient: destination.recipient, refundTo: PAYER });
    expect(b.amount).toContain("0.020062");
    expect(b.deposit.to).toBe(USDC_ARB);
    expect(b.deposit.data).toBe("0xa9059cbb" + pad(DEPOSIT).slice(2) + (20062).toString(16).padStart(64, "0"));
    expect(JSON.stringify(b)).not.toContain(".sig");
    expect(await buildPayment(id, t, s.deps, PAYER)).toEqual(b);
    expect(s.sent).toHaveLength(1);
    await expect(buildPayment(id, t, s.deps, "0x2222222222222222222222222222222222222222")).rejects.toThrow(/set to be paid from/);
  });

  it("stops when the second 402 changes what the seller receives, or the quote is over the limits", async () => {
    const cases: [any, any, RegExp][] = [
      [{ quote: (e: any) => quotedOf(e, {}, { destination: { ...destination, recipient: "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww" } }) }, "offer_changed", /differs from the first/],
      [{ quote: (e: any) => quotedOf(e, {}, { destination: { ...destination, amount: "9000" } }) }, "offer_changed", /differs from the first/],
      [{ quote: (e: any) => quotedOf(e, { amount: "250000" }) }, "over_cap", /./],
      [{ quote: (e: any) => quotedOf(e, { amount: "30000" }), q: "?max=0.025" }, "over_cap", /./],
    ];
    for (const [o, reason, message] of cases) {
      const s = setup(o);
      const { id, t } = await s.start();
      await expect(buildPayment(id, t, s.deps, PAYER)).rejects.toThrow(message);
      expect(await getResult(id, s.deps)).toMatchObject({ status: "blocked", blocked_reason: reason, paid: false });
      await expect(signAndPay(id, t, TX, s.deps)).rejects.toThrow();
      expect(transfers(s.sent)).toHaveLength(0);
    }
  });

  it("counts what was spent in the last 24 hours against the quoted amount", async () => {
    const s = setup({ q: "?daily=0.05" });
    const { id, t } = await s.start();
    await s.store.set(`ap:s:${PAYER}`, [{ t: Date.now(), m: "40000" }], 1000);
    await expect(buildPayment(id, t, s.deps, PAYER)).rejects.toThrow();
    expect(transfers(s.sent)).toHaveLength(0);
  });

  it("names missing USDC or gas before a deposit address is asked for", async () => {
    for (const [o, m] of [[{ usdc: 100n }, /Add USDC/], [{ eth: 0n }, /no ETH/]] as const) {
      const s = setup(o);
      const { id, t } = await s.start();
      await expect(buildPayment(id, t, s.deps, PAYER)).rejects.toThrow(m);
      expect(s.sent).toHaveLength(0);
    }
  });

  it("checks the other terms of the quote", () => {
    const first = entry();
    const ok = quotedOf(first);
    const now = Date.now();
    expect(quoteProblem(first, ok, now)).toBeNull();
    expect(quoteProblem(first, { ...ok, asset: DEPOSIT }, now)).toMatch(/terms/);
    expect(quoteProblem(first, { ...ok, network: "eip155:8453" }, now)).toMatch(/terms/);
    expect(quoteProblem(first, { ...ok, payTo: "x402:unresolved" }, now)).toMatch(/deposit address/);
    expect(quoteProblem(first, { ...ok, payTo: USDC_ARB }, now)).toMatch(/token contract/);
    expect(quoteProblem(first, { ...ok, amount: "0" }, now)).toMatch(/amount/);
    expect(quoteProblem(first, ok, now + 590_000)).toMatch(/deadline/);
  });
});

describe("NEAR Intents: the deposit", () => {
  const sentPayment = async (o: Parameters<typeof setup>[0] = {}) => {
    const s = setup(o);
    const { id, t } = await s.start();
    await buildPayment(id, t, s.deps, PAYER);
    s.chain.logs.push(TX);
    s.chain.receipts[TX] = "0x1";
    return { ...s, id, t };
  };

  it("returns the data, both transactions and the time taken", async () => {
    const s = await sentPayment();
    expect(await signAndPay(s.id, s.t, TX, s.deps)).toMatchObject({ status: "fulfilled", paid: true });
    const r: any = await getResult(s.id, s.deps);
    expect(r).toMatchObject({ status: "fulfilled", paid: true, settlement: "verified", tx: { tx: TX }, near_intents: { deposit_tx: TX, delivery_tx: "SoLtx", refund_to: PAYER } });
    expect(r.body).toContain("1.5");
    expect(r.timing.seconds_from_send).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(r)).not.toContain(".sig");
    expect(await s.spent()).toHaveLength(1);
  });

  it("while the delivery is pending, sends the same content again and never a new quote", async () => {
    const s = await sentPayment({ answers: [pending, pending, paid] });
    expect(await signAndPay(s.id, s.t, TX, s.deps)).toMatchObject({ status: "processing" });
    expect(await getResult(s.id, s.deps)).toMatchObject({ status: "processing", near_intents: { delivery_status: "PROCESSING" } });
    expect(await getResult(s.id, s.deps)).toMatchObject({ status: "fulfilled" });
    const tr = transfers(s.sent);
    expect(tr).toHaveLength(3);
    expect(tr[1]).toEqual(tr[0]);
    expect(tr[2]).toEqual(tr[0]);
    expect(s.sent.filter((p) => p.payload.type === "quote")).toHaveLength(1);
    expect(await s.spent()).toHaveLength(1);
  });

  it("finds a deposit the page never reported, and does not offer to send again", async () => {
    const s = await sentPayment({ answers: [pending, paid] });
    expect(await buildPayment(s.id, s.t, s.deps, PAYER)).toMatchObject({ sentTx: TX });
    const s2 = await sentPayment();
    expect(await getResult(s2.id, s2.deps)).toMatchObject({ status: "fulfilled", tx: { tx: TX } });
  });

  it("waits for the user when nothing was sent, and refuses a rejection after sending", async () => {
    const s = setup({ answers: [pending] });
    const { id, t } = await s.start();
    await buildPayment(id, t, s.deps, PAYER);
    expect(await getResult(id, s.deps)).toMatchObject({ status: "awaiting_approval" });
    await signAndPay(id, t, TX, s.deps);
    await expect(rejectPayment(id, t, s.deps)).rejects.toThrow(/already sent/);
  });

  const notFound: Answer = { status: 402, receipt: { success: false, errorReason: "invalid_exact_transaction_proof_transaction_not_found" } };
  it("follows a transaction replaced in the wallet, and ends when the transfer failed", async () => {
    const s = await sentPayment({ answers: [notFound, paid] });
    s.chain.logs = [TX2];
    s.chain.receipts = { [TX2]: "0x1" };
    expect(await signAndPay(s.id, s.t, TX, s.deps)).toMatchObject({ status: "processing" });
    expect(await getResult(s.id, s.deps)).toMatchObject({ status: "fulfilled", tx: { tx: TX2 } });
    expect(await s.spent()).toHaveLength(1);

    const f = await sentPayment({ answers: [notFound] });
    f.chain.logs = [];
    f.chain.receipts = { [TX]: "0x0" };
    expect(await signAndPay(f.id, f.t, TX, f.deps)).toMatchObject({ status: "no_response", paid: false });
  });

  it("reports a refund as not paid and a delivery that was not returned as paid", async () => {
    const fail = (status: string): Answer => ({ status: 402, receipt: { success: false, errorReason: "invalid_exact_near_intents_payment_failed", extra: { status } } });
    const a = await sentPayment({ answers: [fail("REFUNDED")] });
    expect(await signAndPay(a.id, a.t, TX, a.deps)).toMatchObject({ status: "not_delivered", paid: false });
    expect((await a.spent()).reduce((n, e) => n + Number(e.m), 0)).toBe(0);
    const b = await sentPayment({ answers: [fail("FAILED")] });
    expect(await signAndPay(b.id, b.t, TX, b.deps)).toMatchObject({ status: "not_delivered", paid: true });
  });

  it("keeps the payment open when the seller answers with an error without a receipt", async () => {
    const s = await sentPayment({ answers: [{ status: 503 }, paid] });
    expect(await signAndPay(s.id, s.t, TX, s.deps)).toMatchObject({ status: "processing" });
    expect(await getResult(s.id, s.deps)).toMatchObject({ status: "fulfilled" });
  });
});

describe("NEAR Intents: the approval page", () => {
  it("has the rows shown before the wallet asks", async () => {
    const s = setup();
    const { id } = await s.start();
    const html = approvalPage((await s.store.get<any>(`ap:p:${id}`))!, ORIGIN);
    for (const x of ["You send", "one-time deposit address", "Seller receives", "Refunds go to", "Send before", "0.01 USDC on Solana"]) expect(html).toContain(x);
    for (const m of html.matchAll(/<script(?: type="module")?>([\s\S]*?)<\/script>/g)) expect(() => new Function(m[1])).not.toThrow();
  });
});

describe("NEAR Intents and the 24-hour total", () => {
  const later = async (ms: number, run: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  };
  const OVER = 21 * 60_000;

  it("counts the quoted amount when the deposit address is shown, so a second one cannot go over", async () => {
    const s = setup({ q: "?daily=0.03" });
    const [a, b] = [await s.start(), await s.start()];
    await buildPayment(a.id, a.t, s.deps, PAYER);
    expect(await s.spent()).toMatchObject([{ m: "20062", id: a.id, w: expect.any(Number) }]);
    await expect(buildPayment(b.id, b.t, s.deps, PAYER)).rejects.toThrow(/Nothing was paid/);
    s.chain.logs.push(TX);
    s.chain.receipts[TX] = "0x1";
    await signAndPay(a.id, a.t, TX, s.deps);
    const kept: any[] = await s.spent();
    expect(kept).toHaveLength(1);
    expect(kept[0].w).toBeUndefined();
  });

  it("two addresses shown at once: only one passes", async () => {
    const s = setup({ q: "?daily=0.03" });
    const [a, b] = [await s.start(), await s.start()];
    const r = await Promise.allSettled([buildPayment(a.id, a.t, s.deps, PAYER), buildPayment(b.id, b.t, s.deps, PAYER)]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await s.spent()).toHaveLength(1);
  });

  it("nothing sent by the deadline: it is taken off, by asking for the result or by the next payment", async () => {
    for (const how of ["result", "next"] as const) {
      const s = setup({ q: `?daily=0.03&base=${PAYER}` });
      const a = await s.start();
      await buildPayment(a.id, a.t, s.deps, PAYER);
      await later(OVER, async () => {
        if (how === "result") expect(await getResult(a.id, s.deps)).toMatchObject({ status: "expired", paid: false });
        else expect((await s.start()).r.status).toBe("awaiting_approval");
        expect(await s.spent()).toEqual([]);
      });
    }
  });

  it("a transfer nobody reported stays counted, also after the link was rejected", async () => {
    for (const reject of [false, true]) {
      const s = setup({ q: `?daily=0.03&base=${PAYER}` });
      const a = await s.start();
      await buildPayment(a.id, a.t, s.deps, PAYER);
      if (reject) await rejectPayment(a.id, a.t, s.deps);
      s.chain.logs.push(TX);
      s.chain.receipts[TX] = "0x1";
      await later(OVER, async () => {
        const next = await s.start();
        expect(next.r.status).toBe("blocked");
        const kept: any[] = await s.spent();
        expect(kept).toMatchObject([{ m: "20062", id: a.id }]);
        expect(kept[0].w).toBeUndefined();
      });
    }
  });

  it("a deposit that was returned leaves the total", async () => {
    const s = setup({ answers: [{ status: 402, receipt: { success: false, errorReason: "invalid_exact_near_intents_payment_failed", extra: { status: "REFUNDED" } } }] });
    const a = await s.start();
    await buildPayment(a.id, a.t, s.deps, PAYER);
    s.chain.logs.push(TX);
    s.chain.receipts[TX] = "0x1";
    expect(await signAndPay(a.id, a.t, TX, s.deps)).toMatchObject({ paid: false });
    expect(await s.spent()).toEqual([]);
  });
});
