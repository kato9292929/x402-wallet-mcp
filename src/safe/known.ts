/**
 * What real payments through AgentPay402 have shown (Phantom on Solana, Rabby / MetaMask on Base,
 * 2026-11-24..27). Used to pick the network a payment will go through, and listed on the front page.
 */

export interface VerifiedPayment {
  name: string;
  host: string;
  category: string;
  /** Method and path; omitted when the transaction alone does not say which endpoint of the seller it was. */
  endpoint?: string;
  network: "base" | "solana" | "polygon" | "kaia" | "avalanche";
  /** The asset paid. */
  asset: "USDC" | "USDT" | "JPYC";
  priceUsd: string;
  /** Explorer link to the payment. */
  tx: string;
}

/** Paid and delivered through AgentPay402, checked on chain. The front page lists the same entries. */
export const VERIFIED_PAYMENTS: VerifiedPayment[] = [
  { name: "Kakerapetit", host: "api.kakerapetit.dev", category: "Japanese company fundamentals (EDINET)", endpoint: "POST /v1/jp-company/snapshot", network: "polygon", asset: "JPYC", priceUsd: "0.75", tx: "https://polygonscan.com/tx/0xe35d7e6c29c86b85a62ac68c86e667623d61cf25b00530702965b485edb7a92c" },
  { name: "JIN (JPYC gateway)", host: "jpyc.x402jp.com", category: "Japan food inflation index", endpoint: "GET /jin/series", network: "polygon", asset: "JPYC", priceUsd: "2", tx: "https://polygonscan.com/tx/0xea2b4e02d6be9e87b598842276b72e0d2a04f093f8123666cca8b112a0c8f465" },
  { name: "Onchain Stock Data (JPYC gateway)", host: "jpyc.x402jp.com", category: "Japanese stock catalyst", endpoint: "GET /osd/catalyst/{ticker}", network: "polygon", asset: "JPYC", priceUsd: "1", tx: "https://polygonscan.com/tx/0x6af00665ca85a35e647ec0c6f3a28b8ceea8fa772690b54c616548489fa16ba1" },
  { name: "Agent Data", host: "agent-data-api.agentdata.workers.dev", category: "Contract opportunities", endpoint: "GET /v1/contracts/opportunities", network: "base", asset: "USDC", priceUsd: "0.01", tx: "https://basescan.org/tx/0xe9baa1000060c93d79ebacc35a3db894f52e2671ba93e78222e846652042372f" },
  { name: "NZ Data", host: "nzdata.zakwins.workers.dev", category: "New Zealand working days", endpoint: "GET /nz/working-days", network: "base", asset: "USDC", priceUsd: "0.002", tx: "https://basescan.org/tx/0xd51cc1a2c54250718530493ee4875316b7725f4b3bbcb5ddab82a6beb05b64c6" },
  { name: "WebberSites", host: "api.webbersites.com", category: "Data API", network: "base", asset: "USDC", priceUsd: "0.001", tx: "https://basescan.org/tx/0xc6f80351e8513659f0622c432903ea32e0a9e2ece3a744a98969d9237fa4d611" },
  { name: "kagurazaka", host: "kagurazaka.dev", category: "AI and Base tools", network: "base", asset: "USDC", priceUsd: "0.002", tx: "https://basescan.org/tx/0x736357bdbdf018b2d95346c77f048a1cfdaec6fc997eed1307056feb79f82f55" },
  { name: "WickedAPI", host: "api.wickedapi.com", category: "Trading data", network: "base", asset: "USDC", priceUsd: "0.001", tx: "https://basescan.org/tx/0xd27f81696e413792ff0966c046d042b5dace4ccdc36330847a82605f75200fea" },
  { name: "Exa", host: "api.exa.ai", category: "Web search", endpoint: "POST /search", network: "base", asset: "USDC", priceUsd: "0.007", tx: "https://basescan.org/tx/0x01a3a1a64b6b2c459efabbdb2e1d4e588c4dda248b47d528c1b3e6b718054108" },
  { name: "Exa", host: "api.exa.ai", category: "Page contents", endpoint: "POST /contents", network: "base", asset: "USDC", priceUsd: "0.001", tx: "https://basescan.org/tx/0x060f7b97604bfc7d4bdb902ac27c44070761daffbd0a1b1c19541353239a3c76" },
  { name: "CoinGecko", host: "pro-api.coingecko.com", category: "On-chain pool search", endpoint: "GET /api/v3/x402/onchain/search/pools", network: "base", asset: "USDC", priceUsd: "0.005", tx: "https://basescan.org/tx/0xa5c8b10b987960eb5f95d40262ba4fce8d6c592b33d1edd4029a901561e5aac5" },
  { name: "StableEnrich", host: "stableenrich.dev", category: "Web search (Exa)", endpoint: "POST /api/exa/search", network: "base", asset: "USDC", priceUsd: "0.01", tx: "https://basescan.org/tx/0x35f245881529ddcc7474eb781f11aced33e3e88d0b601ed635ee9cc6cb27f4d5" },
  { name: "Zerion", host: "api.zerion.io", category: "Wallet transactions", endpoint: "GET /v1/wallets/{address}/transactions/", network: "base", asset: "USDC", priceUsd: "0.01", tx: "https://basescan.org/tx/0xdaea8b0833ee2bdd1beacec5ab68ebbead164cf1d0be48d7434c6686168533a7" },
  { name: "Glassnode", host: "x402.glassnode.com", category: "BTC daily close", endpoint: "GET /v1/metrics/market/price_usd_close", network: "base", asset: "USDC", priceUsd: "0.05", tx: "https://basescan.org/tx/0xb73c1fbab87315c95d9a49cfc809f708da795aa08b8455fccf4905e37568af7a" },
  { name: "Nansen", host: "api.nansen.ai", category: "Smart money netflow", endpoint: "POST /api/v1/smart-money/netflow", network: "base", asset: "USDC", priceUsd: "0.05", tx: "https://basescan.org/tx/0xb3833e3283816c9a23ff963d48f54cc948ce4ce33668ef195b5b475ce8886de3" },
  { name: "StableEnrich", host: "stableenrich.dev", category: "Web search (Firecrawl)", endpoint: "POST /api/firecrawl/search", network: "base", asset: "USDC", priceUsd: "0.0252", tx: "https://basescan.org/tx/0xe2fe7db938c722c371249d3db17c317975ae70a98f46c4cf48a91c5c8cf8b82b" },
  { name: "Nansen", host: "api.nansen.ai", category: "On-chain analytics", endpoint: "POST /api/v1/tgm/holders", network: "solana", asset: "USDC", priceUsd: "0.05", tx: "https://solscan.io/tx/5J7VaDxG25LesWaDo5WbKCdwVB8pdi5FasSvvMa5TjXBz696sVgMDCUgbwaob3ZYVxbxVPq7fHXydtvguXYvRmkg" },
  { name: "Nansen", host: "api.nansen.ai", category: "Smart money netflow", endpoint: "POST /api/v1/smart-money/netflow", network: "solana", asset: "USDC", priceUsd: "0.05", tx: "https://solscan.io/tx/5K85bZBitrHFibPncEqoqvpyhwqS43CCpsc4s7wr1NB63KcmrmnYnMqnK7Lu2ZmhgRaCL6Zm69Tpi12bSBB3CczW" },
  { name: "citable.run", host: "citable.run", category: "Search results", endpoint: "GET /v1/serp", network: "solana", asset: "USDC", priceUsd: "0.008", tx: "https://solscan.io/tx/3auH8ZzywTQFpgNNq3B4VCadKAC9yYHSAh3KHPNfMVsnZogzCMzLR4VAA67NqL6KM2eShSp6HLVJLCERmqS6ntgF" },
  { name: "losbeto", host: "api.losbeto.xyz", category: "SEC filings", endpoint: "GET /sec-filing", network: "solana", asset: "USDC", priceUsd: "0.05", tx: "https://solscan.io/tx/3GAKNzJcLKQNbzxu79jfC32euYJnmABTkay9fkRLcfCBcVKzTY8Bkgx3nyCagMFsk26Qet83xi8rRhiCFrDxm2kQ" },
  { name: "Tanod", host: "tanod.dev", category: "Token price and liquidity", endpoint: "POST /v1/solana/token-price", network: "solana", asset: "USDC", priceUsd: "0.005", tx: "https://solscan.io/tx/2Jbn6jBqwAGjywmoQYMfR9Z7HfaSmS6rPSbQcR7RngNtPxkKhZhzqB78qLEHfYRvkK1JubdFut2VFaUUZYbDWtMF" },
  { name: "Xynaptic", host: "api.xynaptic.io", category: "Crypto prices", endpoint: "GET /v1/crypto-price", network: "solana", asset: "USDC", priceUsd: "0.01", tx: "https://solscan.io/tx/4PAEhUrao79BjC5n6Y7riKkqoXudxVRjX1jF16bnpdX2erAv1SJuXZYWMh2b8d53nCZz51nuqx3bAzNDVvUMUyaJ" },
  { name: "solpulsedata", host: "solpulsedata.duckdns.org", category: "Bitcoin cycle", endpoint: "GET /v1/cycle", network: "solana", asset: "USDC", priceUsd: "0.005", tx: "https://solscan.io/tx/4LdXkP2H4gaMnTME1F7RD8Xs8GttMb6Gw3ZTJ6c8Hy5fYaPHE3uGQjaZ47XY3UnZ3dZ7V6SHunzpfG9gQazfdHo2" },
  { name: "twitterapi.io", host: "api.twitterapi.io", category: "X (Twitter) posts", endpoint: "GET /x402/twitter/user/last_tweets", network: "solana", asset: "USDC", priceUsd: "0.003", tx: "https://solscan.io/tx/2z78DKwQLTuU2wzqRjUUA1EdQh7bdhG5xYaa4YYUuLQmPx8vGQE3TNCuAq8ukJFjZiVru2UkGgFCZ35Dsu8rdnjW" },
];

