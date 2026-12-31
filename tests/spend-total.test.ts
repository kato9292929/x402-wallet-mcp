import { encodeFunctionData, hashTypedData, serializeErc6492Signature } from "viem";
import { describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE, BASE_SEPOLIA, SOLANA_DEVNET } from "../src/chains.js";
import { ParamError, parseParams } from "../src/remote/params.js";
import {
  MAX_PENDING_PER_ADDRESS,
  buildPayment,
  getResult,
  phantomBrowseLink,
  solanaPaymentProblem,
  describeSolanaDetail,
  solanaWalletChanges,
  solanaBlockhashes,
  LIGHTHOUSE_PROGRAM,
  rejectPayment,
  normalizeEvmSignature,
  requestPayment,
  signAndPay,
  type FlowDeps,
} from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";
import type { ChainResult } from "../src/safe/chain.js";
import { exactReq, res200, res402 } from "./helpers.js";

const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const URL_ = "https://seller.test/api";
const ORIGIN = "https://agentpay.test";
const TX = "0x" + "ab".repeat(32);

function setup(opts: { amount?: string; accepts?: unknown[]; seller?: () => Response; hang?: boolean; chain?: Partial<ChainResult> } = {}) {
  const sellerCalls: RequestInit[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
    if (url.startsWith(URL_)) {
      sellerCalls.push(init ?? {});
      const paid = new Headers(init?.headers).has("payment-signature");
      if (!paid) return res402(opts.accepts ?? [exactReq(opts.amount ?? "5000", BASE_SEPOLIA)]);
      if (opts.hang) {
        // The seller never answers the paid request.
        return new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted due to timeout"))));
      }
      return opts.seller ? opts.seller() : res200({ ok: true }, { success: true, transaction: TX, network: BASE_SEPOLIA });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
  const deps: FlowDeps = {
    store: memoryStore(),
    fetch: fetchMock,
    requesterOverrides: {
      probe: async () => ({ status: "unscored", host: "seller.test" }) as any,
      bazaarPrice: async () => null,
      findPayment: async () => ({ settlement: "verified", tx: TX, transferred: 5000n, headerTxMatched: true, ...opts.chain }),
      sellerTimeoutMs: 50,
      checkPayTo: async () => ({ exists: true }),
      walletCode: async () => "0x",
    },
    // A plain wallet has no code: no RPC in tests.
    chainReader: () => async () => "0x",
  };
  const params = parseParams(new URL(`${ORIGIN}/api/mcp?base=${owner.address}&network=testnet`));
  return { deps, params, sellerCalls };
}

const tokenOf = (approveUrl: string) => new URL(approveUrl).searchParams.get("t");

async function signTyped(account: typeof owner, typedData: string) {
  const td = JSON.parse(typedData);
  const { EIP712Domain, ...types } = td.types;
  return account.signTypedData({ ...td, types });
}


const link = async (d: FlowDeps, p: any) => { const r: any = await requestPayment(p, { url: URL_ }, ORIGIN, d); return { id: r.request_id, t: tokenOf(r.approve_url), status: r.status }; };
const P = () => parseParams(new URL(`${ORIGIN}/mcp?network=testnet&daily=0.01`));
const total = async (d: FlowDeps) => ((await d.store.get<any[]>([...KEYS].find((k) => k.includes(owner.address) || k.includes(owner.address.toLowerCase()))!)) ?? []).reduce((a, e) => a + Number(e.m), 0) / 1e6;
let KEYS = new Set<string>();
/** Same store with a network delay, as Redis has. */
const slow = (d: FlowDeps, ms = 0) => { KEYS = new Set(); const s: any = d.store; const w = () => new Promise((r) => setTimeout(r, ms));
  const o: any = {}; for (const k of ["get", "set", "del", "setIfAbsent", "incr", "reserve", "release"]) o[k] = async (...a: any[]) => { if (k === "set" && /^ap:s:/.test(a[0])) KEYS.add(a[0]); if (k === "reserve") KEYS.add(a[0].key); await w(); const r = await s[k](...a); await w(); return r; };
  return { ...d, store: o } as FlowDeps; };

describe("remote: the 24-hour limit holds (daily 0.01, price 0.006)", () => {
  it("A one after another, both prepared first", async () => {
    const x = setup({ amount: "6000" }); const d = slow(x.deps);
    const a = await link(d, P()), b = await link(d, P());
    const ba = await buildPayment(a.id, a.t, d, owner.address), bb = await buildPayment(b.id, b.t, d, owner.address);
    const r1 = await signAndPay(a.id, a.t, await signTyped(owner, ba.typedData as string), d);
    const r2: any = await signAndPay(b.id, b.t, await signTyped(owner, bb.typedData as string), d).catch((e) => ({ status: e.message }));
    expect(r1).toMatchObject({ status: "fulfilled", paid: true });
    expect(r2.paid).not.toBe(true);
    expect(await total(d)).toBe(0.006);
  });
  it("B two at once, limit 1.00 (record only)", async () => {
    const x = setup({ amount: "6000" }); const d = slow(x.deps, 5); const p = parseParams(new URL(`${ORIGIN}/mcp?network=testnet`));
    const a = await link(d, p), b = await link(d, p);
    const ba = await buildPayment(a.id, a.t, d, owner.address), bb = await buildPayment(b.id, b.t, d, owner.address);
    const [sa, sb] = [await signTyped(owner, ba.typedData as string), await signTyped(owner, bb.typedData as string)];
    const r = await Promise.all([signAndPay(a.id, a.t, sa, d), signAndPay(b.id, b.t, sb, d)]);
    expect(r.map((x) => x.paid)).toEqual([true, true]);
    expect(await total(d)).toBe(0.012);
  });
  it("C first one unanswered, then a second", async () => {
    let chain: any = { settlement: "not_found", tx: null };
    const x = setup({ amount: "6000", hang: true }); const d = slow(x.deps); d.requesterOverrides = { ...d.requesterOverrides, findPayment: async () => chain };
    const a = await link(d, P()); const ba = await buildPayment(a.id, a.t, d, owner.address);
    const r1 = await signAndPay(a.id, a.t, await signTyped(owner, ba.typedData as string), d);
    chain = { settlement: "verified", tx: TX, transferred: 6000n, headerTxMatched: true }; // it lands a moment later
    const b = await link(d, P());
    const bb: any = await buildPayment(b.id, b.t, d, owner.address).catch((e) => ({ err: e.message }));
    const r2: any = bb.err ? { status: "BLOCKED " + bb.err } : await signAndPay(b.id, b.t, await signTyped(owner, bb.typedData as string), d);
    expect(r1).toMatchObject({ status: "processing", paid: null });
    expect(r2.paid).not.toBe(true);
    expect(r2.status).toMatch(/^BLOCKED/);
  });
  it("D control: prepared after the first was paid", async () => {
    const x = setup({ amount: "6000" }); const d = slow(x.deps);
    const a = await link(d, P()); const ba = await buildPayment(a.id, a.t, d, owner.address);
    await signAndPay(a.id, a.t, await signTyped(owner, ba.typedData as string), d);
    const b = await link(d, P());
    await expect(buildPayment(b.id, b.t, d, owner.address)).rejects.toThrow(/Stopped by a check before paying/);
  });
});

const SPENT = `ap:s:${owner.address}`;
const NORMAL = () => parseParams(new URL(`${ORIGIN}/mcp?network=testnet`));
const listOf = async (d: FlowDeps) => (await d.store.get<any[]>(SPENT)) ?? [];
const micros = async (d: FlowDeps, c = "USD") => (await listOf(d)).filter((e) => (e.c ?? "USD") === c).reduce((a, e) => a + Number(e.m), 0);

describe("remote: a payment is counted before it is sent", () => {
  it("0.90 spent, 0.08 twice at once: one is sent, the other is not, and the total is 0.98", async () => {
    const x = setup({ amount: "80000" });
    const d = slow(x.deps, 3);
    // An entry from before ids were kept still counts.
    await x.deps.store.set(SPENT, [{ t: Date.now() - 3600_000, m: "900000" }], 86400);
    const [a, b] = [await link(d, NORMAL()), await link(d, NORMAL())];
    const [ba, bb] = [await buildPayment(a.id, a.t, d, owner.address), await buildPayment(b.id, b.t, d, owner.address)];
    const [sa, sb] = [await signTyped(owner, ba.typedData as string), await signTyped(owner, bb.typedData as string)];
    const before = x.sellerCalls.filter((i) => new Headers(i.headers).has("payment-signature")).length;
    const r: any[] = await Promise.all([signAndPay(a.id, a.t, sa, d), signAndPay(b.id, b.t, sb, d)]);
    expect(r.map((o) => o.paid).sort()).toEqual([false, true]);
    expect(x.sellerCalls.filter((i) => new Headers(i.headers).has("payment-signature")).length - before).toBe(1);
    expect(await micros(d)).toBe(980000);
    const stopped = r.find((o) => !o.paid);
    expect(stopped.status).toBe("blocked");
    expect(stopped.message).toMatch(/signed but not sent.*Nothing was paid/);
    expect(stopped.message).not.toMatch(/\d\.\d/);
    const kept: any = await getResult(r[0].paid ? b.id : a.id, d);
    expect(kept).toMatchObject({ status: "blocked", blocked_reason: "over_cap", paid: false });
  });

  it("a payment the seller refuses leaves the total, and the next one goes through", async () => {
    let refuse = true;
    const x = setup({ amount: "6000", seller: () => (refuse ? new Response('{"error":"no"}', { status: 402 }) : res200({ ok: true }, { success: true, transaction: TX, network: BASE_SEPOLIA })) });
    const pay = async () => {
      const a = await link(x.deps, P());
      const b = await buildPayment(a.id, a.t, x.deps, owner.address);
      return signAndPay(a.id, a.t, await signTyped(owner, b.typedData as string), x.deps);
    };
    expect(await pay()).toMatchObject({ status: "rejected_by_seller", paid: false });
    expect(await listOf(x.deps)).toEqual([]);
    refuse = false;
    expect(await pay()).toMatchObject({ status: "fulfilled", paid: true });
    expect(await micros(x.deps)).toBe(6000);
  });

  it("asking for the same result again never changes the total", async () => {
    let chain: any = { settlement: "not_found", tx: null };
    const x = setup({ amount: "6000", hang: true });
    const d = { ...x.deps, requesterOverrides: { ...x.deps.requesterOverrides, findPayment: async () => chain } } as FlowDeps;
    const a = await link(d, P());
    const b = await buildPayment(a.id, a.t, d, owner.address);
    await signAndPay(a.id, a.t, await signTyped(owner, b.typedData as string), d);
    const first = await listOf(d);
    expect(first).toMatchObject([{ m: "6000", id: a.id }]);
    chain = { settlement: "verified", tx: TX, transferred: 6000n, headerTxMatched: true };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 130_000 });
    try {
      for (let i = 0; i < 3; i++) expect(await getResult(a.id, d)).toMatchObject({ status: "not_delivered", paid: true });
    } finally {
      vi.useRealTimers();
    }
    expect(await listOf(d)).toEqual(first);
  });

  it("no answer and no transfer: the reservation goes once the payment can no longer land", async () => {
    const x = setup({ amount: "6000", hang: true, chain: { settlement: "not_found", tx: null } as any });
    const a = await link(x.deps, P());
    const b = await buildPayment(a.id, a.t, x.deps, owner.address);
    await signAndPay(a.id, a.t, await signTyped(owner, b.typedData as string), x.deps);
    expect(await micros(x.deps)).toBe(6000);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3600_000 });
    try {
      expect(await getResult(a.id, x.deps)).toMatchObject({ status: "no_response", paid: false });
    } finally {
      vi.useRealTimers();
    }
    expect(await listOf(x.deps)).toEqual([]);
  });

  it("an open page holds nothing: a prepared payment is not counted until it is signed", async () => {
    const x = setup({ amount: "6000" });
    const a = await link(x.deps, P());
    await buildPayment(a.id, a.t, x.deps, owner.address);
    expect(await listOf(x.deps)).toEqual([]);
  });

  it("when the total cannot be written, nothing is sent and the link can be signed again", async () => {
    const x = setup({ amount: "6000" });
    const a = await link(x.deps, P());
    const b = await buildPayment(a.id, a.t, x.deps, owner.address);
    const sig = await signTyped(owner, b.typedData as string);
    const broken = { ...x.deps, store: { ...x.deps.store, reserve: async () => Promise.reject(new Error("down")) } } as FlowDeps;
    const sent = () => x.sellerCalls.filter((i) => new Headers(i.headers).has("payment-signature")).length;
    await expect(signAndPay(a.id, a.t, sig, broken)).rejects.toThrow(/signed but not sent.*Nothing was paid/);
    expect(sent()).toBe(0);
    expect(await signAndPay(a.id, a.t, sig, x.deps)).toMatchObject({ paid: true });
    expect(sent()).toBe(1);
  });
});
