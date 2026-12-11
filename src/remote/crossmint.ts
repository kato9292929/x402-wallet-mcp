/**
 * Crossmint wallets on the approval page, and the login that hands Crossmint a JWT (Bring Your Own Auth).
 *
 * Environments (each offered only when its variables are set):
 *   staging     CROSSMINT_CLIENT_API_KEY_STAGING     (ck_staging_...)     Base Sepolia, chain "base-sepolia"
 *   production  CROSSMINT_CLIENT_API_KEY_PRODUCTION  (ck_production_...)  Base,         chain "base"
 * The SDK picks Crossmint's endpoint (staging.crossmint.com / www.crossmint.com) from the key's prefix. The token
 * paid is the one the seller asks for in its 402 (USDC), not chosen here.
 *
 * Login:
 *   - "passkey": AgentPay402's own JWT (RS256), after the user proves a passkey on this domain. The same passkey is the
 *     wallet's signer, so a user makes one passkey, not two. AgentPay402 keeps only the passkey's public key and a
 *     random user id: no email or other personal data. Needs CROSSMINT_PROJECT_ID_<ENV> (the JWT's iss) and
 *     AGENTPAY_JWT_PRIVATE_KEY (the signing key; its public half is served at /.well-known/jwks.json).
 *   - "crossmint-auth": Crossmint Auth's emailed code. Staging only (Crossmint Auth is not offered in production);
 *     used on staging when no project id is set for it.
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as rsaSign, verify as ecVerify, type KeyObject } from "node:crypto";
import { BASE, BASE_SEPOLIA } from "../chains.js";
import type { Store } from "./store.js";

export const CROSSMINT_SDK_PATH = "/crossmint/wallets-1.24.1.js";
export const JWT_AUDIENCE = "crossmint.com";
/** How long a login is kept on the device before the passkey is asked again. The wallet's signer is still the passkey. */
export const JWT_TTL_S = 12 * 3600;
const CHALLENGE_TTL_S = 300;
const CREDENTIAL_TTL_S = 10 * 365 * 86400;

export type CrossmintEnv = "staging" | "production";
export interface CrossmintPage {
  apiKey: string;
  chain: "base-sepolia" | "base";
  env: CrossmintEnv;
  auth: "passkey" | "crossmint-auth";
  sdk: string;
}

const env = (name: string) => process.env[name]?.trim() || undefined;

/** The Crossmint settings for a payment on `network`, or null when Crossmint is not offered there. */
export function crossmintFor(network: string): CrossmintPage | null {
  const which: CrossmintEnv | null = network === BASE_SEPOLIA ? "staging" : network === BASE ? "production" : null;
  if (!which) return null;
  const suffix = which === "staging" ? "STAGING" : "PRODUCTION";
  const apiKey = env(`CROSSMINT_CLIENT_API_KEY_${suffix}`);
  if (!apiKey) return null;
  if (!apiKey.startsWith(which === "staging" ? "ck_staging_" : "ck_production_")) return null;
  const own = !!env(`CROSSMINT_PROJECT_ID_${suffix}`) && !!signingKey();
  if (which === "production" && !own) return null;
  return { apiKey, chain: which === "staging" ? "base-sepolia" : "base", env: which, auth: own ? "passkey" : "crossmint-auth", sdk: CROSSMINT_SDK_PATH };
}

// ------------------------------------------------------------------ JWT (RS256)

const b64url = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");

let cachedKey: { pem: string; key: KeyObject; kid: string } | null = null;
/** The JWT signing key from AGENTPAY_JWT_PRIVATE_KEY (an RSA private key, PEM, or the PEM in base64). */
export function signingKey(): { key: KeyObject; kid: string } | null {
  let pem = env("AGENTPAY_JWT_PRIVATE_KEY");
  if (!pem) return null;
  if (!pem.includes("-----BEGIN")) pem = Buffer.from(pem, "base64").toString("utf8");
  pem = pem.replace(/\\n/g, "\n");
  if (cachedKey?.pem === pem) return cachedKey;
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") return null;
    cachedKey = { pem, key, kid: thumbprint(publicJwk(key)) };
    return cachedKey;
  } catch {
    return null;
  }
}

function publicJwk(key: KeyObject): { kty: string; n: string; e: string } {
  const { kty, n, e } = createPublicKey(key).export({ format: "jwk" }) as { kty: string; n: string; e: string };
  return { kty, n, e };
}

/** RFC 7638 thumbprint, used as the key id. */
function thumbprint(jwk: { kty: string; n: string; e: string }): string {
  return b64url(createHash("sha256").update(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n })).digest());
}

/** The public key set Crossmint verifies the JWT with: /.well-known/jwks.json. */
export function jwks(): { keys: Record<string, string>[] } {
  const k = signingKey();
  if (!k) return { keys: [] };
  return { keys: [{ ...publicJwk(k.key), kid: k.kid, alg: "RS256", use: "sig" }] };
}

export function issueJwt(sub: string, which: CrossmintEnv, now = Date.now()): { jwt: string; exp: number } {
  const k = signingKey();
  const iss = env(`CROSSMINT_PROJECT_ID_${which === "staging" ? "STAGING" : "PRODUCTION"}`);
  if (!k || !iss) throw new PasskeyError("Crossmint login is not set up on this server.", 503);
  const iat = Math.floor(now / 1000);
  const exp = iat + JWT_TTL_S;
  const head = b64url(Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: k.kid })));
  const body = b64url(Buffer.from(JSON.stringify({ iss, sub, aud: JWT_AUDIENCE, iat, nbf: iat - 30, exp })));
  const sig = rsaSign("RSA-SHA256", Buffer.from(`${head}.${body}`), k.key);
  return { jwt: `${head}.${body}.${b64url(sig)}`, exp: exp * 1000 };
}

