/**
 * A smart-contract wallet's EIP-712 signature (e.g. a Crossmint wallet, ERC-4337), checked the way USDC and the x402
 * facilitators check it on chain: the wallet's own isValidSignature (ERC-1271) must return the magic value for the
 * typed data's digest. A signature wrapped for an undeployed wallet (ERC-6492) is unwrapped; the wallet must already
 * be deployed (the approval page deploys it before its first payment), because most facilitators refuse to deploy
 * a wallet themselves (their ERC-6492 factory allowlist is empty by default).
 */
import { encodeFunctionData, hashTypedData, parseErc6492Signature, type TypedDataDefinition } from "viem";
import { rpcCall } from "../safe/rpc.js";

const ERC1271_MAGIC = "0x1626ba7e";
const ERC1271_ABI = [
  {
    name: "isValidSignature",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes4" }],
  },
] as const;

export type SmartSignatureCheck =
  | { ok: true; signature: `0x${string}`; unwrapped6492: boolean }
  | { ok: false; reason: "not_deployed" | "invalid" | "rpc_unavailable"; message: string };

/** Reads the chain through `call` (eth_getCode / eth_call); injectable for tests. */
export type ChainReader = (method: "eth_getCode" | "eth_call", params: unknown[]) => Promise<string>;

export const chainReader =
  (network: string): ChainReader =>
  async (method, params) =>
    (await rpcCall<string>(network, method, params, { attempts: 2, timeoutMs: 8000 })).result;

export async function checkSmartWalletSignature(
  wallet: `0x${string}`,
  typedData: TypedDataDefinition,
  signature: `0x${string}`,
  read: ChainReader,
): Promise<SmartSignatureCheck> {
  let inner = signature;
  let unwrapped6492 = false;
  try {
    const p = parseErc6492Signature(signature);
    if (p.address && p.data && p.data !== "0x") {
      inner = p.signature;
      unwrapped6492 = true;
    }
  } catch {
    // not a 6492 wrapper
  }
  let code: string;
  try {
    code = await read("eth_getCode", [wallet, "latest"]);
  } catch (e) {
    return { ok: false, reason: "rpc_unavailable", message: `Could not read the wallet on chain (${(e as Error).message}). Nothing was paid.` };
  }
  if (!code || code === "0x") {
    return {
      ok: false,
      reason: "not_deployed",
      message: "This smart wallet is not deployed on chain yet, so sellers cannot check its signature. Set it up on the approval page first (one transaction), then sign again. Nothing was paid.",
    };
  }
  let result: string;
  try {
    const data = encodeFunctionData({ abi: ERC1271_ABI, functionName: "isValidSignature", args: [hashTypedData(typedData), inner] });
    result = await read("eth_call", [{ to: wallet, data }, "latest"]);
  } catch (e) {
    const m = (e as Error).message;
    if (/revert/i.test(m)) return { ok: false, reason: "invalid", message: "The wallet did not accept this signature (isValidSignature reverted). Nothing was paid." };
    return { ok: false, reason: "rpc_unavailable", message: `Could not check the signature on chain (${m}). Nothing was paid.` };
  }
  if (typeof result !== "string" || result.slice(0, 10).toLowerCase() !== ERC1271_MAGIC) {
    return { ok: false, reason: "invalid", message: "The wallet did not accept this signature (ERC-1271). Nothing was paid." };
  }
  return { ok: true, signature: inner, unwrapped6492 };
}
