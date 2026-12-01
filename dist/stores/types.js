/**
 * Stores where goods can be bought with stablecoins or Lightning (find_stores). One JSON file per store in
 * data/stores/<id>.json, compiled into catalog.generated.ts by scripts/build-stores.mjs (run by `npm run build`).
 *
 * AgentPay402 does not pay at these stores: it only points the user to the store's own checkout page. A payment
 * method is shown only when a check records that it was actually paid. Checks never hold personal details
 * (delivery address, name, order number): the build refuses any field not listed in StoreCheck.
 */
export {};
