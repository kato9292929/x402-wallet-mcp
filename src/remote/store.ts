import type { Currency } from "../chains.js";

/**
 * Short-lived state for the remote server: payments waiting for approval, built payments waiting
 * for the wallet's signature, results, 24-hour totals and remembered refusals.
 *
 * On Vercel this is Upstash Redis (the variables the Vercel Marketplace integration sets:
 * KV_REST_API_URL / KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN).
 * Without them, outside Vercel, it falls back to memory (local runs and tests).
 */
/** One payment in a wallet's 24-hour total (a list of these under one key). */
export interface SpendEntry {
  /** When it was reserved (ms). It counts for `windowMs` from then. */
  t: number;
  /** Micro-units of the currency, as a decimal string. */
  m: string;
  /** Currency (USD when absent). */
  c?: Currency;
  /** The payment's request id. Entries written before ids were kept have none. */
  id?: string;
  /** Lightning, invoice shown but not known to be paid: counts until this time (ms) only. */
  x?: number;
  /** NEAR Intents, deposit address shown but no transfer seen: from this time (ms) on, the chain is to be asked. Counts meanwhile. */
  w?: number;
}

export interface SpendReservation {
  /** The list the entry is written to. */
  key: string;
  /** Lists added up against the limit (the addresses in one connection URL); `key` is always included. */
  sumKeys?: string[];
  entry: SpendEntry & { id: string };
  /** Micro-units; null records the entry whatever the total is (money that has already moved). */
  limit: bigint | null;
  now: number;
  windowMs: number;
}

export interface Store {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSec: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Sets only if the key does not exist. Returns whether it was set. */
  setIfAbsent(key: string, value: unknown, ttlSec: number): Promise<boolean>;
  /** Adds `by` and (re)sets the expiry. Returns the new value. */
  incr(key: string, by: number, ttlSec: number): Promise<number>;
  /**
   * Checks a 24-hour total and adds the entry in one step, so two payments cannot both pass on the same total.
   * Returns whether it is counted. An id already counted is not added again: its `x` / `w` move to the later time, or
   * go away when the entry has none (the payment is then known to be made).
   */
  reserve(r: SpendReservation): Promise<boolean>;
  /**
   * Takes a payment off the total by its id. `legacy`: when the id is not there, takes off one entry without an id of
   * this amount and currency instead (written before ids were kept).
   */
  release(key: string, id: string, legacy?: { m: string; c?: Currency }): Promise<void>;
}

/** Whether an entry counts at `now`. */
export const counts = (e: SpendEntry, now: number, windowMs: number) => now - e.t < windowMs && (e.x === undefined || e.x > now);

/** The same as the memory store's reserve, run inside Redis. Amounts stay below 2^53 micro-units, so numbers are exact. */
export const RESERVE_LUA = `
local entry = cjson.decode(ARGV[1])
local limit, now, window = ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4])
local function live(k)
  local out = {}
  local v = redis.call('GET', k)
  if v then
    for _, e in ipairs(cjson.decode(v)) do
      if now - e.t < window and (not e.x or e.x > now) then out[#out + 1] = e end
    end
  end
  return out
end
local function save(k, list) redis.call('SET', k, cjson.encode(list), 'PX', window) end
local total, own = 0, nil
for i, k in ipairs(KEYS) do
  local list = live(k)
  if i == 1 then own = list end
  for _, e in ipairs(list) do
    if e.id == entry.id then
      for _, f in ipairs({'x', 'w'}) do
        if e[f] then e[f] = entry[f] and math.max(e[f], entry[f]) or nil end
      end
      save(k, list)
      return 1
    end
    if (e.c or 'USD') == (entry.c or 'USD') then total = total + tonumber(e.m) end
  end
end
if limit ~= '' and total + tonumber(entry.m) > tonumber(limit) then return 0 end
own[#own + 1] = entry
save(KEYS[1], own)
return 1
`;

export const RELEASE_LUA = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local list = cjson.decode(v)
local at = nil
for i, e in ipairs(list) do if e.id == ARGV[1] then at = i end end
if not at and ARGV[2] ~= '' then
  for i, e in ipairs(list) do
    if not at and not e.id and e.m == ARGV[2] and (e.c or 'USD') == ARGV[3] then at = i end
  end
