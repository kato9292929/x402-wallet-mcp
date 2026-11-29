import qrcode from "qrcode-generator";
import { CHAINS } from "../chains.js";
import { APPROVAL_CSS, APPROVAL_FONTS, CHAIN_PARAMS } from "../providers/browser.js";
import { phantomBrowseLink, type PendingRecord } from "./payments.js";

// Pinned with Subresource Integrity: the page needs web3.js only to hand Phantom a transaction object.
const SOLANA_WEB3 = {
  src: "https://cdn.jsdelivr.net/npm/@solana/web3.js@1.99.0/lib/index.iife.min.js",
  integrity: "sha384-DjHoHg45N+L5RZPO5p+uK874TyHExfoonwFDUKKpozAERZGg+SY8y+ntxvWd672b",
};

// Bitcoin Connect (Alby): connects a WebLN / NWC wallet in the browser and pays the invoice; its modal also shows the
// invoice as a QR code for other wallets. Pinned; the wallet connection stays in the browser.
const BITCOIN_CONNECT = "https://cdn.jsdelivr.net/npm/@getalby/bitcoin-connect@3.12.3/+esm";

/** The approval page's own URL as an SVG QR code, so a phone wallet user can open the page on the phone. */
function pageQr(url: string): string {
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function messagePage(title: string, text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgentPay402</title><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/icon.png" type="image/png" sizes="512x512"><link rel="apple-touch-icon" href="/apple-touch-icon.png">${APPROVAL_FONTS}<style>${APPROVAL_CSS}</style></head><body><main class="card">
<div class="brand">AgentPay402</div><p class="lead" style="font-size:16px;color:var(--ink);margin-top:24px">${esc(title)}</p>
<p class="lead">${esc(text)}</p></main></body></html>`;
}

export function approvalPage(rec: PendingRecord, origin: string): string {
  const chain = CHAINS[rec.network];
  const family = chain.family;
  const chainId = family === "evm" ? Number(rec.network.split(":")[1]) : null;
  const pageUrl = `${origin}/approve/${rec.id}?t=${rec.token}`;
  const d = {
    id: rec.id,
    token: rec.token,
    family,
    address: rec.payer,
    url: rec.input.url,
    amount: rec.price ?? `${rec.priceUsd} USDC`,
    to: rec.payTo,
    chainName: chain.name,
    chainId,
    chainParams: chainId ? (CHAIN_PARAMS[chainId] ?? null) : null,
    testnet: chain.testnet,
    expiresAt: rec.expiresAt,
    phantom: family === "solana" ? phantomBrowseLink(pageUrl, origin) : null,
    bitcoinConnect: family === "lightning" ? BITCOIN_CONNECT : null,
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
.applink{display:block;text-align:center;margin-top:12px;font-size:13px;color:var(--muted);text-decoration:underline;text-underline-offset:3px}
.applink:hover{color:var(--ink)}
</style></head><body>
<main class="card">
<div class="brand">AgentPay402</div>
<div class="site"><span class="host" id="host"></span></div>
<p class="lead">Claude wants to pay for this API</p>
<div class="amount"><b id="amount"></b><span id="chain"></span></div>
<dl class="rows">
<div class="r"><dt>Pay to</dt><dd id="to"></dd></div>
<div class="r"><dt>From</dt><dd id="from"></dd></div>
<div class="r"><dt>API</dt><dd id="url"></dd></div>
</dl>
<p id="testnet" class="warn" hidden>Testnet: no real money moves.</p>
${
  family === "lightning"
    ? `<div id="lnhow" class="lead" style="text-align:left">
<p style="margin:16px 0 8px;color:var(--ink)">Paying with a phone wallet (Wallet of Satoshi, Phoenix, …)?</p>
<p style="margin:0 0 10px">Scan this to open this page on the phone, and press Pay there: you pay and paste the preimage on the same phone.</p>
<div style="width:184px;margin:0 auto 14px;background:#fff;border-radius:10px;padding:6px">${pageQr(pageUrl)}</div>
<p style="margin:0 0 4px;color:var(--ink)">Paying on this computer?</p>
<p style="margin:0">Press Pay and connect a wallet that supports NWC or WebLN (Alby Hub, the Alby extension, …): the payment proof comes back to this page by itself.</p>
</div>`
    : ""
}
<div id="ln" hidden>
<p class="lead" id="lnfee"></p>

<div class="btns" style="margin-top:6px"><a id="lnopen" class="btnlink"><span>Pay in a wallet app on this device</span></a></div>
<div class="btns" style="margin-top:8px"><button id="lnconnect"><span>Connect a wallet (NWC / WebLN)</span></button></div>
<p class="lead" style="margin-top:14px">After paying in a wallet app, copy the payment's preimage there (Wallet of Satoshi: open the payment, then Advanced) and paste it here:</p>
<textarea id="lninvoice" readonly rows="3" style="width:100%;font:12px ui-monospace,monospace;background:transparent;color:var(--muted);border:1px solid var(--line);border-radius:8px;padding:8px"></textarea>
<input id="lnpreimage" placeholder="preimage (64 hex characters)" autocomplete="off" style="width:100%;margin-top:8px;font:13px ui-monospace,monospace;background:transparent;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px">
<div class="btns"><button id="lnsend"><span>Send preimage</span></button></div>
</div>
<div class="btns"><button id="reject">Reject</button><button id="approve"><span>Sign</span></button></div>
<p id="msg"></p>
<a id="applink" class="applink" hidden>On a phone: open in the Phantom app</a>
</main>
${family === "solana" ? `<script src="${SOLANA_WEB3.src}" integrity="${SOLANA_WEB3.integrity}" crossorigin="anonymous"></script>` : ""}
<script>
const d = ${json};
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
const finish = (t, cls = "ok") => { msg(t, cls); $("approve").disabled = $("reject").disabled = true; };
async function post(action, body = {}) {
  const r = await fetch("/api/approve/" + d.id + "/" + action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ t: d.token, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Something went wrong.");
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
  if (r.status === "fulfilled" || r.status === "recovered_by_retry") finish("Paid. Go back to Claude and say you approved.");
  else finish("Paid, but the seller did not deliver (" + r.status + "). Lightning has no refund; the proof of payment is kept. Go back to Claude and say you approved.", "err");
}
async function payLightning() {
  msg("Preparing the invoice…");
  const req = await post("build", {});
  $("ln").hidden = false;
  $("lninvoice").value = req.invoice;
  $("lnopen").href = "lightning:" + req.invoice;
  $("lnfee").textContent = "Routing fees follow your wallet's settings and are added on top; up to " + req.maxFeeSats + " sats are counted against your daily limit, which for Lightning is kept per connection to Claude, not per wallet. Lightning payments cannot be refunded.";
  $("lnsend").onclick = () => sendPreimage(req, $("lnpreimage").value).catch((e) => { lnSent = false; $("lnsend").disabled = false; msg(e.message, "err"); });
  // Nothing opens by itself: a wallet app on this device, or a connected NWC / WebLN wallet, is the user's choice.
  $("approve").hidden = true;
  msg("Pay the invoice with one of the buttons above.");
  $("lnconnect").onclick = async () => {
    try {
      const bc = await import(d.bitcoinConnect);
      bc.init({ appName: "AgentPay402" });
      // onPaid fires only for a WebLN / NWC payment, with the preimage; it is then sent at once.
      bc.launchPaymentModal({ invoice: req.invoice, onPaid: (res) => sendPreimage(req, res && res.preimage).catch((e) => msg(e.message, "err")) });
    } catch (e) {
      msg("Could not open the wallet connector (" + (e && e.message ? e.message : e) + "). Pay in a wallet app and paste the preimage.", "err");
    }
  };
}
$("reject").onclick = async () => {
  try { await post("reject"); finish("Rejected. Nothing was paid. Go back to Claude.", ""); }
  catch (e) { msg(e.message, "err"); }
};
$("approve").onclick = async () => {
  $("approve").disabled = true;
  try {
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
    if (r.status === "fulfilled" || r.status === "recovered_by_retry") finish("Paid. Go back to Claude and say you approved.");
    else if (r.status === "unconfirmed") finish("Sent, but whether the payment landed could not be confirmed yet, so it is not shown as paid. Go back to Claude and say you approved: it is checked again there.", "");
    else if (r.status === "processing") finish("Sent. The seller has not answered yet, so the result will be checked later. Go back to Claude and say you approved.", "");
    else finish("Result: " + r.status + (r.refusal_reason || r.seller_error ? " (" + (r.refusal_reason || r.seller_error) + ")" : "") + (r.wallet_changes ? " · " + r.wallet_changes : "") + ". Go back to Claude and say you approved.", r.paid === false ? "" : "err");
  } catch (e) {
    $("approve").disabled = false;
    msg("Not signed: " + (e && e.message ? e.message : e), "err");
  }
};
</script></body></html>`;
}
