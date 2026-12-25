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
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(200); }
  return null;
}

const madeOrders = [], madeRiders = [];
const ping = (rd, lat, lng) => call("POST", `/api/riders/${rd.id}/location`, { token: rd.token, body: { lat, lng } });
const accept = (rd, offerId) => call("POST", `/api/riders/${rd.id}/offers/${offerId}/accept`, { token: rd.token });
const setStatus = (id, token, status) => call("POST", `/api/orders/${id}/status`, { token, body: { status } });
const offersOf = async (rd) => (await call("GET", `/api/riders/${rd.id}/offers`, { token: rd.token })).body?.offers ?? [];

async function world(nRiders) {
  const center = { lat: 10 + Math.random() * 30, lng: 60 + Math.random() * 60 };
  const a = (await call("POST", "/api/eval/actors", {
    body: { riders: nRiders, restaurants: 1, customers: 1, near: center, rider_capacity: 2 },
  })).body;
  const loc = (await db.query("SELECT lat, lng FROM users WHERE id = $1", [a.restaurants[0].id])).rows[0];
  const w = { riders: a.riders, rest: a.restaurants[0], cust: a.customers[0], loc };
  madeRiders.push(...w.riders.map((r) => r.id));
  await Promise.all(w.riders.map((rd, i) => ping(rd, loc.lat + dLat(0.5 + i * 0.1), loc.lng)));
  return w;
}
async function newOrder(w) {
  const o = (await call("POST", "/api/orders", {
    token: w.cust.token, headers: { "Idempotency-Key": "race-" + rnd() },
    body: { restaurant_id: w.rest.id, items: [{ name: "Pizza", price: 100, qty: 1 }] },
  })).body;
  madeOrders.push(o.id);
  return o.id;
}
// Test shortcut: make the order READY *and* give it a live offer in ONE transaction,
// so the real dispatcher never sees it without an offer.
async function readyWithOffer(orderId, riderId, ttlSeconds) {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query("UPDATE orders SET status = 'READY', payment_status = 'PAID' WHERE id = $1", [orderId]);
    const { rows } = await c.query(
      `INSERT INTO offers(order_id, rider_id, expires_at)
       VALUES ($1, $2, now() + ($3::float8 * interval '1 second')) RETURNING id`,
      [orderId, riderId, ttlSeconds]);
    await c.query("COMMIT");
    return rows[0].id;
  } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}

async function invariants(label) {
  const q = async (text, p) => (await db.query(text, p)).rows;
  const O = madeOrders, R = madeRiders;
  const a = await q(`SELECT order_id FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`, [O]);
  const b = await q(`SELECT order_id FROM offers WHERE order_id = ANY($1::uuid[]) AND status IN ('OFFERED','ACCEPTED') GROUP BY order_id HAVING count(*) > 1`, [O]);
  const c = await q(`SELECT o.id FROM orders o WHERE o.id = ANY($1::uuid[]) AND o.rider_id IS NOT NULL
      AND (SELECT count(*) FROM offers f WHERE f.order_id = o.id AND f.status = 'ACCEPTED' AND f.rider_id = o.rider_id) <> 1`, [O]);
  const d = await q(`SELECT o.rider_id, count(*)::int n, r.capacity FROM orders o JOIN riders r ON r.user_id = o.rider_id
      WHERE o.rider_id = ANY($1::uuid[]) AND o.status IN ('READY','PICKED_UP')
      GROUP BY o.rider_id, r.capacity HAVING count(*) > r.capacity`, [R]);
  check(`${label}: DB invariants hold`, !a.length && !b.length && !c.length && !d.length, { a, b, c, d });
}

// ===== R1 =====
console.log("\n-- R1: the database refuses two live offers for one order");
{
  const w = await world(2);
  const o = await newOrder(w); // stays PLACED, so the dispatcher never touches it
  const ins = (rider) => db.query(
    "INSERT INTO offers(order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds') RETURNING id",
    [o, rider]).then((r) => r.rows[0].id);
  const first = await ins(w.riders[0].id);
  let code = null; try { await ins(w.riders[1].id); } catch (e) { code = e.code; }
  check("second OFFERED offer for the same order -> unique violation 23505", code === "23505", code);
  await db.query("UPDATE offers SET status = 'ACCEPTED' WHERE id = $1", [first]);
  code = null; try { await ins(w.riders[1].id); } catch (e) { code = e.code; }
  check("new offer while one is ACCEPTED -> unique violation 23505", code === "23505", code);
  await db.query("UPDATE offers SET status = 'EXPIRED' WHERE id = $1", [first]);
  code = null; try { await ins(w.riders[1].id); } catch (e) { code = e.code ?? "other"; }
  check("after the first offer expires, a new one is allowed", code === null, code);
}