end
if not at then return 0 end
table.remove(list, at)
redis.call('SET', KEYS[1], #list == 0 and '[]' or cjson.encode(list), 'KEEPTTL')
return 1
`;

/** The keys of a reservation, the one written to first, each once. */
const reservationKeys = (r: SpendReservation) => [...new Set([r.key, ...(r.sumKeys ?? [])])];

export class StoreConfigError extends Error {}

export function memoryStore(now: () => number = Date.now): Store {
  const m = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = m.get(k);
    if (e && e.exp <= now()) {
      m.delete(k);
      return undefined;
    }
    return e;
  };
  return {
    async get<T>(k: string) {
      const e = live(k);
      return e ? (JSON.parse(e.v) as T) : null;
    },
    async set(k, v, ttl) {
      m.set(k, { v: JSON.stringify(v), exp: now() + ttl * 1000 });
    },
    async del(k) {
      m.delete(k);
    },
    async setIfAbsent(k, v, ttl) {
      if (live(k)) return false;
      m.set(k, { v: JSON.stringify(v), exp: now() + ttl * 1000 });
      return true;
    },
    async incr(k, by, ttl) {
      const n = (live(k) ? Number(JSON.parse(m.get(k)!.v)) : 0) + by;
      m.set(k, { v: JSON.stringify(n), exp: now() + ttl * 1000 });
      return n;
    },
    // No await between reading and writing: nothing else runs in between, as in Redis.
    async reserve(r) {
      const lists = reservationKeys(r).map((k) => {
        const e = live(k);
        return { k, list: (e ? (JSON.parse(e.v) as SpendEntry[]) : []).filter((x) => counts(x, r.now, r.windowMs)) };
      });
      const save = (k: string, list: SpendEntry[]) => m.set(k, { v: JSON.stringify(list), exp: now() + r.windowMs });
      let total = 0n;
      for (const { k, list } of lists) {
        const same = list.find((e) => e.id === r.entry.id);
        if (same) {
          for (const f of ["x", "w"] as const) {
            if (same[f] === undefined) continue;
            if (r.entry[f] === undefined) delete same[f];
            else same[f] = Math.max(same[f]!, r.entry[f]!);
          }
          save(k, list);
          return true;
        }
        for (const e of list) if ((e.c ?? "USD") === (r.entry.c ?? "USD")) total += BigInt(e.m);
      }
      if (r.limit !== null && total + BigInt(r.entry.m) > r.limit) return false;
      save(r.key, [...lists[0].list, r.entry]);
      return true;
    },
    async release(k, id, legacy) {
      const e = live(k);
      if (!e) return;
      const list = JSON.parse(e.v) as SpendEntry[];
      let at = list.findIndex((x) => x.id === id);
      if (at < 0 && legacy) at = list.findIndex((x) => !x.id && x.m === legacy.m && (x.c ?? "USD") === (legacy.c ?? "USD"));
      if (at < 0) return;
      list.splice(at, 1);
      m.set(k, { v: JSON.stringify(list), exp: e.exp });
    },
  };
}

export async function upstashStore(url: string, token: string): Promise<Store> {
  const { Redis } = await import("@upstash/redis");
  const r = new Redis({ url, token });
  return {
    async get<T>(k: string) {
      return ((await r.get<T>(k)) ?? null) as T | null;
    },
    async set(k, v, ttl) {
      await r.set(k, v, { ex: ttl });
    },
    async del(k) {
      await r.del(k);
    },
    async setIfAbsent(k, v, ttl) {
      return (await r.set(k, v, { ex: ttl, nx: true })) === "OK";
    },
    async incr(k, by, ttl) {
      const n = await r.incrby(k, by);
      await r.expire(k, ttl);
      return n;
    },
    async reserve(x) {
      const args = [JSON.stringify(x.entry), x.limit === null ? "" : x.limit.toString(), String(x.now), String(x.windowMs)];
      return (await r.eval<string[], number>(RESERVE_LUA, reservationKeys(x), args)) === 1;
    },
    async release(k, id, legacy) {
      await r.eval<string[], number>(RELEASE_LUA, [k], [id, legacy?.m ?? "", legacy?.c ?? "USD"]);
    },
  };
}

let cached: Promise<Store> | undefined;

export function getStore(): Promise<Store> {
  cached ??= (async () => {
    const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
    if (url && token) return upstashStore(url, token);
    if (process.env.VERCEL) {
      throw new StoreConfigError("Storage is not set up: add Upstash Redis to this Vercel project.");
    }
    return memoryStore();
  })();
  cached.catch(() => (cached = undefined));
  return cached;
}
