import qrcode from "qrcode-generator";
import { CHAINS } from "../chains.js";
import { APPROVAL_CSS, APPROVAL_FONTS, CHAIN_PARAMS } from "../providers/browser.js";
import { phantomBrowseLink } from "./payments.js";
import { agentName } from "../notice.js";
import { destinationText } from "../x402/near-intents.js";
import { crossmintFor } from "./crossmint.js";
// Pinned with Subresource Integrity: the page needs web3.js only to hand Phantom a transaction object.
const SOLANA_WEB3 = {
    src: "https://cdn.jsdelivr.net/npm/@solana/web3.js@1.99.0/lib/index.iife.min.js",
    integrity: "sha384-DjHoHg45N+L5RZPO5p+uK874TyHExfoonwFDUKKpozAERZGg+SY8y+ntxvWd672b",
};
// Bitcoin Connect (Alby): connects a WebLN / NWC wallet in the browser and pays the invoice; its modal also shows the
// invoice as a QR code for other wallets. Pinned; the wallet connection stays in the browser.
const BITCOIN_CONNECT = "https://cdn.jsdelivr.net/npm/@getalby/bitcoin-connect@3.12.3/+esm";
/** The approval page's own URL as an SVG QR code, so a phone wallet user can open the page on the phone. */
function pageQr(url) {
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}
const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export function messagePage(title, text) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgentPay402</title><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/icon.png" type="image/png" sizes="512x512"><link rel="apple-touch-icon" href="/apple-touch-icon.png">${APPROVAL_FONTS}<style>${APPROVAL_CSS}</style></head><body><main class="card">
<div class="brand">AgentPay402</div><p class="lead" style="font-size:16px;color:var(--ink);margin-top:24px">${esc(title)}</p>
<p class="lead">${esc(text)}</p></main></body></html>`;
}
export function approvalPage(rec, origin) {
    const chain = CHAINS[rec.network];
    const family = chain.family;
    const chainId = family === "evm" ? Number(rec.network.split(":")[1]) : null;
    const pageUrl = `${origin}/approve/${rec.id}?t=${rec.token}`;
    const agent = agentName(rec.clientName);
    const d = {
        id: rec.id,
        token: rec.token,
        family,
        address: rec.payer,
        url: rec.input.url,
        amount: rec.price ?? `${rec.priceUsd} USDC`,
        to: rec.destination?.recipient ?? rec.payTo,
        // NEAR Intents: the wallet sends a transfer to a one-time deposit address, which is asked for when the user presses.
        near: rec.destination ? { receives: destinationText(rec.destination) } : null,
        chainName: chain.name,
        chainId,
        chainParams: chainId ? (CHAIN_PARAMS[chainId] ?? null) : null,
        testnet: chain.testnet,
        expiresAt: rec.expiresAt,
        phantom: family === "solana" ? phantomBrowseLink(pageUrl, origin) : null,
        bitcoinConnect: family === "lightning" ? BITCOIN_CONNECT : null,
        crossmint: (() => {
            const cm = crossmintFor(rec.network);
            // The asset and amount the seller asks for, to check the Crossmint wallet's balance before anything is sent.
            return cm ? { ...cm, asset: rec.asset ?? null, amountAtomic: rec.amount ?? null } : null;
        })(),
        agent: agent.en,
    };
    const json = JSON.stringify(d).replace(/</g, "\\u003c");
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>AgentPay402 — approve a payment</title><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/icon.png" type="image/png" sizes="512x512"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
${APPROVAL_FONTS}
<style>${APPROVAL_CSS}
#approve{flex:2}
.btnlink{flex:1;display:flex;align-items:center;justify-content:center;height:48px;border-radius:12px;border:1px solid var(--line);color:var(--ink);text-decoration:none;font-weight:500}
/* Every button the user presses to go ahead looks like Sign: the rainbow edge and text. */
#lnopen,#lnsend,#cmstart,#cmsend,#cmverify,#cmotpok{font-weight:600;letter-spacing:.01em;color:var(--ink);border:1.5px solid transparent;
background:linear-gradient(#1b1b1e,#1b1b1e) padding-box,linear-gradient(90deg,#ff6a5c,#ffb347,#ffe46b,#7cf2a0,#6fe3ff,#8fa8ff,#c29bff) border-box}
#lnopen span,#lnsend span,#cmstart span,#cmsend span,#cmverify span,#cmotpok span{background:linear-gradient(90deg,#ff6a5c,#ffb347,#ffe46b,#7cf2a0,#6fe3ff,#8fa8ff,#c29bff);-webkit-background-clip:text;background-clip:text;color:transparent}
.applink{display:block;text-align:center;margin-top:12px;font-size:13px;color:var(--muted);text-decoration:underline;text-underline-offset:3px}
.applink:hover{color:var(--ink)}
#msg.paid{font-weight:600;font-size:16px;background:linear-gradient(90deg,#ff6a5c,#ffb347,#ffe46b,#7cf2a0,#6fe3ff,#8fa8ff,#c29bff);-webkit-background-clip:text;background-clip:text;color:transparent}
</style></head><body>
<main class="card">
<div class="brand">AgentPay402</div>
<div class="site"><span class="host" id="host"></span></div>
<p class="lead">${esc(agent.enStart)} wants to pay for this API</p>
<div class="amount"><b id="amount"></b><span id="chain"></span></div>
<dl class="rows">
<div class="r"><dt>${rec.destination ? "Seller" : "Pay to"}</dt><dd id="to"></dd></div>
<div class="r"><dt>From</dt><dd id="from"></dd></div>
<div class="r"><dt>API</dt><dd id="url"></dd></div>
</dl>
${rec.destination
        ? `<dl class="rows" id="near" style="margin-top:12px" hidden>
