/**
 * Text for the user: how to finish a payment and the
 * notice from the terms (AgentPay402 is not a party to the transaction; Terms Article 2.2–2.4).
 */
export const TERMS_URL = "https://agentpay.x402jp.com/terms";
export const PRIVACY_URL = "https://agentpay.x402jp.com/privacy";
export const CROSSMINT_TERMS_URL = "https://www.crossmint.com/legal/terms-of-service";
export const CROSSMINT_PRIVACY_URL = "https://www.crossmint.com/legal/privacy-policy";

/** How long a payment's result is kept for get_x402_result (remote server). */
export const RESULT_KEPT_MINUTES = 30;

/**
 * The app the user talks to, by the clientInfo.name it sent at MCP initialize. Only names seen from that app in
 * production are listed; any other (or none) is shown as "your AI agent".
 */
export const KNOWN_AGENTS: Record<string, { en: string; ja: string }> = {};

export interface AgentName {
  /** Mid-sentence: "Claude" / "your AI agent". */
  en: string;
  /** At the start of a sentence: "Claude" / "Your AI agent". */
  enStart: string;
  ja: string;
}

export function agentName(clientName?: string | null): AgentName {
  const k = clientName ? KNOWN_AGENTS[clientName] : undefined;
  return k ? { en: k.en, enStart: k.en, ja: k.ja } : { en: "your AI agent", enStart: "Your AI agent", ja: "AIエージェント" };
}

/** The notice under every approval. Lightning payments are not recorded on a chain, so they say so. */
export function notice(lightning = false): string {
  return [
    "Notice",
    "- The payment and the data are between you and the API provider (seller). AgentPay402 provides the interface only and is not a party to the transaction.",
    `- AgentPay402 never holds your funds or your keys. Payments go directly from your wallet to the seller ${lightning ? "over the Lightning Network" : "on chain"}.`,
    "- Alpha version: features and supported wallets may change.",
    `Terms: ${TERMS_URL}`,
    `Privacy: ${PRIVACY_URL}`,
  ].join("\n");
}

export const NOTICE = notice(false);

/** Shown with an approval link: how to pay, then the notice. Solana adds the phone link. */
/** How the user logs in to Crossmint on the approval page: an emailed code (staging) or a passkey. */
export type CrossmintLogin = "email" | "passkey";

export function showUserForApproval(
  family: "solana" | "evm" | "lightning",
  pay: { asset?: string; chain?: string; jpy?: boolean; permit2?: boolean; crossmint?: CrossmintLogin } = {},
  agent: AgentName = agentName(),
): string {
  return [
    "How to pay",
    `1. Open the approval link and check the amount${pay.asset && pay.chain ? ` (in ${pay.asset} on ${pay.chain})` : ""}, the API and the address you pay to.`,
    family === "lightning"
      ? "2. With a phone wallet (Wallet of Satoshi, Phoenix, …), scan the QR code on the page with the phone's camera to open the page on the phone. Pay in the wallet app from the page, then copy the payment's preimage from its details (Wallet of Satoshi: Advanced) and paste it on the page. Nothing is paid until you pay."
      : "2. Sign in your wallet (Solana: Phantom / Base, Polygon, Kaia and Avalanche: Rabby or MetaMask). Nothing is paid until you sign.",
    ...(family === "lightning"
      ? [
          "   Your wallet adds a routing fee on top of the price. Lightning payments cannot be refunded: if the data does not arrive, the preimage is your proof of payment.",
          `   Lightning has no payer address, so its 24-hour limit is counted per connection to ${agent.en}, not per wallet.`,
        ]
      : []),
    ...(pay.permit2
      ? [
          `   The first time you pay in ${pay.asset ?? "this token"}${pay.chain ? ` on ${pay.chain}` : ""}, your wallet first asks you to allow Permit2 to move it,`,
          "   up to your 24-hour limit (a transaction: you pay its gas). Then you sign the payment itself.",
        ]
      : []),
    ...(pay.jpy
      ? ["   JPYC payments count against their own limits in JPYC (per payment and per 24 hours), apart from the dollar limits."]
      : []),
    ...(family === "solana" ? ["   On a phone, open the Phantom app link instead, to sign in the Phantom app."] : []),
    ...(pay.crossmint === "email"
      ? [
          "   No browser wallet? Press \"Sign with Crossmint\" on the page instead: log in with a code Crossmint emails you, and create a",
          "   Crossmint wallet that signs with a passkey or an emailed code (the same login finds the same wallet next time). Send test USDC on",
          "   Base Sepolia to the wallet address shown, from https://faucet.circle.com. Base Sepolia only, for testing. The first payment",
          "   first puts the wallet on chain (a transaction with no value). AgentPay402 never holds the wallet's keys.",
          `   The Crossmint wallet is provided under the Terms of Service of Crossmint, Inc. (${CROSSMINT_TERMS_URL}). It is for personal use only, not for a company's business.`,
        ]
      : []),
    ...(pay.crossmint === "passkey"
      ? [
          "   No browser wallet? Press \"Sign with Crossmint (passkey)\" on the page instead. The first time, create a passkey: it makes",
          `   your Crossmint wallet and signs for it. Send ${pay.asset ?? "USDC"}${pay.chain ? ` on ${pay.chain}` : ""} to the wallet address shown, then sign with the same passkey.`,
          "   The first payment first puts the wallet on chain (a transaction with no value). AgentPay402 never holds the wallet's keys",
          "   and keeps no email: only the passkey's public key.",
          `   The Crossmint passkey wallet is provided under the Terms of Service of Crossmint, Inc. (${CROSSMINT_TERMS_URL}). It is for personal use only, not for a company's business.`,
        ]
      : []),
    `3. Come back here and say "approved". ${agent.enStart} then fetches the result and shows you the data.`,
    `   The result is kept for ${RESULT_KEPT_MINUTES} minutes only, so come back soon.`,
    "The link expires in 5 minutes. If your wallet warns that the request could not be simulated, cancel: nothing is paid.",
    "",
    notice(family === "lightning"),
  ].join("\n");
}

