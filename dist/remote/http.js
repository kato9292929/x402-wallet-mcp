import { createMcpHandler, getPublicOrigin } from "mcp-handler";
import { z } from "zod";
import { VERSION } from "../server.js";
import { registerReadOnlyTools, requestShape, ResultError, run } from "../tools.js";
import { resultView } from "./result-view.js";
import { PaymentError } from "../x402/request.js";
import { BASE } from "../chains.js";
import { messagePage, approvalPage } from "./page.js";
import { walletPage } from "./wallet-page.js";
import { crossmintFor, jwks, loginWithPasskey, passkeyChallenge, PasskeyError, registerPasskey } from "./crossmint.js";
import { REMOTE_INSTRUCTIONS } from "../instructions.js";
import { clientNameOf, clientCountKey, clientNamesKey, clientOf, countClientName, isInitialize, newSessionId, legacyStatKey, rateLimitedResult, statKey, takeCall, takeSession } from "./limits.js";
import { ParamError, parseParams } from "./params.js";
import { FlowError, buildPayment, buyData, getResult, pageRecord, rejectPayment, requesterFor, requestPayment, signAndPay, submitPreimage, } from "./payments.js";
import { getStore } from "./store.js";
import { AddressWallet } from "./wallet.js";
/**
 * Web-standard handlers for the remote server, mounted by the Next.js route files in app/:
 *   /api/mcp                       MCP (Streamable HTTP)
 *   /approve/<id>?t=<token>        approval page
 *   /api/approve/<id>/<action>     build | sign | reject (called by the page)
 *   /wallet                        the user's Crossmint wallet: balance, and sending it elsewhere
 *   /api/wallet/<action>           passkey-challenge | passkey-login (called by that page)
 */
