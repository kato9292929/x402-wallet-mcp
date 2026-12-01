# Stores (find_stores)

One JSON file per store: `data/stores/<id>.json`, added or updated by pull request. `npm run build` checks every file and compiles them into `src/stores/catalog.generated.ts`. Run `node scripts/build-stores.mjs` after editing, and commit both. A test fails if the catalog is out of date.

`find_stores` returns only the payment methods that a check below records as `paid`. A store with no paid check is not returned.

```json
{
  "id": "example-store",
  "name": "Example Store",
  "country": "JP",
  "categories": ["food"],
  "ships_to": ["JP"],
  "url": "https://example.com/checkout",
  "keywords": ["米", "rice"],
  "payment_methods": [
    {
      "asset": "JPYC",
      "network": "polygon",
      "mechanism": "address shown by the store",
      "steps": ["Choose JPYC at checkout", "Send the amount shown from your wallet"]
    }
  ],
  "checks": [
    { "date": "2026-12-01", "asset": "JPYC", "network": "polygon", "tx": "0x…", "amount": "1500", "result": "paid" }
  ]
}
```

- `ships_to`: country codes, `["*"]` for worldwide, or `[]` for digital goods (no shipping).
- `mechanism`: how the store takes the payment, for example Shopify Payments (USDC), BTCPay Server, OpenNode, Strike, or an address the store shows.
- `checks`: test purchases.
  - `tx` is the transaction hash; for Lightning it is the payment hash.
  - `amount` is in the asset's units.
  - `result` is `paid` or `failed`.
  - Only `date`, `asset`, `network`, `tx`, `amount`, `result` and `note` are allowed. The build refuses any other field, so delivery address, name and order number can never be stored.
- **Verification:** `node scripts/verify-store-checks.mjs [id]` compares each paid check with the chain.
  - Base / Polygon: the transaction succeeded and moved exactly `amount` of the token.
  - Lightning: it lists the payment hash, which you compare with the store's receipt by hand.
