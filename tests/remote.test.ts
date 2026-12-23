import { encodeFunctionData, hashTypedData, serializeErc6492Signature } from "viem";
import { describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE, BASE_SEPOLIA, SOLANA_DEVNET } from "../src/chains.js";
import { ParamError, parseParams } from "../src/remote/params.js";
import {
  MAX_PENDING_PER_ADDRESS,
  buildPayment,
  getResult,
  phantomBrowseLink,
  solanaPaymentProblem,
  describeSolanaDetail,
  solanaWalletChanges,
  solanaBlockhashes,
  LIGHTHOUSE_PROGRAM,
  rejectPayment,
  normalizeEvmSignature,
  requestPayment,
  signAndPay,
  type FlowDeps,
} from "../src/remote/payments.js";
import { memoryStore } from "../src/remote/store.js";
import type { ChainResult } from "../src/safe/chain.js";
import { exactReq, res200, res402 } from "./helpers.js";

const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const URL_ = "https://seller.test/api";
const ORIGIN = "https://agentpay.test";
const TX = "0x" + "ab".repeat(32);

function setup(opts: { amount?: string; accepts?: unknown[]; seller?: () => Response; hang?: boolean; chain?: Partial<ChainResult> } = {}) {
  const sellerCalls: RequestInit[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/.well-known/x402-receipt.json")) return new Response("no", { status: 404 });
    if (url.startsWith(URL_)) {
      sellerCalls.push(init ?? {});
      const paid = new Headers(init?.headers).has("payment-signature");
      if (!paid) return res402(opts.accepts ?? [exactReq(opts.amount ?? "5000", BASE_SEPOLIA)]);
      if (opts.hang) {
        // The seller never answers the paid request.
        return new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted due to timeout"))));
      }
      return opts.seller ? opts.seller() : res200({ ok: true }, { success: true, transaction: TX, network: BASE_SEPOLIA });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
  const deps: FlowDeps = {
    store: memoryStore(),
    fetch: fetchMock,
    requesterOverrides: {
      probe: async () => ({ status: "unscored", host: "seller.test" }) as any,
      bazaarPrice: async () => null,
      findPayment: async () => ({ settlement: "verified", tx: TX, transferred: 5000n, headerTxMatched: true, ...opts.chain }),
      sellerTimeoutMs: 50,
      checkPayTo: async () => ({ exists: true }),
      walletCode: async () => "0x",
    },
    // A plain wallet has no code: no RPC in tests.
    chainReader: () => async () => "0x",
  };
  const params = parseParams(new URL(`${ORIGIN}/api/mcp?base=${owner.address}&network=testnet`));
  return { deps, params, sellerCalls };
}

const tokenOf = (approveUrl: string) => new URL(approveUrl).searchParams.get("t");

async function signTyped(account: typeof owner, typedData: string) {
  const td = JSON.parse(typedData);
  const { EIP712Domain, ...types } = td.types;
  return account.signTypedData({ ...td, types });
}

describe("remote: connection URL", () => {
  it("reads addresses and can only lower the limits", () => {
    const p = parseParams(new URL(`${ORIGIN}/api/mcp?base=${owner.address}&network=mainnet&max=0.05&daily=5`));
    expect(p).toMatchObject({ base: owner.address, network: "mainnet", perCallMaxUsd: "0.05", dailyMaxUsd: "1.00" });
    expect(parseParams(new URL(`${ORIGIN}/mcp`))).toMatchObject({ network: "mainnet", perCallMaxUsd: "0.20", dailyMaxUsd: "1.00" });
    expect(() => parseParams(new URL(`${ORIGIN}/mcp?network=moon`))).toThrow(ParamError);
    expect(() => parseParams(new URL(`${ORIGIN}/api/mcp?solana=nope`))).toThrow(/Solana/);
  });

  it("builds a Phantom in-app browser link with both parts encoded", () => {
    const page = `${ORIGIN}/approve/abc?t=123&x=1`;
    const link = phantomBrowseLink(page, ORIGIN);
    expect(link).toBe(
      "https://phantom.app/ul/browse/https%3A%2F%2Fagentpay.test%2Fapprove%2Fabc%3Ft%3D123%26x%3D1?ref=https%3A%2F%2Fagentpay.test",
    );
    const u = new URL(link);
    expect(decodeURIComponent(u.pathname.replace("/ul/browse/", ""))).toBe(page);
    expect(u.searchParams.get("ref")).toBe(ORIGIN);
  });
});

describe("remote: choosing the chain (any connection URL pays on Solana and Base)", async () => {
  const { Keypair } = await import("@solana/web3.js");
  const sol = Keypair.generate().publicKey.toBase58();
  const solReq = (amount = "5000") => exactReq(amount, SOLANA_DEVNET, { feePayer: Keypair.generate().publicKey.toBase58() });
  const url = (q: string) => parseParams(new URL(`${ORIGIN}/mcp?${q}network=testnet`));
  const { requesterFor } = await import("../src/remote/payments.js");

  it("with solana= only, a Base-only seller is payable on Base and signed in Rabby / MetaMask", async () => {
    const { deps } = setup();
    const params = url(`solana=${sol}&`);
    const check: any = await (await requesterFor(params, deps)).checkRequirements({ url: URL_ });
    expect(check.accepts[0]).toMatchObject({ payable: true });
    expect(check.wouldPay.network).toBe(BASE_SEPOLIA);
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect(r).toMatchObject({ status: "awaiting_approval", payment: { network: BASE_SEPOLIA, sign_with: "Rabby / MetaMask" } });
    expect(r.phantom_app_url).toBeUndefined();
  });

  it("picks the network the payment is known to go through: a known Solana facilitator, else Base, else Solana", async () => {
    const PAYAI = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
    const known = exactReq("5000", SOLANA_DEVNET, { feePayer: PAYAI });
    const pick = async (accepts: unknown[], q = "", input: Record<string, unknown> = {}) =>
      (await requestPayment(url(q), { url: URL_, ...input }, ORIGIN, setup({ accepts }).deps)).payment;
    // Solana through PayAI (it has settled Phantom-signed payments) comes before Base.
    expect(await pick([exactReq("5000", BASE_SEPOLIA), known])).toMatchObject({ network: SOLANA_DEVNET, sign_with: "Phantom" });
    const solLink = await requestPayment(url(""), { url: URL_ }, ORIGIN, setup({ accepts: [exactReq("5000", BASE_SEPOLIA), known] }).deps);
    expect(solLink.show_user).toMatch(/On a phone, open this link instead to sign in the Phantom app: https:\/\/phantom\.app\//); // Solana: the phone line
    // A Solana facilitator not seen yet: Base, even with a Solana address in the URL and Solana cheaper.
    expect(await pick([solReq("5000"), exactReq("5000", BASE_SEPOLIA)], `solana=${sol}&`)).toMatchObject({ network: BASE_SEPOLIA });
    expect(await pick([solReq("4000"), exactReq("5000", BASE_SEPOLIA)])).toMatchObject({ network: BASE_SEPOLIA });
    // Only Solana: used.
    expect(await pick([solReq("5000")])).toMatchObject({ network: SOLANA_DEVNET });
    // The user's choice wins.
    expect(await pick([exactReq("5000", BASE_SEPOLIA), known], "", { network: "base" })).toMatchObject({ network: BASE_SEPOLIA });
    expect(await pick([solReq("5000"), exactReq("5000", BASE_SEPOLIA)], "", { network: "solana" })).toMatchObject({ network: SOLANA_DEVNET });
  });

  it("prefers the network a payment to this seller went through before, and leaves out a seller's failing network", async () => {
    const { deps } = setup({ accepts: [solReq("5000"), exactReq("5000", BASE_SEPOLIA)] });
    const params = url("");
    // A remembered success on Solana for this host puts Solana first.
    const requester = await requesterFor(params, deps);
    await (requester as any).deps.successRecords.record({ ts: new Date().toISOString(), host: "seller.test", network: SOLANA_DEVNET });
    expect((await requestPayment(params, { url: URL_ }, ORIGIN, deps)).payment.network).toBe(SOLANA_DEVNET);
    // stableenrich.dev's Solana keeps failing: its Base is used.
    const { SELLER_NETWORK_AVOID } = await import("../src/safe/known.js");
    expect(SELLER_NETWORK_AVOID["stableenrich.dev"]).toMatchObject({ family: "solana" });
  });

  it("with /mcp only, a Base-only seller gets a link and the EVM wallet connected on the page pays, within its limits", async () => {
    const { deps, sellerCalls } = setup({ amount: "6000" });
    const params = parseParams(new URL(`${ORIGIN}/mcp?network=testnet&daily=0.01`));
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect(r).toMatchObject({ status: "awaiting_approval", payment: { network: BASE_SEPOLIA, sign_with: "Rabby / MetaMask" } });
    const built = await buildPayment(r.request_id, tokenOf(r.approve_url), deps, owner.address);
    expect(built.family).toBe("evm");
    expect(await signAndPay(r.request_id, tokenOf(r.approve_url), await signTyped(owner, built.typedData as string), deps)).toMatchObject({
      status: "fulfilled",
      paid: true,
    });
    expect(new Headers(sellerCalls.at(-1)!.headers).get("payment-signature")).toBeTruthy();

    // The 24-hour limit counts what that Base wallet already paid: 0.006 + 0.006 > 0.01.
    const r2 = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect(r2.status).toBe("awaiting_approval"); // no wallet known yet
    await expect(buildPayment(r2.request_id, tokenOf(r2.approve_url), deps, owner.address)).rejects.toThrow(/Stopped by a check before paying/);
    expect((await getResult(r2.request_id, deps)).status).toBe("blocked");
    // Another wallet has its own 24 hours.
    const r3 = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect((await buildPayment(r3.request_id, tokenOf(r3.approve_url), deps, stranger.address)).family).toBe("evm");
  });
});

describe("remote: approval flow (Base)", () => {
  it("pays only after approval and signature, once", async () => {
    const { deps, params, sellerCalls } = setup();
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect(r.status).toBe("awaiting_approval");
    expect(r.approve_url).toMatch(new RegExp(`^${ORIGIN}/approve/[0-9a-f]{32}\\?t=[0-9a-f]{32}$`));
    expect(r.phantom_app_url).toBeUndefined(); // Base: signed in Rabby / MetaMask, not Phantom
    expect(r.payment.sign_with).toBe("Rabby / MetaMask");
    // Text for the user with the link: how to pay, 30 minutes, the notice and the terms; Base has no phone line.
    // A fixed text with the link in step 1 (English and Japanese); the model only shows it.
    expect(r.show_user).toMatch(/^Approval link for 0\.005 USDC on Base Sepolia\. Nothing has been paid yet\.\n\nHow to pay\n1\. Open the approval link: https:\/\/agentpay\.test\/approve\//);
    expect(r.show_user_ja).toMatch(/^0\.005 USDC（Base Sepolia）を払う承認リンクです。まだ何も決済されていません。\n\n払い方\n1\. 承認リンクを開く：https:\/\/agentpay\.test\/approve\//);
    expect(r.show_user_ja).toContain("利用規約：https://agentpay.x402jp.com/terms");
    // The model is not asked to translate, put together or add to it.
    expect(r.next_step).not.toMatch(/translate|Tell the user|as a link/i);
    expect(r.show_user).toMatch(/kept for 30 minutes/);
    expect(r.show_user).toMatch(/not a party to the transaction/);
    expect(r.show_user).toContain("Terms: https://agentpay.x402jp.com/terms");
    expect(r.show_user).not.toMatch(/Phantom app/);
    expect(r.next_step).toMatch(/exactly as written: add nothing before or after it/);
    expect((await getResult(r.request_id, deps)).status).toBe("awaiting_approval");
    expect(sellerCalls).toHaveLength(1); // the unpaid 402 only

    const t = tokenOf(r.approve_url);
    const built = await buildPayment(r.request_id, t, deps);
    expect(built.family).toBe("evm");
    expect((await getResult(r.request_id, deps)).status).toBe("processing");

    const out = await signAndPay(r.request_id, t, await signTyped(owner, built.typedData as string), deps);
    expect(out).toMatchObject({ status: "fulfilled", paid: true });
    // When each step happened: built ≤ signed ≤ sent ≤ result.
    const tm = Object.values(out.timing as Record<string, string>).map((v) => Date.parse(v));
    expect(tm).toHaveLength(4);
    expect(tm.every((v, i) => !Number.isNaN(v) && (i === 0 || tm[i - 1] <= v))).toBe(true);
    const paidCall = sellerCalls.at(-1)!;
    expect(new Headers(paidCall.headers).get("payment-signature")).toBeTruthy();

    const res = await getResult(r.request_id, deps);
    expect(res).toMatchObject({ status: "fulfilled", paid: true, body: JSON.stringify({ ok: true }) });
    expect(res.next_step).toMatch(/content of body.*30 minutes/);
    // The data the user paid for is shown first, as it came; nothing about other tools (directory policy 2.E).
    expect(res.next_step).toMatch(/^Show the data the user paid for first, as it came: the content of body as a table/);
    expect(res.next_step).not.toMatch(/web|search|other tools/i);

    // The same request id is never paid again.
    await expect(signAndPay(r.request_id, t, "0x00", deps)).rejects.toThrow(/already made and the data was delivered/);
    expect(sellerCalls.filter((c) => new Headers(c.headers).has("payment-signature"))).toHaveLength(1);
  });

  it("refuses a signature from another wallet and pays nothing", async () => {
    const { deps, params, sellerCalls } = setup();
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    const t = tokenOf(r.approve_url);
    const built = await buildPayment(r.request_id, t, deps);
    await expect(signAndPay(r.request_id, t, await signTyped(stranger, built.typedData as string), deps)).rejects.toThrow(/not the chosen wallet.s signature/);
    expect(sellerCalls.some((c) => new Headers(c.headers).has("payment-signature"))).toBe(false);
  });

  it("pays from a deployed smart wallet (ERC-1271): unwraps ERC-6492 and sends the inner signature", async () => {
    const SMART = "0x00000000000000000000000000000000000cafe1";
    const { deps, sellerCalls } = setup();
    const inner = ("0x" + "ab".repeat(80)) as `0x${string}`;
    const wrapped = serializeErc6492Signature({ address: "0x0000000000000000000000000000000000fac701", data: "0xdeadbeef", signature: inner });
    const calls: { method: string; params: unknown[] }[] = [];
    deps.chainReader = () => async (method, params) => {
      calls.push({ method, params });
      if (method === "eth_getCode") return "0x6080";
      return "0x1626ba7e" + "0".repeat(56);
    };
    const params = parseParams(new URL(`${ORIGIN}/api/mcp?base=${SMART}&network=testnet`));
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    const t = tokenOf(r.approve_url);
    const built = await buildPayment(r.request_id, t, deps);
    const out: any = await signAndPay(r.request_id, t, wrapped, deps);
    expect(out.status).toBe("fulfilled");
    // isValidSignature(hash, inner) was asked of the wallet itself.
    const call = calls.find((c) => c.method === "eth_call")!.params[0] as { to: string; data: string };
    expect(call.to.toLowerCase()).toBe(SMART.toLowerCase());
    const td = JSON.parse(built.typedData as string);
    delete td.types.EIP712Domain;
    expect(call.data).toBe(encodeFunctionData({ abi: [{ name: "isValidSignature", type: "function", stateMutability: "view", inputs: [{ name: "hash", type: "bytes32" }, { name: "signature", type: "bytes" }], outputs: [{ name: "", type: "bytes4" }] }], functionName: "isValidSignature", args: [hashTypedData(td), inner] }));
    const paid = sellerCalls.find((c) => new Headers(c.headers).has("payment-signature"))!;
    const payload = JSON.parse(Buffer.from(new Headers(paid.headers).get("payment-signature")!, "base64").toString());
    expect(payload.payload.signature).toBe(inner);
  });

  it("refuses a smart wallet that is not deployed yet, or whose isValidSignature says no, and pays nothing", async () => {
    const SMART = "0x00000000000000000000000000000000000cafe2";
    for (const [code, ret, msg] of [["0x", "0x", /not deployed on chain yet/], ["0x6080", "0xffffffff" + "0".repeat(56), /did not accept this signature/]] as const) {
      const { deps, sellerCalls } = setup();
      deps.chainReader = () => async (method) => (method === "eth_getCode" ? code : ret);
      const params = parseParams(new URL(`${ORIGIN}/api/mcp?base=${SMART}&network=testnet`));
      const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
      const t = tokenOf(r.approve_url);
      await buildPayment(r.request_id, t, deps);
      await expect(signAndPay(r.request_id, t, "0x" + "cd".repeat(120), deps)).rejects.toThrow(msg);
      expect(sellerCalls.some((c) => new Headers(c.headers).has("payment-signature"))).toBe(false);
    }
  });

  it("offers Crossmint (email / passkey) on Base Sepolia only, when its staging key is set", async () => {
    const { approvalPage } = await import("../src/remote/page.js");
    const before = process.env.CROSSMINT_CLIENT_API_KEY_STAGING;
    try {
      delete process.env.CROSSMINT_CLIENT_API_KEY_STAGING;
      const off: any = await requestPayment(setup().params, { url: URL_ }, ORIGIN, setup().deps);
      expect(off.show_user).not.toMatch(/Crossmint/);
      process.env.CROSSMINT_CLIENT_API_KEY_STAGING = "ck_staging_test";
      const { deps, params } = setup();
      const on: any = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
      expect(on.payment.sign_with).toMatch(/Crossmint/);
      expect(on.show_user).toMatch(/Sign with Crossmint/);
      expect(on.show_user).toMatch(/Base Sepolia only/);
      const rec: any = { id: "a".repeat(32), token: "t", network: BASE_SEPOLIA, payer: "", input: { url: URL_ }, price: "0.005 USDC", payTo: "0x000000000000000000000000000000000000dEaD", expiresAt: Date.now() + 1000 };
      expect(approvalPage(rec, ORIGIN)).toContain('"crossmint":{"apiKey":"ck_staging_test","chain":"base-sepolia"');
      expect(approvalPage({ ...rec, network: BASE }, ORIGIN)).toContain('"crossmint":null');
      // The SDK's setJwt returns a new object: a result that is thrown away sends Crossmint no login.
      const html = approvalPage(rec, ORIGIN);
      expect(html).toContain("createCrossmint({ apiKey: d.crossmint.apiKey, jwt: session.jwt })");
      expect(html).not.toMatch(/^\s*crossmint\.setJwt\(/m);
      // A new wallet without funds is the normal next step: celebrated, with the address to send to, not an error.
      // The admin passkey signs as it is: Crossmint refuses to register it as a delegated signer.
      expect(html).not.toContain("addSigner(");
      expect(html).toContain("evm.useSigner({ type: \"passkey\", id: passkey.id, onSignWithPasskey })");
      expect(html).toContain("fundWallet(addr, created);");
      expect(html).not.toContain("does not hold enough");
    } finally {
      if (before === undefined) delete process.env.CROSSMINT_CLIENT_API_KEY_STAGING;
      else process.env.CROSSMINT_CLIENT_API_KEY_STAGING = before;
    }
  });

  it("offers Crossmint with a passkey on Base when the production key, project id and JWT signing key are set", async () => {
    const { approvalPage } = await import("../src/remote/page.js");
    const { generateKeyPairSync } = await import("node:crypto");
    const vars = ["CROSSMINT_CLIENT_API_KEY_PRODUCTION", "CROSSMINT_PROJECT_ID_PRODUCTION", "AGENTPAY_JWT_PRIVATE_KEY"];
    const before = vars.map((v) => process.env[v]);
    try {
      process.env.CROSSMINT_CLIENT_API_KEY_PRODUCTION = "ck_production_test";
      process.env.CROSSMINT_PROJECT_ID_PRODUCTION = "proj";
      process.env.AGENTPAY_JWT_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const { deps, params } = setup({ accepts: [exactReq("5000", BASE)] });
      const on: any = await requestPayment({ ...params, network: "mainnet" } as any, { url: URL_ }, ORIGIN, deps);
      expect(on.payment.sign_with).toBe("Rabby / MetaMask, or Crossmint (passkey)");
      expect(on.show_user).toMatch(/Sign with Crossmint \(passkey\)/);
      expect(on.show_user).toMatch(/keeps no email/);
      expect(on.show_user).not.toMatch(/Base Sepolia only|faucet/);
      expect(on.show_user_ja).toMatch(/メールアドレスも持ちません/);
      const rec: any = { id: "a".repeat(32), token: "t", network: BASE, payer: "", input: { url: URL_ }, price: "0.005 USDC", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", expiresAt: Date.now() + 1000 };
      const page = approvalPage(rec, ORIGIN);
      expect(page).toContain('"crossmint":{"apiKey":"ck_production_test","chain":"base","env":"production","auth":"passkey"');
      expect(page).toContain('"amountAtomic":"5000"');
      expect(approvalPage({ ...rec, network: BASE_SEPOLIA }, ORIGIN)).toContain('"crossmint":null');
    } finally {
      vars.forEach((v, i) => (before[i] === undefined ? delete process.env[v] : (process.env[v] = before[i])));
    }
  });

  it("needs the link's token", async () => {
    const { deps, params } = setup();
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    await expect(buildPayment(r.request_id, "wrong", deps)).rejects.toThrow(/has expired/);
  });

  it("reject ends the request without paying", async () => {
    const { deps, params, sellerCalls } = setup();
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    await rejectPayment(r.request_id, tokenOf(r.approve_url), deps);
    expect(await getResult(r.request_id, deps)).toMatchObject({ status: "blocked", blocked_reason: "not_approved", paid: false });
    expect(sellerCalls).toHaveLength(1);
  });

  it("blocks over the per-payment limit set in the URL, before any link", async () => {
    const { deps } = setup({ amount: "50000" }); // 0.05 USDC
    const params = parseParams(new URL(`${ORIGIN}/api/mcp?base=${owner.address}&network=testnet&max=0.01`));
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect(r).toMatchObject({ status: "blocked", blocked_reason: "over_cap" });
  });

  it("counts payments toward the 24-hour total", async () => {
    const { deps } = setup({ amount: "60000" }); // 0.06 USDC each
    const params = parseParams(new URL(`${ORIGIN}/api/mcp?base=${owner.address}&network=testnet&daily=0.10`));
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    const t = tokenOf(r.approve_url);
    const built = await buildPayment(r.request_id, t, deps);
    await signAndPay(r.request_id, t, await signTyped(owner, built.typedData as string), deps);
    const second = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect(second).toMatchObject({ status: "blocked", blocked_reason: "over_cap" });
  });

  it("stops before signing when the connected EVM wallet has an EIP-7702 delegation", async () => {
    const { deps } = setup();
    const delegate = "69007702764179f14f51cdce752f4f775d74e139";
    deps.requesterOverrides!.walletCode = async () => "0xef0100" + delegate;
    const params = parseParams(new URL(`${ORIGIN}/mcp?network=testnet`));
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    expect(r.status).toBe("awaiting_approval"); // the wallet is not known yet
    await expect(buildPayment(r.request_id, tokenOf(r.approve_url), deps, owner.address)).rejects.toThrow(/Stopped by a check before paying/);
    const res: any = await getResult(r.request_id, deps);
    expect(res).toMatchObject({ status: "blocked", blocked_reason: "wallet_delegated", delegate: "0x" + delegate, paid: false });
    expect(res.detail).toMatch(/remove the EIP-7702 delegation/);
  });

  it("builds with the seller's new pay-to address when only that changed, and shows it to the page", async () => {
    const accepts = [exactReq("5000", BASE_SEPOLIA)];
    const { deps, params } = setup({ accepts });
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    const newPayTo = "0x000000000000000000000000000000000000bEEF";
    accepts[0] = { ...exactReq("5000", BASE_SEPOLIA), payTo: newPayTo };
    const built: any = await buildPayment(r.request_id, tokenOf(r.approve_url), deps);
    expect(built.family).toBe("evm");
    expect(built.payTo).toBe(newPayTo);
    expect(built.payto_changed).toMatchObject({ after: newPayTo });
    expect(JSON.parse(built.typedData).message.to.toLowerCase()).toBe(newPayTo.toLowerCase());
  });

  it("says which of the seller's terms changed before signing", async () => {
    const accepts = [exactReq("5000", BASE_SEPOLIA)];
    const { deps, params } = setup({ accepts });
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    accepts[0] = exactReq("6000", BASE_SEPOLIA);
    await expect(buildPayment(r.request_id, tokenOf(r.approve_url), deps)).rejects.toThrow("The seller's terms changed from what is shown. Nothing was paid.");
    const res: any = await getResult(r.request_id, deps);
    expect(res).toMatchObject({ status: "blocked", blocked_reason: "offer_changed", paid: false, offer_changed: [{ field: "amount", before: "5000", after: "6000" }] });
    expect(res.detail).toMatch(/amount 5000 → 6000/);
  });

  it("limits how many payments can wait for approval", async () => {
    const { deps, params } = setup();
    for (let i = 0; i < MAX_PENDING_PER_ADDRESS; i++) {
      expect((await requestPayment(params, { url: URL_ }, ORIGIN, deps)).status).toBe("awaiting_approval");
    }
    expect(await requestPayment(params, { url: URL_ }, ORIGIN, deps)).toMatchObject({ status: "blocked", blocked_reason: "too_many_pending" });
  });

  it("frees a place as soon as a link expires or is finished", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { deps, params } = setup();
      expect(MAX_PENDING_PER_ADDRESS).toBe(20);
      const first = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
      vi.setSystemTime(Date.now() + 60_000);
      for (let i = 1; i < MAX_PENDING_PER_ADDRESS; i++) await requestPayment(params, { url: URL_ }, ORIGIN, deps);
      expect((await requestPayment(params, { url: URL_ }, ORIGIN, deps)).status).toBe("blocked");
      // Finishing one (rejecting it) frees its place at once.
      await rejectPayment(first.request_id, tokenOf(first.approve_url), deps);
      vi.setSystemTime(Date.now() + 140_000);
      expect((await requestPayment(params, { url: URL_ }, ORIGIN, deps)).status).toBe("awaiting_approval");
      expect((await requestPayment(params, { url: URL_ }, ORIGIN, deps)).status).toBe("blocked");
      // 19 links expire (5 minutes after they were made); the newer one keeps the list alive but they no longer count.
      vi.setSystemTime(Date.now() + 170_000);
      expect((await requestPayment(params, { url: URL_ }, ORIGIN, deps)).status).toBe("awaiting_approval");
    } finally {
      vi.useRealTimers();
    }
  });

  it("seller never answers, transfer on chain: settled as not_delivered and paid, not left processing", async () => {
    const { deps, params } = setup({ hang: true });
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    const t = tokenOf(r.approve_url);
    const built = await buildPayment(r.request_id, t, deps);
    const out = await signAndPay(r.request_id, t, await signTyped(owner, built.typedData as string), deps);
    expect(out).toMatchObject({ status: "not_delivered", paid: true });
    expect(await getResult(r.request_id, deps)).toMatchObject({ status: "not_delivered", paid: true, settlement: "verified" });
  });

  it("seller never answers, no transfer: processing until the payment can no longer land, then no_response", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { deps, params } = setup({ hang: true, chain: { settlement: "not_found", tx: null, transferred: null, headerTxMatched: null } });
      const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
      const t = tokenOf(r.approve_url);
      const built = await buildPayment(r.request_id, t, deps);
      const sig = await signTyped(owner, built.typedData as string);
      // The fake clock does not move the timeout, which runs on real timers.
      expect(await signAndPay(r.request_id, t, sig, deps)).toMatchObject({ status: "processing", paid: null });
      expect((await getResult(r.request_id, deps)).status).toBe("processing");
      const validBefore = Number(JSON.parse(built.typedData as string).message.validBefore) * 1000;
      vi.setSystemTime(Math.max(validBefore, Date.now() + 120_000) + 1000);
      expect(await getResult(r.request_id, deps)).toMatchObject({ status: "no_response", paid: false });
      expect(await getResult(r.request_id, deps)).toMatchObject({ status: "no_response" }); // final
    } finally {
      vi.useRealTimers();
    }
  });

  it("avoids a network only when the seller says it does not accept it", async () => {
    const refuseWith = async (error: string) => {
      const { deps, params } = setup({ seller: () => res402([exactReq("5000", BASE_SEPOLIA)], { error }) });
      const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
      const t = tokenOf(r.approve_url);
      const built = await buildPayment(r.request_id, t, deps);
      expect(await signAndPay(r.request_id, t, await signTyped(owner, built.typedData as string), deps)).toMatchObject({
        status: "rejected_by_seller",
        paid: false,
        refusal_reason: error,
      });
      return (await requestPayment(params, { url: URL_ }, ORIGIN, deps)).status;
    };
    expect(await refuseWith("invalid_exact_evm_network_mismatch")).toBe("blocked");
    expect(await refuseWith("invalid_exact_evm_payload_signature: contract call failed: execution reverted")).toBe("awaiting_approval");
  });

  it("fixes a v of 0/1 to 27/28, and records the typed data, v and the authorization sent", async () => {
    const { deps, params, sellerCalls } = setup();
    const r = await requestPayment(params, { url: URL_ }, ORIGIN, deps);
    const t = tokenOf(r.approve_url);
    const built = await buildPayment(r.request_id, t, deps);
    const good = await signTyped(owner, built.typedData as string);
    const v = parseInt(good.slice(-2), 16);
    const low = good.slice(0, -2) + (v - 27).toString(16).padStart(2, "0"); // the same signature with v = 0/1
    expect(normalizeEvmSignature(low)).toBe(good);
    expect(normalizeEvmSignature(good)).toBe(good);

    const out: any = await signAndPay(r.request_id, t, low, deps);
    expect(out).toMatchObject({ status: "fulfilled", paid: true });
    const sent = JSON.parse(Buffer.from(new Headers(sellerCalls.at(-1)!.headers).get("payment-signature")!, "base64").toString());
    expect(sent.payload.signature).toBe(good);
    expect(out.evm_payment.signature_v).toBe(v);
    // Every field the wallet signed is the field sent to the seller.
    const msg = out.evm_payment.typed_data.message;
    const auth = out.evm_payment.authorization;
    for (const k of ["from", "to", "value", "validAfter", "validBefore", "nonce"]) expect(String(auth[k]).toLowerCase()).toBe(String(msg[k]).toLowerCase());
    expect(out.evm_payment.typed_data.domain).toMatchObject({ chainId: 84532 });
    expect(auth).toEqual(sent.payload.authorization);
  });

  it("uses mainnet Base when the URL says mainnet", () => {
    const p = parseParams(new URL(`${ORIGIN}/api/mcp?base=${owner.address}&network=mainnet`));
    expect(p.network).toBe("mainnet");
    expect(BASE).toBe("eip155:8453");
  });
});

describe("remote: checking a signed Solana payment by its outcome", async () => {
  const web3 = await import("@solana/web3.js");
  const P = (k: string) => new web3.PublicKey(k);
  const TOKEN = P("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const ATA = P("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  const CB = P("ComputeBudget111111111111111111111111111111");
  const MEMO = P("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  const LH = P(LIGHTHOUSE_PROGRAM);
  const USDC = P("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const payer = web3.Keypair.generate().publicKey;
  const feePayer = web3.Keypair.generate().publicKey;
  const payTo = web3.Keypair.generate().publicKey;
  const ata = (owner: any) => web3.PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN.toBuffer(), USDC.toBuffer()], ATA)[0];
  const want = { payer: payer.toBase58(), feePayer: feePayer.toBase58(), payTo: payTo.toBase58(), asset: USDC.toBase58(), amount: "1000" };

  const budget = (d: number[]) => new web3.TransactionInstruction({ programId: CB, keys: [], data: Buffer.from(d) });
  const transferTo = (dest: any, amount = 1000n, mint = USDC) => {
    const data = Buffer.alloc(10);
    data[0] = 12;
    data.writeBigUInt64LE(amount, 1);
    data[9] = 6;
    return new web3.TransactionInstruction({
      programId: TOKEN,
      keys: [
        { pubkey: ata(payer), isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: dest, isSigner: false, isWritable: true },
        { pubkey: payer, isSigner: true, isWritable: false },
      ],
      data,
    });
  };
  const pay = transferTo(ata(payTo));
  const memo = new web3.TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from("nonce-123") });
  const lighthouse = new web3.TransactionInstruction({ programId: LH, keys: [{ pubkey: ata(payer), isSigner: false, isWritable: false }], data: Buffer.from([2, 2]) });
  const msg = (ixs: any[], fp = feePayer) =>
    new web3.TransactionMessage({ payerKey: fp, recentBlockhash: web3.Keypair.generate().publicKey.toBase58(), instructions: ixs }).compileToV0Message().serialize();
  const x402 = [budget([2, 0x40, 0x0d, 0x03, 0]), budget([3, 1, 0, 0, 0, 0, 0, 0, 0]), pay, memo];

  it("accepts the payment as built, and with Phantom's Lighthouse and new compute-budget values", async () => {
    expect(await solanaPaymentProblem(msg(x402), want)).toBeNull();
    expect(await solanaPaymentProblem(msg([budget([2, 9, 9, 9, 0]), budget([3, 7, 0, 0, 0, 0, 0, 0, 0]), pay, memo, lighthouse, lighthouse, lighthouse]), want)).toBeNull();
    expect(await solanaPaymentProblem(msg([lighthouse, ...x402]), want)).toBeNull();
    // Phantom's real shape: assertions before and after the payment, one reading the facilitator.
    const assert6 = new web3.TransactionInstruction({ programId: LH, keys: [{ pubkey: ata(payer), isSigner: false, isWritable: false }], data: Buffer.from([6]) });
    const assert6Fp = new web3.TransactionInstruction({ programId: LH, keys: [{ pubkey: feePayer, isSigner: false, isWritable: false }], data: Buffer.from([6]) });
    const assert10 = new web3.TransactionInstruction({ programId: LH, keys: [{ pubkey: ata(payTo), isSigner: false, isWritable: false }], data: Buffer.from([10]) });
    expect(await solanaPaymentProblem(msg([x402[0], x402[1], assert6, assert6Fp, pay, memo, assert10]), want)).toBeNull();
    // Lighthouse variants that can change state are refused.
    const memoryWrite = new web3.TransactionInstruction({ programId: LH, keys: [{ pubkey: ata(payer), isSigner: false, isWritable: true }], data: Buffer.from([0]) });
    expect(await solanaPaymentProblem(msg([...x402, memoryWrite]), want)).toMatch(/not an assertion/);
  });

  it("details the signed transaction: order, Lighthouse assertion names and each account's role", async () => {
    const assert6Fp = new web3.TransactionInstruction({ programId: LH, keys: [{ pubkey: feePayer, isSigner: false, isWritable: false }], data: Buffer.from([6, 1]) });
    const d: any = await describeSolanaDetail(msg([x402[0], x402[1], pay, memo, assert6Fp]), want);
    expect(d.fee_payer).toBe(want.feePayer);
    expect(d.instructions.map((i: any) => i.program_name)).toEqual(["ComputeBudget", "ComputeBudget", "Token", "Memo", "Lighthouse"]);
    expect(d.instructions[4]).toMatchObject({ lighthouse_instruction: "AssertAccountInfoMulti", data_hex: "0601" });
    expect(d.instructions[4].accounts).toEqual([{ address: want.feePayer, role: "facilitator fee payer", signer: true, writable: true }]);
    expect(d.instructions[2].accounts.map((a: any) => a.role)).toEqual(["payer's token account", "token mint", "pay-to's token account", "payer (user)"]);
    expect(typeof d.message_base64).toBe("string");
  });

  it("reports what the wallet changed: version, blockhash and instruction count, separately", async () => {
    const at = (ixs: any[], blockhash: string) =>
      new web3.TransactionMessage({ payerKey: feePayer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message().serialize();
    const bh = web3.Keypair.generate().publicKey.toBase58();
    const built = at(x402, bh);
    expect(solanaWalletChanges(built, built)).toBe("version 0 → 0 · blockhash kept · instructions 4 → 4");
    expect(solanaWalletChanges(built, at([lighthouse, ...x402, lighthouse], bh))).toBe("version 0 → 0 · blockhash kept · instructions 4 → 6");
    expect(solanaWalletChanges(built, at(x402, web3.Keypair.generate().publicKey.toBase58()))).toBe("version 0 → 0 · blockhash replaced · instructions 4 → 4");
    const other = web3.Keypair.generate().publicKey.toBase58();
    expect(solanaBlockhashes(built, at(x402, other))).toEqual({ built: bh, signed: other });

    // A version 1 transaction (a different layout) is reported and refused with a readable reason, not a crash.
    const k = await import("@solana/kit");
    const v1 = k.pipe(
      k.createTransactionMessage({ version: 1 }),
      (x: any) => k.setTransactionMessageFeePayer(k.address(feePayer.toBase58()), x),
      (x: any) => k.setTransactionMessageLifetimeUsingBlockhash({ blockhash: k.blockhash(bh), lastValidBlockHeight: 1n }, x),
      (x: any) => k.appendTransactionMessageInstructions([{ programAddress: k.address(MEMO.toBase58()), data: new Uint8Array([1]) }], x),
    );
    const v1bytes = new Uint8Array(k.getCompiledTransactionMessageEncoder().encode(k.compileTransactionMessage(v1 as any)));
    expect(solanaWalletChanges(built, v1bytes)).toBe("version 0 → 1 · blockhash kept · instructions 4 → 1");
    expect(await solanaPaymentProblem(v1bytes, want)).toMatch(/version 1/);
  });

  it("checks the seller's memo when it is set", async () => {
    expect(await solanaPaymentProblem(msg(x402), { ...want, memo: "nonce-123" })).toBeNull();
    expect(await solanaPaymentProblem(msg(x402), { ...want, memo: "invoice-9" })).toMatch(/memo/);
  });

  it("refuses anything that is not exactly the payment shown", async () => {
    expect(await solanaPaymentProblem(msg([...x402.slice(0, 2), transferTo(ata(payTo), 2000n), memo]), want)).toMatch(/not the payment/);
    expect(await solanaPaymentProblem(msg([...x402.slice(0, 2), transferTo(ata(web3.Keypair.generate().publicKey)), memo]), want)).toMatch(/not the payment/);
    expect(await solanaPaymentProblem(msg([...x402, pay]), want)).toMatch(/more than once/);
    expect(await solanaPaymentProblem(msg([...x402.slice(0, 2), memo]), want)).toBeTruthy();
    expect(await solanaPaymentProblem(msg([...x402, budget([1, 0, 0, 0, 0])]), want)).toMatch(/compute-budget/);
    const system = web3.SystemProgram.transfer({ fromPubkey: payer, toPubkey: payTo, lamports: 1 });
    expect(await solanaPaymentProblem(msg([...x402, system]), want)).toMatch(/not allowed/);
    const memoWithFacilitator = new web3.TransactionInstruction({ programId: MEMO, keys: [{ pubkey: feePayer, isSigner: false, isWritable: false }], data: Buffer.from("x") });
    expect(await solanaPaymentProblem(msg([...x402, memoWithFacilitator]), want)).toMatch(/facilitator appears/);
    expect(await solanaPaymentProblem(msg(x402, web3.Keypair.generate().publicKey), want)).toMatch(/fee payer/);
  });
});
