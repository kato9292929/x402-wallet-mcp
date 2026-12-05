import { createHash, timingSafeEqual } from "node:crypto";
import { address as solAddress } from "@solana/kit";
import { getAddress, isAddress } from "viem";
import { parseUsdToMicros, type NetworkMode } from "../chains.js";
import { DEFAULT_CONFIG, type SpendConfig } from "../config.js";

/**
 * Settings carried by the connection URL. All are optional: the plain URL (/mcp) pays on Solana
 * mainnet with the wallet the user picks on the approval page. Optional:
 *   ?solana=<Phantom address>&base=<Rabby / MetaMask address>&network=testnet&max=0.05&daily=0.50&max_jpy=10&daily_jpy=100
 * The server holds no keys. `max` (per payment) and `daily` (24-hour total per address) are the limits for USD
 * assets (USDC, USDT); `max_jpy` and `daily_jpy` the same for JPY assets (JPYC), counted apart with no exchange
 * rate. All of them can only lower the defaults, never raise them. No tool can change any of this.
 * `base` is the EVM address: it pays on Base, Polygon and Kaia.
 */
export interface RemoteParams {
  solana?: string;
  base?: `0x${string}`;
  network: NetworkMode;
  perCallMaxUsd: string;
  dailyMaxUsd: string;
  perCallMaxJpy: string;
  dailyMaxJpy: string;
  perCallMaxSats?: string;
  perCallMaxFeeSats?: string;
  dailyMaxSats?: string;
  /** Kept for links made while Lightning was paused (`?lightning=test`); it no longer changes anything. */
  lightning?: boolean;
  /**
   * The connection URL carried the owner's secret (`?owner=…`, equal to AGENTPAY_OWNER_LIGHTNING): Lightning payments
   * made through it are the owner's (kept for Seller Probe). Only this flag is kept, never the secret.
   */
  ownerLightning?: boolean;
}

/** Whether `given` is the owner's Lightning secret (constant time; no configured secret: never). */
export function isOwnerSecret(given: string | null | undefined, secret: string | undefined = process.env.AGENTPAY_OWNER_LIGHTNING): boolean {
  if (!given || !secret || secret.length < 32) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(given.trim()), h(secret));
}

export class ParamError extends Error {}

function lowerOnly(v: string | null, def: string, name: string): string {
  if (v === null || v.trim() === "") return def;
  let micros: bigint;
  try {
    micros = parseUsdToMicros(v.trim());
  } catch {
    throw new ParamError(`"${name}" must be an amount like ${name.endsWith("_jpy") || name.endsWith("_sats") ? "10" : "0.05"}.`);
  }
  if (micros <= 0n) throw new ParamError(`"${name}" must be more than 0.`);
  return micros < parseUsdToMicros(def) ? v.trim() : def;
}

export function parseParams(url: URL): RemoteParams {
  const q = url.searchParams;
  const out: RemoteParams = {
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
    if (network !== "mainnet" && network !== "testnet") throw new ParamError('"network" must be mainnet or testnet.');
    out.network = network;
  }
  const sol = q.get("solana")?.trim();
  if (sol) {
    try {
      out.solana = solAddress(sol);
    } catch {
      throw new ParamError('"solana" is not a valid Solana address.');
    }
  }
  const base = q.get("base")?.trim();
  if (base) {
    if (!isAddress(base)) throw new ParamError('"base" is not a valid EVM address.');
    out.base = getAddress(base);
  }
  return out;
}

/** The spend settings the shared checks read: the URL's limits on top of the defaults. */
export function configFor(p: RemoteParams): SpendConfig {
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
export function paramsQuery(p: RemoteParams): string {
  const q = new URLSearchParams();
  if (p.solana) q.set("solana", p.solana);
  if (p.base) q.set("base", p.base);
  q.set("network", p.network);
  q.set("max", p.perCallMaxUsd);
  q.set("daily", p.dailyMaxUsd);
  if (p.perCallMaxJpy) q.set("max_jpy", p.perCallMaxJpy);
  if (p.dailyMaxJpy) q.set("daily_jpy", p.dailyMaxJpy);
  if (p.perCallMaxSats) q.set("max_sats", p.perCallMaxSats);
  if (p.perCallMaxFeeSats) q.set("max_fee_sats", p.perCallMaxFeeSats);
  if (p.dailyMaxSats) q.set("daily_sats", p.dailyMaxSats);
  if (p.lightning) q.set("lightning", "test");
  return q.toString();
}