export function noticeJa(lightning = false): string {
  return [
    "ご注意",
    "- 支払いとデータのやり取りは、あなたとAPIの提供者（seller）の間のものです。AgentPay402は仕組みを提供するだけで、取引の当事者ではありません。",
    `- AgentPay402は、あなたの資金も鍵も預かりません。支払いは、あなたのウォレットからsellerへ、${lightning ? "Lightning Networkで直接送られます" : "直接チェーン上で送られます"}。`,
    "- アルファ版のため、機能や対応ウォレットは変わることがあります。",
    `利用規約：${TERMS_URL}`,
    `プライバシーポリシー：${PRIVACY_URL}`,
  ].join("\n");
}

export const NOTICE_JA = noticeJa(false);

export interface ApprovalText {
  family: "solana" | "evm" | "lightning";
  /** "5 sats", "0.01 USDC", "2.00 JPYC" */
  price: string;
  chain: string;
  asset?: string;
  approveUrl: string;
  phantomUrl?: string;
  jpy?: boolean;
  permit2?: boolean;
  crossmint?: CrossmintLogin;
  /** NEAR Intents: what the seller receives ("0.01 USDC on Solana"). */
  sellerReceives?: string;
  /** Input the user did not give, taken from the API's example (buy_data): shown before the steps. */
  conditions?: { en: string; ja: string };
  /** The app the user talks to (agentName); "your AI agent" when not known. */
  agent?: AgentName;
  /** The company bought for (buy_data, Japanese stocks): shown first, so the user checks it before signing. */
  company?: { en: string; ja: string };
}

/**
 * The complete text shown with an approval link, written by the server in English and Japanese so it reads the same
 * every time: a one-line summary, the conditions taken from an example (if any), the steps with the link in step 1,
 * then the notice. Claude shows it as written; nothing is translated or put together by the model.
 */
