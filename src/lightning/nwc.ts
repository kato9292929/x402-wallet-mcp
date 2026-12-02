/**
 * Paying Lightning invoices through the user's own wallet over Nostr Wallet Connect (NIP-47), for the local server.
 *
 * Enabled by NWC_CONNECTION_STRING (nostr+walletconnect://…), independently of WALLET_PROVIDER: USDC can be paid by
 * a server wallet and Lightning by NWC. The connection string is a secret: it is never logged, returned, written to
 * a file or put in an error message (redact() removes it and any secret=… from text first). Preimages are never
 * logged either (they are bearer proofs of payment).
 */
import type { NWCClient } from "@getalby/sdk/nwc";

/** NIP-47 error codes that mean the wallet did not pay (https://github.com/nostr-protocol/nips/blob/master/47.md). */
export const NWC_REFUSAL_CODES = new Set([
  "QUOTA_EXCEEDED",
  "INSUFFICIENT_BALANCE",
  "RATE_LIMITED",
  "RESTRICTED",
  "UNAUTHORIZED",
  "NOT_IMPLEMENTED",
  "UNSUPPORTED_ENCRYPTION",
]);

/** Removes a connection string, or any secret=… parameter, from text before it is shown or logged. */
export function redact(text: string): string {
  return text.replace(/nostr\+walletconnect:\/\/\S+/gi, "nostr+walletconnect://[redacted]").replace(/secret=[0-9a-zA-Z]+/gi, "secret=[redacted]");
}

/** The wallet refused the payment (nothing was paid). */
export class NwcRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(redact(message));
    this.name = "NwcRefusedError";
  }
}

/** Whether the payment went out is not known (timeout, lost connection, or an error that does not say it failed). */
export class NwcUnknownError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(redact(message));
    this.name = "NwcUnknownError";
  }
}

export interface NwcPayer {
  /** Checks the connection: the wallet answers get_info and allows pay_invoice. Returns its alias. */
  ready(): Promise<{ alias: string | null; methods: string[] }>;
  /** Pays a BOLT11 invoice once. Throws NwcRefusedError (not paid) or NwcUnknownError (outcome unknown). */
  payInvoice(invoice: string): Promise<{ preimage: string; feesPaidMsat?: bigint }>;
  /** After an unknown outcome: the preimage if the wallet says the payment settled, else null. Asked once. */
  lookupPaid(paymentHash: string): Promise<string | null>;
  /** Balance in millisatoshis, or null when the wallet does not allow get_balance. */
  balanceMsat(): Promise<bigint | null>;
  close(): void;
}

/** The NIP-47 error code of an SDK error, if any. */
function codeOf(e: unknown): string {
  return typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "";
}

export class NwcWallet implements NwcPayer {
  private client: Promise<NWCClient> | null = null;

  constructor(private readonly connection: string) {}

  private get(): Promise<NWCClient> {
    if (!this.client) {
      this.client = (async () => {
        const { NWCClient } = await import("@getalby/sdk/nwc");
        // A logger that prints nothing: the SDK's debug output must not reach stdout (the MCP channel) or logs.
        return new NWCClient({ nostrWalletConnectUrl: this.connection, logger: { debug: () => {} } });
      })();
    }
    return this.client;
  }

  async ready() {
    try {
      const info = await (await this.get()).getInfo();
      const methods = (info.methods ?? []) as string[];
      if (!methods.includes("pay_invoice")) throw new Error("This NWC connection does not allow pay_invoice.");
      return { alias: info.alias || null, methods };
    } catch (e) {
      throw new Error(`NWC wallet not ready: ${redact((e as Error).message)}`);
    }
  }

  async payInvoice(invoice: string) {
    let res: { preimage: string; fees_paid?: number };
    try {
      res = await (await this.get()).payInvoice({ invoice });
    } catch (e) {
      const code = codeOf(e);
      const message = (e as Error).message ?? String(e);
      if (NWC_REFUSAL_CODES.has(code)) throw new NwcRefusedError(code, message);
      throw new NwcUnknownError(code || (e as Error).name || "ERROR", message);
    }
    return {
      preimage: String(res.preimage ?? "").toLowerCase(),
      feesPaidMsat: typeof res.fees_paid === "number" ? BigInt(Math.round(res.fees_paid)) : undefined,
    };
  }

  async lookupPaid(paymentHash: string) {
    try {
      const tx = await (await this.get()).lookupInvoice({ payment_hash: paymentHash });
      return tx.state === "settled" && tx.preimage ? tx.preimage.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  async balanceMsat() {
    try {
      return BigInt((await (await this.get()).getBalance()).balance);
    } catch {
      return null;
    }
  }

  close() {
    void this.client?.then((c) => c.close()).catch(() => {});
  }
}

/** The NWC wallet from NWC_CONNECTION_STRING, or null when it is not set. */
export function nwcFromEnv(env: NodeJS.ProcessEnv = process.env): NwcPayer | null {
  const s = env.NWC_CONNECTION_STRING?.trim();
  if (!s) return null;
  if (!/^nostr\+walletconnect:\/\//i.test(s)) throw new Error("NWC_CONNECTION_STRING must start with nostr+walletconnect://");
  return new NwcWallet(s);
}
