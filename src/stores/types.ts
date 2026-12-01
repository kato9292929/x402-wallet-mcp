/**
 * Stores where goods can be bought with stablecoins or Lightning (find_stores). One JSON file per store in
 * data/stores/<id>.json, compiled into catalog.generated.ts by scripts/build-stores.mjs (run by `npm run build`).
 *
 * AgentPay402 does not pay at these stores: it only points the user to the store's own checkout page. A payment
 * method is shown only when a check records that it was actually paid. Checks never hold personal details
 * (delivery address, name, order number): the build refuses any field not listed in StoreCheck.
 */

/** One way to pay at a store: an asset on a network, through the store's payment system. */
export interface StorePaymentMethod {
  /** "USDC", "JPYC", "BTC", … */
  asset: string;
  /** "base", "polygon", "solana", "ethereum", "lightning", … */
  network: string;
  /** How the store takes it, e.g. "Shopify Payments (USDC)", "BTCPay Server", "OpenNode", "Strike", "address shown by the store". */
  mechanism: string;
  /** How to pay on the store's checkout page, step by step. */
  steps: string[];
}

/** A test purchase: what was paid, and whether it went through. No personal details. */
export interface StoreCheck {
  /** YYYY-MM-DD */
  date: string;
  asset: string;
  network: string;
  /** Transaction hash (EVM, Solana) or, for Lightning, the payment hash. */
  tx: string;
  /** Amount paid, in the asset's units as a decimal string ("1.50"). */
  amount: string;
  result: "paid" | "failed";
  /** Optional short note (no personal details). */
  note?: string;
}

export interface Store {
  id: string;
  name: string;
  /** ISO 3166-1 alpha-2 country of the store, e.g. "JP". */
  country: string;
  categories: string[];
  /** ISO country codes it ships to, ["*"] for worldwide, or [] for digital goods (no shipping). */
  ships_to: string[];
  /** The store's purchase (checkout or product) page. */
  url: string;
  /** Words a user might search for (in any language), e.g. ["米", "rice"]. */
  keywords: string[];
  payment_methods: StorePaymentMethod[];
  checks: StoreCheck[];
}
