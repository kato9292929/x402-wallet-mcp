import { beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, SOLANA } from "../src/chains.js";
import { clearCatalogCache, fromOpenApi, fromX402Json, ownCatalog } from "../src/catalog.js";
import { parseParams } from "../src/remote/params.js";
import { buyData, type FlowDeps } from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";
import { exactReq, res402 } from "./helpers.js";

const ORIGIN = "https://agentpay.test";
const params = parseParams(new URL(`${ORIGIN}/mcp`));
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PAY_TO = "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf";
const solana = (amount: string) => ({ scheme: "exact", network: SOLANA, amount, asset: SOL_USDC, payTo: PAY_TO });

// Shortened from https://osd.x402jp.com/.well-known/x402.json and https://jin.x402jp.com/openapi.json (2026-12-07).
const OSD = {
  version: 2,
  name: "Onchain Stock Data",
  base_url: "https://osd.x402jp.com",
  endpoints: [
    {
      path: "/api/edinet/company/:code",
      method: "GET",
      description:
        "Everything in one listed Japanese company's EDINET filings in one call, as one English text plus JSON: the latest annual report's key figures; share buybacks; tender offers by or for it; extraordinary reports.",
      accepts: [{ ...solana("5000"), resource: "https://osd.x402jp.com/api/edinet/company/:code" }],
    },
    {
      path: "/api/edinet/signals?date=YYYY-MM-DD",
      method: "GET",
      description: "Of one day's 大量保有報告書 / 変更報告書 on EDINET, only the filings a trader acts on.",
      accepts: [solana("10000")],
    },
    { path: "/api/neocloud/:ticker?view=full", method: "GET", description: "One neocloud company: disclosed numbers over time.", accepts: [solana("1000")] },
  ],
};
const JIN = {
  openapi: "3.1.0",
  info: { title: "Japan Inflation Nowcall (JIN) API" },
  servers: [{ url: "https://jin.x402jp.com" }],
  paths: {
    "/api/jin/latest": { get: { summary: "Latest JIN food index (free)" } },
    "/api/jin/series": {
      get: {
        summary: "Full daily JIN index series (paid, $0.01 via x402)",
        description: "Every observation date of the JIN food index.",
        parameters: [{ name: "from", in: "query", required: false, schema: { type: "string", format: "date" } }],
        "x-x402": { price: "$0.01", network: SOLANA, asset: SOL_USDC, payTo: PAY_TO },
      },
    },
  },
};

const bazaarItem = (resource: string, serviceName: string, description: string) => ({
  resource,
  serviceName,
  description,
  x402Version: 2,
  accepts: [exactReq("10000", BASE)],
  extensions: { bazaar: { info: { input: { method: "GET", type: "http" } } } },
});

function deps(bazaar: unknown[], catalogs: { osd?: unknown; jin?: unknown } = { osd: OSD, jin: JIN }) {
  const sellerCalls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
    if (url.includes("/x402/discovery/search")) return json({ resources: bazaar });
    if (url === "https://osd.x402jp.com/.well-known/x402.json") return catalogs.osd ? json(catalogs.osd) : new Response("no", { status: 404 });
    if (url === "https://jin.x402jp.com/openapi.json") return catalogs.jin ? json(catalogs.jin) : new Response("no", { status: 500 });
    if (url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
    sellerCalls.push(url);
    return res402([exactReq("5000", BASE)]);
  }) as unknown as typeof fetch;
  const d: FlowDeps = {
    store: memoryStore(),
    fetch: fetchMock,
    requesterOverrides: {
      probe: (async () => ({ status: "scored", host: "x", score: 20, verdict: null })) as any,
      bazaarPrice: async () => null,
      checkPayTo: async () => ({ exists: true }),
      walletCode: async () => "0x",
    },
  };
  return { d, sellerCalls, fetchMock };
}

beforeEach(() => clearCatalogCache());

