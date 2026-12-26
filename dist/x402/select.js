import { chainInfo, isTestnet } from "../chains.js";
import { entryProblem, isNearIntents } from "./near-intents.js";
import { L402_SCHEME } from "./parse.js";
export const NVM_SCHEME = "nvm:erc4337";
/** sandbox-type keys pay testnets only, live-type keys mainnets only. */
function nvmEnvIsTestnet(env) {
    if (!env)
        return undefined;
    if (/sandbox/i.test(env))
        return true;
    if (/live/i.test(env))
        return false;
    return undefined;
}
/** Explains, for every entry in `accepts`, whether this client can pay it. */
export function evaluate(accepts, ctx) {
    return accepts.map((r) => {
        if (ctx.avoidNetworks?.includes(r.network)) {
            return { requirement: r, usable: false, reason: `this seller refused a payment on ${r.network} recently`, avoided: true, avoidedBy: "network" };
        }
        // An L402 challenge is paid like an exact Lightning option: it ranks with "exact".
        if (!ctx.priority.includes(r.scheme === L402_SCHEME ? "exact" : r.scheme)) {
            return { requirement: r, usable: false, reason: `scheme "${r.scheme}" is not in SCHEME_PRIORITY (${ctx.priority.join(",")})` };
        }
        if (r.scheme === NVM_SCHEME) {
            if (!ctx.nevermined)
                return { requirement: r, usable: false, reason: "NVM_API_KEY is not set" };
            if (!r.planId)
                return { requirement: r, usable: false, reason: "Nevermined requirement has no planId" };
            const wantTestnet = ctx.mode === "testnet";
            const keyTestnet = nvmEnvIsTestnet(ctx.neverminedEnv);
            if (keyTestnet !== wantTestnet) {
                return {
                    requirement: r,
                    usable: false,
                    reason: `NVM_API_KEY is a "${ctx.neverminedEnv ?? "unknown"}" key but config.json has network="${ctx.mode}" (testnet needs a sandbox: key, mainnet a live: key)`,
                };
            }
            const netTestnet = isTestnet(r.network);
            if (netTestnet !== undefined && netTestnet !== wantTestnet) {
                return { requirement: r, usable: false, reason: `network ${r.network} does not match config.json network="${ctx.mode}"` };
            }
            return { requirement: r, usable: true };
        }
        if (r.scheme === "exact" || r.scheme === L402_SCHEME) {
            const testnet = isTestnet(r.network);
            if (testnet === undefined) {
                return { requirement: r, usable: false, reason: `network ${r.network} is not supported` };
            }
            if (testnet !== (ctx.mode === "testnet")) {
                return {
                    requirement: r,
                    usable: false,
                    reason: `network ${r.network} is ${testnet ? "a testnet" : "mainnet"} but config.json has network="${ctx.mode}"`,
                };
            }
            if (!ctx.walletChains.includes(r.network)) {
                return { requirement: r, usable: false, reason: `the active wallet cannot sign on ${r.network}` };
            }
            const chain = chainInfo(r.network);
            if (r.priceMicros === undefined || !r.assetInfo) {
                return {
                    requirement: r,
                    usable: false,
                    reason: `asset ${r.asset} on ${chain?.name ?? r.network} is not supported: this server pays only ` +
                        `${chain?.assets.map((a) => a.tokenSymbol ?? a.symbol).join(", ") || "nothing"} on ${chain?.name ?? r.network}`,
                };
            }
            // Lightning only when the user asked to pay with it: its flow (pay in a wallet app, then paste the preimage) is
            // heavier than a single signature, so it is never picked on its own.
            if (chain?.family === "lightning" && ctx.asset?.toUpperCase() !== "BTC" && !ctx.lightningAuto) {
                return { requirement: r, usable: false, reason: "Lightning is used only when the user asks to pay with Lightning (asset BTC)" };
            }
            if (ctx.asset && r.assetInfo.symbol !== ctx.asset.toUpperCase()) {
                return { requirement: r, usable: false, reason: `the user asked to pay in ${ctx.asset.toUpperCase()}, and this option is ${r.assetInfo.symbol}` };
            }
            if (chain?.family === "evm") {
                // NEAR Intents: a transfer the user sends and pays gas for, so it is never picked on its own.
                if (isNearIntents(r)) {
                    if (!ctx.nearIntents)
                        return { requirement: r, usable: false, reason: "paying from Arbitrum through NEAR Intents is used only when the user asks to pay on Arbitrum (network arbitrum)" };
                    const problem = r.assetInfo.transfer === "near-intents" ? entryProblem(r.raw) : `NEAR Intents is paid only in USDC on Arbitrum`;
                    return problem ? { requirement: r, usable: false, reason: problem } : { requirement: r, usable: true };
                }
                // Circle Gateway: signed for Circle's own contract, against a balance deposited there, not for the token.
                if (r.extra?.name === "GatewayWalletBatched") {
                    return { requirement: r, usable: false, reason: "this option is paid from a Circle Gateway balance, which is not supported" };
                }
                const asked = typeof r.extra?.assetTransferMethod === "string" ? r.extra.assetTransferMethod : "eip3009";
                if (asked !== r.assetInfo.transfer) {
                    return {
                        requirement: r,
                        usable: false,
                        reason: `${r.assetInfo.tokenSymbol ?? r.assetInfo.symbol} on ${chain.name} is paid with ${r.assetInfo.transfer}, but the seller asks for ${asked}`,
                    };
                }
            }
            const feePayer = r.network.startsWith("solana:") && typeof r.extra?.feePayer === "string" ? r.extra.feePayer : undefined;
            const why = feePayer ? ctx.avoidFeePayers?.[feePayer] : undefined;
            if (feePayer && why) {
                return {
                    requirement: r,
                    usable: false,
                    reason: `its facilitator (fee payer ${feePayer}) refuses the transactions Phantom signs, because Phantom adds safety-check instructions that read the fee payer; it ${why}`,
                    avoided: true,
                    avoidedBy: "facilitator",
                    feePayer,
                };
            }
            return { requirement: r, usable: true };
        }
        return { requirement: r, usable: false, reason: `scheme "${r.scheme}" is not implemented` };
    });
}
/**
 * Picks the requirement to pay: the first usable scheme in priority order,
 * cheapest first within a scheme, then by preferNetworks, then by the seller's order.
 */
