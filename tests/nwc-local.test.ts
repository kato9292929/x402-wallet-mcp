import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1";
import { LNBTC } from "../src/chains.js";
import { DEFAULT_CONFIG, type SpendConfig } from "../src/config.js";
import { SpendGuard } from "../src/limits.js";
import { NwcRefusedError, NwcUnknownError, redact, nwcFromEnv, type NwcPayer } from "../src/lightning/nwc.js";
import { httpRequestHash } from "../src/x402/lnbtc.js";
import { X402Requester } from "../src/x402/request.js";
import { makeInvoice } from "./lnhelpers.js";

// The local server pays Lightning through the user's NWC wallet, with no approval step: L402 and x402 lnbtc.

const URL_ = "https://ln.test/api/data";
const PREIMAGE = "e5".repeat(32);
const PAYMENT_HASH = createHash("sha256").update(Buffer.from(PREIMAGE, "hex")).digest("hex");
const MACAROON = "AgEKbWFjYXJvb24=";
const CONNECTION = "nostr+walletconnect://abcdef?relay=wss%3A%2F%2Frelay.test&secret=0123456789abcdef0123456789abcdef";
const PAY_TO = Buffer.from(secp256k1.getPublicKey((7n).toString(16).padStart(64, "0"), true)).toString("hex");

const invoice = (o: { hrp?: string; descriptionHash?: string; expiry?: number } = {}) =>
  makeInvoice({ priv: 7n, hrp: o.hrp ?? "lnbc50n", timestamp: Math.floor(Date.now() / 1000) - 5, expiry: o.expiry ?? 480, paymentHash: PAYMENT_HASH, descriptionHash: o.descriptionHash });

const l402 = (inv = invoice()) =>
  new Response(JSON.stringify({ error: "payment_required" }), { status: 402, headers: { "www-authenticate": `L402 macaroon="${MACAROON}", invoice="${inv}"` } });

const REQ_HASH = httpRequestHash({ method: "GET", url: URL_, body: new Uint8Array(), headers: {} }, []);
const lnbtcAccept = () => ({
  scheme: "exact",
  network: LNBTC,
  asset: "BTC",
  amount: "5000",
  payTo: PAY_TO,
  maxTimeoutSeconds: 480,
  extra: { assetTransferMethod: "bolt11", paymentFlow: "upfront", requestHash: REQ_HASH, requestBindingProfile: "http:1", requestBindingParams: { headers: [] }, invoice: invoice({ descriptionHash: REQ_HASH }) },
});
const lnbtc402 = (accept = lnbtcAccept()) => {
  const pr = { x402Version: 2, resource: { url: URL_ }, accepts: [accept] };
  return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") } });
};

function nwcMock(o: Partial<{ pay: () => Promise<{ preimage: string; feesPaidMsat?: bigint }>; lookup: () => Promise<string | null> }> = {}) {
  const calls = { pay: 0, lookup: 0 };
  const nwc: NwcPayer = {
    ready: async () => ({ alias: "test-wallet", methods: ["pay_invoice"] }),
    payInvoice: async () => {
      calls.pay++;
      return o.pay ? o.pay() : { preimage: PREIMAGE, feesPaidMsat: 1000n };
    },
    lookupPaid: async () => {
      calls.lookup++;
      return o.lookup ? o.lookup() : null;
    },
    balanceMsat: async () => 300_000n,
    close: () => {},
  };
  return { nwc, calls };
}

