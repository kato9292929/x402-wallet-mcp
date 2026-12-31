# AgentPay402

**Agent payments, without the friction — Claude / Muse × x402.**

AgentPay402 lets Claude buy data from paid [x402](https://x402.org) APIs, one request at a time, in USDC, USDT or JPYC from your own wallet. No account, subscription or API key is needed. Claude finds the API and checks the seller, the price and your limits. You sign the payment in Phantom (Solana) or Rabby / MetaMask (Base, Polygon, Kaia, Avalanche), and then Claude confirms the transfer on chain and the delivery.

Site: https://agentpay.x402jp.com · [Terms](https://agentpay.x402jp.com/terms.html) · [Privacy](https://agentpay.x402jp.com/privacy.html)

There are two ways to use it:

- **Connector** (`https://agentpay.x402jp.com/mcp`). Works in Claude (web, desktop), Claude Code and Meta's Muse. You sign each payment through an approval link. This is the one most people want.
- **Claude Code plugin**. Runs on your computer and can pay from a server wallet (CDP, Privy, Crossmint) without a link per payment. See [Claude Code plugin](#claude-code-plugin).

## Connector

### Add it

**Claude** (Free, Pro, Max; Free plans allow one custom connector):

1. Open **Customize → Connectors** (https://claude.ai/customize/connectors).
2. Choose **+ Add → Add custom connector**.
3. Name it `AgentPay402` and paste `https://agentpay.x402jp.com/mcp`.
4. Choose **No sign in**, then **Add**.
5. In a chat, turn it on from **+ → Connectors**.

On Team and Enterprise plans, an owner adds it under Organization settings → Connectors. These steps follow Anthropic's [custom connector guide](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp).

**Claude Code**:

```bash
claude mcp add --transport http agentpay https://agentpay.x402jp.com/mcp
```

Add `--scope user` to use it in every project.

**Muse** (Meta's personal agent): Muse has no screen for a connector URL. Send it this in a chat, and it builds an MCP client in its own environment, checks the tools and saves AgentPay402 as a skill:

> Connect to https://agentpay.x402jp.com/mcp over streamable HTTP with no auth. Use a timeout of 60 seconds or more, check the tools with tools/list, then save it as a skill.

The first connection can take over 30 seconds, so a shorter timeout fails. Paying works as in Claude: Muse shows the approval link and you sign in your own wallet. A JPYC payment on Polygon from Muse was confirmed on 2026-11-30 ([transaction](https://polygonscan.com/tx/0x22e1e34088688b931585271ad69d2a6f0a699d416910abc9ded57f9714187ea9)).

This one URL pays on Solana, Base, Polygon, Kaia and Avalanche, in these assets:

| Asset | Chains | Notes |
| - | - | - |
| USDC | Base, Solana, Polygon, Avalanche (native USDC only, not bridged USDC.e) | chosen first when the user names no asset |
| USDT | Solana; Polygon (USDT0) | USDT0 on Polygon has no EIP-3009, so it is paid through Permit2: the first payment asks the wallet to approve Permit2 (a transaction, gas paid by the user), up to the 24-hour limit, never unlimited |
| JPYC | Polygon, Kaia, Avalanche | counted against its own limits, in JPYC. Kaia or Avalanche is used when the seller takes JPYC only there (the same contract and EIP-712 domain `JPY Coin` / `1`, simulated on each before it was listed) |
| USDC | Arbitrum, through NEAR Intents (1Click) | only when the user asks to pay on Arbitrum and the seller offers it (x402 `exact`, `assetDeliveryMethod: near-intents`). The user sends one USDC transfer to a one-time deposit address (gas paid by the user), and the seller receives USDC on another chain. The approval page shows the deposit amount and address, what the seller receives, the refund address and the deadline before the wallet asks. The limits apply to the deposit amount. Confirmed with a real payment on 2026-12-25: [0.020018 USDC sent on Arbitrum](https://arbiscan.io/tx/0x08ea878c00038f814d679df55337345ab7219fc5ffd1ab3d1b3c9b446adc5891), [0.01 USDC received by the seller on Solana](https://solscan.io/tx/3dXWmy341XpPZm4mJYSvkNRx9LgQAjgxGbYs9EkAVCKNRxEg5XvrpFTASZffQwhMaL4ch4xu3ggDQh4JAZzX1rzy) 46 seconds later |
| BTC | Lightning (L402, and x402 `lnbtc`; mainnet) | only when the user asks to pay with Lightning, never picked on its own. The user opens the approval page on the phone (it shows a QR code to scan with the camera), pays in a wallet app, and pastes the payment's preimage on the page (or gives it to Claude, `submit_lightning_preimage`). Confirmed with a real payment from Wallet of Satoshi; connecting an NWC / WebLN wallet is not offered until it is confirmed. Routing fees are added on top; no refunds |

No payment on Avalanche has been confirmed yet. USDT on Kaia is not paid: that token has no EIP-3009, and the x402 Permit2 proxy is not deployed on Kaia (checked 2026-12-26). Options paid from a Circle Gateway balance (`GatewayWalletBatched`) are not supported and are skipped.

Each asset's contract, decimals and EIP-712 domain were read on chain before it was listed (`src/chains.ts`; `LIVE_RPC=1 npm test` checks the Polygon, Kaia and Avalanche ones again). USDT or JPYC is used when the user asks for it (`asset`), or when the seller takes nothing else.

You pick the wallet on the approval page. The URL can also carry settings, all optional:

| Parameter | Meaning | Default |
| - | - | - |
| `solana` | Your Phantom address, so payments are counted per wallet | chosen on the approval page |
| `base` | Your Rabby / MetaMask address (pays on Base, Polygon, Kaia, Avalanche and Arbitrum) | chosen on the approval page |
| `network` | `mainnet` or `testnet` (Base Sepolia / Solana Devnet) | `mainnet` |
| `max` | Per-payment limit in USD (can only be lowered) | `0.20` |
| `daily` | 24-hour total per wallet in USD (can only be lowered) | `1.00` |
| `max_jpy` | Per-payment limit for JPYC, in JPYC (can only be lowered) | `15` |
| `daily_jpy` | 24-hour JPYC total per wallet, in JPYC (can only be lowered) | `150` |
| `max_sats` | Per-payment limit for Lightning (the invoice amount), in sats (can only be lowered) | `150` |
| `max_fee_sats` | Routing fee counted per Lightning payment, in sats (can only be lowered) | `10` |
| `daily_sats` | 24-hour Lightning total per connection, fees included, in sats (can only be lowered) | `1500` |

USD assets (USDC, USDT) count against `max` / `daily`, JPYC against `max_jpy` / `daily_jpy`, Lightning against the sats limits. No exchange rate is applied between them. A Lightning payment counts its invoice amount plus `max_fee_sats` against `daily_sats`, since the wallet's actual routing fee is not known.

Lightning (L402): an API that answers 402 with an L402 challenge (`WWW-Authenticate: L402 macaroon="…", invoice="…"`, the former name `LSAT`, or `macaroon` / `invoice` in the JSON body; following [Lightning Labs' L402 protocol](https://github.com/lightninglabs/L402/blob/master/protocol-specification.md)) and no x402 terms is paid like a Lightning option. Before a link is made, the server checks that the macaroon is present, the 402 offers one invoice, and the invoice decodes with a valid signature, is for mainnet, has an amount within the sats limits, and is not expired or created in the future. L402 has no `payTo` or request hash, so those are not compared (the invoice's signing node is shown as the payee). After the user pays, the same request is sent again with `Authorization: L402 <macaroon>:<preimage>` and no x402 header. When a seller offers both x402 USDC and L402, USDC is used unless the user asks for Lightning.

Lightning (`lnbtc`): before a link is made, the server runs every check the x402 `exact`/`lnbtc` specification asks of a client: the BOLT11 invoice decodes and its signer is `payTo`, its currency, amount and expiry match, it is not expired or created in the future, and the request hash recomputed from the exact request matches both `requestHash` and the invoice's description hash. The page and the server both check that SHA-256 of the preimage is the payment hash before anything is sent; `paid` is true only then. The paid retry sends the accepted terms with the original invoice and the same URL.

Example: `https://agentpay.x402jp.com/mcp?network=testnet&max=0.05`. No tool can change these settings.

### Crossmint (Base, passkey)

The approval page can also sign with a Crossmint wallet instead of a browser wallet. It is offered on a link only when the server has the Crossmint settings for that network:

| | Base (mainnet) | Base Sepolia (`?network=testnet`) |
| - | - | - |
| Crossmint client key | `CROSSMINT_CLIENT_API_KEY_PRODUCTION` (`ck_production_...`) | `CROSSMINT_CLIENT_API_KEY_STAGING` (`ck_staging_...`) |
| Login | passkey (AgentPay402's own JWT): needs `CROSSMINT_PROJECT_ID_PRODUCTION` and `AGENTPAY_JWT_PRIVATE_KEY` | passkey, when `CROSSMINT_PROJECT_ID_STAGING` and `AGENTPAY_JWT_PRIVATE_KEY` are set; otherwise Crossmint Auth's emailed code |

With a passkey:

1. Press **Sign with Crossmint (passkey)**. The first time, agree to Crossmint's terms and choose **Create a passkey**: your device makes a passkey for agentpay.x402jp.com. On another device where the passkey is synced (iCloud Keychain, Google Password Manager, 1Password, …), choose **Use my passkey**.
2. AgentPay402 keeps only the passkey's public key and a random user id: no email or other personal data. It gives Crossmint a JWT for that user id (Bring Your Own Auth, custom JWT: RS256, `iss` the Crossmint project id, `aud` `crossmint.com`), checked with the public key at [`/.well-known/jwks.json`](https://agentpay.x402jp.com/.well-known/jwks.json). The login is kept on the device for 12 hours.
3. The same passkey is the wallet's recovery method (its admin) and signs for it, so the user makes one passkey. It is not registered again as a delegated signer: Crossmint refuses that for the admin. Every signature asks for it (fingerprint, face or PIN). AgentPay402 never holds the wallet's keys.
4. Send USDC on Base to the wallet address shown. The page checks the balance first and stops before anything is sent if it is not enough.
5. Before its first payment, the page puts the wallet on chain with one transaction of no value: a Crossmint wallet is an ERC-4337 smart account, and sellers check a smart account's signature with its own `isValidSignature` (ERC-1271), which needs it deployed (most facilitators do not deploy an ERC-6492 wallet themselves). On mainnet Crossmint pays this transaction's gas and bills the project. The setup transaction is shown in the result (`wallet_setup`).
6. The payment is signed with the wallet (EIP-712, as with Rabby) and goes through the same checks as any other payment (pay-to address, amount, per-payment and 24-hour limits for the wallet's address). The server checks the signature with the wallet's `isValidSignature` before sending it, and sends the plain signature (the ERC-6492 wrapper removed). If the seller's facilitator does not accept a smart-account signature, the seller refuses it before settling: nothing is paid, and the page shows the seller's reason.

To see the wallet's balance or send it elsewhere, open [`/wallet`](https://agentpay.x402jp.com/wallet) (Base only) and log in with the same passkey. Enter an address and an amount (or **All**), check them on the next step, and confirm with the passkey. The browser sends the USDC transfer to Crossmint, which puts it on chain; the page reports it as sent only once the transfer is in the transaction's receipt on Base. A transfer cannot be undone. The page opens an existing wallet only: it makes no passkey and no wallet. A real transfer from this page has not been confirmed yet.

With Crossmint Auth (staging only), log in with the code Crossmint emails you, then choose a passkey or an emailed code as the wallet's signer; send test USDC on Base Sepolia from the [Circle faucet](https://faucet.circle.com) (Crossmint's own `stagingFund` gives USDXM, not the USDC x402 sellers take).

Server set-up for the passkey login:

1. `node scripts/gen-jwt-key.mjs` prints a new signing key as one line: put it in Vercel as `AGENTPAY_JWT_PRIVATE_KEY` (a secret: never in the repository).
2. Give Crossmint the JWKS URL `https://agentpay.x402jp.com/.well-known/jwks.json` for the project's custom JWT (Crossmint's customer success sets it), and set the project id as `CROSSMINT_PROJECT_ID_PRODUCTION`.
3. Make the client key with the origin `https://agentpay.x402jp.com` and JWT authentication on.

The passkey is tied to the page's domain (its relying party id), so the approval page must stay on agentpay.x402jp.com. The Crossmint SDK is bundled for the page from pinned versions (`scripts/build-crossmint.mjs`, `public/crossmint/`) and loaded only when Crossmint is chosen.

### How a payment works

1. **Ask Claude to buy.** Name the provider or the kind of data (for example "Nansen smart money netflow on Base" or "BTC price"), or paste a paid API's URL and say "buy this". AgentPay402 checks the seller, the price, your limits and whether the payment can go through. If a check fails, Claude tells you why and nothing is prepared.
2. **Open the link and sign.** Claude shows an approval link with the price, the payee, the API and the network. Sign in Phantom on Solana, or in Rabby / MetaMask on Base. On a phone, open the link in the Phantom app.
3. **Tell Claude "approved".** Claude fetches the result: the API response, the transaction found on chain and the delivery check.

A link that is not approved expires in 5 minutes, and nothing is paid unless you sign.

### Tools

| Tool | What it does |
| - | - |
| `buy_data` | Finds the best-matching paid endpoint for a request and returns an approval link in one call. Asks for missing input (`confirm_input`) instead of guessing. Takes `asset` (USDC, USDT, JPYC), `network` (base, solana, polygon) and `path_params` (e.g. a ticker) |
| `request_x402_payment` | Checks a specific x402 URL and returns an approval link |
| `get_x402_result` | After you approve: the response, the transaction and the delivery check |
| `list_bazaar_resources` | Searches x402 services in the CDP Bazaar |
| `get_resource_details` | Shows the price, payment options and input/output for one service |
| `check_payment_requirements` | Shows what a 402 asks for and whether it fits the limits |
| `check_seller` | Runs every pre-payment check without paying |
| `get_wallet_address` / `get_wallet_balance` | Shows the addresses in the URL and their USDC balance |

No tool moves money. A payment happens only when you sign the approval link in your own wallet. The server holds no keys.

### Checks and network choice

- Before a link is made, AgentPay402 checks a number of things. If any check fails, no link is made:
  - [Seller Probe](https://probe.x402jp.com)'s record of the seller;
  - required input that is missing;
  - the price against your limits and the Bazaar listing;
  - payments the seller refused recently;
  - whether the seller's Solana address can receive the token;
  - an asset or transfer method this server does not pay (the reason names the asset and chain);
  - whether the facilitator accepts what your wallet signs.
- The seller's payment terms are checked again when you sign. If only the payee address changed (some sellers rotate it), the payment is rebuilt for the new address.
- AgentPay402 picks the network in this order:
  1. the network a payment to that seller is known to go through;
  2. Solana through a facilitator known to accept Phantom;
  3. Base or Polygon;
  4. any other Solana option.
- The front page lists the APIs that have actually been paid and delivered through AgentPay402, each with its transaction.

### Limits on approval links

- One wallet address (when the connection URL has one), or else one connection, can have at most **20** approval links waiting at once, and the whole server at most 100. Each link expires in 5 minutes, nothing is paid unless it is signed, and the per-payment and 24-hour limits are checked again when it is signed and right before it is sent (when it is also counted), so these numbers only cap how many links are open. 20 is enough to test a batch of APIs in one go. An expired, rejected or finished link frees its place at once.
- A connection is the MCP session or, without one, the sending IP. This server issues an `Mcp-Session-Id` at initialize, signed with a server key (HMAC): an id it did not issue is ignored and the caller is counted by IP. Ids are issued at most 10 times per 5 minutes per IP (1000 for Anthropic's published outbound IPs); over that, initialize still works but no id is issued.
- Claude.ai connects from Anthropic's cloud and does not forward users' IPs, so the session is what tells users apart there. Anthropic's published outbound ranges (`160.79.104.0/21`, `153.61.208.0/20`, from https://platform.claude.com/docs/en/api/ip-addresses) only get looser limits; they never skip them. From any other IP, all its sessions together also count toward per-IP limits: 20 waiting links and 60 calls per 5 minutes.
- Tools that fetch a seller's 402 (`request_x402_payment`, `buy_data`, `check_payment_requirements`, `check_seller`) can be called 30 times per 5 minutes per session (300 per Anthropic IP when there is no valid session). Over that, they return `blocked` / `rate_limited` with `retry_after_s`, without contacting the seller.
- Only hashes of session ids and IPs are kept, keyed with the server secret, for 5 minutes. `/api/session-stats` shows, for today and yesterday, the share of those tool calls that came with a session id this server signed, one it did not sign (for example from before ids were signed), or none, separately for Anthropic's ranges and other IPs (percentages only: no counts, ids or IPs).
- After a payment is signed and sent, AgentPay402 waits up to 45 seconds for the seller's answer. If none comes, the outcome is settled from the chain: `not_delivered` (paid) when the transfer landed, or `no_response` (nothing paid) once the payment can no longer land: after the EIP-3009 `validBefore` on Base, or 3 minutes after it was built on Solana (its blockhash has expired by then). Until then `get_x402_result` returns `processing`.

## Claude Code plugin

A local MCP server for Claude Code that pays from a wallet you configure: CDP, Privy, Crossmint, or your own browser wallet (Phantom, Rabby, MetaMask). It uses USDC on Base and Solana, plus Nevermined credits. It adds `make_x402_request`, which pays within your limits from that wallet. A server wallet pays without asking each time; with a browser wallet, you sign each payment on a page it opens.

### Install

```bash
claude plugin marketplace add kato9292929/x402-wallet-mcp
claude plugin install agentpay402-mcp@x402inc
```

1. Enter your settings when Claude Code asks (or run `/plugin configure agentpay402-mcp@x402inc`). Credentials are kept in your system's secure credential store.
2. Start a new session and ask Claude to run `check_sign_in_status`.

To update: `claude plugin marketplace update x402inc`.

The plugin runs in Claude Code (terminal, IDE extensions, the desktop app's Code tab) and needs Node.js 20+ on your PATH. In Claude chat, use the [connector](#connector) instead.

### Settings

| Setting | Meaning | Default |
| - | - | - |
| Wallet provider | `cdp`, `privy`, `crossmint`, `browser`, or `none` (discovery and checking tools only) | `none` |
| CDP API key ID / secret, CDP wallet secret | for `cdp` | — |
| Privy app ID / secret, Privy wallet ID | for `privy` | — |
| Crossmint server API key / signer secret / wallet address | for `crossmint` | — |
| Phantom address (Solana) / Browser wallet address (Base) | for `browser`: set one or both | — |
| Nevermined API key | optional, Nevermined credit plans | — |
| Network | `testnet` or `mainnet` | `testnet` |
| Per-call / per-session limit (USD) | spending limits | `0.20` / `1.00` |
| Allowed hosts | comma-separated; empty = all hosts | empty |
| Seller Probe check | `block` / `warn` / `off` | `block` |
| Bazaar price mismatch | `block` / `warn` / `off` | `warn` |
| Refetch with Delivery Receipt | `true` / `false` | `true` |
| Report non-delivery to Seller Probe | `true` / `false` | `false` |

Only the keys of the provider you choose need values.

### Where to get the keys

- **browser** (no keys): enter your Phantom address to pay on Solana, and/or your Rabby / MetaMask address to pay on Base. Each payment opens a page in your browser showing the amount, recipient and API; you approve it in Phantom (or sign it in Rabby / MetaMask) or reject it. On `testnet`, turn on testnet mode in Phantom so it previews the payment correctly. Nothing is paid without your signature, and the plugin never holds your key. The spending limits still apply before the page opens.
- **cdp**: API key ID and secret from [CDP Portal → API Keys](https://portal.cdp.coinbase.com/api-keys/secret); wallet secret from [Wallets → Non-custodial → Security](https://portal.cdp.coinbase.com/wallets/non-custodial/security). Accounts are created on first use.
- **privy**: app ID and secret from [Privy Dashboard → App settings → Basics](https://dashboard.privy.io/apps?page=settings&tab=basics). Create the wallet with `privy-create-wallet ethereum` (see [Helper commands](#helper-commands)).
- **crossmint** (Base only): server API key from the [Crossmint Console](https://staging.crossmint.com/console/projects/apiKeys) (`sk_staging_...` works only with `testnet`, `sk_production_...` only with `mainnet`). Create the signer secret and wallet with `crossmint-gen-secret` and `crossmint-create-wallet`.
- **Nevermined**: [nevermined.app](https://nevermined.app) → Settings → API Keys. A `sandbox:` key works only with `testnet`, a `live:` key only with `mainnet`. Nevermined bills in credits, so the USD limits do not apply to it; cap it with the delegation's own limit.

Test USDC for Base Sepolia and Solana Devnet: [Circle faucet](https://faucet.circle.com/).

### Tools

| Tool | What it does |
| - | - |
| `get_wallet_address` | Your wallet address, per chain |
| `get_wallet_balance` | USDC balance on each supported chain |
| `show_wallet_app` | Deposit address, chain, faucet hints and the current limits |
| `check_sign_in_status` | Whether the wallet is set up and can sign, and what is missing |
| `list_bazaar_resources` | Search x402 services in the CDP Bazaar |
| `get_resource_details` | Price, payment options and input/output for one service |
| `check_payment_requirements` | What a 402 asks for and whether it fits the limits — does not pay |
| `check_seller` | The pre-payment checks only — does not pay |
| `make_x402_request` | Calls a URL; on 402, checks, pays within the limits and confirms delivery |

Only `make_x402_request` moves money.

### Lightning over NWC (no approval step)

With `NWC_CONNECTION_STRING` set, the plugin pays Lightning sellers (L402, and x402 `lnbtc`) from your own Lightning wallet over [Nostr Wallet Connect](https://github.com/nostr-protocol/nips/blob/master/47.md), without asking each time. This works with any `WALLET_PROVIDER`, including `none`, so USDC can be paid by a server wallet and Lightning by NWC. The remote connector does not do this: it has no way to tell who is calling, so it keeps the approval link.

- Every check runs as before:
  - the sats limits (`X402_PER_CALL_MAX_SATS` 150 per payment, plus the `X402_PER_CALL_MAX_FEE_SATS` 10 routing allowance; `X402_PER_SESSION_MAX_SATS` 1,500 per session)
  - Seller Probe
  - the BOLT11 checks (signature, mainnet, amount, expiry). An invoice that expires within 60 seconds is not paid.
- After paying:
  - The preimage is checked against the invoice's payment hash before anything is sent.
  - The request is sent again with `Authorization: L402 <macaroon>:<preimage>` (L402) or the x402 `PAYMENT-SIGNATURE` (lnbtc).
  - The result has `lightning: { protocol, payment_hash, fees_paid_sats }`.
- When the outcome is not clear:
  - **The wallet refuses** (NIP-47 `QUOTA_EXCEEDED`, `INSUFFICIENT_BALANCE`, `RATE_LIMITED`, `RESTRICTED`, …): `blocked` with the code; nothing is counted.
  - **The wallet times out or the connection drops:** the invoice is never paid again. The wallet is asked once (`lookup_invoice`). If that does not settle it, the result is `unknown` with the payment hash, and it stays counted.
  - **The preimage does not match:** `unknown`; nothing is sent to the seller.
- Treat the connection string as a password. It is never logged, returned or written to `~/.x402-wallet-mcp/`; neither are preimages.
- Create a connection **just for this**, with a small **budget** in your wallet. Your wallet's budget is a second limit on top of AgentPay402's.
- Use a wallet where **you hold the keys**: NWC only connects to a wallet, it does not change who holds its keys, so a custodial wallet behind NWC is still custodial. For example [ZEUS](https://docs.zeusln.com/nostr-wallet-connect/) runs a Lightning node on your phone and serves NWC from it (Menu → Tools → Nostr Wallet Connect service → +; allow Pay invoice, Lookup invoice, Get info and Get balance, set a budget and an expiry). It answers only while the app is running: on Android turn on Persistent Mode, on iOS keep ZEUS in the background. [Alby Hub Desktop](https://getalby.com/alby-hub/desktop) (Mac arm64, Windows, Linux) runs a self-custodial Lightning node (LDK) on the same computer as Claude Code and serves NWC from **Connections → Add Connection** (permissions, budget, expiry); it answers while the app is running. Alby's hosted cloud option is a different arrangement; for "your own wallet", use the desktop app or your own server.

Claude Code:

```bash
claude mcp add agentpay402 -e WALLET_PROVIDER=none -e NWC_CONNECTION_STRING=nostr+walletconnect://... -- npx -y agentpay402-mcp
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "agentpay402": {
      "command": "npx",
      "args": ["-y", "agentpay402-mcp"],
      "env": { "WALLET_PROVIDER": "none", "NWC_CONNECTION_STRING": "nostr+walletconnect://..." }
    }
  }
}
```

`npx agentpay402-mcp status` shows whether the NWC wallet answers and allows `pay_invoice` (its alias, never the string). `get_wallet_balance` lists it as `lightning` with its balance in sats.

Wallets confirmed with a real payment: none yet (being tested).

### Spending limits and checks

Only you can set the limits — in the plugin settings, or in `~/.x402-wallet-mcp/config.json`, which wins over the plugin settings. No tool lets Claude change them. The server only reads `config.json`, and re-reads it on every payment, so edits apply without a restart.

```json
{
  "perCallMaxUsd": "0.20",
  "perSessionMaxUsd": "1.00",
  "allowedHosts": [],
  "network": "testnet",
  "probeMode": "block",
  "priceMismatch": "warn",
  "retryWithReceipt": true,
  "reportToProbe": false
}
```

- A payment over the per-call limit, or one that would exceed the per-session total, is refused before signing.
- `testnet` pays only on Base Sepolia / Solana Devnet. Real USDC is paid only after you switch to `mainnet`.
- Only known USDC is paid; other assets are refused.
- Limit and balance values are never written into tool results or logs; a refusal says which limit was hit, not its value.

What `make_x402_request` does, in order:

1. **Before paying** — stops without signing when:
   - the host is not in your allowed hosts;
   - [Seller Probe](https://probe.x402jp.com)'s latest paid purchase from the host was paid but not delivered (`probeMode: block`);
   - an input the 402 marks as required is missing;
   - the price is over a limit, or differs from the Bazaar listing (`priceMismatch: block`);
   - every network the seller offers refused a payment recently.
   - with a browser wallet (Phantom), every Solana option goes through a facilitator known to refuse the transactions Phantom signs (`facilitator_incompatible`): a built-in list, plus any facilitator that refused such a payment in the last 7 days. Another option the seller offers (such as Base) is chosen instead when there is one;
   - the seller's Solana address has no account to receive the token (`payto_account_missing`); if the RPC cannot tell, the payment goes ahead with a warning.
2. **Pay** — sign, record the attempt, send.
3. **After paying** — find the transfer on chain (the seller's header is only a hint). If the seller took the money but did not deliver, and it publishes Delivery Receipt keys, refetch once with the same payment. The refetch carries a proof signed by the paying wallet (Delivery Receipt 0.2.0): with `WALLET_PROVIDER=browser` the approval page asks you to sign a message (no payment); wallets that cannot sign a message (cdp, privy, crossmint, and the remote connector) skip the refetch. A payment is never sent twice.

The result says `fulfilled`, `not_delivered`, `recovered_by_retry`, `blocked` or `rejected_by_seller`, with the transaction, a hash of the body and the receipt. A `blocked` or `rejected_by_seller` result carries a `detail`: what happened, which side the problem is on (wallet, facilitator, seller, or AgentPay402's own check) and what to do next.

### Privacy (plugin)

The connector's privacy policy is at https://agentpay.x402jp.com/privacy.html. The plugin runs on your computer. It has no server of its own, collects no analytics and sends no telemetry.

- **Credentials** you enter in the plugin settings are kept by Claude Code in your system's secure credential store and passed only to the local server. They are sent only to the provider they belong to (CDP, Privy, Crossmint or Nevermined), for requests you trigger.
- **What leaves your computer**: the sellers you ask Claude to call (your request and, when you pay, the signed payment); your wallet provider; the CDP Bazaar (`api.cdp.coinbase.com`); Seller Probe lookups by host name (`probe.x402jp.com`); the seller's `/.well-known/x402-receipt.json`; and chain RPC reads (Base, Base Sepolia, Solana, Solana Devnet public RPCs, or your own via `BASE_RPC_URL` etc.).
- **Seller Probe reports** are off by default. When on, a failed delivery sends the host, the URL without its query, network, amount, outcome, HTTP status, latency and which checks passed. Your address, the transaction and the response body are never sent.
- **Stored on your computer**, in `~/.x402-wallet-mcp/`: `payments.jsonl` (each payment's URL, price, network, payer key, transaction and body hash), `net-failures.jsonl` (hosts and networks that refused a payment) and, if you create it, `config.json`. Delete the folder to remove them.
- Third parties you reach (sellers, facilitators, wallet providers, RPCs, Seller Probe) handle data under their own policies.

Questions: open an issue at https://github.com/kato9292929/x402-wallet-mcp/issues.

### Helper commands

Wallet setup commands, run from a clone of this repository after `npm install`:

```bash
node dist/index.js status                         # is the wallet ready
node dist/index.js check-seller <url>             # pre-payment checks (does not pay)
node dist/index.js privy-create-wallet [ethereum|solana]
node dist/index.js crossmint-gen-secret
node dist/index.js crossmint-create-wallet
```

Run them with the same keys as environment variables (`WALLET_PROVIDER`, `PRIVY_APP_ID`, `PRIVY_APP_SECRET`, `CROSSMINT_SERVER_API_KEY`, …; see [`.env.example`](.env.example)).

## Development

```bash
npm install
npm run build
npm test
claude --plugin-dir .    # try this checkout without installing
```

## License

MIT
