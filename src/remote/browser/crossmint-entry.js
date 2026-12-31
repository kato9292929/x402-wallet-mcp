// Bundled into public/crossmint/wallets-<version>.js by scripts/build-crossmint.mjs for the approval page (no React).
export { createCrossmint, CrossmintWallets, EVMWallet } from "@crossmint/wallets-sdk";
export { CrossmintAuth as CrossmintAuthClient } from "@crossmint/client-sdk-auth";
// Passkeys for the AgentPay402 login, made the same way the wallets SDK makes them (its own ox), so one passkey
// logs in and signs for the wallet.
export { WebAuthnP256 } from "ox";
// Checks the address a transfer goes to (EIP-55 checksum) on the wallet page.
export { Address } from "ox";
