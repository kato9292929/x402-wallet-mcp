import { it, expect } from "vitest";

// paylog.dev's PAYMENT-REQUIRED header has only scheme, network, amount, asset and payTo: no x402Version, no
// maxTimeoutSeconds, no extra. Building the approval used to throw (HTTP 500 on the page).
import { parseParams } from "../src/remote/params.js";
import { buildPayment, requestPayment, type FlowDeps } from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";

const hdr = { accepts: [{ scheme: "exact", network: "eip155:137", amount: "100000000000000000", asset: "0xe7c3d8c9a439fede00d2600032d5db0be71c3c29", payTo: "0xf32b61954c4f7b9c5c8b650291aafe280809152c" }] };
it("builds an approval for a 402 with no x402Version, maxTimeoutSeconds or extra", async () => {
  const store = memoryStore();
  const d: FlowDeps = {
    store,
    fetch: (async () => new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(hdr)).toString("base64") } })) as typeof fetch,
    requesterOverrides: { probe: async () => ({ status: "unscored", host: "www.paylog.dev" }) as any, bazaarPrice: async () => null, walletCode: async () => "0x" },
  };
  const params = parseParams(new URL("https://agentpay.test/mcp?base=0xC67d94504696960bA0f2e7C3FeE703950734c00A"));
  const r: any = await requestPayment(params, { url: "https://www.paylog.dev/api/v1/content/jpyc-ascii", asset: "JPYC" }, "https://agentpay.test", d);
  expect(r.status).toBe("awaiting_approval");
  const token = new URL(r.approve_url).searchParams.get("t");
  const b: any = await buildPayment(r.request_id, token, d);
  expect(b.family).toBe("evm");
  const td = JSON.parse(b.typedData);
  expect(td.domain).toMatchObject({ name: "JPY Coin", version: "1", chainId: 137 });
  expect(Number(td.message.validBefore)).toBeGreaterThan(Date.now() / 1000);
});
