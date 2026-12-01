import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, cpSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findStores } from "../src/stores/find.js";
import type { Store } from "../src/stores/types.js";

const store = (o: Partial<Store> = {}): Store => ({
  id: "rice-shop",
  name: "Rice Shop",
  country: "JP",
  categories: ["food"],
  ships_to: ["JP"],
  url: "https://rice.example/checkout",
  keywords: ["米", "rice"],
  payment_methods: [
    { asset: "JPYC", network: "polygon", mechanism: "address shown by the store", steps: ["Choose JPYC at checkout", "Send the amount shown"] },
    { asset: "USDC", network: "base", mechanism: "Shopify Payments (USDC)", steps: ["Choose USDC"] },
    { asset: "BTC", network: "lightning", mechanism: "BTCPay Server", steps: ["Pay the invoice"] },
  ],
  checks: [
    { date: "2026-12-01", asset: "JPYC", network: "polygon", tx: "0x" + "ab".repeat(32), amount: "1500", result: "paid" },
    { date: "2026-11-20", asset: "JPYC", network: "polygon", tx: "0x" + "cd".repeat(32), amount: "1500", result: "paid" },
    { date: "2026-12-01", asset: "USDC", network: "base", tx: "0x" + "ef".repeat(32), amount: "10.00", result: "failed" },
  ],
  ...o,
});

describe("find_stores", () => {
  it("returns only payment methods a test purchase paid, with the latest paid date", () => {
    const [s] = findStores({}, [store()]);
    expect(s.checkout_url).toBe("https://rice.example/checkout");
    expect(s.payment_methods).toEqual([
      { asset: "JPYC", network: "polygon", mechanism: "address shown by the store", steps: ["Choose JPYC at checkout", "Send the amount shown"], last_checked: "2026-12-01" },
    ]);
    expect(s.last_checked).toBe("2026-12-01");
  });

  it("filters by asset, network, shipping country, category and keyword (any language)", () => {
    const all = [store()];
    expect(findStores({ asset: "jpyc", keyword: "米" }, all)).toHaveLength(1);
    expect(findStores({ asset: "USDC" }, all)).toHaveLength(0); // its USDC purchase failed
    expect(findStores({ asset: "BTC" }, all)).toHaveLength(0); // never checked
    expect(findStores({ network: "polygon", ship_to: "jp", category: "Food" }, all)).toHaveLength(1);
    expect(findStores({ ship_to: "US" }, all)).toHaveLength(0);
    expect(findStores({ keyword: "Rice" }, all)).toHaveLength(1);
    expect(findStores({ keyword: "coffee" }, all)).toHaveLength(0);
  });

  it("digital goods (no shipping) and worldwide shipping match any country", () => {
    expect(findStores({ ship_to: "US" }, [store({ ships_to: [] })])[0].ships_to).toBe("no shipping (digital goods)");
    expect(findStores({ ship_to: "US" }, [store({ ships_to: ["*"] })])).toHaveLength(1);
  });

  it("leaves out a store with no confirmed payment", () => {
    expect(findStores({}, [store({ checks: [] })])).toEqual([]);
  });
});

describe("store files (scripts/build-stores.mjs)", () => {
  const build = (files: Record<string, unknown>) => {
    const root = mkdtempSync(join(tmpdir(), "stores-"));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "data", "stores"), { recursive: true });
    mkdirSync(join(root, "src", "stores"), { recursive: true });
    cpSync(new URL("../scripts/build-stores.mjs", import.meta.url), join(root, "scripts", "build-stores.mjs"));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(root, "data", "stores", name), JSON.stringify(body));
    try {
      return { ok: true, out: execFileSync("node", [join(root, "scripts", "build-stores.mjs")], { encoding: "utf8", stdio: "pipe" }) };
    } catch (e: any) {
      return { ok: false, out: String(e.stderr) };
    }
  };

  it("accepts a valid store", () => {
    expect(build({ "rice-shop.json": store() })).toMatchObject({ ok: true });
  });

  it("refuses personal details in a check, and a check for a method the store does not list", () => {
    const withAddress = store({ checks: [{ ...store().checks[0], address: "Tokyo ..." } as any] });
    expect(build({ "rice-shop.json": withAddress }).out).toMatch(/checks\[0\] has "address", which is not allowed/);
    const otherMethod = store({ checks: [{ ...store().checks[0], network: "base" }] });
    expect(build({ "rice-shop.json": otherMethod }).out).toMatch(/not in payment_methods/);
  });

  it("requires the id to match the file name and the URL to be https", () => {
    expect(build({ "other.json": store() }).out).toMatch(/must equal the file name/);
    expect(build({ "rice-shop.json": store({ url: "http://rice.example" }) }).out).toMatch(/must be https/);
  });

  it("the committed catalog matches data/stores", () => {
    execFileSync("node", [new URL("../scripts/build-stores.mjs", import.meta.url).pathname, "--check"], { stdio: "pipe" });
  });
});
