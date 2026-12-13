const JPYC_POLYGON = {
    scheme: "exact",
    network: "eip155:137",
    asset: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29",
    payTo: "0xb04c275C85ddb34CdF1A6f48A4A749f969377a6e",
    maxTimeoutSeconds: 300,
    extra: { name: "JPY Coin", version: "1", assetTransferMethod: "eip3009" },
};
const jpyc = (whole) => ({ ...JPYC_POLYGON, amount: (BigInt(whole) * 10n ** 18n).toString() });
/**
 * L402 sellers (Lightning, not x402) that the Bazaar does not list: the services of the L402 purchase record Lightning
 * Enable's developer published (writ.lightningenable.com/companion, audited 2026-11-28) whose input could be checked.
 * The price is the one each seller asked on 2026-12-13, in sats; the 402 the seller returns is what is paid. Left out:
 * l402-rails (its endpoint is not published), the air-quality API (its location input is not documented, and a
 * request without it is charged and refused), LightningProx and Sats4AI (their request bodies were not checked).
 */
function l402(resource, serviceName, description, sats, method = "GET", query) {
    return {
        resource,
        serviceName,
        description: `${description} Paid over Lightning (L402, ${sats} sat${sats === 1 ? "" : "s"}).`,
        x402Version: 2,
        accepts: [
            {
                // Written as an lnbtc option only so that the search can match it on Lightning within the sats limit; the
                // seller's own L402 challenge is read again before a link is made.
                scheme: "exact",
                network: "lnbtc:000000000019d6689c085ae165831e93",
                asset: "BTC",
                amount: String(sats * 1000),
                payTo: "",
                maxTimeoutSeconds: 300,
                extra: { assetTransferMethod: "bolt11", paymentFlow: "upfront", protocol: "l402" },
            },
        ],
        extensions: {
            bazaar: {
                info: { input: { type: "http", method, queryParams: query ? { [query.name]: query.example } : {} } },
                ...(query
                    ? {
                        schema: {
                            properties: {
                                input: { properties: { queryParams: { properties: { [query.name]: { type: "string", description: query.description } }, required: [query.name] } } },
                            },
                        },
                    }
                    : {}),
            },
        },
    };
}
const ORACLE = "Agent Oracle (getfreequote.org)";
const gpu = (id, name, more) => l402(`https://oracle.getfreequote.org/v1/trends/compute_gpu_${id}_1x`, ORACLE, `Live NVIDIA ${name} GPU price per hour (cloud GPU rental, $/hr) trends: ${more}`, 1);
export const L402_RESOURCES = [
    l402("https://oracle.getfreequote.org/v1/cheapest/compute_gpu_a100_1x", ORACLE, "Cheapest NVIDIA A100 80GB GPU price per hour now: the single cheapest active cloud provider offering an A100 GPU, its hourly price ($/hr), availability and confidence score.", 1),
    gpu("h100", "H100", "spot and on-demand $/hr, provider spread %, availability and 7-day volatility across Vast.ai, RunPod and Akash."),
    gpu("h200", "H200", "$/hr, provider spread % and volatility across Vast.ai, RunPod and Akash."),
    gpu("b200", "B200 Blackwell", "$/hr, spread % and availability across cloud GPU providers."),
    gpu("rtx4090", "RTX 4090", "spot and community $/hr across Vast.ai, RunPod and Akash."),
    gpu("rtx5090", "RTX 5090", "spot and community $/hr across Vast.ai, RunPod and Akash."),
    l402("https://oracle.getfreequote.org/v1/trends/inference_deepseek_r1_prompt", ORACLE, "LLM token price trends: live price per 1M prompt / completion tokens and volatility for DeepSeek R1 and other frontier models.", 1),
    l402("https://api.bittuitive.ai/api/v1/data/btc_intuitive", "BitTuitive", "Bitcoin price now (BTC/USD, BTC/EUR) checked across independent sources, with 24h change and a data quality score (BitScore).", 5),
    l402("https://llmops-search.fly.dev/search", "LLMOps.Pro web search", "Web search results (titles, URLs, snippets) for a query, as JSON.", 50, "GET", {
        name: "q",
        description: "What to search the web for",
        example: "L402",
    }),
];
export const OWN_RESOURCES = [
    // Not ours: a Lightning (x402 lnbtc) seller that the Bazaar does not list (github.com/matbalez/lightning-pi).
    {
        resource: "https://lightning-pi-matbalez.fly.dev/digits-of-pi",
        serviceName: "Lightning pi",
        description: "Pi rounded to the requested number of decimal places (digits 0 to 10,000). Paid in bitcoin over Lightning (100 sats).",
        x402Version: 2,
        accepts: [
            {
                scheme: "exact",
                network: "lnbtc:000000000019d6689c085ae165831e93",
                asset: "BTC",
                amount: "100000",
                payTo: "03e1cf6158fac6857a33e66a7840b30b41755d419e8513e57963cc7ff9002ef9d4",
                maxTimeoutSeconds: 300,
                extra: { assetTransferMethod: "bolt11", paymentFlow: "upfront" },
            },
        ],
        extensions: {
            bazaar: {
                info: { input: { type: "http", method: "GET", queryParams: { digits: "100" } } },
                schema: {
                    properties: {
                        input: {
                            properties: {
                                queryParams: {
                                    properties: { digits: { type: "string", description: "Decimal places of pi, 0 to 10000" } },
                                    required: ["digits"],
                                },
                            },
                        },
                    },
                },
            },
        },
    },
    {
        resource: "https://jpyc.x402jp.com/jin/series",
        serviceName: "JIN Japan food inflation index (JPYC)",
        description: "JIN daily food price index series for Japan (inflation nowcast; excl/incl promo, matched SKU count). Full history, " +
            "or from / to dates. Single-store observation, not official CPI. Paid in JPYC on Polygon.",
        x402Version: 2,
        accepts: [jpyc(2)],
        extensions: {
            bazaar: {
                info: { input: { type: "http", method: "GET", queryParams: {} } },
                schema: {
                    properties: {
                        input: {
                            properties: {
                                queryParams: {
                                    properties: {
                                        from: { type: "string", description: "First date to include (YYYY-MM-DD), optional" },
                                        to: { type: "string", description: "Last date to include (YYYY-MM-DD), optional" },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
    },
    {
        resource: "https://jpyc.x402jp.com/jin/movers",
        serviceName: "JIN Japan food price movers (JPYC)",
        description: "JIN daily movers: Japanese food items (SKUs) with the largest price change vs the base date, with promo tags. " +
            "Inflation nowcast data, not a forecast. Paid in JPYC on Polygon.",
        x402Version: 2,
        accepts: [jpyc(3)],
        extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: {} } } } },
    },
    {
        resource: "https://jpyc.x402jp.com/osd/catalyst/{ticker}",
        serviceName: "Onchain Stock Data: Japanese stock catalyst (JPYC)",
        description: "One Japanese listed company's catalyst (dated due date, success / fail conditions, source) plus latest disclosed " +
            "financials, by TSE securities code (ticker). Paid in JPYC on Polygon.",
        x402Version: 2,
        accepts: [jpyc(1)],
        extensions: {
            bazaar: {
                info: { input: { type: "http", method: "GET", queryParams: {}, pathParams: { ticker: "6339" } } },
                schema: {
                    properties: {
                        input: {
                            properties: {
                                pathParams: { properties: { ticker: { type: "string", description: "TSE securities code, e.g. 6339" } } },
                            },
                        },
                    },
                },
            },
        },
    },
];
