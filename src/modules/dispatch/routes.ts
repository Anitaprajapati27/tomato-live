import type { FastifyInstance } from "fastify";
import { pool, query } from "../../db/pool.js";
import { AppError, Errors } from "../../errors.js";
import { isUuid, toOrderJson } from "../orders/service.js";
import { enqueueDispatch } from "./queue.js";
import { publishOrderEvent } from "../tracking/events.js";

export async function dispatchRoutes(app: FastifyInstance) {
  // Test hook: shape is exactly {"offers":[{"offer_id","order_id"}]}
  app.get("/api/riders/:id/offers", {
    schema: { tags: ["dispatch"], summary: "Live offers for a rider", security: [{ bearer: [] }] },
    onRequest: app.requireRole("rider", "admin"),
  }, async (req) => {
    const { id } = req.params as { id: string };
    if (req.user.role === "rider" && id !== req.user.sub) throw Errors.forbidden("Not your offers");
    if (!isUuid(id)) return { offers: [] };
    const { rows } = await query(
      `SELECT f.id AS offer_id, f.order_id
         FROM offers f JOIN orders o ON o.id = f.order_id
        WHERE f.rider_id = $1 AND f.status = 'OFFERED' AND f.expires_at > now()
          AND o.status = 'READY' AND o.rider_id IS NULL
        ORDER BY f.created_at`,
      [id]
    );
    return { offers: rows };
  });

  app.post("/api/riders/:id/offers/:offerId/accept", {
    schema: { tags: ["dispatch"], summary: "Accept an offer (within 30s)", security: [{ bearer: [] }] },
    onRequest: app.requireRole("rider"),
  }, async (req) => {
    const { id, offerId } = req.params as { id: string; offerId: string };
    if (id !== req.user.sub) throw Errors.forbidden("You can only accept your own offers");
    if (!isUuid(offerId)) throw Errors.notFound("Offer");

    const client = await pool.connect();
    let failure: AppError | null = null;
    let result: { order: any } | null = null;
    let redispatch: string | null = null;
    let newlyAssigned = false;
    try {
      await client.query("BEGIN");

      const pre = await client.query("SELECT order_id, rider_id FROM offers WHERE id = $1", [offerId]);
      if (!pre.rows[0] || pre.rows[0].rider_id !== id) throw Errors.notFound("Offer");
      const orderId = pre.rows[0].order_id as string;

      // Lock order -> rider -> offer (same order as dispatch, so no deadlocks)
      const order = (await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId])).rows[0];
      const rider = (await client.query("SELECT capacity FROM riders WHERE user_id = $1 FOR UPDATE", [id])).rows[0];
      const offer = (await client.query(
        "SELECT status, (expires_at <= now()) AS expired FROM offers WHERE id = $1 FOR UPDATE", [offerId]
      )).rows[0];

      if (offer.status === "ACCEPTED") {
        result = { order };                                   // retry of a successful accept
      } else if (offer.status !== "OFFERED") {
        failure = Errors.conflict("OFFER_EXPIRED", `Offer is ${String(offer.status).toLowerCase()}`);
      } else if (offer.expired) {
        await client.query("UPDATE offers SET status = 'EXPIRED' WHERE id = $1", [offerId]);
        failure = Errors.conflict("OFFER_EXPIRED", "Offer expired: the 30 second window has passed");
        redispatch = orderId;
      } else if (order.status !== "READY" || order.rider_id) {
        await client.query("UPDATE offers SET status = 'EXPIRED' WHERE id = $1", [offerId]);
        failure = Errors.conflict("ORDER_NOT_AVAILABLE", `Order is no longer available (${order.status})`);
      } else {
        const c = (await client.query(
          "SELECT count(*)::int AS c FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')", [id]
        )).rows[0].c;
        if (c >= rider.capacity) {
          failure = Errors.conflict("AT_CAPACITY", `Rider already carries ${c} of ${rider.capacity} orders`);
        } else {
          const upd = await client.query(
            `UPDATE orders SET rider_id = $2, updated_at = now()
              WHERE id = $1 AND rider_id IS NULL AND status = 'READY' RETURNING *`,
            [orderId, id]
          );
          if (!upd.rows[0]) {
            failure = Errors.conflict("ORDER_NOT_AVAILABLE", "Order was just taken");
          } else {
            await client.query("UPDATE offers SET status = 'ACCEPTED' WHERE id = $1", [offerId]);
            await client.query(
              "INSERT INTO order_events(order_id, type, data) VALUES ($1, 'RIDER_ASSIGNED', $2::jsonb)",
              [orderId, JSON.stringify({ rider_id: id, offer_id: offerId })]
            );
            result = { order: upd.rows[0] };
            newlyAssigned = true;
          }
        }
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    if (redispatch) enqueueDispatch(redispatch).catch((e) => req.log.error(e));
    if (newlyAssigned && result) {
      publishOrderEvent(result.order.id, { type: "assigned", rider_id: id }).catch((e) => req.log.error(e));
    }
    if (failure) throw failure;
    return {
      offer_id: offerId,
      order_id: result!.order.id,
      status: "ACCEPTED",
      order: toOrderJson(result!.order),
    };
  });

  app.post("/api/riders/:id/offers/:offerId/decline", {
    schema: { tags: ["dispatch"], summary: "Decline an offer", security: [{ bearer: [] }] },
    onRequest: app.requireRole("rider"),
  }, async (req) => {
    const { id, offerId } = req.params as { id: string; offerId: string };
    if (id !== req.user.sub) throw Errors.forbidden("You can only decline your own offers");
    if (!isUuid(offerId)) throw Errors.notFound("Offer");
    const upd = await query(
      "UPDATE offers SET status = 'DECLINED' WHERE id = $1 AND rider_id = $2 AND status = 'OFFERED' RETURNING order_id",
      [offerId, id]
    );
    if (!upd.rows[0]) {
      const ex = await query("SELECT status FROM offers WHERE id = $1 AND rider_id = $2", [offerId, id]);
      if (!ex.rows[0]) throw Errors.notFound("Offer");
      throw Errors.conflict("OFFER_NOT_OPEN", `Offer is already ${String(ex.rows[0].status).toLowerCase()}`);
    }
    await enqueueDispatch(upd.rows[0].order_id);
    return { offer_id: offerId, status: "DECLINED" };
  });
}