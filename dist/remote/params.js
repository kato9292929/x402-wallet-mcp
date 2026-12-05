import { createHash, timingSafeEqual } from "node:crypto";
import { address as solAddress } from "@solana/kit";
import { getAddress, isAddress } from "viem";
import { parseUsdToMicros } from "../chains.js";
import { DEFAULT_CONFIG } from "../config.js";
/** Whether `given` is the owner's Lightning secret (constant time; no configured secret: never). */
export function isOwnerSecret(given, secret = process.env.AGENTPAY_OWNER_LIGHTNING) {
    if (!given || !secret || secret.length < 32)
        return false;
    const h = (s) => createHash("sha256").update(s).digest();
    return timingSafeEqual(h(given.trim()), h(secret));
}
export class ParamError extends Error {
}
function lowerOnly(v, def, name) {
    if (v === null || v.trim() === "")
        return def;
    let micros;
    try {
        micros = parseUsdToMicros(v.trim());
    }
    catch {
        throw new ParamError(`"${name}" must be an amount like ${name.endsWith("_jpy") || name.endsWith("_sats") ? "10" : "0.05"}.`);
    }
    if (micros <= 0n)
        throw new ParamError(`"${name}" must be more than 0.`);
    return micros < parseUsdToMicros(def) ? v.trim() : def;
}
export function parseParams(url) {
    const q = url.searchParams;
    const out = {
        network: "mainnet",
        perCallMaxUsd: lowerOnly(q.get("max"), DEFAULT_CONFIG.perCallMaxUsd, "max"),
        dailyMaxUsd: lowerOnly(q.get("daily"), DEFAULT_CONFIG.perSessionMaxUsd, "daily"),
        perCallMaxJpy: lowerOnly(q.get("max_jpy"), DEFAULT_CONFIG.perCallMaxJpy, "max_jpy"),
        dailyMaxJpy: lowerOnly(q.get("daily_jpy"), DEFAULT_CONFIG.perSessionMaxJpy, "daily_jpy"),
        perCallMaxSats: lowerOnly(q.get("max_sats"), DEFAULT_CONFIG.perCallMaxSats, "max_sats"),
        perCallMaxFeeSats: lowerOnly(q.get("max_fee_sats"), DEFAULT_CONFIG.perCallMaxFeeSats, "max_fee_sats"),
        dailyMaxSats: lowerOnly(q.get("daily_sats"), DEFAULT_CONFIG.perSessionMaxSats, "daily_sats"),
        ...(q.get("lightning") === "test" ? { lightning: true } : {}),
        ...(isOwnerSecret(q.get("owner")) ? { ownerLightning: true } : {}),
    };
    const network = q.get("network")?.trim();
    if (network) {
        if (network !== "mainnet" && network !== "testnet")
            throw new ParamError('"network" must be mainnet or testnet.');
        out.network = network;
    }
    const sol = q.get("solana")?.trim();
    if (sol) {
        try {
            out.solana = solAddress(sol);
        }
        catch {
            throw new ParamError('"solana" is not a valid Solana address.');
        }
    }
    const base = q.get("base")?.trim();
    if (base) {
        if (!isAddress(base))
            throw new ParamError('"base" is not a valid EVM address.');
        out.base = getAddress(base);
    }
    return out;
}
/** The spend settings the shared checks read: the URL's limits on top of the defaults. */
export function configFor(p) {
    return {
        ...DEFAULT_CONFIG,
        network: p.network,
        perCallMaxUsd: p.perCallMaxUsd,
        perSessionMaxUsd: p.dailyMaxUsd,
        // Records from before JPY limits existed have none: the defaults apply.
        perCallMaxJpy: p.perCallMaxJpy ?? DEFAULT_CONFIG.perCallMaxJpy,
        perSessionMaxJpy: p.dailyMaxJpy ?? DEFAULT_CONFIG.perSessionMaxJpy,
        perCallMaxSats: p.perCallMaxSats ?? DEFAULT_CONFIG.perCallMaxSats,
        perCallMaxFeeSats: p.perCallMaxFeeSats ?? DEFAULT_CONFIG.perCallMaxFeeSats,
        perSessionMaxSats: p.dailyMaxSats ?? DEFAULT_CONFIG.perSessionMaxSats,
    };
}
/** Rebuilds the query string, so a stored request can be checked again with the same settings. */
export function paramsQuery(p) {
    const q = new URLSearchParams();
    if (p.solana)
        q.set("solana", p.solana);
    if (p.base)
        q.set("base", p.base);
    q.set("network", p.network);
    q.set("max", p.perCallMaxUsd);
    q.set("daily", p.dailyMaxUsd);
    if (p.perCallMaxJpy)
        q.set("max_jpy", p.perCallMaxJpy);
    if (p.dailyMaxJpy)
        q.set("daily_jpy", p.dailyMaxJpy);
    if (p.perCallMaxSats)
        q.set("max_sats", p.perCallMaxSats);
    if (p.perCallMaxFeeSats)
        q.set("max_fee_sats", p.perCallMaxFeeSats);
    if (p.dailyMaxSats)
        q.set("daily_sats", p.dailyMaxSats);
    if (p.lightning)
        q.set("lightning", "test");
    return q.toString();
}
