import { config } from "../../config.js";
import { query } from "../../db/pool.js";
import { Errors } from "../../errors.js";
import type { Role } from "../auth/plugin.js";
import { isUuid } from "../orders/service.js";
import { getLocation, nearestOnline } from "../riders/locationStore.js";
import { computeEta } from "../tracking/eta.js";
import { classifyDelay, type Delay, type DelayInput } from "./delay.js";

export type Caller = { id: string; role: Role };

export type Facts = DelayInput & {
  order_id: string;
  total: number;
  rider_location_age_seconds: number | null;
  eta_seconds: number | null;
  distance_km: number | null;
  delay: Delay;
};

// Missing and "not yours" give the same 404, so a customer can't probe for other people's order ids
export async function loadOrderForCaller(caller: Caller, orderId: string) {
  if (!isUuid(orderId)) throw Errors.notFound("Order");
  const o = (await query("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  const ok = o && (caller.role === "admin" || (caller.role === "customer" && o.customer_id === caller.id));
  if (!ok) throw Errors.notFound("Order");
  return o;
}

const minutesSince = (t: Date | string) => (Date.now() - new Date(t).getTime()) / 60000;

export async function getTimeline(orderId: string) {
  return (await query(
    "SELECT type, data, created_at FROM order_events WHERE order_id = $1 ORDER BY created_at, id", [orderId]
  )).rows as { type: string; data: any; created_at: Date }[];
}

export async function buildFacts(o: any): Promise<Facts> {
  const [events, offerRows] = await Promise.all([
    getTimeline(o.id),
    query("SELECT status, count(*)::int AS c FROM offers WHERE order_id = $1 GROUP BY status", [o.id]),
  ]);

  const lastEvent = (pred: (e: { type: string; data: any }) => boolean) => {
    for (let i = events.length - 1; i >= 0; i--) if (pred(events[i])) return events[i].created_at;
    return null;
  };
  const enteredAt =
    o.status === "PLACED"
      ? o.created_at
      : lastEvent((e) => e.type === "STATUS_CHANGED" && e.data?.to === o.status) ?? o.updated_at;
  const assignedAt = o.rider_id ? lastEvent((e) => e.type === "RIDER_ASSIGNED") : null;

  const cnt: Record<string, number> = {};
  for (const r of offerRows.rows) cnt[r.status] = r.c;

  let loc: Awaited<ReturnType<typeof getLocation>> = null;
  if (o.rider_id) loc = await getLocation(o.rider_id);
  const ageSec = loc ? (Date.now() - loc.ts) / 1000 : null;
  const stale = o.rider_id ? !loc || (ageSec as number) > config.RIDER_OFFLINE_SECONDS : null;

  let eta = { seconds: null as number | null, distanceKm: null as number | null };
  if (o.status === "DELIVERED") eta = { seconds: 0, distanceKm: 0 };
  else if (loc && !stale) {
    eta = computeEta(
      o.status, { lat: loc.lat, lng: loc.lng },
      { lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.drop_lat, lng: o.drop_lng }
    );
  }

  const ridersNearby =
    o.status === "READY" && !o.rider_id
      ? (await nearestOnline(o.pickup_lat, o.pickup_lng, config.DISPATCH_RADIUS_KM, 5)).length
      : null;

  const base: DelayInput = {
    status: o.status,
    payment_status: o.payment_status,
    rider_assigned: !!o.rider_id,
    minutes_in_status: minutesSince(enteredAt),
    minutes_since_assigned: assignedAt ? minutesSince(assignedAt) : null,
    offers: { expired: cnt.EXPIRED ?? 0, declined: cnt.DECLINED ?? 0, open: cnt.OFFERED ?? 0 },
    riders_nearby: ridersNearby,
    rider_location_stale: stale,
  };
  return {
    ...base,
    order_id: o.id,
    total: Number(o.total),
    rider_location_age_seconds: ageSec === null ? null : Math.round(ageSec),
    eta_seconds: eta.seconds,
    distance_km: eta.distanceKm,
    delay: classifyDelay(base),
  };
}

// Writes only when the value changes; does not touch updated_at
export async function persistDelay(orderId: string, delay: Delay) {
  await query(
    "UPDATE orders SET delay_reason = $2::text WHERE id = $1 AND delay_reason IS DISTINCT FROM $2::text",
    [orderId, delay.delayed ? delay.reason_code : null]
  );
}