function setup(first: () => Response, paid: (h: Headers) => Response, o: { nwc?: NwcPayer | null; config?: Partial<SpendConfig>; probe?: any } = {}) {
  const sent: Headers[] = [];
  const logs: string[] = [];
  const dir = mkdtempSync(path.join(os.tmpdir(), "nwc-"));
  const guard = new SpendGuard();
  const requester = new X402Requester({
    provider: null,
    guard,
    nwc: o.nwc === undefined ? nwcMock().nwc : o.nwc,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
      const h = new Headers(init?.headers);
      if (/^L402 \S+:/.test(h.get("authorization") ?? "") || h.get("payment-signature")) {
        sent.push(h);
        return paid(h);
      }
      return first();
    }) as typeof fetch,
    loadConfig: async () => ({ ...DEFAULT_CONFIG, network: "mainnet", ...o.config }),
    probe: async () => o.probe ?? { status: "unscored", host: "ln.test" },
    bazaarPrice: async () => null,
    netFailuresFile: path.join(dir, "nf.jsonl"),
    feePayerRefusalsFile: path.join(dir, "fp.jsonl"),
    successFile: path.join(dir, "ok.jsonl"),
    log: async (e) => {
      logs.push(JSON.stringify(e));
    },
    report: async () => true,
  });
  return { requester, sent, guard, logs, dir };
}

const ok = () => new Response(JSON.stringify({ btc: 100000 }), { status: 200, headers: { "content-type": "application/json" } });

