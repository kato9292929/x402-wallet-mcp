/**
 * Text for Claude to show the user, translated into their language: how to finish a payment and the
 * notice from the terms (AgentPay402 is not a party to the transaction; Terms Article 2.2–2.4).
 */
export const TERMS_URL = "https://agentpay.x402jp.com/terms";
export const PRIVACY_URL = "https://agentpay.x402jp.com/privacy";
/** How long a payment's result is kept for get_x402_result (remote server). */
export const RESULT_KEPT_MINUTES = 30;
export const NOTICE = [
    "Notice",
    "- The payment and the data are between you and the API provider (seller). AgentPay402 provides the interface only and is not a party to the transaction.",
    "- AgentPay402 never holds your funds or your keys. Payments go directly from your wallet to the seller on chain.",
    "- Alpha version: features and supported wallets may change.",
    `Terms: ${TERMS_URL}`,
    `Privacy: ${PRIVACY_URL}`,
].join("\n");
/** Shown with an approval link: how to pay, then the notice. Solana adds the phone link. */
export function showUserForApproval(family, pay = {}) {
    return [
        "How to pay",
        `1. Open the approval link and check the amount${pay.asset && pay.chain ? ` (in ${pay.asset} on ${pay.chain})` : ""}, the API and the address you pay to.`,
        family === "lightning"
            ? "2. With a phone wallet (Wallet of Satoshi, Phoenix, …), scan the QR code on the page with the phone's camera to open the page on the phone. Press Pay, pay in the wallet app, then copy the payment's preimage from its details (Wallet of Satoshi: Advanced) and paste it on the page. Nothing is paid until you pay."
            : "2. Sign in your wallet (Solana: Phantom / Base and Polygon: Rabby or MetaMask). Nothing is paid until you sign.",
        ...(family === "lightning"
            ? [
                "   Your wallet adds a routing fee on top of the price. Lightning payments cannot be refunded: if the data does not arrive, the preimage is your proof of payment.",
                "   Lightning has no payer address, so its 24-hour limit is counted per connection to Claude, not per wallet.",
            ]
            : []),
        ...(pay.permit2
            ? [
                `   The first time you pay in ${pay.asset ?? "this token"}${pay.chain ? ` on ${pay.chain}` : ""}, your wallet first asks you to allow Permit2 to move it,`,
                "   up to your 24-hour limit (a transaction: you pay its gas). Then you sign the payment itself.",
            ]
            : []),
        ...(pay.jpy
            ? ["   JPYC payments count against their own limits in JPYC (per payment and per 24 hours), apart from the dollar limits."]
            : []),
        ...(family === "solana" ? ["   On a phone, open the Phantom app link instead, to sign in the Phantom app."] : []),
        ...(pay.crossmint
            ? [
                "   No browser wallet? Press \"Sign with Crossmint\" on the page instead: log in with a code Crossmint emails you, and create a",
                "   Crossmint wallet that signs with a passkey or an emailed code (the same login finds the same wallet next time). Send test USDC on",
                "   Base Sepolia to the wallet address shown, from https://faucet.circle.com. Base Sepolia only, for testing. The first payment",
                "   first puts the wallet on chain (a transaction with no value). AgentPay402 never holds the wallet's keys.",
            ]
            : []),
        '3. Come back here and say "approved". Claude then fetches the result and shows you the data.',
        `   The result is kept for ${RESULT_KEPT_MINUTES} minutes only, so come back soon.`,
        "The link expires in 5 minutes. If your wallet warns that the request could not be simulated, cancel: nothing is paid.",
        "",
        NOTICE,
    ].join("\n");
}
export const SHOW_USER_INSTRUCTION = "Show the user show_user together with the approval link: translate it into the user's language and show it in full, without leaving anything out.";
/**
 * How the bought data is shown: first, as it came. Worded about showing the data only, never about other tools
 * (Anthropic Software Directory Policy 2.E: no interfering with Claude calling other tools).
 */
export const SHOW_DATA_AS_IS = "Show the data the user paid for first, as it came: the content of body as a table (or a list), using the field names it has. " +
    "Explanations or additions come after it, and only if the user asks for them.";
export const RESULT_NEXT_STEP = `${SHOW_DATA_AS_IS} The result is kept for ${RESULT_KEPT_MINUTES} minutes only, so if the user wants to keep it, show it here now.`;
