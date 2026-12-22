import type { PoolClient } from "pg";
import { pool } from "../../db/pool.js";
import { Errors } from "../../errors.js";
import { ALLOWED_ROLES, CANCELLABLE_BY, TRANSITIONS, type ActorRole, type OrderStatus } from "./stateMachine.js";
import { onOrderChanged } from "./hooks.js";

export type Actor = { id: string | null; role: ActorRole };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID_RE.test(s);

export function toOrderJson(o: any) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    delay_reason: o.delay_reason,
    cancel_reason: o.cancel_reason,
    created_at: o.created_at,
    updated_at: o.updated_at,
  };
}

// Must be called inside a transaction. Locks the order row.
export async function applyTransition(
  client: PoolClient, orderId: string, to: OrderStatus, actor: Actor, reason?: string
) {
  if (!isUuid(orderId)) throw Errors.notFound("Order");
  const { rows } = await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
  const o = rows[0];
  if (!o) throw Errors.notFound("Order");
  const from = o.status as OrderStatus;

  // 1. Is this role ever allowed to set this status?
  if (!ALLOWED_ROLES[to].includes(actor.role)) {
    throw Errors.forbidden(`Role '${actor.role}' cannot set status ${to}`);
  }

  // 2. Is the move legal from the current state? (same state = harmless retry)
  const noop = from === to;
  if (!noop && !TRANSITIONS[from].includes(to)) {
    throw Errors.conflict("ILLEGAL_TRANSITION", `Cannot move order from ${from} to ${to}`, {
      from, to, allowed: TRANSITIONS[from],
    });
  }

  // 3. Does this actor own the order?
  if (actor.role === "customer" && o.customer_id !== actor.id) throw Errors.forbidden("Not your order");
  if (actor.role === "restaurant" && o.restaurant_id !== actor.id) throw Errors.forbidden("Not your order");
  if (actor.role === "rider" && o.rider_id !== actor.id) throw Errors.forbidden("Order is not assigned to you");

  if (noop) return { order: o, changed: false, from };

  // 4. Business rules
  if (to === "CANCELLED" && !CANCELLABLE_BY[actor.role]?.includes(from)) {
    throw Errors.conflict("CANCEL_NOT_ALLOWED", `A ${actor.role} cannot cancel an order that is ${from}`, { from });
  }
  if (to === "ACCEPTED" && o.payment_status !== "PAID") {
    throw Errors.conflict("PAYMENT_REQUIRED", "Order cannot be accepted until payment succeeds");
  }

  const upd = await client.query(
    `UPDATE orders
       SET status = $2::text,
           cancel_reason = CASE WHEN $2::text = 'CANCELLED' THEN $3 ELSE cancel_reason END,
           updated_at = now()
     WHERE id = $1 RETURNING *`,
    [orderId, to, reason ?? null]
  );
  await client.query(
    "INSERT INTO order_events(order_id, type, data) VALUES ($1, 'STATUS_CHANGED', $2::jsonb)",
    [orderId, JSON.stringify({ from, to, by: actor.role, actor_id: actor.id, reason: reason ?? null })]
  );
  return { order: upd.rows[0], changed: true, from };
}

export async function transitionOrder(orderId: string, to: OrderStatus, actor: Actor, reason?: string) {
  const client = await pool.connect();
  let res;
  try {
    await client.query("BEGIN");
    res = await applyTransition(client, orderId, to, actor, reason);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  if (res.changed) {
    try { await onOrderChanged(res.order, res.from); } catch (e) { console.error("onOrderChanged failed", e); }
  }
  return res;
}