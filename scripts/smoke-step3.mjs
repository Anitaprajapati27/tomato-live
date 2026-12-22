import pg from "pg";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function call(method, path, { token, body, headers } = {}) {
  const h = { ...(headers ?? {}) };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(BASE + path, {
    method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, res };
}

let failed = 0;
function check(name, ok, info) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + JSON.stringify(info)}`);
  if (!ok) failed++;
}
const rnd = () => Math.random().toString(36).slice(2);
const create = (token, key, body) =>
  call("POST", "/api/orders", { token, body, headers: key ? { "Idempotency-Key": key } : {} });
const setStatus = (id, token, status) => call("POST", `/api/orders/${id}/status`, { token, body: { status } });

// ---- setup ----
const a = (await call("POST", "/api/eval/actors", {
  body: { riders: 1, restaurants: 2, customers: 2, near: { lat: 18.52, lng: 73.85 }, rider_capacity: 2 },
})).body;
const [rider] = a.riders;
const [rest, rest2] = a.restaurants;
const [cust, cust2] = a.customers;
const orderBody = {
  restaurant_id: rest.id,
  items: [{ name: "Pizza", price: 250, qty: 2 }, { name: "Coke", price: 50, qty: 1 }],
};

// ---- creation + idempotency ----
let r = await create(cust.token, null, orderBody);
check("missing Idempotency-Key -> 400", r.status === 400 && r.body?.error?.code, r);

r = await create(rest.token, "k-" + rnd(), orderBody);
check("restaurant cannot create order -> 403", r.status === 403, r);

const key = "key-" + rnd();
r = await create(cust.token, key, orderBody);
check("create order -> 201, PLACED, total 550", r.status === 201 && r.body.status === "PLACED" && r.body.total === 550, r);
const order = r.body;

r = await create(cust.token, key, orderBody);
check("same key + same body -> 200, same order id", r.status === 200 && r.body.id === order.id, r);

r = await create(cust.token, key, { ...orderBody, items: [{ name: "Burger", price: 99, qty: 1 }] });
check("same key + different body -> 422", r.status === 422 && r.body.error.code === "IDEMPOTENCY_KEY_REUSED", r);

const k2 = "par-" + rnd();
const par = await Promise.all(Array.from({ length: 8 }, () => create(cust.token, k2, orderBody)));
const ids = new Set(par.map((x) => x.body?.id));
const cnt = (await db.query("SELECT count(*)::int AS c FROM orders WHERE idempotency_key = $1", [k2])).rows[0].c;
check("8 parallel requests, same key -> exactly 1 order", ids.size === 1 && cnt === 1, { ids: [...ids], cnt });

// ---- validation + state machine ----
r = await setStatus(order.id, rest.token, "FLYING");
check("invalid status value -> 400", r.status === 400, r);

r = await setStatus(order.id, rest.token, "ACCEPTED");
check("accept before payment -> 409 PAYMENT_REQUIRED", r.status === 409 && r.body.error.code === "PAYMENT_REQUIRED", r);

r = await setStatus(order.id, rest.token, "READY");
check("PLACED -> READY (skipping) -> 409 ILLEGAL_TRANSITION", r.status === 409 && r.body.error.code === "ILLEGAL_TRANSITION", r);

r = await setStatus(order.id, rider.token, "DELIVERED");
check("PLACED -> DELIVERED -> 409 ILLEGAL_TRANSITION", r.status === 409 && r.body.error.code === "ILLEGAL_TRANSITION", r);

r = await setStatus(order.id, cust.token, "ACCEPTED");
check("customer cannot accept -> 403", r.status === 403, r);

r = await setStatus(order.id, rest2.token, "CANCELLED");
check("another restaurant cannot touch it -> 403", r.status === 403, r);

r = await call("GET", `/api/orders/${order.id}`, { token: cust2.token });
check("other customer cannot view -> 403", r.status === 403, r);
r = await call("GET", `/api/orders/${order.id}`, { token: cust.token });
check("owner can view -> 200", r.status === 200 && r.body.id === order.id, r);
r = await call("GET", `/api/orders/not-a-real-id`, { token: cust.token });
check("unknown order id -> 404", r.status === 404, r);

// ---- happy path (payment faked via SQL until Step 4) ----
await db.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [order.id]);

r = await setStatus(order.id, rest.token, "ACCEPTED");
check("paid order: restaurant accepts -> 200", r.status === 200 && r.body.status === "ACCEPTED", r);
r = await setStatus(order.id, rest.token, "ACCEPTED");
check("accept again (retry) -> 200 no-op", r.status === 200 && r.body.status === "ACCEPTED", r);

r = await setStatus(order.id, cust.token, "CANCELLED");
check("customer cancel after ACCEPTED -> 409 CANCEL_NOT_ALLOWED", r.status === 409 && r.body.error.code === "CANCEL_NOT_ALLOWED", r);

r = await setStatus(order.id, rest.token, "READY");
check("restaurant marks READY -> 200", r.status === 200 && r.body.status === "READY", r);

r = await setStatus(order.id, rider.token, "PICKED_UP");
check("unassigned rider pickup -> 403", r.status === 403, r);

await db.query("UPDATE orders SET rider_id = $2 WHERE id = $1", [order.id, rider.id]); // dispatch does this in Step 6
r = await setStatus(order.id, rider.token, "PICKED_UP");
check("assigned rider PICKED_UP -> 200", r.status === 200 && r.body.status === "PICKED_UP", r);
r = await setStatus(order.id, rest.token, "CANCELLED");
check("cancel after pickup -> 409", r.status === 409, r);
r = await setStatus(order.id, rider.token, "DELIVERED");
check("rider DELIVERED -> 200", r.status === 200 && r.body.status === "DELIVERED", r);
r = await setStatus(order.id, rider.token, "PICKED_UP");
check("DELIVERED -> PICKED_UP (backwards) -> 409", r.status === 409, r);

// ---- customer cancel while PLACED ----
r = await create(cust.token, "c-" + rnd(), orderBody);
const o2 = r.body;
r = await setStatus(o2.id, cust.token, "CANCELLED");
check("customer cancels own PLACED order -> 200", r.status === 200 && r.body.status === "CANCELLED", r);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
await db.end();
process.exit(failed ? 1 : 0);