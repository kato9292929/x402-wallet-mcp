import { describe, expect, it } from "vitest";
import { AVALANCHE, BASE, CHAINS, KAIA, POLYGON, SOLANA, knownAsset, parseUsdToMicros, supportedAssetsText } from "../src/chains.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { SpendGuard, SpendLimitError } from "../src/limits.js";
import { configFor, parseParams } from "../src/remote/params.js";
import { buyData, permit2Approval, requestPayment, type FlowDeps } from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";
import { parsePaymentRequired, type Requirement } from "../src/x402/parse.js";
import { evaluate, selectRequirement, type SelectionContext } from "../src/x402/select.js";
import { res402 } from "./helpers.js";

const ORIGIN = "https://agentpay.test";
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const USDT0 = "0xc2132D05D31c914a87C6611C10748AEb04B58e8F";
const POLYGON_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const usdcBase = (amount = "10000") => ({
  scheme: "exact",
  network: BASE,
  asset: BASE_USDC,
  amount,
  payTo: PAY_TO,
  maxTimeoutSeconds: 60,
  extra: { name: "USD Coin", version: "2" },
});
const jpycPolygon = (whole = 2) => ({
  scheme: "exact",
  network: POLYGON,
  asset: JPYC,
  amount: (BigInt(whole) * 10n ** 18n).toString(),
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: "JPY Coin", version: "1", assetTransferMethod: "eip3009" },
});
const parse = (accepts: unknown[]): Requirement[] => parsePaymentRequired(() => undefined, JSON.stringify({ x402Version: 2, accepts }))!.accepts;
const ctx = (o: Partial<SelectionContext> = {}): SelectionContext => ({
  priority: ["exact"],
  walletChains: [BASE, SOLANA, POLYGON],
  mode: "mainnet",
  nevermined: false,
  ...o,
});

