import { config } from "../../config.js";
import { pool, query } from "../../db/pool.js";
import { nearestOnline } from "../riders/locationStore.js";
import { enqueueDispatch } from "./queue.js";
import { redis } from "../../redis.js";

// load = unfinished assigned orders + pending (unexpired) offers
const LOAD_SQL = `
  SELECT r.user_id, r.capacity,
    (SELECT count(*)::int FROM orders o
       WHERE o.rider_id = r.user_id AND o.status IN ('READY','PICKED_UP'))
  + (SELECT count(*)::int FROM offers f
       WHERE f.rider_id = r.user_id AND f.status = 'OFFERED' AND f.expires_at > now()) AS load
  FROM riders r WHERE r.user_id = ANY($1::uuid[])`;

type Outcome = "offered" | "skip" | "stop";

async function tryOffer(orderId: string, riderId: string, distanceKm: number): Promise<Outcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Lock order first, then rider (same order in every code path)
    const o = (await client.query(
      "SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE", [orderId]
    )).rows[0];
    if (!o || o.status !== "READY" || o.rider_id) { await client.query("ROLLBACK"); return "stop"; }

    await client.query(
      "UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1 AND status = 'OFFERED' AND expires_at <= now()",
      [orderId]
    );
    const live = await client.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'OFFERED'", [orderId]);
    if (live.rowCount) { await client.query("ROLLBACK"); return "stop"; }

    const lock = await client.query("SELECT 1 FROM riders WHERE user_id = $1 FOR UPDATE", [riderId]);
    if (!lock.rowCount) { await client.query("ROLLBACK"); return "skip"; }

    // Recount INSIDE the lock: this is what makes capacity safe under parallel workers
    const l = (await client.query(LOAD_SQL, [[riderId]])).rows[0];
    if (!l || Number(l.load) >= Number(l.capacity)) { await client.query("ROLLBACK"); return "skip"; }

    const ins = await client.query(
      `INSERT INTO offers(order_id, rider_id, expires_at)
       VALUES ($1, $2, now() + make_interval(secs => $3::float8))
       ON CONFLICT DO NOTHING RETURNING id`,
      [orderId, riderId, config.OFFER_TTL_SECONDS]
    );
    if (!ins.rows[0]) { await client.query("ROLLBACK"); return "stop"; }

    await client.query(
      "INSERT INTO order_events(order_id, type, data) VALUES ($1, 'OFFER_CREATED', $2::jsonb)",
      [orderId, JSON.stringify({
        offer_id: ins.rows[0].id, rider_id: riderId,
        distance_km: Math.round(distanceKm * 1000) / 1000,
      })]
    );
    await client.query("COMMIT");
    return "offered";
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function dispatchOrder(orderId: string): Promise<void> {
  const o = (await query(
    "SELECT status, rider_id, pickup_lat, pickup_lng FROM orders WHERE id = $1", [orderId]
  )).rows[0];
  if (!o || o.status !== "READY" || o.rider_id) return;

  const live = await query(
    "SELECT 1 FROM offers WHERE order_id = $1 AND status = 'OFFERED' AND expires_at > now()", [orderId]
  );
  if (live.rowCount) return; // an offer is pending; the reaper re-queues when it expires

  const near = await nearestOnline(o.pickup_lat, o.pickup_lng, config.DISPATCH_RADIUS_KM, 30);
  if (!near.length) return;

  // Riders who already got this order recently (expired / declined) are skipped
  const recent = await query(
    "SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - interval '90 seconds'", [orderId]
  );
  const skip = new Set(recent.rows.map((r) => r.rider_id as string));
  const cands = near.filter((n) => !skip.has(n.id));
  if (!cands.length) return;

  // Cheap pre-filter without locks; tryOffer re-checks under the lock
  const loads = await query(LOAD_SQL, [cands.map((c) => c.id)]);
  const free = new Set(
    loads.rows.filter((r) => Number(r.load) < Number(r.capacity)).map((r) => r.user_id as string)
  );

  for (const c of cands) {
    if (!free.has(c.id)) continue;
    const res = await tryOffer(orderId, c.id, c.distanceKm);
    if (res === "offered" || res === "stop") return;
  }
}

// Runs every second. Postgres is the source of truth, so this survives Redis restarts.
export async function reapOnce() {
  const expired = await query(
    `UPDATE offers SET status = 'EXPIRED'
      WHERE status = 'OFFERED' AND expires_at <= now()
      RETURNING id, order_id, rider_id`
  );
  if (expired.rowCount) {
    await query(
      `INSERT INTO order_events(order_id, type, data)
       SELECT t.order_id, 'OFFER_EXPIRED', jsonb_build_object('offer_id', t.offer_id, 'rider_id', t.rider_id)
       FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS t(order_id, offer_id, rider_id)`,
      [expired.rows.map((r) => r.order_id), expired.rows.map((r) => r.id), expired.rows.map((r) => r.rider_id)]
    );
  }

  // Any READY order with no rider and no live offer needs (more) dispatching
  const pending = await query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'OFFERED')
      ORDER BY o.updated_at LIMIT 300`
  );
    if (pending.rows.length) {
    // Each order is re-queued by the reaper at most once per DISPATCH_RETRY_SECONDS
    const pipe = redis.pipeline();
    for (const r of pending.rows) {
      pipe.set(`dispatch:throttle:${r.id}`, "1", "EX", config.DISPATCH_RETRY_SECONDS, "NX");
    }
    const res = await pipe.exec();
    const due = pending.rows.filter((_, i) => res?.[i]?.[1] === "OK");
    await Promise.all(due.map((r) => enqueueDispatch(r.id)));
  }
}


export function startReaper(log: { error: (...a: any[]) => void }) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await reapOnce(); }
    catch (e) { log.error(e, "reaper failed"); }
    finally { running = false; }
  }, config.REAPER_INTERVAL_MS);
  return () => clearInterval(timer);
}