export function approvalMessages(t: ApprovalText): { en: string; ja: string } {
  if (t.sellerReceives) return nearIntentsMessages(t, t.sellerReceives);
  const ln = t.family === "lightning";
  const agent = t.agent ?? agentName();
  const en = showUserForApproval(t.family, { asset: t.asset, chain: t.chain, jpy: t.jpy, permit2: t.permit2, crossmint: t.crossmint }, agent)
    .replace(/^1\. Open the approval link and check/m, `1. Open the approval link: ${t.approveUrl}\n   Check`)
    .replace("   On a phone, open the Phantom app link instead, to sign in the Phantom app.", t.phantomUrl ? `   On a phone, open this link instead to sign in the Phantom app: ${t.phantomUrl}` : "   On a phone, open the link in the Phantom app.");
  const head = (s: string) => s;
  const enOut = [
    ...(t.company ? [t.company.en] : []),
    head(`Approval link for ${t.price} on ${t.chain}. Nothing has been paid yet.`),
    ...(t.conditions ? ["", t.conditions.en, `If these are not what you want, do not sign: tell ${agent.en} what you want instead.`] : []),
    "",
    en,
  ].join("\n");
  const ja = [
    ...(t.company ? [t.company.ja] : []),
    `${t.price}（${t.chain}）を払う承認リンクです。まだ何も決済されていません。`,
    ...(t.conditions ? ["", t.conditions.ja, `この条件でよくなければ署名せず、${agent.ja}に条件を伝えてください。`] : []),
    "",
    "払い方",
    `1. 承認リンクを開く：${t.approveUrl}`,
    `   金額${t.asset ? `（${t.chain}の${t.asset}）` : ""}、API、払い先のアドレスを確かめます。`,
    ln
      ? "2. スマホのウォレット（Wallet of Satoshi、Phoenixなど）で払う場合は、ページのQRコードをスマホのカメラで読んでページをスマホで開き、ページからウォレットアプリを開いて払います。払ったら、支払いの詳細にあるpreimage（Wallet of Satoshiは「Advanced」）をコピーしてページに貼ります。払うまで何も支払われません。"
      : "2. ウォレットで署名します（SolanaはPhantom、Base・Polygon・Kaia・AvalancheはRabbyかMetaMask）。署名するまで何も支払われません。",
    ...(ln
      ? [
          "   ルーティング手数料は価格に上乗せされます。Lightningの支払いは返金できません。データが届かなかった場合は、preimageが支払いの証拠です。",
          `   Lightningには払う側のアドレスがないため、24時間の上限は、ウォレットごとではなく${agent.ja}との接続ごとに数えます。`,
        ]
      : []),
    ...(t.permit2
      ? [`   ${t.chain}の${t.asset ?? "このトークン"}で初めて払うときは、先にPermit2に24時間の上限額まで動かすことを許可するよう、ウォレットに求められます（取引なので、ガス代はあなたの負担です）。そのあと支払いに署名します。`]
      : []),
    ...(t.jpy ? ["   JPYCの支払いは、ドルとは別に、JPYCの単位の上限（1回ごと・24時間ごと）で数えます。"] : []),
    ...(t.family === "solana" ? [t.phantomUrl ? `   スマホで署名する場合は、こちらをPhantomアプリで開きます：${t.phantomUrl}` : "   スマホで署名する場合は、リンクをPhantomアプリで開きます。"] : []),
    ...(t.crossmint === "passkey"
      ? [
          "   ブラウザのウォレットがない場合は、ページの「Sign with Crossmint (passkey)」を押します。初回はパスキーを作ります。このパスキーでCrossmintのウォレットが作られ、署名もこのパスキーで行います。",
          `   表示されたウォレットのアドレスに${t.chain ?? ""}の${t.asset ?? "USDC"}を送ってから、同じパスキーで署名してください。最初の支払いの前に、ウォレットをチェーンに載せる取引（金額なし）が1回入ります。AgentPay402がウォレットの鍵を預かることはなく、メールアドレスも持ちません（持つのはパスキーの公開鍵だけです）。`,
          `   Crossmintのパスキーウォレットは、Crossmint, Inc.の利用規約（${CROSSMINT_TERMS_URL} ）に基づいて提供されます。個人での利用に限られ、法人の業務には使えません。`,
        ]
      : []),
    ...(t.crossmint === "email"
      ? [
          "   ブラウザのウォレットがない場合は、ページの「Sign with Crossmint」を押します。Crossmintからメールで届くコードでログインし、パスキーかメールのコードで署名するCrossmintのウォレットを作ります（次回も同じログインで同じウォレットが出ます）。",
          "   表示されたウォレットのアドレスに、https://faucet.circle.com からBase SepoliaのテストUSDCを送ってください。テスト用で、Base Sepoliaだけです。最初の支払いの前に、ウォレットをチェーンに載せる取引（金額なし）が1回入ります。AgentPay402がウォレットの鍵を預かることはありません。",
          `   Crossmintのウォレットは、Crossmint, Inc.の利用規約（${CROSSMINT_TERMS_URL} ）に基づいて提供されます。個人での利用に限られ、法人の業務には使えません。`,
        ]
      : []),
    `3. ここに戻って「承認した」と送ってください。${agent.ja}が結果を取ってきて、データを表示します。`,
    `   結果は${RESULT_KEPT_MINUTES}分しか残らないので、早めに戻ってきてください。`,
    "リンクは5分で切れます。ウォレットが「シミュレーションできない」と警告したら、キャンセルしてください。何も支払われません。",
    "",
    noticeJa(ln),
  ].join("\n");
  return { en: enOut, ja };
}

