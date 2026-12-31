import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryStore, upstashStore, type SpendReservation, type Store } from "../src/remote/store.js";

/**
 * The 24-hour total's two operations, in memory and as the Lua scripts Upstash runs. The scripts run here in a local
 * redis-server behind Upstash's REST form (skipped where redis-server is not installed).
 */
const hasRedis = (() => {
  try {
    execFileSync("redis-server", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

const DAY = 86400_000;
const NOW = Date.now();
const entry = (id: string, m: number, o: object = {}) => ({ t: NOW, m: String(m), id, ...o });
const ask = (e: any, limit: number | null, o: Partial<SpendReservation> = {}): SpendReservation => ({ key: "ap:s:a", entry: e, limit: limit === null ? null : BigInt(limit), now: NOW, windowMs: DAY, ...o });

function behaves(make: () => Promise<Store>) {
  it("adds up to the limit and no further; entries without an id count", async () => {
    const s = await make();
    await s.set("ap:s:a", [{ t: NOW - 1000, m: "900000" }, { t: NOW - DAY, m: "999999" }], 86400);
    const r = await Promise.all([s.reserve(ask(entry("1", 80000), 1_000_000)), s.reserve(ask(entry("2", 80000), 1_000_000))]);
    expect(r.sort()).toEqual([false, true]);
    expect(((await s.get("ap:s:a")) as any[]).reduce((a, e) => a + Number(e.m), 0)).toBe(980000);
    expect(await s.reserve(ask(entry("3", 20000), 1_000_000))).toBe(true);
    expect(await s.reserve(ask(entry("4", 1), 1_000_000))).toBe(false);
    expect(await s.reserve(ask(entry("5", 1), null))).toBe(true);
  });

  it("counts an id once, currencies apart, and all the addresses given", async () => {
    const s = await make();
    expect(await s.reserve(ask(entry("1", 60), 100))).toBe(true);
    expect(await s.reserve(ask(entry("1", 60), 100))).toBe(true);
    expect(await s.get("ap:s:a")).toEqual([entry("1", 60)]);
    expect(await s.reserve(ask(entry("2", 100, { c: "JPY" }), 100))).toBe(true);
    expect(await s.reserve(ask(entry("3", 100, { c: "SAT" }), 100))).toBe(true);
    const both = { key: "ap:s:b", sumKeys: ["ap:s:a", "ap:s:b"] };
    expect(await s.reserve(ask(entry("4", 41), 100, both))).toBe(false);
    expect(await s.reserve(ask(entry("4", 40), 100, both))).toBe(true);
    expect(await s.get("ap:s:b")).toEqual([entry("4", 40)]);
  });

  it("takes one payment off by id, or one old entry when asked", async () => {
    const s = await make();
    await s.release("ap:s:a", "none");
    await s.set("ap:s:a", [{ t: NOW, m: "5" }, { t: NOW, m: "5" }, entry("1", 7)], 86400);
    await s.release("ap:s:a", "2");
    expect(await s.get("ap:s:a")).toHaveLength(3);
    await s.release("ap:s:a", "2", { m: "5" });
    await s.release("ap:s:a", "1", { m: "5" });
    expect(await s.get("ap:s:a")).toEqual([{ t: NOW, m: "5" }]);
    await s.release("ap:s:a", "2", { m: "5" });
    expect(await s.get("ap:s:a")).toEqual([]);
    expect(await s.reserve(ask(entry("3", 1), 1))).toBe(true);
  });

  it("holds an unpaid invoice until its time, and for good once it is paid", async () => {
    const s = await make();
    const at = (ms: number) => ({ now: NOW + ms });
    await s.reserve(ask(entry("1", 100, { x: NOW + 1000 }), 100));
    expect(await s.reserve(ask(entry("2", 1), 100, at(999)))).toBe(false);
    await s.reserve(ask(entry("1", 100, { x: NOW + 2000 }), 100, at(500)));
    expect(await s.reserve(ask(entry("2", 1), 100, at(1500)))).toBe(false);
    await s.reserve(ask(entry("1", 100), null, at(1600)));
    expect(await s.reserve(ask(entry("2", 1), 100, at(5000)))).toBe(false);
    expect(await s.get("ap:s:a")).toEqual([entry("1", 100)]);
    await s.reserve(ask(entry("3", 9, { x: NOW + 1000 }), null));
    expect(await s.reserve(ask(entry("4", 1), 200, at(1001)))).toBe(true);
    expect(((await s.get("ap:s:a")) as any[]).map((e) => e.id)).toEqual(["1", "4"]);
  });
}

describe("the 24-hour total in memory", () => behaves(async () => memoryStore()));

describe.skipIf(!hasRedis)("the 24-hour total in Redis", () => {
  let redis: ChildProcess;
  let sock: Socket;
  let http: Server;
  let url: string;
  const waiting: ((v: any) => void)[] = [];
  /** One command at a time, in Redis' own protocol. */
  const command = (args: string[]) =>
    new Promise<any>((resolve) => {
      waiting.push(resolve);
      sock.write(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`);
    });

  beforeAll(async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    redis = spawn("redis-server", ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
    for (let i = 0; ; i++) {
      const up = await new Promise<boolean>((done) => {
        sock = connect(port, "127.0.0.1", () => done(true)).on("error", () => done(false));
      });
      if (up) break;
      if (i > 50) throw new Error("redis-server did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
    let buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const [kind, head] = [String.fromCharCode(buf[0]), buf.subarray(1, nl).toString()];
        let end = nl + 2;
        let value: any = kind === ":" ? Number(head) : kind === "-" ? { error: head } : head;
        if (kind === "$") {
          const n = Number(head);
          if (n >= 0 && buf.length < end + n + 2) return;
          value = n < 0 ? null : buf.subarray(end, end + n).toString();
          if (n >= 0) end += n + 2;
        }
        buf = buf.subarray(end);
        waiting.shift()!(value);
      }
    });
    http = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      const json = JSON.parse(body);
      const many = Array.isArray(json[0]);
      const b64 = req.headers["upstash-encoding"] === "base64";
      const out = [];
      for (const c of many ? json : [json]) {
        const v = await command(c.map(String));
        out.push(v?.error ? { error: v.error } : { result: b64 && typeof v === "string" && v !== "OK" ? Buffer.from(v).toString("base64") : v });
      }
      res.writeHead(out[0].error ? 400 : 200, { "content-type": "application/json" }).end(JSON.stringify(many ? out : out[0]));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(http.address() as any).port}`;
  });
  afterAll(() => {
    http?.close();
    sock?.destroy();
    redis?.kill();
  });

  const fresh = async () => {
    await command(["FLUSHALL"]);
    return upstashStore(url, "t");
  };
  behaves(fresh);

  it("keeps the list a day from its last payment", async () => {
    const s = await fresh();
    await s.reserve(ask(entry("1", 5), 100));
    expect(await command(["PTTL", "ap:s:a"])).toBeGreaterThan(DAY - 5000);
    await command(["PEXPIRE", "ap:s:a", "5000"]);
    await s.release("ap:s:a", "1");
    expect(await command(["PTTL", "ap:s:a"])).toBeLessThanOrEqual(5000);
  });

  it("gives the same answers and the same lists as in memory over random payments", async () => {
    const [a, b] = [memoryStore(), await fresh()];
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 400; i++) {
      const key = `ap:s:${rnd(2)}`;
      const id = String(rnd(25));
      const now = NOW + i * 400_000;
      const c = [undefined, "JPY", "SAT"][rnd(3)];
      if (rnd(4) === 0) {
        const legacy = rnd(2) ? { m: String(rnd(5) * 100) } : undefined;
        await Promise.all([a.release(key, id, legacy), b.release(key, id, legacy)]);
      } else {
        const e: any = { t: now, m: String(rnd(5) * 100), id, ...(c ? { c } : {}), ...(rnd(4) === 0 ? { x: now + rnd(3_000_000) } : {}), ...(rnd(5) === 0 ? { w: now + rnd(3_000_000) } : {}) };
        const r = { key, sumKeys: rnd(2) ? ["ap:s:0", "ap:s:1"] : [], entry: e, limit: rnd(6) === 0 ? null : 900n, now, windowMs: DAY };
        expect(await b.reserve(structuredClone(r) as any), `step ${i}`).toBe(await a.reserve(structuredClone(r) as any));
      }
      for (const k of ["ap:s:0", "ap:s:1"]) expect((await b.get(k)) ?? [], `step ${i}`).toEqual((await a.get(k)) ?? []);
    }
  });
});
