// Bundles the Crossmint wallet and auth SDKs (versions pinned in package.json) into one ES module for the approval
// page, which has no React: public/crossmint/wallets-<version>.js. Loaded only when the user picks Crossmint.
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync(new URL("../node_modules/@crossmint/wallets-sdk/package.json", import.meta.url), "utf8")).version;
const out = `public/crossmint/wallets-${version}.js`;
await build({
  entryPoints: ["src/remote/browser/crossmint-entry.js"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2020",
  minify: true,
  // A Node-only fallback (import("crypto")) the browser never reaches: it has crypto.subtle.
  external: ["crypto"],
  define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
  outfile: out,
  logLevel: "warning",
});
console.log(`crossmint: ${out}`);
