// Live check of Lightning over NWC through the MCP tools, run by the wallet owner in their own terminal:
//
//   npm run build
//   NWC_CONNECTION_STRING='nostr+walletconnect://…' node scripts/verify-nwc.mjs
//   (optional) NWC_CONNECTION_STRING_TINY='…a second connection with a 1-sat budget…' to check a refused payment
//
// It starts the built server (dist/index.js) over stdio with WALLET_PROVIDER=none, in a throwaway config folder, and
// buys three Lightning resources with make_x402_request (no approval step). It prints a summary to paste back: per
// purchase the seconds from the call to the data, status, payment hash, routing fee and the wallet's remaining
// budget. The connection string and preimages are never printed.
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { NWCClient } from "@getalby/sdk/nwc";

const CONN = process.env.NWC_CONNECTION_STRING?.trim();
if (!CONN) {
  console.error("Set NWC_CONNECTION_STRING in this terminal first (it is not printed).");
  process.exit(1);
}
const TARGETS = [
  { kind: "L402", name: "BitTuitive btc_intuitive", url: "https://api.bittuitive.ai/api/v1/l402/data/btc_intuitive" },
  { kind: "L402", name: "Lightning Faucet fortune", url: "https://lightningfaucet.com/api/l402/fortune" },
  { kind: "x402 lnbtc", name: "lightning-pi", url: "https://lightning-pi-matbalez.fly.dev/digits-of-pi?digits=3" },
];

const home = mkdtempSync(path.join(os.tmpdir(), "agentpay402-nwc-"));
async function connect(env) {
  const client = new Client({ name: "verify-nwc", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, X402_WALLET_MCP_HOME: home, WALLET_PROVIDER: "none", X402_NETWORK: "mainnet", ...env },
      stderr: "ignore",
    }),
  );
  return client;
}
const call = async (client, name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "{}";
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 300) };
  }
};
async function budget(conn) {
  const nwc = new NWCClient({ nostrWalletConnectUrl: conn, logger: { debug: () => {} } });
  try {
    const b = await nwc.getBudget();
    return "total_budget" in b ? { used_sats: b.used_budget / 1000, total_sats: b.total_budget / 1000, left_sats: (b.total_budget - b.used_budget) / 1000 } : "no budget reported";
  } catch (e) {
    return `get_budget not available (${String(e.message).replace(/nostr\+walletconnect:\/\/\S+|secret=\w+/gi, "[redacted]")})`;
  } finally {
    nwc.close();
  }
}

const summary = { started_at: new Date().toISOString(), purchases: [], limit_check: null, quota_check: null };
const client = await connect({ NWC_CONNECTION_STRING: CONN });
summary.wallet = (await call(client, "get_wallet_balance", {})).balances?.find((b) => b.chain?.startsWith("lnbtc:")) ?? null;
summary.budget_before = await budget(CONN);
for (const t of TARGETS) {
  const t0 = Date.now();
  const r = await call(client, "make_x402_request", { url: t.url });
  summary.purchases.push({
    ...t,
    seconds: (Date.now() - t0) / 1000,
    status: r.status,
    http_status: r.http_status,
    paid: r.paid,
    payment_hash: r.lightning?.payment_hash ?? null,
    fees_paid_sats: r.lightning?.fees_paid_sats ?? null,
    message: r.message,
    body_preview: typeof r.body === "string" ? r.body.slice(0, 120) : null,
    budget_after: await budget(CONN),
  });
}
await client.close();

// The per-call limit stops BitTuitive (5 sats) before the wallet is asked.
const limited = await connect({ NWC_CONNECTION_STRING: CONN, X402_PER_CALL_MAX_SATS: "3" });
const before = await budget(CONN);
const lr = await call(limited, "make_x402_request", { url: TARGETS[0].url });
summary.limit_check = { status: lr.status, blocked_reason: lr.blocked_reason, message: lr.message, budget_unchanged: JSON.stringify(before) === JSON.stringify(await budget(CONN)) };
await limited.close();

// A connection whose budget is used up: the wallet refuses, nothing is counted.
const tiny = process.env.NWC_CONNECTION_STRING_TINY?.trim();
if (tiny) {
  const q = await connect({ NWC_CONNECTION_STRING: tiny });
  const qr = await call(q, "make_x402_request", { url: TARGETS[0].url });
  summary.quota_check = { status: qr.status, blocked_reason: qr.blocked_reason, nwc_error: qr.nwc_error, message: qr.message };
  await q.close();
}
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