<div class="r"><dt>You send</dt><dd id="nsend"></dd></div>
<div class="r"><dt>To (one-time deposit address)</dt><dd id="nto"></dd></div>
<div class="r"><dt>Seller receives</dt><dd id="nrecv"></dd></div>
<div class="r"><dt>Refunds go to</dt><dd id="nrefund"></dd></div>
<div class="r"><dt>Send before</dt><dd id="nuntil"></dd></div>
</dl>`
        : ""}
<p id="testnet" class="warn" hidden>Testnet: no real money moves.</p>
${family === "lightning"
        ? `<div id="lnhow" class="lead" style="text-align:left">
<p style="margin:16px 0 8px;color:var(--ink)">Paying with a phone wallet (Wallet of Satoshi, Phoenix, …)?</p>
<p style="margin:0 0 10px">Scan this with the phone's <b>camera</b> (not the wallet's scanner) to open this page on the phone: you pay and paste the preimage on the same phone.</p>
<div style="width:184px;margin:0 auto 14px;background:#fff;border-radius:10px;padding:6px">${pageQr(pageUrl)}</div>
</div>`
        : ""}
<div id="ln" hidden>
<p class="lead" id="lnfee"></p>

<div class="btns" style="margin-top:6px"><a id="lnopen" class="btnlink"><span>1. Pay in a wallet app on this device</span></a></div>
<p class="lead" style="margin-top:14px">After paying in a wallet app, copy the payment's preimage there (Wallet of Satoshi: open the payment, then Advanced) and paste it here:</p>
<textarea id="lninvoice" readonly rows="3" style="width:100%;font:12px ui-monospace,monospace;background:transparent;color:var(--muted);border:1px solid var(--line);border-radius:8px;padding:8px"></textarea>
<input id="lnpreimage" placeholder="preimage (64 hex characters)" autocomplete="off" style="width:100%;margin-top:8px;font:13px ui-monospace,monospace;background:transparent;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px">
<div class="btns"><button id="lnsend"><span>2. Send preimage</span></button></div>
</div>
<div class="btns"><button id="reject">Reject</button><button id="approve"><span>Sign</span></button></div>
<div id="cm" hidden style="margin-top:12px">
<div class="btns" style="margin-top:0"><button id="cmstart" style="flex:1"><span id="cmlabel">Sign with Crossmint (email / passkey)</span></button></div>
<div id="cmpk" hidden style="margin-top:10px">
<p class="lead" style="margin:0 0 6px">Crossmint wallet with a passkey. AgentPay402 keeps only the passkey's public key: no email.</p>
<div class="btns" style="margin-top:0"><button id="cmpkuse"><span>Use my passkey</span></button><button id="cmpknew"><span>Create a passkey (first time)</span></button></div>
</div>
<div id="cmfund" hidden style="margin-top:14px;padding:14px;border:1px solid var(--line);border-radius:12px;text-align:left">
<p id="cmfundhow" style="margin:0 0 10px;font-size:14px;line-height:1.6"></p>
<div id="cmaddr" style="font:13px/1.6 ui-monospace,monospace;word-break:break-all;user-select:all"></div>
<div class="btns" style="margin-top:10px"><button id="cmcopy" style="flex:1;background:transparent;color:var(--ink);border:1px solid var(--line)">Copy address</button></div>
</div>
<div id="cmlogin" hidden style="margin-top:10px">
<input id="cmemail" type="email" placeholder="Your email (Crossmint sends a code)" autocomplete="email" style="width:100%;font:14px inherit;background:transparent;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px">
<div class="btns"><button id="cmsend"><span>Send code</span></button></div>
<input id="cmcode" hidden placeholder="Code from the email" autocomplete="one-time-code" inputmode="numeric" style="width:100%;margin-top:8px;font:14px inherit;background:transparent;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px">
<div class="btns" id="cmverifyrow" hidden><button id="cmverify"><span>Log in</span></button></div>
<div id="cmsignerrow" hidden style="margin-top:10px">
<p class="lead" style="margin:0 0 6px">New wallet: how do you want to sign?</p>
<label style="display:block;margin:4px 0"><input type="radio" name="cmsigner" value="passkey" checked> Passkey (this device's fingerprint / face / PIN)</label>
<label style="display:block;margin:4px 0"><input type="radio" name="cmsigner" value="email"> A code emailed to you each time</label>
</div>
<div id="cmotprow" hidden style="margin-top:8px">
<input id="cmotp" placeholder="Code Crossmint emailed you to sign" autocomplete="one-time-code" inputmode="numeric" style="width:100%;font:14px inherit;background:transparent;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px">
<div class="btns"><button id="cmotpok"><span>Confirm code</span></button></div>
</div>
</div>
</div>
<p id="msg"></p>
<a id="applink" class="applink" hidden>On a phone: open in the Phantom app</a>
</main>
${family === "solana" ? `<script src="${SOLANA_WEB3.src}" integrity="${SOLANA_WEB3.integrity}" crossorigin="anonymous"></script>` : ""}
<script>
const d = ${json};
const AGENT = d.agent;
const $ = (id) => document.getElementById(id);
const short = (a) => (a && a.length > 16 ? a.slice(0, 6) + "…" + a.slice(-6) : a || "unknown");
const setFull = (id, text, full) => { $(id).textContent = text; if (full) $(id).title = full; };
$("host").textContent = new URL(d.url).host;
$("amount").textContent = d.amount;
$("chain").textContent = d.family === "lightning" ? "on Lightning (+ routing fee)" : "on " + d.chainName;
if (d.family === "lightning") { $("approve").querySelector("span").textContent = "Pay"; }
setFull("to", short(d.to), d.to);
setFull("from", d.family === "lightning" ? "Your Lightning wallet" : d.address ? short(d.address) : "The wallet you connect", d.address);
setFull("url", new URL(d.url).pathname, d.url);
$("testnet").hidden = !d.testnet;
const sol = (window.phantom && window.phantom.solana) || window.solana;
if (d.phantom) { $("applink").href = d.phantom; $("applink").hidden = false; }
const msg = (t, cls = "") => { $("msg").textContent = t; $("msg").className = cls; };
const finish = (t, cls = "ok") => {
  msg(t, cls);
  $("approve").disabled = $("reject").disabled = true;
  if (cls === "ok") celebrate();
};
// Paid: the message in the rainbow, a short burst of confetti (none when the device asks for reduced motion).
function celebrate() {
  $("msg").classList.add("paid");
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const c = document.createElement("canvas");
  c.setAttribute("aria-hidden", "true");
  Object.assign(c.style, { position: "fixed", inset: "0", width: "100%", height: "100%", pointerEvents: "none", zIndex: "50" });
  document.body.appendChild(c);
  const dpr = window.devicePixelRatio || 1;
  const W = (c.width = innerWidth * dpr), H = (c.height = innerHeight * dpr);
  const g = c.getContext("2d");
  const colors = ["#ff6a5c", "#ffb347", "#ffe46b", "#7cf2a0", "#6fe3ff", "#8fa8ff", "#c29bff"];
  const bits = [];
  for (const side of [0, 1]) {
    for (let i = 0; i < 90; i++) {
      // From both lower corners, upwards and towards the middle.
      const a = 0.35 + Math.random() * 0.55;
      const v = (9 + Math.random() * 9) * dpr;
      bits.push({ x: side ? W : 0, y: H * 0.75, vx: (side ? -1 : 1) * Math.cos(a) * v, vy: -Math.sin(a) * v * 1.6, s: (5 + Math.random() * 6) * dpr, r: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4, col: colors[(Math.random() * colors.length) | 0] });
    }
  }
  const t0 = performance.now();
  (function frame(now) {
    const t = now - t0;
    g.clearRect(0, 0, W, H);
    for (const b of bits) {
      b.vy += 0.35 * dpr; b.vx *= 0.99; b.vy *= 0.99; b.x += b.vx; b.y += b.vy; b.r += b.vr;
      g.save(); g.translate(b.x, b.y); g.rotate(b.r); g.globalAlpha = Math.max(0, 1 - t / 2600);
      g.fillStyle = b.col; g.fillRect(-b.s / 2, -b.s / 4, b.s, b.s / 2); g.restore();
    }
    if (t < 2600) requestAnimationFrame(frame); else c.remove();
  })(t0);
}
async function post(action, body = {}) {
  const r = await fetch("/api/approve/" + d.id + "/" + action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ t: d.token, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || "Something went wrong."); e.status = r.status; throw e; }
  return j;
}
function b58(bytes) {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
  return s;
}
async function connectSolana() {
  if (!sol) throw new Error(d.phantom ? "Phantom was not found. On a phone, open this page in the Phantom app with the link below." : "Phantom was not found.");
  const { publicKey } = await sol.connect();
  const me = publicKey.toString();
  if (d.address && me !== d.address) throw new Error("Select " + d.address + " in Phantom, then press Sign again.");
  d.address = me; setFull("from", short(me), me);
  return async (req) => {
    const tx = solanaWeb3.VersionedTransaction.deserialize(Uint8Array.from(atob(req.wireTx), (c) => c.charCodeAt(0)));
    const signed = await sol.signTransaction(tx);
    const i = signed.message.staticAccountKeys.findIndex((k) => k.toString() === d.address);
    if (i < 0 || !signed.signatures[i]) throw new Error("The signature was not found.");
    // Phantom may add its Lighthouse safety instructions; the server checks what changed.
    let bin = ""; for (const x of signed.serialize()) bin += String.fromCharCode(x);
    return { signature: b58(signed.signatures[i]), signedTx: btoa(bin) };
  };
}
async function connectEvm() {
  const eth = window.ethereum;
  if (!eth) throw new Error("No browser wallet (Rabby, MetaMask, …) was found.");
  const accounts = await eth.request({ method: "eth_requestAccounts" });
  const acct = d.address ? accounts.find((a) => a.toLowerCase() === d.address.toLowerCase()) : accounts[0];
  if (!acct) throw new Error("Select " + d.address + " in your wallet, then press Sign again.");
  d.address = acct; setFull("from", short(acct), acct);
  const hex = "0x" + d.chainId.toString(16);
  try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] }); }
  catch (e) {
    if (e && e.code === 4902 && d.chainParams) await eth.request({ method: "wallet_addEthereumChain", params: [d.chainParams] });
    else throw e;
  }
  return async (req) => {
    if (req.approval) {
      // Permit2 (first payment with this token): approve Permit2 up to the 24-hour limit, then sign the payment.
      msg("First time with this token: approve Permit2 in your wallet (a transaction; you pay its gas)…");
      const tx = await eth.request({ method: "eth_sendTransaction", params: [{ from: acct, to: req.approval.to, data: req.approval.data }] });
      msg("Waiting for the approval to be confirmed…");
      for (let i = 0; ; i++) {
        const r = await eth.request({ method: "eth_getTransactionReceipt", params: [tx] }).catch(() => null);
        if (r && r.status === "0x1") break;
        if (r && r.status === "0x0") throw new Error("The Permit2 approval failed on chain. Nothing was paid.");
        if (i > 60) throw new Error("The Permit2 approval was not confirmed in time. Nothing was paid; press Sign again.");
        await new Promise((res) => setTimeout(res, 2000));
      }
      msg("Approve the payment in your wallet…");
    }
    return { signature: await eth.request({ method: "eth_signTypedData_v4", params: [acct, req.typedData] }) };
  };
}
async function sha256Hex(hexStr) {
  const bytes = new Uint8Array(hexStr.match(/../g).map((h) => parseInt(h, 16)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
let lnSent = false;
async function sendPreimage(req, preimage) {
  if (lnSent) return;
  preimage = String(preimage || "").trim().toLowerCase();
  if (!preimage) {
    msg("No payment proof (preimage) came back from the wallet. If you paid, open the payment in your wallet (in Wallet of Satoshi: Advanced), copy its preimage and paste it below. Nothing was sent to the seller yet.", "err");
    return;
  }
  // Checked here and again on the server: only a preimage that hashes to the invoice's payment hash is sent.
  if (!/^[0-9a-f]{64}$/.test(preimage) || (await sha256Hex(preimage)) !== req.paymentHash) {
    msg("That preimage is not this invoice's (it must be 64 hex characters from this payment's details). Nothing was sent to the seller.", "err");
    return;
  }
  lnSent = true;
  $("lnsend").disabled = true;
  msg("Paid. Getting the data…");
  const r = await post("sign", { signature: preimage });
  if (r.status === "fulfilled" || r.status === "recovered_by_retry") finish("Paid. Go back to " + AGENT + " and say you approved.");
  else finish("Paid, but the seller did not deliver (" + r.status + "). Lightning has no refund; the proof of payment is kept. Go back to " + AGENT + " and say you approved.", "err");
}
async function payLightning() {
  msg("Preparing the invoice…");
  const req = await post("build", {});
  $("ln").hidden = false;
  $("lninvoice").value = req.invoice;
  $("lnopen").href = "lightning:" + req.invoice;
  $("lnfee").textContent = "Routing fees follow your wallet's settings and are added on top; up to " + req.maxFeeSats + " sats are counted against your daily limit, which for Lightning is kept per connection to " + AGENT + ", not per wallet. Lightning payments cannot be refunded.";
  $("lnsend").onclick = () => sendPreimage(req, $("lnpreimage").value).catch((e) => { lnSent = false; $("lnsend").disabled = false; msg(e.message, "err"); });
  // The confirmed way only: pay in a wallet app on this device, then paste the preimage. (Connecting an NWC / WebLN
  // wallet is not offered until it has been confirmed with a real payment.)
  $("approve").hidden = true;
  msg("Pay with the button above, then paste the preimage.");
}
$("reject").onclick = async () => {
  try { await post("reject"); finish("Rejected. Nothing was paid. Go back to " + AGENT + ".", ""); }
  catch (e) { msg(e.message, "err"); }
};
// Crossmint: log in (a passkey, or on staging an emailed code), use the user's own wallet (its signer is the user's
// passkey or email code; AgentPay402 holds no key), deploy it once before its first payment, then sign the same payment.
if (d.crossmint && d.family === "evm") $("cm").hidden = false;
const radioSigner = () => (document.querySelector('input[name="cmsigner"]:checked') || {}).value || "passkey";
function waitClick(id) { return new Promise((res) => { $(id).onclick = () => res(); }); }
if (d.crossmint && d.crossmint.auth === "passkey") $("cmlabel").textContent = "Sign with Crossmint (passkey)";
// Passkey login (production): the same passkey logs in to AgentPay402 (which hands Crossmint a JWT) and signs for the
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
  let choice = known ? "use" : null;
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
  // The login passkey (P-256, made on this domain): the wallet's recovery method and, once registered, its signer.
  // Crossmint needs its id, name and public key to use this passkey rather than make a new one.
  const passkey = { type: "passkey", id: session.passkey.id, name: "AgentPay402", publicKey: { x: session.passkey.x, y: session.passkey.y } };
  // Signing with it, as Crossmint advises: ox WebAuthnP256.sign with this domain's rpId and user verification.
  const onSignWithPasskey = async (challenge, credentialId) => {
    const a = await sdk.WebAuthnP256.sign({ challenge, credentialId: credentialId || passkey.id, rpId: location.hostname, userVerification: "required" });
    return { signature: { r: "0x" + a.signature.r.toString(16), s: "0x" + a.signature.s.toString(16) }, metadata: a.metadata };
  };
  let wallet, created = false;
  try { wallet = await wallets.getWallet({ chain: d.crossmint.chain }); } catch { wallet = null; }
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
// The login passkey is the wallet's recovery method; as Crossmint advises, it is also registered as the wallet's signer
// (addSigner with its id and public key, so no new passkey is made), approved by the same passkey, then used to sign.
async function usePasskeySigner(wallet, passkey, onSignWithPasskey) {
  const locator = "passkey:" + passkey.id;
  const list = await wallet.signers().catch(() => []);
  const mine = list.find((s) => s.locator === locator);
  if (!mine || (mine.status !== "active" && mine.status !== "success")) {
    msg("One-time setup: registering your passkey as the wallet's signer (your device asks for it)…");
    // Approved by the same passkey, the wallet's recovery method.
    await wallet.useRecoveryMethod({ type: "passkey", id: passkey.id, onSignWithPasskey });
    await wallet.addSigner({ type: "passkey", id: passkey.id, name: passkey.name, publicKey: passkey.publicKey });
  }
  await wallet.useSigner({ type: "passkey", id: passkey.id, onSignWithPasskey });
}
async function crossmintWallet() {
  const sdk = await import(d.crossmint.sdk);
  if (d.crossmint.auth === "passkey") return crossmintPasskeyWallet(sdk);
  const crossmint = sdk.createCrossmint({ apiKey: d.crossmint.apiKey });
  const auth = sdk.CrossmintAuthClient.from(crossmint);
  $("cmlogin").hidden = false;
  let jwt = null;
  try { const m = await auth.handleRefreshAuthMaterial(); jwt = m && m.jwt; } catch {}
  let email = null;
  if (!jwt) {
    msg("Enter your email: Crossmint sends you a one-time code.");
    await waitClick("cmsend");
    email = $("cmemail").value.trim();
    const sent = await auth.sendEmailOtp(email);
    $("cmcode").hidden = false; $("cmverifyrow").hidden = false;
    msg("Enter the code Crossmint emailed to " + email + ".");
    await waitClick("cmverify");
    const secret = await auth.confirmEmailOtp(email, sent.emailId, $("cmcode").value.trim());
    const m = await auth.handleRefreshAuthMaterial(secret);
    jwt = m && m.jwt;
    if (!jwt) throw new Error("Crossmint login failed. Nothing was paid.");
    if (m.user && m.user.email) email = m.user.email;
  }
  const wallets = sdk.CrossmintWallets.from(crossmint.setJwt(jwt));
  const options = {
    callbacks: {
      onAuthRequired: async (_type, _locator, needsAuth, sendOtp, verifyOtp, reject) => {
        if (!needsAuth) return;
        await sendOtp();
        $("cmotprow").hidden = false;
        msg("Crossmint emailed you a code to sign: enter it below.");
        await waitClick("cmotpok");
        try { await verifyOtp($("cmotp").value.trim()); } catch (e) { reject(); throw e; }
        $("cmotprow").hidden = true;
      },
    },
  };
  let wallet, created = false;
  try { wallet = await wallets.getWallet({ chain: d.crossmint.chain, options }); } catch { wallet = null; }
  if (!wallet) {
    $("cmsignerrow").hidden = false;
    msg("No Crossmint wallet yet: choose how to sign, then press the Crossmint button again.");
    await waitClick("cmstart");
    const kind = radioSigner();
    const recovery = kind === "email" ? { type: "email", email } : { type: "passkey", name: "AgentPay402" };
    msg(kind === "passkey" ? "Create a passkey when your browser asks…" : "Creating your wallet…");
    wallet = await wallets.createWallet({ chain: d.crossmint.chain, recoveryMethods: [recovery], options });
    created = true;
    $("cmsignerrow").hidden = true;
  }
  return { sdk, wallet, evm: sdk.EVMWallet.from(wallet), created };
}
// A wallet without enough to pay is the normal next step, not a failure: where to send, with the address to copy. A
// wallet made just now is celebrated.
function fundWallet(addr, created) {
  const token = d.amount.split(" ").pop();
  $("cmfundhow").textContent = "Next: send " + token + " on " + d.chainName + " to this address (at least " + d.amount + "), then press the Crossmint button again. If this link has expired by then, ask " + AGENT + " for a new one.";
  $("cmaddr").textContent = addr;
  $("cmcopy").textContent = "Copy address";
  $("cmcopy").onclick = async () => {
    try { await navigator.clipboard.writeText(addr); $("cmcopy").textContent = "Copied"; }
    catch { getSelection().selectAllChildren($("cmaddr")); }
  };
  $("cmfund").hidden = false;
  $("cmstart").disabled = $("approve").disabled = false;
  msg(created ? "Your Crossmint wallet is ready!" : "Your Crossmint wallet needs " + token + " first. Nothing was paid.");
  if (created) celebrate();
}
$("cmstart").onclick = async () => {
  $("cmstart").disabled = $("approve").disabled = true;
  try {
    msg("Loading Crossmint…");
    const { wallet, evm, created, passkey, onSignWithPasskey } = await crossmintWallet();
    const addr = evm.address;
    if (d.address && d.address.toLowerCase() !== addr.toLowerCase()) throw new Error("This link pays from " + d.address + ", not your Crossmint wallet " + addr + ".");
    d.address = addr; setFull("from", short(addr) + " (Crossmint)", addr);
    // Enough of the asset first: nothing is sent, and the wallet is not put on chain, for a payment it cannot make.
    if (d.crossmint.asset && d.crossmint.amountAtomic) {
      const bal = await evm.getViemClient().readContract({
        address: d.crossmint.asset,
        abi: [{ name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ name: "", type: "uint256" }] }],
        functionName: "balanceOf", args: [addr],
      }).catch(() => null);
      if (bal !== null && BigInt(bal) < BigInt(d.crossmint.amountAtomic)) {
        fundWallet(addr, created);
        return;
      }
    }
    $("cmfund").hidden = true;
    if (passkey) await usePasskeySigner(wallet, passkey, onSignWithPasskey);
    // A new wallet is not on chain yet, and sellers cannot check its signature then: deploy it once (a 0-value
    // transaction to itself), before its first payment. Registering the signer usually deploys it already.
    let setupTx = null;
    const code = await evm.getViemClient().getCode({ address: addr }).catch(() => null);
    if (!code || code === "0x") {
      msg("One-time setup: putting your Crossmint wallet on chain (a transaction with no value)…");
      const tx = await evm.sendTransaction({ to: addr, value: 0n });
      setupTx = (tx && (tx.hash || tx.transactionHash)) || null;
      for (let i = 0; i < 30; i++) {
        const c = await evm.getViemClient().getCode({ address: addr }).catch(() => null);
        if (c && c !== "0x") break;
        if (i === 29) throw new Error("The wallet setup was not confirmed in time. Nothing was paid; press the Crossmint button again.");
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    msg("Preparing the payment…");
    const req = await post("build", { payer: addr });
    if (req.payTo && req.payTo !== d.to) { d.to = req.payTo; setFull("to", short(req.payTo), req.payTo); }
    const td = JSON.parse(req.typedData);
    delete td.types.EIP712Domain;
    msg("Approve the payment in Crossmint…");
    const res = await evm.signTypedData({ domain: td.domain, types: td.types, primaryType: td.primaryType, message: td.message, chain: d.crossmint.chain });
    const signature = typeof res === "string" ? res : res && res.signature;
    if (!signature) throw new Error("Crossmint returned no signature. Nothing was paid.");
    msg("Paying…");
    const r = await post("sign", { signature, setupTx });
    if (r.status === "fulfilled" || r.status === "recovered_by_retry") finish("Paid. Go back to " + AGENT + " and say you approved.");
    else finish("Result: " + r.status + (r.refusal_reason || r.seller_error ? " (" + (r.refusal_reason || r.seller_error) + ")" : "") + ". Go back to " + AGENT + " and say you approved.", r.paid === false ? "" : "err");
  } catch (e) {
    $("cmstart").disabled = $("approve").disabled = false;
    msg("Not signed: " + (e && e.message ? e.message : e), "err");
  }
};
// Lightning: the invoice is shown as the page opens (preparing it pays nothing; it re-checks the seller's terms),
// so steps 1 and 2 are on the page from the start. Pay stays only to try again if preparing it failed.
if (d.family === "lightning") {
  $("approve").hidden = true;
  // A link that has already ended (paid, rejected or expired, e.g. a tab opened again) says so, with no button to press.
  payLightning().catch((e) => { if (e.status === 410) return finish(e.message, ""); $("approve").hidden = false; $("approve").disabled = false; msg(e.message, "err"); });
}
// NEAR Intents: the first press gets the deposit address and shows every detail, the second sends the transfer. The
// transaction is kept on this device first, so a reload reports the same one and never sends again.
const NEAR_KEY = "ap402.deposit." + d.id;
let nearReq = null, nearTx = null;
if (d.near) {
  try { nearTx = localStorage.getItem(NEAR_KEY); } catch {}
  $("amount").textContent = "about " + d.amount;
  $("approve").querySelector("span").textContent = "Show payment details";
}
function showNear(req) {
  $("amount").textContent = req.amount;
  $("nsend").textContent = req.amount + " on " + d.chainName;
  setFull("nto", short(req.depositAddress), req.depositAddress);
  $("nrecv").textContent = req.sellerReceives;
  setFull("nrefund", short(req.refundTo) + " on " + d.chainName, req.refundTo);
  $("nuntil").textContent = new Date(req.deadline).toLocaleTimeString();
  $("near").hidden = false;
}
const keepNear = (v) => { try { v ? localStorage.setItem(NEAR_KEY, v) : localStorage.removeItem(NEAR_KEY); } catch {} };
async function reportNear() {
  $("approve").disabled = $("reject").disabled = true;
  const back = "Go back to " + AGENT + " and say you approved.";
  msg("Sent. Waiting for the delivery to the seller (about 30 seconds)…");
  for (let i = 0; i < 5; i++) {
    let r;
    try { r = await post("sign", { signature: nearTx }); }
    catch (e) {
      // The result was already fetched in the chat, or the link has ended.
      if (e.status === 410) return finish(e.message, "");
      r = { status: "processing" };
    }
    if (r.status === "fulfilled") return finish("Paid. " + back);
    if (r.status !== "processing") return finish((r.message || "Result: " + r.status) + " " + back, r.paid === false ? "" : "err");
    await new Promise((res) => setTimeout(res, 4000));
  }
  finish("Sent. The delivery is not finished yet; it is checked again in the chat. Do not send again. " + back, "");
}
async function payNear() {
  if (nearTx) return reportNear();
  msg("Checking your wallet…");
  await connectEvm();
  if (!nearReq) {
    msg("Getting the deposit address…");
    nearReq = await post("build", { payer: d.address });
    showNear(nearReq);
    if (nearReq.sentTx) { nearTx = nearReq.sentTx; return reportNear(); }
    $("approve").querySelector("span").textContent = "Send";
    $("approve").disabled = false;
    msg("Nothing has been sent yet. Check the details above, then press Send.");
    return;
  }
  if (d.address.toLowerCase() !== nearReq.refundTo.toLowerCase()) throw new Error("Select " + nearReq.refundTo + " in your wallet, then press Send again.");
  if (nearReq.deadline - Date.now() < 60000) return finish("The time to send has passed. Nothing was sent. Ask " + AGENT + " for a new link.", "err");
  msg("Confirm the transfer in your wallet…");
  $("reject").disabled = true;
  keepNear("asked");
  try {
    nearTx = await window.ethereum.request({ method: "eth_sendTransaction", params: [{ from: d.address, to: nearReq.deposit.to, data: nearReq.deposit.data }] });
  } catch (e) { keepNear(null); $("reject").disabled = false; throw e; }
  keepNear(nearTx);
  return reportNear();
}
// Reloaded while the wallet was asking: whether it sent is not known here, so this page does not offer to send again.
if (nearTx === "asked") finish("The transfer may already have been sent: check your wallet's history. Go back to " + AGENT + " and ask for the result. If nothing was sent, ask for a new link.", "");
else if (d.near && nearTx) reportNear();
$("approve").onclick = async () => {
  $("approve").disabled = true;
  try {
    if (d.near) { await payNear(); return; }
    if (d.family === "lightning") { await payLightning(); return; }
    msg("Checking your wallet…");
    const sign = d.family === "solana" ? await connectSolana() : await connectEvm();
    msg("Preparing the payment…");
    const req = await post("build", { payer: d.address });
    if (req.payTo && req.payTo !== d.to) {
      // The seller gave a new pay-to address (same amount and network): show it before the wallet asks.
      d.to = req.payTo; setFull("to", short(req.payTo), req.payTo);
      msg("The seller's pay-to address changed to " + short(req.payTo) + ". Check it in your wallet before you approve.");
      await new Promise((r) => setTimeout(r, 1500));
    }
    msg("Approve it in your wallet…");
    const signed = await sign(req);
    msg("Paying…");
    const r = await post("sign", signed);
    if (r.status === "fulfilled" || r.status === "recovered_by_retry") finish("Paid. Go back to " + AGENT + " and say you approved.");
    else if (r.status === "unconfirmed") finish("Sent, but whether the payment landed could not be confirmed yet, so it is not shown as paid. Go back to " + AGENT + " and say you approved: it is checked again there.", "");
    else if (r.status === "processing") finish("Sent. The seller has not answered yet, so the result will be checked later. Go back to " + AGENT + " and say you approved.", "");
    else finish("Result: " + r.status + (r.refusal_reason || r.seller_error ? " (" + (r.refusal_reason || r.seller_error) + ")" : "") + (r.wallet_changes ? " · " + r.wallet_changes : "") + ". Go back to " + AGENT + " and say you approved.", r.paid === false ? "" : "err");
  } catch (e) {
    $("approve").disabled = false;
    msg("Not signed: " + (e && e.message ? e.message : e), "err");
  }
};
</script></body></html>`;
}
