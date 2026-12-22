/**
 * The buyer's side of x402 `exact` through NEAR Intents (specs/schemes/exact/scheme_exact_near_intents.md):
 * the user sends USDC on Arbitrum to a one-time 1Click deposit address and 1Click delivers an exact amount to the
 * seller on another chain. Two requests come before the data: a quote (answered with a second 402 that carries the
 * deposit address and amount) and the deposit's transaction. This file holds the protocol's checks; the approval
 * flow is in src/remote/payments.ts.
 */
import { encodeFunctionData, erc20Abi, getAddress, isAddress } from "viem";
import { CHAINS, atomicToMicros, formatAssetAmount, knownUsdAsset } from "../chains.js";
import type { Requirement } from "./parse.js";

export const UNRESOLVED = "x402:unresolved";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** Time the user needs to send and Arbitrum to confirm: a quote with less left is not used. */
export const MIN_DEPOSIT_WINDOW_MS = 60_000;

export interface Destination {
  network: string;
  asset: string;
  amount: string;
  recipient: string;
}

/** The entry of a 402 as the seller sent it. */
export type RawEntry = Record<string, any>;

export const isNearIntents = (r: Pick<Requirement, "extra">) => r.extra?.assetDeliveryMethod === "near-intents";

const isAmount = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,30}$/.test(v);

/** Why an unquoted entry cannot be used, or null. */
export function entryProblem(raw: RawEntry): string | null {
  const x = raw.extra ?? {};
  if (raw.scheme !== "exact" || x.assetTransferMethod !== "transaction-proof" || x.bindingMode !== "instrument" || x.paymentFlow !== "upfront") {
    return "its NEAR Intents terms are not the ones this server implements";
  }
  if (raw.payTo !== UNRESOLVED) return "its deposit address was not requested by this payment";
  const d = x.destination;
  if (!d || typeof d !== "object" || !isAmount(d.amount) || typeof d.recipient !== "string" || !d.recipient) return "it does not say what the seller receives";
  if (!knownUsdAsset(String(d.network), String(d.asset))) return "the seller receives an asset this server does not know";
  return null;
}

/** "0.01 USDC on Solana" */
export function destinationText(d: Destination): string {
  const asset = knownUsdAsset(d.network, d.asset);
  return asset ? `${formatAssetAmount(atomicToMicros(BigInt(d.amount), asset.decimals), asset)} on ${CHAINS[d.network].name}` : `${d.amount} of ${d.asset} on ${d.network}`;
}

const canonical = (v: unknown): string =>
  v && typeof v === "object" && !Array.isArray(v)
    ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as RawEntry)[k])}`).join(",")}}`
    : (JSON.stringify(v) ?? "null");
export const sameTerms = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** The quoted entry of a second 402, by its operationToken (spec: Second PaymentRequired). */
export const quotedEntry = (accepts: { raw: RawEntry }[]): RawEntry | undefined => accepts.find((a) => a.raw.extra?.operationToken)?.raw;

/**
 * Why a quoted entry must not be paid, or null: everything except the deposit address, the amount and the quote's
 * own fields has to be what the first 402 said, above all what the seller receives.
 */
export function quoteProblem(first: RawEntry, quoted: RawEntry, now: number): string | null {
  const strip = (e: RawEntry) => {
    const { amount: _a, payTo: _p, extra, ...rest } = e;
    const { operationToken: _o, refundDeadline: _r, ...x } = extra ?? {};
    return { ...rest, extra: x };
  };
  if (!sameTerms(first.extra?.destination, quoted.extra?.destination)) return "what the seller receives differs from the first 402";
  if (!sameTerms(strip(first), strip(quoted))) return "its terms differ from the first 402";
  if (!isAddress(String(quoted.payTo), { strict: false }) || /^0x0{40}$/.test(quoted.payTo)) return "it has no deposit address";
  if (String(quoted.payTo).toLowerCase() === String(quoted.asset).toLowerCase()) return "its deposit address is the token contract";
  if (!isAmount(quoted.amount)) return "it has no amount";
  if (typeof quoted.extra.operationToken !== "string" || !tokenExpiry(quoted.extra.operationToken)) return "it has no operation token";
  const deadline = Date.parse(quoted.extra.refundDeadline);
  if (!Number.isFinite(deadline)) return "it has no deadline";
  if (deadline - now < MIN_DEPOSIT_WINDOW_MS) return "its deadline is too close";
  return null;
}

/** When the operation token stops being accepted (ms), read from the token; 0 when it has no readable expiry. */
export function tokenExpiry(token: string): number {
  const m = /^[^.]+\.([0-9]{1,12})\.[^.]+$/.exec(token);
  return m ? Number(m[1]) * 1000 : 0;
}

const header = (payload: unknown) => ({ "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payload)).toString("base64") });

export const quoteHeaders = (resource: unknown, first: RawEntry, refundTo: string) =>
  header({ x402Version: 2, resource, accepted: first, payload: { type: "quote", refundTo } });

export const transferHeaders = (resource: unknown, quoted: RawEntry, transactionId: string) =>
  header({ x402Version: 2, resource, accepted: quoted, payload: { transactionId } });

/** The deposit: a plain ERC-20 transfer of the quoted amount to the deposit address. */
export function depositCall(quoted: RawEntry): { to: string; data: string } {
  return {
    to: getAddress(quoted.asset),
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [getAddress(quoted.payTo), BigInt(quoted.amount)] }),
  };
}

/** Reads the origin chain (JSON-RPC result); injectable for tests. */
export type EvmRead = (network: string, method: string, params: unknown[]) => Promise<any>;

const word = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;

/**
 * A transfer that already reached the deposit address, looked up from the chain: the wallet may have replaced the
 * transaction, or the page may have closed before reporting it. The address is used for this payment only.
 */
export async function findDeposit(read: EvmRead, quoted: RawEntry, fromBlock: number): Promise<string | null> {
  const logs = (await read(quoted.network, "eth_getLogs", [
    { address: quoted.asset, topics: [TRANSFER_TOPIC, null, word(quoted.payTo)], fromBlock: `0x${fromBlock.toString(16)}`, toBlock: "latest" },
  ])) as { transactionHash: string; data: string }[];
  return logs.find((l) => BigInt(l.data) >= BigInt(quoted.amount))?.transactionHash ?? null;
}

/** The deposit on chain: found, failed, or not seen (unmined, or no RPC answered). */
export async function depositState(read: EvmRead, quoted: RawEntry, tx: string): Promise<"found" | "failed" | "unseen"> {
  const r = await read(quoted.network, "eth_getTransactionReceipt", [tx]).catch(() => null);
  if (!r) return "unseen";
  if (r.status !== "0x1") return "failed";
  const paid = (r.logs as { address: string; topics: string[]; data: string }[]).some(
    (l) =>
      l.address.toLowerCase() === String(quoted.asset).toLowerCase() &&
      l.topics[0] === TRANSFER_TOPIC &&
      l.topics[2]?.toLowerCase() === word(quoted.payTo) &&
      BigInt(l.data) >= BigInt(quoted.amount),
  );
  return paid ? "found" : "unseen";
}