/** A purchase's result as shown: the formatted data only for a delivered one (the record in structuredContent). */
function viewOf(out) {
    if (out.isError)
        return out;
    try {
        return resultView(JSON.parse(out.content[0].text));
    }
    catch {
        return out;
    }
}
async function deps() {
    return { store: await getStore() };
}
/** Tools that fetch a seller's 402: limited per caller, so a flood of calls does not reach sellers. */
const RATE_LIMITED_TOOLS = new Set(["request_x402_payment", "buy_data", "check_payment_requirements", "check_seller"]);
async function registerTools(server, params, origin, d) {
    const register = (name, config, cb) => server.registerTool(name, config, RATE_LIMITED_TOOLS.has(name) && d.client
        ? async (args) => {
            await d.store.incr(statKey(Date.now(), d.client.session ?? "none", d.client.anthropic), 1, 3 * 86400).catch(() => 0);
            const r = await takeCall(d.store, d.client);
            if (!r.ok)
                return run(async () => { throw new ResultError(rateLimitedResult(r)); });
            return cb(args);
        }
        : cb);
    // Read-only tools: the same as the local server's, with this owner's settings.
    registerReadOnlyTools(register, { provider: new AddressWallet(params), requester: await requesterFor(params, d), payTool: "request_x402_payment" });
    register("request_x402_payment", {
        title: "Request an x402 payment (approval link)",
        description: "Use to buy one response from a paid API once the endpoint is known (to go from a description of the data to a link in one call, use " +
            "buy_data). Starts a payment for the x402 API and returns an approval link. Nothing is paid until the user opens the link and signs in " +
            "their own wallet (Phantom on Solana, Rabby / MetaMask on Base, Polygon, Kaia and Avalanche). It pays USDC (Base, Solana, Polygon, Avalanche), USDT (Solana, Polygon), " +
            "JPYC (Polygon, Kaia, Avalanche) and, only when the user asks to pay with Lightning (asset BTC), BTC over Lightning (L402, or x402 lnbtc; the user pays the invoice in a wallet app and pastes its preimage). First it runs every pre-payment check: the owner's per-payment and 24-hour limits (USD assets and JPYC are counted " +
            "apart, JPYC in JPYC), the seller's Seller Probe record, required input, the Bazaar price, networks the seller refused recently, a Solana " +
            "facilitator known to refuse Phantom-signed transactions (facilitator_incompatible) and whether the seller's Solana address can " +
            "receive the token (payto_account_missing); if one fails it returns status `blocked` with the reason, a `detail` to explain to the " +
            "user (what happened, whose side, what to do next) and no link. When the checks pass it returns approve_url, payment.chain and " +
            "payment.sign_with (the wallet to sign in), phantom_app_url for Solana (to approve on a phone in the Phantom app), request_id, " +
            "expires_at (5 minutes), and show_user (English) and show_user_ja (Japanese): the complete text for the user, with the approval link in " +
            "it (how to pay, that the result is kept 30 minutes, and the notice with the terms link), to show exactly as written. " +
            "Any connection pays on Solana, Base, Polygon, Kaia and Avalanche. Show the user the text in their language as written, then call get_x402_result with request_id " +
            "after the user says they approved. This tool moves no money itself: the payment happens only when the user signs the approval link in their own wallet.",
        inputSchema: {
            ...requestShape,
            allow_incompatible_facilitator: z
                .boolean()
                .optional()
                .describe("Default false. true pays even through a Solana facilitator known to refuse Phantom-signed transactions (for testing it)."),
            network: z
                .enum(["base", "solana", "polygon", "kaia", "avalanche", "arbitrum", "lightning"])
                .optional()
                .describe("Pay on this network only. Omit to let AgentPay402 pick the network the payment is known to go through. arbitrum: only when the user asks to pay on Arbitrum " +
                "and gives the API's URL; the seller must offer it through NEAR Intents (the user sends USDC on Arbitrum, the seller receives it on another chain)"),
            asset: z
                .enum(["USDC", "USDT", "JPYC", "BTC"])
                .optional()
                .describe("Pay in this asset only, when the user asks for it (e.g. \"pay in JPYC\", \"pay with Lightning\" = BTC). Omit for USDC first; USDT, JPYC or BTC is used without it only when the seller takes nothing else"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async ({ allow_incompatible_facilitator, network, asset, ...args }) => run(async () => {
        const input = {
            ...args,
            ...(allow_incompatible_facilitator ? { allowIncompatibleFacilitator: true } : {}),
            ...(network ? { network } : {}),
            ...(asset ? { asset } : {}),
        };
        const r = await requestPayment(params, input, origin, d);
        if (r?.status === "blocked")
            throw new ResultError(r);
        return r;
    }));
    register("buy_data", {
        title: "Buy data from a paid API (approval link)",
        description: "Use when the user wants data from a paid API and names the provider or the kind of data (e.g. \"nansen smart money netflow\", " +
            "\"btc price\", \"sec filings aapl\", \"japan food inflation index\"). Pass the input from the user's request in body / query_params / " +
            "path_params (the token, ticker, address, chain or period they named). When the user asks to pay in JPYC or USDT, set asset. In one call it searches the Bazaar, the catalogs x402jp.com's products publish and, when the user asks for Lightning, the L402 sellers it knows (each candidate says its source), picks the best-matching endpoint this connection can pay within the " +
            "per-payment limit (and max_price_usd), skipping sellers whose latest Seller Probe purchase failed or was refused, runs every " +
            "pre-payment check of request_x402_payment and returns the same approval link and show_user, with which endpoint was chosen, its " +
            "price and the input used (chosen). If the endpoint requires input the request does not give, it prepares nothing and returns " +
            "status `confirm_input` with the fields needed and the API's example values as suggestions: fill them from the user's words or ask " +
            "the user, then call again (use_example: true only if the user accepts the example values; then show_user starts with those " +
            "conditions). When several endpoints cannot be told apart it returns status `choose` with the top three candidates: pick one and call " +
            "request_x402_payment. This tool moves no money: it only creates an approval link, and the payment happens when the user signs it " +
            "in their own wallet.",
        inputSchema: {
            query: z
                .string()
                .min(2)
                .describe('Short English keywords for the data: the provider and/or kind of data, e.g. "nansen smart money netflow", "btc price"'),
            method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().describe("HTTP method, if the user or the API documentation says"),
            body: z
                .union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
                .optional()
                .describe("Request body built from the user's request (e.g. the token or address they asked about). Omit to use the Bazaar's example"),
            query_params: z.record(z.string(), z.string()).optional().describe('Query parameters from the user\'s request, e.g. {"ticker": "AAPL"}'),
            path_params: z
                .record(z.string(), z.string())
                .optional()
                .describe('Values for path parameters of the endpoint, e.g. {"ticker": "6339"} for /osd/catalyst/{ticker}'),
            max_price_usd: z.string().optional().describe('Highest price per request to consider, e.g. "0.02" (never above the owner\'s limit)'),
            network: z
                .enum(["base", "solana", "polygon", "kaia", "avalanche", "lightning"])
                .optional()
                .describe("Pay on this network only. Omit to let AgentPay402 pick the network the payment is known to go through"),
            asset: z
                .enum(["USDC", "USDT", "JPYC", "BTC"])
                .optional()
                .describe("Pay in this asset only, when the user asks for it (e.g. \"pay in JPYC\", \"pay with Lightning\" = BTC). Omit for USDC first; USDT, JPYC or BTC is used without it only when the seller takes nothing else"),
            use_example: z
                .boolean()
                .optional()
                .describe("Default false. true fills required input the user did not give with the API's example values; only when the user agreed to them"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async (args) => run(async () => {
        const r = await buyData(params, args, origin, d);
        if (r?.status === "blocked")
            throw new ResultError(r);
        return r;
    }));
    register("submit_lightning_preimage", {
        title: "Submit a Lightning payment's preimage",
        description: "Use only for a Lightning payment (asset BTC) when the user paid the invoice in a wallet app and gives you the payment's preimage " +
            "(64 hex characters from the payment's details in their wallet) instead of pasting it on the approval page. It checks that the " +
            "preimage hashes to an invoice issued for this request, sends it to the seller once and returns the result like get_x402_result. " +
            "It never pays: the user already paid in their wallet.",
        inputSchema: {
            request_id: z.string().describe("request_id of the Lightning payment"),
            preimage: z.string().describe("The payment's preimage, 64 hex characters"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async ({ request_id, preimage }) => viewOf(await run(() => submitPreimage(request_id, preimage, d))));
    register("get_x402_result", {
        title: "Get x402 payment result",
        description: "Returns the outcome of a payment started with request_x402_payment: awaiting_approval, processing, or the final result " +
            "(fulfilled, not_delivered, recovered_by_retry, blocked, rejected_by_seller, no_response) with the API response body, the transaction found on chain " +
            "and the Delivery Receipt check; expired if the link was never approved. When the seller never answered a sent payment, it settles the " +
            "outcome from the chain: not_delivered if the transfer landed, no_response if it did not and can no longer land (nothing paid), " +
            "otherwise processing. Call it after the user says they approved. A request id is never paid twice, so calling this again is safe. " +
            "It never pays.",
        inputSchema: { request_id: z.string().describe("request_id returned by request_x402_payment") },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, async ({ request_id }) => viewOf(await run(() => getResult(request_id, d))));
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
export async function handleMcp(req) {
    let params;
    try {
        params = parseParams(new URL(req.url));
    }
    catch (err) {
        if (err instanceof ParamError)
            return json({ error: err.message }, 400);
        throw err;
    }
    const d = { ...(await deps()), client: clientOf(req) };
    const origin = getPublicOrigin(req);
    const handler = createMcpHandler((server) => registerTools(server, params, origin, d), {
        serverInfo: { name: "agentpay402", version: VERSION },
        instructions: REMOTE_INSTRUCTIONS,
    });
    // Issue a signed MCP session id at initialize (the server keeps no session state): clients send it back on
    // every request, so limits can be counted per connection rather than per IP, which many Claude.ai users
    // share. Ids are limited per IP; over that, no id is issued and the caller is counted by IP.
    const body = req.method === "POST" ? await req.clone().text() : "";
    const init = req.method === "POST" && isInitialize(body);
    const clientName = init ? clientNameOf(body) : null;
    if (init)
        await countClientName(d.store, clientName).catch(() => { });
    const issue = init && !d.client.bySession && (await takeSession(d.store, d.client));
    const res = await handler(req);
    if (!issue || !res.ok)
        return res;
    const headers = new Headers(res.headers);
    headers.set("mcp-session-id", newSessionId(clientName));
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
const htmlHeaders = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
};
export async function handleApprovePage(req, id) {
    const url = new URL(req.url);
    try {
        const rec = await pageRecord(id, url.searchParams.get("t"), await deps());
        return new Response(approvalPage(rec, getPublicOrigin(req)), { headers: htmlHeaders });
    }
    catch (err) {
        if (err instanceof FlowError)
            return new Response(messagePage("This link cannot be used", err.message), { status: err.status, headers: htmlHeaders });
        throw err;
    }
}
export async function handleApproveAction(req, id, action) {
    let body;
    try {
        body = await req.json();
    }
    catch {
        return json({ error: "bad request" }, 400);
    }
    const d = await deps();
    try {
        if (action === "build")
            return json(await buildPayment(id, body.t ?? null, d, body.payer));
        if (action === "sign") {
            return json(await signAndPay(id, body.t ?? null, String(body.signature ?? ""), d, typeof body.signedTx === "string" ? body.signedTx : undefined, typeof body.setupTx === "string" ? body.setupTx : undefined));
        }
        if (action === "reject")
            return json(await rejectPayment(id, body.t ?? null, d));
        if (action.startsWith("passkey-")) {
            // Crossmint login with a passkey (own JWT): only from a live approval link whose payment offers it.
            const rec = await pageRecord(id, body.t ?? null, d);
            const cm = crossmintFor(rec.network);
            if (!cm || cm.auth !== "passkey")
                return json({ error: "Crossmint passkey login is not offered for this payment." }, 404);
            if (action === "passkey-challenge")
                return json(await passkeyChallenge(d.store, id));
            if (action === "passkey-register")
                return json(await registerPasskey(d.store, cm.env, body.passkey ?? {}));
            if (action === "passkey-login")
                return json(await loginWithPasskey(d.store, cm.env, id, getPublicOrigin(req), body.passkey ?? {}));
        }
        return json({ error: "unknown action" }, 404);
    }
    catch (err) {
        if (err instanceof FlowError)
            return json({ error: err.message }, err.status);
        if (err instanceof PasskeyError)
            return json({ error: err.message }, err.status);
        if (err instanceof PaymentError)
            return json({ error: err.message }, 502);
        console.error("[agentpay402]", err);
        return json({ error: "Something went wrong." }, 500);
    }
}
/** The wallet page: opens the user's own Crossmint wallet with its passkey. It holds nothing and takes no input. */
export async function handleWalletPage() {
    const cm = crossmintFor(BASE);
    if (!cm)
        return new Response(messagePage("Not available", "Crossmint wallets are not set up on this server."), { status: 404, headers: htmlHeaders });
    return new Response(walletPage(cm), { headers: htmlHeaders });
}
/** What a login challenge asked from the wallet page is bound to, in place of an approval link's id. */
const WALLET_PAGE = "wallet-page";
/** The wallet page's passkey login. The transfer itself goes from the browser to Crossmint, signed by the passkey. */
export async function handleWalletAction(req, action) {
    let body;
    try {
        body = (await req.json()) ?? {};
    }
    catch {
        return json({ error: "bad request" }, 400);
    }
    const cm = crossmintFor(BASE);
    if (!cm || cm.auth !== "passkey")
        return json({ error: "Crossmint wallets are not set up on this server." }, 404);
    const { store } = await deps();
    try {
        // No approval link stands in front of this page, so calls are limited per IP address.
        const rate = await takeCall(store, clientOf(req));
        if (!rate.ok)
            return json({ error: `Too many tries. Wait ${Math.ceil(rate.retryAfterS / 60)} minutes, then try again.` }, 429);
        if (action === "passkey-challenge")
            return json(await passkeyChallenge(store, WALLET_PAGE));
        if (action === "passkey-login")
            return json(await loginWithPasskey(store, cm.env, WALLET_PAGE, getPublicOrigin(req), body.passkey ?? {}));
        return json({ error: "unknown action" }, 404);
    }
    catch (err) {
        if (err instanceof PasskeyError)
            return json({ error: err.message }, err.status);
        console.error("[agentpay402]", err);
        return json({ error: "Something went wrong." }, 500);
    }
}
/** The public key Crossmint checks AgentPay402's login JWT with (Bring Your Own Auth, custom JWT). */
export async function handleJwks() {
    return new Response(JSON.stringify(jwks()), { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } });
}
/**
 * Share of today's and yesterday's seller-reaching tool calls by the session id they came with: one this
 * server signed (valid), one it did not sign (invalid, e.g. issued before ids were signed) or none, for calls
 * from Anthropic's published ranges (Claude.ai and other Anthropic clients) and from other IPs, shown as
 * percentages; and the number of MCP initialize requests by the clientInfo.name the app sent. No ids or IPs.
 */
export async function handleSessionStats() {
    const d = await deps();
    const day = 86400_000;
    const n = async (k) => Number((await d.store.get(k)) ?? 0);
    const pct = (a, total) => (total ? Math.round((a / total) * 100) : null);
    const out = [];
    for (const t of [Date.now(), Date.now() - day]) {
        const split = async (anthropic) => {
            const [valid, invalid, none] = await Promise.all(["valid", "invalid", "none"].map((s) => n(statKey(t, s, anthropic))));
            const total = valid + invalid + none;
            return { valid, invalid, none, total, out: { valid_pct: pct(valid, total), invalid_pct: pct(invalid, total), none_pct: pct(none, total) } };
        };
        const [a, o] = await Promise.all([split(true), split(false)]);
        const [lw, ln] = await Promise.all([n(legacyStatKey(t, true)), n(legacyStatKey(t, false))]);
        const withS = a.valid + o.valid + lw;
        const names = (await d.store.get(clientNamesKey(t))) ?? [];
        const clients = Object.fromEntries(await Promise.all(names.map(async (nm) => [nm, await n(clientCountKey(t, nm))])));
        out.push({
            date: new Date(t).toISOString().slice(0, 10),
            initialize_by_client_name: clients,
            with_session_pct: pct(withS, a.total + o.total + lw + ln),
            from_anthropic: a.out,
            from_other_ips: o.out,
        });
    }
    return json({ days: out });
}