describe("own catalog (x402jp.com)", () => {
  it("reads x402.json: :name is a path parameter, a capitalised query value is input, any other is part of the URL", () => {
    const items = fromX402Json(OSD);
    expect(items.map((i) => i.resource)).toEqual([
      "https://osd.x402jp.com/api/edinet/company/{code}",
      "https://osd.x402jp.com/api/edinet/signals",
      "https://osd.x402jp.com/api/neocloud/{ticker}?view=full",
    ]);
    expect(items[0]).toMatchObject({ serviceName: "Onchain Stock Data", description: OSD.endpoints[0].description });
    expect(items[0].accepts![0]).toMatchObject({ network: SOLANA, amount: "5000", payTo: PAY_TO });
    expect(items[0].accepts![0]).not.toHaveProperty("resource");
    const schema = (i: any) => i.extensions.bazaar.schema.properties.input.properties;
    expect(schema(items[0]).pathParams.required).toEqual(["code"]);
    expect(schema(items[1]).queryParams).toEqual({ properties: { date: { type: "string", description: "YYYY-MM-DD" } }, required: ["date"] });
  });

  it("reads the paid operations of an OpenAPI document (x-x402), with the price as the atomic USDC amount", () => {
    const items = fromOpenApi(JIN);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      resource: "https://jin.x402jp.com/api/jin/series",
      serviceName: "Japan Inflation Nowcall (JIN) API",
      accepts: [{ scheme: "exact", network: SOLANA, asset: SOL_USDC, payTo: PAY_TO, amount: "10000" }],
    });
    expect((items[0].extensions as any).bazaar.schema.properties.input.properties.queryParams.properties.from).toEqual({ type: "string", description: "date" });
  });

  it("leaves out a product that does not answer, and keeps only endpoints on the product's own host", async () => {
    const { fetchMock } = deps([], { osd: { ...OSD, base_url: "https://elsewhere.example" } });
    expect(await ownCatalog(fetchMock)).toEqual([]);
  });
});

describe("buy_data with the own catalog", () => {
  it("finds EDINET402 from words alone and makes the link with the code given, marked source x402jp", async () => {
    const { d, sellerCalls } = deps([bazaarItem("https://jp.example/v1/company", "JP company", "Japanese listed company snapshot")]);
    const r: any = await buyData(params, { query: "japan stock disclosure english toyota", path_params: { code: "7203" } }, ORIGIN, d);
    expect(r.status).toBe("awaiting_approval");
    expect(r.chosen).toMatchObject({ resource: "https://osd.x402jp.com/api/edinet/company/{code}", source: "x402jp", url: "https://osd.x402jp.com/api/edinet/company/7203" });
    expect(sellerCalls).toContain("https://osd.x402jp.com/api/edinet/company/7203");
  });

  it("asks for the securities code through confirm_input when the request names none", async () => {
    const { d, sellerCalls } = deps([]);
    const r: any = await buyData(params, { query: "edinet company english tender offers" }, ORIGIN, d);
    expect(r.status).toBe("confirm_input");
    expect(r.chosen.source).toBe("x402jp");
    expect(r.needs.map((n: any) => n.field)).toEqual(["path_params.code"]);
    expect(sellerCalls).toHaveLength(0);
  });

  it("finds JIN for a food inflation request, not the JPYC gateway's copy unless JPYC is named", async () => {
    const gateway = { ...bazaarItem("https://jpyc.x402jp.com/jin/series", "JIN Japan food inflation index (JPYC)", "JIN daily food price index series for Japan (inflation nowcast)") };
    const { d } = deps([gateway, bazaarItem("https://cpi.example/cpi", "CPI", "US consumer price index inflation")]);
    const r: any = await buyData(params, { query: "japan food inflation index" }, ORIGIN, d);
    expect(r.chosen).toMatchObject({ resource: "https://jin.x402jp.com/api/jin/series", source: "x402jp" });
    expect(r.other_candidates.map((c: any) => c.resource)).not.toContain("https://jpyc.x402jp.com/jin/series");
  });

  it("does not put our endpoints into an unrelated request", async () => {
    const { d } = deps([bazaarItem("https://btc.example/price", "BTC price", "Bitcoin spot price in USD")]);
    const r: any = await buyData(params, { query: "btc price" }, ORIGIN, d);
    expect(r.chosen).toMatchObject({ resource: "https://btc.example/price", source: "bazaar" });
    expect(r.other_candidates).toEqual([]);
  });

  it("does not rank our endpoints above a Bazaar endpoint that matches better", async () => {
    const { d } = deps([bazaarItem("https://filings.example/jp", "JP filings", "Japan stock disclosure filings in English for Toyota and every listed company")]);
    const r: any = await buyData(params, { query: "japan stock disclosure english toyota" }, ORIGIN, d);
    expect(r.chosen).toMatchObject({ resource: "https://filings.example/jp", source: "bazaar" });
  });
});
