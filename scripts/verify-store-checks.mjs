// Checks every "paid" store check on Base / Polygon against the chain: the transaction succeeded and moved exactly
// `amount` of the asset (an ERC-20 Transfer log of that token). Lightning checks are listed for comparing the payment
// hash with the store's receipt by hand (a Lightning payment has no public record).
//   node scripts/verify-store-checks.mjs [store-id]
import { readFileSync, readdirSync } from "node:fs";

const DIR = new URL("../data/stores/", import.meta.url);
const NET = {
  base: { rpc: process.env.BASE_RPC_URL || "https://mainnet.base.org", tokens: { USDC: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6] } },
  polygon: {
    rpc: process.env.POLYGON_RPC_URL || "https://polygon-bor-rpc.publicnode.com",
    tokens: { USDC: ["0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6], JPYC: ["0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29", 18] },
  },
};
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const units = (amount, decimals) => {
  const [i, f = ""] = amount.split(".");
  return BigInt(i + f.padEnd(decimals, "0").slice(0, decimals));
};
const rpc = async (url, method, params) => (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;

const only = process.argv[2];
let bad = 0;
for (const f of readdirSync(DIR).filter((f) => f.endsWith(".json") && (!only || f === `${only}.json`))) {
  const s = JSON.parse(readFileSync(new URL(f, DIR), "utf8"));
  for (const c of s.checks.filter((c) => c.result === "paid")) {
    const tag = `${s.id} ${c.date} ${c.amount} ${c.asset} on ${c.network}`;
    if (c.network === "lightning") {
      console.log(`CHECK BY HAND  ${tag}: compare payment hash ${c.tx} with the store's receipt / invoice`);
      continue;
    }
    const net = NET[c.network];
    const token = net?.tokens[c.asset];
    if (!token) {
      console.log(`SKIPPED        ${tag}: no verifier for this asset / network`);
      continue;
    }
    const r = await rpc(net.rpc, "eth_getTransactionReceipt", [c.tx]);
    if (!r) {
      bad++;
      console.log(`NOT FOUND      ${tag}: ${c.tx}`);
      continue;
    }
    const want = units(c.amount, token[1]);
    const moved = r.logs.filter((l) => l.address.toLowerCase() === token[0].toLowerCase() && l.topics[0] === TRANSFER).map((l) => BigInt(l.data));
    const ok = r.status === "0x1" && moved.some((v) => v === want);
    if (!ok) bad++;
    console.log(`${ok ? "OK            " : "MISMATCH      "} ${tag}: ${c.tx} (transfers: ${moved.map(String).join(", ") || "none"}; want ${want})`);
  }
}
process.exit(bad ? 1 : 0);
