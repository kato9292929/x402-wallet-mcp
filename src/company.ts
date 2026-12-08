/**
 * Japanese stocks asked for by company name: the TSE securities code an endpoint needs, found with Onchain Stock Data's
 * free company search (EDINET's code list, with the TSE market segment from JPX's listing master). buy_data never picks
 * between companies itself: one match is used, several are returned for the user to choose, none is said as such.
 */
import type { BazaarItem } from "./bazaar.js";
import type { NeededInput } from "./buy.js";

export const COMPANY_SEARCH_URL = () => (process.env.OSD_COMPANY_SEARCH_URL || "https://osd.x402jp.com/api/edinet/search").replace(/\/$/, "");

export interface Company {
  code: string;
  name_ja: string;
  name_en: string | null;
  name_romaji?: string;
  market: string | null;
  market_ja: string | null;
}

const TSE_CODE = /^[0-9][0-9A-Z]{3}$/;
const CODE_FIELDS = new Set(["code", "ticker", "securities_code", "sec_code", "stock_code", "security_code"]);
const JAPAN = /japan|tokyo stock exchange|\btse\b|edinet|証券コード|東証/i;

/** The input field that holds a TSE securities code for a Japanese stock endpoint (e.g. path_params.code, body.code). */
export function isTseCodeField(n: NeededInput, item: BazaarItem): boolean {
  const name = n.field.split(".").pop() ?? "";
  if (!CODE_FIELDS.has(name.toLowerCase())) return false;
  if (n.example !== undefined && TSE_CODE.test(String(n.example))) return true;
  return JAPAN.test(`${n.description ?? ""} ${item.description ?? ""} ${item.serviceName ?? ""}`);
}

/** Words of a request that ask for a kind of data or are verbs, not a company's name (Japanese). */
const JA_NOT_NAME = [
  "財務諸表", "有価証券報告書", "臨時報告書", "大量保有報告書", "大量保有", "大株主", "公開買付", "自社株買い", "決算", "開示",
  "提出書類", "株価", "株主", "業績", "データ", "情報", "一覧", "最新", "直近", "英語", "日本語",
  "出して", "見せて", "教えて", "調べて", "知りたい", "ください", "下さい", "ほしい", "欲しい", "表示して", "取って", "買って",
];
/** English words that ask for a kind of data, not a company's name. */
const EN_NOT_NAME = new Set([
  "financial", "financials", "statement", "statements", "earnings", "results", "annual", "report", "reports", "tender", "offer",
  "offers", "tob", "large", "shareholding", "shareholders", "shareholder", "holders", "buyback", "buybacks", "extraordinary",
  "filing", "filings", "disclosure", "disclosures", "japan", "japanese", "stock", "stocks", "edinet", "english", "show", "get",
  "the", "of", "for", "a", "an", "and", "in", "me", "my", "latest", "recent", "data", "please", "company", "info", "information",
  "tse", "jp", "listed", "price", "x402", "api",
]);

/**
 * The company names a request may hold, longest first: Japanese text split at particles with the data words taken
 * out ("ソフトバンクの財務諸表を出して" → ソフトバンク), and runs of English words that are not data words
 * ("SoftBank Group financial statements" → SoftBank Group). Pure.
 */
export function companyNames(query: string): string[] {
  const out: string[] = [];
  const q = query.normalize("NFKC");
  if (/[぀-ヿ㐀-鿿]/.test(q)) {
    let t = q;
    for (const w of JA_NOT_NAME) t = t.split(w).join(" ");
    for (const seg of t.split(/[のをがはでにとへやも、。,.!?！？\s]+/)) {
      const s = seg.trim();
      if (s.length >= 2 && /[゠-ヿ㐀-鿿A-Za-z]/.test(s)) out.push(s);
    }
  }
  const words = q.split(/[^A-Za-z0-9&'.-]+/).filter(Boolean);
  let run: string[] = [];
  const flush = () => {
    if (run.length) out.push(run.join(" "));
    run = [];
  };
  for (const w of words) {
    if (!/[A-Za-z]/.test(w) || EN_NOT_NAME.has(w.toLowerCase()) || TSE_CODE.test(w)) flush();
    else run.push(w);
  }
  flush();
  return [...new Set(out)].filter((s) => s.length >= 2).sort((a, b) => b.length - a.length);
}

/** Listed companies matching a name or code; companies with a TSE market segment only, when any has one. */
export async function searchCompanies(q: string, fetchImpl: typeof fetch = fetch, timeoutMs = 5000): Promise<Company[]> {
  const u = new URL(COMPANY_SEARCH_URL());
  u.searchParams.set("q", q);
  u.searchParams.set("limit", "10");
  const r = await fetchImpl(u.toString(), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`company search ${r.status}`);
  const d: any = await r.json();
  const rows: Company[] = (Array.isArray(d?.companies) ? d.companies : [])
    .filter((c: any) => typeof c?.code === "string" && TSE_CODE.test(c.code))
    .map((c: any) => ({
      code: c.code,
      name_ja: String(c.name_ja ?? ""),
      name_en: c.name_en ?? null,
      ...(c.name_romaji ? { name_romaji: String(c.name_romaji) } : {}),
      market: c.market ?? null,
      market_ja: c.market_ja ?? null,
    }));
  return rows.some((c) => c.market) ? rows.filter((c) => c.market) : rows;
}

/** "ソフトバンクグループ（9984）" / "SoftBank Group Corp. (9984)": the company line shown before the approval link. */
export function companyLine(c: Company): { en: string; ja: string } {
  const ja = c.name_ja.replace(/^株式会社|株式会社$/g, "").trim() || c.name_ja;
  const en = c.name_en ?? c.name_romaji ?? c.name_ja;
  return { en: `Company: ${en} (${c.code})`, ja: `対象の会社：${ja}（${c.code}）` };
}
