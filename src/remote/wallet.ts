import { onchainUsdcBalance, testnetFundingNotes } from "../balance.js";
import { ARBITRUM, AVALANCHE, BASE, BASE_SEPOLIA, CHAINS, KAIA, LNBTC, POLYGON, SOLANA, SOLANA_DEVNET } from "../chains.js";
import { ProviderConfigError, assertChain, type FundingInfo, type WalletProvider } from "../providers/types.js";
import type { RemoteParams } from "./params.js";

/**
 * The owner's own wallets, known only by their public addresses from the connection URL.
 * It cannot sign: every payment is signed by the owner in their browser wallet on the approval page.
 */
export class AddressWallet implements WalletProvider {
  readonly id = "browser" as const;

  constructor(private readonly p: RemoteParams) {}

  /**
   * Solana, Base and Polygon for the network mode (Polygon on mainnet only), with or without addresses in the URL:
   * for a chain with no address, the user connects the wallet on the approval page (Phantom for Solana, Rabby /
   * MetaMask for Base, Polygon, Kaia and Avalanche). The `base` address in the URL is the EVM address, used on those too.
   */
  chains(): string[] {
    // Lightning and Arbitrum are used only when the user asks to pay with them (see select.ts).
    return this.p.network === "testnet" ? [SOLANA_DEVNET, BASE_SEPOLIA] : [SOLANA, BASE, POLYGON, KAIA, AVALANCHE, ARBITRUM, LNBTC];
  }

  /**
   * Order of preference when a seller takes several chains at the same price: chains whose address is
   * in the URL first, then Solana before Base.
   */
  preferredChains(): string[] {
    const all = this.chains();
    return [...all.filter((c) => this.knows(c)), ...all.filter((c) => !this.knows(c))];
  }

  /** Whether the connection URL fixes the paying address for this chain. */
  knows(chain: string): boolean {
    const family = CHAINS[chain]?.family;
    // Lightning has no payer address: the user pays from any wallet on the approval page.
    if (family === "lightning") return false;
    return family === "solana" ? !!this.p.solana : !!this.p.base;
  }

  async address(chain: string): Promise<string> {
    assertChain(this, chain);
    if (CHAINS[chain].family === "lightning") throw new ProviderConfigError("Lightning has no wallet address: the user pays the invoice from their own Lightning wallet.");
    const a = CHAINS[chain].family === "solana" ? this.p.solana : this.p.base;
    if (!a) {
      throw new ProviderConfigError(
        "This connection has no wallet address: the user picks the wallet on the approval page when paying. " +
          "To read a balance, ask the user for their wallet address and use it with get_wallet_balance's address argument.",
      );
    }
    return a;
  }

  async usdcBalance(chain: string): Promise<string> {
    return onchainUsdcBalance(chain, await this.address(chain));
  }

  async fundingInfo(chain: string): Promise<FundingInfo> {
    return { address: await this.address(chain), notes: testnetFundingNotes(chain) };
  }

  async ready(): Promise<{ ok: boolean; reason?: string }> {
    return { ok: true };
  }
}
