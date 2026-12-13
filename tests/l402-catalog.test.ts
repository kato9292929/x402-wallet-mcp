import { describe, expect, it } from "vitest";
import { findCandidates } from "../src/buy.js";
import { LNBTC } from "../src/chains.js";

const caps = { USD: 200_000n, JPY: 0n, SAT: 150_000_000n };
// The Bazaar and our catalogs answer nothing: only the L402 sellers in own.ts can match.
const empty = (async () => new Response(JSON.stringify({ items: [], endpoints: [], paths: {} }), { status: 200 })) as typeof fetch;

describe("buy_data: L402 sellers", () => {
  it("finds Agent Oracle's A100 price by its words when Lightning is asked for", async () => {
    const c = await findCandidates({ query: "Agent OracleのA100 GPUの最安時間単価", asset: "BTC" }, [LNBTC], caps, empty);
    expect(c[0]).toMatchObject({ source: "l402", item: { resource: "https://oracle.getfreequote.org/v1/cheapest/compute_gpu_a100_1x" } });
    expect(c[0].score).toBeGreaterThan(c[1].score);
  });

  it("does not offer them unless the user asked to pay with Lightning", async () => {
    const c = await findCandidates({ query: "Agent Oracle A100 GPU cheapest hour price" }, [LNBTC], caps, empty);
    expect(c.filter((x) => x.source === "l402")).toEqual([]);
  });

  it("does not match them by the payment words alone", async () => {
    const c = await findCandidates({ query: "ビットコインの価格をLightningで", asset: "BTC" }, [LNBTC], caps, empty);
    expect(c.map((x) => x.item.resource)).toEqual(["https://api.bittuitive.ai/api/v1/data/btc_intuitive"]);
  });
});
