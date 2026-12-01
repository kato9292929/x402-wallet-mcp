import { STORES } from "./catalog.generated.js";
import type { Store } from "./types.js";

export interface FindStoresInput {
  /** "USDC", "JPYC", "BTC" */
  asset?: string;
  /** "base", "polygon", "lightning", … */
  network?: string;
  /** ISO country code the goods must ship to ("JP"). Digital goods (no shipping) always match. */
  ship_to?: string;
  category?: string;
  keyword?: string;
}

const norm = (s: string) => s.normalize("NFKC").toLowerCase().trim();

/**
 * Stores matching the filters, with only the payment methods a check recorded as paid (the latest paid check's date
 * as last_checked). A store with no paid method left is not returned.
 */
export function findStores(input: FindStoresInput, stores: Store[] = STORES) {
  const asset = input.asset ? norm(input.asset) : undefined;
  const network = input.network ? norm(input.network) : undefined;
  const shipTo = input.ship_to ? input.ship_to.trim().toUpperCase() : undefined;
  const category = input.category ? norm(input.category) : undefined;
  const keyword = input.keyword ? norm(input.keyword) : undefined;

  const out = [];
  for (const s of stores) {
    if (shipTo && s.ships_to.length && !s.ships_to.includes("*") && !s.ships_to.includes(shipTo)) continue;
    if (category && !s.categories.some((c) => norm(c).includes(category))) continue;
    if (keyword && ![s.name, ...s.categories, ...s.keywords].some((w) => norm(w).includes(keyword))) continue;
    const methods = s.payment_methods
      .filter((m) => (!asset || norm(m.asset) === asset) && (!network || norm(m.network) === network))
      .map((m) => {
        const paid = s.checks.filter((c) => c.result === "paid" && c.asset === m.asset && c.network === m.network).sort((a, b) => b.date.localeCompare(a.date));
        return paid.length ? { asset: m.asset, network: m.network, mechanism: m.mechanism, steps: m.steps, last_checked: paid[0].date } : null;
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);
    if (!methods.length) continue;
    out.push({
      name: s.name,
      country: s.country,
      categories: s.categories,
      ships_to: s.ships_to.length ? s.ships_to : "no shipping (digital goods)",
      checkout_url: s.url,
      payment_methods: methods,
      last_checked: methods.map((m) => m.last_checked).sort().at(-1),
    });
  }
  return out;
}