describe("asset list (chain × asset)", () => {
  it("holds the values read on chain", () => {
    const poly = CHAINS[POLYGON];
    expect(poly.name).toBe("Polygon");
    expect(poly.explorerTx("0xabc")).toBe("https://polygonscan.com/tx/0xabc");
    expect(knownAsset(POLYGON, POLYGON_USDC)).toMatchObject({ symbol: "USDC", decimals: 6, currency: "USD", transfer: "eip3009", eip712: { name: "USD Coin", version: "2" } });
    expect(knownAsset(POLYGON, JPYC.toLowerCase())).toMatchObject({ symbol: "JPYC", decimals: 18, currency: "JPY", transfer: "eip3009", eip712: { name: "JPY Coin", version: "1" } });
    expect(knownAsset(POLYGON, USDT0)).toMatchObject({ symbol: "USDT", tokenSymbol: "USDT0", decimals: 6, currency: "USD", transfer: "permit2" });
    expect(knownAsset(SOLANA, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB")).toMatchObject({ symbol: "USDT", decimals: 6, transfer: "svm" });
    // Bridged USDC.e on Polygon is not EIP-3009 compatible, and no official USDT exists on Base: neither is listed.
    expect(knownAsset(POLYGON, "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174")).toBeUndefined();
    expect(CHAINS[BASE].assets.map((a) => a.symbol)).toEqual(["USDC"]);
    expect(supportedAssetsText()).toBe("USDC (Base, Solana, Polygon, Avalanche), USDT (Solana, Polygon), JPYC (Polygon, Kaia, Avalanche), BTC (Lightning)");
    // Kaia: JPYC only, the same contract and domain as on Polygon (simulated on Kaia with chainId 8217).
    expect(CHAINS[KAIA].assets.map((a) => a.symbol)).toEqual(["JPYC"]);
    expect(knownAsset(KAIA, JPYC.toLowerCase())).toMatchObject({ symbol: "JPYC", decimals: 18, currency: "JPY", transfer: "eip3009", eip712: { name: "JPY Coin", version: "1" } });
    expect(knownAsset(KAIA, "0xd077a400968890eacc75cdc901f0356c943e4fdb")).toBeUndefined();
  });

  it("prices JPYC in JPYC and USDC in dollars", () => {
    const [u, j] = parse([usdcBase("10000"), jpycPolygon(2)]);
    expect(u).toMatchObject({ currency: "USD", priceMicros: 10000n });
    expect(j).toMatchObject({ currency: "JPY", priceMicros: 2_000_000n });
  });

  // Reads the tokens on Polygon, Kaia and Avalanche. Run with LIVE_RPC=1 (it needs network access to their RPCs).
  it.runIf(process.env.LIVE_RPC === "1")("matches name, version and decimals read from Polygon, Kaia and Avalanche", async () => {
    let rpc = process.env.POLYGON_RPC_URL || "https://polygon-bor-rpc.publicnode.com";
    const call = async (to: string, data: string) => {
      const r = await fetch(rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
      });
      return ((await r.json()) as { result?: string }).result ?? "0x";
    };
    const str = (hex: string) => {
      const b = Buffer.from(hex.slice(2), "hex");
      const len = Number(BigInt("0x" + b.subarray(32, 64).toString("hex")));
      return b.subarray(64, 64 + len).toString("utf8");
    };
    for (const a of CHAINS[POLYGON].assets) {
      expect(Number(BigInt(await call(a.address, "0x313ce567")))).toBe(a.decimals); // decimals()
      if (a.eip712) expect(str(await call(a.address, "0x06fdde03"))).toBe(a.eip712.name); // name()
    }
    for (const [chain, url] of [
      [KAIA, process.env.KAIA_RPC_URL || "https://public-en.node.kaia.io"],
      [AVALANCHE, process.env.AVALANCHE_RPC_URL || "https://api.avax.network/ext/bc/C/rpc"],
    ]) {
      rpc = url;
      for (const a of CHAINS[chain].assets) {
        expect(Number(BigInt(await call(a.address, "0x313ce567")))).toBe(a.decimals);
        if (a.eip712) expect(str(await call(a.address, "0x06fdde03"))).toBe(a.eip712.name);
      }
    }
  });
});

describe("limits per currency", () => {
  const cfg = configFor(parseParams(new URL(`${ORIGIN}/mcp`)));

  it("counts USD and JPY assets apart, with no exchange rate", () => {
    const g = new SpendGuard(parseUsdToMicros("0.95"), 0n);
    // 2 JPYC is within the JPY limits even though the USD total is near its limit.
    expect(() => g.checkAmount(cfg, parseUsdToMicros("2"), "JPY")).not.toThrow();
    expect(() => g.checkAmount(cfg, parseUsdToMicros("0.10"), "USD")).toThrow(SpendLimitError);
    expect(() => g.checkAmount(cfg, parseUsdToMicros("16"), "JPY")).toThrow(/per-call limit for JPY assets/);
    const j = new SpendGuard(0n, parseUsdToMicros("149"));
    expect(() => j.checkAmount(cfg, parseUsdToMicros("2"), "JPY")).toThrow(/per-session limit for JPY assets/);
    expect(() => j.checkAmount(cfg, parseUsdToMicros("0.05"), "USD")).not.toThrow();
  });

  it("max_jpy / daily_jpy can lower the yen limits, never raise them", () => {
    expect(DEFAULT_CONFIG).toMatchObject({ perCallMaxJpy: "15", perSessionMaxJpy: "150" });
    const lower = configFor(parseParams(new URL(`${ORIGIN}/mcp?max_jpy=5&daily_jpy=20`)));
    expect(lower).toMatchObject({ perCallMaxJpy: "5", perSessionMaxJpy: "20" });
    const higher = configFor(parseParams(new URL(`${ORIGIN}/mcp?max_jpy=1000&daily_jpy=99999`)));
    expect(higher).toMatchObject({ perCallMaxJpy: "15", perSessionMaxJpy: "150" });
    expect(() => parseParams(new URL(`${ORIGIN}/mcp?max_jpy=abc`))).toThrow(/max_jpy/);
  });
});

describe("choosing the asset", () => {
  it("picks USDC when the user names no asset, and JPYC when asked", () => {
    const accepts = parse([jpycPolygon(2), usdcBase("10000")]);
    expect(selectRequirement(accepts, ctx())?.assetInfo?.symbol).toBe("USDC");
    expect(selectRequirement(accepts, ctx({ asset: "JPYC" }))?.assetInfo?.symbol).toBe("JPYC");
    expect(selectRequirement(accepts, ctx({ asset: "USDT" }))).toBeUndefined();
  });

  it("uses JPYC without being asked when the seller takes nothing else", () => {
    expect(selectRequirement(parse([jpycPolygon(2)]), ctx())?.assetInfo?.symbol).toBe("JPYC");
  });

  it("refuses unlisted assets and a transfer method the asset does not use, saying which", () => {
    const [unknown, usdtEip3009, usdtPermit2] = evaluate(
      parse([
        { ...usdcBase(), network: POLYGON, asset: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174" },
        { ...usdcBase(), network: POLYGON, asset: USDT0, extra: { assetTransferMethod: "eip3009" } },
        { ...usdcBase(), network: POLYGON, asset: USDT0, extra: { assetTransferMethod: "permit2" } },
      ]),
      ctx(),
    );
    expect(unknown.usable).toBe(false);
    expect(unknown.reason).toMatch(/not supported: this server pays only USDC, JPYC, USDT0 on Polygon/);
    expect(usdtEip3009.usable).toBe(false);
    expect(usdtEip3009.reason).toMatch(/USDT0 on Polygon is paid with permit2, but the seller asks for eip3009/);
    expect(usdtPermit2.usable).toBe(true);
  });
});

describe("Permit2 approval", () => {
  const rec = { params: parseParams(new URL(`${ORIGIN}/mcp`)), payer: "0x1111111111111111111111111111111111111111" };

  it("asks for an approval capped at the 24-hour limit when the allowance is short, never unlimited", async () => {
    const r = await permit2Approval(rec, POLYGON, USDT0, 10_000n, 6, "USD", async () => "0x0");
    expect(r.approval?.to).toBe(USDT0);
    expect(r.approval?.amount).toBe("1000000"); // 1.00 USDT = the default daily limit
    expect(r.approval?.data).toMatch(/^0x095ea7b3[0-9a-f]{24}000000000022d473030f116ddee9f6b43ac78ba3[0-9a-f]{64}$/);
    expect(r.approval?.data.endsWith((1_000_000).toString(16).padStart(64, "0"))).toBe(true);
  });

  it("asks nothing when Permit2 is already allowed enough", async () => {
    expect(await permit2Approval(rec, POLYGON, USDT0, 10_000n, 6, "USD", async () => "0x" + (10_000).toString(16))).toEqual({});
  });

  it("refuses when the payment needs more than the 24-hour limit", async () => {
    const r = await permit2Approval(rec, POLYGON, USDT0, 2_000_000n, 6, "USD", async () => "0x0");
    expect(r.blocked).toMatch(/larger than your 24-hour limit/);
  });
});

describe("approval links in JPYC", () => {
  const deps = (accepts: unknown[], items: unknown[] = []): FlowDeps => ({
    store: memoryStore(),
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/x402/discovery/search")) return new Response(JSON.stringify({ resources: items }), { headers: { "content-type": "application/json" } });
      if (url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
      return res402(accepts);
    }) as typeof fetch,
    requesterOverrides: {
      probe: async () => ({ status: "unscored", host: "jpyc.x402jp.com" }) as any,
      bazaarPrice: async () => null,
      walletCode: async () => "0x",
    },
  });
  const params = parseParams(new URL(`${ORIGIN}/mcp`));

  it("shows the price in JPYC on Polygon, and the yen limits to the user", async () => {
    const r: any = await requestPayment(params, { url: "https://jpyc.x402jp.com/jin/series", asset: "JPYC" }, ORIGIN, deps([usdcBase(), jpycPolygon(2)]));
    expect(r.status).toBe("awaiting_approval");
    expect(r.payment).toMatchObject({ network: POLYGON, chain: "Polygon", asset: "JPYC", price: "2.00 JPYC", sign_with: "Rabby / MetaMask" });
    expect(r.payment.priceUsd).toBeUndefined();
    expect(r.show_user).toMatch(/in JPYC on Polygon/);
    expect(r.show_user).toMatch(/JPYC payments count against their own limits in JPYC/);
  });

  it("pays JPYC on Kaia when the seller takes it there (Kaia's chain id in the approval)", async () => {
    const kaia = { ...jpycPolygon(1), network: KAIA, amount: "1500000000000000000" };
    const r: any = await requestPayment(params, { url: "https://api.k-agentpay.com/v1/airport/icn?lang=en", asset: "JPYC" }, ORIGIN, deps([usdcBase(), kaia]));
    expect(r.status).toBe("awaiting_approval");
    expect(r.payment).toMatchObject({ network: KAIA, chain: "Kaia", asset: "JPYC", price: "1.50 JPYC", sign_with: "Rabby / MetaMask" });
  });

  describe("Avalanche", () => {
    const usdc = { ...usdcBase(), network: AVALANCHE, asset: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", extra: { name: "USD Coin", version: "2" } };
    const gateway = { ...usdc, extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77777777dcc4d5a8b6e418fd04d8997ef11000ee" } };
    const url = "https://api.x402toolshop.com/v1/weather";

    it("pays USDC there when the seller takes it only there or the user asks; Base stays first at the same price", async () => {
      const only: any = await requestPayment(params, { url }, ORIGIN, deps([usdc]));
      expect(only.payment).toMatchObject({ network: AVALANCHE, chain: "Avalanche", asset: "USDC", sign_with: "Rabby / MetaMask" });
      const both: any = await requestPayment(params, { url }, ORIGIN, deps([usdc, usdcBase()]));
      expect(both.payment.network).toBe(BASE);
      const asked: any = await requestPayment(params, { url, network: "avalanche" }, ORIGIN, deps([usdcBase(), usdc]));
      expect(asked.payment.network).toBe(AVALANCHE);
    });

    it("pays JPYC there, after Polygon", async () => {
      const jpyc = { ...jpycPolygon(1), network: AVALANCHE };
      const only: any = await requestPayment(params, { url, asset: "JPYC" }, ORIGIN, deps([jpyc]));
      expect(only.payment).toMatchObject({ network: AVALANCHE, asset: "JPYC", price: "1.00 JPYC" });
      const both: any = await requestPayment(params, { url, asset: "JPYC" }, ORIGIN, deps([jpyc, jpycPolygon(1)]));
      expect(both.payment.network).toBe(POLYGON);
    });

    it("never signs a Circle Gateway option", async () => {
      const mixed: any = await requestPayment(params, { url }, ORIGIN, deps([gateway, usdc]));
      expect(mixed.status).toBe("awaiting_approval");
      const r: any = await requestPayment(params, { url }, ORIGIN, deps([gateway])).catch((e) => ({ status: "error", detail: e.details }));
      expect(r.status).not.toBe("awaiting_approval");
      expect(JSON.stringify(r)).toMatch(/Circle Gateway/);
    });
  });

  it("buy_data finds our JPYC gateway for a Japanese request that names JPYC", async () => {
    const r: any = await buyData(params, { query: "JPYCで物価指数の全履歴", query_params: {} }, ORIGIN, deps([jpycPolygon(2)]));
    expect(r.status).toBe("awaiting_approval");
    expect(r.chosen.url).toBe("https://jpyc.x402jp.com/jin/series");
    expect(r.payment).toMatchObject({ asset: "JPYC", price: "2.00 JPYC" });
  });

  it("buy_data fills the catalyst endpoint's ticker from the request, or asks for it", async () => {
    const withTicker: any = await buyData(params, { query: "JPYC 6339 catalyst stock" }, ORIGIN, deps([jpycPolygon(1)]));
    expect(withTicker.chosen?.url ?? withTicker.url).toBe("https://jpyc.x402jp.com/osd/catalyst/6339");
    const without: any = await buyData(params, { query: "JPYC japanese stock catalyst" }, ORIGIN, deps([jpycPolygon(1)]));
    expect(without.status).toBe("confirm_input");
    expect(without.needs.map((n: any) => n.field)).toEqual(["path_params.ticker"]);
  });
});

describe("an outcome the chain could not confirm", () => {
  const ID = "a".repeat(32);
  const PAYER = "0xC67d94504696960bA0f2e7C3FeE703950734c00A";
  const seed = async (landBy: number) => {
    const store = memoryStore();
    const key = { network: POLYGON, family: "evm", payer: PAYER, key: "0x" + "8c".repeat(32), payTo: PAY_TO, asset: POLYGON_USDC, amount: { $big: "5000" } };
    await store.set(`ap:t:${ID}`, { rec: { id: ID, payer: PAYER, network: POLYGON, input: { url: "https://seller.test/x" } }, payerKey: JSON.stringify(key), priceMicros: "5000", sentAt: 0, landBy }, 3600);
    await store.set(`ap:s:${PAYER}`, [{ t: Date.now(), m: "5000" }], 3600);
    await store.set(`ap:r:${ID}`, { url: "https://seller.test/x", status: "unconfirmed", http_status: 502, paid: null, settlement: "unknown" }, 3600);
    return store;
  };
  const deps = (store: any, used: boolean): FlowDeps => ({
    store,
    requesterOverrides: {
      findPayment: async () => ({ settlement: "unknown", tx: null, transferred: null, headerTxMatched: null }),
      authorizationUsed: async () => used,
    },
  });

  it("is checked again: an authorization never used that can no longer land is not paid, and leaves the 24-hour total", async () => {
    const store = await seed(Date.now() - 1000);
    const { getResult } = await import("../src/remote/payments.js");
    const r: any = await getResult(ID, deps(store, false));
    expect(r).toMatchObject({ status: "rejected_by_seller", paid: false, settlement: "not_found" });
    const spent = ((await store.get(`ap:s:${PAYER}`)) as { m: string }[]).reduce((a, e) => a + BigInt(e.m), 0n);
    expect(spent).toBe(0n);
  });

  it("stays unconfirmed while the authorization can still land", async () => {
    const store = await seed(Date.now() + 60_000);
    const { getResult } = await import("../src/remote/payments.js");
    expect(await getResult(ID, deps(store, false))).toMatchObject({ status: "unconfirmed", paid: null });
  });

  it("becomes paid when the authorization was used", async () => {
    const store = await seed(Date.now() - 1000);
    const { getResult } = await import("../src/remote/payments.js");
    expect(await getResult(ID, deps(store, true))).toMatchObject({ status: "not_delivered", paid: true, settlement: "verified" });
  });
});

describe("an unconfirmed Solana payment", () => {
  const ID = "b".repeat(32);
  const PAYER = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
  const seed = async (landBy: number) => {
    const store = memoryStore();
    const key = { network: SOLANA, family: "solana", payer: PAYER, key: "5".repeat(87), payTo: PAY_TO, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: { $big: "5000" } };
    await store.set(`ap:t:${ID}`, { rec: { id: ID, payer: PAYER, network: SOLANA, input: { url: "https://seller.test/x" } }, payerKey: JSON.stringify(key), priceMicros: "5000", sentAt: 0, landBy }, 3600);
    await store.set(`ap:r:${ID}`, { url: "https://seller.test/x", status: "unconfirmed", http_status: 502, paid: null, settlement: "unknown" }, 3600);
    return store;
  };
  const deps = (store: any, settlement: "unknown" | "not_found" | "verified"): FlowDeps => ({
    store,
    requesterOverrides: {
      findPayment: async () => ({ settlement, tx: settlement === "verified" ? "sig" : null, transferred: null, headerTxMatched: null }),
    },
  });

  it("stays unconfirmed while the chain cannot be read, even after its blockhash expired", async () => {
    const { getResult } = await import("../src/remote/payments.js");
    expect(await getResult(ID, deps(await seed(Date.now() - 1000), "unknown"))).toMatchObject({ status: "unconfirmed", paid: null });
  });

  it("is not paid when no transaction is found and its blockhash has expired; unconfirmed before that", async () => {
    const { getResult } = await import("../src/remote/payments.js");
    expect(await getResult(ID, deps(await seed(Date.now() + 60_000), "not_found"))).toMatchObject({ status: "unconfirmed", paid: null });
    expect(await getResult(ID, deps(await seed(Date.now() - 1000), "not_found"))).toMatchObject({ status: "rejected_by_seller", paid: false });
  });

  it("is paid when its transaction is found", async () => {
    const { getResult } = await import("../src/remote/payments.js");
    expect(await getResult(ID, deps(await seed(Date.now() - 1000), "verified"))).toMatchObject({ status: "not_delivered", paid: true });
  });
});

describe("after the full result is gone", () => {
  const ID = "c".repeat(32);
  it("says the record expired and what became of the payment, not that it was never approved", async () => {
    const { getResult } = await import("../src/remote/payments.js");
    const store = memoryStore();
    await store.set(`ap:d:${ID}`, { issued: true, status: "rejected_by_seller", paid: false }, 3600);
    const r: any = await getResult(ID, { store });
    expect(r).toMatchObject({ status: "record_expired", outcome: "rejected_by_seller", paid: false });
    expect(r.message).toMatch(/no longer kept \(30 minutes\).*nothing was paid/);
    await store.set(`ap:d:${ID}`, { issued: true }, 3600);
    expect(await getResult(ID, { store })).toMatchObject({ status: "expired", paid: false, message: expect.stringMatching(/expired without being approved/) });
    expect(await getResult("d".repeat(32), { store })).toMatchObject({ status: "unknown", paid: null });
  });
});
