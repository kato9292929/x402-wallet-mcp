import { beforeEach, describe, expect, it, vi } from "vitest";
import { SOLANA } from "../src/chains.js";
import { clearCatalogCache } from "../src/catalog.js";
import { companyLine, companyNames, isTseCodeField } from "../src/company.js";
import { parseParams } from "../src/remote/params.js";
import { buyData, type FlowDeps } from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";
import { exactReq, res402 } from "./helpers.js";

const ORIGIN = "https://agentpay.test";
const params = parseParams(new URL(`${ORIGIN}/mcp`));
const solana = (amount: string) => ({ scheme: "exact", network: SOLANA, amount, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf" });
const OSD = {
  name: "Onchain Stock Data",
  base_url: "https://osd.x402jp.com",
  endpoints: [
    { path: "/api/edinet/company/:code", method: "GET", description: "Japanese listed company filings by Tokyo Stock Exchange securities code: tender offers, large shareholding reports, extraordinary reports and 5-year financial statements.", accepts: [solana("5000")] },
    { path: "/api/edinet/financials/:code", method: "GET", description: "5-year financial statements of a Japanese listed company by Tokyo Stock Exchange securities code.", accepts: [solana("1000")] },
  ],
};
// From OSD's /api/edinet/search (EDINET code list and JPX's listing master), 2026-12-08.
const COMPANIES: Record<string, unknown[]> = {
  ソフトバンク: [
    { code: "9434", name_en: null, name_ja: "ソフトバンク株式会社", name_romaji: "Sofutobanku Kabushiki Kaisha", market: "Prime", market_ja: "プライム（内国株式）" },
    { code: "9984", name_en: "SoftBank Group Corp.", name_ja: "ソフトバンクグループ株式会社", market: "Prime", market_ja: "プライム（内国株式）" },
  ],
  "SoftBank Group": [{ code: "9984", name_en: "SoftBank Group Corp.", name_ja: "ソフトバンクグループ株式会社", market: "Prime", market_ja: "プライム（内国株式）" }],
  "9984": [{ code: "9984", name_en: "SoftBank Group Corp.", name_ja: "ソフトバンクグループ株式会社", market: "Prime", market_ja: "プライム（内国株式）" }],
};

function deps(bazaar: unknown[] = []) {
  const sellerCalls: string[] = [];
  const searches: string[] = [];
  const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/x402/discovery/search")) return json({ resources: bazaar });
    if (url === "https://osd.x402jp.com/.well-known/x402.json") return json(OSD);
    if (url.startsWith("https://osd.x402jp.com/api/edinet/search")) {
      const q = new URL(url).searchParams.get("q")!;
      searches.push(q);
      return json({ query: q, companies: COMPANIES[q] ?? [] });
    }
    if (url.endsWith("/openapi.json") || url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
    sellerCalls.push(url);
    return res402([exactReq("5000", SOLANA)]);
  }) as unknown as typeof fetch;
  const d: FlowDeps = {
    store: memoryStore(),
    fetch: fetchMock,
    requesterOverrides: { probe: (async () => ({ status: "unscored", host: "x" })) as any, bazaarPrice: async () => null, checkPayTo: async () => ({ exists: true }), walletCode: async () => "0x" },
  };
  return { d, sellerCalls, searches };
}

beforeEach(() => clearCatalogCache());

describe("company names in a request", () => {
  it("takes the name out of Japanese and English requests", () => {
    expect(companyNames("ソフトバンクの財務諸表を出して")).toEqual(["ソフトバンク"]);
    expect(companyNames("タイミーの大株主を知りたい")).toEqual(["タイミー"]);
    expect(companyNames("日本マクドナルドの臨時報告書")).toEqual(["日本マクドナルド"]);
    expect(companyNames("SoftBank Group financial statements")).toEqual(["SoftBank Group"]);
    expect(companyNames("Toyota tender offer")).toEqual(["Toyota"]);
    expect(companyNames("japan financial statements")).toEqual([]);
  });

  it("knows a securities code field of a Japanese stock endpoint, not a US ticker", () => {
    const jp = { resource: "https://x/jp", description: "Japanese company snapshot" };
    expect(isTseCodeField({ field: "body.code", example: "7203" }, jp)).toBe(true);
    expect(isTseCodeField({ field: "path_params.code" }, { resource: "https://x", description: "by Tokyo Stock Exchange securities code" })).toBe(true);
    expect(isTseCodeField({ field: "query_params.symbol", example: "AAPL" }, jp)).toBe(false);
    expect(isTseCodeField({ field: "query_params.ticker", example: "AAPL" }, { resource: "https://x", description: "US stocks" })).toBe(false);
  });

  it("names the company in Japanese without 株式会社", () => {
    expect(companyLine({ code: "9984", name_ja: "ソフトバンクグループ株式会社", name_en: "SoftBank Group Corp.", market: "Prime", market_ja: null })).toEqual({
      en: "Company: SoftBank Group Corp. (9984)",
      ja: "対象の会社：ソフトバンクグループ（9984）",
    });
  });
});

describe("buy_data with a company name", () => {
  it("returns the companies to choose from when the name matches several, never one of them by itself", async () => {
    const { d, sellerCalls } = deps();
    const r: any = await buyData(params, { query: "ソフトバンクの財務諸表を出して" }, ORIGIN, d);
    expect(r.status).toBe("choose");
    expect(r.companies.map((c: any) => c.code)).toEqual(["9434", "9984"]);
    expect(r.chosen.resource).toBe("https://osd.x402jp.com/api/edinet/company/{code}");
    expect(r.next_step).toMatch(/do not choose for them/);
    expect(sellerCalls).toHaveLength(0);
  });

  it("uses the one company found, and names it first in show_user", async () => {
    const { d, sellerCalls } = deps();
    const r: any = await buyData(params, { query: "SoftBank Group financial statements" }, ORIGIN, d);
    expect(r.status).toBe("awaiting_approval");
    expect(sellerCalls).toContain("https://osd.x402jp.com/api/edinet/company/9984");
    expect(r.show_user_ja.split("\n")[0]).toBe("対象の会社：ソフトバンクグループ（9984）");
    expect(r.show_user.split("\n")[0]).toBe("Company: SoftBank Group Corp. (9984)");
    expect(r.chosen.company).toMatchObject({ code: "9984" });
  });

  it("says when no listed company has the name, without the API's example code", async () => {
    const { d, sellerCalls } = deps();
    const r: any = await buyData(params, { query: "Nosuchco financial statements japan" }, ORIGIN, d);
    expect(r.status).toBe("company_not_found");
    expect(JSON.stringify(r)).not.toContain("7203");
    expect(sellerCalls).toHaveLength(0);
  });

  it("does not search by name when the code is given, and still names the company", async () => {
    const { d, searches } = deps();
    const r: any = await buyData(params, { query: "japan financial statements", path_params: { code: "9984" } }, ORIGIN, d);
    expect(r.status).toBe("awaiting_approval");
    expect(searches).toEqual(["9984"]);
    expect(r.show_user_ja.split("\n")[0]).toBe("対象の会社：ソフトバンクグループ（9984）");
  });

  it("among equal matches of another seller and ours, still lets the user choose", async () => {
    const other = { resource: "https://jp.example/v1/statements/{code}", serviceName: "JP statements", description: "5-year financial statements of a Japanese listed company by Tokyo Stock Exchange securities code.", x402Version: 2, accepts: [solana("1000")], extensions: { bazaar: { info: { input: { method: "GET", type: "http" } }, schema: { properties: { input: { properties: { pathParams: { properties: { code: { type: "string" } } } } } } } } } };
    const { d } = deps([other]);
    const r: any = await buyData(params, { query: "SoftBank Group financial statements" }, ORIGIN, d);
    expect(r.status).toBe("choose");
    expect(r.candidates.map((c: any) => c.source)).toContain("bazaar");
    expect(r.companies.map((c: any) => c.code)).toEqual(["9984"]);
  });
});