export function selectRequirement(accepts, ctx) {
    const usable = evaluate(accepts, ctx)
        .filter((c) => c.usable)
        .map((c) => c.requirement);
    usable.sort((a, b) => {
        const pa = ctx.priority.indexOf(a.scheme === L402_SCHEME ? "exact" : a.scheme);
        const pb = ctx.priority.indexOf(b.scheme === L402_SCHEME ? "exact" : b.scheme);
        if (pa !== pb)
            return pa - pb;
        // USDC before USDT / JPYC unless the user named the asset (then only that asset is usable).
        const aa = a.assetInfo && a.assetInfo.symbol !== "USDC" ? 1 : 0;
        const ab = b.assetInfo && b.assetInfo.symbol !== "USDC" ? 1 : 0;
        if (aa !== ab)
            return aa - ab;
        if (ctx.networkRank) {
            const na = ctx.networkRank(a);
            const nb = ctx.networkRank(b);
            if (na !== nb)
                return na - nb;
        }
        // Prices are compared only within one currency: no exchange rate is applied.
        const ca = a.priceMicros ?? 0n;
        const cb = b.priceMicros ?? 0n;
        if ((a.currency ?? "USD") === (b.currency ?? "USD") && ca !== cb)
            return ca < cb ? -1 : 1;
        const rank = (n) => {
            const i = ctx.preferNetworks?.indexOf(n) ?? -1;
            return i < 0 ? Number.MAX_SAFE_INTEGER : i;
        };
        const ra = rank(a.network);
        const rb = rank(b.network);
        return ra !== rb ? ra - rb : a.index - b.index;
    });
    return usable[0];
}
