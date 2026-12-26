/**
 * Chain constants (CAIP-2) and the stablecoins this server knows how to price and pay.
 *
 * Only assets listed in each chain's `assets` can be paid with the `exact` scheme: the spend limits are
 * kept per currency (USD, JPY), so an asset not listed here is refused rather than paid blindly. Every
 * entry was read on chain before it was added (name, version, decimals; for EIP-3009 tokens a
 * transferWithAuthorization signed with this domain was simulated with eth_call), see tests/assets.test.ts.
 */

export const BASE = "eip155:8453";
export const BASE_SEPOLIA = "eip155:84532";
export const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
export const POLYGON = "eip155:137";
/** Kaia mainnet (JPYC only). */
export const KAIA = "eip155:8217";
/** Avalanche C-Chain (USDC and JPYC). */
export const AVALANCHE = "eip155:43114";
/** Arbitrum One: USDC sent through NEAR Intents to sellers that offer it, only when the user asks for Arbitrum. */
export const ARBITRUM = "eip155:42161";
/** Bitcoin Lightning mainnet (x402 `lnbtc`, BIP-122 genesis-hash reference). */
export const LNBTC = "lnbtc:000000000019d6689c085ae165831e93";

/** USD (USDC, USDT), JPY (JPYC) and SAT (Lightning BTC): each has its own limits, never converted. */
export type Currency = "USD" | "JPY" | "SAT";
/**
 * How the payer authorizes the transfer: EIP-3009 transferWithAuthorization, Permit2, a Solana TransferChecked,
 * a BOLT11 invoice paid over Lightning (proved by its preimage), or a plain transfer to a one-time NEAR Intents
 * deposit address (proved by its transaction).
 */
export type TransferMethod = "eip3009" | "permit2" | "svm" | "bolt11" | "near-intents";

export interface AssetInfo {
  /** The symbol users ask for: USDC, USDT or JPYC. */
  symbol: "USDC" | "USDT" | "JPYC" | "BTC";
  /** The token's own symbol when it differs (USDT0 on Polygon). */
  tokenSymbol?: string;
  /** Contract address (EVM), mint (Solana), or "BTC" (Lightning). */
  address: string;
  /** Decimals of the 402's amount relative to the currency unit (Lightning: 3, millisatoshis per sat). */
  decimals: number;
  currency: Currency;
  transfer: TransferMethod;
  /** EIP-712 domain of transferWithAuthorization (EIP-3009 tokens). */
  eip712?: { name: string; version: string };
}

export type NetworkMode = "testnet" | "mainnet";

export interface ChainInfo {
  caip2: string;
  name: string;
  family: "evm" | "solana" | "lightning";
  testnet: boolean;
  /** USDC on this chain (balances, faucet hints). */
  usdc: string;
  /** Every asset this server pays on this chain. */
  assets: AssetInfo[];
  explorerTx: (hash: string) => string;
}

