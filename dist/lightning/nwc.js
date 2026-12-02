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
export function redact(text) {
    return text.replace(/nostr\+walletconnect:\/\/\S+/gi, "nostr+walletconnect://[redacted]").replace(/secret=[0-9a-zA-Z]+/gi, "secret=[redacted]");
}
/** The wallet refused the payment (nothing was paid). */
export class NwcRefusedError extends Error {
    code;
    constructor(code, message) {
        super(redact(message));
        this.code = code;
        this.name = "NwcRefusedError";
    }
}
/** Whether the payment went out is not known (timeout, lost connection, or an error that does not say it failed). */
export class NwcUnknownError extends Error {
    code;
    constructor(code, message) {
        super(redact(message));
        this.code = code;
        this.name = "NwcUnknownError";
    }
}
/** The NIP-47 error code of an SDK error, if any. */
function codeOf(e) {
    return typeof e?.code === "string" ? e.code : "";
}
export class NwcWallet {
    connection;
    client = null;
    constructor(connection) {
        this.connection = connection;
    }
    get() {
        if (!this.client) {
            this.client = (async () => {
                const { NWCClient } = await import("@getalby/sdk/nwc");
                // A logger that prints nothing: the SDK's debug output must not reach stdout (the MCP channel) or logs.
                return new NWCClient({ nostrWalletConnectUrl: this.connection, logger: { debug: () => { } } });
            })();
        }
        return this.client;
    }
    async ready() {
        try {
            const info = await (await this.get()).getInfo();
            const methods = (info.methods ?? []);
            if (!methods.includes("pay_invoice"))
                throw new Error("This NWC connection does not allow pay_invoice.");
            return { alias: info.alias || null, methods };
        }
        catch (e) {
            throw new Error(`NWC wallet not ready: ${redact(e.message)}`);
        }
    }
    async payInvoice(invoice) {
        let res;
        try {
            res = await (await this.get()).payInvoice({ invoice });
        }
        catch (e) {
            const code = codeOf(e);
            const message = e.message ?? String(e);
            if (NWC_REFUSAL_CODES.has(code))
                throw new NwcRefusedError(code, message);
            throw new NwcUnknownError(code || e.name || "ERROR", message);
        }
        return {
            preimage: String(res.preimage ?? "").toLowerCase(),
            feesPaidMsat: typeof res.fees_paid === "number" ? BigInt(Math.round(res.fees_paid)) : undefined,
        };
    }
    async lookupPaid(paymentHash) {
        try {
            const tx = await (await this.get()).lookupInvoice({ payment_hash: paymentHash });
            return tx.state === "settled" && tx.preimage ? tx.preimage.toLowerCase() : null;
        }
        catch {
            return null;
        }
    }
    async balanceMsat() {
        try {
            return BigInt((await (await this.get()).getBalance()).balance);
        }
        catch {
            return null;
        }
    }
    close() {
        void this.client?.then((c) => c.close()).catch(() => { });
    }
}
/** The NWC wallet from NWC_CONNECTION_STRING, or null when it is not set. */
export function nwcFromEnv(env = process.env) {
    const s = env.NWC_CONNECTION_STRING?.trim();
    if (!s)
        return null;
    if (!/^nostr\+walletconnect:\/\//i.test(s))
        throw new Error("NWC_CONNECTION_STRING must start with nostr+walletconnect://");
    return new NwcWallet(s);
}