// ===== R2 =====
console.log("\n-- R2: accept storm on one offer");
{
  const w = await world(20);
  const id = await newOrder(w);
  await db.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [id]);
  await setStatus(id, w.rest.token, "ACCEPTED");
  await setStatus(id, w.rest.token, "READY");
  const found = must(await waitFor(async () => {
    for (const rd of w.riders) { const f = (await offersOf(rd)).find((x) => x.order_id === id); if (f) return { rd, offer: f }; }
  }), "no offer appeared");
  const holder = found.rd, offerId = found.offer.offer_id;
  const storm = [];
  for (let i = 0; i < 30; i++) storm.push(accept(holder, offerId));
  for (const rd of w.riders) if (rd.id !== holder.id) storm.push(accept(rd, offerId));
  const res = await Promise.all(storm);
  check("offered rider: 30/30 parallel accepts -> 200", res.slice(0, 30).every((x) => x.status === 200), res.slice(0, 30).map((x) => x.status));
  check("19 other riders using that offer id -> 404", res.slice(30).every((x) => x.status === 404), res.slice(30).map((x) => x.status));
  const n = (await db.query("SELECT count(*)::int c FROM orders WHERE id = $1 AND rider_id = $2", [id, holder.id])).rows[0].c;
  check("order assigned to the offered rider, once", n === 1, n);
  await invariants("R2");
}

// ===== R3 =====
console.log("\n-- R3: capacity guard at accept time (4 offers held, capacity 2)");
{
  const w = await world(1); const rd = w.riders[0];
  const items = [];
  for (let i = 0; i < 4; i++) { const id = await newOrder(w); items.push({ order: id, offer: await readyWithOffer(id, rd.id, 60) }); }
  const res = (await Promise.all(items.flatMap((o) =>
    [0, 1, 2].map(() => accept(rd, o.offer).then((r) => ({ ...r, order: o.order })))))).flat();
  const won = new Set(res.filter((r) => r.status === 200).map((r) => r.order));
  check("12 parallel accepts over 4 offers -> exactly 2 distinct orders win", won.size === 2, [...won].length);
  const bad = res.filter((r) => r.status !== 200);
  check("every other attempt -> 409 AT_CAPACITY", bad.length > 0 && bad.every((r) => r.status === 409 && r.body?.error?.code === "AT_CAPACITY"), bad.map((r) => [r.status, r.body?.error?.code]));
  const n = (await db.query("SELECT count(*)::int c FROM orders WHERE rider_id = $1", [rd.id])).rows[0].c;
  check("rider holds exactly 2 orders in the database", n === 2, n);
  await invariants("R3");
}

// ===== R4 =====
console.log("\n-- R4: accept racing the expiry moment (20 offers, first accept lands around the deadline)");
{
  const w = await world(20);
  const results = await Promise.all(w.riders.map(async (rd, i) => {
    const id = await newOrder(w);
    const ttl = 0.5;
    const off = await readyWithOffer(id, rd.id, ttl);
    await sleep(ttl * 1000 * (0.7 + (i / 19) * 0.6)); // from 70% to 130% of the TTL
    const seq = [];
    for (let k = 0; k < 4; k++) {
      const r = await accept(rd, off);
      seq.push(r.status === 200 ? "ACCEPTED" : (r.body?.error?.code ?? String(r.status)));
      await sleep(50);
    }
    const row = (await db.query("SELECT rider_id FROM orders WHERE id = $1", [id])).rows[0];
    return { seq, assigned: row.rider_id === rd.id };
  }));
  const consistent = results.every(({ seq }) => new Set(seq).size === 1 && ["ACCEPTED", "OFFER_EXPIRED"].includes(seq[0]));
  const dbAgrees = results.every(({ seq, assigned }) => (seq[0] === "ACCEPTED") === assigned);
  const nAcc = results.filter((r) => r.seq[0] === "ACCEPTED").length;
  console.log(`      ${nAcc} offers accepted in time, ${results.length - nAcc} expired first`);
  check("each offer gives one consistent outcome (never expired then accepted)", consistent, results.map((r) => r.seq));
  check("database agrees with what each rider was told", dbAgrees, results);
  check("both outcomes occurred (the test really crosses the deadline)", nAcc > 0 && nAcc < results.length, nAcc);
  await invariants("R4");
}

// ===== R5 =====
console.log("\n-- R5: accept vs cancel on the same order (15 rounds)");
{
  const w = await world(1); const rd = w.riders[0];
  let accWon = 0, cancelWon = 0; const bad = [];
  for (let i = 0; i < 15; i++) {
    const id = await newOrder(w);
    const off = await readyWithOffer(id, rd.id, 60);
    const [a, c] = await Promise.all([accept(rd, off), setStatus(id, w.rest.token, "CANCELLED")]);
    const row = (await db.query("SELECT status, rider_id FROM orders WHERE id = $1", [id])).rows[0];
    const okAcceptFirst = a.status === 200 && row.rider_id === rd.id;
    const okCancelFirst = a.status === 409 && a.body?.error?.code === "ORDER_NOT_AVAILABLE" && row.rider_id === null;
    if (c.status === 200 && row.status === "CANCELLED" && (okAcceptFirst || okCancelFirst)) { okAcceptFirst ? accWon++ : cancelWon++; }
    else bad.push({ a: [a.status, a.body?.error?.code], c: c.status, row });
  }
  console.log(`      accept won ${accWon}x, cancel won ${cancelWon}x`);
  check("all 15 rounds end consistent, no 5xx", bad.length === 0, bad);
  await invariants("R5");
}

await db.query("UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1::uuid[]) AND status = 'READY' AND rider_id IS NULL", [madeOrders]);
console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
await db.end();
process.exit(failed ? 1 : 0);