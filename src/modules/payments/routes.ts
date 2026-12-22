import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../../config.js";
import { pool } from "../../db/pool.js";
import { AppError, Errors } from "../../errors.js";
import { applyTransition, isUuid } from "../orders/service.js";
import { onOrderChanged } from "../orders/hooks.js";
import { verifySignature } from "./signature.js";

const envelope = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.unknown().optional(),
});
const succeededData = z.object({
  order_id: z.string().min(1),
  amount: z.coerce.number().nonnegative(),
});

// NOT wrapped in fastify-plugin on purpose: the raw-body parser below
// stays scoped to this route and doesn't affect the rest of the API.
export async function paymentRoutes(app: FastifyInstance) {
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer", bodyLimit: 1_000_000 },
    (_req, body, done) => done(null, body)
  );

  app.post("/api/payments/webhook", {
    schema: {
      tags: ["payments"],
      summary: "Payment provider webhook (HMAC-signed)",
      description:
        'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. ' +
        'Body: `{"id","type":"payment.succeeded","data":{"order_id","amount"}}`.',
    },
  }, async (req, reply) => {
    const raw = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);

    // 1. Authenticity FIRST, before looking at anything in the body
    const sig = verifySignature(
      raw, req.headers["x-signature"] as string | undefined,
      config.WEBHOOK_SECRET, config.WEBHOOK_TOLERANCE_SECONDS
    );
    if (!sig.ok) {
      req.log.warn({ reason: sig.reason }, "webhook rejected");
      throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature verification failed");
    }

    // 2. Parse and validate
    let json: unknown;
    try { json = JSON.parse(raw.toString("utf8")); }
    catch { throw Errors.validation("Body is not valid JSON"); }

    const env = envelope.safeParse(json);
    if (!env.success) {
      throw Errors.validation("Invalid webhook payload",
        env.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    if (env.data.type !== "payment.succeeded") {
      return reply.status(200).send({ received: true, ignored: true });
    }
    const dp = succeededData.safeParse(env.data.data);
    if (!dp.success) {
      throw Errors.validation("Invalid payment data",
        dp.error.issues.map((i) => ({ path: "data." + i.path.join("."), message: i.message })));
    }
    const eventId = env.data.id;
    const { order_id: orderId, amount } = dp.data;
    if (!isUuid(orderId)) throw Errors.notFound("Order");

    // 3. Apply atomically
    const client = await pool.connect();
    let result: { order: any; changed: boolean; from: string; duplicate: boolean };
    try {
      await client.query("BEGIN");

      const { rows } = await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
      const order = rows[0];
      if (!order) throw Errors.notFound("Order");

      if (Math.abs(Number(order.total) - amount) > 0.005) {
        throw Errors.unprocessable("AMOUNT_MISMATCH",
          `Amount ${amount} does not match order total ${Number(order.total)}`);
      }

      const ins = await client.query(
        `INSERT INTO payments(event_id, order_id, amount) VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING`,
        [eventId, orderId, amount]
      );

      if (ins.rowCount === 0) {
        // Seen before: replay of the same event
        const prev = await client.query("SELECT order_id FROM payments WHERE event_id = $1", [eventId]);
        if (prev.rows[0].order_id !== orderId) {
          throw Errors.conflict("EVENT_ID_REUSED", "Event id was already used for a different order");
        }
        await client.query("COMMIT");
        result = { order, changed: false, from: order.status, duplicate: true };
      } else {
        await client.query("UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = $1", [orderId]);
        await client.query(
          "INSERT INTO order_events(order_id, type, data) VALUES ($1, 'PAYMENT_SUCCEEDED', $2::jsonb)",
          [orderId, JSON.stringify({ event_id: eventId, amount, order_status: order.status })]
        );

        let current = { ...order, payment_status: "PAID" };
        let changed = false;
        let from = order.status;
        if (order.status === "PLACED") {
          const t = await applyTransition(client, orderId, "ACCEPTED", { id: null, role: "system" });
          current = t.order; changed = t.changed; from = t.from;
        }
        await client.query("COMMIT");
        result = { order: current, changed, from, duplicate: false };
      }
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    if (result.changed) {
      try { await onOrderChanged(result.order, result.from); } catch (e) { req.log.error(e); }
    }
    return reply.status(200).send({
      received: true,
      duplicate: result.duplicate,
      order: { id: result.order.id, status: result.order.status, payment_status: "PAID" },
    });
  });
}