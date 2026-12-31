import { formatAssetAmount, formatMicros, parseUsdToMicros, type Currency } from "./chains.js";
import type { SpendConfig } from "./config.js";

export class SpendLimitError extends Error {
  constructor(
    message: string,
    readonly code: "HOST_NOT_ALLOWED" | "PER_CALL_LIMIT" | "PER_SESSION_LIMIT" | "UNPRICEABLE",
  ) {
    super(message);
    this.name = "SpendLimitError";
  }
}

/**
 * Enforces the human-set limits. The session total lives in memory and starts
 * at zero each time the MCP server process starts.
 */
export class SpendGuard {
  /** Spent per currency, in micro-units (micro-USD, micro-JPY). */
  private spent: Record<Currency, bigint>;

  /**
   * `alreadySpentMicros`: what has been spent before this guard started (the remote server's 24-hour total), in
   * micro-USD; `alreadySpentJpyMicros` the same for JPY assets. The currencies are counted apart and never converted.
   */
  constructor(alreadySpentMicros = 0n, alreadySpentJpyMicros = 0n, alreadySpentSatMicros = 0n) {
    this.spent = { USD: alreadySpentMicros, JPY: alreadySpentJpyMicros, SAT: alreadySpentSatMicros };
  }

  /**
   * What a payment of `micros` counts against the 24-hour limit: Lightning adds the routing fee allowance
   * (max_fee_sats), since the wallet's actual fee is not known here.
   */
  static charge(cfg: SpendConfig, micros: bigint, currency: Currency): bigint {
    return currency === "SAT" ? micros + parseUsdToMicros(cfg.perCallMaxFeeSats) : micros;
  }

  /** The owner's 24-hour (per-session) limit for a currency, in micro-units. */
  static total(cfg: SpendConfig, currency: Currency): bigint {
    return parseUsdToMicros(currency === "SAT" ? cfg.perSessionMaxSats : currency === "JPY" ? cfg.perSessionMaxJpy : cfg.perSessionMaxUsd);
  }

  get sessionSpentMicros(): bigint {
    return this.spent.USD;
  }

  spentIn(currency: Currency): bigint {
    return this.spent[currency];
  }

  checkHost(cfg: SpendConfig, url: string): void {
    if (cfg.allowedHosts.length === 0) return;
    const host = new URL(url).hostname.toLowerCase();
    if (!cfg.allowedHosts.includes(host)) {
      throw new SpendLimitError(
        `Host "${host}" is not in allowedHosts (${cfg.allowedHosts.join(", ")}). ` +
          `Only the wallet owner can change this in the config file.`,
        "HOST_NOT_ALLOWED",
      );
    }
  }

  /**
   * Throws if paying `micros` of `currency` would break that currency's per-call or per-session limit. USD assets
   * (USDC, USDT) count against the USD limits, JPY assets (JPYC) against the JPY limits.
   */
  checkAmount(cfg: SpendConfig, micros: bigint, currency: Currency = "USD"): void {
    const jpy = currency === "JPY";
    const sat = currency === "SAT";
    const perCall = parseUsdToMicros(sat ? cfg.perCallMaxSats : jpy ? cfg.perCallMaxJpy : cfg.perCallMaxUsd);
    const perSession = SpendGuard.total(cfg, currency);
    const price = sat ? formatAssetAmount(micros, { symbol: "BTC" }) : jpy ? `${formatMicros(micros)} JPYC` : `$${formatMicros(micros)}`;
    const which = sat ? " for Lightning" : jpy ? " for JPY assets" : "";
    // Messages carry the price only: limit, spend and balance values never leave the server.
    if (micros > perCall) {
      throw new SpendLimitError(`Price ${price} exceeds the per-call limit${which}. Payment was not made.`, "PER_CALL_LIMIT");
    }
    if (this.spent[currency] + SpendGuard.charge(cfg, micros, currency) > perSession) {
      throw new SpendLimitError(`Price ${price} would exceed the per-session limit${which}. Payment was not made.`, "PER_SESSION_LIMIT");
    }
  }

  record(micros: bigint, currency: Currency = "USD"): void {
    this.spent[currency] += micros;
  }

  /** Undo a reservation when the seller rejected the payment (nothing settled). */
  release(micros: bigint, currency: Currency = "USD"): void {
    this.spent[currency] -= micros;
    if (this.spent[currency] < 0n) this.spent[currency] = 0n;
  }

  /** What the agent may see about the limits: that they exist, not their values. */
  summary(cfg: SpendConfig) {
    return {
      perCallLimit: "set by the wallet owner",
      perSessionLimit: "set by the wallet owner",
      allowedHosts: cfg.allowedHosts.length ? cfg.allowedHosts : "all hosts",
      network: cfg.network,
      probeMode: cfg.probeMode,
      priceMismatch: cfg.priceMismatch,
      retryWithReceipt: cfg.retryWithReceipt,
      reportToProbe: cfg.reportToProbe,
    };
  }
}
