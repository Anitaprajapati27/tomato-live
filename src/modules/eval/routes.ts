import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { pool } from "../../db/pool.js";

type Role = "rider" | "restaurant" | "customer";

async function makeUsers(client: PoolClient, role: Role, n: number, near: { lat: number; lng: number }) {
  if (n <= 0) return [] as string[];
  const { rows } = await client.query(
    `INSERT INTO users(role, name, lat, lng)
     SELECT $1::text, $1::text || '-' || g,
            $2::float8 + (random() - 0.5) * 0.02,
            $3::float8 + (random() - 0.5) * 0.02
     FROM generate_series(1, $4::int) g
     RETURNING id`,
    [role, near.lat, near.lng, n]
  );
  return rows.map((r) => r.id as string);
}

export async function evalRoutes(app: FastifyInstance) {
  const count = { type: "integer", minimum: 0, maximum: 2000, default: 0 };

  app.post("/api/eval/actors", {
    schema: {
      tags: ["eval"],
      body: {
        type: "object",
        properties: {
          riders: count,
          restaurants: count,
          customers: count,
          near: {
            type: "object",
            required: ["lat", "lng"],
            properties: { lat: { type: "number" }, lng: { type: "number" } },
          },
          rider_capacity: { type: "integer", minimum: 1, maximum: 10, default: 2 },
        },
      },
    },
  }, async (req) => {
    const b = req.body as {
      riders: number; restaurants: number; customers: number;
      near?: { lat: number; lng: number }; rider_capacity: number;
    };
    const near = b.near ?? { lat: 18.5204, lng: 73.8567 };
    const sign = (id: string, role: Role) => app.jwt.sign({ sub: id, role }, { expiresIn: "30d" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const riderIds = await makeUsers(client, "rider", b.riders, near);
      const restIds = await makeUsers(client, "restaurant", b.restaurants, near);
      const custIds = await makeUsers(client, "customer", b.customers, near);
      if (riderIds.length) {
        await client.query(
          "INSERT INTO riders(user_id, capacity) SELECT unnest($1::uuid[]), $2::int",
          [riderIds, b.rider_capacity]
        );
      }
      await client.query("COMMIT");
      return {
        riders: riderIds.map((id) => ({ id, token: sign(id, "rider"), capacity: b.rider_capacity })),
        restaurants: restIds.map((id) => ({ id, token: sign(id, "restaurant") })),
        customers: custIds.map((id) => ({ id, token: sign(id, "customer") })),
      };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  });
}