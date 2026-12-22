import { redis } from "../../redis.js";
import { config } from "../../config.js";
import { query } from "../../db/pool.js";
import { riderChannel } from "../tracking/events.js";

export const GEO_KEY = "riders:geo";        // GEO set: riderId -> position
export const SEEN_KEY = "riders:lastseen";  // ZSET: riderId -> last ping (ms)
export const locKey = (id: string) => `rider:loc:${id}`;

export type Ping = { lat: number; lng: number; heading?: number; speed?: number };

export async function recordPing(riderId: string, p: Ping) {
  const now = Date.now();
  const fields: Record<string, string | number> = { lat: p.lat, lng: p.lng, ts: now };
  if (p.heading !== undefined) fields.heading = p.heading;
  if (p.speed !== undefined) fields.speed = p.speed;

  const res = await redis
    .multi()
    .zscore(SEEN_KEY, riderId) // previous ping time, read atomically with the writes below
    .geoadd(GEO_KEY, p.lng, p.lat, riderId)
    .zadd(SEEN_KEY, now, riderId)
    .hset(locKey(riderId), fields)
    .expire(locKey(riderId), 3600)
    .publish(riderChannel(riderId), JSON.stringify({
      lat: p.lat, lng: p.lng, ts: now, heading: p.heading ?? null, speed: p.speed ?? null,
    }))
    .exec();
  if (!res) throw new Error("redis transaction failed");
  for (const [err] of res) if (err) throw err;

  const wasOnline = res[0][1] !== null;
  if (!wasOnline) {
    // Only on the offline -> online transition, not on every ping
    await query("UPDATE riders SET status = 'ONLINE', last_seen = now() WHERE user_id = $1", [riderId]);
  }
  return { ts: now, cameOnline: !wasOnline };
}

export async function getLocation(riderId: string) {
  const h = await redis.hgetall(locKey(riderId));
  if (!h.lat) return null;
  return {
    lat: Number(h.lat), lng: Number(h.lng), ts: Number(h.ts),
    heading: h.heading ? Number(h.heading) : null,
    speed: h.speed ? Number(h.speed) : null,
  };
}

export type NearRider = { id: string; distanceKm: number; lastSeenMs: number };

// Used by dispatch in Step 6. Nearest first, online riders only.
export async function nearestOnline(lat: number, lng: number, radiusKm: number, limit: number): Promise<NearRider[]> {
  const raw = (await redis.call(
    "GEOSEARCH", GEO_KEY, "FROMLONLAT", lng, lat,
    "BYRADIUS", radiusKm, "km", "ASC", "COUNT", Math.max(limit * 3, 30), "WITHDIST"
  )) as [string, string][];
  if (raw.length === 0) return [];

  const seen = (await redis.call("ZMSCORE", SEEN_KEY, ...raw.map(([id]) => id))) as (string | null)[];
  const cutoff = Date.now() - config.RIDER_OFFLINE_SECONDS * 1000;

  const out: NearRider[] = [];
  raw.forEach(([id, dist], i) => {
    const s = seen[i];
    if (s !== null && Number(s) >= cutoff) {
      out.push({ id, distanceKm: Number(dist), lastSeenMs: Number(s) });
    }
  });
  return out.slice(0, limit);
}

// Atomically: remove the rider only if they are STILL stale at this moment
const SWEEP_LUA = `
local s = redis.call('ZSCORE', KEYS[1], ARGV[1])
if s and tonumber(s) <= tonumber(ARGV[2]) then
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
  return 1
end
return 0`;

export async function sweepOffline(): Promise<number> {
  const cutoff = Date.now() - config.RIDER_OFFLINE_SECONDS * 1000;
  const stale = await redis.zrangebyscore(SEEN_KEY, "-inf", cutoff);
  if (stale.length === 0) return 0;

  const results = await Promise.all(
    stale.map((id) => redis.eval(SWEEP_LUA, 2, SEEN_KEY, GEO_KEY, id, cutoff))
  );
  const gone = stale.filter((_, i) => results[i] === 1);
  if (gone.length) {
    await query("UPDATE riders SET status = 'OFFLINE' WHERE user_id = ANY($1::uuid[])", [gone]);
  }
  return gone.length;
}

// After a restart, make Postgres agree with what Redis knows
export async function reconcileOnStartup() {
  const ids = await redis.zrange(SEEN_KEY, 0, -1);
  await query(
    "UPDATE riders SET status = 'OFFLINE' WHERE status = 'ONLINE' AND NOT (user_id = ANY($1::uuid[]))",
    [ids]
  );
}

export function startSweeper(log: { error: (...a: any[]) => void }) {
  const timer = setInterval(() => {
    sweepOffline().catch((e) => log.error(e, "offline sweep failed"));
  }, config.SWEEP_INTERVAL_SECONDS * 1000);
  return () => clearInterval(timer);
}