/** Remote server (app/): the route files only mount the handlers compiled into dist/remote. */
export default {
  // "/", "/terms", "/privacy" and "/updates" show the static pages in public/.
  async rewrites() {
    return [
      { source: "/", destination: "/index.html" },
      { source: "/terms", destination: "/terms.html" },
      { source: "/privacy", destination: "/privacy.html" },
      { source: "/updates", destination: "/updates/index.html" },
      { source: "/updates/crossmint", destination: "/updates/crossmint.html" },
      { source: "/updates/near-intents", destination: "/updates/near-intents.html" },
      { source: "/updates/chains", destination: "/updates/chains.html" },
      { source: "/updates/lightning", destination: "/updates/lightning.html" },
    ];
  },
  // The site does not use next/image: this turns off the image conversion endpoint (/_next/image).
  images: { unoptimized: true },
  typescript: { tsconfigPath: "tsconfig.next.json" },
  serverExternalPackages: [
    "@coinbase/cdp-sdk",
    "@privy-io/node",
    "@crossmint/wallets-sdk",
    "@x402/core",
    "@x402/evm",
    "@x402/svm",
    "@x402/extensions",
    "@x402/fetch",
    "@solana/kit",
    "@solana/web3.js",
    "viem",
    "mcp-handler",
    "@modelcontextprotocol/server",
    "@upstash/redis",
  ],
};
