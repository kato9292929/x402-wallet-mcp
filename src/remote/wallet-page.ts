import { BASE, CHAINS } from "../chains.js";
import { APPROVAL_CSS, APPROVAL_FONTS } from "../providers/browser.js";
import type { CrossmintPage } from "./crossmint.js";
import { CROSSMINT_PASSKEY_JS, CROSSMINT_PROVIDED_HTML } from "./crossmint-client.js";

/**
 * /wallet: the user's Crossmint wallet on Base. Shows its address and USDC balance and sends USDC to another address.
 * Everything runs in the browser: the passkey signs, Crossmint puts the transfer on chain. A transfer cannot be undone,
 * so the address and amount are shown in full before the passkey is asked, and after the passkey has signed the page
 * never offers to send again until the balance has been read afresh.
 */
export function walletPage(cm: CrossmintPage): string {
  const chain = CHAINS[BASE];
  const usdc = chain.assets.find((a) => a.symbol === "USDC")!;
  const d = { crossmint: { ...cm, openOnly: true }, usdc: usdc.address, explorer: "https://basescan.org" };
  const json = JSON.stringify(d).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">
<title>AgentPay402 — your Crossmint wallet</title><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/icon.png" type="image/png" sizes="512x512"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
${APPROVAL_FONTS}
<style>${APPROVAL_CSS}
.go{font-weight:600;color:#fff;border:1.5px solid transparent;
background:linear-gradient(#1b1b1e,#1b1b1e) padding-box,linear-gradient(90deg,#ff6a5c,#ffb347,#ffe46b,#7cf2a0,#6fe3ff,#8fa8ff,#c29bff) border-box}
.plain{background:transparent;color:var(--ink);border:1px solid var(--line)}
.link{display:block;width:100%;margin-top:12px;padding:0;background:none;border:0;font-size:13px;color:var(--muted);text-align:center;text-decoration:underline;text-underline-offset:3px}
.addr{font:13px/1.6 ui-monospace,monospace;word-break:break-all;user-select:all}
.box{margin-top:14px;padding:14px;border:1px solid var(--line);border-radius:12px}
label{display:block;margin:16px 0 6px;font-size:13px;color:var(--muted)}
input{width:100%;font:16px inherit;font-family:inherit;background:transparent;color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:12px}
#to{font:14px ui-monospace,monospace}
.amt{display:flex;gap:8px}.amt button{flex:0 0 auto;padding:0 16px}
</style></head><body>
<main class="card">
<div class="brand">AgentPay402</div>
<div class="site"><span class="host">Crossmint wallet</span></div>
<div id="closed">
<p class="lead">Open the wallet you made with a passkey to see its balance or send it to another wallet.</p>
<div class="btns"><button id="open" class="go">Open with your passkey</button></div>
${CROSSMINT_PROVIDED_HTML}
<button id="other" class="link" hidden>Use another passkey</button>
</div>
<div id="wallet" hidden>
<div class="amount"><b id="balance">–</b><span>on Base</span></div>
<div class="box"><div class="addr" id="address"></div>
<div class="btns" style="margin-top:10px"><button id="copy" class="plain">Copy address</button></div></div>
<form id="form">
<label for="to">Send to (an address on Base)</label>
<input id="to" placeholder="0x…" autocomplete="off" autocapitalize="off" spellcheck="false">
<label for="amt">Amount (USDC)</label>
<div class="amt"><input id="amt" inputmode="decimal" placeholder="0.00" autocomplete="off"><button type="button" id="all" class="plain">All</button></div>
<div class="btns"><button id="review" class="go">Review</button></div>
</form>
<div id="confirm" hidden>
<dl class="rows" style="margin-top:16px">
<div class="r"><dt>You send</dt><dd id="csend"></dd></div>
<div class="r"><dt>To</dt><dd id="cto" class="addr"></dd></div>
<div class="r"><dt>Network</dt><dd>Base</dd></div>
</dl>
<p class="warn">This cannot be undone. Check that the address is right and takes USDC on Base.</p>
<div class="btns"><button id="back" class="plain">Back</button><button id="send" class="go">Send</button></div>
</div>
</div>
<p id="msg"></p>
<a id="tx" class="link" target="_blank" rel="noopener noreferrer" hidden>See the transaction on Basescan</a>
</main>
<script>
const d = ${json};
const $ = (id) => document.getElementById(id);
const msg = (t, cls = "") => { $("msg").textContent = t; $("msg").className = cls; };
async function post(action, body = {}) {
  const r = await fetch("/api/wallet/" + action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || "Something went wrong."); e.status = r.status; throw e; }
  return j;
}
${CROSSMINT_PASSKEY_JS}
const DECIMALS = 6;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const word = (hex) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const show = (n) => { const s = n.toString().padStart(DECIMALS + 1, "0"); return s.slice(0, -DECIMALS) + "." + s.slice(-DECIMALS).replace(/0{1,4}$/, ""); };
const errText = (e) => {
  const t = e && e.message ? e.message : String(e);
  return /request credential/i.test(t) ? "The passkey was not confirmed." : t;
};
let w = null, balance = null, pay = null;
$("other").hidden = !cmKnownPasskey();
$("other").onclick = () => { try { localStorage.removeItem(CM_KEY); } catch {} $("other").hidden = true; $("open").click(); };
async function readBalance() {
  balance = null; $("balance").textContent = "–";
  const r = await w.evm.getViemClient().readContract({
    address: d.usdc,
    abi: [{ name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ name: "", type: "uint256" }] }],
    functionName: "balanceOf", args: [w.evm.address],
  });
  balance = BigInt(r); $("balance").textContent = show(balance) + " USDC";
}
$("open").onclick = async () => {
  $("open").disabled = true;
  try {
    msg("Opening…");
    w = await crossmintPasskeyWallet(await import(d.crossmint.sdk));
    $("address").textContent = w.evm.address;
    $("closed").hidden = true; $("wallet").hidden = false;
    try { await readBalance(); msg(""); }
    catch { msg("The balance could not be read. Reload the page to try again.", "err"); }
  } catch (e) {
    $("other").hidden = !cmKnownPasskey();
    msg(errText(e), "err");
  }
  $("open").disabled = false;
};
$("copy").onclick = async () => {
  try { await navigator.clipboard.writeText(w.evm.address); $("copy").textContent = "Copied"; }
  catch { getSelection().selectAllChildren($("address")); }
};
$("all").onclick = () => { if (balance !== null) $("amt").value = show(balance); };
// Why this transfer cannot be made, or the transfer.
function readForm() {
  const to = $("to").value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error("Enter the address to send to: 0x and 40 characters.");
  // An address with mixed capitals carries a checksum: a mistyped character is caught here.
  if (!w.sdk.Address.validate(to, { strict: /[a-f]/.test(to.slice(2)) && /[A-F]/.test(to.slice(2)) })) throw new Error("This address has a typo (its checksum does not match). Copy it again.");
  const low = to.toLowerCase();
  if (/^0x0{40}$/.test(low) || low === d.usdc.toLowerCase()) throw new Error("USDC sent to this address would be lost.");
  if (low === w.evm.address.toLowerCase()) throw new Error("This is this wallet's own address.");
  const a = $("amt").value.trim();
  const m = /^([0-9]{1,12})(?:[.]([0-9]{1,6}))?$/.exec(a);
  const amount = m ? BigInt(m[1]) * 1000000n + BigInt((m[2] || "").padEnd(DECIMALS, "0")) : 0n;
  if (amount <= 0n) throw new Error("Enter an amount like 0.5 (up to 6 decimals).");
  if (balance === null) throw new Error("The balance could not be read. Reload the page to try again.");
  if (amount > balance) throw new Error("This wallet has only " + show(balance) + " USDC.");
  return { to, amount };
}
$("form").onsubmit = (ev) => {
  ev.preventDefault(); $("tx").hidden = true;
  try { pay = readForm(); } catch (e) { pay = null; return msg(errText(e), "err"); }
  $("csend").textContent = show(pay.amount) + " USDC"; $("cto").textContent = pay.to;
  $("form").hidden = true; $("confirm").hidden = false; msg("");
};
$("back").onclick = () => { pay = null; $("confirm").hidden = true; $("form").hidden = false; msg(""); };
// Whether the transfer itself is in the transaction: a smart wallet's transaction can succeed while its call fails.
async function landed(hash, p) {
  for (let i = 0; i < 20; i++) {
    const r = await w.evm.getViemClient().getTransactionReceipt({ hash }).catch(() => null);
    if (r) return r.logs.some((l) => l.address.toLowerCase() === d.usdc.toLowerCase() && l.topics[0] === TRANSFER && l.topics[1] === "0x" + word(w.evm.address) && l.topics[2] === "0x" + word(p.to) && BigInt(l.data) === p.amount);
    await new Promise((res) => setTimeout(res, 1500));
  }
  return null;
}
const link = (path, text) => { $("tx").href = d.explorer + path; $("tx").textContent = text; $("tx").hidden = false; };
$("send").onclick = async () => {
  if (!pay) return;
  const p = pay; pay = null;
  $("send").disabled = $("back").disabled = true;
  let signed = false;
  try {
    msg("Confirm with your passkey…");
    await usePasskeySigner(w.evm, w.passkey, async (challenge, id) => {
      const s = await w.onSignWithPasskey(challenge, id);
      signed = true; msg("Sending…");
      return s;
    });
    const tx = await w.evm.sendTransaction({ to: d.usdc, value: 0n, data: "0xa9059cbb" + word(p.to) + word(p.amount.toString(16)) });
    const hash = tx && (tx.hash || tx.transactionHash);
    if (!hash) throw new Error("Crossmint returned no transaction.");
    link("/tx/" + hash, "See the transaction on Basescan");
    msg("Sent. Waiting for Base to confirm…");
    const ok = await landed(hash, p);
    if (ok === null) throw new Error("Base has not confirmed it yet.");
    if (!ok) { signed = false; throw new Error("The transfer failed on chain. Your USDC was not moved."); }
    await readBalance().catch(() => {});
    $("to").value = $("amt").value = "";
    $("confirm").hidden = true; $("form").hidden = false;
    $("send").disabled = $("back").disabled = false;
    msg("Sent " + show(p.amount) + " USDC.", "ok");
  } catch (e) {
    if (signed) {
      // It may still land: the page stays here, without a way to send it twice.
      if ($("tx").hidden) link("/address/" + w.evm.address + "#tokentxns", "See this wallet on Basescan");
      return msg(errText(e).replace(/[.]?$/, ".") + " It may have been sent: check Basescan first, then reload this page. Do not send again before that.", "err");
    }
    $("send").disabled = $("back").disabled = false;
    $("confirm").hidden = true; $("form").hidden = false;
    msg("Not sent: " + errText(e), "err");
  }
};
</script></body></html>`;
}
