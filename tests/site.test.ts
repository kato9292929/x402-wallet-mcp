import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { handleMcp } from "../src/remote/http.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

async function remoteTools(): Promise<string[]> {
  const res = await handleMcp(
    new Request("https://agentpay.x402jp.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  const text = await res.text();
  const json = text.trimStart().startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return JSON.parse(json).result.tools.map((t: { name: string }) => t.name);
}

describe("the front page says what the remote server does", () => {
  it("lists the remote server's tools, and their number", async () => {
    const tools = await remoteTools();
    const list = html.slice(html.indexOf('<dl class="tools'));
    const shown = [...list.slice(0, list.indexOf("</dl>")).matchAll(/<dt>([a-z0-9_]+)<\/dt>/g)].map((m) => m[1]);
    expect([...shown].sort()).toEqual([...tools].sort());
    expect(html.match(/>(\d+) tools</)?.[1]).toBe(String(tools.length));
  });

  it("states the default spending limits", () => {
    const text = html.match(/<h3>Spending limits<\/h3>\s*<p>(.*?)<\/p>/s)?.[1];
    const c = DEFAULT_CONFIG;
    const n = (v: string) => Number(v).toLocaleString("en-US");
    expect(text).toContain(`At most $${c.perCallMaxUsd} per payment and $${c.perSessionMaxUsd} per wallet per 24 hours`);
    expect(text).toContain(`at most ${n(c.perCallMaxJpy)} JPYC per payment and ${n(c.perSessionMaxJpy)} JPYC per 24 hours`);
    expect(text).toContain(`at most ${n(c.perCallMaxSats)} sats per payment and ${n(c.perSessionMaxSats)} sats per 24 hours`);
    expect(text).toContain(`up to ${n(c.perCallMaxFeeSats)} sats of it per payment`);
  });

  it("states the same default limits in the safety section, above How to Pay", () => {
    const at = html.indexOf('id="safety"');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(html.indexOf('id="how"'));
    const c = DEFAULT_CONFIG;
    expect(html.match(/<h3>Limits by default<\/h3>\s*<p>(.*?)<\/p>/s)?.[1]).toContain(`$${c.perCallMaxUsd} per payment and $${c.perSessionMaxUsd} per 24 hours`);
  });

  it("shows a logo, or initials, for every paid API", () => {
    const entries = html.split('<li class="api">').slice(1);
    for (const e of entries) {
      const src = e.match(/^\s*<img class="api-logo" src="([^"]+)"/)?.[1];
      if (src) expect(existsSync(new URL(`../public${src}`, import.meta.url)), src).toBe(true);
      else expect(e).toMatch(/^\s*<span class="api-logo" aria-hidden="true">[A-Z]{2}<\/span>/);
    }
  });
});
