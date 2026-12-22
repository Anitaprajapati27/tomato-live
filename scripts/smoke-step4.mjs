import pg from "pg";
import { createHmac } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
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
const rnd = () => Math.random().toString(36).slice(2);

function sign(raw, { t = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
  const v1 = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return `t=${t},v1=${v1}`;
}
async function webhook(payload, { sig, raw, ...signOpts } = {}) {
  const body = raw ?? JSON.stringify(payload);
  const headers = { "content-type": "application/json" };
  const s = sig === undefined ? sign(body, signOpts) : sig;
  if (s !== null) headers["x-signature"] = s;
  const res = await fetch(BASE + "/api/payments/webhook", { method: "POST", headers, body });
  let json = null; try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}
const evt = (orderId, amount, id = "evt_" + rnd()) =>
  ({ id, type: "payment.succeeded", data: { order_id: orderId, amount } });

// ---- setup ----
const a = (await call("POST", "/api/eval/actors", {
  body: { riders: 0, restaurants: 1, customers: 1, near: { lat: 18.52, lng: 73.85 } },
})).body;
const [rest] = a.restaurants, [cust] = a.customers;
const newOrder = async () => (await call("POST", "/api/orders", {
  token: cust.token, headers: { "Idempotency-Key": "w-" + rnd() },
  body: { restaurant_id: rest.id, items: [{ name: "Pizza", price: 250, qty: 2 }, { name: "Coke", price: 50, qty: 1 }] },
})).body;
const getOrder = async (id) => (await call("GET", `/api/orders/${id}`, { token: cust.token })).body;

// ---- forged / invalid ----
let o = await newOrder();
let r = await webhook(evt(o.id, 550), { sig: null });
check("no signature header -> 401", r.status === 401 && r.body?.error?.code === "INVALID_SIGNATURE", r);

r = await webhook(evt(o.id, 550), { secret: "whsec_wrong" });
check("wrong secret -> 401", r.status === 401, r);

r = await webhook(evt(o.id, 550), { sig: "garbage" });
check("garbage signature -> 401", r.status === 401, r);

const goodBody = JSON.stringify(evt(o.id, 550));
const goodSig = sign(goodBody);
r = await webhook(null, { raw: goodBody.replace("550", "1"), sig: goodSig });
check("body tampered after signing -> 401", r.status === 401, r);

r = await webhook(evt(o.id, 550), { t: Math.floor(Date.now() / 1000) - 3600 });
check("old timestamp (1h) correctly signed -> 401", r.status === 401, r);

r = await webhook(evt(o.id, 550), { t: Math.floor(Date.now() / 1000) + 3600 });
check("future timestamp -> 401", r.status === 401, r);

check("forged attempts did not pay the order", (await getOrder(o.id)).status === "PLACED" && (await getOrder(o.id)).payment_status === "PENDING", await getOrder(o.id));

// ---- valid ----
r = await webhook(evt(o.id, 999));
check("amount mismatch -> 422", r.status === 422 && r.body.error.code === "AMOUNT_MISMATCH", r);
check("order still PLACED after mismatch", (await getOrder(o.id)).status === "PLACED", await getOrder(o.id));

r = await webhook(evt("00000000-0000-4000-8000-000000000000", 550));
check("unknown order -> 404", r.status === 404, r);

const e1 = evt(o.id, 550);
r = await webhook(e1);
check("valid webhook -> 200, ACCEPTED, PAID", r.status === 200 && r.body.order.status === "ACCEPTED" && r.body.order.payment_status === "PAID" && r.body.duplicate === false, r);
let cur = await getOrder(o.id);
check("GET order shows ACCEPTED + PAID", cur.status === "ACCEPTED" && cur.payment_status === "PAID", cur);

// ---- replay ----
r = await webhook(e1);
check("replay same event id -> 200 duplicate:true", r.status === 200 && r.body.duplicate === true, r);
r = await webhook(e1, { t: Math.floor(Date.now() / 1000) - 10 });
check("replay with fresh signature -> still duplicate", r.status === 200 && r.body.duplicate === true, r);
let cnt = (await db.query("SELECT count(*)::int c FROM payments WHERE order_id = $1", [o.id])).rows[0].c;
let acc = (await db.query("SELECT count(*)::int c FROM order_events WHERE order_id = $1 AND type='STATUS_CHANGED' AND data->>'to'='ACCEPTED'", [o.id])).rows[0].c;
check("exactly 1 payment row and 1 ACCEPTED transition", cnt === 1 && acc === 1, { cnt, acc });

const o2 = await newOrder();
r = await webhook({ ...e1, data: { order_id: o2.id, amount: 550 } });
check("same event id for a different order -> 409", r.status === 409 && r.body.error.code === "EVENT_ID_REUSED", r);

// ---- parallel duplicates ----
const o3 = await newOrder();
const e3 = evt(o3.id, 550);
const par = await Promise.all(Array.from({ length: 6 }, () => webhook(e3)));
cnt = (await db.query("SELECT count(*)::int c FROM payments WHERE order_id = $1", [o3.id])).rows[0].c;
acc = (await db.query("SELECT count(*)::int c FROM order_events WHERE order_id = $1 AND type='STATUS_CHANGED' AND data->>'to'='ACCEPTED'", [o3.id])).rows[0].c;
check("6 parallel identical webhooks -> all 200, 1 payment, 1 accept",
  par.every((x) => x.status === 200) && cnt === 1 && acc === 1 && par.filter((x) => !x.body.duplicate).length === 1,
  { statuses: par.map((x) => x.status), cnt, acc });

// ---- misc ----
r = await webhook({ id: "evt_" + rnd(), type: "payment.refunded", data: {} });
check("unknown event type (signed) -> 200 ignored", r.status === 200 && r.body.ignored === true, r);

r = await webhook({ id: "evt_" + rnd(), type: "payment.succeeded", data: { amount: 5 } });
check("signed but missing order_id -> 400", r.status === 400, r);

r = await call("POST", `/api/orders/${o.id}/status`, { token: rest.token, body: { status: "ACCEPTED" } });
check("restaurant 'accept' after auto-accept -> 200 no-op", r.status === 200 && r.body.status === "ACCEPTED", r);

const o4 = await newOrder();
await call("POST", `/api/orders/${o4.id}/status`, { token: cust.token, body: { status: "CANCELLED" } });
r = await webhook(evt(o4.id, 550));
cur = await getOrder(o4.id);
check("payment for CANCELLED order: recorded, order stays CANCELLED", r.status === 200 && cur.status === "CANCELLED" && cur.payment_status === "PAID", { r, cur });

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
await db.end();
process.exit(failed ? 1 : 0);