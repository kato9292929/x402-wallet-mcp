/**
 * Browser code shared by the approval page and the wallet page (/wallet): the passkey login and the Crossmint wallet
 * that passkey signs for. It uses the page's d.crossmint (CrossmintPage, and openOnly on the wallet page), $, msg and
 * post(action, body).
 */
export const CROSSMINT_PASSKEY_JS = `// Passkey login (production): the same passkey logs in to AgentPay402 (which hands Crossmint a JWT) and signs for the
// wallet. The login is kept on this device for a while; the passkey is asked again for every signature.
const CM_KEY = "ap402.crossmint." + (d.crossmint ? d.crossmint.env : "");
function cmSession() {
  try { const s = JSON.parse(localStorage.getItem(CM_KEY) || "null"); return s && s.jwt && s.exp > Date.now() + 120000 ? s : null; } catch { return null; }
}
function cmKnownPasskey() {
  try { const s = JSON.parse(localStorage.getItem(CM_KEY) || "null"); return s && s.passkey ? s.passkey : null; } catch { return null; }
}
async function passkeyLogin(sdk) {
  const keep = (r) => { const s = { jwt: r.jwt, exp: r.exp, passkey: r.passkey }; try { localStorage.setItem(CM_KEY, JSON.stringify(s)); } catch {} return s; };
  const known = cmKnownPasskey();
  // The wallet page only opens a wallet that exists: it never makes a passkey.
  let choice = known || d.crossmint.openOnly ? "use" : null;
  if (!choice) {
    $("cmpk").hidden = false;
    msg("First time on this device? Create a passkey. Already made one (synced from your other device)? Use it.");
    choice = await new Promise((res) => { $("cmpkuse").onclick = () => res("use"); $("cmpknew").onclick = () => res("new"); });
    $("cmpk").hidden = true;
  }
  if (choice === "new") {
    msg("Create a passkey when your device asks…");
    // ox offers only P-256 (ES256, alg -7) in pubKeyCredParams: a passkey made with another algorithm could not sign
    // for the wallet.
    const cred = await sdk.WebAuthnP256.createCredential({
      name: "AgentPay402",
      rp: { id: location.hostname, name: "AgentPay402" },
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    });
    return keep(await post("passkey-register", { passkey: { id: cred.id, x: cred.publicKey.x.toString(), y: cred.publicKey.y.toString() } }));
  }
  const { challenge } = await post("passkey-challenge");
  msg("Log in with your passkey when your device asks…");
  const a = await sdk.WebAuthnP256.sign({ challenge, credentialId: known ? known.id : undefined, rpId: location.hostname, userVerification: "required" });
  return keep(await post("passkey-login", { passkey: {
    id: a.raw.id, authenticatorData: a.metadata.authenticatorData, clientDataJSON: a.metadata.clientDataJSON,
    r: "0x" + a.signature.r.toString(16), s: "0x" + a.signature.s.toString(16),
  } }));
}
async function crossmintPasskeyWallet(sdk) {
  const session = cmSession() || (await passkeyLogin(sdk));
  // The JWT goes in here: setJwt would return a new object and leave this one without a login.
  const crossmint = sdk.createCrossmint({ apiKey: d.crossmint.apiKey, jwt: session.jwt });
  const wallets = sdk.CrossmintWallets.from(crossmint);
  // The login passkey (P-256, made on this domain): the wallet's recovery method and its signer.
  // Crossmint needs its id, name and public key to use this passkey rather than make a new one.
  const passkey = { type: "passkey", id: session.passkey.id, name: "AgentPay402", publicKey: { x: session.passkey.x, y: session.passkey.y } };
  // Signing with it, as Crossmint advises: ox WebAuthnP256.sign with this domain's rpId and user verification.
  const onSignWithPasskey = async (challenge, credentialId) => {
    const a = await sdk.WebAuthnP256.sign({ challenge, credentialId: credentialId || passkey.id, rpId: location.hostname, userVerification: "required" });
    return { signature: { r: "0x" + a.signature.r.toString(16), s: "0x" + a.signature.s.toString(16) }, metadata: a.metadata };
  };
  let wallet, created = false;
  try { wallet = await wallets.getWallet({ chain: d.crossmint.chain }); }
  catch (e) {
    if (d.crossmint.openOnly) {
      // Log in again next time: the login may be the reason.
      try { localStorage.setItem(CM_KEY, JSON.stringify({ passkey: session.passkey })); } catch {}
      throw new Error("Could not open a Crossmint wallet for this passkey" + (e && e.message ? " (" + e.message + ")" : "") + ".");
    }
    wallet = null;
  }
  if (!wallet) {
    msg("Creating your Crossmint wallet with your passkey…");
    try {
      wallet = await wallets.createWallet({ chain: d.crossmint.chain, recoveryMethods: [passkey] });
      created = true;
    } catch (e) {
      // A login Crossmint no longer accepts: log in again next time.
      try { localStorage.setItem(CM_KEY, JSON.stringify({ passkey: session.passkey })); } catch {}
      throw e;
    }
  }
  return { sdk, wallet, evm: sdk.EVMWallet.from(wallet), created, passkey, onSignWithPasskey };
}
// The login passkey is the wallet's admin (its recovery method). It signs as it is: Crossmint refuses to register the
// admin as a delegated signer too ("The wallet admin signer cannot be added as a delegated signer").
const usePasskeySigner = (evm, passkey, onSignWithPasskey) => evm.useSigner({ type: "passkey", id: passkey.id, onSignWithPasskey });`;