/** Solana facilitators (the 402's extra.feePayer) that settled Phantom-signed payments. */
export const KNOWN_GOOD_FEE_PAYERS: Record<string, string> = {
  CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww: "PayAI",
  "2hjRxUkyYRGGjKTVZc5hxss7ZmdXZfZKHgvKYneyVQaU": "the facilitator Xynaptic uses",
};

/**
 * A seller's network that kept refusing payments across days, so another network of the same seller is used.
 * stableenrich.dev on Solana: invalid_exact_svm_transaction_simulation_failed: BlockhashNotFound on 11/25 and 11/27
 * (/api/exa/search and /api/firecrawl/search).
 */
export const SELLER_NETWORK_AVOID: Record<string, { family: "solana" | "evm"; reason: string }> = {
  "stableenrich.dev": { family: "solana", reason: "refused Solana payments with BlockhashNotFound on 2026-11-25 and 2026-11-27" },
};

/** A successful payment remembered at run time (host + network, and the Solana facilitator when there was one). */
export interface SuccessRecord {
  ts: string;
  host: string;
  network: string;
  feePayer?: string;
  /** The asset paid (USDC when absent: records from before other assets were paid). */
  asset?: string;
}

/** Successful payments are remembered this long. */
export const SUCCESS_TTL_MS = 30 * 24 * 3600_000;

const hostOf = (h: string) => h.toLowerCase().replace(/^www\./, "");

/** Whether `host` (or a parent domain listed) matches a verified seller host. */
function sameSeller(host: string, listed: string): boolean {
  const h = hostOf(host);
  const l = hostOf(listed);
  return h === l || h.endsWith("." + l);
}

/** The networks ("base", "solana", "polygon") a built-in success was paid on for this seller. */
export function verifiedFamily(host: string): Set<"base" | "solana" | "polygon" | "kaia" | "avalanche"> {
  const out = new Set<"base" | "solana" | "polygon" | "kaia" | "avalanche">();
  for (const v of VERIFIED_PAYMENTS) if (sameSeller(host, v.host)) out.add(v.network);
  return out;
}

export function sellerNetworkAvoid(host: string) {
  for (const [h, v] of Object.entries(SELLER_NETWORK_AVOID)) if (sameSeller(host, h)) return v;
  return undefined;
}
