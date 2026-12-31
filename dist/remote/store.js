/** Whether an entry counts at `now`. */
export const counts = (e, now, windowMs) => now - e.t < windowMs && (e.x === undefined || e.x > now);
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
const reservationKeys = (r) => [...new Set([r.key, ...(r.sumKeys ?? [])])];
export class StoreConfigError extends Error {
}
export function memoryStore(now = Date.now) {
    const m = new Map();
    const live = (k) => {
        const e = m.get(k);
        if (e && e.exp <= now()) {
            m.delete(k);
            return undefined;
        }
        return e;
    };
    return {
        async get(k) {
            const e = live(k);
            return e ? JSON.parse(e.v) : null;
        },
        async set(k, v, ttl) {
            m.set(k, { v: JSON.stringify(v), exp: now() + ttl * 1000 });
        },
        async del(k) {
            m.delete(k);
        },
        async setIfAbsent(k, v, ttl) {
            if (live(k))
                return false;
            m.set(k, { v: JSON.stringify(v), exp: now() + ttl * 1000 });
            return true;
        },
        async incr(k, by, ttl) {
            const n = (live(k) ? Number(JSON.parse(m.get(k).v)) : 0) + by;
            m.set(k, { v: JSON.stringify(n), exp: now() + ttl * 1000 });
            return n;
        },
        // No await between reading and writing: nothing else runs in between, as in Redis.
        async reserve(r) {
            const lists = reservationKeys(r).map((k) => {
                const e = live(k);
                return { k, list: (e ? JSON.parse(e.v) : []).filter((x) => counts(x, r.now, r.windowMs)) };
            });
            const save = (k, list) => m.set(k, { v: JSON.stringify(list), exp: now() + r.windowMs });
            let total = 0n;
            for (const { k, list } of lists) {
                const same = list.find((e) => e.id === r.entry.id);
                if (same) {
                    for (const f of ["x", "w"]) {
                        if (same[f] === undefined)
                            continue;
                        if (r.entry[f] === undefined)
                            delete same[f];
                        else
                            same[f] = Math.max(same[f], r.entry[f]);
                    }
                    save(k, list);
                    return true;
                }
                for (const e of list)
                    if ((e.c ?? "USD") === (r.entry.c ?? "USD"))
                        total += BigInt(e.m);
            }
            if (r.limit !== null && total + BigInt(r.entry.m) > r.limit)
                return false;
            save(r.key, [...lists[0].list, r.entry]);
            return true;
        },
        async release(k, id, legacy) {
            const e = live(k);
            if (!e)
                return;
            const list = JSON.parse(e.v);
            let at = list.findIndex((x) => x.id === id);
            if (at < 0 && legacy)
                at = list.findIndex((x) => !x.id && x.m === legacy.m && (x.c ?? "USD") === (legacy.c ?? "USD"));
            if (at < 0)
                return;
            list.splice(at, 1);
            m.set(k, { v: JSON.stringify(list), exp: e.exp });
        },
    };
}
export async function upstashStore(url, token) {
    const { Redis } = await import("@upstash/redis");
    const r = new Redis({ url, token });
    return {
        async get(k) {
            return ((await r.get(k)) ?? null);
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
            return (await r.eval(RESERVE_LUA, reservationKeys(x), args)) === 1;
        },
        async release(k, id, legacy) {
            await r.eval(RELEASE_LUA, [k], [id, legacy?.m ?? "", legacy?.c ?? "USD"]);
        },
    };
}
let cached;
export function getStore() {
    cached ??= (async () => {
        const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
        const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
        if (url && token)
            return upstashStore(url, token);
        if (process.env.VERCEL) {
            throw new StoreConfigError("Storage is not set up: add Upstash Redis to this Vercel project.");
        }
        return memoryStore();
    })();
    cached.catch(() => (cached = undefined));
    return cached;
}
