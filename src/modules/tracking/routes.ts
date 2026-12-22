import type { FastifyInstance } from "fastify";
import { query } from "../../db/pool.js";
import { Errors } from "../../errors.js";
import { isUuid } from "../orders/service.js";
import { getLocation } from "../riders/locationStore.js";
import { computeEta, type LatLng } from "./eta.js";
import { orderChannel, riderChannel } from "./events.js";
import { subscribe } from "./hub.js";
import type { OutgoingHttpHeaders } from "node:http";

const RANK: Record<string, number> = {
  PLACED: 0, ACCEPTED: 1, READY: 2, PICKED_UP: 3, DELIVERED: 4, CANCELLED: 4,
};
const TERMINAL = new Set(["DELIVERED", "CANCELLED"]);
const HEARTBEAT_MS = 15_000;

type State = { status: string; rider_id: string | null; pickup: LatLng; drop: LatLng };
type Loc = { lat: number; lng: number; ts: number };

export async function trackingRoutes(app: FastifyInstance) {
  app.get("/api/orders/:id/track", {
    schema: {
      tags: ["tracking"],
      summary: "Live order tracking (Server-Sent Events)",
      description:
        "Streams `snapshot` (first), `status`, `assigned` and `location` events, each with " +
        "`{type, order_id, status, rider_id, rider_location, eta_seconds, eta_at, distance_km, ts}`. " +
        "Stream ends after DELIVERED or CANCELLED. Send `Authorization: Bearer <jwt>`, or " +
        "`?access_token=<jwt>` for browser EventSource.",
      security: [{ bearer: [] }],
    },
    onRequest: async (req) => {
      if (!req.headers.authorization) {
        const t = new URL(req.url, "http://localhost").searchParams.get("access_token");
        if (t) req.headers.authorization = `Bearer ${t}`;
      }
      await app.authenticate(req);
    },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw Errors.notFound("Order");

    const first = (await query(
      "SELECT customer_id, restaurant_id, rider_id FROM orders WHERE id = $1", [id]
    )).rows[0];
    if (!first) throw Errors.notFound("Order");
    const { sub, role } = req.user;
    const allowed =
      role === "admin" ||
      (role === "customer" && first.customer_id === sub) ||
      (role === "restaurant" && first.restaurant_id === sub) ||
      (role === "rider" && first.rider_id === sub);
    if (!allowed) throw Errors.forbidden("You cannot track this order");

    const res = reply.raw;
    const unsubs: Array<() => void> = [];
    let closed = false;
    let hb: NodeJS.Timeout | undefined;
    let riderWatched = false;
    let lastLoc: Loc | null = null;
    let state: State = { status: "PLACED", rider_id: null, pickup: { lat: 0, lng: 0 }, drop: { lat: 0, lng: 0 } };

    // Events are processed one at a time, and only after the snapshot has been sent
    let release!: () => void;
    let chain: Promise<void> = new Promise<void>((r) => (release = r));
    const enqueue = (fn: () => Promise<void> | void) => {
      chain = chain.then(fn).catch((e) => req.log.error(e));
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (hb) clearInterval(hb);
      unsubs.splice(0).forEach((u) => u());
    };

    const payload = (type: string) => {
      const e = computeEta(state.status, lastLoc, state.pickup, state.drop);
      return {
        type,
        order_id: id,
        status: state.status,
        rider_id: state.rider_id,
        rider_location: lastLoc ? { lat: lastLoc.lat, lng: lastLoc.lng, ts: lastLoc.ts } : null,
        eta_seconds: e.seconds,
        eta_at: e.seconds === null ? null : new Date(Date.now() + e.seconds * 1000).toISOString(),
        distance_km: e.distanceKm,
        ts: Date.now(),
      };
    };
    const send = (type: string) => {
      if (closed || res.writableEnded) return;
      res.write(`event: ${type}\ndata: ${JSON.stringify(payload(type))}\n\n`);
    };
    const finish = () => { if (!res.writableEnded) res.end(); cleanup(); };

    const watchRider = async (riderId: string) => {
      if (riderWatched) return;
      riderWatched = true;
      const u = await subscribe(riderChannel(riderId), (m) => enqueue(() => onRiderMsg(m)));
      if (closed) u(); else unsubs.push(u);
    };

    const onRiderMsg = (m: string) => {
      const p = JSON.parse(m);
      lastLoc = { lat: p.lat, lng: p.lng, ts: p.ts };
      send("location");
    };

    const onOrderMsg = async (m: string) => {
      const ev = JSON.parse(m);
      if (ev.type === "assigned") {
        if (state.rider_id === ev.rider_id && riderWatched) return; // already in the snapshot
        state.rider_id = ev.rider_id;
        await watchRider(ev.rider_id);
        lastLoc = (await getLocation(ev.rider_id)) ?? lastLoc;
        send("assigned");
      } else if (ev.type === "status") {
        // Forward-only: ignore duplicates and anything older than what the snapshot showed
        if (RANK[ev.status] === undefined || RANK[ev.status] <= RANK[state.status]) return;
        state.status = ev.status;
        if (ev.rider_id && !state.rider_id) {
          state.rider_id = ev.rider_id;
          await watchRider(ev.rider_id);
          lastLoc = (await getLocation(ev.rider_id)) ?? lastLoc;
        }
        send("status");
        if (TERMINAL.has(state.status)) finish();
      }
    };

    // 1) subscribe, 2) read the DB, 3) send the snapshot. In this order nothing is missed.
    try {
      unsubs.push(await subscribe(orderChannel(id), (m) => enqueue(() => onOrderMsg(m))));
      const o = (await query("SELECT * FROM orders WHERE id = $1", [id])).rows[0];
      state = {
        status: o.status,
        rider_id: o.rider_id,
        pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
        drop: { lat: o.drop_lat, lng: o.drop_lng },
      };
      if (o.rider_id) {
        await watchRider(o.rider_id);
        lastLoc = await getLocation(o.rider_id);
      }
    } catch (e) {
      cleanup();
      throw e;
    }

    reply.hijack();
        res.writeHead(200, {
      ...(reply.getHeaders() as OutgoingHttpHeaders), // keeps the CORS headers
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
    res.on("close", cleanup);
    hb = setInterval(() => { if (!res.writableEnded) res.write(": ping\n\n"); }, HEARTBEAT_MS);

    send("snapshot");
    release();
    if (TERMINAL.has(state.status)) finish();
    return reply;
  });
}