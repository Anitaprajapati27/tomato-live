import pg from "pg";
import { Redis } from "ioredis";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");

async function call(method, path, { token, body, headers } = {}) {
  const h = { ...(headers ?? {}) };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(BASE + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
}
let failed = 0;
const check = (name, ok, info) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(info)}`);
  if (!ok) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dLat = (km) => km / 111.195;

// ---- environment ----
const ver = (await redis.info("server")).match(/redis_version:(\S+)/)[1];
const [maj, min] = ver.split(".").map(Number);
check(`Redis >= 6.2 for GEOSEARCH (found ${ver})`, maj > 6 || (maj === 6 && min >= 2), ver);

const adm = await call("POST", "/api/auth/login", {
  body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
});
check("admin login works", adm.status === 200 && !!adm.body?.token, adm);
const admin = adm.body.token;

// Random location per run so riders from earlier runs can't pollute the results
const center = { lat: 10 + Math.random() * 30, lng: 60 + Math.random() * 60 };
const a = (await call("POST", "/api/eval/actors", {
  body: { riders: 100, restaurants: 0, customers: 1, near: center, rider_capacity: 2 },
})).body;
const riders = a.riders, cust = a.customers[0];
const [r0, r1, r2, r3, r4] = riders;

const pingPath = (rd) => `/api/riders/${rd.id}/location`;
const ping = (rd, lat, lng, extra = {}, token = rd.token) =>
  call("POST", pingPath(rd), { token, body: { lat, lng, ...extra } });
const nearby = (km, limit = 20) =>
  call("GET", `/api/riders/nearby?lat=${center.lat}&lng=${center.lng}&radius_km=${km}&limit=${limit}`, { token: admin });
const status = async (id) => (await db.query("SELECT status FROM riders WHERE user_id = $1", [id])).rows[0].status;

// ---- auth + validation ----
let r = await call("POST", pingPath(r0), { body: { lat: 1, lng: 1 } });
check("no token -> 401", r.status === 401 && r.body?.error?.code === "UNAUTHORIZED", r);
r = await call("POST", pingPath(r0), { body: { lat: 999 } });
check("no token + invalid body -> 401 (auth before validation)", r.status === 401, r);
r = await ping(r0, 1, 1, {}, cust.token);
check("customer token -> 403", r.status === 403, r);
r = await ping(r0, 1, 1, {}, r1.token);
check("rider posting for another rider -> 403", r.status === 403, r);
r = await ping(r0, 95, 10);
check("lat out of range -> 400 VALIDATION_ERROR", r.status === 400 && r.body?.error?.code === "VALIDATION_ERROR", r);
r = await call("POST", pingPath(r0), { token: r0.token, body: { lat: 10 } });
check("missing lng -> 400", r.status === 400, r);

// ---- nearest queries ----
const placed = [[r0, 0.5], [r1, 1], [r2, 2], [r3, 3], [r4, 10]];
const rs = [];
for (const [rd, km] of placed) rs.push(await ping(rd, center.lat + dLat(km), center.lng));
check("5 valid pings -> 200", rs.every((x) => x.status === 200 && x.body.ok === true), rs.map((x) => x.status));

check("first ping flips rider to ONLINE in Postgres", (await status(r0.id)) === "ONLINE", await status(r0.id));
const h = await redis.hgetall(`rider:loc:${r0.id}`);
check("latest location stored in Redis", Math.abs(Number(h.lat) - (center.lat + dLat(0.5))) < 1e-6, h);

r = await nearby(5);
let ids = r.body?.riders?.map((x) => x.id);
check("nearby 5km -> r0,r1,r2,r3 nearest-first, r4 (10km) excluded",
  JSON.stringify(ids) === JSON.stringify([r0, r1, r2, r3].map((x) => x.id)), r.body);
check("distances are sensible (0.5km and 3km)",
  Math.abs(r.body.riders[0].distance_km - 0.5) < 0.05 && Math.abs(r.body.riders[3].distance_km - 3) < 0.05, r.body);
r = await nearby(15);
check("nearby 15km -> all 5 riders", r.body?.riders?.length === 5, r.body);

await ping(r3, center.lat + dLat(0.1), center.lng, { heading: 90, speed: 7 });
r = await nearby(5);
check("after r3 moves closer it becomes nearest", r.body?.riders?.[0]?.id === r3.id, r.body);

// ---- offline detection ----
await redis.zadd("riders:lastseen", Date.now() - 61_000, r0.id); // pretend r0 went silent 61s ago
r = await nearby(5);
check("rider silent >60s is excluded from nearby immediately", !r.body.riders.some((x) => x.id === r0.id), r.body);

let swept = false;
for (let i = 0; i < 20 && !swept; i++) {
  const s = await status(r0.id), g = await redis.zscore("riders:geo", r0.id);
  if (s === "OFFLINE" && g === null) swept = true; else await sleep(1000);
}
check("sweeper marks it OFFLINE in Postgres and removes it from GEO", swept);

r = await ping(r0, center.lat + dLat(0.5), center.lng);
check("offline rider pings again -> 200", r.status === 200, r);
r = await nearby(5);
check("rider is back in nearby results", r.body.riders.some((x) => x.id === r0.id), r.body);
check("rider is ONLINE again in Postgres", (await status(r0.id)) === "ONLINE");

// ---- write throughput: 100 riders x 5 rounds of pings ----
let ok = 0, total = 0;
const t0 = performance.now();
for (let round = 0; round < 5; round++) {
  const rr = await Promise.all(riders.map((rd) =>
    ping(rd, center.lat + (Math.random() - 0.5) * 0.04, center.lng + (Math.random() - 0.5) * 0.04)));
  total += rr.length; ok += rr.filter((x) => x.status === 200).length;
}
const ms = performance.now() - t0;
console.log(`      ${total} pings in ${ms.toFixed(0)} ms (${Math.round(total / (ms / 1000))} pings/s)`);
check("500 pings from 100 riders all succeed", ok === total, { ok, total });
check("all 100 riders in the GEO set", (await redis.zcard("riders:geo")) >= 100);
const online = (await db.query("SELECT count(*)::int c FROM riders WHERE user_id = ANY($1::uuid[]) AND status='ONLINE'", [riders.map((x) => x.id)])).rows[0].c;
check("all 100 riders ONLINE in Postgres", online === 100, online);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
await db.end(); redis.disconnect();
process.exit(failed ? 1 : 0);