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
        '3. Come back here and say "approved". Claude then fetches the result and shows you the data.',
        `   The result is kept for ${RESULT_KEPT_MINUTES} minutes only, so come back soon.`,
        "The link expires in 5 minutes. If your wallet warns that the request could not be simulated, cancel: nothing is paid.",
        "",
        NOTICE,
    ].join("\n");
}
/** Shown with find_stores results: AgentPay402 only points to the store's checkout page. */
export const STORE_NOTICE = [
    "Notice",
    "- AgentPay402 only shows stores and links to their checkout pages. It does not pay: you pay on the store's own checkout page, from your own wallet.",
    "- The purchase, delivery and returns are between you and the store. AgentPay402 is not a party to them.",
    "- AgentPay402 never holds your funds, your keys or your personal details: you enter your address and other details on the store's page.",
    "- A payment method is listed only after a test purchase was paid with it (date shown). The store may change what it accepts.",
    "- Alpha version: features may change.",
    `Terms: ${TERMS_URL}`,
    `Privacy: ${PRIVACY_URL}`,
].join("\n");
export const SHOW_USER_INSTRUCTION = "Show the user show_user together with the approval link: translate it into the user's language and show it in full, without leaving anything out.";
export const RESULT_NEXT_STEP = `Show the user the content of body. The result is kept for ${RESULT_KEPT_MINUTES} minutes only, so if the user wants to keep it, show it here now.`;
