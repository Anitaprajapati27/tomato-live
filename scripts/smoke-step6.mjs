import pg from "pg";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function call(method, path, { token, body, headers } = {}) {
  const h = { ...(headers ?? {}) };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(BASE + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
}
let failed = 0;
const check = (name, ok, info) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(info)}`);
  if (!ok) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = () => Math.random().toString(36).slice(2);
const dLat = (km) => km / 111.195;
const must = (v, msg) => { if (!v) { console.log("Cannot continue: " + msg); process.exit(1); } return v; };

async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(250); }
  return null;
}

async function actors(riders) {
  const center = { lat: 10 + Math.random() * 30, lng: 60 + Math.random() * 60 };
  const a = (await call("POST", "/api/eval/actors", {
    body: { riders, restaurants: 1, customers: 1, near: center, rider_capacity: 2 },
  })).body;
  const loc = (await db.query("SELECT lat, lng FROM users WHERE id = $1", [a.restaurants[0].id])).rows[0];
  return { riders: a.riders, rest: a.restaurants[0], cust: a.customers[0], loc, center };
}
const ping = (rd, lat, lng) => call("POST", `/api/riders/${rd.id}/location`, { token: rd.token, body: { lat, lng } });
const offersOf = async (rd) => (await call("GET", `/api/riders/${rd.id}/offers`, { token: rd.token })).body?.offers ?? [];
const accept = (rd, offerId) => call("POST", `/api/riders/${rd.id}/offers/${offerId}/accept`, { token: rd.token });
const setStatus = (id, token, status) => call("POST", `/api/orders/${id}/status`, { token, body: { status } });

const allOrders = [];
async function readyOrder(ctx) {
  const o = (await call("POST", "/api/orders", {
    token: ctx.cust.token, headers: { "Idempotency-Key": "d-" + rnd() },
    body: { restaurant_id: ctx.rest.id, items: [{ name: "Pizza", price: 100, qty: 1 }] },
  })).body;
  allOrders.push(o.id);
  await db.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [o.id]); // webhook tested in Step 4
  await setStatus(o.id, ctx.rest.token, "ACCEPTED");
  await setStatus(o.id, ctx.rest.token, "READY");
  return o.id;
}
const findOffer = async (riders, orderId) => {
  for (const rd of riders) {
    const f = (await offersOf(rd)).find((x) => x.order_id === orderId);
    if (f) return { rd, offer: f };
  }
  return null;
};

// ============ A: nearest rider gets it ============
console.log("\n-- A: nearest rider, shape, ownership, idempotent accept");
const A = await actors(3);
await Promise.all(A.riders.map((rd, i) => ping(rd, A.loc.lat + dLat([1, 2, 3][i]), A.loc.lng)));
const o1 = await readyOrder(A);
const g1 = must(await waitFor(() => findOffer(A.riders, o1)), "no offer created within 10s");
check("READY order -> offer created asynchronously", true);
check("offer goes to the NEAREST rider (1 km)", g1.rd.id === A.riders[0].id, { got: g1.rd.id });
const others = await Promise.all(A.riders.slice(1).map(offersOf));
check("farther riders have no offer for it", others.every((os) => !os.some((x) => x.order_id === o1)), others);
check("offer payload is exactly {offer_id, order_id}",
  JSON.stringify(Object.keys(g1.offer).sort()) === '["offer_id","order_id"]', g1.offer);

let r = await accept(A.riders[1], g1.offer.offer_id);
check("another rider accepting someone else's offer -> 404", r.status === 404, r);
const par = await Promise.all(Array.from({ length: 5 }, () => accept(A.riders[0], g1.offer.offer_id)));
check("5 parallel accepts by the offered rider -> all 200", par.every((x) => x.status === 200), par.map((x) => x.status));
let row = (await db.query("SELECT rider_id FROM orders WHERE id = $1", [o1])).rows[0];
check("order assigned to the accepting rider", row.rider_id === A.riders[0].id, row);
let oc = (await db.query("SELECT count(*)::int total, count(*) FILTER (WHERE status='ACCEPTED')::int acc FROM offers WHERE order_id = $1", [o1])).rows[0];
check("exactly one offer, one accepted", oc.total === 1 && oc.acc === 1, oc);

// ============ B: expiry moves to next rider ============
console.log("\n-- B: expired offer moves to the next rider");
await Promise.all(A.riders.map((rd, i) => ping(rd, A.loc.lat + dLat([1, 2, 3][i]), A.loc.lng)));
const o2 = await readyOrder(A);
const g2 = must(await waitFor(() => findOffer(A.riders, o2)), "no offer for order 2");
check("second order offered to nearest rider again", g2.rd.id === A.riders[0].id, g2.rd.id);
await db.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [g2.offer.offer_id]);
r = await accept(g2.rd, g2.offer.offer_id);
check("accepting after the 30s window -> 409 OFFER_EXPIRED", r.status === 409 && r.body?.error?.code === "OFFER_EXPIRED", r);
const g2b = await waitFor(async () => {
  await Promise.all(A.riders.map((rd, i) => ping(rd, A.loc.lat + dLat([1, 2, 3][i]), A.loc.lng)));
  return findOffer(A.riders.slice(1), o2);
}, 10000);
check("offer moves to the next rider within 10s", g2b && g2b.rd.id === A.riders[1].id, g2b?.rd.id);
check("expired rider no longer sees the offer", !(await offersOf(A.riders[0])).some((x) => x.order_id === o2));
r = await accept(g2b.rd, g2b.offer.offer_id);
check("next rider accepts -> 200", r.status === 200, r);

// ============ C: capacity ============
console.log("\n-- C: capacity 2 (3 orders, 1 rider)");
const C = await actors(1);
const cr = C.riders[0];
await ping(cr, C.loc.lat + dLat(1), C.loc.lng);
const cOrders = [];
for (let i = 0; i < 3; i++) cOrders.push(await readyOrder(C));
const two = await waitFor(async () => { const os = await offersOf(cr); return os.length >= 2 ? os : null; }, 10000);
await sleep(3000);
await ping(cr, C.loc.lat + dLat(1), C.loc.lng);
const held = await offersOf(cr);
check("rider holds exactly 2 offers while 3 orders wait", held.length === 2, held);
const acc = await Promise.all(held.map((o) => accept(cr, o.offer_id)));
check("rider accepts both -> 200", acc.every((x) => x.status === 200), acc.map((x) => x.status));
await sleep(3500);
await ping(cr, C.loc.lat + dLat(1), C.loc.lng);
check("no third offer while at capacity", (await offersOf(cr)).length === 0);
const third = cOrders.find((id) => !held.some((h) => h.order_id === id));
row = (await db.query("SELECT rider_id FROM orders WHERE id = $1", [third])).rows[0];
check("third order still unassigned", row.rider_id === null, row);

const first = held[0].order_id;
r = await setStatus(first, cr.token, "PICKED_UP");
check("rider picks up first order -> 200", r.status === 200, r);
r = await setStatus(first, cr.token, "DELIVERED");
check("rider delivers first order -> 200", r.status === 200, r);
const g3 = await waitFor(async () => {
  await ping(cr, C.loc.lat + dLat(1), C.loc.lng);
  return (await offersOf(cr)).find((x) => x.order_id === third);
}, 10000);
check("capacity freed -> third order offered", !!g3, await offersOf(cr));

// ============ D: race ============
console.log("\n-- D: 30 orders, 10 riders x capacity 2, auto-accepting in parallel");
const D = await actors(10);
await Promise.all(D.riders.map((rd) =>
  ping(rd, D.loc.lat + (Math.random() - 0.5) * 0.02, D.loc.lng + (Math.random() - 0.5) * 0.02)));
const dIds = await Promise.all(Array.from({ length: 30 }, () => readyOrder(D)));

const until = Date.now() + 20000;
await Promise.all(D.riders.map(async (rd) => {
  while (Date.now() < until) {
    for (const o of await offersOf(rd)) await Promise.all([accept(rd, o.offer_id), accept(rd, o.offer_id)]);
    await sleep(250);
  }
}));

const assigned = (await db.query("SELECT count(*)::int c FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL", [dIds])).rows[0].c;
check("exactly 20 orders assigned (10 riders x capacity 2)", assigned === 20, assigned);
const over = (await db.query(
  `SELECT o.rider_id, count(*)::int c, r.capacity FROM orders o JOIN riders r ON r.user_id = o.rider_id
    WHERE o.id = ANY($1::uuid[]) AND o.rider_id IS NOT NULL GROUP BY o.rider_id, r.capacity HAVING count(*) > r.capacity`, [dIds])).rows;
check("no rider carries more than capacity", over.length === 0, over);
const dbl = (await db.query(
  `SELECT order_id, count(*)::int c FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
    GROUP BY order_id HAVING count(*) > 1`, [dIds])).rows;
check("no order has two accepted offers", dbl.length === 0, dbl);
const orphan = (await db.query(
  `SELECT o.id FROM orders o WHERE o.id = ANY($1::uuid[]) AND o.rider_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'ACCEPTED' AND f.rider_id = o.rider_id)`, [dIds])).rows;
check("every assigned order matches an accepted offer of the same rider", orphan.length === 0, orphan);
const live = (await db.query(
  `SELECT order_id, count(*)::int c FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'OFFERED'
    GROUP BY order_id HAVING count(*) > 1`, [dIds])).rows;
check("never two live offers on one order", live.length === 0, live);

// cleanup so leftover READY orders aren't re-dispatched forever
await db.query("UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1::uuid[]) AND status = 'READY' AND rider_id IS NULL", [allOrders]);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
await db.end();
process.exit(failed ? 1 : 0);