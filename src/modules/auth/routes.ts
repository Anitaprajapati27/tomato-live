import type { FastifyInstance } from "fastify";
import { pool, query } from "../../db/pool.js";
import { Errors } from "../../errors.js";
import { hashPassword, verifyPassword } from "./password.js";

export async function authRoutes(app: FastifyInstance) {
  app.post("/api/auth/register", {
    schema: {
      tags: ["auth"],
      body: {
        type: "object",
        required: ["name", "email", "password", "role"],
        additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 100 },
          email: { type: "string", format: "email", maxLength: 200 },
          password: { type: "string", minLength: 8, maxLength: 100 },
          role: { type: "string", enum: ["customer", "restaurant", "rider"] },
          lat: { type: "number", minimum: -90, maximum: 90 },
          lng: { type: "number", minimum: -180, maximum: 180 },
          capacity: { type: "integer", minimum: 1, maximum: 5 },
        },
      },
    },
  }, async (req, reply) => {
    const b = req.body as {
      name: string; email: string; password: string;
      role: "customer" | "restaurant" | "rider";
      lat?: number; lng?: number; capacity?: number;
    };
    const hash = await hashPassword(b.password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO users(role, name, email, password_hash, lat, lng)
         VALUES ($1, $2, lower($3), $4, $5, $6) RETURNING id, role, name`,
        [b.role, b.name, b.email, hash, b.lat ?? null, b.lng ?? null]
      );
      if (b.role === "rider") {
        await client.query("INSERT INTO riders(user_id, capacity) VALUES ($1, $2)", [rows[0].id, b.capacity ?? 2]);
      }
      await client.query("COMMIT");
      const user = rows[0];
      return reply.status(201).send({ token: app.jwt.sign({ sub: user.id, role: user.role }), user });
    } catch (e: any) {
      await client.query("ROLLBACK");
      if (e.code === "23505") throw Errors.conflict("EMAIL_TAKEN", "Email already registered");
      throw e;
    } finally {
      client.release();
    }
  });

  app.post("/api/auth/login", {
    schema: {
      tags: ["auth"],
      body: {
        type: "object",
        required: ["email", "password"],
        properties: { email: { type: "string" }, password: { type: "string" } },
      },
    },
  }, async (req) => {
    const { email, password } = req.body as { email: string; password: string };
    const { rows } = await query(
      "SELECT id, role, name, password_hash FROM users WHERE lower(email) = lower($1)", [email]
    );
    const u = rows[0];
    if (!u || !(await verifyPassword(password, u.password_hash))) {
      throw Errors.unauthorized("Invalid email or password");
    }
    return { token: app.jwt.sign({ sub: u.id, role: u.role }), user: { id: u.id, role: u.role, name: u.name } };
  });

  app.get("/api/auth/me", {
    schema: { tags: ["auth"], security: [{ bearer: [] }] },
    preHandler: app.authenticate,
  }, async (req) => {
    const { rows } = await query("SELECT id, role, name, lat, lng FROM users WHERE id = $1", [req.user.sub]);
    if (!rows[0]) throw Errors.notFound("User");
    return rows[0];
  });
}