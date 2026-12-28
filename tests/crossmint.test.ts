import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASE, BASE_SEPOLIA, SOLANA_DEVNET } from "../src/chains.js";
import { crossmintFor, issueJwt, jwks, loginWithPasskey, passkeyChallenge, registerPasskey } from "../src/remote/crossmint.js";
import { CROSSMINT_PASSKEY_JS } from "../src/remote/crossmint-client.js";
import { approvalPage } from "../src/remote/page.js";
import { approvalMessages } from "../src/notice.js";
import { handleWalletAction, handleWalletPage } from "../src/remote/http.js";
import { RATE_LIMIT_CALLS_PER_IP } from "../src/remote/limits.js";
import { getStore, memoryStore } from "../src/remote/store.js";

const ORIGIN = "https://agentpay.test";
const VARS = ["CROSSMINT_CLIENT_API_KEY_STAGING", "CROSSMINT_CLIENT_API_KEY_PRODUCTION", "CROSSMINT_PROJECT_ID_STAGING", "CROSSMINT_PROJECT_ID_PRODUCTION", "AGENTPAY_JWT_PRIVATE_KEY"];
const saved: Record<string, string | undefined> = {};
const rsaPem = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

beforeEach(() => {
  for (const v of VARS) {
    saved[v] = process.env[v];
    delete process.env[v];
  }
});
afterEach(() => {
  for (const v of VARS) if (saved[v] === undefined) delete process.env[v];
  else process.env[v] = saved[v];
});

/** A passkey made in software: what a browser's WebAuthn returns, as the page sends it. */
function softPasskey(id = "cred_" + "A".repeat(20)) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const dec = (b: string) => BigInt("0x" + Buffer.from(b, "base64url").toString("hex")).toString();
  return {
    id,
    x: dec(jwk.x),
    y: dec(jwk.y),
    assert(challengeHex: string, o: { origin?: string; rpId?: string; flags?: number; type?: string } = {}) {
      const challenge = Buffer.from(challengeHex.slice(2), "hex").toString("base64url");
      const clientDataJSON = JSON.stringify({ type: o.type ?? "webauthn.get", challenge, origin: o.origin ?? ORIGIN, crossOrigin: false });
      const authData = Buffer.concat([createHash("sha256").update(o.rpId ?? new URL(ORIGIN).hostname).digest(), Buffer.from([o.flags ?? 0x05]), Buffer.alloc(4)]);
      const sig = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]), { key: privateKey, dsaEncoding: "ieee-p1363" });
      return { id, authenticatorData: "0x" + authData.toString("hex"), clientDataJSON, r: "0x" + sig.subarray(0, 32).toString("hex"), s: "0x" + sig.subarray(32).toString("hex") };
    },
  };
}

function production() {
  process.env.CROSSMINT_CLIENT_API_KEY_PRODUCTION = "ck_production_test";
  process.env.CROSSMINT_PROJECT_ID_PRODUCTION = "proj-prod";
  process.env.AGENTPAY_JWT_PRIVATE_KEY = rsaPem();
}

describe("crossmintFor: staging and production by environment variables", () => {
  it("staging (Base Sepolia) with Crossmint Auth when only its key is set; passkey login once a project id and signing key are set", () => {
    expect(crossmintFor(BASE_SEPOLIA)).toBeNull();
    process.env.CROSSMINT_CLIENT_API_KEY_STAGING = "ck_staging_test";
    expect(crossmintFor(BASE_SEPOLIA)).toMatchObject({ chain: "base-sepolia", env: "staging", auth: "crossmint-auth" });
    process.env.CROSSMINT_PROJECT_ID_STAGING = "proj-stg";
    process.env.AGENTPAY_JWT_PRIVATE_KEY = rsaPem();
    expect(crossmintFor(BASE_SEPOLIA)).toMatchObject({ env: "staging", auth: "passkey" });
    expect(crossmintFor(BASE)).toBeNull();
    expect(crossmintFor(SOLANA_DEVNET)).toBeNull();
  });

  it("production (Base) only with a production key, its project id and the signing key: never Crossmint Auth", () => {
    process.env.CROSSMINT_CLIENT_API_KEY_PRODUCTION = "ck_production_test";
    expect(crossmintFor(BASE)).toBeNull();
    process.env.CROSSMINT_PROJECT_ID_PRODUCTION = "proj-prod";
    expect(crossmintFor(BASE)).toBeNull();
    process.env.AGENTPAY_JWT_PRIVATE_KEY = Buffer.from(rsaPem()).toString("base64");
    expect(crossmintFor(BASE)).toMatchObject({ chain: "base", env: "production", auth: "passkey" });
  });

  it("refuses a key for the other environment", () => {
    process.env.CROSSMINT_CLIENT_API_KEY_STAGING = "ck_production_x";
    expect(crossmintFor(BASE_SEPOLIA)).toBeNull();
    production();
    process.env.CROSSMINT_CLIENT_API_KEY_PRODUCTION = "ck_staging_x";
    expect(crossmintFor(BASE)).toBeNull();
  });
});