describe("local Lightning over NWC (no approval step)", () => {
  it("L402: pays without asset BTC, then sends Authorization: L402 <macaroon>:<preimage>", async () => {
    const { nwc, calls } = nwcMock();
    const { requester, sent, guard } = setup(() => l402(), ok, { nwc });
    const r: any = await requester.request({ url: URL_ });
    expect(r.status).toBe("fulfilled");
    expect(r.paid).toBe(true);
    expect(calls.pay).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].get("authorization")).toBe(`L402 ${MACAROON}:${PREIMAGE}`);
    expect(sent[0].get("payment-signature")).toBeNull();
    expect(r.lightning).toEqual({ protocol: "l402", payment_hash: PAYMENT_HASH, fees_paid_sats: 1 });
    // 5 sats + the 10-sat fee allowance, counted once.
    expect(guard.spentIn("SAT")).toBe(15_000_000n);
  });

  it("x402 lnbtc: PAYMENT-SIGNATURE carries the accepted terms and the preimage", async () => {
    // One invoice for the whole test: a second one, made in the next second, would differ.
    const accept = lnbtcAccept();
    const { requester, sent } = setup(() => lnbtc402(accept), ok);
    const r: any = await requester.request({ url: URL_ });
    expect(r.status).toBe("fulfilled");
    const payload = JSON.parse(Buffer.from(sent[0].get("payment-signature")!, "base64").toString());
    expect(payload).toMatchObject({ x402Version: 2, resource: { url: URL_ }, accepted: { scheme: "exact", network: LNBTC, amount: "5000", payTo: PAY_TO }, payload: { preimage: PREIMAGE } });
    expect(payload.accepted.extra.invoice).toBe(accept.extra.invoice);
    expect(r.lightning.protocol).toBe("lnbtc");
  });

  it("a preimage that does not match: nothing sent to the seller, unknown, still counted", async () => {
    const { nwc } = nwcMock({ pay: async () => ({ preimage: "ab".repeat(32) }) });
    const { requester, sent, guard } = setup(() => l402(), ok, { nwc });
    const r: any = await requester.request({ url: URL_ });
    expect(r).toMatchObject({ status: "unknown", paid: null, lightning: { payment_hash: PAYMENT_HASH, problem: "preimage_mismatch" } });
    expect(sent).toHaveLength(0);
    expect(guard.spentIn("SAT")).toBe(15_000_000n);
  });

  it("a timeout: not paid again; lookup once; unknown and still counted when it says nothing", async () => {
    const { nwc, calls } = nwcMock({ pay: async () => Promise.reject(new NwcUnknownError("TIMEOUT", "reply timeout")) });
    const { requester, sent, guard } = setup(() => l402(), ok, { nwc });
    const r: any = await requester.request({ url: URL_ });
    expect(r).toMatchObject({ status: "unknown", paid: null, lightning: { payment_hash: PAYMENT_HASH } });
    expect(calls).toEqual({ pay: 1, lookup: 1 });
    expect(sent).toHaveLength(0);
    expect(guard.spentIn("SAT")).toBe(15_000_000n);
  });

  it("a timeout, then lookup_invoice says settled: the proof is sent once", async () => {
    const { nwc, calls } = nwcMock({ pay: async () => Promise.reject(new NwcUnknownError("TIMEOUT", "reply timeout")), lookup: async () => PREIMAGE });
    const { requester, sent } = setup(() => l402(), ok, { nwc });
    const r: any = await requester.request({ url: URL_ });
    expect(r.status).toBe("fulfilled");
    expect(r.lightning.confirmed_by).toBe("lookup_invoice");
    expect(calls.pay).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("the wallet refuses (QUOTA_EXCEEDED): blocked with the code, and the reservation is released", async () => {
    const { nwc } = nwcMock({ pay: async () => Promise.reject(new NwcRefusedError("QUOTA_EXCEEDED", "budget exceeded")) });
    const { requester, sent, guard } = setup(() => l402(), ok, { nwc });
    const r: any = await requester.request({ url: URL_ });
    expect(r).toMatchObject({ status: "blocked", blocked_reason: "lightning_wallet_refused", nwc_error: "QUOTA_EXCEEDED", paid: false });
    expect(sent).toHaveLength(0);
    expect(guard.spentIn("SAT")).toBe(0n);
  });

  it("an invoice over the per-call sats limit stops before the wallet is called", async () => {
    const { nwc, calls } = nwcMock();
    const { requester } = setup(() => l402(), ok, { nwc, config: { perCallMaxSats: "3" } });
    const r: any = await requester.request({ url: URL_ });
    expect(r.status).toBe("blocked");
    expect(calls.pay).toBe(0);
  });

  it("a seller whose last paid purchase was not delivered (Seller Probe) stops before the wallet is called", async () => {
    const { nwc, calls } = nwcMock();
    const probe = { status: "scored", host: "ln.test", verdict: "not_delivered", last_paid: { ts: "2026-11-30T00:00:00Z" } };
    const { requester } = setup(() => l402(), ok, { nwc, probe });
    const r: any = await requester.request({ url: URL_ });
    expect(r).toMatchObject({ status: "blocked", blocked_reason: "probe_not_delivered" });
    expect(calls.pay).toBe(0);
  });

  it("an invoice expiring within 60 seconds is not paid", async () => {
    const { nwc, calls } = nwcMock();
    const { requester } = setup(() => l402(invoice({ expiry: 40 })), ok, { nwc });
    const r: any = await requester.request({ url: URL_ });
    expect(r).toMatchObject({ status: "blocked", blocked_reason: "lightning_invoice_expiring" });
    expect(calls.pay).toBe(0);
  });

  it("without NWC, Lightning stays opt-in (asset BTC); with BTC asked it says NWC is needed", async () => {
    const { requester } = setup(() => l402(), ok, { nwc: null });
    await expect(requester.request({ url: URL_ })).rejects.toThrow(/None of the payment options/);
    const r: any = await requester.request({ url: URL_, asset: "BTC" });
    expect(r).toMatchObject({ status: "blocked", blocked_reason: "lightning_needs_nwc" });
  });

  it("the connection string and the preimage never reach the log or an error", async () => {
    const { requester, logs, dir } = setup(() => l402(), ok);
    await requester.request({ url: URL_ });
    const all = logs.join("\n");
    expect(all).not.toContain(PREIMAGE);
    expect(all).not.toContain("0123456789abcdef0123456789abcdef");
    for (const f of ["nf.jsonl", "fp.jsonl", "ok.jsonl"]) {
      const p = path.join(dir, f);
      if (existsSync(p)) expect(readFileSync(p, "utf8")).not.toContain(PREIMAGE);
    }
    expect(redact(`failed: ${CONNECTION}`)).toBe("failed: nostr+walletconnect://[redacted]");
    expect(redact("x secret=deadbeef y")).toBe("x secret=[redacted] y");
    expect(() => nwcFromEnv({ NWC_CONNECTION_STRING: "secret=deadbeef" } as any)).toThrow(/must start with nostr\+walletconnect/);
    try {
      nwcFromEnv({ NWC_CONNECTION_STRING: "secret=deadbeef" } as any);
    } catch (e) {
      expect((e as Error).message).not.toContain("deadbeef");
    }
    expect(nwcFromEnv({} as any)).toBeNull();
  });
});
