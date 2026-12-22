import type { FastifyInstance } from "fastify";
import { Errors } from "../../errors.js";
import { nearestOnline, recordPing } from "./locationStore.js";

export async function riderLocationRoutes(app: FastifyInstance) {
  // Redis GEO only supports latitudes within +/-85.05, so we validate to +/-85
  app.post("/api/riders/:id/location", {
    schema: {
      tags: ["riders"],
      summary: "Rider location ping (every ~5s)",
      security: [{ bearer: [] }],
      body: {
        type: "object",
        required: ["lat", "lng"],
        properties: {
          lat: { type: "number", minimum: -85, maximum: 85 },
          lng: { type: "number", minimum: -180, maximum: 180 },
          heading: { type: "number", minimum: 0, maximum: 360 },
          speed: { type: "number", minimum: 0, maximum: 200 },
        },
      },
    },
    onRequest: app.requireRole("rider"), // auth runs BEFORE body validation
  }, async (req) => {
    const { id } = req.params as { id: string };
    if (id !== req.user.sub) throw Errors.forbidden("You can only post your own location");
    const b = req.body as { lat: number; lng: number; heading?: number; speed?: number };
    const r = await recordPing(id, b);
    return { ok: true, ts: r.ts };
  });

  app.get("/api/riders/nearby", {
    schema: {
      tags: ["riders"],
      summary: "Nearest online riders (admin/debug)",
      security: [{ bearer: [] }],
      querystring: {
        type: "object",
        required: ["lat", "lng"],
        properties: {
          lat: { type: "number", minimum: -85, maximum: 85 },
          lng: { type: "number", minimum: -180, maximum: 180 },
          radius_km: { type: "number", minimum: 0.1, maximum: 50, default: 5 },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        },
      },
    },
    onRequest: app.requireRole("admin"),
  }, async (req) => {
    const q = req.query as { lat: number; lng: number; radius_km: number; limit: number };
    const riders = await nearestOnline(q.lat, q.lng, q.radius_km, q.limit);
    return {
      riders: riders.map((r) => ({
        id: r.id,
        distance_km: Math.round(r.distanceKm * 1000) / 1000,
        last_seen_ms: r.lastSeenMs,
      })),
    };
  });
}