import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool, query } from "../../db/pool.js";
import { Errors } from "../../errors.js";
import { ORDER_STATUSES, type OrderStatus } from "./stateMachine.js";
import { isUuid, toOrderJson, transitionOrder } from "./service.js";

const coord = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});
const item = z.object({
  name: z.string().min(1).max(200).optional().default("item"),
  price: z.coerce.number().nonnegative().max(100000),
  qty: z.coerce.number().int().positive().max(100).optional().default(1),
});
const createBody = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z.array(item).max(100).optional(),
    total: z.coerce.number().nonnegative().max(10000000).optional(),
    drop: coord.optional(),
  })
  .refine((b) => (b.items && b.items.length > 0) || b.total !== undefined, {
    message: "Provide 'items' or 'total'",
  });

function normalizeAliases(raw: any) {
  if (!raw || typeof raw !== "object") return raw;
  const r = { ...raw };
  r.restaurant_id ??= r.restaurantId;
  r.total ??= r.amount;
  r.drop ??= r.dropoff ?? r.delivery_location;
  if (Array.isArray(r.items)) {
    r.items = r.items.map((i: any) =>
      i && typeof i === "object" ? { ...i, price: i.price ?? i.unit_price, qty: i.qty ?? i.quantity } : i
    );
  }
  return r;
}

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw Errors.validation(
      "Invalid request body",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }))
    );
  }
  return r.data;
}

export async function orderRoutes(app: FastifyInstance) {
  // ---------- Create order (idempotent) ----------
  app.post("/api/orders", {
    schema: {
      tags: ["orders"],
      security: [{ bearer: [] }],
      headers: {
        type: "object",
        required: ["idempotency-key"],
        properties: { "idempotency-key": { type: "string", minLength: 1, maxLength: 200 } },
      },
      body: { type: "object" },
    },
    preHandler: app.requireRole("customer"),
  }, async (req, reply) => {
    const key = req.headers["idempotency-key"] as string;
    const customerId = req.user.sub;
    const b = parseOrThrow(createBody, normalizeAliases(req.body));

    const items = b.items ?? [];
    const raw = items.length ? items.reduce((s, i) => s + i.price * i.qty, 0) : (b.total as number);
    const total = Math.round(raw * 100) / 100;

    const reqHash = createHash("sha256")
      .update(JSON.stringify({ r: b.restaurant_id, items, total: b.total ?? null, drop: b.drop ?? null }))
      .digest("hex");

    const rr = await query("SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'", [b.restaurant_id]);
    if (!rr.rows[0]) throw Errors.notFound("Restaurant");
    if (rr.rows[0].lat == null) throw Errors.validation("Restaurant has no location configured");

    let drop = b.drop;
    if (!drop) {
      const cr = await query("SELECT lat, lng FROM users WHERE id = $1", [customerId]);
      if (cr.rows[0]?.lat == null) {
        throw Errors.validation("Provide 'drop' {lat, lng}: customer has no saved location");
      }
      drop = { lat: cr.rows[0].lat, lng: cr.rows[0].lng };
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        `INSERT INTO orders(customer_id, restaurant_id, total, items,
                            pickup_lat, pickup_lng, drop_lat, drop_lng, idempotency_key, request_hash)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (customer_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [customerId, b.restaurant_id, total, JSON.stringify(items),
         rr.rows[0].lat, rr.rows[0].lng, drop.lat, drop.lng, key, reqHash]
      );
      if (ins.rows[0]) {
        await client.query(
          "INSERT INTO order_events(order_id, type, data) VALUES ($1, 'ORDER_PLACED', $2::jsonb)",
          [ins.rows[0].id, JSON.stringify({ total })]
        );
        await client.query("COMMIT");
        return reply.status(201).send(toOrderJson(ins.rows[0]));
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }

    // Conflict: this key was already used -> replay or misuse
    const { rows } = await query(
      "SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2", [customerId, key]
    );
    const existing = rows[0];
    if (existing.request_hash !== reqHash) {
      throw Errors.unprocessable(
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used with a different request body"
      );
    }
    reply.header("Idempotent-Replayed", "true");
    return reply.status(200).send(toOrderJson(existing));
  });

  // ---------- Change status ----------
  app.post("/api/orders/:id/status", {
    schema: {
      tags: ["orders"],
      security: [{ bearer: [] }],
      body: {
        type: "object",
        required: ["status"],
        properties: {
          status: { type: "string", enum: [...ORDER_STATUSES] },
          reason: { type: "string", maxLength: 500 },
        },
      },
    },
    preHandler: app.authenticate,
  }, async (req) => {
    const { id } = req.params as { id: string };
    const { status, reason } = req.body as { status: OrderStatus; reason?: string };
    const res = await transitionOrder(id, status, { id: req.user.sub, role: req.user.role }, reason);
    return toOrderJson(res.order);
  });

  // ---------- Get order ----------
  app.get("/api/orders/:id", {
    schema: { tags: ["orders"], security: [{ bearer: [] }] },
    preHandler: app.authenticate,
  }, async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw Errors.notFound("Order");
    const { rows } = await query("SELECT * FROM orders WHERE id = $1", [id]);
    const o = rows[0];
    if (!o) throw Errors.notFound("Order");

    const { sub, role } = req.user;
    let allowed =
      role === "admin" ||
      (role === "customer" && o.customer_id === sub) ||
      (role === "restaurant" && o.restaurant_id === sub) ||
      (role === "rider" && o.rider_id === sub);
    if (!allowed && role === "rider") {
      const r = await query("SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2", [id, sub]);
      allowed = (r.rowCount ?? 0) > 0;
    }
    if (!allowed) throw Errors.forbidden("You cannot view this order");
    return toOrderJson(o);
  });
}