// ------------------------------------------------------------------ passkey login

export class PasskeyError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

/** What AgentPay402 keeps per passkey: its public key (P-256, decimal coordinates as Crossmint takes them) and a random user id. */
export interface PasskeyRecord {
  sub: string;
  x: string;
  y: string;
  createdAt: number;
}

const K = {
  challenge: (c: string) => `ap:pk:ch:${c}`,
  credential: (id: string) => `ap:pk:cred:${id}`,
};

/** A one-time challenge for a passkey assertion, bound to the approval link it was asked from. */
export async function passkeyChallenge(store: Store, linkId: string): Promise<{ challenge: `0x${string}` }> {
  const c = randomBytes(32);
  await store.set(K.challenge(b64url(c)), { linkId }, CHALLENGE_TTL_S);
  return { challenge: `0x${c.toString("hex")}` };
}

const P256_P = BigInt("0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff");
function coordinate(v: unknown): bigint {
  if (typeof v !== "string" || !/^[0-9]{1,80}$/.test(v)) throw new PasskeyError("Could not read the passkey.");
  const n = BigInt(v);
  if (n <= 0n || n >= P256_P) throw new PasskeyError("Could not read the passkey.");
  return n;
}
const to32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");

function p256Key(x: string, y: string): KeyObject {
  try {
    return createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64url(to32(coordinate(x))), y: b64url(to32(coordinate(y))) }, format: "jwk" });
  } catch (e) {
    if (e instanceof PasskeyError) throw e;
    throw new PasskeyError("This is not a P-256 passkey.");
  }
}

function credentialId(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{16,1024}$/.test(v)) throw new PasskeyError("Could not read the passkey.");
  return v;
}

/**
 * A passkey made on the page (WebAuthn, P-256): kept with a new random user id, and a login for it. The same public
 * key is then given to Crossmint as the wallet's signer, so only this passkey can sign for the wallet.
 */
export async function registerPasskey(store: Store, which: CrossmintEnv, body: { id?: unknown; x?: unknown; y?: unknown }, now = Date.now()) {
  const id = credentialId(body.id);
  p256Key(String(body.x), String(body.y));
  const rec: PasskeyRecord = { sub: `ap_${randomBytes(16).toString("hex")}`, x: String(body.x), y: String(body.y), createdAt: now };
  if (!(await store.setIfAbsent(K.credential(id), rec, CREDENTIAL_TTL_S))) throw new PasskeyError("This passkey is already registered: use it to log in.", 409);
  return { ...issueJwt(rec.sub, which, now), passkey: { id, x: rec.x, y: rec.y } };
}

export interface Assertion {
  id?: unknown;
  authenticatorData?: unknown;
  clientDataJSON?: unknown;
  r?: unknown;
  s?: unknown;
}

/**
 * A login with a passkey kept here: the assertion must be for a challenge issued for this approval link, from this
 * page's origin and domain, with the user verified (fingerprint, face or PIN), and signed by the passkey's key.
 */
export async function loginWithPasskey(store: Store, which: CrossmintEnv, linkId: string, origin: string, a: Assertion, now = Date.now()) {
  const id = credentialId(a.id);
  if (typeof a.authenticatorData !== "string" || !/^0x[0-9a-fA-F]{74,}$/.test(a.authenticatorData)) throw new PasskeyError("Could not read the passkey's answer.");
  if (typeof a.clientDataJSON !== "string" || a.clientDataJSON.length > 4096) throw new PasskeyError("Could not read the passkey's answer.");
  const authData = Buffer.from(a.authenticatorData.slice(2), "hex");
  let client: { type?: string; challenge?: string; origin?: string };
  try {
    client = JSON.parse(a.clientDataJSON);
  } catch {
    throw new PasskeyError("Could not read the passkey's answer.");
  }
  if (client.type !== "webauthn.get") throw new PasskeyError("Could not read the passkey's answer.");
  if (client.origin !== origin) throw new PasskeyError("This passkey answer is for another site.");
  const ch = typeof client.challenge === "string" ? client.challenge : "";
  const issued = ch ? await store.get<{ linkId: string }>(K.challenge(ch)) : null;
  if (!issued || issued.linkId !== linkId) throw new PasskeyError("The login has expired. Press the button again.", 409);
  await store.del(K.challenge(ch));
  const rpId = new URL(origin).hostname;
  if (!authData.subarray(0, 32).equals(createHash("sha256").update(rpId).digest())) throw new PasskeyError("This passkey belongs to another site.");
  const flags = authData[32];
  if (!(flags & 0x01) || !(flags & 0x04)) throw new PasskeyError("The passkey did not verify you (fingerprint, face or PIN). Try again.");
  const rec = await store.get<PasskeyRecord>(K.credential(id));
  if (!rec) throw new PasskeyError("This passkey is not registered here: create a new wallet with it, or choose another passkey.", 404);
  const sig = Buffer.concat([to32(hexInt(a.r)), to32(hexInt(a.s))]);
  const signed = Buffer.concat([authData, createHash("sha256").update(a.clientDataJSON, "utf8").digest()]);
  const ok = ecVerify("sha256", signed, { key: p256Key(rec.x, rec.y), dsaEncoding: "ieee-p1363" }, sig);
  if (!ok) throw new PasskeyError("The passkey's signature did not check out. Nothing was paid.", 401);
  return { ...issueJwt(rec.sub, which, now), passkey: { id, x: rec.x, y: rec.y } };
}

function hexInt(v: unknown): bigint {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new PasskeyError("Could not read the passkey's answer.");
  return BigInt(v);
}