/** The same for NEAR Intents: the user sends a transfer from Arbitrum instead of signing. */
function nearIntentsMessages(t: ApprovalText, receives: string): { en: string; ja: string } {
  const agent = t.agent ?? agentName();
  const receivesJa = receives.replace(/^(.+) on (.+)$/, "$2の$1");
  const en = [
    `Approval link to pay about ${t.price} on ${t.chain}. The seller receives ${receives}. Nothing has been paid yet.`,
    "",
    "How to pay",
    `1. Open the approval link: ${t.approveUrl}`,
    "   Press the button and connect Rabby or MetaMask. The page shows the exact amount, the one-time deposit address, what the seller receives, where a refund goes and the deadline.",
    `2. Check them, press Send, and confirm the transfer in your wallet (USDC on ${t.chain}; you pay its gas in ETH). Nothing is paid until you send.`,
    "   The payment goes through NEAR Intents (1Click), which delivers it to the seller. If the delivery does not go through, 1Click refunds your wallet, less a fee.",
    `3. Come back here and say "approved". ${agent.enStart} then fetches the result and shows you the data. The delivery usually takes about 30 seconds.`,
    `   The result is kept for ${RESULT_KEPT_MINUTES} minutes only, so come back soon.`,
    "Open the link within 5 minutes. Send only once.",
    "",
    notice(false).replace("Payments go directly from your wallet to the seller on chain.", "Your wallet sends to 1Click's deposit address on chain, and 1Click pays the seller."),
  ].join("\n");
  const ja = [
    `約${t.price}（${t.chain}）を払う承認リンクです。sellerは${receivesJa}を受け取ります。まだ何も決済されていません。`,
    "",
    "払い方",
    `1. 承認リンクを開く：${t.approveUrl}`,
    "   ボタンを押してRabbyかMetaMaskをつなぐと、正確な金額、1回限りの入金先、sellerが受け取る額、返金先、期限が出ます。",
    `2. 内容を確かめて「Send」を押し、ウォレットで送金を承認します（${t.chain}のUSDC。ガス代のETHはあなたの負担です）。送るまで何も支払われません。`,
    "   支払いはNEAR Intents（1Click）を通ってsellerに届きます。届けられなかった場合は、手数料を引いた額が1Clickからあなたのウォレットに戻ります。",
    `3. ここに戻って「承認した」と送ってください。${agent.ja}が結果を取ってきて、データを表示します。届くまで、ふつう30秒ほどかかります。`,
    `   結果は${RESULT_KEPT_MINUTES}分しか残らないので、早めに戻ってきてください。`,
    "リンクは5分以内に開いてください。送るのは1回だけです。",
    "",
    noticeJa(false).replace("支払いは、あなたのウォレットからsellerへ、直接チェーン上で送られます。", "あなたのウォレットから1Clickの入金先へチェーン上で送り、1Clickがsellerに払います。"),
  ].join("\n");
  return { en, ja };
}

/** What Claude does with an approval: show the fixed text as is. */
export const APPROVAL_NEXT_STEP =
  "Show show_user_ja to a user who writes in Japanese, and show_user to anyone else, exactly as written: add nothing before or after it. " +
  "After the user says they approved or rejected, call get_x402_result with request_id.";

export const SHOW_USER_INSTRUCTION =
  "Show the user show_user together with the approval link: translate it into the user's language and show it in full, without leaving anything out.";

/**
 * How the bought data is shown: first, as it came. Worded about showing the data only, never about other tools
 * (Anthropic Software Directory Policy 2.E: no interfering with Claude calling other tools).
 */
export const SHOW_DATA_AS_IS =
  "Show the data the user paid for first, as it came: the content of body as a table (or a list), using the field names it has. " +
  "Explanations or additions come after it, and only if the user asks for them.";

export const RESULT_NEXT_STEP =
  `${SHOW_DATA_AS_IS} The result is kept for ${RESULT_KEPT_MINUTES} minutes only, so if the user wants to keep it, show it here now.`;