export const CHAINS: Record<string, ChainInfo> = {
  [BASE]: {
    caip2: BASE,
    name: "Base",
    family: "evm",
    testnet: false,
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    assets: [
      { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, currency: "USD", transfer: "eip3009", eip712: { name: "USD Coin", version: "2" } },
    ],
    explorerTx: (h) => `https://basescan.org/tx/${h}`,
  },
  [BASE_SEPOLIA]: {
    caip2: BASE_SEPOLIA,
    name: "Base Sepolia",
    family: "evm",
    testnet: true,
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    assets: [
      { symbol: "USDC", address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6, currency: "USD", transfer: "eip3009", eip712: { name: "USDC", version: "2" } },
    ],
    explorerTx: (h) => `https://sepolia.basescan.org/tx/${h}`,
  },
  [SOLANA]: {
    caip2: SOLANA,
    name: "Solana",
    family: "solana",
    testnet: false,
    usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    assets: [
      { symbol: "USDC", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, currency: "USD", transfer: "svm" },
      { symbol: "USDT", address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, currency: "USD", transfer: "svm" },
    ],
    explorerTx: (h) => `https://solscan.io/tx/${h}`,
  },
  [SOLANA_DEVNET]: {
    caip2: SOLANA_DEVNET,
    name: "Solana Devnet",
    family: "solana",
    testnet: true,
    usdc: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    assets: [{ symbol: "USDC", address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6, currency: "USD", transfer: "svm" }],
    explorerTx: (h) => `https://solscan.io/tx/${h}?cluster=devnet`,
  },
  [POLYGON]: {
    caip2: POLYGON,
    name: "Polygon",
    family: "evm",
    testnet: false,
    usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    assets: [
      // Native USDC only: bridged USDC.e has a transferWithAuthorization that is not EIP-3009 compatible.
      { symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6, currency: "USD", transfer: "eip3009", eip712: { name: "USD Coin", version: "2" } },
      { symbol: "JPYC", address: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29", decimals: 18, currency: "JPY", transfer: "eip3009", eip712: { name: "JPY Coin", version: "1" } },
      // USDT0 (Polygon's USDT since the upgrade) has no EIP-3009, only an EIP-2612 permit: paid through Permit2.
      { symbol: "USDT", tokenSymbol: "USDT0", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6, currency: "USD", transfer: "permit2" },
    ],
    explorerTx: (h) => `https://polygonscan.com/tx/${h}`,
  },
  [KAIA]: {
    caip2: KAIA,
    name: "Kaia",
    family: "evm",
    testnet: false,
    // No USDC is paid on Kaia: JPYC only (the same contract and implementation as on Polygon).
    usdc: "",
    assets: [
      { symbol: "JPYC", address: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29", decimals: 18, currency: "JPY", transfer: "eip3009", eip712: { name: "JPY Coin", version: "1" } },
    ],
    explorerTx: (h) => `https://kaiascan.io/tx/${h}`,
  },
  [AVALANCHE]: {
    caip2: AVALANCHE,
    name: "Avalanche",
    family: "evm",
    testnet: false,
    usdc: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E",
    assets: [
      { symbol: "USDC", address: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", decimals: 6, currency: "USD", transfer: "eip3009", eip712: { name: "USD Coin", version: "2" } },
      { symbol: "JPYC", address: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29", decimals: 18, currency: "JPY", transfer: "eip3009", eip712: { name: "JPY Coin", version: "1" } },
    ],
    explorerTx: (h) => `https://snowtrace.io/tx/${h}`,
  },
  [ARBITRUM]: {
    caip2: ARBITRUM,
    name: "Arbitrum",
    family: "evm",
    testnet: false,
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    assets: [{ symbol: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6, currency: "USD", transfer: "near-intents" }],
    explorerTx: (h) => `https://arbiscan.io/tx/${h}`,
  },
  [LNBTC]: {
    caip2: LNBTC,
    name: "Lightning",
    family: "lightning",
    testnet: false,
    usdc: "",
    // amount is in millisatoshis: 3 decimals below the sat, so prices are kept in micro-sats like the other currencies.
    assets: [{ symbol: "BTC", address: "BTC", decimals: 3, currency: "SAT", transfer: "bolt11" }],
    // Lightning payments have no public explorer: the payment hash identifies the invoice.
    explorerTx: () => "",
  },
};

/** x402 v1 used plain network names; map them onto CAIP-2. */
const V1_NAMES: Record<string, string> = {
  base: BASE,
  "base-sepolia": BASE_SEPOLIA,
  solana: SOLANA,
  "solana-devnet": SOLANA_DEVNET,
  polygon: POLYGON,
  kaia: KAIA,
  avalanche: AVALANCHE,
};

export type NetworkName = "base" | "solana" | "polygon" | "kaia" | "avalanche" | "arbitrum" | "lightning";

/** The networks a user can name (the `network` input): each maps to its mainnet and testnet. */
export const NETWORK_NAMES: Record<NetworkName, string[]> = {
  base: [BASE, BASE_SEPOLIA],
  solana: [SOLANA, SOLANA_DEVNET],
  polygon: [POLYGON],
  kaia: [KAIA],
  avalanche: [AVALANCHE],
  arbitrum: [ARBITRUM],
  lightning: [LNBTC],
};

/** The name for a CAIP-2 network (testnets map to their mainnet's name). */
export function networkName(network: string): NetworkName | undefined {
  const n = normalizeNetwork(network);
  return (Object.keys(NETWORK_NAMES) as NetworkName[]).find((k) => NETWORK_NAMES[k].includes(n));
}

export function normalizeNetwork(network: string): string {
  return V1_NAMES[network] ?? network;
}

export function chainInfo(network: string): ChainInfo | undefined {
  return CHAINS[normalizeNetwork(network)];
}

export function isTestnet(network: string): boolean | undefined {
  return chainInfo(network)?.testnet;
}

export function chainsForMode(mode: NetworkMode): string[] {
  return Object.values(CHAINS)
    .filter((c) => c.testnet === (mode === "testnet"))
    .map((c) => c.caip2);
}

/** The listed asset for (network, contract or mint), or undefined when this server does not pay it. */
export function knownAsset(network: string, asset: string): AssetInfo | undefined {
  const info = chainInfo(network);
  if (!info) return undefined;
  return info.assets.find((a) => (info.family === "evm" ? a.address.toLowerCase() === asset.toLowerCase() : a.address === asset));
}

/** The listed USD stablecoin for (network, asset), or undefined. */
export function knownUsdAsset(network: string, asset: string): AssetInfo | undefined {
  const a = knownAsset(network, asset);
  return a?.currency === "USD" ? a : undefined;
}

/** "USDC (Base, Solana, Polygon, Avalanche), USDT (Solana, Polygon), JPYC (Polygon, Kaia, Avalanche)" for the network mode's chains (Arbitrum only on request, so not listed). */
export function supportedAssetsText(testnet = false): string {
  const by = new Map<string, string[]>();
  for (const c of Object.values(CHAINS)) {
    if (c.testnet !== testnet) continue;
    for (const a of c.assets) if (a.transfer !== "near-intents") by.set(a.symbol, [...(by.get(a.symbol) ?? []), c.name]);
  }
  return [...by].map(([s, chains]) => `${s} (${chains.join(", ")})`).join(", ");
}

/** "2.00 JPYC", "0.01 USDC", "100 sats": an amount in micro-units of the asset's currency, with the unit. */
export function formatAssetAmount(micros: bigint, asset: Pick<AssetInfo, "symbol">): string {
  if (asset.symbol === "BTC") {
    const whole = micros / 1_000_000n;
    const msat = (micros % 1_000_000n) / 1000n;
    return `${whole}${msat ? "." + msat.toString().padStart(3, "0").replace(/0+$/, "") : ""} sats`;
  }
  return `${formatMicros(micros)} ${asset.symbol}`;
}

/** "0.10" -> 100000n (micro-USD, i.e. 6 decimals). Throws on malformed input. */
export function parseUsdToMicros(value: string | number): bigint {
  const s = String(value).trim().replace(/^\$/, "");
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid USD amount: ${value}`);
  const [whole, frac = ""] = s.split(".");
  const fracPadded = (frac + "000000").slice(0, 6);
  if (frac.length > 6 && /[1-9]/.test(frac.slice(6))) {
    throw new Error(`USD amount has more than 6 decimals: ${value}`);
  }
  return BigInt(whole) * 1_000_000n + BigInt(fracPadded);
}

/** Formats atomic units with the given decimals: (10000n, 6) -> "0.01". */
export function formatUnits(amount: bigint, decimals: number): string {
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

export function formatMicros(micros: bigint): string {
  return formatUnits(micros, 6);
}

/** Converts an atomic amount of a known USD asset to micro-USD. */
export function atomicToMicros(amount: bigint, decimals: number): bigint {
  if (decimals === 6) return amount;
  if (decimals > 6) {
    // round up so the limit check is never under-counted
    const div = 10n ** BigInt(decimals - 6);
    return (amount + div - 1n) / div;
  }
  return amount * 10n ** BigInt(6 - decimals);
}