describe("JWT for Crossmint (custom JWT)", () => {
  it("is RS256 with iss = project id, aud = crossmint.com, and checks against the published JWKS", () => {
    production();
    const { jwt, exp } = issueJwt("ap_user", "production", 1_800_000_000_000);
    const [h, b, s] = jwt.split(".");
    const head = JSON.parse(Buffer.from(h, "base64url").toString());
    const body = JSON.parse(Buffer.from(b, "base64url").toString());
    expect(head).toMatchObject({ alg: "RS256", typ: "JWT" });
    expect(body).toMatchObject({ iss: "proj-prod", sub: "ap_user", aud: "crossmint.com", iat: 1_800_000_000 });
    expect(exp).toBe(body.exp * 1000);
    const key = jwks().keys.find((k) => k.kid === head.kid)!;
    expect(key).toMatchObject({ kty: "RSA", alg: "RS256", use: "sig" });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${b}`), createPublicKey({ key, format: "jwk" }), Buffer.from(s, "base64url"))).toBe(true);
    expect(JSON.stringify(jwks())).not.toMatch(/"d"/);
  });

  it("publishes no key when none is set", () => {
    expect(jwks()).toEqual({ keys: [] });
  });
});

describe("passkey login", () => {
  it("registers a passkey (public key and a random id only), then logs in with it and gets the same user", async () => {
    production();
    const store = memoryStore();
    const pk = softPasskey();
    const reg = await registerPasskey(store, "production", { id: pk.id, x: pk.x, y: pk.y });
    const sub = JSON.parse(Buffer.from(reg.jwt.split(".")[1], "base64url").toString()).sub;
    expect(sub).toMatch(/^ap_[0-9a-f]{32}$/);
    expect(reg.passkey).toEqual({ id: pk.id, x: pk.x, y: pk.y });
    await expect(registerPasskey(store, "production", { id: pk.id, x: pk.x, y: pk.y })).rejects.toThrow(/already registered/);

    const { challenge } = await passkeyChallenge(store, "link1");
    const login = await loginWithPasskey(store, "production", "link1", ORIGIN, pk.assert(challenge));
    expect(JSON.parse(Buffer.from(login.jwt.split(".")[1], "base64url").toString()).sub).toBe(sub);
    // The challenge is used once.
    await expect(loginWithPasskey(store, "production", "link1", ORIGIN, pk.assert(challenge))).rejects.toThrow(/expired/);
  });

  it("refuses another site, another link's challenge, no user verification, an unknown passkey and a wrong key", async () => {
    production();
    const store = memoryStore();
    const pk = softPasskey();
    await registerPasskey(store, "production", { id: pk.id, x: pk.x, y: pk.y });
    const try_ = async (a: (c: string) => Record<string, unknown>, link = "link1") => {
      const { challenge } = await passkeyChallenge(store, "link1");
      return loginWithPasskey(store, "production", link, ORIGIN, a(challenge));
    };
    await expect(try_((c) => pk.assert(c, { origin: "https://evil.test" }))).rejects.toThrow(/another site/);
    await expect(try_((c) => pk.assert(c, { rpId: "evil.test" }))).rejects.toThrow(/another site/);
    await expect(try_((c) => pk.assert(c), "link2")).rejects.toThrow(/expired/);
    await expect(try_((c) => pk.assert(c, { flags: 0x01 }))).rejects.toThrow(/did not verify you/);
    await expect(try_((c) => pk.assert(c, { type: "webauthn.create" }))).rejects.toThrow(/Could not read/);
    const other = softPasskey("cred_" + "B".repeat(20));
    await expect(try_((c) => other.assert(c))).rejects.toThrow(/not registered/);
    // Signed by another key under a registered id.
    const impostor = softPasskey(pk.id);
    await expect(try_((c) => impostor.assert(c))).rejects.toThrow(/did not check out/);
  });

  it("refuses a public key that is not on P-256", async () => {
    production();
    await expect(registerPasskey(memoryStore(), "production", { id: "cred_" + "C".repeat(20), x: "1", y: "2" })).rejects.toThrow(/P-256/);
  });
});

describe("wallet page (/wallet)", () => {
  const act = (action: string, body: unknown, ip = "203.0.113.7") =>
    handleWalletAction(new Request(`${ORIGIN}/api/wallet/${action}`, { method: "POST", headers: { "x-real-ip": ip }, body: JSON.stringify(body) }), action);

  it("is there only when Crossmint is set up on Base, and only opens a wallet that exists", async () => {
    expect((await handleWalletPage()).status).toBe(404);
    expect((await act("passkey-challenge", {})).status).toBe(404);
    production();
    const res = await handleWalletPage();
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const html = await res.text();
    expect(html).toContain('"env":"production"');
    expect(html).toContain('"openOnly":true');
    expect(html).toContain('"usdc":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"');
    expect(html).not.toContain(process.env.AGENTPAY_JWT_PRIVATE_KEY!.slice(30, 80));
    // The page's script parses.
    const script = html.slice(html.lastIndexOf("<script>") + 8, html.lastIndexOf("</script>"));
    expect(() => new Function(`return async () => {${script}}`)).not.toThrow();
  });

  it("logs in with a registered passkey, but not with a challenge from an approval link, and registers none", async () => {
    production();
    const store = await getStore();
    const pk = softPasskey("cred_" + "W".repeat(20));
    const made = await registerPasskey(store, "production", pk);
    const { challenge } = (await (await act("passkey-challenge", {})).json()) as { challenge: string };
    const ok = await act("passkey-login", { passkey: pk.assert(challenge) });
    expect(ok.status).toBe(200);
    const sub = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).sub;
    expect(sub(((await ok.json()) as { jwt: string }).jwt)).toBe(sub(made.jwt));
    expect((await act("passkey-login", { passkey: pk.assert(challenge) })).status).toBe(409);
    const other = await passkeyChallenge(store, "link1");
    expect((await act("passkey-login", { passkey: pk.assert(other.challenge) })).status).toBe(409);
    expect((await act("passkey-register", { passkey: { id: pk.id, x: pk.x, y: pk.y } })).status).toBe(404);
  });

  it("limits calls per IP address", async () => {
    production();
    let last = 200;
    for (let i = 0; i <= RATE_LIMIT_CALLS_PER_IP && last === 200; i++) last = (await act("passkey-challenge", {}, "203.0.113.9")).status;
    expect(last).toBe(429);
    expect((await act("passkey-challenge", {}, "203.0.113.10")).status).toBe(200);
  });
});

describe("Crossmint's terms", () => {
  const TERMS = "https://www.crossmint.com/legal/terms-of-service";
  const PRIVACY = "https://www.crossmint.com/legal/privacy-policy";
  const setKeys = () => {
    process.env.CROSSMINT_CLIENT_API_KEY_PRODUCTION = "ck_production_x";
    process.env.CROSSMINT_PROJECT_ID_PRODUCTION = "p";
    process.env.AGENTPAY_JWT_PRIVATE_KEY = rsaPem();
  };

  it("are linked on the approval page and /wallet, and creating a passkey starts disabled with the box off", async () => {
    setKeys();
    const rec = { id: "x", network: BASE, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", token: "t", input: { url: "https://e.x/y" }, price: "0.005 USDC", amount: "5000", payTo: "0x110cdBba7FE6434Ec4CE3464CC523942ad6Fb784", payer: "", expiresAt: Date.now() + 300000, state: "pending" };
    const page = approvalPage(rec as never, ORIGIN);
    const wallet = await (await handleWalletPage()).text();
    for (const html of [page, wallet]) {
      expect(html).toContain(`href="${TERMS}"`);
      expect(html).toContain(`href="${PRIVACY}"`);
      expect(html).toContain("Your wallet is provided by Crossmint, Inc. under its");
    }
    expect(page).toMatch(/<button id="cmpknew" disabled>/);
    expect(page.match(/<input id="cmagree"[^>]*>/)?.[0]).not.toMatch(/\bchecked\b/);
  });

  it("must be agreed to before a passkey is made", async () => {
    const els: Record<string, any> = {};
    const $ = (id: string) => (els[id] ??= { checked: false });
    let made = 0;
    const sdk = { WebAuthnP256: { createCredential: async () => (made++, { id: "c", publicKey: { x: 1n, y: 2n } }) } };
    const store = { getItem: () => null, setItem: () => {} };
    const login = new Function("d", "$", "msg", "post", "localStorage", "location", CROSSMINT_PASSKEY_JS + "\nreturn passkeyLogin;")(
      { crossmint: { env: "production" } }, $, () => {}, async () => ({ jwt: "j", exp: 1, passkey: {} }), store, { hostname: "agentpay.test" },
    );
    const done = login(sdk);
    expect(els.cmpknew.disabled).toBe(true);
    els.cmpknew.onclick();
    await new Promise((r) => setTimeout(r, 5));
    expect(made).toBe(0);
    els.cmagree.checked = true;
    els.cmagree.onchange();
    expect(els.cmpknew.disabled).toBe(false);
    els.cmpknew.onclick();
    await done;
    expect(made).toBe(1);
  });

  it("are named in the chat text when a Crossmint passkey is offered", () => {
    const base = { family: "evm" as const, price: "0.005 USDC", chain: "Base", asset: "USDC", approveUrl: "https://a.b/c" };
    const m = approvalMessages({ ...base, crossmint: "passkey" });
    for (const t of [m.en, m.ja]) expect(t).toContain(TERMS);
    expect(m.ja).toContain("法人の業務には使えません");
    expect(approvalMessages(base).ja).not.toContain(TERMS);
  });
});
