const JPYC_POLYGON = {
    scheme: "exact",
    network: "eip155:137",
    asset: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29",
    payTo: "0xb04c275C85ddb34CdF1A6f48A4A749f969377a6e",
    maxTimeoutSeconds: 300,
    extra: { name: "JPY Coin", version: "1", assetTransferMethod: "eip3009" },
};
const jpyc = (whole) => ({ ...JPYC_POLYGON, amount: (BigInt(whole) * 10n ** 18n).toString() });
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
